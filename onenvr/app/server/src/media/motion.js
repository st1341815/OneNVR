'use strict';

/**
 * 移动侦测（画面变化检测）。
 *
 * 做法：每个开了侦测的通道拉一路低帧率视频进 ffmpeg，量「变化像素占比」——
 * 相邻两帧逐像素求绝对亮度差，差 >20/255 的像素记为「变了」，变了的像素占
 * 全帧的比例就是分数。逐帧吐分数到 node 侧判定，超过阈值并连续确认才算事件。
 *
 * 三个关键取舍：
 *  1. **从本机 MediaMTX 拉，而不是直连摄像机**。摄像机并发连接数通常只有 2~4 路，
 *     再开一路去侦测很可能把录像挤掉；本机引擎已经有一路了，这里复用即可。
 *  2. **一次「动作」只记一条事件**。连续有人走动时分数会一直超阈值，
 *     若逐帧上报，事件中心和微信都会被刷爆。所以按「静默 12 秒」切分事件段：
 *     段内只更新保持时间，段结束再来才算新事件。
 *  3. **2.1.20 起不再用 ffmpeg 的 scene 分数**（整帧平均亮度变化），改成
 *     「变化像素占比」——理由见 thresholdOf 上面的实测对比。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const log = require('../util/log');

const EPISODE_GAP_MS = 12 * 1000;   // 静默多久算一次新动作
const MIN_EMIT_MS = 10 * 1000;      // 兜底下限（小于事件分段间隔，正常不会触发）
const YIELD_MS = 3 * 1000;          // 启动失败后的首次重试间隔
const MAX_BACKOFF_MS = 60 * 1000;
const CONFIRM_WINDOW = 15;          // 判定窗口：最近 15 帧（fps=3 → 5 秒）
const CONFIRM_HITS = 4;             // 窗口内至少 4 帧超阈才算「真动静」（≈1.3 秒在动）
const WARMUP_FRAMES = 2;            // 起流头几帧是解码器预热（IDR 前的残帧），不参与判定
const SAMPLE_KEEP = 180;            // 留着最近 60 秒的分数分布（/api/motion/status 用）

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
 * 灵敏度 1..100 → 阈值（变化像素占比，0..1）。
 * 灵敏度越高，阈值越低，越容易被判成「有动静」。
 *
 * ⚠️ 2.1.20 换指标并重新标定。旧指标是 ffmpeg 的 scene 分数（**整帧平均亮度变化**
 * /255）—— 那是「全画面平均」，一幅 1080p 里只有一个人走动，平均下来几乎没有；
 * 而 HEVC 子码流的解码错帧（`Could not find ref with POC`）反而能把整体亮度抖一大下。
 * 2026-12-18 在本机三路 TP-Link（HEVC 子码流，320px / 3fps）同一批素材上的实测：
 *
 *   | 素材 | scene 指标 | 变化像素占比 |
 *   |---|---|---|
 *   | ch01 大门 静噪 | p95 0.66% / max 0.67% | p95 0.017% / max 0.031% |
 *   | ch02 主卧 静噪 | p95 2.10% / max 2.64% | p95 0.091% / max 0.220% |
 *   | ch03 客厅 静噪 | p95 1.65% / max 1.73% | p95 0.095% / max 0.206% |
 *   | ch03 客厅 13:00 有人 | p95 0.71% / max 1.11% | p95 1.62% / max 4.87% |
 *
 * 旧指标下「客厅有人」的分数比「客厅静噪」还低（0.71% < 1.65%），信噪比 ≈1 ——
 * 阈值怎么调都要么漏报要么误报；新指标静噪 max ≤0.22%、真活动 p95 1.6%/max 4.9%，
 * 分离度 10~20 倍。所以阈值映射整体改成：
 * `1 → 0.0120`、`50 → 0.0075`、`70 → 0.0057`、`100 → 0.0030`
 * （最灵敏一档 0.3% 仍比实测静噪上沿 0.22% 高一截，再低就该天天误报了）。
 */
