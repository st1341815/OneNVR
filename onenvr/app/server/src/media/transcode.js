'use strict';

/**
 * H.265/HEVC → H.264 按需转码（双码流 + 播放会话版）。
 *
 * 为什么需要：多数 IPC 出厂默认主码流是 H.265，而 Chrome/Edge 在 MSE 里普遍
 * 解不了 HEVC。MediaMTX 只做协议转换与封装，不会改编码，所以必须有一个转码器。
 *
 * 链路（全程 127.0.0.1，对外仍只有 8080 一个端口）：
 *   摄像机主码流 H.265 → MediaMTX chNN（原样录像，画质不受损、不额外吃 CPU）
 *   摄像机子码流 H.264 → MediaMTX chNN_sub（浏览器直接看，零转码，首选兜底）
 *   子码流若也是 H.265 / 没配子码流 → ffmpeg 从子码流（优先）或主码流转成
 *      720P / 25fps / 2~3 Mbps 的 H.264 → RTMP 回推 tcNN → HLS → 浏览器
 *
 * 会话模型（用户要求：按「播放会话」拉起，空闲 10 秒回收）：
 *   - 每个播放页/回放页持有一个 viewerId，每 3 秒发一次心跳；
 *   - 多个窗口看同一路只起一个 ffmpeg，会话按 viewers 集合计数；
 *   - 最后一个观看者离开立即停止；页面崩溃/断网则由 10 秒空闲兜底回收；
 *   - 启动宽限 8 秒，给播放器连上 HLS 的时间。
 *
 * CPU 约束（用户要求：htop 里 x264 线程别超过物理核 50%）：
 *   - 按 /proc/cpuinfo 的真实物理核算总线程预算，再按并发路数分摊；
 *   - 解码、滤镜、x264 编码都显式 -threads N，不用 FFmpeg 自动开满逻辑核。
 *
 * 安全：输入用引擎内部 RTSP / 本地录像文件，命令行里不出现摄像机账号密码。
 */

const fs = require('fs');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const mt = require('./mediamtx');
const cpu = require('../util/cpu');
const log = require('../util/log');

/** 一键套用的预设（网页按钮用；真正生效的始终是下面的具体数值） */
const PRESETS = {
  low: { scale: 360, fps: 15, bitrate: 800, maxrate: 1000 },
  standard: { scale: 720, fps: 25, bitrate: 2500, maxrate: 3000 },
  high: { scale: 1080, fps: 25, bitrate: 4500, maxrate: 5500 },
};

/** 兼容旧配置：只有这三个名字合法，custom 表示按具体数值输出 */
const QUALITY = PRESETS;

const TICK_MS = 2000;                     // 10 秒空闲回收需要更密的巡检
const MAX_LIFETIME_MS = 30 * 60 * 1000;  // 无任何活跃迹象时的兜底（有心跳不会触发）

const sessions = new Map();              // key -> session
let idleTimer = null;
let spawnFactory = null;                 // 仅自测注入，用于验证控制逻辑

function setSpawnFactory(fn) { spawnFactory = fn; }

/* ==================== 硬件加速（VAAPI，Intel/AMD 核显） ==================== *
 * 内置 FFmpeg 8.1 静态构建带 h264_vaapi / hevc_vaapi 编码器与 libva。
 * 探测：/dev/dri/renderD* 存在且用 ffmpeg 实际编码几帧成功才启用；
 * 探测通过后走「软解 → 软缩放 → hwupload → GPU 编码」管线（最稳，
 * 解码/缩放开销远小于编码），GPU 只干最重的编码。
 * 运行中 GPU 会话异常早退 → 本次进程内标记回落 CPU，绝不黑屏。
 */

/**
 * FFmpeg 的 VAAPI 走 implib：运行时 dlopen("libva.so.2")，用系统那份。
 * 飞牛系统 /usr/lib/x86_64-linux-gnu/libva.so.2 是 2.17，缺 vaMapBuffer2，
 * dlopen 成功但第一次调用就 abort；媒体服务目录里那份是 2.25（符号齐全），
 * 且 VA 驱动（mesa radeonsi_drv_video.so，导出 __vaDriverInit_1_25）也由它加载。
 * 所以：该目录存在就把 LD_LIBRARY_PATH 前置，让 ffmpeg 用 2.25 的 libva。
 */
