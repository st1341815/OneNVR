'use strict';

/**
 * 应用配置真源：${TRIM_PKGETC}/nvr.conf（KEY=VALUE）。
 *
 * 为什么是这一个文件：
 *   - cmd/common.sh 的安装向导 / 应用设置向导写的就是它；
 *   - cmd/main 启动时读它并转成 NVR_* 环境变量注入 Node；
 *   - 网页「存储管理 / 网络配置」保存时写它；
 *   - 三方共用一份，重启、升级、覆盖安装都不会丢，也不会出现
 *     「向导改了 nvr.conf、Node 却去读 nvr.json」这种两套配置打架的情况。
 *
 * 注意：飞牛系统自带的 settings.conf 会在安装/设置页被系统重写，
 * 按要求只在 install_callback / config_callback 里落盘自有配置，这里不依赖它。
 */

const fs = require('fs');
const path = require('path');
const fnos = require('./fnos');

const DEFAULTS = {
  VIDEO_DIR: '',
  TIMEZONE: 'auto',
  SEGMENT_MINUTES: '5',
  RETENTION_DAYS: '30',
  DISK_FULL_POLICY: 'overwrite',
  // 录像盘最大占用（GB）。0 = 不限制，沿用整盘百分比策略；>0 = NVR 自身目录占用达到该值就回收/停录
  STORAGE_MAX_GB: '0',
  ONVIF_DISCOVER: '1',
  // IP 漂移自愈：摄像机 IP 被光猫/路由器改动后，自动按 ONVIF 序列号（设备身份）
  // 重新发现并跟随新地址，恢复拉流与录像。默认开；关闭后仅保留手动修改通道地址。
  IP_FOLLOW: '1',
  // 局域网设备发现 / 添加：全部可人工调整，留空表示按网卡真实掩码自动扫描
  SCAN_SUBNETS: '',
  SCAN_PORTS: '554',
  SCAN_MAX_HOSTS: '512',
  PROBE_TIMEOUT_MS: '5000',
  DEFAULT_RECORD: '0',
  PROBE_REQUIRE: 'warn',
  ALT_PORT: '8081',
  HTTPS_ENABLED: '1',
  HTTPS_PORT: '8443',
  // both=明文 8080 照常提供页面；redirect=明文只做 301 跳 HTTPS（探活接口例外）
  HTTP_MODE: 'both',
  RTSP_PORT: '8554',
  HLS_PORT: '8888',
  API_PORT: '9997',
  RTMP_PORT: '1935',
  // RTSP 拉流兼容模式：1=用 ffmpeg 代理拉流（兼容非标准 RTSP 摄像机，默认），
  // 0=由 MediaMTX 直接拉 RTSP。摄像机画面反复在线/离线且无画面时请保持 1。
  RTSP_PROXY: '1',
  // 回放位置索引：1=按文件索引直接拼流（落点秒到、CPU≈0），0=回退引擎 /get
  // （兼容旧行为，换段会重新封装、CPU 有尖峰）。网页保存即时生效，不用重启引擎。
  PLAYBACK_INDEX: '1',
  // 兼容拉流的空闲回收秒数：没人看且没录像就停掉 ffmpeg（含 H.265 转码），
  // 避免「不看画面 libx264 也一直转」把 NAS CPU 吃满；可人工调整
  RTSP_PROXY_IDLE: '20',
  // H.265 按需转码：默认 720P / 25fps / 2~3M，按播放会话拉起、空闲 10 秒回收，
  // x264 线程总预算 = 物理核 × 50%；全部可人工调整
  TRANSCODE_MAX: '2',
  TRANSCODE_QUALITY: 'custom',        // 仅记录上次套用的预设，真正生效的是下面数值
  TRANSCODE_IDLE: '10',
  TRANSCODE_GRACE: '8',
  TRANSCODE_SCALE: '720',             // 0 = 不缩放
  TRANSCODE_FPS: '25',
  TRANSCODE_BITRATE: '2500',          // kbps
  TRANSCODE_MAXRATE: '3000',          // kbps
  TRANSCODE_CPU_PERCENT: '50',
  TRANSCODE_SOURCE: 'auto',           // auto=有子码流优先用子码流做转码输入
  TRANSCODE_ACCEL: 'auto',            // auto=检测到核显就用 GPU 编码（VAAPI），失败自动回落 CPU
  // 摄像机时间自动校准：默认关。部分国产 IPC 写系统时间会重启 RTSP（打断录像），
  // 故用「大阈值 + 低频率」把写入压到最少：只有偏差超过阈值才校，且周期巡检。
  AUTO_SYNC_TIME: '0',
  AUTO_SYNC_TIME_THRESHOLD: '60',     // 秒：偏差超过它才校时（5~86400）
  AUTO_SYNC_TIME_INTERVAL: '6',       // 小时：巡检周期（1~168）
};

