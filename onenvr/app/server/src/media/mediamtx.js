'use strict';

/**
 * MediaMTX（MIT 许可，可商用）进程管理与 API 客户端。
 *
 * 设计要点：
 * 1) MediaMTX 的所有监听地址都绑定 127.0.0.1，对外只暴露本服务的 8080 端口。
 *    外部访问实况走 /hls/* 反向代理，回放走 /api/playback/*。
 * 2) 通道 → path 一一对应：通道 3 主码流 = path "ch03"，子码流 = "ch03_sub"。
 * 3) 录像开关随录像计划动态 PATCH，不需要重启 MediaMTX。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const log = require('../util/log');
const secret = require('../util/secret');
// B1：引擎能力探测（版本相关怪癖的单一真源）；B2：二进制完整性校验
const caps = require('./mediamtxCaps');

let child = null;
let starting = false;
let restartTimer = null;
let stopping = false;
let restarts = 0;
// 引擎 pidfile 所在目录（start 时从 cfg.mediaDir 填入），stop/exit 时据此清理
let mediaDir = null;
// 引擎是否可用：可能是本进程 spawn 的，也可能是复用的既有实例
let engineReady = false;

/**
 * 「这一路现在到底该不该录」的唯一权威在调度器手里（计划时段 + 移动保持 + 手动录像），
 * **不是 record_mode**：motion 模式在「计划是 motion 时段、但此刻没人动」时必须不录。
 * 所以写配置（buildConfig / buildPathConf）时由这里回调问 scheduler.js。
 *
 * 【2.1.18 修】此前两处一律写 `record: record_mode !== 'off'`，于是 motion 模式的通道
 * 「改一次通道 / 启停一次 / 引擎重启」就被重新下发成 record:true，而调度器的 applied
 * 缓存里还记着 false（它以为已经按计划关掉了）→ 之后每轮 tick 都判定「状态一致」→
 * 再也不纠正 → 这一路从此一直录。实测 2.1.17：ch01/ch03 从 12:08 连续录到 13:30
 * （每路 50+ 段/小时），而事件表里一行都没有。
 */
let desiredResolver = null;
function setDesiredResolver(fn) { desiredResolver = typeof fn === 'function' ? fn : null; }
function desiredNow(name) {
  try { return !!(desiredResolver && desiredResolver(name)); } catch (_) { return false; }
}

function y(v) {
  if (v === true) return 'yes';
  if (v === false) return 'no';
  if (typeof v === 'number') return String(v);
  return JSON.stringify(String(v));
}

function pathName(ch, profile) {
  const n = 'ch' + String(ch.idx).padStart(2, '0');
  return profile === 'sub' ? n + '_sub' : n;
}

function sourceOf(ch, profile) {
  if (profile === 'sub') return ch.sub_url || '';
  return ch.main_url || '';
}

/** 转码输出 path：ffmpeg 把 H.264 结果用 RTMP 推回引擎的这些名字 */
function transcodeName(ch, profile) {
  const n = 'tc' + String(ch.idx).padStart(2, '0');
  return profile === 'sub' ? n + '_sub' : n;
}

/** 回放转码输出 path：一段 H.265 录像转码后从这里出 HLS */
function playbackName(ch) {
  return 'pb' + String(ch.idx).padStart(2, '0');
}

/** 预声明的「接收转码推流」path，不拉摄像机、不录像，只有 ffmpeg 推流时才活跃 */
function publisherPaths(ch) {
  return [transcodeName(ch, 'main'), transcodeName(ch, 'sub'), playbackName(ch)];
}

/**
 * 生成 mediamtx.yml
 */