const LIBVA_DIR = '/usr/trim/lib/mediasrv/lib';
function ffmpegEnv() {
  const env = Object.assign({}, process.env);
  try {
    if (fs.existsSync(LIBVA_DIR + '/libva.so.2')) {
      env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH
        ? LIBVA_DIR + ':' + env.LD_LIBRARY_PATH
        : LIBVA_DIR;
    }
  } catch (_) {}
  return env;
}

let probeDeps = null;                    // 仅自测注入 { readdir, spawn }
function setProbeDeps(fn) { probeDeps = fn; }
let accelProbed = false;                 // 本次进程内已探测
let accelBroken = false;                 // 运行中 GPU 会话异常退出 → 回落 CPU

function accelMode(cfg) {
  const a = cfg && cfg.transcode && cfg.transcode.accel;
  return a === 'off' ? 'off' : 'auto';
}

function listRenderDevices(readdir) {
  const rd = readdir || fs.readdirSync;
  let names = [];
  try { names = rd('/dev/dri'); } catch (_) { return []; }
  return names.filter((n) => /^renderD\d+$/.test(n))
    .sort((a, b) => Number(a.slice(7)) - Number(b.slice(7)))
    .map((n) => '/dev/dri/' + n);
}

/**
 * 探测 VAAPI 是否真实可用：设备存在 + ffmpeg 实际编码 4 帧成功。
 * 结果缓存到本进程（recheck=true 时强制重测）。
 * 返回 { ok, device, reason }。
 */
function probeAccelerator(cfg, recheck) {
  if (accelProbed && !recheck) return accelResult;
  accelProbed = true;
  accelResult = { ok: false, device: '', reason: '' };

  const mode = accelMode(cfg);
  if (mode === 'off') { accelResult.reason = '已在设置中关闭'; return accelResult; }
  if (cfg.isWin) { accelResult.reason = 'Windows 开发环境不支持'; return accelResult; }

  const deps = probeDeps || { readdir: fs.readdirSync, spawn: null };
  const devices = listRenderDevices(deps.readdir);
  if (!devices.length) { accelResult.reason = '没有 /dev/dri 渲染设备（无核显或驱动未加载）'; return accelResult; }

  const dev = devices[0];
  // 运行用户不在 render 组时 open() 就是 EACCES，FFmpeg 只会给一句含糊的
  // "No VA display found"，这里先把权限问题单独点出来（自测注入时不查真实设备）
  if (!probeDeps) {
    try {
      fs.accessSync(dev, fs.constants.R_OK | fs.constants.W_OK);
    } catch (_) {
      accelResult.reason = '当前用户打不开 ' + dev + '（运行用户需加入 render 组）';
      return accelResult;
    }
  }
  const bin = cfg.transcode && cfg.transcode.bin;
  if (!bin) { accelResult.reason = '转码组件未配置'; return accelResult; }

  const args = [
    '-hide_banner', '-v', 'error', '-nostdin',
    '-init_hw_device', 'vaapi=va:' + dev, '-filter_hw_device', 'va',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=10:duration=0.4',
    '-vf', 'format=nv12,hwupload',
    '-c:v', 'h264_vaapi', '-frames:v', '4', '-f', 'null', '-',
  ];
  const realSpawn = deps.spawn || spawnSync;
  const r = realSpawn(bin, args, { timeout: 8000, killSignal: 'SIGKILL', env: ffmpegEnv() });
  if (!r || r.status !== 0) {
    // spawnSync 的 stderr 默认是 Buffer，直接 .trim() 会抛 TypeError（/api/health 整个 500）。
    // 真因在**第一行**（如 "No VA display found for device: ..."），最后一行
    // "Error parsing global options: Invalid argument" 只是 FFmpeg 的外层包装
    const errLines = String((r && r.stderr) || '').trim().split('\n')
      .map((s) => s.trim()).filter(Boolean);
    const errFirst = (errLines[0] || '').slice(0, 160);
    accelResult.reason = errFirst
      ? ('VAAPI 测试编码失败：' + errFirst)
      : 'VAAPI 测试编码失败（设备无 H.264 编码能力或驱动异常）';
    return accelResult;
  }
  accelResult = { ok: true, device: dev, reason: '' };
  return accelResult;
}