const ORDER = Object.keys(DEFAULTS);
const SEGMENTS = ['1', '2', '5', '10', '15', '30', '60'];
const TIMEZONES = ['auto', 'Asia/Shanghai', 'UTC', 'Asia/Hong_Kong', 'Asia/Taipei'];
const POLICIES = ['overwrite', 'stop'];
const QUALITIES = ['low', 'standard', 'high', 'custom'];
const SOURCES = ['auto', 'sub', 'main'];
const ACCELS = ['auto', 'off'];
const PROBE_REQUIRES = ['off', 'warn', 'required'];
const HTTP_MODES = ['both', 'redirect'];

function fileOf(cfg) {
  if (process.env.NVR_SETTINGS_FILE) return process.env.NVR_SETTINGS_FILE;
  const env = fnos.trimEnv();
  if (env.pkgEtc) return path.join(env.pkgEtc, 'nvr.conf');
  return path.join(cfg.dataDir, 'nvr.conf');
}

function read(cfg) {
  const out = Object.assign({}, DEFAULTS);
  const file = fileOf(cfg);
  const raw = (() => { try { return fs.readFileSync(file, 'utf8'); } catch (_) { return ''; } })();
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i <= 0) continue;
    const k = s.slice(0, i).trim();
    const v = s.slice(i + 1).trim();
    if (Object.prototype.hasOwnProperty.call(out, k)) out[k] = v;
  }
  return { file, values: out, exists: !!raw };
}

