'use strict';

/**
 * RTSP 拉流兼容层（ffmpeg 代理）—— 按需拉流版
 *
 * 背景（实测结论，2026-11-10）：
 *   部分贴牌 / ONVIF IPC 的 RTSP 实现不标准 —— OPTIONS / DESCRIBE / SETUP
 *   全部返回 200、SDP 正常，但 PLAY 之后返回的响应头畸形，MediaMTX 内置的
 *   gortsplib 会报 "expected '\n', got 'd'" 或 "value is missing"，于是在
 *   「stream is available and online」后立刻 TEARDOWN，每 5 秒重连一次，
 *   表现为通道反复「在线↔离线」、始终没有画面。换 RTSP 路径、换 UDP、
 *   改密码编码都无效；而 ffmpeg 的 RTSP demuxer 对这类响应宽容，同一 URL
 *   可以稳定取流（实测 1080p H.264 连续 6 秒 150 帧无中断）。
 *
 * 做法：
 *   MediaMTX 对应 path 改成 `source: publisher`（等待推流），本模块按需为每个
 *   通道起一个 ffmpeg：TCP 从摄像机拉流 → 视频原样 copy（不转码）
 *   → RTSP 推到 127.0.0.1 的引擎。录像 / HLS / 转码 / 回放仍全部由引擎承担。
 *
 * 【0.3.51：推流容器从 FLV/RTMP 换成 RTSP】
 *   FLV 规范装不下 H.265，旧实现一旦检测到 H.265 就用 libx264 转成 H.264 再推。
 *   混编码场景下，H.265 那几路（尤其常驻录像的主码流）等于 7×24 常驻转码，
 *   NAS CPU 居高不下 —— 而浏览器明明能自己解 H.265。
 *   RTSP 容器能原样承载 H.265/H.264，改成 RTSP 推流后视频永远 copy，零转码；
 *   音频仍转 AAC（相机 G.711A 进不了 HLS）。于是「混编码傻瓜式接入 + 不费 CPU
 *   + 有声音」三者同时成立，不用去相机上改编码，也不用升级 MediaMTX。
 *   应急回退：环境变量 NVR_RTSP_PUSH=flv 恢复旧的 RTMP+转码行为。这是装机现场
 *   救急用的（某台相机 RTSP 推流确实不兼容时），只影响后端进程，无需改前端或重打包。
 *
 * 【为什么不看也在转 —— 0.3.23 修复】
 *   旧版是「常驻拉流」：服务一启动就给每个启用通道（主码流 + 子码流）拉起
 *   ffmpeg，完全不看有没有观众。子码流是 H.265 时，FLV/RTMP 不支持直推，
 *   代码会自动降级成 libx264 转码，于是 NAS 上出现一个永不退出的 x264 进程，
 *   且没限线程（x264 默认按逻辑核开满）→ 没人看画面 CPU 也居高不下。
 *   网页「全部停止」只销毁了播放器，后端毫不知情。
 *
 *   现在改成「观众驱动 + 空闲回收」：
 *     - 每次 /hls/<path>/* 请求都会 touch 对应 path，进程没起就立刻起；
 *     - 连续 RTSP_PROXY_IDLE 秒（默认 20）没有任何请求且引擎无读者就 park
 *       （停进程但保留配置，下次 touch 秒级恢复），libx264 自然退出；
 *     - 录像中的主码流常驻（录像绝不能断），其余路一律按需；
 *     - 降级转码时按物理核预算限制 x264 线程，不再开满逻辑核。
 *     - 主动待机的 path 由 isStandby() 标记，状态接口据此区分「待机」与「离线」，
 *       避免重演「添加通道显示离线」的老问题。
 *
 * 开关：系统设置 RTSP_PROXY（或环境变量 NVR_RTSP_PROXY=0）。
 *   关闭后 buildConfig 会退回引擎直连 RTSP 拉源，本模块不启动任何进程。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const log = require('../util/log');
const secret = require('../util/secret');
const cpu = require('../util/cpu');

const jobs = new Map();
/**
 * 已确认是 H.265、必须走 libx264 的 path → 当时 RTSP URL 的短哈希。
 * 【0.3.51 起仅在 NVR_RTSP_PUSH=flv 应急回退路径使用；RTSP 模式一律 copy，
 * 既不读也不写本缓存。】记住它可以省掉「先按 copy 启动 → 等 ffmpeg 报 FLV
 * 不兼容 → 再重推」这一轮
 * （真机线上实测子码流首屏因此要 21 秒）。
 *
 * 0.3.24：判定持久化到 cfg.dataDir 下的小 JSON，应用重启后仍然生效——
 * 否则每次升级/重启 NAS，第一次点子码流又得慢 21 秒。
 * 只存 URL 的 sha256 前 16 位，**绝不把含摄像机密码的 URL 写到磁盘或日志**；
 * URL 一变哈希就不同，自动重新判定。
 */
