'use strict';

/**
 * 宠物检测（猫 / 狗）—— 只回答一个问题：**这一路画面里现在有没有宠物**。
 *
 * 做法：每个开了宠物检测的通道拉一路低帧率视频进 ffmpeg，直接吐 640×640 的
 * rawvideo（rgb24）到 stdout，Node 侧按定长字节切帧 → 送 YOLOv8n（ONNX）推理 →
 * 取 COCO 第 15（cat）/ 16（dog）类的最高置信度 → 超阈值算「有宠物」。
 *
 * 和 media/motion.js 是同一套骨架（ffmpeg 子进程 + setHandler/sync/status +
 * 「静默切段」），差别只有两点：
 *  1. 判定从「变化像素占比」换成「模型置信度」；
 *  2. 阈值放得很松（0.25 / 单帧命中即算），**要的是「有宠物活动」不是精确统计**，
 *     误报多一点无所谓，宁可多录一段也不要漏。
 *
 * 三个取舍（踩过的坑都写这儿）：
 *  - **ffmpeg 直接吐 rawvideo，不走 mjpeg**：吐 JPEG 就得在 Node 里再找一个 JPEG
 *    解码器（多一个依赖）；decode + 缩放 + letterbox 全交给 ffmpeg 是白送的。
 *  - **从本机 MediaMTX 拉子码流，不直连摄像机**：摄像机并发连接只有 2~4 路，
 *    再开一路去检测可能把录像挤掉；引擎本来就有这一路了。
 *  - **不建新表**：命中直接写 events（type='pet'），并且顺手调
 *    scheduler.noteMotion() —— 事件录像的 hold、motion_spans 打标、回放「仅事件录像」
 *    筛选全都白得。
 *
 * 依赖：onnxruntime-node（裁剪版，只留 linux/x64 三个文件）+ models/yolov8n.onnx。
 * 缺任何一个都只是「宠物检测不可用」的告警，不影响其它功能（见 ensureSession）。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const log = require('../util/log');

const SIZE = 640;                          // 模型输入边长（YOLOv8 固定 640）
const FRAME_BYTES = SIZE * SIZE * 3;       // 一帧 rgb24 的字节数 = 1,228,800
const FPS = 1;                             // 抽帧率：1 秒 1 帧够用（宠物不会瞬移）
const CONF_MIN = 0.25;                     // 置信度阈值：宽松档，认到 0.25 就算
const CONFIRM_WINDOW = 10;                 // 判定窗口：最近 10 帧（10 秒）
const CONFIRM_HITS = 1;                    // 窗口内 1 帧命中即算「有宠物」（宽松档）
const EPISODE_GAP_MS = 20 * 1000;          // 静默 20 秒才算新的一次「出现」
const YIELD_MS = 3 * 1000;                 // 启动失败后的首次重试间隔
const MAX_BACKOFF_MS = 60 * 1000;

/** COCO 类别号 → 名字。只认这两类，其余 78 类直接丢 */
const PET_CLASSES = [[15, 'cat'], [16, 'dog']];

const MODEL_FILE = path.join(__dirname, '../../models/yolov8n.onnx');

const procs = new Map();   // channelId -> 运行态
let handler = null;        // (channel, {label, conf, newEpisode, at}) => void
let stopped = true;
let ort = null;            // onnxruntime-node 模块
let session = null;        // InferenceSession（全局共享一个，多通道复用）
let loading = null;        // Promise：避免并发重复加载
let loadErr = '';          // 加载失败原因（status 里给前端看）
let warnedNoBin = false;

function setHandler(fn) { handler = fn; }

function binOf(cfg) {
  return (cfg && cfg.transcode && cfg.transcode.bin) ||
    (cfg && cfg.mediamtx && cfg.mediamtx.bin) || '';
}

function modelPath() {
  return process.env.NVR_PET_MODEL || MODEL_FILE;
}

/**
 * 懒加载模型（全局只建一个 session，多通道复用）。
 * 失败不抛异常：只是这一路功能不可用，其它功能照跑。
 */