function thresholdOf(sensitivity) {
  // 注意不能用 `Number(x) || 50`：0 会被当成「没填」而变成 50，越界值就夹不住了；
  // 但 null/空串（库里列没填）要按「默认 50 档」算，不能变成 0 再被夹到最不灵敏的 1 档
  let s = (sensitivity === null || sensitivity === undefined || sensitivity === '')
    ? NaN : Number(sensitivity);
  if (!Number.isFinite(s)) s = 50;
  s = Math.min(100, Math.max(1, s));
  return Math.round((0.012 - (s / 100) * 0.009) * 10000) / 10000;
}

function buildArgs(url, sensitivity) {
  // 2.1.18 起阈值判定就在 node 侧（见 onLine），滤镜参数不再依赖灵敏度；
  // 形参保留只为兼容既有调用方与自检。
  void sensitivity;
  return [
    '-hide_banner', '-nostats',
    // ⚠️ 2.1.20：**必须 info 级、且 metadata=print 不能带 file=-**。
    // file=- 走 AVIO 缓冲写：实测连跑 160 秒 stdout 一个字节都不出来，只有 ffmpeg
    // 退出才 flush —— 于是「事件」全堆到 ffmpeg 退出那一刻才被处理，比动作晚几分钟，
    // 事件录像里当然拍不到人。不带 file= 时 metadata 滤镜改走 av_log（INFO 级、
    // 逐行立即 flush），延迟只剩解码那几百毫秒，所以这里 loglevel 得开回 info。
    '-loglevel', 'info',
    '-rtsp_transport', 'tcp',
    '-timeout', '10000000',            // 微秒：10 秒收不到数据就退出，交给重启逻辑
    '-i', url,
    '-an',
    // 2.1.20：指标换成「变化像素占比」——
    //   tblend=difference  相邻两帧逐像素求绝对差（得到一张差值图）
    //   lut y=if(gt(val,20),255,0)  差值 >20/255 记 255，其余记 0（二值化）
    //   signalstats        YAVG = 二值图平均亮度 = 255 × 变化像素占比
    // 每一帧都吐（不加 select 过滤），判定在 node 侧做 —— 那儿才有帧间上下文。
    '-vf', "fps=3,scale=320:-2,format=gray,tblend=all_mode=difference," +
      "lut=y='if(gt(val,20),255,0)',signalstats," +
      'metadata=print:key=lavfi.signalstats.YAVG',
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
  // 2.1.20：分数现在走 av_log（stderr），stdout 只留兜底；两路都喂给同一个解析器，
  // 行级即时处理（file=- 那套缓冲写已经废掉，见 buildArgs 注释）。
  const feed = (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(st, line);
    }
    if (buf.length > 8192) buf = '';   // 异常输出时防止无限增长
  };
  proc.stdout.on('data', feed);
  proc.stderr.on('data', feed);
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
 * 解析 ffmpeg 输出。滤镜每帧都会打印成两行：
 *   frame:12   pts:6144   pts_time:2.048
 *   lavfi.signalstats.YAVG=5.10204
 *
 * 2.1.20 起分数 = YAVG/255 = 「变化像素占比」（0..1）。判定在这里做，原因三条：
 *  1. **要的是「持续在动」，不是「某一帧冒了个尖」**。解码错帧、灯闪一下只产生
 *     孤立尖峰；真人走动是连续多帧（ch03 实测 5~23 帧）。所以要求最近 15 帧
 *     （5 秒）里至少 4 帧超阈 —— 5 秒窗口比 3 帧窗口更抗偶发尖峰，代价是确认晚
 *     ~1.3 秒，而本来就录不到触发前的那一两秒（没有 pre-roll），可以接受。
 *  2. **事件时间要落在「第一次动」上**：确认成立时把这一段里最早那帧超阈的时间
 *     当作事件时间（info.at），否则事件会比动作晚 1~5 秒，回放定位会差几个身位。
 *  3. 顺手攒下最近 60 秒的分数分布（status().stats），灵敏度该设多少用数据说话。
 */
function onLine(st, line) {
  // 2.1.20：av_log 前缀形如 `[Parsed_metadata_6 @ 0x7f..] lavfi.signalstats.YAVG=0.03`
  // 或 `[Parsed_metadata_6 @ 0x7f..] frame:12  pts:6144  pts_time:2.048`，
  // 所以两个正则都用「包含」匹配，不能再 startsWith('frame:')。
  if (/pts_time:[0-9.]+/.test(line)) { st.frames++; return; }
  const m = /YAVG=([0-9.]+)/.exec(line);
  if (!m) {
    // 其余是 ffmpeg 自己的日志（解码报错等），带 `@ 0x` 的才留，头部 banner 不要
    if (line.includes(' @ 0x')) st.stderr = (st.stderr + line + '\n').slice(-400);
    return;
  }
  // 起流头两帧是解码器预热（IDR 之前常是残帧），差值会虚高，不参与判定
  if (st.frames <= WARMUP_FRAMES) return;
  const score = Math.min(1, (Number(m[1]) || 0) / 255);
  remember(st, score);
  st.window.push(score > st.th ? 1 : 0);
  st.winAt.push(nowFn());
  while (st.window.length > CONFIRM_WINDOW) { st.window.shift(); st.winAt.shift(); }
  let over = 0;
  for (const v of st.window) over += v;
  // 确认成立：这一帧就回调（刷新录像保持，别等「段」结束）；不成立只记下分数
  if (over >= CONFIRM_HITS) {
    // 回溯到窗口里最早的「超阈帧」，事件时间才不会比实际动作晚一拍
    let i = 0;
    while (i < st.window.length && !st.window[i]) i++;
    fire(st, score, st.winAt[i] || nowFn());
  } else {
    st.pendingScore = score;
  }
}

/** 记一帧分数，留最近 SAMPLE_KEEP 个（供 status 里看分布 / 调灵敏度） */
function remember(st, score) {
  st.samples.push(score);
  if (st.samples.length > SAMPLE_KEEP) st.samples.shift();
}

const r4 = (x) => Math.round(x * 10000) / 10000;

/** 最近一段时间的分数分布：p50 看静噪底，p95/max 看尖峰，n 太少时慎读 */
function scoreStats(list) {
  if (!list || !list.length) return { n: 0, p50: 0, p95: 0, max: 0 };
  const v = list.slice().sort((a, b) => a - b);
  const n = v.length;
  return {
    n,
    p50: r4(v[Math.floor(n * 0.5)]),
    p95: r4(v[Math.min(n - 1, Math.floor(n * 0.95))]),
    max: r4(v[n - 1]),
  };
}

function fire(st, score, at) {
  const now = nowFn();
  const newEpisode = now - st.lastHit > EPISODE_GAP_MS;
  st.lastHit = now;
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
    if (handler) {
      handler(st.ch, { score, newEpisode: emit, at: emit ? (at || now) : now });
    }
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
    frames: s.frames,
    stats: scoreStats(s.samples),
    error: s.proc && s.proc.exitCode != null ? (s.stderr || '已退出') : '',
  }));
}

module.exports = {
  setHandler, setClock, sync, stopAll, status, buildArgs, thresholdOf, urlOf, pathOf,
  EPISODE_GAP_MS, CONFIRM_WINDOW, CONFIRM_HITS,
  // 自测用：不必真的拉起 ffmpeg 也能验证解析与事件分段
  __test: { onLine, createState, scoreStats },
};

function createState(ch) {
  return {
    ch, url: '', path: '', proc: { killed: false, exitCode: null }, stderr: '',
    startedAt: 0, backoff: YIELD_MS, fastTries: 0, hits: 0, lastHit: 0, lastEmit: 0, lastEventAt: 0,
    pendingScore: 0,
    // 2.1.18：阈值判定在 node 侧，状态里必须带上阈值 / 确认窗口 / 分数样本
    // 2.1.20：winAt 是窗口内每帧对应的时间戳（事件时间回溯用）
    th: thresholdOf(ch && ch.motion_sensitivity),
    window: [], winAt: [], samples: [], frames: 0,
  };
}
