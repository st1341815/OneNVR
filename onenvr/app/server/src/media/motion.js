'use strict';

/**
 * 移动侦测（场景变化检测）。
 *
 * 做法：每个开了侦测的通道拉一路低帧率视频进 ffmpeg，用 scene 分数过滤帧，
 * 只有画面变化超过阈值时才往外吐一行 metadata。
 *
 * 两个关键取舍：
 *  1. **从本机 MediaMTX 拉，而不是直连摄像机**。摄像机并发连接数通常只有 2~4 路，
 *     再开一路去侦测很可能把录像挤掉；本机引擎已经有一路了，这里复用即可。
 *  2. **一次「动作」只记一条事件**。连续有人走动时 scene 会一直超阈值，
 *     若逐帧上报，事件中心和微信都会被刷爆。所以按「静默 12 秒」切分事件段：
 *     段内只更新保持时间，段结束再来才算新事件。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const log = require('../util/log');

const EPISODE_GAP_MS = 12 * 1000;   // 静默多久算一次新动作
const MIN_EMIT_MS = 10 * 1000;      // 兜底下限（小于事件分段间隔，正常不会触发）
const YIELD_MS = 3 * 1000;          // 启动失败后的首次重试间隔
const MAX_BACKOFF_MS = 60 * 1000;

const procs = new Map();   // channelId -> 运行态
let handler = null;        // (channel, {score,newEpisode}) => void
let cfgRef = null;
let stopped = true;
let nowFn = () => Date.now();   // 自测可注入时钟，验证「静默 12 秒才算新事件」
let warnedNoBin = false;        // ffmpeg 缺失的告警只打一次，别每 30 秒刷屏

function setClock(fn) { nowFn = fn || (() => Date.now()); }

function setHandler(fn) { handler = fn; }

function binOf(cfg) {
  return (cfg && cfg.transcode && cfg.transcode.bin) ||
    (cfg && cfg.mediamtx && cfg.mediamtx.bin) || '';
}

/**
 * 灵敏度 1..100 → scene 阈值。
 * 灵敏度越高，阈值越低，越容易被判成「有动静」。
 *
 * ⚠️ 2.1.17 重新标定：ffmpeg 的 scene 分数是「整帧 luma 平均变化 / 255」，
 * 不是「变化像素占比」。实测（320px / 3fps，本机 3 路 TP-Link 子码流，2026-12-18）：
 *   - 夜里静止画面（压缩噪点 + fps 重复帧）：0.004 ~ 0.009
 *   - 白天客厅有人/电视（ch03）：段内最高 0.05 ~ 0.14
 *   - 大门早上光线/人影大变化（ch01）：0.5 ~ 1.0
 * 旧映射 50 档给到 0.19（≈ 整帧平均变化 48/255），比真人走动高一两个数量级，
 * 结果「开了侦测、人也在走」但一次都不触发 → 事件中心空、事件录像永远不启动。
 * 新映射：1 → 0.05，50 → 0.0275，100 → 0.005（静噪之上、真人走动之下）。
 */
function thresholdOf(sensitivity) {
  // 注意不能用 `Number(x) || 50`：0 会被当成「没填」而变成 50，越界值就夹不住了；
  // 但 null/空串（库里列没填）要按「默认 50 档」算，不能变成 0 再被夹到最不灵敏的 1 档
  let s = (sensitivity === null || sensitivity === undefined || sensitivity === '')
    ? NaN : Number(sensitivity);
  if (!Number.isFinite(s)) s = 50;
  s = Math.min(100, Math.max(1, s));
  return Math.round((0.05 - (s / 100) * 0.045) * 10000) / 10000;
}

function buildArgs(url, sensitivity) {
  const th = thresholdOf(sensitivity);
  return [
    '-hide_banner', '-loglevel', 'error',
    '-rtsp_transport', 'tcp',
    '-timeout', '10000000',            // 微秒：10 秒收不到数据就退出，交给重启逻辑
    '-i', url,
    '-an',
    '-vf', "fps=3,scale=320:-2,select='gt(scene," + th + ")',metadata=print:file=-",
    '-f', 'null', '-',
  ];
}