let accelResult = { ok: false, device: '', reason: '未探测' };

function accelStatus(cfg) {
  const mode = accelMode(cfg);
  const pr = (mode === 'auto') ? probeAccelerator(cfg) : accelResult;
  return {
    mode,
    ok: mode === 'auto' && pr.ok && !accelBroken,
    device: pr.device,
    reason: accelBroken && mode === 'auto'
      ? 'GPU 会话异常退出，已自动回落 CPU（重启应用后重试）'
      : pr.reason,
  };
}

/** GPU 编码命令行：软解 + 软缩放（与 CPU 版同一滤镜链）→ hwupload → h264_vaapi */
function buildVaapiArgs(cfg, o, s, vf, gop) {
  return [
    '-hide_banner', '-loglevel', 'warning', '-nostdin',
    '-init_hw_device', 'vaapi=va:' + o.device, '-filter_hw_device', 'va',
  ].concat(
    o.kind === 'playback' ? ['-ss', String(Math.min(86400, Math.round(Number(o.seek) || 0)))] : ['-rtsp_transport', 'tcp'],
    ['-threads', '2', '-filter_threads', '2',
      '-i', o.input,
      '-map', '0:v:0', '-map', '0:a:0?',
      '-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '32k',
      // 帧上 GPU：编码全程在核显，软解/软缩放线程限 2（远轻于编码）
      '-vf', vf + ',format=nv12,hwupload',
      '-c:v', 'h264_vaapi', '-profile:v', 'main', '-bf', '0',
      '-b:v', s.bitrate + 'k', '-maxrate', s.maxrate + 'k', '-bufsize', s.bufsize + 'k',
      '-g', gop, '-keyint_min', gop,
      '-f', 'flv', 'rtmp://127.0.0.1:' + (cfg.mediamtx.rtmpPort || 1935) + '/' + o.outPath,
    ]);
}

function intOf(v, def, min, max) {
  return cpu.clampInt(v, def, min, max);
}

/** 输出规格：默认 720P / 25fps / 目标 2.5M、上限 3M，全部可在网页调整 */
function outputSpec(cfg) {
  const t = cfg.transcode || {};
  const scale = intOf(t.scale, 720, 0, 2160);          // 0 = 不缩放（最吃 CPU）
  const fps = intOf(t.fps, 25, 5, 60);
  const bitrate = intOf(t.bitrate, 2500, 300, 12000);  // kbps
  const maxrate = Math.max(bitrate, intOf(t.maxrate, 3000, 300, 16000));
  return { scale, fps, bitrate, maxrate, bufsize: maxrate * 2 };
}

/** 线程预算：所有并发 ffmpeg 的 x264 线程总数 ≤ 物理核 × cpuPercent */
function cpuSpec(cfg) {
  const t = cfg.transcode || {};
  return cpu.threadBudget(intOf(t.cpuPercent, 50, 10, 100), maxSessions(cfg));
}

function maxSessions(cfg) {
  const n = Number(cfg.transcode && cfg.transcode.maxSessions);
  return Number.isFinite(n) && n >= 1 ? Math.min(8, Math.floor(n)) : 2;
}

/** 实际生效并发上限：低核心数机器上不允许「每路 1 线程 × 8 路」超过预算 */
function effectiveSessions(cfg) {
  return Math.min(maxSessions(cfg), cpuSpec(cfg).allowedSessions);
}

function idleMs(cfg) {
  return intOf(cfg.transcode && cfg.transcode.idleSeconds, 10, 5, 600) * 1000;
}