const transcodeUrls = new Map();
let cacheFile = '';
let cacheLoaded = false;

function codecKey(url) {
  return crypto.createHash('sha256').update(String(url)).digest('hex').slice(0, 16);
}
function loadCodecCache(cfg) {
  cacheFile = cfg && cfg.dataDir ? path.join(cfg.dataDir, 'rtsp-codec-cache.json') : '';
  if (cacheLoaded || !cacheFile) return;
  cacheLoaded = true;
  try {
    const j = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    for (const [name, hash] of Object.entries(j || {})) {
      if (typeof hash === 'string') transcodeUrls.set(name, hash);
    }
  } catch (_) { /* 首次启动 / 文件损坏都按「不知道」处理 */ }
}
function saveCodecCache() {
  if (!cacheFile) return;
  try {
    const o = {};
    for (const [name, hash] of transcodeUrls.entries()) o[name] = hash;
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(o), { encoding: 'utf8', mode: 0o600 });
  } catch (_) { /* 缓存只是加速，写失败不影响功能 */ }
}
/** 仅自测用：模拟进程重启后的空内存 */
function resetCodecCache() { transcodeUrls.clear(); cacheLoaded = false; }
const SWEEP_MS = 2000;
/**
 * 【0.3.62】拉流僵死自愈。
 * 背景：某些 IPC 的 RTSP 连接会「假死」——TCP 半开，ffmpeg 卡在读 socket 上，
 * 既不 EOF 退出、也不推数据。旧版重连只挂在 proc.on('exit')，进程不退出就永远
 * 不重连，表现为通道长期离线、录像停滞，只能手动删通道重建（见 2026-11-24 现场）。
 * 保护：无数据看门狗 —— 常驻/录像路若进程还在、但引擎侧连续 NO_DATA_MS 没有新字节，
 *      判定僵死，主动 kill 走退避重连。纯 Node 层判定，不依赖任何 ffmpeg 选项。
 *
 * 【0.3.63 教训】不要用 -rw_timeout：随包 ffmpeg 8.1.1 不认这个 AVIO 选项，
 * 启动即报 "Option rw_timeout not found" 退出，导致所有路都拉不起来（全离线）。
 * 本机老版 ffmpeg 支持 ≠ 随包版本支持，二进制里有字符串 ≠ 该 build 暴露该选项。
 * 僵死自愈只靠下面的看门狗即可，勿再引入未在本机随包二进制上实测的 ffmpeg 选项。
 */
// 【0.3.77】用户反馈「断流后要等 10 秒才恢复」。断流后实际有三段等待叠加：
//   ① 僵死判定 12s；② 重连退避 1.5s 起步、封顶 30s；③ 重连后 35s 启动保护期
//   （重连路若再次僵死，又要等满 35s）。本版把三段都压到 10s 内：
// 【2.1.7】2026-12-18 凌晨 00:23:50 / 00:24:00 三路齐刷刷「拉流僵死」误判复盘：
//   ① 轮询 3s 一次、阈值只有 5s —— 只要一次 poll 卡顿/失败（事件循环忙、引擎 API 慢），
//      lastBytesAt 就断更 6s，三路同时被误判僵死。改成「连续 N 次采样无增长」才算数，
//      并把阈值放回 10s；采样中断（>4.5s）时主动打日志，便于下次直接定位是哪一侧卡。
//   ② 引擎的 bytesReceived 是**会话级**计数：publisher 重连后归零（实测 61MB → 0）。
//      旧代码只认 `bytes > lastBytes`，归零后永远「不增长」，于是每次上游断流重连
//      都会被看门狗再补一刀（00:23:50 重启 → 00:23:52 采到旧会话的大数 → 00:23:53 新会话归零
//      → 00:24:00 判「8 秒无新数据」再重启）。现在归零即按新会话重算基线。
const NO_DATA_MS = 10000;            // 连续 10 秒无新字节 = 僵死（2.1.7 由 5s 回调，见上）
const NO_GROWTH_POLLS = 2;           // 且至少连续 2 次采样（约 3s 一次）都看不到增长
const POLL_GAP_WARN_MS = 4500;       // 采样间隔超过这个值说明轮询被卡住，不计入僵死判定
const START_GRACE_MS = 35000;        // 首次启动宽限：首屏协商最坏约 20-30 秒，期间不判僵死
const RECONNECT_GRACE_MS = 8000;     // 重连后宽限：已成功推流过的路，8s 足够重新出流（原沿用 35s）
// 【0.3.65】重连退避复位：断流重连成功后，稳定运行这么久就把 restarts 清零，
// 否则 delay=1500*restarts 会一路涨到上限，把相机的偶发断流放大成 17~41s 空档。
// 【0.3.76】2026-12-13 晚间出现连续短断流（21:53/21:57/21:58），旧 20s 复位窗口
// 还没到就又断了，restarts 始终清不掉、退避钉在 15s。缩短为 6s/3s，只要起来后
// 有 3 秒数据在跑就清退避；真长时间离线时没有数据增长，退避照常生效，不会风暴。
const RESTART_RESET_MS = 6000;       // 起来超过 6 秒（原 20s）
const STABLE_DATA_MS = 3000;         // 且最近 3 秒仍有新字节（原 10s）
let cfgRef = null;
let sweepTimer = null;
let spawnFactory = null;   // 仅自测注入，生产恒为 null