function startOne(cfg, ch, url) {
  const bin = binOf(cfg);
  if (!bin || !fs.existsSync(bin)) {
    if (!warnedNoBin) {
      warnedNoBin = true;
      log.warn('移动侦测无法开启：找不到 ffmpeg（' + (bin || '空路径') + '），事件中心不会有移动侦测事件');
    }
    return null;
  }
  let proc;
  try {
    proc = spawn(bin, buildArgs(url, ch.motion_sensitivity), { windowsHide: true });
  } catch (e) {
    log.warn('移动侦测启动失败（通道 ' + ch.idx + '）：' + e.message);
    return null;
  }

  const st = Object.assign(createState(ch), {
    url, path: pathOf(ch), proc, startedAt: Date.now(),
  });

  let buf = '';
  proc.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(st, line);
    }
    if (buf.length > 8192) buf = '';   // 异常输出时防止无限增长
  });
  proc.stderr.on('data', (d) => {
    st.stderr = (st.stderr + d.toString('utf8')).slice(-400);
  });
  proc.on('error', (e) => {
    st.stderr = '进程无法启动：' + e.message;
  });
  proc.on('close', () => {
    const cur = procs.get(ch.id);
    if (!cur || cur.proc !== proc) return;   // 已被主动替换/停止
    procs.delete(ch.id);
    const ran = Date.now() - st.startedAt;
    if (ran > 60000) { st.backoff = YIELD_MS; st.fastTries = 0; }  // 稳定跑过一分钟就重置退避
    // 【2.1.16】代理已在推流（流马上就绪，只是引擎还没 ready）→ 快速重试，
    // 否则 404 秒退会把指数退避顶到 60 秒，画面里有人走过也记不到事件。
    if (st.fastTries < 10 && proxyRunning(st.path)) {
      st.fastTries++;
      scheduleRestart(cfg, ch, Math.min(2000, st.backoff));
    } else {
      scheduleRestart(cfg, ch, st.backoff);
      st.backoff = Math.min(MAX_BACKOFF_MS, st.backoff * 2);
    }
    if (st.stderr) log.debug('移动侦测退出（通道 ' + ch.idx + '）：' + st.stderr.trim().slice(-120));
  });

  procs.set(ch.id, st);
  return st;
}

/**
 * 解析 ffmpeg 输出。select 过滤后的每一帧会打印成：
 *   frame:12   pts:6144   pts_time:2.048
 *   lavfi.scene_score=0.213
 * 也就是说，**能打印出来就代表这一帧超过了阈值**，不需要再比较数值。
 */
function onLine(st, line) {
  if (line.startsWith('frame:')) {
    // 上一帧没等到 scene_score 就已经是下一帧了：同样算一次触发
    if (st.sawFrame) fire(st);
    st.sawFrame = true;
    return;
  }
  const m = /lavfi\.scene_score=([0-9.]+)/.exec(line);
  if (m) {
    st.pendingScore = Number(m[1]) || 0;
    if (st.sawFrame) {
      st.sawFrame = false;
      fire(st);
    }
  }
}

function fire(st) {
  const now = nowFn();
  const newEpisode = now - st.lastHit > EPISODE_GAP_MS;
  st.lastHit = now;
  const score = st.pendingScore || 0;
  st.pendingScore = 0;
  // 【2.1.17】事件按段记（静默 12 秒才算新动作），但「保持录像」必须每次命中都刷新：
  // 旧实现非新段直接 return，人一直在画面里走动超过 60 秒后 hold 过期 → 录像停掉，
  // 明明画面还在动却「只录了一分钟」。
  const emit = newEpisode && (now - st.lastEmit >= MIN_EMIT_MS);
  if (emit) {
    st.lastEmit = now;
    st.lastEventAt = now;
    st.hits++;
  }
  try {
    if (handler) handler(st.ch, { score, newEpisode: emit, at: now });
  } catch (e) {
    log.warn('移动侦测回调失败：' + e.message);
  }
}