function buildConfig(cfg, channels) {
  const segMin = Math.max(1, Number(cfg.record.segmentMinutes) || 5);
  const segDur = segMin >= 60 ? Math.round(segMin / 60) + 'h' : segMin + 'm';
  const lines = [];

  lines.push('# 由 NVR 内核自动生成，请勿手工修改');
  lines.push('logLevel: info');
  lines.push('logDestinations: [stdout, file]');
  lines.push('logFile: ' + y(path.join(cfg.logDir, 'mediamtx.log')));
  lines.push('');

  // API 仅本机
  lines.push('api: yes');
  lines.push('apiAddress: 127.0.0.1:' + cfg.mediamtx.apiPort);
  lines.push('metrics: no');
  lines.push('pprof: no');
  lines.push('playback: yes');
  lines.push('playbackAddress: 127.0.0.1:' + (cfg.mediamtx.apiPort + 3));
  lines.push('');

  // 协议开关：RTSP 拉源、HLS 出流、RTMP 只用于本机 ffmpeg 回推转码结果，
  // 三者都绑 127.0.0.1，对外仍只有本服务的 8080 一个端口。
  lines.push('rtsp: yes');
  lines.push('rtspAddress: 127.0.0.1:' + cfg.mediamtx.rtspPort);
  // 只走 TCP 拉流，避免开一堆 UDP 端口
  lines.push('rtspTransports: [tcp]');
  lines.push('rtmp: yes');
  lines.push('rtmpAddress: 127.0.0.1:' + (cfg.mediamtx.rtmpPort || 1935));
  // 必须是带引号的字符串：MediaMTX 该字段是字符串枚举，
  // YAML 会把裸 no 解析成布尔 false，导致引擎启动即报
  // 「cannot unmarshal bool into Go value of type conf.alias」后退出。
  lines.push('rtmpEncryption: "no"');
  lines.push('hls: yes');
  lines.push('hlsAddress: 127.0.0.1:' + cfg.mediamtx.hlsPort);
  // hlsVariant 取引擎能力里「我们选定」的那个值（B1：集中管理，升级引擎只改 caps）。
  // 经二进制校验，随包 v1.21.3 实际支持 mpegts 与 fmp4 两种 HLS 变体。这里选 fmp4：
  // 分片更紧凑、效率更高，浏览器 hls.js 与 Android 7+ 原生 VideoView 均原生支持。
  // 仅 lowLatency（LL-HLS，200ms part）才是原生 VideoView 解不了的 —— 那个需 B3
  // （撤掉原生双栈、改 WebView+hls.js）才能用；本系统不使用 lowLatency。
  lines.push('hlsVariant: ' + caps.capsFor().preferredHlsVariant);
  lines.push('hlsSegmentDuration: 1s');
  lines.push('hlsSegmentCount: 7');
  lines.push('hlsAlwaysRemux: no');
  // WebRTC（WHEP）：低延迟实况。HTTP 握手端口只绑本机，由本服务 /webrtc/* 反代，
  // 对外仍然只有 8080；但 ICE 必须用 UDP，得监听 0.0.0.0，否则浏览器收不到媒体包。
  // 关掉：NVR_WEBRTC=0（配置里 webrtc: false），前端会自动退回 HLS。
  lines.push('webrtc: ' + (cfg.mediamtx.webrtc === false ? 'no' : 'yes'));
  if (cfg.mediamtx.webrtc !== false) {
    lines.push('webrtcAddress: 127.0.0.1:' + cfg.mediamtx.webrtcPort);
    lines.push('webrtcLocalUDPAddress: :' + (cfg.mediamtx.webrtcUdpPort || 8189));
    // 候选地址取自本机网卡（NAS 的局域网 IP），同一局域网内的浏览器才能直连
    lines.push('webrtcIPsFromInterfaces: yes');
  }
  lines.push('srt: no');
  lines.push('moq: no');
  lines.push('');

  // 认证：只允许本机（反代来源）访问；外部一律拒绝
  // 注意：新版 MediaMTX 已移除 authMethod 字段，这里只写 authInternalUsers
  lines.push('authInternalUsers:');
  lines.push('  - user: any');
  lines.push('    ips: ["127.0.0.1", "::1"]');
  lines.push('    permissions:');
  lines.push('      - action: api');
  lines.push('      - action: read');
  lines.push('      - action: playback');
  // ffmpeg 从本机回推（默认 RTSP 原样流，视频 copy；flv 回退才是 RTMP 转码流），必须允许 publish
  lines.push('      - action: publish');
  lines.push('  - user: any');
  lines.push('    permissions: []');
  lines.push('');

  lines.push('paths:');
  let any = false;
  for (const ch of channels) {
    if (!ch.enabled) continue;
    for (const profile of ['main', 'sub']) {
      const src = sourceOf(ch, profile);
      if (!src) continue;
      any = true;
      const name = pathName(ch, profile);
      // 注意：MediaMTX 的 recordPath 是「文件路径模板」且必须包含 %path，扩展名自动追加
      // v1.0.7 起按天分目录：<videoDir>/%path/%Y-%m-%d/%Y-%m-%d_%H-%M-%S-%f_%z
      // 引擎会自己建日期目录；文件名仍以日期开头，util/recname 从文件名解析起点不受影响。
      // 目录里同时兼容旧版扁平文件（工具层见 util/reclayout.js）。
      const recTemplate = path.join(cfg.videoDir, '%path', '%Y-%m-%d', '%Y-%m-%d_%H-%M-%S-%f_%z')
        .split(path.sep).join('/');
      // 子码流只用于实况，永不录像；主码流按通道录像模式决定
      const shouldRecord = profile === 'main' && ch.record_mode !== 'off';
      lines.push('  ' + name + ':');
      const proxied = cfg.rtspProxy !== false;
      if (proxied) {
        // RTSP 拉流兼容层：某些 IPC 的 PLAY 响应畸形会让 gortsplib 立刻断开
        // （expected '\n', got 'd'），改由 ffmpeg 拉流后推到本 path。
        // 0.3.51 起默认 RTSP 推流：视频 copy，H.265/H.264 都原样透传、零转码；
        // source: publisher 不挑推流协议，RTMP 仍可作 NVR_RTSP_PUSH=flv 应急回退。
        // 详见 src/media/rtsp-proxy.js。
        lines.push('    source: publisher');
      } else {
        lines.push('    source: ' + y(src));
      }
      // 代理模式下 path 等 publisher 推流。拉流进程现在由 rtsp-proxy 按需启停
      // （有人看才起、空闲回收、录像路常驻），无 publisher 时 path 会是 not-ready，
      // 但状态接口会用 standby 标记区分「主动停流」与「设备离线」，不会误报离线。
      lines.push('    sourceOnDemand: ' + (proxied ? 'no' : (shouldRecord ? 'no' : 'yes')));
      lines.push('    sourceOnDemandCloseAfter: 60s');
      // RTSP over TCP：跨网段场景必须保留 TCP（UDP 的 RTP 端口跨网段极难穿透）。
      // rtspKeepalivePeriod 仅更高版本 MediaMTX 支持（B1 由 caps 控制），v1.21.3 写入即
      // 在加载阶段 fatal 退出（json: unknown field "rtspKeepalivePeriod"，code=1）。
      // 代理模式下引擎不直接拉 RTSP，此字段无意义，不写。
      if (!proxied) {
        lines.push('    rtspTransport: tcp');
        if (caps.capsFor().supportsRtspKeepalive) lines.push('    rtspKeepalivePeriod: 5s');
      }
      lines.push('    recordPath: ' + y(recTemplate));
      lines.push('    recordFormat: fmp4');
      lines.push('    recordPartDuration: 1s');
      lines.push('    recordSegmentDuration: ' + segDur);
      lines.push('    recordDeleteAfter: ' +
        (Number(ch.retention_days) || cfg.record.defaultRetentionDays) + 'd');
      lines.push('    record: ' + (shouldRecord && desiredNow(name) ? 'yes' : 'no'));
      lines.push('');
    }

    // 预先登记「接收转码推流」的空路径：ffmpeg 只在用户点转码时才启动，
    // 推到这些名字上。overridePublisher 让重连/拖动进度时能顶掉旧推流。
    for (const tname of publisherPaths(ch)) {
      lines.push('  ' + tname + ':');
      lines.push('    source: publisher');
      lines.push('    record: no');
      lines.push('    overridePublisher: yes');
      lines.push('');
    }
  }

  if (!any) {
    lines.push('  # 暂无启用通道');
    lines.push('  __placeholder__:');
    lines.push('    source: publisher');
    lines.push('    record: no');
    lines.push('');
  }

  return lines.join('\n');
}