function pathName(ch, profile) {
  const n = 'ch' + String(ch.idx).padStart(2, '0');
  return profile === 'sub' ? n + '_sub' : n;
}

function binOf(cfg) {
  if (cfg.ffmpegBin) return cfg.ffmpegBin;
  const bin = cfg.mediamtx && cfg.mediamtx.bin;
  if (!bin) return '';
  return path.join(path.dirname(bin), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
}

/** 空闲秒数：网页「系统设置」或 NVR_RTSP_PROXY_IDLE 可人工调整，5-600 秒 */
function configure(cfg) {
  cfgRef = cfg;
  loadCodecCache(cfg);
}

/** 每次巡检都重读 cfg，网页保存设置后即时生效，无需重启应用 */
function idleMs() {
  const n = Number(cfgRef && cfgRef.rtspProxyIdleSeconds);
  return (Number.isFinite(n) && n >= 5 && n <= 600 ? n : 20) * 1000;
}

function ensureSweep() {
  if (sweepTimer) return;
  sweepTimer = setInterval(sweep, SWEEP_MS);
  if (sweepTimer.unref) sweepTimer.unref();
}

function procAlive(j) {
  return !!(j.proc && j.proc.exitCode === null && !j.proc.killed);
}

/** 只停进程、保留 job 配置（park）；与「配置变更彻底删除」的 killJob 区分开 */
function stopProc(j) {
  if (j.timer) { clearTimeout(j.timer); j.timer = null; }
  if (!j.proc) return;
  const p = j.proc;
  j.stopping = true;               // 让 exit 回调不要触发退避重连
  j.proc = null;
  try { p.kill('SIGKILL'); } catch (_) {}
}

function killJob(name, job, why) {
  if (!job) return;
  jobs.delete(name);
  job.intentional = true;
  stopProc(job);
  log.info('[rtsp-proxy] 停止 ' + name + '（' + why + '）');
}

function park(name, job, why) {
  if (!procAlive(job) && !job.timer) return false;
  stopProc(job);
  job.restarts = 0;
  log.info('[rtsp-proxy] 暂停 ' + name + '（' + why + '）');
  return true;
}

/**
 * 重连退避延迟。
 * 【0.3.65】原默认 1.5s 起步、线性递增到 30s 上限；连成后 sweep 清零 restarts。
 * 【0.3.77】按用户「断流后立刻重连、不用等」的要求：首次重连 0 延迟（立即重试），
 * 之后 0.5s、1s、1.5s……快速递增，封顶 10s（原 30s）。这样偶发断流几乎无感，
 * 真长时间离线仍有退避防风暴，且 IP 自愈的 5 次判定能更早触发。
 * 基线步长可由配置项 rtspReconnectBaseMs 人工调整（100~10000ms），默认 500ms。
 */
function reconnectDelay(job) {
  const raw = Number(cfgRef && cfgRef.rtspReconnectBaseMs);
  const base = Number.isFinite(raw) && raw >= 100 && raw <= 10000 ? raw : 500;
  // 首次（restarts=1）立即重连；此后 (restarts-1)*base 递增，封顶 10s
  return Math.min(10000, Math.max(0, job.restarts - 1) * base);
}

function logReconnect(name, job, delay) {
  log.warn('[rtsp-proxy] ' + name + ' 将自动重连（第 ' + job.restarts +
    ' 次，' + Math.round(delay / 1000 * 10) / 10 + ' 秒后）');
}

function schedule(job, name) {
  if (!jobs.has(name) || job.intentional || job.stopping) return;
  job.restarts = Math.min(job.restarts + 1, 10);
  const delay = reconnectDelay(job);
  logReconnect(name, job, delay);
  if (job.timer) clearTimeout(job.timer);
  job.timer = setTimeout(() => {
    job.timer = null;
    if (jobs.has(name) && !job.intentional && !job.stopping && job.spawn) job.spawn();
  }, delay);
  if (job.timer.unref) job.timer.unref();
}

/** 降级转码时把 x264 线程压到「物理核 × 50%」预算内，最多 2 线程 */
function transcodeThreads() {
  const b = cpu.threadBudget(50, 2);
  return String(Math.max(1, Math.min(2, b.perSession)));
}

/**
 * 推流协议（0.3.51）：rtsp 为默认，视频原样 copy 零转码；flv 为应急回退。
 * 读环境变量而非网页设置：这是装机现场救急用的，无需改前端、无需重新打包。
 */
function pushMode() {
  return String(process.env.NVR_RTSP_PUSH || '').toLowerCase() === 'flv' ? 'flv' : 'rtsp';
}

function buildArgs(out, url, transcode) {
  const a = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    // 跨三层网段只能用 TCP；UDP 的 RTP 端口几乎必然被路由器丢弃
    '-rtsp_transport', 'tcp',
    // 【0.3.63】不要加 -rw_timeout：随包 ffmpeg 8.1.1 不认该选项，会启动即退出
    // （Option rw_timeout not found），导致所有路拉不起来。僵死自愈交给纯 Node 层的
    // 无数据看门狗（见文件顶部），不依赖任何 ffmpeg 版本相关选项。
    '-i', url,
    // 【音频】相机音轨几乎都是 G.711A（PCMA）：浏览器解不了（MSE 只认
    // AAC/MP3/Opus），fMP4/HLS 也不便承载。所以在这里转成 AAC —— 一旦进来是 AAC，下游
    // MediaMTX 的 HLS 与 fmp4 录像就都带得动，回放、导出也跟着有了声音。
    // 8kHz 单声道转 16kHz AAC 约 22kbps，比原来的 64kbps 还省，CPU 可忽略。
    // '0:a:0?' 末尾的问号是「有音轨才映射」：没接拾音器的相机自动跳过，不报错。
    '-map', '0:v:0', '-map', '0:a:0?',
    '-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '32k',
  ];
  if (pushMode() === 'rtsp') {
    // 【0.3.51 主路径】RTSP 容器能原样承载 H.265/H.264，视频永远 copy，零转码。
    // 输出侧也要 -rtsp_transport tcp：MediaMTX 只开了 rtspTransports: [tcp]，
    // 默认 UDP 推过去会被拒。参数放在 -f rtsp 之后、out 之前，是 ffmpeg 的输出选项。
    // 关键帧间隔由相机决定（通常 1~2 秒一个 GOP），HLS 首屏可接受，不再人为插 x264。
    a.push('-c:v', 'copy');
    a.push('-f', 'rtsp', '-rtsp_transport', 'tcp', out);
    return a;
  }
  // 以下为 NVR_RTSP_PUSH=flv 的应急回退路径（0.3.50 及以前的行为）
  if (transcode) {
    // 很多 IPC 的子码流是 H.265，而 FLV/RTMP 不支持 HEVC 直推，ffmpeg 会报
    // "Video codec hevc not compatible with flv" 并退出。降级为 H.264 转码：
    // ultrafast + zerolatency 把 CPU 与延迟压到最低（子码流分辨率低，开销很小）。
    // 【CPU】必须显式限线程，否则 x264 会按逻辑核开满，把 NAS 其它服务拖慢。
    const N = transcodeThreads();
    // 【首屏】x264 默认 GOP 250 帧（25fps 下 10 秒才一个关键帧），MediaMTX 的
    // HLS muxer 必须等到关键帧才能切出第一个 TS 分片，真机实测首屏因此要 21 秒。
    // 固定 1 秒一个关键帧 + 关掉场景切换判定，让分片立刻可出；画质几乎无损失
    // （子码流只有 704x576 / 800k），CPU 也不会明显增加。
    a.push('-threads', N, '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
      '-pix_fmt', 'yuv420p', '-b:v', '800k',
      '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
      '-x264-params', 'threads=' + N + ':lookahead-threads=1:sliced-threads=0' +
        ':keyint=25:min-keyint=25:scenecut=0');
  } else {
    // 主码流通常是 H.264，原样 copy，CPU 开销极低
    a.push('-c:v', 'copy');
  }
  a.push('-fflags', '+genpts', '-f', 'flv', out);
  return a;
}