/** 校验并规范化用户提交，返回 {values, errors} */
function validate(patch, cfg) {
  const cur = read(cfg).values;
  const v = Object.assign({}, cur);
  const errors = {};

  function str(key) {
    if (patch[key] === undefined) return;
    v[key] = String(patch[key] === null ? '' : patch[key]).trim();
  }
  for (const k of ORDER) str(k);

  // 录像目录必须始终是一个明确的真实路径：留空表示沿用当前生效目录，
  // 避免网页写空值、重启后 cmd/main 另用一套默认目录，造成两套配置打架。
  if (!v.VIDEO_DIR) v.VIDEO_DIR = cur.VIDEO_DIR || cfg.videoDir;

  // 录像目录：必须是飞牛存储卷上的绝对路径，且已存在、可写
  const dir = v.VIDEO_DIR;
  if (dir) {
    if (!path.isAbsolute(dir)) errors.VIDEO_DIR = '必须是绝对路径';
    else if ((fnos.IS_WIN ? /["'`$;|&<>\r\n\t]/ : /["'`$;|&<>\\\r\n\t]/).test(dir) || dir.includes('..')) {
      errors.VIDEO_DIR = '路径含有非法字符';
    }
    else if (!fnos.IS_WIN && !isAllowedDir(dir)) errors.VIDEO_DIR = '只允许飞牛存储卷上的目录（/vol*、/mnt/*、/volume* 或应用已授权目录）';
    else if (dir === '/') errors.VIDEO_DIR = '不能把录像放在根目录';
    else if (!fnos.existsDir(dir)) errors.VIDEO_DIR = '目录不存在，请先在飞牛「文件管理」中创建并授权';
    else if (!fnos.writableDir(dir)) errors.VIDEO_DIR = '目录不可写，请在飞牛「应用设置 → 授权文件夹」中给读写权限';
  }

  if (!SEGMENTS.includes(v.SEGMENT_MINUTES)) errors.SEGMENT_MINUTES = '可选值：' + SEGMENTS.join('/') + ' 分钟';
  if (!TIMEZONES.includes(v.TIMEZONE)) errors.TIMEZONE = '时区不合法';
  if (!POLICIES.includes(v.DISK_FULL_POLICY)) errors.DISK_FULL_POLICY = '只能选覆盖最早录像或停止录像';

  // 录像盘最大占用（GB）：0 = 不限制；>0 = NVR 自身目录占用达到上限就回收/停录
  const sg = parseInt(v.STORAGE_MAX_GB, 10);
  if (!Number.isFinite(sg) || sg < 0) errors.STORAGE_MAX_GB = '录像盘最大占用需为 0（不限制）或正整数（GB）';
  else if (sg > 1024 * 1024) errors.STORAGE_MAX_GB = '数值过大，请确认单位是否为 GB';
  else v.STORAGE_MAX_GB = String(sg);

  const days = parseInt(v.RETENTION_DAYS, 10);
  if (!Number.isFinite(days) || days < 1 || days > 365) errors.RETENTION_DAYS = '保留天数需在 1-365 之间';
  else v.RETENTION_DAYS = String(days);

  v.ONVIF_DISCOVER = (v.ONVIF_DISCOVER === '0' || v.ONVIF_DISCOVER === 'false') ? '0' : '1';
  v.IP_FOLLOW = (v.IP_FOLLOW === '0' || v.IP_FOLLOW === 'false') ? '0' : '1';
  v.HTTPS_ENABLED = (v.HTTPS_ENABLED === '0' || v.HTTPS_ENABLED === 'false') ? '0' : '1';
  v.RTSP_PROXY = (v.RTSP_PROXY === '0' || v.RTSP_PROXY === 'false') ? '0' : '1';
  const proxyIdle = parseInt(v.RTSP_PROXY_IDLE, 10);
  if (!Number.isFinite(proxyIdle) || proxyIdle < 5 || proxyIdle > 600) {
    errors.RTSP_PROXY_IDLE = '空闲停流需在 5-600 秒之间';
  } else v.RTSP_PROXY_IDLE = String(proxyIdle);
  if (!HTTP_MODES.includes(v.HTTP_MODE)) errors.HTTP_MODE = '可选值：both / redirect';
  else if (v.HTTP_MODE === 'redirect' && v.HTTPS_ENABLED === '0') {
    errors.HTTP_MODE = '「只跳转 https」需要先启用 HTTPS';
  }

  // 网段：只允许 IP/前缀/范围及分隔符，避免把任意字符串带进扫描器
  v.SCAN_SUBNETS = String(v.SCAN_SUBNETS || '').trim();
  if (v.SCAN_SUBNETS.length > 200 || /[^0-9.,\/\-\s]/.test(v.SCAN_SUBNETS)) {
    errors.SCAN_SUBNETS = '只能填 IP 网段，多个用逗号分隔，例如 192.168.1.0/24,10.0.0.0/16';
  }
  const scanPorts = String(v.SCAN_PORTS || '').split(/[,，\s]+/).filter(Boolean).map(Number);
  if (!scanPorts.length || scanPorts.length > 8 ||
      scanPorts.some((n) => !Number.isInteger(n) || n < 1 || n > 65535)) {
    errors.SCAN_PORTS = '最多 8 个端口，每个需在 1-65535 之间，例如 554,8554';
  } else {
    v.SCAN_PORTS = Array.from(new Set(scanPorts)).join(',');
  }
  const maxHosts = parseInt(v.SCAN_MAX_HOSTS, 10);
  if (!Number.isFinite(maxHosts) || maxHosts < 1 || maxHosts > 4096) errors.SCAN_MAX_HOSTS = '最多扫描主机数需在 1-4096 之间';
  else v.SCAN_MAX_HOSTS = String(maxHosts);
  const probeMs = parseInt(v.PROBE_TIMEOUT_MS, 10);
  if (!Number.isFinite(probeMs) || probeMs < 1000 || probeMs > 30000) errors.PROBE_TIMEOUT_MS = '测试连接超时需在 1000-30000 毫秒之间';
  else v.PROBE_TIMEOUT_MS = String(probeMs);
  v.DEFAULT_RECORD = (v.DEFAULT_RECORD === '0' || v.DEFAULT_RECORD === 'false') ? '0' : '1';
  if (!PROBE_REQUIRES.includes(v.PROBE_REQUIRE)) errors.PROBE_REQUIRE = '可选值：off / warn / required';

  const ports = {
    ALT_PORT: '备用 Web 端口', HTTPS_PORT: 'HTTPS 端口',
    RTSP_PORT: 'RTSP 端口', HLS_PORT: 'HLS 端口',
    API_PORT: '引擎 API 端口', RTMP_PORT: '转码推流端口',
  };
  const used = new Set([Number(cfg.port)]);
  for (const k of Object.keys(ports)) {
    const n = parseInt(v[k], 10);
    if (!Number.isFinite(n) || n < 1 || n > 65535) { errors[k] = ports[k] + '需在 1-65535 之间'; continue; }
    if (used.has(n)) { errors[k] = ports[k] + '与其他端口重复'; continue; }
    used.add(n);
    v[k] = String(n);
  }

  // 转码参数：并发上限决定同时能有几路 H.265 被转成 H.264。
  // 实际并发还会被「物理核 × CPU 预算」再压一道，避免 htop 里线程开满。
  const tmax = parseInt(v.TRANSCODE_MAX, 10);
  if (!Number.isFinite(tmax) || tmax < 1 || tmax > 8) errors.TRANSCODE_MAX = '同时转码路数需在 1-8 之间';
  else v.TRANSCODE_MAX = String(tmax);

  if (!QUALITIES.includes(v.TRANSCODE_QUALITY)) errors.TRANSCODE_QUALITY = '画质档位不合法';
  const idle = parseInt(v.TRANSCODE_IDLE, 10);
  if (!Number.isFinite(idle) || idle < 5 || idle > 600) errors.TRANSCODE_IDLE = '空闲回收需在 5-600 秒之间';
  else v.TRANSCODE_IDLE = String(idle);
  const grace = parseInt(v.TRANSCODE_GRACE, 10);
  if (!Number.isFinite(grace) || grace < 2 || grace > 60) errors.TRANSCODE_GRACE = '启动宽限需在 2-60 秒之间';
  else v.TRANSCODE_GRACE = String(grace);

  const scale = parseInt(v.TRANSCODE_SCALE, 10);
  if (!Number.isFinite(scale) || (scale !== 0 && (scale < 240 || scale > 2160))) {
    errors.TRANSCODE_SCALE = '分辨率填 0（不缩放）或 240-2160 之间的高度';
  } else v.TRANSCODE_SCALE = String(scale);
  const tfps = parseInt(v.TRANSCODE_FPS, 10);
  if (!Number.isFinite(tfps) || tfps < 5 || tfps > 60) errors.TRANSCODE_FPS = '帧率需在 5-60 之间';
  else v.TRANSCODE_FPS = String(tfps);
  const br = parseInt(v.TRANSCODE_BITRATE, 10);
  if (!Number.isFinite(br) || br < 300 || br > 12000) errors.TRANSCODE_BITRATE = '目标码率需在 300-12000 kbps 之间';
  else v.TRANSCODE_BITRATE = String(br);
  const mr = parseInt(v.TRANSCODE_MAXRATE, 10);
  if (!Number.isFinite(mr) || mr < 300 || mr > 16000) errors.TRANSCODE_MAXRATE = '码率上限需在 300-16000 kbps 之间';
  else if (Number.isFinite(br) && mr < br) errors.TRANSCODE_MAXRATE = '码率上限不能小于目标码率';
  else v.TRANSCODE_MAXRATE = String(mr);
  const cp = parseInt(v.TRANSCODE_CPU_PERCENT, 10);
  if (!Number.isFinite(cp) || cp < 10 || cp > 100) errors.TRANSCODE_CPU_PERCENT = 'CPU 预算需在 10-100% 之间';
  else v.TRANSCODE_CPU_PERCENT = String(cp);
  if (!SOURCES.includes(v.TRANSCODE_SOURCE)) errors.TRANSCODE_SOURCE = '可选值：auto / sub / main';
  if (!ACCELS.includes(v.TRANSCODE_ACCEL)) errors.TRANSCODE_ACCEL = '可选值：auto / off';

  // 摄像机时间自动校准
  v.AUTO_SYNC_TIME = (v.AUTO_SYNC_TIME === '1' || v.AUTO_SYNC_TIME === 'true') ? '1' : '0';
  const ats = parseInt(v.AUTO_SYNC_TIME_THRESHOLD, 10);
  if (!Number.isFinite(ats) || ats < 5 || ats > 86400) {
    errors.AUTO_SYNC_TIME_THRESHOLD = '校时偏差阈值需在 5-86400 秒之间';
  } else v.AUTO_SYNC_TIME_THRESHOLD = String(ats);
  const ati = parseInt(v.AUTO_SYNC_TIME_INTERVAL, 10);
  if (!Number.isFinite(ati) || ati < 1 || ati > 168) {
    errors.AUTO_SYNC_TIME_INTERVAL = '校时巡检周期需在 1-168 小时之间';
  } else v.AUTO_SYNC_TIME_INTERVAL = String(ati);

  return { values: v, errors };
}

function isAllowedDir(dir) {
  const env = fnos.trimEnv();
  const roots = [
    /^\/vol\d+(\/|$)/, /^\/volume\d+(\/|$)/, /^\/mnt\//, /^\/media\//,
  ];
  if (roots.some((re) => re.test(dir))) return true;
  const allowed = env.sharePaths.concat(env.pkgVar ? [env.pkgVar] : [], env.pkgHome ? [env.pkgHome] : []);
  return allowed.some((p) => dir === p || dir.startsWith(p.replace(/\/$/, '') + '/'));
}

/** 原子写盘，保留文件里我们不认识的键（向前兼容） */
function write(values, cfg) {
  const file = fileOf(cfg);
  const existing = (() => { try { return fs.readFileSync(file, 'utf8'); } catch (_) { return ''; } })();
  const extras = [];
  for (const line of existing.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    if (!Object.prototype.hasOwnProperty.call(DEFAULTS, k) && !extras.some((l) => l.startsWith(k + '='))) {
      extras.push(line.trim());
    }
  }
  const lines = ['# OneNVR 配置（飞牛应用向导与网页共用）']
    .concat(ORDER.map((k) => k + '=' + values[k]))
    .concat(extras);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, lines.join('\n') + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

/** 把配置立即映射到运行时 cfg（端口/时区类需重启服务） */
function applyTo(cfg, v) {
  if (v.VIDEO_DIR) cfg.videoDir = v.VIDEO_DIR;
  cfg.timezone = v.TIMEZONE === 'auto' ? (process.env.TZ || cfg.timezone) : v.TIMEZONE;
  cfg.record.segmentMinutes = Number(v.SEGMENT_MINUTES);
  cfg.record.defaultRetentionDays = Number(v.RETENTION_DAYS);
  cfg.diskFullPolicy = v.DISK_FULL_POLICY;
  cfg.storageMaxGB = Number(v.STORAGE_MAX_GB);
  cfg.onvifDiscover = v.ONVIF_DISCOVER === '1';
  cfg.ipFollow = v.IP_FOLLOW === '1';
  cfg.scan = Object.assign({}, cfg.scan, {
    subnets: v.SCAN_SUBNETS,
    ports: v.SCAN_PORTS,
    maxHosts: Number(v.SCAN_MAX_HOSTS),
    probeTimeoutMs: Number(v.PROBE_TIMEOUT_MS),
    defaultRecord: v.DEFAULT_RECORD === '1',
    probeRequire: v.PROBE_REQUIRE,
  });
  cfg.altPort = Number(v.ALT_PORT);
  cfg.tls = Object.assign({}, cfg.tls, {
    enabled: v.HTTPS_ENABLED !== '0',
    port: Number(v.HTTPS_PORT),
  });
  // 这项是请求级判断，保存后即时生效，不需要重启
  cfg.httpMode = v.HTTP_MODE === 'redirect' ? 'redirect' : 'both';
  cfg.mediamtx.rtspPort = Number(v.RTSP_PORT);
  cfg.mediamtx.hlsPort = Number(v.HLS_PORT);
  cfg.mediamtx.apiPort = Number(v.API_PORT);
  cfg.mediamtx.rtmpPort = Number(v.RTMP_PORT);
  // 兼容层开关可在网页保存后即时生效，无需重启应用
  cfg.rtspProxy = v.RTSP_PROXY !== '0';
  cfg.rtspProxyIdleSeconds = Number(v.RTSP_PROXY_IDLE);
  // 回放索引开关：请求级判断，保存后即时生效，不需要重启应用/引擎
  cfg.playbackIndex = v.PLAYBACK_INDEX !== '0';
  cfg.transcode.maxSessions = Number(v.TRANSCODE_MAX);
  cfg.transcode.quality = v.TRANSCODE_QUALITY;
  cfg.transcode.idleSeconds = Number(v.TRANSCODE_IDLE);
  cfg.transcode.graceSeconds = Number(v.TRANSCODE_GRACE);
  cfg.transcode.scale = Number(v.TRANSCODE_SCALE);
  cfg.transcode.fps = Number(v.TRANSCODE_FPS);
  cfg.transcode.bitrate = Number(v.TRANSCODE_BITRATE);
  cfg.transcode.maxrate = Number(v.TRANSCODE_MAXRATE);
  cfg.transcode.cpuPercent = Number(v.TRANSCODE_CPU_PERCENT);
  cfg.transcode.source = v.TRANSCODE_SOURCE;
  cfg.transcode.accel = v.TRANSCODE_ACCEL;
  // 自动校时：请求级判断，scheduler 每轮读 cfg，保存后即时生效（周期项下一次巡检起）
  cfg.autoSyncTime = {
    enabled: v.AUTO_SYNC_TIME === '1',
    thresholdSec: Number(v.AUTO_SYNC_TIME_THRESHOLD),
    intervalHours: Number(v.AUTO_SYNC_TIME_INTERVAL),
  };
  cfg.mediaDir = path.join(cfg.dataDir, 'media');
  cfg.mediamtxConf = path.join(cfg.mediaDir, 'mediamtx.yml');
}

/** 转成前端字段 */
function toPublic(v, cfg, file) {
  return {
    file,
    onFnos: fnos.platform().onFnos,
    videoDir: cfg.videoDir,
    configuredVideoDir: v.VIDEO_DIR,
    timezone: v.TIMEZONE,
    segmentMinutes: Number(v.SEGMENT_MINUTES),
    retentionDays: Number(v.RETENTION_DAYS),
    diskFullPolicy: v.DISK_FULL_POLICY,
    storageMaxGB: Number(v.STORAGE_MAX_GB),
    onvifDiscover: v.ONVIF_DISCOVER === '1',
    ipFollow: v.IP_FOLLOW === '1',
    scanSubnets: v.SCAN_SUBNETS,
    scanPorts: v.SCAN_PORTS,
    scanMaxHosts: Number(v.SCAN_MAX_HOSTS),
    probeTimeoutMs: Number(v.PROBE_TIMEOUT_MS),
    defaultRecord: v.DEFAULT_RECORD === '1',
    probeRequire: v.PROBE_REQUIRE,
    altPort: Number(v.ALT_PORT),
    httpsEnabled: v.HTTPS_ENABLED !== '0',
    httpsPort: Number(v.HTTPS_PORT),
    httpMode: v.HTTP_MODE === 'redirect' ? 'redirect' : 'both',
    rtspPort: Number(v.RTSP_PORT),
    hlsPort: Number(v.HLS_PORT),
    apiPort: Number(v.API_PORT),
    rtmpPort: Number(v.RTMP_PORT),
    rtspProxy: v.RTSP_PROXY !== '0',
    rtspProxyIdle: Number(v.RTSP_PROXY_IDLE),
    playbackIndex: v.PLAYBACK_INDEX !== '0',
    transcodeMax: Number(v.TRANSCODE_MAX),
    transcodeQuality: v.TRANSCODE_QUALITY,
    transcodeIdle: Number(v.TRANSCODE_IDLE),
    transcodeGrace: Number(v.TRANSCODE_GRACE),
    transcodeScale: Number(v.TRANSCODE_SCALE),
    transcodeFps: Number(v.TRANSCODE_FPS),
    transcodeBitrate: Number(v.TRANSCODE_BITRATE),
    transcodeMaxrate: Number(v.TRANSCODE_MAXRATE),
    transcodeCpuPercent: Number(v.TRANSCODE_CPU_PERCENT),
    transcodeSource: v.TRANSCODE_SOURCE,
    transcodeAccel: v.TRANSCODE_ACCEL,
    autoSyncTime: v.AUTO_SYNC_TIME === '1',
    autoSyncTimeThreshold: Number(v.AUTO_SYNC_TIME_THRESHOLD),
    autoSyncTimeInterval: Number(v.AUTO_SYNC_TIME_INTERVAL),
    webPort: cfg.port,
    // 这些改动在 Node 进程内即时生效；端口与主服务监听需重启应用
    needRestart: false,
  };
}

module.exports = {
  DEFAULTS, SEGMENTS, TIMEZONES, POLICIES, QUALITIES, SOURCES, PROBE_REQUIRES, HTTP_MODES,
  fileOf, read, validate, write, applyTo, toPublic, isAllowedDir,
};