function graceMs(cfg) {
  return intOf(cfg.transcode && cfg.transcode.graceSeconds, 8, 2, 60) * 1000;
}

/**
 * 转码输入源策略。
 * auto（默认）：有子码流就用子码流 —— 低分辨率输入能大幅降低解码+缩放开销；
 * sub：只用子码流；main：只用主码流（原分辨率，最吃 CPU）。
 */
function chooseSource(cfg, ch) {
  const pref = String((cfg.transcode && cfg.transcode.source) || 'auto').toLowerCase();
  const hasSub = !!(ch && ch.sub_url);
  if (pref === 'sub') return hasSub ? 'sub' : 'main';
  if (pref === 'main') return 'main';
  return hasSub ? 'sub' : 'main';
}

/**
 * 组件是否可用。飞牛上必须是 Linux ELF —— 曾出现过 Windows PE 被误打进包、
 * 启动即 EACCES 的事故，这里从文件头再挡一道。
 */
function available(cfg) {
  if (!cfg.transcode || cfg.transcode.enabled === false) {
    return { ok: false, reason: 'disabled', bin: cfg.transcode && cfg.transcode.bin };
  }
  const bin = cfg.transcode.bin;
  try {
    const st = fs.statSync(bin);
    if (!st.isFile()) return { ok: false, reason: 'not-a-file', bin };
    const fd = fs.openSync(bin, 'r');
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, 0);
    fs.closeSync(fd);
    const hex = head.toString('hex');
    const isElf = hex === '7f454c46';
    const isPe = hex.startsWith('4d5a');
    if (cfg.isWin ? !isPe : !isElf) {
      return {
        ok: false,
        reason: cfg.isWin ? 'not-windows-exe' : 'not-linux-elf',
        bin, head: hex,
      };
    }
    return { ok: true, bin, size: st.size, version: 'FFmpeg 8.1 静态构建（GPLv3）' };
  } catch (e) {
    return { ok: false, reason: 'missing', bin, error: e.message };
  }
}

/**
 * 生成 ffmpeg 命令行。导出给自测逐项断言，避免参数写错只能靠真机试出来。
 * o = { kind:'live'|'playback', input, outPath, seek }
 */