function scheduleRestart(cfg, ch, delay) {
  if (stopped) return;
  setTimeout(() => {
    if (stopped) return;
    const row = latest(ch.id);
    if (!row) return;
    startOne(cfg, row, row.__url);
  }, delay).unref();
}

// 重启时要用库里的最新配置（灵敏度可能刚被改过），这里做一次轻量查询
function latest(channelId) {
  try {
    const db = require('../db');
    const r = db.get().get('SELECT * FROM channels WHERE id=?', channelId);
    if (r && r.enabled && r.motion) {
      r.__url = urlOf(cfgRef, r);
      return r;
    }
  } catch (_) {}
  return null;
}

function urlOf(cfg, ch) {
  const port = (cfg && cfg.mediamtx && cfg.mediamtx.rtspPort) || 8554;
  return 'rtsp://127.0.0.1:' + port + '/' + pathOf(ch);
}

/** 侦测 ffmpeg 拉的引擎 path：有子码流用 chNN_sub，没有才用 chNN（主码流，无后缀） */
function pathOf(ch) {
  const n = 'ch' + String(ch.idx).padStart(2, '0');
  return ch.sub_url ? n + '_sub' : n;
}

/**
 * 该 path 在 rtsp-proxy 里是不是「正在推流」。
 * 代理刚被唤起 / 引擎还没 ready 时流要 1~3 秒才出得来，此时 404 秒退，
 * 不能按普通「摄像机离线」那样指数退避（否则一次失败就等到 60 秒后）。
 */
function proxyRunning(path) {
  if (!path) return false;
  try {
    const rtspProxy = require('./rtsp-proxy');
    return rtspProxy.status().some((s) => s.name === path && s.running);
  } catch (_) { return false; }
}

function stopOne(channelId) {
  const st = procs.get(channelId);
  if (!st) return;
  procs.delete(channelId);
  try { st.proc.kill('SIGKILL'); } catch (_) {}
}

/**
 * 与数据库对齐：该开的开、该关的关。
 * 传进来的 rows 必须是**已解密**的通道行（这里要判断有没有子码流）。
 */
function sync(cfg, rows) {
  cfgRef = cfg;
  stopped = false;
  const want = new Map();
  for (const ch of rows || []) {
    if (!ch || !ch.enabled || !ch.motion) continue;
    want.set(ch.id, ch);
  }
  for (const id of Array.from(procs.keys())) {
    if (!want.has(id)) stopOne(id);
  }
  for (const [id, ch] of want) {
    const url = urlOf(cfg, ch);
    const cur = procs.get(id);
    if (cur && cur.url === url) {
      // 灵敏度变了要重启才会生效（阈值是启动参数）
      if (Number(cur.ch.motion_sensitivity) === Number(ch.motion_sensitivity)) continue;
      stopOne(id);
    } else if (cur) {
      stopOne(id);
    }
    startOne(cfg, ch, url);
  }
}

function stopAll() {
  stopped = true;
  for (const id of Array.from(procs.keys())) stopOne(id);
}

function status() {
  return Array.from(procs.values()).map((s) => ({
    channelId: s.ch.id,
    idx: s.ch.idx,
    name: s.ch.name,
    running: !!(s.proc && !s.proc.killed),
    hits: s.hits,
    lastEventAt: s.lastEventAt,
    threshold: thresholdOf(s.ch.motion_sensitivity),
    error: s.proc && s.proc.exitCode != null ? (s.stderr || '已退出') : '',
  }));
}

module.exports = {
  setHandler, setClock, sync, stopAll, status, buildArgs, thresholdOf, urlOf, pathOf,
  EPISODE_GAP_MS,
  // 自测用：不必真的拉起 ffmpeg 也能验证解析与事件分段
  __test: { onLine, createState },
};

function createState(ch) {
  return {
    ch, url: '', path: '', proc: { killed: false, exitCode: null }, stderr: '',
    startedAt: 0, backoff: YIELD_MS, fastTries: 0, hits: 0, lastHit: 0, lastEmit: 0, lastEventAt: 0,
    pendingScore: 0, sawFrame: false,
  };
}