function launch(name, url, always) {
  const cfg = cfgRef;
  const bin = binOf(cfg);
  // 0.3.51：默认推到引擎的 RTSP 入口（8554），H.265 原样进；
  // 只有 flv 应急回退才走旧的 RTMP（1935）。回退开关见 pushMode()。
  const mode = pushMode();
  const out = mode === 'rtsp'
    ? 'rtsp://127.0.0.1:' + (cfg.mediamtx.rtspPort || 8554) + '/' + name
    : 'rtmp://127.0.0.1:' + (cfg.mediamtx.rtmpPort || 1935) + '/' + name;

  // H.265 判定缓存只在 flv 回退路径有意义；RTSP 一律 copy，不读也不写缓存
  const knownH265 = mode === 'flv' && transcodeUrls.get(name) === codecKey(url);
  const job = {
    url, out, always: !!always, recording: false, readers: 0,
    transcode: knownH265, args: null, proc: null, timer: null,
    intentional: false, stopping: false, restarts: 0, spawn: null,
    lastActive: 0, startedAt: 0,
    // 【0.3.62】僵死看门狗：引擎累计字节 + 上次看到新字节的时刻
    // 【2.1.7】noGrowthPolls = 连续多少次采样没看到字节增长；lastNoteAt = 上次采样时刻
    lastBytes: -1, lastBytesAt: 0, hungRestarts: 0,
    noGrowthPolls: 0, lastNoteAt: 0, sampleGapMs: 0,
    // 【0.3.77】这条路是否曾成功推过流：用于重连后启用短保护期，跨重启保留
    everStreamed: false,
  };
  job.args = buildArgs(out, url, knownH265);
  jobs.set(name, job);

  job.spawn = function () {
    if (!jobs.has(name) || job.intentional || job.stopping) return;
    let proc;
    try {
      proc = (spawnFactory || spawn)(bin, job.args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      log.error('[rtsp-proxy] ' + name + ' 启动失败：' + e.message);
      schedule(job, name);
      return;
    }
    job.proc = proc;
    job.stopping = false;
    job.lastActive = Date.now();
    job.startedAt = Date.now();
    // 【0.3.62】每次（重）启动都重置字节基线：path 重建后引擎字节数会归零，
    // 若沿用旧基线，新流永远「不超过旧值」，看门狗会误判僵死。
    job.lastBytes = -1;
    job.lastBytesAt = Date.now();
    job.noGrowthPolls = 0;
    let tail = '';
    proc.stderr.on('data', (d) => {
      // 引擎/ffmpeg 报错可能带 RTSP 地址，落日志前一律抹掉账号密码
      tail = (tail + secret.scrub(d.toString())).slice(-500);
    });
    proc.on('error', (e) => log.error('[rtsp-proxy] ' + name + ' 进程错误：' + e.message));
    proc.on('exit', (code, sig) => {
      // 旧进程被 park / 被新进程顶掉时，它的 exit 事件不能再触发重连
      if (job.proc !== proc || job.intentional || job.stopping || !jobs.has(name)) return;
      job.proc = null;
      const msg = tail.trim().split(/\r?\n/).slice(-2).join(' | ');
      // H.265 子码流无法直接封装进 FLV/RTMP。自动降级为 H.264 转码重推一次，
      // 否则会每 15~30 秒无限重连刷日志，且该路永远没有画面。
      // 0.3.51：RTSP 模式视频是 copy，容器本身装得下 H.265，不会再触发这个降级；
      // 这条兜底只在 flv 应急回退路径保留。
      if (pushMode() === 'flv' && !job.transcode &&
          /not compatible with flv|codec.*not compatible/i.test(msg)) {
        job.transcode = true;
        transcodeUrls.set(name, codecKey(job.url)); // 下次点播/重启都直接按转码启动
        saveCodecCache();
        job.args = buildArgs(job.out, job.url, true);
        job.restarts = 0;
        log.warn('[rtsp-proxy] ' + name + ' 为 H.265，FLV 不支持直推；自动切换 H.264 转码重推（' +
          transcodeThreads() + ' 线程）');
        job.spawn();
        return;
      }
      if (job.transcode && /Unknown encoder|libx264/i.test(msg)) {
        log.error('[rtsp-proxy] ' + name + ' H.264 转码不可用，停止该路：' + msg);
        killJob(name, job, 'H.265 转码不可用');
        return;
      }
      // 摄像机掉线时不要无限空转：无人观看就进入待机，等下次有人点播放再重连。
      // 但录像中的路必须一直重连，绝不能让录像悄悄断掉。
      if (!job.always && !job.recording && Date.now() - job.lastActive > idleMs()) {
        log.warn('[rtsp-proxy] ' + name + ' 退出且当前无人观看，转入待机');
        return;
      }
      log.warn('[rtsp-proxy] ' + name + ' 退出 code=' + code + ' signal=' + sig +
        (msg ? '：' + msg : '') + '，将自动重连');
      schedule(job, name);
    });
  };

  // 录像中的主码流必须一直推流；其余路等有人请求 HLS 再起
  if (job.always) {
    job.spawn();
    log.info('[rtsp-proxy] 启动（录像常驻）' + name + ' → ' + out);
  } else {
    log.info('[rtsp-proxy] 登记（按需）' + name + ' → ' + out);
  }
}

/**
 * 有观众访问 /hls/<name>/*：立刻拉起这一路并刷新空闲计时。
 * 返回 true 表示这条路归本模块管理。
 */
function touch(name) {
  const j = jobs.get(name);
  if (!j) return false;
  j.lastActive = Date.now();
  if (!procAlive(j)) {
    if (j.timer) { clearTimeout(j.timer); j.timer = null; }
    j.restarts = 0;
    j.stopping = false;
    j.spawn();
  }
  return true;
}

/**
 * 引擎 readers / 录像状态喂进来（index.js 每轮 poll 调一次）。
 *
 * 【0.3.24 修复：readers 绝不能参与保活】
 * MediaMTX 的 HLS readers 是**滞后计数**——手机端关掉页面后，HLS 会话要按
 * TTL 过 30~60 秒才消失。旧代码在这里用 readers 刷新 lastActive，而 poll 每 2 秒
 * 就调一次，等于把空闲计时无限续命：子码流的 libx264 从此永不回收，
 * 真机实测 28 秒后 streaming 仍不回落，「不看也在转」的老问题又回来了。
 * 现在空闲只认真实 HLS 请求（touch 刷新 lastActive）；正在播放的客户端
 * 每 1 秒就会请求一个 TS 分片，天然持续续期，不会被误停。
 * readers 仅保留给 status() 展示，录像路由下面的 always/recording 单独保证。
 */
/**
 * 【2.1.7】用一次引擎采样更新某路的字节基线，抽成纯函数便于单测。
 * 三种情况分开处理：
 *   - 变大：正常收到数据 → 刷新 lastBytesAt、清空无增长计数、标记曾成功推流
 *   - 变小：引擎 bytesReceived 是**会话级**计数，publisher 重连即归零（实测 61MB → 0）。
 *           旧代码只认变大，归零后永远「不增长」→ 每次上游重连都被看门狗补一刀。
 *           现在按新会话重算基线（新会话建立本身就说明 ffmpeg 在推流）。
 *   - 不变 / 拿不到：无增长计数 +1，交给 maybeRestartHung 用「连续多次采样」判僵死
 * @returns {'grow'|'reset'|'flat'|'none'}
 */
function trackBytes(j, s, now) {
  // 采样中断（轮询卡顿、引擎 API 超时）：这次不能当作「无增长」的证据
  if (j.lastNoteAt && now - j.lastNoteAt > POLL_GAP_WARN_MS) {
    j.noGrowthPolls = 0;
    j.sampleGapMs = now - j.lastNoteAt;
  } else {
    j.sampleGapMs = 0;
  }
  j.lastNoteAt = now;

  if (!(s && Number.isFinite(s.bytes))) {
    j.noGrowthPolls++;
    return 'none';
  }
  const bytes = Number(s.bytes);
  if (j.lastBytes < 0) {
    // 新进程刚起来：先立基线，不据此判「有数据」
    j.lastBytes = bytes;
    j.lastBytesAt = now;
    j.noGrowthPolls = 0;
    return 'grow';
  }
  if (bytes > j.lastBytes) {
    j.lastBytes = bytes;
    j.lastBytesAt = now;
    j.everStreamed = true;
    j.noGrowthPolls = 0;
    return 'grow';
  }
  if (bytes < j.lastBytes) {
    // 会话重建：计数归零，按新会话重算基线
    j.lastBytes = bytes;
    j.lastBytesAt = now;
    j.everStreamed = true;
    j.noGrowthPolls = 0;
    return 'reset';
  }
  j.noGrowthPolls++;
  return 'flat';
}

function noteState(map) {
  for (const [name, j] of jobs.entries()) {
    const s = map && map[name];
    j.readers = s && Number(s.readers) > 0 ? Number(s.readers) : 0;
    j.recording = !!(s && s.recording);
    // 【0.3.62】记录引擎累计字节。字节数只在「实际收到数据」时增长，是判断
    // ffmpeg 是否真在推流最客观的指标（readers 是滞后计数，不能用来判活）。
    // 【2.1.7】基线维护挪进 trackBytes()，含「计数归零 = 会话重建」与「采样中断」处理。
    const kind = trackBytes(j, s, Date.now());
    if (j.sampleGapMs) {
      log.warn('[rtsp-proxy] ' + name + ' 状态采样中断 ' +
        Math.round(j.sampleGapMs / 1000) + ' 秒（轮询卡顿或引擎无响应），本次不计入僵死判定');
    }
    if (kind === 'reset') {
      log.info('[rtsp-proxy] ' + name + ' 引擎字节计数归零（推流会话重建），看门狗按新会话重算');
    }
    // 只有录像/常驻路才允许「没起就自动拉起」，否则「全部停止」后
    // 引擎 readers 残留会把刚停的 ffmpeg 又拉回来。
    if ((j.always || j.recording) && !procAlive(j) && !j.timer) touch(name);
  }
}

/** 空闲巡检：只以真实 HLS 请求的空闲时长为准，录像路常驻 */
/**
 * 【0.3.62】常驻/录像路僵死判定。抽成独立函数便于精确单测（无需等真实 30 秒）。
 * 条件全部满足才重启：进程还活着、无待重启计时器、已有字节基线、过了启动宽限期、
 * 且引擎连续 NO_DATA_MS 没有新字节。
 * @returns {boolean} 是否触发了强制重启
 */
function maybeRestartHung(name, j, now) {
  if (!j.always && !j.recording) return false;
  if (!procAlive(j) || j.timer || j.lastBytes < 0 || j.lastBytesAt <= 0) return false;
  // 【0.3.77】首次启动给 35s 保护首屏协商；重连路（曾成功推流过）只需 8s，
  // 否则新进程刚起来又僵死时还要再等满 35s，断流被叠加放大。
  const grace = j.everStreamed ? RECONNECT_GRACE_MS : START_GRACE_MS;
  if (now - j.startedAt <= grace) return false;
  if (now - j.lastBytesAt <= NO_DATA_MS) return false;
  // 【2.1.7】光看「时间过去了多久」不够：轮询本身卡一下也会让 lastBytesAt 断更。
  // 必须连续多次采样（约 3s 一次）都看不到字节增长，才认定是真僵死。
  if ((j.noGrowthPolls || 0) < NO_GROWTH_POLLS) return false;
  j.hungRestarts++;
  log.warn('[rtsp-proxy] ' + name + ' 拉流僵死（' + Math.round((now - j.lastBytesAt) / 1000) +
    ' 秒无新数据，连续 ' + j.noGrowthPolls + ' 次采样无增长，进程仍在），强制重启第 ' + j.hungRestarts + ' 次');
  // 走退出重连：先标记 stopping 让旧 exit 回调不再触发，再 kill，
  // 清掉 stopping 后 schedule 一次，复用现有退避逻辑。
  stopProc(j);
  j.stopping = false;
  j.lastBytes = -1;
  j.lastBytesAt = 0;
  j.noGrowthPolls = 0;
  j.restarts = 0;
  schedule(j, name);
  return true;
}

/**
 * 【0.3.65】重连成功后复位退避计数。
 * 断流重连起来、并能稳定推流（进程在 + 过了启动宽限 + 字节在增长）后，把 restarts
 * 清零，让下一次偶发断流仍按 1.5s 快速重连，而不是接着上次的 30s 上限慢慢等。
 * 这是把「相机偶发断流」造成的空档从 17~41s 压到 3~6s 的关键。
 * 0.3.76：复位观察窗 20s→6s / 10s→3s，解决连续短断流时退避清不掉的问题。
 * 注意：必须在 spawn 之后、且有真实字节增长才清，避免网络抖动连续断时反复清零
 * 导致退避失效、陷入高频重连风暴。
 */
function maybeResetRestarts(name, j, now) {
  if (!j.restarts) return false;
  if (!procAlive(j) || j.timer) return false;
  if (now - j.startedAt <= RESTART_RESET_MS) return false;
  if (j.lastBytes < 0 || j.lastBytesAt <= 0) return false;
  if (now - j.lastBytesAt > STABLE_DATA_MS) return false;
  j.restarts = 0;
  log.info('[rtsp-proxy] ' + name + ' 重连后已稳定推流，退避计数清零');
  return true;
}

function sweep(nowOverride) {
  // nowOverride 仅供单测注入伪时间；生产由 setInterval 无参调用，走真实时间。
  const now = Number.isFinite(nowOverride) ? nowOverride : Date.now();
  for (const [name, j] of jobs.entries()) {
    if (j.always || j.recording) {
      // 【0.3.65】先判稳定复位，再判僵死；两者互斥（一个要字节增长，一个要无字节）
      maybeResetRestarts(name, j, now);
      maybeRestartHung(name, j, now);
      continue;
    }
    // 注意：这里**不要**用 isStarting() 做整段启动期豁免。MediaMTX 挂起 m3u8
    // 等首个分片时，hls-proxy 的 keepAlive 会每秒 touch 续期；请求结束/客户端
    // 断开后 keepAlive 立即停止，这里照常按空闲秒数回收。若再加 30 秒豁免，
    // 用户看两秒就关页面，libx264 还会白跑半分钟。
    if (now - j.lastActive <= idleMs()) continue;
    if (procAlive(j) || j.timer) park(name, j, '空闲 ' + Math.round(idleMs() / 1000) + ' 秒无人观看');
  }
}

/**
 * 「全部停止」立即生效，不等空闲超时。
 * 只保护录像路；其它窗口若仍在播放，它下一次 HLS 请求会自己按需拉起
 * （HLS 反代有 404 重试兜底），不会把别人永久掐掉。
 */
function stopIdle() {
  let stopped = 0;
  for (const [name, j] of jobs.entries()) {
    if (j.always || j.recording) continue;
    if (park(name, j, '页面全部停止')) stopped++;
  }
  return stopped;
}

/**
 * 「全部播放」预先拉起主码流（copy，开销极低），首屏不必等协商。
 * 子码流仍不预拉 —— 保持「有人看才拉」的按需策略，避免一次拉满所有路；
 * 0.3.51 起 H.265 子码流也是 copy、不再转码，这条不再是「为躲 libx264」。
 */
function wakeAll() {
  let n = 0;
  for (const [name, j] of jobs.entries()) {
    if (/_sub$/.test(name) && !j.always && !j.recording) continue;
    if (touch(name)) n++;
  }
  return n;
}

/**
 * 首屏协商：publisher 刚拉起、引擎还没 ready 时，HLS 反代据此重试 404。
 * 窗口 30 秒：真机测过 H.265 子码流「copy 失败 → 切 libx264 重推 → 引擎出首个
 * HLS 分片」要 20 秒上下，15 秒窗口不够，手机端会拿到 404 直接黑屏。
 * 切转码重推时 spawn() 会刷新 startedAt，窗口随之重新计时。
 */
function isStarting(name) {
  const j = jobs.get(name);
  return !!(j && procAlive(j) && Date.now() - j.startedAt < 30000);
}

/** 主动待机 ≠ 离线：设备正常，只是当前没人看，按需停了拉流 */
function isStandby(name) {
  const j = jobs.get(name);
  // 只看「我们主动停了没有」，不看引擎侧可能残留几秒的 readers
  return !!(j && !j.intentional && !procAlive(j) && !j.timer &&
    !j.always && !j.recording);
}

/**
 * 依据当前通道配置重建拉流进程。
 * @param cfg      运行时配置
 * @param channels 通道行（明文或密文都接受，内部统一解密）
 * @param force    是否强制重启全部（引擎刚重启 / 配置重建时用）
 */
function reload(cfg, channels, force) {
  configure(cfg);
  ensureSweep();
  const rows = secret.decryptRows(channels || [], cfg.credKeyFile);
  const on = cfg.rtspProxy !== false;
  const want = new Map();
  if (on) {
    for (const ch of rows) {
      if (!ch.enabled) continue;
      for (const profile of ['main', 'sub']) {
        const url = profile === 'sub' ? (ch.sub_url || '') : (ch.main_url || '');
        if (!url) continue;
        // 录像只发生在主码流；这一路必须常驻，否则录像会断。
        // 【2.1.16】开移动侦测的通道，侦测 ffmpeg 拉的是「子码流」（没子码流才拉主码流）：
        // 那一路若仍按需（无人看 HLS 就 park），引擎上永远没有 publisher，
        // 侦测 ffmpeg 的 RTSP DESCRIBE 直接 404 秒退 → 事件中心永远是空的（真机踩到）。
        // 所以「侦测要用的那一路」也常驻：有子码流常驻 sub，没子码流常驻 main。
        const hasSub = !!ch.sub_url;
        const always = profile === 'sub'
          ? (!!ch.motion && hasSub)
          : (ch.record_mode !== 'off' || (!!ch.motion && !hasSub));
        want.set(pathName(ch, profile), { url, always });
      }
    }
  }
  // 引擎重启 / 保存配置会 force 重建，正在被观看的路要立刻恢复，别等下个分片请求
  const active = new Set();
  for (const [name, job] of Array.from(jobs.entries())) {
    if (procAlive(job) && (job.readers > 0 || Date.now() - job.lastActive < 5000)) active.add(name);
  }
  for (const [name, job] of Array.from(jobs.entries())) {
    const w = want.get(name);
    if (force || !w || job.url !== w.url) killJob(name, job, '配置变更');
    else job.always = w.always;
  }
  for (const [name, w] of want.entries()) {
    if (!jobs.has(name)) launch(name, w.url, w.always);
  }
  for (const name of active) touch(name);
  log.info('[rtsp-proxy] ' + (on ? '已启用' : '已关闭') + '，登记 ' + want.size +
    ' 路，常驻 ' + Array.from(jobs.values()).filter((j) => j.always).length +
    ' 路，空闲回收 ' + Math.round(idleMs() / 1000) + ' 秒');
}

function stopAll() {
  for (const [name, job] of Array.from(jobs.entries())) killJob(name, job, '应用停止');
  if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
}

function status() {
  return Array.from(jobs.entries()).map(([name, j]) => ({
    name, running: procAlive(j), standby: isStandby(name),
    always: j.always, recording: j.recording, readers: j.readers,
    transcode: j.transcode, restarts: j.restarts,
    idleSeconds: j.lastActive ? Math.round((Date.now() - j.lastActive) / 1000) : null,
  }));
}

module.exports = {
  reload, stopAll, status, touch, noteState, stopIdle, wakeAll,
  isStarting, isStandby, transcodeThreads, buildArgs, resetCodecCache,
  maybeRestartHung, maybeResetRestarts, reconnectDelay, trackBytes,
  NO_DATA_MS, NO_GROWTH_POLLS, POLL_GAP_WARN_MS, START_GRACE_MS, RECONNECT_GRACE_MS,
  RESTART_RESET_MS, STABLE_DATA_MS, sweep,
  setSpawnFactory: (fn) => { spawnFactory = fn; },
};