function buildArgs(cfg, o) {
  const s = outputSpec(cfg);
  const b = cpuSpec(cfg);
  const N = String(b.perSession);
  // 压到 720P 且「不放大」：min(720,ih) 保证小码流原样输出，16:9 输入刚好 1280×720
  const scale = s.scale ? "scale=-2:'min(" + s.scale + ",ih)'" : '';
  const vf = (scale ? scale + ',' : '') + 'fps=' + s.fps;
  // 1 秒一个关键帧，和 MediaMTX 的 1s HLS 切片对齐，预览延迟才压得下来
  const gop = String(s.fps);

  // GPU 编码（VAAPI）：滤镜链与 CPU 版一致，末尾接 hwupload 上 GPU
  if (o.vaapi && o.device) return buildVaapiArgs(cfg, o, s, vf, gop);

  const args = ['-hide_banner', '-loglevel', 'warning', '-nostdin'];

  // 解码线程与滤镜线程：不显式限制时 FFmpeg 会按逻辑核开满
  args.push('-threads', N, '-filter_threads', N);

  if (o.kind === 'playback') {
    // 放在 -i 之前做关键帧快速定位；录像文件是本地路径，不需要 RTSP 参数
    const seek = Number(o.seek) || 0;
    if (seek > 0) args.push('-ss', String(Math.min(86400, Math.round(seek))));
  } else {
    args.push('-rtsp_transport', 'tcp');
  }

  args.push('-i', o.input);
  // 视频取第一路。音频这里也要转 AAC：本链路输出 FLV/RTMP，PCMA 塞不进去，
  // 而浏览器（MSE）只认 AAC —— 相机默认的 G.711A 必须在这一跳换掉。
  // '0:a:0?' 的问号表示可选：没有音轨的相机不报错，照旧只出视频。
  args.push('-map', '0:v:0', '-map', '0:a:0?');
  args.push('-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '32k');
  args.push('-vf', vf);
  args.push(
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-profile:v', 'main', '-pix_fmt', 'yuv420p',
    // 固定码率区间：目标 2.5M、瞬时不超过 3M（VBV 2 秒缓冲）
    '-b:v', s.bitrate + 'k', '-maxrate', s.maxrate + 'k', '-bufsize', s.bufsize + 'k',
    '-g', gop, '-keyint_min', gop, '-sc_threshold', '0'
  );
  // 编码线程同样限死；sliced-threads=0 与 lookahead-threads=1 防止 zerolatency
  // 再拉起额外线程，htop 里的 NLWP 才对得上预算
  args.push('-threads', N,
    '-x264-params', 'threads=' + N + ':lookahead-threads=1:sliced-threads=0');
  args.push('-f', 'flv',
    'rtmp://127.0.0.1:' + (cfg.mediamtx.rtmpPort || 1935) + '/' + o.outPath);
  return args;
}

function hlsOf(outPath) {
  return '/hls/' + outPath + '/index.m3u8';
}

function keyOf(o) {
  return o.kind + ':' + o.idx + ':' + o.stream + ':' + (o.file || '');
}

function newViewerId() {
  return crypto.randomBytes(8).toString('hex');
}

async function readersOf(cfg, outPath) {
  try {
    const r = await mt.apiRequest(cfg, 'GET', '/v3/paths/get/' + encodeURIComponent(outPath), null, 2500);
    if (!r) return -1;
    return Array.isArray(r.readers) ? r.readers.length : 0;
  } catch (_) {
    return -1; // 引擎 API 不通时保守处理：不据此判定活跃，但会话心跳仍可回收
  }
}

function publicSession(s) {
  return {
    key: s.key,
    kind: s.kind,
    idx: s.idx,
    stream: s.stream,
    outPath: s.outPath,
    hls: hlsOf(s.outPath),
    readers: s.readers,
    viewers: s.viewers.size,
    startedAt: s.startedAt,
    lastActive: s.lastActive,
    seek: s.seek || 0,
    threads: s.threads,
    accel: s.vaapi ? 'vaapi' : 'cpu',
    pid: s.child && s.child.pid ? s.child.pid : null,
  };
}

function status(cfg) {
  const av = available(cfg);
  const out = outputSpec(cfg);
  const b = cpuSpec(cfg);
  return {
    ok: true,
    available: av.ok,
    reason: av.ok ? null : av.reason,
    component: av.ok ? { bin: av.bin, size: av.size, version: av.version } : null,
    engineRunning: mt.isRunning(),
    enabled: !(cfg.transcode && cfg.transcode.enabled === false),
    maxSessions: maxSessions(cfg),
    effectiveMaxSessions: effectiveSessions(cfg),
    quality: (cfg.transcode && cfg.transcode.quality) || 'custom',
    idleSeconds: Math.round(idleMs(cfg) / 1000),
    graceSeconds: Math.round(graceMs(cfg) / 1000),
    output: out,
    cpu: b,
    source: (cfg.transcode && cfg.transcode.source) || 'auto',
    accel: accelStatus(cfg),
    count: sessions.size,
    running: Array.from(sessions.values()).map(publicSession),
  };
}

/** 停止一路；reason 只用于日志 */
function stop(key, reason) {
  const s = sessions.get(key);
  if (!s) return false;
  sessions.delete(key);
  s.stopping = true;
  try {
    s.child.kill('SIGTERM');
    const c = s.child;
    setTimeout(() => {
      try { c.kill('SIGKILL'); } catch (_) {}
    }, 3000).unref();
  } catch (_) {}
  log.info('转码已停止：' + key + '（' + (reason || 'manual') + '）');
  return true;
}

function stopAll() {
  for (const key of Array.from(sessions.keys())) stop(key, 'shutdown');
  if (idleTimer) {
    clearInterval(idleTimer);
    idleTimer = null;
  }
}

/** 播放会话保活：页面每 3 秒调用一次，超过空闲时长未心跳的会话会被清掉 */
function heartbeat(key, viewerId, cfg) {
  const s = sessions.get(key);
  if (!s) return { ok: false, reason: 'not-found' };
  const id = String(viewerId || 'anonymous');
  s.viewers.set(id, Date.now());
  s.lastActive = Date.now();
  return { ok: true, viewers: s.viewers.size, idleSeconds: Math.round(idleMs(cfg) / 1000) };
}

/** 观看者离开；最后一个离开立即释放 ffmpeg，不必再等 10 秒 */
function leave(key, viewerId) {
  const s = sessions.get(key);
  if (!s) return { ok: false, stopped: 0 };
  s.viewers.delete(String(viewerId || 'anonymous'));
  if (s.viewers.size > 0) return { ok: true, stopped: 0, viewers: s.viewers.size };
  return { ok: true, stopped: stop(key, 'last-viewer-left') ? 1 : 0, viewers: 0 };
}

/** 空闲回收：先看播放会话，再看引擎 viewers；两者都无人才停 */
async function reap(cfg) {
  const now = Date.now();
  const idle = idleMs(cfg);
  const grace = graceMs(cfg);
  for (const [key, s] of Array.from(sessions.entries())) {
    // 逐个清掉超时未心跳的观看者（页面崩溃 / 断网 / 直接关标签页）
    for (const [vid, seen] of Array.from(s.viewers.entries())) {
      if (now - seen > idle) s.viewers.delete(vid);
    }
    // 引擎 viewers 也查一次：既给状态页展示，也兼容没走本页心跳的直接拉流
    const readers = await readersOf(cfg, s.outPath);
    s.readers = readers;
    if (s.viewers.size > 0 || readers > 0) {
      s.lastActive = now;
      continue;
    }
    if (now - s.lastActive > MAX_LIFETIME_MS) {
      stop(key, 'max-lifetime');
      continue;
    }
    // readers < 0（引擎 API 查不到）不再无限等待，仍按会话心跳时间回收
    if (now - s.startedAt < grace) continue; // 刚启动，等播放器连上
    if (now - s.lastActive > idle) stop(key, 'idle');
  }
}

function ensureTimer(cfg) {
  if (idleTimer) return;
  idleTimer = setInterval(() => { reap(cfg).catch(() => {}); }, TICK_MS);
  if (idleTimer.unref) idleTimer.unref();
}

/**
 * 启动（或复用）一路转码。
 * o = { kind, idx, stream, input, outPath, file, seek, viewerId }
 */
async function start(cfg, o) {
  const av = available(cfg);
  if (!av.ok) {
    const msg = av.reason === 'not-linux-elf'
      ? '转码组件不是 Linux 可执行文件，请重新安装本应用'
      : '未找到 H.265 转码组件，请重新安装本应用';
    return { ok: false, reason: av.reason, message: msg };
  }

  const viewerId = String(o.viewerId || newViewerId());
  const key = keyOf(o);
  const existing = sessions.get(key);
  if (existing) {
    // 回放拖动进度：seek 变了就重启这一路（overridePublisher 会顶掉旧推流）
    if (Number(existing.seek || 0) === Number(o.seek || 0)) {
      existing.viewers.set(viewerId, Date.now());
      existing.lastActive = Date.now();
      return {
        ok: true, reused: true, key, viewerId,
        hls: hlsOf(existing.outPath), session: publicSession(existing),
      };
    }
    stop(key, 'seek-changed');
  }

  // 并发上限：先把已经没人看的回收掉，仍满则明确拒绝，不静默掐掉别人画面
  await reap(cfg);
  const cap = effectiveSessions(cfg);
  if (sessions.size >= cap) {
    return {
      ok: false,
      reason: 'busy',
      message: '同时转码已达上限 ' + cap + ' 路（CPU 线程预算 ' +
        cpuSpec(cfg).totalThreads + ' 线程）。请关闭其它转码窗口，或在「配置 → 转码设置」里调整并发与 CPU 预算。',
    };
  }

  // 硬件加速：auto 且探测通过才走 GPU；运行中异常早退会置 accelBroken 自动回落
  let vaapi = false;
  let device = '';
  const ac = accelStatus(cfg);
  if (ac.ok) { vaapi = true; device = ac.device; }

  const args = buildArgs(cfg, Object.assign({}, o, { vaapi, device }));
  let child;
  try {
    child = (spawnFactory || spawn)(av.bin, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: ffmpegEnv(),
    });
  } catch (e) {
    return { ok: false, reason: 'spawn-error', message: '转码进程启动失败：' + e.message };
  }

  const viewers = new Map();
  viewers.set(viewerId, Date.now());
  const s = {
    key, kind: o.kind, idx: o.idx, stream: o.stream,
    outPath: o.outPath, file: o.file || '', seek: Number(o.seek) || 0,
    child, args, startedAt: Date.now(), lastActive: Date.now(),
    readers: 0, stopping: false, viewers, threads: vaapi ? 2 : cpuSpec(cfg).perSession,
    vaapi: vaapi, device: device,
  };
  sessions.set(key, s);
  ensureTimer(cfg);

  // ffmpeg 的 stderr 只可能含内部 RTSP / 本地文件路径，没有摄像机密码；
  // 仍截断后再记，避免日志被刷爆
  if (child.stderr && child.stderr.on) {
    let lines = 0;
    child.stderr.on('data', (d) => {
      if (lines++ > 20) return;
      const t = d.toString().trim().slice(0, 300);
      if (t) log.warn('[transcode] ' + t);
    });
  }
  if (typeof child.on === 'function') {
    child.on('error', (e) => {
      log.warn('转码进程异常 ' + key + '：' + e.message);
      if (sessions.get(key) === s) sessions.delete(key);
    });
    child.on('exit', (code, signal) => {
      if (sessions.get(key) === s) sessions.delete(key);
      // GPU 会话异常早退（非主动停止、存活不到 10 秒）：标记回落 CPU，
      // 后续会话自动改用 x264，绝不让画面一直黑着
      if (s.vaapi && !s.stopping && Date.now() - s.startedAt < 10000) {
        accelBroken = true;
        log.warn('硬件转码会话异常退出，已自动回落 CPU 软编：' + key);
      }
      // 不自动重启：摄像机离线或推流失败时无限拉起只会白耗 CPU，
      // 前端轮询状态看到会话消失后会提示用户重试
      log.warn('转码进程退出 ' + key + ' code=' + code + ' signal=' + signal +
        (s.stopping ? '（主动停止）' : '（可在页面点重试）'));
    });
  }

  const out = outputSpec(cfg);
  log.info('转码已启动：' + key + ' → ' + o.outPath +
    '（' + (out.scale ? out.scale + 'P' : '原始分辨率') + ' / ' + out.fps + 'fps / ' +
    out.bitrate + '-' + out.maxrate + 'kbps / ' +
    (vaapi ? 'GPU VAAPI 编码 · ' + device : 'x264 ' + s.threads + ' 线程') + ' / ' +
    viewers.size + ' 个播放会话）');
  return {
    ok: true, reused: false, key, viewerId,
    hls: hlsOf(o.outPath), outPath: o.outPath,
    session: publicSession(s),
  };
}

module.exports = {
  PRESETS, QUALITY, available, buildArgs, outputSpec, cpuSpec, chooseSource,
  start, stop, stopAll, status, reap, heartbeat, leave, newViewerId,
  keyOf, hlsOf, maxSessions, effectiveSessions, idleMs, graceMs,
  setSpawnFactory, _sessions: sessions,
  accelMode, probeAccelerator, accelStatus, listRenderDevices, setProbeDeps, ffmpegEnv,
  resetAccelState: function () {
    accelProbed = false; accelBroken = false;
    accelResult = { ok: false, device: '', reason: '未探测' };
  },
};