function writeConfig(cfg, channels) {
  fs.mkdirSync(cfg.mediaDir, { recursive: true });
  const content = buildConfig(cfg, channels);
  // 引擎必须拿到明文 RTSP 地址才能拉流，所以这里不能加密；
  // 用 0600 把配置文件锁死到应用自身，避免同机其它账号读到摄像机密码。
  // 数据库里存的是密文，见 util/secret.js。
  fs.writeFileSync(cfg.mediamtxConf, content, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(cfg.mediamtxConf, 0o600); } catch (_) {}
  return content;
}

/** 极简 HTTP 客户端（仅本机 API 用） */
function apiRequest(cfg, method, apiPath, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined || body === null ? null : Buffer.from(
      typeof body === 'string' ? body : JSON.stringify(body), 'utf8'
    );
    const headers = {};
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const req = http.request({
      host: '127.0.0.1',
      port: cfg.mediamtx.apiPort,
      method,
      path: apiPath,
      headers,
      timeout: timeoutMs || 4000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 400) {
          const err = new Error('MediaMTX API ' + method + ' ' + apiPath + ' → ' + res.statusCode + ' ' + text.slice(0, 300));
          err.status = res.statusCode;
          reject(err);
          return;
        }
        if (!text) return resolve(null);
        try { resolve(JSON.parse(text)); } catch (_) { resolve(text); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('MediaMTX API 超时')); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function ping(cfg) {
  try {
    await apiRequest(cfg, 'GET', '/v3/config/global/get', null, 1500);
    return true;
  } catch (_) {
    return false;
  }
}

async function waitReady(cfg, ms) {
  const deadline = Date.now() + (ms || 12000);
  while (Date.now() < deadline) {
    if (await ping(cfg)) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

function exists(cfg) {
  try {
    return fs.existsSync(cfg.mediamtx.bin);
  } catch (_) { return false; }
}

/**
 * 清理残留的 MediaMTX 进程（仅 Linux / NAS）。
 *
 * 真机故障复盘：引擎启动失败后偶尔留下「半死」进程，只占着当时的 RTSP 监听端口、
 * 却不监听 API 端口。此时 ping() 检测不到它，而应用内部的重启循环直接调 start()
 * （不经过 fnOS 的 cmd/main，也就不会执行那里的 pkill），于是每次新进程都在
 * RTSP listener 上 bind 失败 → 无限重启、被占端口越堆越多，表现就是「流媒体未启动」。
 * 这里在真正 spawn 前主动清一次，打破死锁。只匹配本应用自带二进制的完整路径，
 * 不会误伤系统里其它流媒体服务；pkill 不存在或无匹配进程时静默跳过，由端口避让兜底。
 */
function killOrphans(cfg) {
  const bin = cfg.mediamtx && cfg.mediamtx.bin;
  if (!bin) return;
  try {
    require('child_process').execSync(
      'pkill -9 -f ' + JSON.stringify(bin), { timeout: 4000, stdio: 'ignore' });
    log.warn('已清理残留的 MediaMTX 进程（避免 RTSP 端口被占用）');
  } catch (_) {}
}

/**
 * 用 Node 真正尝试 bind 每个端口（比 TCP 连通探测更贴近 MediaMTX 的实际行为），
 * 被占用就向后寻找空闲端口。只修改运行时 cfg.mediamtx.*，随后的 writeConfig
 * 会据此生成 mediamtx.yml；所有引用者（HLS 代理 / 转码 / 移动侦测 / 前端地址）
 * 都读同一份 cfg，自动跟随。playback 地址 = apiPort + 3，须一并避开。
 */
async function resolvePorts(cfg) {
  const net = require('net');
  const m = cfg.mediamtx;
  if (!m) return;
  const canBind = (p) => new Promise((res) => {
    const s = net.createServer();
    s.once('error', () => { try { s.close(); } catch (_) {} res(false); });
    s.once('listening', () => { s.close(() => res(true)); });
    s.listen(p, '127.0.0.1');
  });
  const used = new Set();
  const pick = async (key, fallback) => {
    const before = Number(m[key]) || fallback;
    let p = before;
    let after = before;
    for (let guard = 0; guard < 200; guard++) {
      if (!used.has(p) && await canBind(p)) { after = p; break; }
      p = p >= 65535 ? 1024 : p + 1;
    }
    m[key] = after;
    used.add(after);
    if (after !== before) {
      log.warn('端口 ' + before + ' 被占用，' + key + ' 自动避让为 ' + after);
    }
    return after;
  };
  const api = await pick('apiPort', 9997);
  used.add(api + 3); // playback 监听 = apiPort + 3
  await pick('rtspPort', 8554);
  await pick('hlsPort', 8888);
  await pick('rtmpPort', 1935);
}

// ---- A1：引擎「兄弟进程」支持（detached + pidfile 认领） ----
// 引擎以 detached 方式运行（独立进程组），不再随 Node 的进程组一起被 kill；
// 通过 mediamtx.pid 记录 PID，Node 重启时可按 pidfile 重新认领句柄，实现无中断接管。

function pidFilePath() {
  return path.join(mediaDir || '.', 'mediamtx.pid');
}

function isProcAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

// 仅 Linux：读取 /proc/<pid>/cmdline 确认该进程确实是我们的 MediaMTX，
// 避免 pidfile 指向无关进程时被误认领。Windows 无 /proc，退化成仅 isProcAlive。
function cmdlineMatches(pid, bin) {
  if (process.platform === 'win32') return true;
  try {
    const cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8');
    return cmd.indexOf(bin) !== -1;
  } catch (_) { return false; }
}

// 为「按 pidfile 重新认领」构造最小 ChildProcess 句柄：只实现 stop/rebuild 需要的 kill/pid。
function makePidHandle(pid) {
  return {
    pid,
    exitCode: null,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    on() { return this; },
    kill(sig) { try { process.kill(pid, sig || 'SIGTERM'); } catch (_) {} },
  };
}

async function reattachFromPidfile(cfg) {
  try {
    if (!mediaDir) return false;
    const pf = pidFilePath();
    if (!fs.existsSync(pf)) return false;
    const pid = parseInt(fs.readFileSync(pf, 'utf8').toString().trim(), 10);
    if (!pid || !isProcAlive(pid)) return false;
    if (!cmdlineMatches(pid, cfg.mediamtx.bin)) return false;
    child = makePidHandle(pid);
    log.info('已按 pidfile 重新认领 MediaMTX 句柄（pid=' + pid + '），不重启引擎');
    return true;
  } catch (_) { return false; }
}

function writePidFile(pid) {
  try { fs.writeFileSync(pidFilePath(), String(pid), { mode: 0o644 }); } catch (_) {}
}

function clearPidFile() {
  try { fs.unlinkSync(pidFilePath()); } catch (_) {}
}

async function start(cfg, channels) {
  if (!cfg.mediamtx.enabled) {
    log.warn('MediaMTX 已禁用（配置 mediamtx.enabled=false），实况与录像不可用');
    return { started: false, reason: 'disabled' };
  }
  if (!exists(cfg)) {
    log.warn('未找到 MediaMTX 可执行文件：' + cfg.mediamtx.bin);
    return { started: false, reason: 'missing-binary' };
  }
  if (child) return { started: true, reason: 'already-running' };
  if (starting) return { started: false, reason: 'starting' };
  mediaDir = cfg.mediaDir;

  // A1：引擎以「兄弟进程」方式运行（detached，独立进程组），不再随 Node 的进程组一起被 kill。
  // 走到这里 child 必为 null（上面 `if (child) return already-running` 已挡掉本进程自己管理的实例）。
  //
  // 优先「按 pidfile 重新认领」：若上一轮 Node 留下的引擎仍在跑（其 PID 与命令行均匹配），
  // 直接拿到句柄、不杀它、不打断流，实现无中断接管——这是「兄弟进程」相比旧「子进程」的关键收益。
  // 仅当 pidfile 无效/缺失（真正的孤儿）时才走 takeover：kill + respawn，保证本进程拿到真实
  // child 句柄、引擎受管（代价是重启时流中断几秒，与引擎重载等价，可接受）。
  if (await ping(cfg)) {
    if (await reattachFromPidfile(cfg)) {
      engineReady = true;
      restarts = 0;
      return { started: true, reason: 'reattached' };
    }
    log.warn('检测到非本进程管理的 MediaMTX 实例（孤儿），将由本进程接管并重启');
  }

  // B2：即将真正 spawn 二进制前，先校验其完整性（按 pidfile 认领的既有实例不受此限，
  // 因为它已经在跑、用的是当时的好二进制）。sidecar 缺失仅跳过；哈希不符则拒绝启动，
  // 强制「升级必须重新生成 pin」的显式流程。
  const integ = await caps.verifyBinaryIntegrity(cfg);
  if (!integ.ok) {
    log.error('MediaMTX 二进制完整性校验未通过（' + integ.reason + '），拒绝启动引擎');
    return { started: false, reason: 'integrity-failed' };
  }

  starting = true;
  stopping = false;

  // 启动前先清残留、再避让端口。两步必须在 writeConfig 之前完成，
  // 这样生成的 mediamtx.yml 用的就是最终实际端口，不会出现「配置写了 A、进程绑 B」。
  if (!cfg.isWin) {
    killOrphans(cfg);
    await new Promise((r) => setTimeout(r, 600)); // 等内核回收被占 socket
  }
  try {
    await resolvePorts(cfg);
  } catch (e) {
    log.warn('端口探测失败（不阻断启动，由引擎自行报错）：' + e.message);
  }

  // 引擎自身不做日志轮转：每次真正拉起前检查一次，避免 mediamtx.log 无限增长。
  // 只在 spawn 前做（上面「复用既有实例」分支不能动正在写的文件）。
  try {
    if (log.rotateIfLarge(path.join(cfg.logDir, 'mediamtx.log'), 10 * 1024 * 1024, 3)) {
      log.info('mediamtx.log 超过 10MB，已轮转');
    }
  } catch (_) {}

  writeConfig(cfg, channels);

  try {
    if (!cfg.isWin) {
      try { fs.chmodSync(cfg.mediamtx.bin, 0o755); } catch (_) {}
    }
  } catch (_) {}

  const args = [cfg.mediamtxConf];
  log.info('启动 MediaMTX：' + cfg.mediamtx.bin + ' ' + args.join(' '));

  try {
    child = spawn(cfg.mediamtx.bin, args, {
      cwd: cfg.mediaDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, { MTX_CONFIG_PATH: cfg.mediamtxConf }),
      detached: true,
    });
    // 独立进程组：Node 崩溃 / 被按进程组 kill 时引擎仍存活，实现「兄弟进程」式隔离。
    child.unref();
    writePidFile(child.pid);
  } catch (e) {
    starting = false;
    child = null;
    log.error('MediaMTX 启动失败', e);
    return { started: false, reason: 'spawn-error', error: e.message };
  }

  // 引擎输出缓冲：fatal 退出时进程太快，pipe 数据往往来不及写进日志，
  // 这里留一份最近输出，退出时一并 dump，确保能看到真实原因。
  const outputBuf = [];
  const collect = (d) => {
    for (const ln of d.toString().split(/\r?\n/)) {
      const t = ln.trim();
      if (!t) continue;
      outputBuf.push(secret.scrub(t));
      if (outputBuf.length > 120) outputBuf.shift();
    }
  };
  // 引擎日志可能带 RTSP source（含账号密码），落盘前一律抹掉 userinfo
  child.stdout.on('data', (d) => {
    collect(d);
    const t = d.toString().trim();
    if (t) log.debug('[mediamtx] ' + secret.scrub(t));
  });
  child.stderr.on('data', (d) => {
    collect(d);
    const t = d.toString().trim();
    if (t) log.warn('[mediamtx] ' + secret.scrub(t));
  });
  child.on('exit', (code, signal) => {
    log.warn('MediaMTX 退出 code=' + code + ' signal=' + signal);
    // 异常退出（code!=0）时把原因完整记下来，便于远程定位：
    // 1) 先是进程自身输出（fatal 往往发生在日志文件初始化之前，这是最可靠的一手信息）；
    // 2) 再补引擎落盘日志（配置在 cfg.logDir，不是 media 目录）。
    if (code !== 0 && !stopping && !signal) {
      for (const ln of outputBuf.slice(-40)) log.error('[mediamtx-crash:out] ' + ln);
      try {
        const mlog = path.join(cfg.logDir, 'mediamtx.log');
        if (fs.existsSync(mlog)) {
          const tail = fs.readFileSync(mlog, 'utf8').split(/\r?\n/).filter(Boolean).slice(-40);
          for (const ln of tail) log.error('[mediamtx-crash:log] ' + secret.scrub(ln));
        }
      } catch (e2) { log.error('[mediamtx-crash] 读取引擎日志失败：' + e2.message); }
    }
    child = null;
    engineReady = false;
    clearPidFile();
    starting = false;
    if (stopping) return;
    // 异常退出：退避重启，避免疯狂循环
    restarts++;
    // 连续失败过多说明有需要人工介入的环境问题（如端口被系统服务长期占用），
    // 拉长间隔避免每 20 秒刷屏；成功就绪时 restarts 会清零。
    const delay = restarts > 10 ? 60000 : Math.min(30000, 2000 * restarts);
    log.info('MediaMTX 将在 ' + delay + 'ms 后重启（第 ' + restarts + ' 次）');
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      if (!stopping) start(cfg, channels).catch((e) => log.error('MediaMTX 重启失败', e));
    }, delay);
    restartTimer.unref && restartTimer.unref();
  });

  // 必须等引擎 API 真正应答才标记「已就绪」。
  // 旧实现 spawn 成功就立刻置 engineReady=true，会把「加载配置 fatal / 端口 bind 失败
  // 后 1 秒内就退出」的实例误判成运行中；就绪判定用 /v3/config/global/get（v1.21.3 实测 200）。
  const spawned = child;
  const ready = await waitReady(cfg, 10000);
  if (!ready || child !== spawned || !spawned || spawned.exitCode !== null) {
    log.error('MediaMTX 启动后 API 未就绪（10s）或进程已退出，终止本次实例并重试');
    try { if (child) child.kill('SIGKILL'); } catch (_) {}
    starting = false;
    engineReady = false;
    return { started: false, reason: 'not-ready' };
  }
  restarts = 0; // 连续失败计数在成功就绪后清零
  starting = false;
  engineReady = true;
  log.info('MediaMTX 已就绪（API ' + cfg.mediamtx.apiPort
    + ' / RTSP ' + cfg.mediamtx.rtspPort + '）');
  // B1：引擎就绪后做一次版本漂移检测（仅告警，不阻塞）
  caps.checkVersionDrift(cfg).catch(() => {});
  return { started: true, reason: 'spawned', pid: spawned.pid };
}

function stop() {
  stopping = true;
  engineReady = false;
  clearTimeout(restartTimer);
  restartTimer = null;
  clearPidFile();
  if (!child) return;
  try {
    child.kill('SIGTERM');
    const c = child;
    setTimeout(() => { try { c.kill('SIGKILL'); } catch (_) {} }, 3000).unref();
  } catch (_) {}
  child = null;
}

function isRunning() {
  return engineReady;
}

/**
 * 应用通道变更：写配置文件 → 让引擎重新加载配置 → 清掉已移除的 path。
 *
 * 重要事实：实测部署的 MediaMTX 是 v1.21.3，**该版本根本没有 /v3/config/reload 端点**
 * （路由表里只有 paths 级的 add/patch/delete，没有全局 reload），调用会返回 404。
 * 同时 v1.21.3 单文件模式下也不会因 writeConfig 覆盖文件而自动重载（NAS 这类文件
 * 系统上 inotify 亦不可靠），所以「写完文件」后引擎里仍然没有新通道（如 ch01），
 * 表现为通道一直离线、转码 400、录像不落盘（真机 192.168.0.30 添加后离线复现）。
 *
 * 因此这里的策略是：先尝试 /v3/config/reload（兼容更高版本），若失败（v1.21.3 必失败）
 * 则**重启 MediaMTX 进程**——进程启动时必读磁盘上的最新 mediamtx.yml，从而加载新通道。
 * 重启期间所有通道会短暂中断几秒（增删改通道是低频操作，可接受）。
 *
 * 注意：reload/patch 会把运行时 PATCH 过的录像开关还原成配置文件里的值，
 * 调度器下一轮会按录像模式重新 setRecord，属于预期行为。
 */

/**
 * 重建 MediaMTX 进程：停止当前实例（仅当我们持有子进程句柄时）后重新拉起。
 * 用于「MediaMTX 不支持 /v3/config/reload 端点」时，让引擎读回磁盘最新配置。
 */
async function rebuild(cfg, channels) {
  if (child) {
    const old = child;
    stopping = false; // 阻止 exit 回调里的自动重启，由本函数统一掌控
    try { old.kill('SIGTERM'); } catch (_) {}
    const dl = Date.now() + 6000;
    while (Date.now() < dl) {
      const alive = (child && typeof child.pid === 'number' && isProcAlive(child.pid))
        || (await ping(cfg).catch(() => false));
      if (!alive) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    try { if (child) child.kill('SIGKILL'); } catch (_) {}
    child = null;
  }
  stopping = false;
  starting = false;
  engineReady = false;
  return start(cfg, channels);
}

async function applyConfig(cfg, channels) {
  writeConfig(cfg, channels);
  // 拉流代理必须与引擎配置同步重建：通道增删改、开关切换、引擎重启都要跟上。
  // 放在 engineReady 早退之前，保证引擎尚未就绪时代理也已开始重试推流。
  try {
    require('./rtsp-proxy').reload(cfg, channels, true);
  } catch (e) {
    log.warn('RTSP 拉流代理重建失败：' + (e && e.message ? e.message : e));
  }
  if (!engineReady) return { ok: false, reason: 'not-running' };

  // 按引擎能力决定「应用配置」的策略（B1：集中管理，升级引擎只改 caps）：
  // - 支持 /v3/config/reload 的版本：优先热重载（不中断流），失败再回退 rebuild；
  // - 不支持的版本（v1.21.3 等）：直接 rebuild 重启进程让引擎读回最新配置，
  //   不再每次都尝试 reload 拿一个必失败的 404（旧逻辑会刷一堆告警日志）。
  const c = caps.capsFor();
  let reloaded = false;
  if (c.hasConfigReload) {
    try {
      await apiRequest(cfg, 'POST', '/v3/config/reload', {}, 4000);
      reloaded = true;
    } catch (e) {
      log.warn('MediaMTX /v3/config/reload 失败（' + (e && e.message ? e.message : e) + '），将改用重启进程方式应用配置');
    }
  }

  if (reloaded) {
    await new Promise((r) => setTimeout(r, 900));
    try {
      const live = await listPaths(cfg);
      const want = new Set();
      for (const ch of channels) {
        if (!ch.enabled) continue;
        want.add(pathName(ch, 'main'));
        if (ch.sub_url) want.add(pathName(ch, 'sub'));
        // 转码输出路径也必须保留，否则保存通道时会把正在转码的流删掉
        for (const t of publisherPaths(ch)) want.add(t);
      }
      for (const p of live || []) {
        if (!p.name || want.has(p.name)) continue;
        await apiRequest(cfg, 'DELETE',
          '/v3/config/paths/delete/' + encodeURIComponent(p.name), null, 3000).catch(() => {});
      }
    } catch (_) {}
  } else {
    // 引擎由本进程管理（engineReady 为真时 child 必然非 null，见 start() 的接管逻辑）：
    // 重启进程让新配置生效。
    try {
      await rebuild(cfg, channels);
      log.info('MediaMTX 已重启以应用通道变更');
    } catch (e2) {
      log.warn('MediaMTX 重启失败：' + (e2 && e2.message ? e2.message : e2));
    }
    await new Promise((r) => setTimeout(r, 2500));
    // rebuild 内部的 start() 可能做过端口避让，RTMP 端口会变；
    // 用最终端口再刷一次代理，避免 ffmpeg 推到旧端口。
    try {
      require('./rtsp-proxy').reload(cfg, channels, true);
    } catch (e) {
      log.warn('引擎重启后刷新 RTSP 拉流代理失败：' + (e && e.message ? e.message : e));
    }
  }

  log.info('MediaMTX 配置已应用');
  return { ok: true };
}

/**
 * 仅撤回指定通道在运行中的 path（主码流 / 子码流 / 转码与回放发布路径），
 * **不动其他通道、也绝不重启 MediaMTX 进程**。
 *
 * 用途：删除通道时，用路径级 `DELETE /v3/config/paths/delete/{name}`（v1.21.3 支持）
 * 把这一路从引擎里摘掉即可。原先删除通道走的是 applyConfig → /v3/config/reload
 * （v1.21.3 无此端点，404）→ rebuild() 重启整进程 → 把所有通道的 path 全清，
 * 其他通道的实况与录像随之全断。这里专门绕开那条重启链路。
 *
 * 调用方需另行用 writeConfig 把剩余通道写盘（保证下次引擎重启不会把被删通道复活），
 * 并刷新 RTSP 拉流代理（停掉被删通道的推流）。本函数只负责运行期 path 的清理。
 */
async function removeLivePaths(cfg, channels) {
  if (!engineReady) return;   // 引擎没起来就没有运行期 path 可清，配置由 writeConfig 落盘即可
  for (const ch of (channels || [])) {
    const names = [pathName(ch, 'main')];
    if (ch.sub_url) names.push(pathName(ch, 'sub'));
    for (const t of (publisherPaths(ch) || [])) names.push(t);
    for (const name of names) {
      await apiRequest(cfg, 'DELETE',
        '/v3/config/paths/delete/' + encodeURIComponent(name), null, 3000).catch(() => {});
    }
  }
}

/**
 * 为单个通道构造某路（主/子码流）在 MediaMTX 运行期所需的 path 配置对象。
 * 与 buildConfig 写给 mediamtx.yml 的字段一一对应，只是这里用 JSON 原生类型
 * （布尔 / 字符串），供 paths/add、paths/patch 端点使用。
 */
function buildPathConf(cfg, ch, profile) {
  const src = sourceOf(ch, profile);
  if (!src) return null;
  const proxied = cfg.rtspProxy !== false;
  const segMin = Math.max(1, Number(cfg.record.segmentMinutes) || 5);
  const segDur = segMin >= 60 ? Math.round(segMin / 60) + 'h' : segMin + 'm';
  // 与 buildConfig 的 recTemplate 保持一致：按天分目录
  const recTemplate = path.join(cfg.videoDir, '%path', '%Y-%m-%d', '%Y-%m-%d_%H-%M-%S-%f_%z')
    .split(path.sep).join('/');
  // 子码流只用于实况，永不录像；主码流按通道录像模式决定
  const shouldRecord = profile === 'main' && ch.record_mode !== 'off';
  const conf = {};
  conf.source = proxied ? 'publisher' : src;
  // 代理模式下 path 等 publisher 推流；拉流进程由 rtsp-proxy 按需启停
  if (!proxied) {
    conf.rtspTransport = 'tcp';
    // rtspKeepalivePeriod 仅更高版本 MediaMTX 支持（B1 由 caps 控制），v1.21.3 会 fatal。
    if (caps.capsFor().supportsRtspKeepalive) conf.rtspKeepalivePeriod = '5s';
  }
  conf.sourceOnDemand = proxied ? false : (shouldRecord ? false : true);
  conf.sourceOnDemandCloseAfter = '60s';
  conf.recordPath = recTemplate;
  conf.recordFormat = 'fmp4';
  conf.recordPartDuration = '1s';
  conf.recordSegmentDuration = segDur;
  conf.recordDeleteAfter = (Number(ch.retention_days) || cfg.record.defaultRetentionDays) + 'd';
  conf.record = shouldRecord && desiredNow(pathName(ch, profile));
  return conf;
}

/** 接收转码 / 回放推流的「发布型」空 path 配置 */
function buildPublisherConf() {
  return { source: 'publisher', record: false, overridePublisher: true };
}

/**
 * 仅把单个通道的 path 加入运行期 MediaMTX（主/子码流 + 转码/回放发布路径），
 * **不动其他通道、也绝不重启 MediaMTX 进程**。用于新增 / 修改 / 启用通道时，
 * 代替「整进程重启」那条链路，从而不影响其他通道的实况与录像。
 *
 * 做法：对每个 path 先 DELETE 再 POST /v3/config/paths/add，保证即便 source/idx
 * 变了也能用最新配置干净重建；add 端点 v1.21.3 已支持。
 */
async function addChannelPaths(cfg, ch) {
  if (!engineReady) return;   // 引擎没起来就交给磁盘配置，下次启动自动建
  const items = [];
  const mainConf = buildPathConf(cfg, ch, 'main');
  if (mainConf) items.push([pathName(ch, 'main'), mainConf]);
  const subConf = buildPathConf(cfg, ch, 'sub');
  if (subConf) items.push([pathName(ch, 'sub'), subConf]);
  for (const t of (publisherPaths(ch) || [])) items.push([t, buildPublisherConf()]);
  for (const [name, conf] of items) {
    await apiRequest(cfg, 'DELETE',
      '/v3/config/paths/delete/' + encodeURIComponent(name), null, 3000).catch(() => {});
    try {
      await apiRequest(cfg, 'POST',
        '/v3/config/paths/add/' + encodeURIComponent(name), conf, 3000);
    } catch (e) {
      log.warn('添加 path 失败 ' + name + '：' + (e && e.message ? e.message : e));
    }
  }
}

/** 开关某一路录像（不改配置文件，运行时生效） */
async function setRecord(cfg, name, on) {
  if (!engineReady) return false;
  try {
    await apiRequest(cfg, 'PATCH', '/v3/config/paths/patch/' + encodeURIComponent(name), { record: !!on });
    return true;
  } catch (e) {
    log.debug('切换录像失败 ' + name + ': ' + e.message);
    return false;
  }
}

/**
 * 全局保留天数变更：只 PATCH 各启用通道主码流 path 的 recordDeleteAfter，
 * 不重启引擎、不断流（2026-11-11 起，系统设置保存不再为它重启整个引擎）。
 * 引擎未就绪或版本不支持 path 级 API 时返回 false，调用方记日志即可——
 * 通道下一次增删改或引擎重启时会按新值重建 path。
 */
async function patchRecordRetention(cfg, channels, days) {
  if (!engineReady) return false;
  if (!caps.capsFor().hasPathApi) return false;
  const d = Number(days);
  if (!Number.isFinite(d) || d < 1) return false;
  let patched = 0;
  for (const ch of (channels || [])) {
    if (!ch.enabled) continue;
    try {
      await apiRequest(cfg, 'PATCH',
        '/v3/config/paths/patch/' + encodeURIComponent(pathName(ch, 'main')),
        { recordDeleteAfter: Math.round(d) + 'd' }, 3000);
      patched++;
    } catch (e) {
      log.warn('热更新保留天数失败 ' + pathName(ch, 'main') + '：' + (e && e.message ? e.message : e));
    }
  }
  if (patched) log.info('保留天数已热更新到 ' + patched + ' 路主码流（' + Math.round(d) + ' 天）');
  return patched > 0;
}

async function listPaths(cfg) {
  try {
    const r = await apiRequest(cfg, 'GET', '/v3/paths/list?itemsPerPage=200');
    return (r && r.items) || [];
  } catch (_) {
    return null;
  }
}

/**
 * 当前生效的 path 配置（一次请求拿全部）。
 * 新版 MediaMTX 的 /v3/paths/list 里已不再返回 record 字段，
 * 「某路是否在录像」只能从这个配置接口读。
 */
async function listConfigPaths(cfg) {
  try {
    const r = await apiRequest(cfg, 'GET', '/v3/config/paths/list?itemsPerPage=500');
    return (r && r.items) || [];
  } catch (_) {
    return null;
  }
}

async function listRecordings(cfg, name, timeoutMs) {
  try {
    const r = await apiRequest(cfg, 'GET', '/v3/recordings/list?path=' + encodeURIComponent(name) + '&itemsPerPage=500', null, timeoutMs || 4000);
    return (r && r.items) || [];
  } catch (_) {
    return null;
  }
}

module.exports = {
  buildConfig, writeConfig, start, stop, isRunning, exists,
  ping, waitReady, applyConfig, rebuild, removeLivePaths, addChannelPaths, buildPathConf, setRecord, patchRecordRetention, listPaths, listConfigPaths, listRecordings,
  apiRequest, pathName, sourceOf, transcodeName, playbackName, publisherPaths,
  setDesiredResolver,
};