function ensureSession() {
  if (session) return Promise.resolve(session);
  if (loading) return loading;
  loading = (async () => {
    const file = modelPath();
    if (!fs.existsSync(file)) {
      loadErr = '找不到模型文件 ' + file;
      log.warn('宠物检测不可用：' + loadErr);
      return null;
    }
    try {
      ort = require('onnxruntime-node');
    } catch (e) {
      loadErr = '找不到 onnxruntime-node（' + e.message + '）';
      log.warn('宠物检测不可用：' + loadErr);
      return null;
    }
    try {
      session = await ort.InferenceSession.create(file, {
        intraOpNumThreads: 2,        // 实测 4 线程 23.6ms/帧；2 线程够用且不抢录像的 CPU
        graphOptimizationLevel: 'all',
      });
      loadErr = '';
      log.info('宠物检测模型已加载：' + path.basename(file));
    } catch (e) {
      loadErr = '模型加载失败：' + e.message;
      log.warn('宠物检测不可用：' + loadErr);
    }
    return session;
  })();
  return loading;
}

/** ffmpeg 参数：抽 1 fps → 缩放 + letterbox 到 640×640 → 吐 rgb24 裸流 */
function buildArgs(url) {
  return [
    '-hide_banner', '-nostats', '-loglevel', 'error',
    '-rtsp_transport', 'tcp',
    '-timeout', '10000000',
    '-i', url,
    '-an',
    '-vf', 'fps=' + FPS +
      ',scale=' + SIZE + ':' + SIZE + ':force_original_aspect_ratio=decrease' +
      ',pad=' + SIZE + ':' + SIZE + ':(ow-iw)/2:(oh-ih)/2',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ];
}

/**
 * 推理一帧，返回 {label, conf}。
 * 输出布局两种都兼容：标准 YOLOv8 是 [1, 84, 8400]（channel-first），
 * 有的导出是 [1, 8400, 84] —— 用 dims 大小判断，别写死。
 * 坐标一律不解析：这个功能只问「有没有」，不问「在哪儿」。
 */
async function detect(buf) {
  const n = SIZE * SIZE;
  const t = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    t[i] = buf[i * 3] / 255;
    t[n + i] = buf[i * 3 + 1] / 255;
    t[2 * n + i] = buf[i * 3 + 2] / 255;
  }
  const out = await session.run({
    [session.inputNames[0]]: new ort.Tensor('float32', t, [1, 3, SIZE, SIZE]),
  });
  const o = out[session.outputNames[0]];
  const d = o.dims;
  const a = d[1] > d[2];                      // true → [1, A, C]
  const nA = a ? d[1] : d[2];                 // anchor 数（8400）
  const nC = a ? d[2] : d[1];                 // 类别数 + 4（84）
  let best = 0;
  let label = '';
  for (const [cls, name] of PET_CLASSES) {
    // ⚠️ 通道偏移是 cls + 4：输出前 4 行是 cx,cy,w,h，类别 0 在第 5 行。
    // 直接用 cls 去取会取到「错位 4 类」的分数 —— 实测会得到 0.026 这种假低分
    // （dog 的 0.933 被读成了别的类），差点以为是模型不行。
    const ch = cls + 4;
    if (ch >= nC) continue;
    for (let i = 0; i < nA; i++) {
      const v = a ? o.data[i * nC + ch] : o.data[ch * nA + i];
      if (v > best) { best = v; label = name; }
    }
  }
  return { label, conf: best };
}

function createState(ch) {
  return {
    ch, url: '', path: '', proc: { killed: false, exitCode: null },
    startedAt: 0, backoff: YIELD_MS,
    frames: 0, busy: false, ms: 0,
    window: [], lastHitInfo: null,
    hits: 0, lastHit: 0, lastEventAt: 0,
    error: '',
  };
}

function startOne(cfg, ch, url) {
  const bin = binOf(cfg);
  if (!bin || !fs.existsSync(bin)) {
    if (!warnedNoBin) {
      warnedNoBin = true;
      log.warn('宠物检测无法开启：找不到 ffmpeg（' + (bin || '空路径') + '）');
    }
    return null;
  }
  let proc;
  try {
    proc = spawn(bin, buildArgs(url), { windowsHide: true });
  } catch (e) {
    log.warn('宠物检测启动失败（通道 ' + ch.idx + '）：' + e.message);
    return null;
  }

  const st = Object.assign(createState(ch), {
    url, path: pathOf(ch), proc, startedAt: Date.now(),
  });

  let acc = Buffer.alloc(0);
  proc.stdout.on('data', (d) => {
    acc = acc.length ? Buffer.concat([acc, d]) : d;
    while (acc.length >= FRAME_BYTES) {
      const frame = acc.subarray(0, FRAME_BYTES);
      acc = acc.subarray(FRAME_BYTES);
      onFrame(st, frame);
    }
    if (acc.length > FRAME_BYTES * 4) acc = Buffer.alloc(0);   // 异常输出防无限增长
  });
  proc.stderr.on('data', (d) => {
    const s = d.toString('utf8').trim();
    if (s) st.error = s.slice(-200);
  });
  proc.on('error', (e) => { st.error = '进程无法启动：' + e.message; });
  proc.on('close', () => {
    const cur = procs.get(ch.id);
    if (!cur || cur.proc !== proc) return;   // 已被主动替换/停止
    procs.delete(ch.id);
    const ran = Date.now() - st.startedAt;
    if (ran > 60000) st.backoff = YIELD_MS;  // 稳定跑过一分钟就重置退避
    scheduleRestart(ch, st.backoff);
    st.backoff = Math.min(MAX_BACKOFF_MS, st.backoff * 2);
  });

  procs.set(ch.id, st);
  return st;
}

