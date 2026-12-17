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

function setClock(fn) { nowFn = fn || (() => Date.now()); }

function setHandler(fn) { handler = fn; }

function binOf(cfg) {
  return (cfg && cfg.transcode && cfg.transcode.bin) ||
    (cfg && cfg.mediamtx && cfg.mediamtx.bin) || '';
}

/**
 * 灵敏度 1..100 → scene 阈值。
 * 灵敏度越高，阈值越低，越容易被判成「有动静」。
 * 50（默认）约 0.19：能滤掉光照缓慢变化与压缩噪点，人走过基本必触发。
 */
function thresholdOf(sensitivity) {
  // 注意不能用 `Number(x) || 50`：0 会被当成「没填」而变成 50，越界值就夹不住了
  let s = Number(sensitivity);
  if (!Number.isFinite(s)) s = 50;
  s = Math.min(100, Math.max(1, s));
  return Math.round((0.35 - (s / 100) * 0.32) * 1000) / 1000;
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
  if (!bin || !fs.existsSync(bin)) return null;
  let proc;
  try {
    proc = spawn(bin, buildArgs(url, ch.motion_sensitivity), { windowsHide: true });
  } catch (e) {
    log.warn('移动侦测启动失败（通道 ' + ch.idx + '）：' + e.message);
    return null;
  }

  const st = Object.assign(createState(ch), { url, proc, startedAt: Date.now() });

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
    if (ran > 60000) st.backoff = YIELD_MS;   // 稳定跑过一分钟就重置退避
    scheduleRestart(cfg, ch, st.backoff);
    st.backoff = Math.min(MAX_BACKOFF_MS, st.backoff * 2);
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
  if (!newEpisode) return;
  if (now - st.lastEmit < MIN_EMIT_MS) return;
  st.lastEmit = now;
  st.lastEventAt = now;
  st.hits++;
  const score = st.pendingScore || 0;
  st.pendingScore = 0;
  try {
    if (handler) handler(st.ch, { score, newEpisode: true, at: now });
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
  const name = 'ch' + String(ch.idx).padStart(2, '0') + (ch.sub_url ? '_sub' : '_main');
  return 'rtsp://127.0.0.1:' + port + '/' + name;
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
  setHandler, setClock, sync, stopAll, status, buildArgs, thresholdOf, urlOf,
  EPISODE_GAP_MS,
  // 自测用：不必真的拉起 ffmpeg 也能验证解析与事件分段
  __test: { onLine, createState },
};

function createState(ch) {
  return {
    ch, url: '', proc: { killed: false, exitCode: null }, stderr: '',
    startedAt: 0, backoff: YIELD_MS, hits: 0, lastHit: 0, lastEmit: 0, lastEventAt: 0,
    pendingScore: 0, sawFrame: false,
  };
}
