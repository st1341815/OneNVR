'use strict';

/**
 * 配置加载。
 * 优先级：环境变量 > nvr.json > 内置默认值。
 * 所有路径在 Linux 上由 cmd/main 通过环境变量注入，避免本文件里写死飞牛目录。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const SERVER_ROOT = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';

function firstExisting(list) {
  for (const p of list) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch (_) {}
  }
  return null;
}

const CONFIG_CANDIDATES = [
  process.env.NVR_CONFIG,
  path.join(SERVER_ROOT, 'nvr.json'),
  path.join(SERVER_ROOT, '..', 'nvr.json'),
  '/etc/nvr/nvr.json',
  '/var/apps/nvr-shinobi/target/nvr.json',
  '/var/apps/nvr-shinobi/var/nvr.json',
];

function defaultDataDir() {
  if (process.env.NVR_DATA_DIR) return process.env.NVR_DATA_DIR;
  if (IS_WIN) return path.join(SERVER_ROOT, 'data');
  return '/var/apps/nvr-shinobi/var';
}

function defaultVideoDir() {
  if (process.env.NVR_VIDEO_DIR) return process.env.NVR_VIDEO_DIR;
  if (IS_WIN) return path.join(SERVER_ROOT, 'data', 'video');
  return '/vol1/nvr/video';
}

function bool(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'boolean') return v;
  const s = String(v).toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return dflt;
}

function num(v, dflt) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : dflt;
}

function readConfigFile() {
  const file = firstExisting(CONFIG_CANDIDATES);
  if (!file) return { file: null, data: {} };
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return { file, data: JSON.parse(raw || '{}') };
  } catch (e) {
    return { file, data: {}, error: e.message };
  }
}

function build() {
  const cf = readConfigFile();
  const c = cf.data || {};
  const mt = c.mediamtx || {};
  const env = process.env;

  const dataDir = env.NVR_DATA_DIR || c.dataDir || defaultDataDir();
  const videoDir = env.NVR_VIDEO_DIR || c.videoDir || defaultVideoDir();

  const cfg = {
    configFile: cf.file,
    configError: cf.error || null,
    isWin: IS_WIN,
    host: env.NVR_HOST || c.host || '0.0.0.0',
    port: num(env.NVR_PORT, num(c.port, 8080)),
    // 备用入口：主端口被占用或被运营商封禁时的第二条路（尽力监听，失败不影响主服务）
    altPort: num(env.NVR_ALT_PORT, num(c.altPort, 8081)),
    dataDir,
    videoDir,
    logDir: path.join(dataDir, 'logs'),
    dbFile: path.join(dataDir, 'nvr.db'),

    // 会话
    jwtSecretFile: path.join(dataDir, 'jwt.secret'),
    tokenHours: num(env.NVR_TOKEN_HOURS, num(c.tokenHours, 12)),

    // 摄像机凭据加密密钥（与 JWT 密钥分开，权限 0600，不随安装包分发）
    credKeyFile: path.join(dataDir, 'cred.key'),

    // 首次启动管理员（仅当库内无用户时生效）
    adminUser: env.NVR_ADMIN_USER || c.adminUser || 'admin',
    adminPass: env.NVR_ADMIN_PASS || c.adminPass || '',

    // 时区：Linux 下交给 TZ 环境变量；这里只记录，用于界面显示
    timezone: env.TZ || c.timezone || 'Asia/Shanghai',

    // MediaMTX
    mediamtx: {
      bin: env.NVR_MEDIAMTX_BIN || mt.bin || defaultMediaMtxBin(),
      enabled: bool(env.NVR_MEDIAMTX_ENABLED, bool(mt.enabled, true)),
      // 端口键同时接受规范名 NVR_<settings键名>（cmd/main 动态注入）与旧别名，
      // 规范名优先；旧别名保留是为了兼容手工设置过环境变量的部署。
      apiPort: num(env.NVR_API_PORT ?? env.NVR_MEDIAMTX_API_PORT, num(mt.apiPort, 9997)),
      apiUser: mt.apiUser || 'nvr',
      apiPass: mt.apiPass || 'nvr',
      rtspPort: num(env.NVR_RTSP_PORT ?? env.NVR_MEDIAMTX_RTSP_PORT, num(mt.rtspPort, 8554)),
      webrtcPort: num(env.NVR_MEDIAMTX_WEBRTC_PORT, num(mt.webrtcPort, 8889)),
      // WebRTC 实况（WHEP）：默认开。浏览器解不了 / 连不上会自动回退 HLS，
      // 想整体关掉（例如 UDP 端口不方便开）用 NVR_WEBRTC=0 或 nvr.conf 里 webrtc=false。
      webrtc: bool(env.NVR_WEBRTC, bool(mt.webrtc, true)),
      // ICE 的 UDP 端口必须监听 0.0.0.0：浏览器要直连它收媒体包，
      // 只绑 127.0.0.1 的话 ICE 永远连不上（这个端口只走 UDP，不占 TCP）。
      webrtcUdpPort: num(env.NVR_WEBRTC_UDP_PORT, num(mt.webrtcUdpPort, 8189)),
      hlsPort: num(env.NVR_HLS_PORT ?? env.NVR_MEDIAMTX_HLS_PORT, num(mt.hlsPort, 8888)),
      // 转码器把 H.264 结果用 RTMP 推回引擎，只绑 127.0.0.1，不对外暴露
      rtmpPort: num(env.NVR_RTMP_PORT ?? env.NVR_MEDIAMTX_RTMP_PORT, num(mt.rtmpPort, 1935)),
      // 前端通过本服务的 /live/whep 反向代理，避免额外端口暴露
      publicHost: env.NVR_PUBLIC_HOST || mt.publicHost || '',
    },

    // RTSP 拉流兼容层：默认开启。部分 IPC 的 RTSP PLAY 响应不标准，
    // MediaMTX 自带 gortsplib 会立刻断开；改由 ffmpeg 拉流后 RTMP 推回引擎。
    // 关闭方式：设置 RTSP_PROXY=0 或环境变量 NVR_RTSP_PROXY=0。
    rtspProxy: bool(env.NVR_RTSP_PROXY, true),
    // 没人观看且未在录像时，多少秒后停掉兼容拉流 ffmpeg（含 H.265 转码）。
    // 网页「系统设置 → RTSP 兼容拉流」可人工调整，保存后即时生效。
    rtspProxyIdleSeconds: num(env.NVR_RTSP_PROXY_IDLE, 20),
    // 回放位置索引（0 关闭回退引擎 /get）；settings.applyTo 保存后即时覆盖
    playbackIndex: env.NVR_PLAYBACK_INDEX !== '0',
    ffmpegBin: env.NVR_FFMPEG_BIN ||
      path.join(path.dirname(defaultMediaMtxBin()), IS_WIN ? 'ffmpeg.exe' : 'ffmpeg'),

    // H.265 → H.264 按需转码（ffmpeg 独立进程，不转码时不启动）
    // 默认规格：720P / 25fps / 目标 2.5M、上限 3M；空闲 10 秒回收；
    // x264 线程总预算 = 物理核 × 50%。全部可在网页「转码设置」里人工调整。
    transcode: {
      bin: env.NVR_FFMPEG_BIN || c.transcodeBin ||
        path.join(SERVER_ROOT, 'media', IS_WIN ? 'ffmpeg.exe' : 'ffmpeg'),
      enabled: bool(env.NVR_TRANSCODE_ENABLED, true),
      // 同时转码路数上限：纯 CPU 软转，实际还会被物理核线程预算再压一道
      maxSessions: num(env.NVR_TRANSCODE_MAX, 2),
      // 只是「上次套用的预设」标记，真正生效的是下面四项具体数值
      quality: ['low', 'standard', 'high', 'custom'].includes(env.NVR_TRANSCODE_QUALITY)
        ? env.NVR_TRANSCODE_QUALITY : 'custom',
      idleSeconds: num(env.NVR_TRANSCODE_IDLE, 10),
      graceSeconds: num(env.NVR_TRANSCODE_GRACE, 8),
      scale: num(env.NVR_TRANSCODE_SCALE, 720),
      fps: num(env.NVR_TRANSCODE_FPS, 25),
      bitrate: num(env.NVR_TRANSCODE_BITRATE, 2500),
      maxrate: num(env.NVR_TRANSCODE_MAXRATE, 3000),
      cpuPercent: num(env.NVR_TRANSCODE_CPU_PERCENT, 50),
      // auto = 有子码流就用子码流做转码输入（低分辨率输入更省 CPU）
      source: ['auto', 'sub', 'main'].includes(env.NVR_TRANSCODE_SOURCE)
        ? env.NVR_TRANSCODE_SOURCE : 'auto',
      // 硬件加速：auto=检测到 Intel/AMD 核显（VAAPI）就用 GPU 编码，失败自动回落 CPU
      accel: ['auto', 'off'].includes(env.NVR_TRANSCODE_ACCEL)
        ? env.NVR_TRANSCODE_ACCEL : 'auto',
    },

    // 录像（由 cmd/main 从 ${TRIM_PKGETC}/nvr.conf 注入，网页保存后重启仍生效）
    record: {
      segmentMinutes: num(env.NVR_SEGMENT_MINUTES, num(c.segmentMinutes, 5)),
      defaultRetentionDays: num(env.NVR_RETENTION_DAYS, num(c.defaultRetentionDays, 30)),
      diskWarnPercent: num(c.diskWarnPercent, 85),
    },
    // 空间不足策略：overwrite=删最早录像腾空间，stop=停止录像并告警
    diskFullPolicy: ['stop', 'overwrite'].includes(env.NVR_DISK_FULL_POLICY)
      ? env.NVR_DISK_FULL_POLICY : (c.diskFullPolicy || 'overwrite'),
    // 录像盘最大占用（GB）：0 = 不限制，沿用整盘百分比；>0 = NVR 自身目录占用达到上限即回收/停录
    storageMaxGB: num(env.NVR_STORAGE_MAX_GB, num(c.storageMaxGB, 0)),

    // 明文 HTTP 入口策略：both=保留（默认）/ redirect=除探活外一律 301 到 HTTPS。
    // 启动时还会被 sys/settings 的 HTTP_MODE 覆盖，网页保存后即时生效、无需重启。
    httpMode: (function () {
      const m = String(env.NVR_HTTP_MODE || c.httpMode || 'both').toLowerCase();
      return m === 'redirect' ? 'redirect' : 'both';
    })(),

    // HTTPS：默认开启。HTTP 与 HTTPS 同时监听，飞牛入口/内网旧地址不受影响；
    // 默认用 openssl 自动生成自签名证书；生产可填 certFile/keyFile 换正式证书。
    tls: {
      // HTTPS_ENABLED / HTTPS_PORT 是 settings.js 键名（cmd/main 动态注入
      // NVR_HTTPS_ENABLED / NVR_HTTPS_PORT）；旧名 NVR_TLS_* 作兜底。
      enabled: bool(env.NVR_HTTPS_ENABLED ?? env.NVR_TLS_ENABLED, bool((c.tls || {}).enabled, true)),
      port: num(env.NVR_HTTPS_PORT ?? env.NVR_TLS_PORT, num((c.tls || {}).port, 8443)),
      certFile: env.NVR_TLS_CERT || (c.tls || {}).certFile || '',
      keyFile: env.NVR_TLS_KEY || (c.tls || {}).keyFile || '',
      autoGenerate: bool(env.NVR_TLS_AUTO, bool((c.tls || {}).autoGenerate, true)),
    },
    // ONVIF 组播发现开关（只影响发现，不影响已添加的通道）
    onvifDiscover: bool(env.NVR_ONVIF_DISCOVER, bool(c.onvifDiscover, true)),
    // IP 漂移自愈：摄像机 IP 变化后按设备身份自动跟随新地址（默认开）
    ipFollow: bool(env.NVR_IP_FOLLOW, bool(c.ipFollow, true)),

    // 局域网设备发现与添加：由 nvr.conf / 网页设置注入，全部可人工调整
    scan: {
      // 留空 = 按本机网卡真实子网掩码自动扫描所有网段
      subnets: env.NVR_SCAN_SUBNETS || c.scanSubnets || '',
      ports: env.NVR_SCAN_PORTS || c.scanPorts || '554',
      maxHosts: num(env.NVR_SCAN_MAX_HOSTS, 512),
      probeTimeoutMs: num(env.NVR_PROBE_TIMEOUT_MS, 5000),
      // 新增通道默认不录像，先看画面再决定；可在设置里改回「添加即录像」
      defaultRecord: bool(env.NVR_DEFAULT_RECORD, false),
      // off=不拦 / warn=提示确认 / required=测试连接通过才能保存
      probeRequire: ['off', 'warn', 'required'].includes(env.NVR_PROBE_REQUIRE)
        ? env.NVR_PROBE_REQUIRE : 'warn',
    },
  };

  cfg.mediaDir = path.join(dataDir, 'media');
  cfg.mediamtxConf = path.join(cfg.mediaDir, 'mediamtx.yml');

  return cfg;
}

function defaultMediaMtxBin() {
  const name = IS_WIN ? 'mediamtx.exe' : 'mediamtx';
  return path.join(SERVER_ROOT, 'media', name);
}

function ensureDirs(cfg) {
  const certsDir = path.join(cfg.dataDir, 'certs');
  for (const d of [cfg.dataDir, cfg.videoDir, cfg.logDir, cfg.mediaDir, certsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  // 应用私有目录收紧到 0700（密钥、数据库、引擎配置、日志都在这里）。
  // 录像目录是飞牛共享目录，权限交给系统，绝不在这里改。
  for (const d of [cfg.dataDir, cfg.logDir, cfg.mediaDir, certsDir]) {
    try { fs.chmodSync(d, 0o700); } catch (_) {}
  }
}

module.exports = { build, ensureDirs, SERVER_ROOT, IS_WIN, hostname: os.hostname() };