/** 一帧 → 推理 → 连续确认 → 命中回调 */
function onFrame(st, frame) {
  if (st.busy || !session) return;   // 上一帧还没算完就丢掉这一帧，别堆积
  st.busy = true;
  const t0 = Date.now();
  detect(frame).then((hit) => {
    st.busy = false;
    st.frames++;
    st.ms = Date.now() - t0;
    const ok = !!(hit && hit.conf >= CONF_MIN);
    if (ok) st.lastHitInfo = hit;
    st.window.push(ok ? 1 : 0);
    if (st.window.length > CONFIRM_WINDOW) st.window.shift();
    let over = 0;
    for (const v of st.window) over += v;
    if (over >= CONFIRM_HITS && st.lastHitInfo) fire(st, st.lastHitInfo);
  }).catch((e) => {
    st.busy = false;
    st.error = '推理失败：' + e.message;
  });
}

/** 命中：静默 20 秒才算新的一次「出现」；每帧命中都回调（刷新录像 hold） */
function fire(st, hit) {
  const now = Date.now();
  const newEpisode = now - st.lastHit > EPISODE_GAP_MS;
  st.lastHit = now;
  if (newEpisode) {
    st.hits++;
    st.lastEventAt = now;
  }
  try {
    if (handler) {
      handler(st.ch, { label: hit.label, conf: hit.conf, newEpisode, at: now });
    }
  } catch (e) {
    log.warn('宠物检测回调失败：' + e.message);
  }
}

function scheduleRestart(ch, delay) {
  if (stopped) return;
  setTimeout(() => {
    if (stopped) return;
    const row = latest(ch.id);
    if (!row) return;
    startOne(cfgRef, row, row.__url);
  }, delay).unref();
}

let cfgRef = null;

/** 重启时要用库里的最新配置（开关可能刚被改过），这里做一次轻量查询 */
function latest(channelId) {
  try {
    const db = require('../db');
    const r = db.get().get('SELECT * FROM channels WHERE id=?', channelId);
    if (r && r.enabled && r.pet_detect) {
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

/** 拉的引擎 path：有子码流用 chNN_sub，没有才用 chNN（主码流） */
function pathOf(ch) {
  const n = 'ch' + String(ch.idx).padStart(2, '0');
  return ch.sub_url ? n + '_sub' : n;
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
    if (!ch || !ch.enabled || !ch.pet_detect) continue;
    want.set(ch.id, ch);
  }
  for (const id of Array.from(procs.keys())) {
    if (!want.has(id)) stopOne(id);
  }
  if (!want.size) return;
  ensureSession().then((s) => {
    if (stopped || !s) return;
    for (const [id, ch] of want) {
      const url = urlOf(cfg, ch);
      const cur = procs.get(id);
      if (cur && cur.url === url) continue;
      if (cur) stopOne(id);
      startOne(cfg, ch, url);
    }
  }).catch(() => {});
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
    frames: s.frames,
    ms: s.ms,
    hits: s.hits,
    lastEventAt: s.lastEventAt,
    error: s.error,
  }));
}

module.exports = {
  setHandler, sync, stopAll, status, modelError,
  buildArgs, urlOf, pathOf,
  __test: { createState, onFrame, fire, detect, ensureSession, setSession: (s) => { session = s; }, setOrt: (o) => { ort = o; } },
  CONF_MIN, CONFIRM_WINDOW, CONFIRM_HITS, EPISODE_GAP_MS, FRAME_BYTES,
};

/** 模型/运行时加载失败原因（空串 = 没问题），给 /api/pet/status 排障用 */
function modelError() { return loadErr; }
