'use strict';

/**
 * 回放：录像检索与播放。
 * 数据来源以 MediaMTX 的 recordings API 为准，不可用时降级扫描录像目录。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const db = require('../db');
const log = require('../util/log');
const mt = require('../media/mediamtx');
const recIndex = require('../media/recordingIndex');
const mp4 = require('../util/mp4');
const { startFromName } = require('../util/recname');
const reclayout = require('../util/reclayout');
const motionSpans = require('../sys/motionSpans');
const { HttpError } = require('../util/http');
const { requireAuth } = require('./auth');
const access = require('../util/access');

const cache = new Map(); // path -> {at, items}
const CACHE_MS = 20000;

function pad2(n) { return n < 10 ? '0' + n : '' + n; }

function localDateStr(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

/**
 * 【0.3.67】跨天段的「当天可见部分」虚拟裁剪。
 *
 * MediaMTX 按推流起点切段，段边界不对齐整点。于是一段可能横跨午夜：
 *   12-07 23:47:17 → 12-08 00:17:17（物理上是同一个 mp4）
 * 该段的 start 属于 12-07，旧的 segments 接口只按 start 的日期过滤，
 * 导致查 12-08 时 00:00~00:17 这一段“消失”——用户看到的是「0 点后缺录像」。
 * 其实录像一直都在，只是被归档到了前一天。
 *
 * 这里不改磁盘上任何文件，只在返回给前端时做虚拟裁剪：
 *   - 段与当天有交集就纳入（不再只看 start 的日期）；
 *   - start/end 裁到当天 [00:00, 24:00) 内；
 *   - file 仍指向原物理文件，raw 保留物理段真实起点（供 file 接口算文件内偏移）。
 *
 * 前端零改动：桌面端用 s.start 算 beginMin、手机端用 beginMin，裁剪后自动落在 0 点。
 * file 接口的 playbackOffsetMs 会用「绝对落点 − 物理段真实起点」换算文件内偏移，
 * 与前端 t 的基准无关，因此裁剪段照样能精确定位。
 */
function dayVisibleSegments(segs, date) {
  const dayStart = new Date(date + 'T00:00:00').getTime();
  const dayEnd = dayStart + 86400000;
  const list = [];
  for (const s of segs) {
    const segStart = s.start;
    const segEnd = Number.isFinite(s.end) ? s.end : segStart + Math.max(1, s.duration || 0) * 1000;
    // 与当天无交集：整段在当天之前结束，或整段在当天之后才开始
    if (segEnd <= dayStart || segStart >= dayEnd) continue;
    const visibleStart = Math.max(segStart, dayStart);
    const visibleEnd = Math.min(segEnd, dayEnd);
    if (visibleEnd <= visibleStart) continue;
    list.push({
      start: visibleStart,
      end: visibleEnd,
      duration: Math.max(1, Math.round((visibleEnd - visibleStart) / 1000)),
      file: s.file,
      name: s.name,
      raw: s.raw || '',
      local: !!s.local,
      beginMin: Math.round((visibleStart - dayStart) / 60000),
    });
  }
  return list;
}

function parseTs(v) {
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/**
 * 【2.1.20】事件录像的时间窗；【2.1.23】改由 motion_spans 出（每段连续活动一行）。
 *
 * 以前 segments 接口压根不返回 `type`，前端 `s.type === 'motion' ? ... : 'timed'`
 * 恒为假 —— 回放页选「仅事件录像」永远是空列表，看起来像「侦测啥也没干」。
 * 2.1.20 按 events 表（type=motion）标；但 events 只在「新事件」时记一条（静默 12 秒
 * 才算新段），人一直在画面里走动几分钟时只有开头一条 —— 后半截会被标成定时录像。
 * 2.1.23 起按 motion_spans（连续活动的完整区间）标：窗口 = [首次命中, 最后命中 + hold
 * (MOTION_HOLD_MS=60s) + 5 秒余量]。与 scheduler.isIdlePreRoll 用同一套窗口 ——
 * 事件时段常开预录「留下的段」 == 这里标成事件录像的段。
 */
function motionHoldMs() {
  try {
    const v = Number(require('../scheduler').MOTION_HOLD_MS);
    return v > 0 ? v : 60000;
  } catch (_) { return 60000; }
}

/** 当天（含跨午夜余量）的移动侦测时间窗：[[起始, 末次命中 + hold + 余量], ...] */
function motionWindows(channelId, fromTs, toTs) {
  return motionSpans.windows(channelId, fromTs, toTs, motionHoldMs() + motionSpans.TAIL_MARGIN_MS);
}

/** 段与任一事件窗有交集 → 这一段是事件录像 */
function overlapsAny(wins, start, end) {
  for (const w of wins) if (start < w[1] && end > w[0]) return true;
  return false;
}

/**
 * 【0.3.67】统计某月每天有多少录像段。跨天段同时计入起点日与终点日，
 * 否则次日 0 点后那十几分钟虽在 segments 里可见，日历上却不打点。
 */
function calendarDays(segs, month) {
  const days = {};
  for (const s of segs) {
    const segEnd = Number.isFinite(s.end) ? s.end : s.start + Math.max(1, s.duration || 0) * 1000;
    const dStart = localDateStr(new Date(s.start));
    const dEnd = localDateStr(new Date(Math.max(s.start, segEnd - 1)));
    if (dStart.startsWith(month)) days[dStart] = (days[dStart] || 0) + 1;
    if (dEnd !== dStart && dEnd.startsWith(month)) days[dEnd] = (days[dEnd] || 0) + 1;
  }
  return days;
}

/**
 * 归一化 MediaMTX 返回的录像段。
 *
 * 【0.3.26 关键修复】MediaMTX v1.21.x 的 /v3/recordings/list 每段只返回
 * { start, duration }，**没有 end 字段**。旧代码只认 end，取不到就把终点
 * 兜底成 start + 60 秒，于是硬盘上一段 30 分钟（450 MB）的录像在时间轴上
 * 只画成 1 分钟的小块，中间空 29 分钟 —— 现场表现就是「录像一段一段、
 * 部分时间没录上」，实际一直在连续录。
 * 现在优先用 end，其次用 API 真正给出的 duration（秒），只有两者都没有才兜底 1 分钟；
 * 并用 engineDur 标记「这个时长是引擎明确给的」，供上层判断能否覆盖本地实测值。
 */
function normalizeMtx(raw) {
  const items = [];
  if (!raw) return items;
  const pushSeg = (name, seg) => {
    const rawStart = seg.start || seg.Start || '';
    const start = parseTs(rawStart);
    if (start === null) return;
    const endAt = parseTs(seg.end || seg.End || '');
    const durRaw = Number(seg.duration !== undefined ? seg.duration : seg.Duration);
    const engineDur = Number.isFinite(durRaw) && durRaw > 0;
    const end = endAt || (engineDur ? start + Math.round(durRaw * 1000) : start + 60000);
    items.push({
      name,
      start,
      end,
      duration: Math.max(1, Math.round((end - start) / 1000)),
      engineDur,
      file: seg.name || seg.file || name,
      raw: rawStart,
    });
  };
  const arr = Array.isArray(raw) ? raw : (raw.items || (raw.segments ? [raw] : []));
  for (const it of arr) {
    if (Array.isArray(it.segments)) {
      for (const s of it.segments) pushSeg(it.name, s);
    } else if (it.start) {
      pushSeg(it.name, it);
    }
  }
  items.sort((a, b) => a.start - b.start);
  return items;
}

/**
 * 每条通道学到的实际码率（字节/秒）。
 *
 * 为什么要学：兜底估算写死 2 Mbps，现场 4 Mbps 的摄像机就会把时长算成两倍。
 * 孤立段（移动侦测录像的每一段、当天最后一段）没有「下一段起点」可用，
 * 也没有同批样本可算均值，只能靠这条通道历史实测的码率反推。
 * 索引正常时每次都会学到，所以启动后很快就有值；放内存即可，重启重新学。
 */
const bpsByPath = new Map();

function knownBps(mtxPath) {
  const v = bpsByPath.get(mtxPath);
  return v && v.bps > 0 ? v.bps : 0;
}

/** 用引擎给的真实时长做样本，指数平滑后记住；样本太少（<60 秒）不更新 */
function learnBps(mtxPath, segs) {
  let bytes = 0;
  let secs = 0;
  for (const s of segs) {
    if (!s.fromMtx || !(s.size > 0) || !(s.duration > 0)) continue;
    bytes += s.size;
    secs += s.duration;
  }
  if (secs < 60 || bytes <= 0) return;
  const sample = bytes / secs;
  // 0.16~16 Mbps 之外的样本不可信（文件截断、稀疏文件），宁可不用
  if (sample < 20000 || sample > 2000000) return;
  const old = knownBps(mtxPath);
  // 指数平滑：单段码率波动大（夜间噪声、白天运动），避免估算值来回跳
  const next = old > 0 ? old * 0.7 + sample * 0.3 : sample;
  bpsByPath.set(mtxPath, { bps: next, at: Date.now() });
}

/**
 * 【2.1.5】MediaMTX /v3/recordings/list 加失败冷却。
 *
 * 为什么：这个接口每次都把该 path 的录像目录整个扫一遍，录像累计到几万段后
 * 单次响应要几十秒（实测 47k 段 > 60s）。apiRequest 原来的 4 秒超时每次都会打满，
 * 于是缓存 20 秒一过期就有一次回放请求白等 4 秒（/calendar 实测 4.5s）。
 * 而本地文件（scanDir）足以支撑回放：索引虚拟流不依赖引擎，只缺 raw 时间串与
 * 引擎精确时长，用相邻段端点 / 学到码率兜底即可。所以超时/失败后冷却 5 分钟，
 * 期间直接跳过这条请求。
 *
 * 【2.1.6】失败冷却改为指数退避（5 分钟 → 15 分钟 → 45 分钟 …，上限 6 小时）：
 * 录像目录攒到几万段后不是「偶尔慢」而是「必然超过超时」，而每 5 分钟还去
 * 试一次就变成每 5 分钟白等 2.5 秒（外加引擎那边 9 秒的全目录扫描，实测
 * `/v3/recordings/list` 47k 段要 9.3 秒 / 2.6 MB 响应）。成功后立刻归零。
 */
const mtxListCooldown = new Map();  // mtxPath -> { until, fails }
const MTX_LIST_COOLDOWN_MS = 5 * 60 * 1000;
const MTX_LIST_COOLDOWN_MAX_MS = 6 * 3600 * 1000;
const MTX_LIST_TIMEOUT_MS = 2500;

async function mtxRawList(cfg, mtxPath) {
  const st = mtxListCooldown.get(mtxPath);
  if (st && Date.now() < st.until) return [];
  const raw = await mt.listRecordings(cfg, mtxPath, MTX_LIST_TIMEOUT_MS);
  if (raw === null) {
    const fails = (st ? st.fails : 0) + 1;
    const wait = Math.min(MTX_LIST_COOLDOWN_MAX_MS, MTX_LIST_COOLDOWN_MS * Math.pow(3, fails - 1));
    mtxListCooldown.set(mtxPath, { until: Date.now() + wait, fails });
    return [];
  }
  mtxListCooldown.delete(mtxPath);   // 成功即清零退避
  return raw;
}

/**
 * 录像段来源：磁盘文件是真相，MediaMTX 的列表用于补「取流用的原始时间串」。
 * 这样即使引擎重启、索引丢失，只要文件还在就能回放。
 */
async function loadSegments(cfg, mtxPath) {
  const hit = cache.get(mtxPath);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.items;

  const local = await scanDir(cfg, mtxPath);
  // 先用相邻段端点/已知码率把估算时长换成实测值，再由引擎索引校正（引擎是权威）
  refineByNeighbor(cfg, local, knownBps(mtxPath));
  const mtxRaw = await mtxRawList(cfg, mtxPath);
  const mtxItems = normalizeMtx(mtxRaw);

  let items;
  if (!local.length) {
    items = mtxItems;
  } else {
    for (const l of local) {
      const match = mtxItems.find((m) => Math.abs(m.start - l.start) < 3000);
      if (!match) continue;
      l.raw = match.raw;
      l.name = match.name;
      // 【0.3.26】只有引擎明确给了 duration 才采信。
      // 旧代码无条件用 match.duration 覆盖本地时长，而 match.duration 在缺少
      // end 字段时是「start + 60 秒」的兜底值，结果把 30 分钟的段改写成 1 分钟。
      if (!match.engineDur) continue;
      l.fromMtx = true;
      if (!l.exact && !l.measured && Math.abs(match.duration - l.duration) > 5) {
        l.duration = match.duration;
        l.end = l.start + match.duration * 1000;
      }
    }
    learnBps(mtxPath, local);
    items = local;
  }

  items.sort((a, b) => a.start - b.start);
  mergeArchived(items, mtxPath);
  items.sort((a, b) => a.start - b.start);
  cache.set(mtxPath, { at: Date.now(), items });
  return items;
}

/**
 * 每个分段文件的真实时长缓存：相对路径 -> { size, dur }。
 * 扫描目录时不重复读 moov，几千个文件也只是 Map 查找。
 */
const durCache = new Map();
const DUR_CACHE_MAX = 4000;

/** 正在写入的分段（mtime 很近）不去读 moov，读了也是半截，交给体积估算 */
const WRITING_MS = 120 * 1000;

/**
 * 扫目录列出录像分段，并给出尽可能真实的时长。
 *
 * 时长取值优先级（越前面越可信）：
 *   1. 录像索引表 recordings 里已落库的 end_ts（大小一致 = 文件已写完，索引读的是 moov 真时长）
 *   2. 直接读文件 moov（只对 mtime 稳定的文件做，避免读半截；结果进 durCache）
 *   3. 体积 ÷ 本通道实测码率（learnBps / knownBps）
 *   4. 体积 ÷ 2 Mbps 兜底
 *
 * 为什么不能只用第 4 步：现场主码流 2 Mbps、子码流 800 kbps、4K 机 8 Mbps 都有，
 * 固定按 2 Mbps 会把 30 分钟的段算成 7 分钟，时间轴和回放定位全跟着偏。
 */
/** 单次扫描最多读多少个 moov：30 天 × 30 分钟分段 ≈ 1400 个文件/通道，
 *  首次打开回放页全读会让 NAS 机械盘明显卡一下。缓存过的文件不会重复读，
 *  读不完的下次扫描继续补，读不到的先按体积估算，不影响可用性。 */
const MOOV_BUDGET = 300;

async function scanDir(cfg, mtxPath) {
  const dir = path.join(cfg.videoDir, mtxPath);
  // 通道目录 + 日期子目录一起列（兼容旧版扁平文件，见 util/reclayout.js）
  const files = await reclayout.listFiles(dir);
  if (!files.length) return [];
  const d = safeDb();
  const out = [];
  const now = Date.now();
  const fallbackBps = 2 * 1024 * 1024 / 8;
  const learned = knownBps(mtxPath);
  let moovLeft = MOOV_BUDGET;

  // 先 stat 一遍并按 mtime 倒序 —— 时间轴默认看最近，先把新文件的真实时长补齐
  const entries = [];
  for (const f of files) {
    let st;
    try { st = await fsp.stat(f.full); } catch (_) { continue; }
    if (!st.isFile() || st.size < 1024) continue;
    entries.push({ n: f.name, rel: f.rel, full: f.full, st });
  }
  entries.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);

  for (const e of entries) {
    const { n, full, st } = e;
    const start = startFromName(n, st.mtimeMs);
    // 数据库里存「相对 videoDir」的路径：chNN/[YYYY-MM-DD/]file.mp4
    const rel = mtxPath + '/' + e.rel;
    let dur = 0;
    let exact = false;

    // 1) 索引表：大小一致说明这份时长是对完整文件算出来的
    if (d) {
      try {
        const row = d.get('SELECT end_ts,size FROM recordings WHERE file=? AND deleted=0', rel);
        if (row && Number(row.size) === st.size && Number(row.end_ts) > start + 1000) {
          dur = Math.round((Number(row.end_ts) - start) / 1000);
          exact = true;
        }
      } catch (_) {}
    }

    // 2) 直接读 moov（已写完的文件）
    if (!exact && now - st.mtimeMs > WRITING_MS) {
      const c = durCache.get(rel);
      if (c && c.size === st.size && c.dur > 0) {
        dur = c.dur;
        exact = true;
      } else if (moovLeft > 0) {
        moovLeft--;
        const real = await mp4.durationSec(full);
        if (real && real > 0) {
          dur = Math.round(real);
          exact = true;
          if (durCache.size > DUR_CACHE_MAX) durCache.clear();
          durCache.set(rel, { size: st.size, dur });
        }
      }
    }

    // 3/4) 体积估算：优先用这条通道学到的码率
    if (!dur) dur = Math.max(5, Math.round(st.size / (learned > 0 ? learned : fallbackBps)));

    out.push({
      name: n, start, end: start + dur * 1000, duration: dur,
      // file 相对通道目录：[YYYY-MM-DD/]文件名.mp4，路径解析统一走 util/reclayout.js
      file: e.rel, local: true, size: st.size, exact, measured: exact,
    });
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

/** 取库连接；回放接口理论上总在 db 就绪后调用，读不到就退化为纯文件估算 */
function safeDb() {
  try { return db.get(); } catch (_) { return null; }
}

/**
 * 用相邻段的起点补本段终点，替代「体积 ÷ 假定码率」的估算。
 *
 * 为什么必须这么做：
 *   估算假定码率 2 Mbps，而现场摄像机 4 Mbps 很常见 —— 5 分钟的段会被算成 10 分钟，
 *   10 分钟的段算成 20 分钟，误差与段长成正比。时间轴色块被拉长、互相重叠，
 *   点进去的落点也跟着偏，且录像越长偏得越多。
 *   而 MediaMTX 是连续切段，下一段的起点就是上一段的终点，这个信号是免费的精确值。
 *
 * 为什么不能无条件用：
 *   移动侦测录像只在有事件时录，两段之间可能隔着几小时空白。若按间隔算，
 *   会把空白整段算进前一段时长，比估算更离谱。所以判据收紧到「间隔约等于设定段长」，
 *   即两段确实是紧挨着切开的；宁可用估算，也不做没有依据的推算。
 *
 * 判据取 0.85~1.15 倍段长：源断开时 MediaMTX 会当场封段，所以真正的断档只会让间隔变大，
 * 落在区间外的段一律保留原估算。短于 15% 的抖动（GOP 对齐、写盘延迟）仍认作连续。
 */
function refineByNeighbor(cfg, segs, knownBpsValue) {
  const segMin = Math.max(0.5, Number(cfg && cfg.record && cfg.record.segmentMinutes) || 5);
  const segSec = segMin * 60;
  const lo = Math.round(segSec * 0.85);
  const hi = Math.round(segSec * 1.15) + 5;
  let fixed = 0;
  for (let i = 0; i < segs.length - 1; i++) {
    // 已经有实测时长（索引落库 / 读过 moov）的段不要再被估算覆盖
    if (segs[i].exact || segs[i].measured) continue;
    const gap = Math.round((segs[i + 1].start - segs[i].start) / 1000);
    if (!Number.isFinite(gap) || gap < lo || gap > hi) continue;
    segs[i].duration = gap;
    segs[i].end = segs[i].start + gap * 1000;
    segs[i].exact = true;   // 时长来自相邻段，不是估算
    fixed++;
  }

  /*
   * 第二层：断档前的那一段、当天最后一段没有「下一段起点」可用，
   * 但可以用已经确认的段反推出这条通道的真实码率，再按体积换算。
   * 这比固定套 2 Mbps 强得多 —— 4 Mbps 的摄像机不会再被算成两倍长。
   *
   * 若本批一个可确认段都没有（典型是移动侦测录像，段与段之间隔得很开），
   * 退而用这条通道历史上学到的码率；再没有就保留 scanDir 的 2 Mbps 估算。
   */
  let baseBytes = 0;
  let baseSec = 0;
  for (const s of segs) {
    if (s.exact && s.duration > 0 && s.size > 0) {
      baseBytes += s.size;
      baseSec += s.duration;
    }
  }
  let bps = 0;
  if (baseSec >= 30 && baseBytes > 0) bps = baseBytes / baseSec;
  else if (Number(knownBpsValue) > 0) bps = Number(knownBpsValue);

  if (bps >= 20000 && bps <= 2000000) {
    const cap = Math.round(segSec * 1.2);   // 单段不会明显超过设定段长
    for (const s of segs) {
      if (s.exact || s.measured || !s.size) continue;
      const d = Math.max(5, Math.min(cap, Math.round(s.size / bps)));
      if (d === s.duration) continue;
      s.duration = d;
      s.end = s.start + d * 1000;
      s.measured = true;
      fixed++;
    }
  }
  return fixed;
}


/* ---------------- 归档回源（本地没有、但已在归档目录） ---------------- */

/** 归档行：按「通道路径 + 段文件名」查；没有则 null */
function archivedRowByFile(mtxPath, file) {
  const rel = reclayout.normRel(file);
  if (!rel) return null;
  const d = safeDb();
  if (!d) return null;
  try {
    return d.get(
      "SELECT id,file,start_ts,end_ts,size,archive_key FROM recordings WHERE file=? AND deleted=0 AND archive_state='archived'",
      mtxPath + '/' + rel) || null;
  } catch (_) { return null; }
}

/** 本通道所有「本地已删、归档仍在」的行（时间轴/日历用，与本地段合并） */
function archivedRowsOf(mtxPath) {
  const d = safeDb();
  if (!d) return [];
  try {
    return d.all(
      "SELECT file,start_ts,end_ts,size,archive_key FROM recordings WHERE deleted=0 AND archive_state='archived' AND local_deleted=1 AND file LIKE ? ORDER BY start_ts ASC",
      mtxPath + '/%');
  } catch (_) { return []; }
}

function mergeArchived(items, mtxPath) {
  const have = new Set(items.map((s) => String(s.file || '')));
  for (const r of archivedRowsOf(mtxPath)) {
    const relCh = String(r.file).slice(mtxPath.length + 1);
    if (!relCh || have.has(relCh)) continue;
    const start = Number(r.start_ts);
    const end = Number(r.end_ts) > start ? Number(r.end_ts) : start + 60000;
    items.push({
      name: path.basename(relCh), start, end,
      duration: Math.max(1, Math.round((end - start) / 1000)),
      file: relCh, local: false, archived: true,
      archiveKey: r.archive_key || r.file, size: Number(r.size) || 0,
      exact: true, measured: true,
    });
  }
  return items;
}

function getChannel(id, user) {
  const ch = db.get().get('SELECT * FROM channels WHERE id=?', Number(id));
  if (!ch) throw new HttpError(404, '通道不存在');
  if (!access.canAccess(user, ch.idx)) throw new HttpError(403, '无权回放该通道');
  return ch;
}

/**
 * 判定一次回放取流走哪条路：
 *   - { kind:'local', abs }  本地文件直读（Range），引擎不参与，CPU 只剩磁盘读；
 *   - { kind:'engine' }      本地没有该文件，交给 MediaMTX playback 全速重封装。
 * file 参数永远取 basename，防止路径穿越（..\\..\\ 等逃出录像目录）。
 */
async function pickPlaybackSource(cfg, mtxPath, file) {
  if (file) {
    // 允许「[YYYY-MM-DD/]文件名」，其它形态一律退化成 basename（见 util/reclayout.js）
    const abs = reclayout.absOf(cfg, mtxPath, file);
    try {
      const st = await fsp.stat(abs);
      if (st.isFile() && st.size > 1024) return { kind: 'local', abs };
    } catch (_) {}
  }
  return { kind: 'engine' };
}

/**
 * 落点相对「物理文件开头」的毫秒数。
 *
 * 【0.3.67 关键修复】跨天段（12-07 23:47:17 → 12-08 00:17:17）被 dayVisibleSegments
 * 虚拟裁剪后，前端看到的段起点是当天 00:00，于是 t 是相对 00:00 的偏移；而物理文件
 * 真实起点在前一天 23:47:17。若仍把 t 当文件内偏移，点 00:05 会播到 23:52（差一个
 * 跨天量）。此时必须用「绝对落点 − 物理段真实起点」换算。
 *
 * 判据用「物理段起点与落点是否跨天」而不是数值差异：这是跨天裁剪的本质特征，
 * 且不受手机端 beginMin 取整（±30s）或测试里 start 参数的动态漂移影响。
 *   - 跨天（本地日期不同）⇒ 用绝对落点 − 物理起点；
 *   - 同一天 ⇒ 沿用 t（普通段的精确拖动偏移，保持原有行为）。
 *
 * 两者都拿不到就返回 null，由调用方回退引擎（引擎按绝对时间自己定位）。
 */
async function playbackOffsetMs(cfg, mtxPath, file, start, tQuery) {
  const target = Date.parse(String(start || ''));
  let tMs = null;
  if (tQuery !== undefined) {
    const n = Number(tQuery);
    if (Number.isFinite(n) && n >= 0) tMs = Math.round(n * 1000);
  }
  let physicalStart = null;
  if (file) {
    try {
      const base = path.basename(String(file || ''));
      const segs = await loadSegments(cfg, mtxPath);
      const seg = segs.find((s) => path.basename(String(s.file || s.name || '')) === base);
      if (seg && Number.isFinite(seg.start)) physicalStart = seg.start;
    } catch (_) {}
  }
  if (physicalStart !== null && Number.isFinite(target)) {
    // 只有落点与物理起点分属不同本地日期，才是被虚拟裁剪的跨天段
    if (localDateStr(new Date(physicalStart)) !== localDateStr(new Date(target))) {
      return Math.max(0, target - physicalStart);
    }
  }
  if (tMs !== null) return tMs;
  // 没有 t 的老客户端：用绝对落点 − 物理起点兜底
  if (physicalStart !== null && Number.isFinite(target)) return Math.max(0, target - physicalStart);
  return null;
}

function routes(app, deps) {
  const cfg = deps.cfg;

  // 某月有录像的日期
  app.get('/api/playback/calendar', async (ctx) => {
    requireAuth(ctx);
    const ch = getChannel(ctx.query.channel, ctx.user);
    const month = String(ctx.query.month || localDateStr(new Date()).slice(0, 7));
    const mtxPath = mt.pathName(ch, 'main');

    const segs = await loadSegments(cfg, mtxPath);

    // 【0.3.67】跨天段同时计入「起点日」和「终点日」
    const days = calendarDays(segs, month);
    return {
      ok: true,
      month,
      channel: { id: ch.id, idx: ch.idx, name: ch.name },
      days: Object.keys(days).sort().map((d) => ({ date: d, segments: days[d] })),
      source: segs.length ? 'mediamtx' : 'empty',
    };
  });

  // 某天的录像段（时间轴用）
  app.get('/api/playback/segments', async (ctx) => {
    requireAuth(ctx);
    const ch = getChannel(ctx.query.channel, ctx.user);
    const date = String(ctx.query.date || localDateStr(new Date()));
    const mtxPath = mt.pathName(ch, 'main');

    const segs = await loadSegments(cfg, mtxPath);

    // 【0.3.67】按「与当天有交集」过滤并虚拟裁剪跨天段（见 dayVisibleSegments 注释）
    const dayStart = new Date(date + 'T00:00:00').getTime();
    const wins = motionWindows(ch.id, dayStart, dayStart + 86400000);
    const list = dayVisibleSegments(segs, date).map((s) => ({
      start: s.start,
      end: s.end,
      duration: s.duration,
      file: s.file,
      name: s.name,
      raw: s.raw || '',
      local: !!s.local,
      // 【2.1.20】事件录像标记：前端「仅事件录像」筛选靠这个字段（以前没有 → 恒空）
      type: overlapsAny(wins, s.start, s.end) ? 'motion' : 'timed',
      // 时间轴坐标：相对当天 0 点的分钟数（裁剪后跨天段自动从 0 开始）
      beginMin: s.beginMin,
    }));

    return {
      ok: true,
      date,
      channel: { id: ch.id, idx: ch.idx, name: ch.name },
      items: list,
      total: list.length,
    };
  });

  // 播放：位置索引虚拟流优先 → 引擎精确取流 → 本地文件兜底
  app.get('/api/playback/file', async (ctx) => {
    requireAuth(ctx);
    const ch = getChannel(ctx.query.channel, ctx.user);
    const mtxPath = mt.pathName(ch, 'main');
    let start = ctx.query.start ? String(ctx.query.start) : '';
    if (!start && ctx.query.ts) {
      const n = Number(ctx.query.ts);
      if (Number.isFinite(n)) start = new Date(n).toISOString();
    }
    const file = ctx.query.file ? String(ctx.query.file) : '';
    const { serveFile } = require('../util/http');
    const download = ctx.query.download === '1';
    const abs = file ? reclayout.absOf(cfg, mtxPath, file) : '';
    let localStat = null;
    if (abs) { try { localStat = await fsp.stat(abs); } catch (_) {} }
    const hasLocal = localStat && localStat.isFile();

    /**
     * 【0.3.43 回放性能治本】位置索引虚拟流。
     *
     * 历史两条路各有硬伤：
     *   - 0.3.40 本地文件直读：fMP4 没有 sidx，浏览器 seek 只能从头顺序扫 moof，
     *     换段卡死；已回退。
     *   - 0.3.39/0.3.41/0.3.42 引擎 playback /get：落点精确，但每次请求都要把
     *     整段录像重新封装成 fMP4 全速推给浏览器 —— 一进回放/换段 CPU 尖峰。
     *
     * 第三条路：索引记下每个 moof 的时间戳 + 字节偏移，回放时把「初始化头 +
     * 从落点起的原始 moof/mdat 字节」拼成可播放流。引擎完全不参与，只有磁盘
     * 顺序读（CPU≈0），落点二分查找（秒到）。tfdt 归零后流的时间轴从 0 开始，
     * 与引擎流一致，前端 pbFrom / pbFromMs 的位置数学不用改。
     *
     * 结构异常、段还在录、开关关闭、拿不到落点 —— 一律回退引擎，行为与旧版一致。
     */
    if (download && hasLocal) {
      // 下载整段：静态文件直读，没必要让引擎重封装一遍（顺带去掉下载时的 CPU 尖峰）
      ctx.res.setHeader('Content-Disposition',
        'attachment; filename="' + encodeURIComponent('通道' + ch.idx + '_' + path.basename(file)) + '"');
      serveFile(ctx.req, ctx.res, abs, { range: true, cache: 'private, max-age=300' });
      return;
    }

    // 【2.1.6】普通 mp4（旧 wangluonvr 时代的存量录像，ftyp+moov+mdat，没有 moof）：
    // 位置索引天生用不上，引擎也只认自己写的 fMP4 分段 —— 调它只会白扫一遍录像
    // 目录再报 `no recording segments found`（实测每次 0.45 秒）。认出来就直接
    // 走本地直读 serveFile，索引与引擎两条路都不进。
    let progressive = false;
    if (hasLocal) {
      try { progressive = await recIndex.isProgressive(abs, localStat); } catch (_) {}
    }

    if (hasLocal && !progressive && cfg.playbackIndex !== false && start) {
      const relMs = await playbackOffsetMs(cfg, mtxPath, file, start, ctx.query.t);
      if (relMs !== null) {
        const idx = await recIndex.getIndex(cfg, abs, localStat);
        if (idx) {
          let dur = Number(ctx.query.duration);
          if (!Number.isFinite(dur) || dur <= 0) dur = 0;   // 0 = 推到文件尾
          // 【2.1.19】结构异常的段（段头一串纯音频碎块 / ffmpeg 读不了原文件）
          // 一律换对齐副本，否则播放器只拿到「静止画面 / 黑屏」。
          let useAbs = abs;
          let idxUse = idx;
          if (idx.skipped || idx.bad) {
            const al = await recIndex.getAligned(cfg, abs, idx);
            if (al && al.path && al.path !== abs) {
              try {
                const ast = await fsp.stat(al.path);
                const aidx = await recIndex.getIndex(cfg, al.path, ast);
                if (aidx) { useAbs = al.path; idxUse = aidx; }
              } catch (_) {}
            }
          }
          const ok = await recIndex.streamIndexed(ctx.res, useAbs, idxUse, relMs, dur);
          if (ok || ctx.res.headersSent || ctx.res.writableEnded || ctx.res.destroyed) return;
        }
      }
    }

    // 归档回源：本地没有该段、但已归档（local_deleted=1）→ 直接读归档目录，不请引擎
    // （引擎 playback 只认本地 recordPath，调它只会白扫目录后报错）。挂载不可达报 503，不挂死。
    if (!hasLocal && file) {
      const row = archivedRowByFile(mtxPath, file);
      if (row) {
        const offload = require('../sys/offload');
        const archiveFs = require('../util/archiveFs');
        const ac = offload.readConfig();
        if (!ac.enabled) throw new HttpError(503, '该段录像已归档，但归档目录未启用，无法回源');
        const key = row.archive_key || row.file;
        let h = null;
        try { h = await archiveFs.head(ac.fsDir, key); }
        catch (e) { throw new HttpError(503, '归档存储不可达，暂时无法回看该段：' + (e && e.message ? e.message : e)); }
        const size = Number(h.size) || Number(row.size) || 0;
        const disposition = 'attachment; filename="' +
          encodeURIComponent('通道' + ch.idx + '_' + path.basename(file)) + '"';
        const pipeArchive = async (headers) => {
          ctx.res.writeHead(200, headers);
          try {
            const rs = await archiveFs.getRange(ac.fsDir, key, 0, size);
            rs.on('error', () => { try { ctx.res.destroy(); } catch (_) {} });
            ctx.res.on('close', () => { try { rs.destroy(); } catch (_) {} });
            rs.pipe(ctx.res);
          } catch (e) {
            log.warn('归档整段回源失败：' + key + ' — ' + (e && e.message ? e.message : e));
            try { ctx.res.destroy(); } catch (_) {}
          }
        };
        if (download) {
          await pipeArchive({
            'Content-Type': 'video/mp4',
            'Content-Length': String(size),
            'Content-Disposition': disposition,
            'Cache-Control': 'no-store',
          });
          return;
        }
        // 有位置索引 → 虚拟流（落点精确，整段回放 ≤2 次打开）
        if (cfg.playbackIndex !== false && start) {
          const relMs = await playbackOffsetMs(cfg, mtxPath, file, start, ctx.query.t);
          if (relMs !== null) {
            const idx = await recIndex.getArchiveIndex(cfg, ac.fsDir, key, size);
            if (idx) {
              let dur = Number(ctx.query.duration);
              if (!Number.isFinite(dur) || dur <= 0) dur = 0;
              const source = archiveFs.makeSource(ac.fsDir, key);
              const ok = await recIndex.streamIndexed(ctx.res, source, idx, relMs, dur);
              if (ok || ctx.res.headersSent || ctx.res.writableEnded || ctx.res.destroyed) return;
            }
          }
        }
        // 兜底：整段顺序读（老式普通 mp4 / 没有索引的段）
        await pipeArchive({
          'Content-Type': 'video/mp4',
          'Content-Length': String(size),
          'Cache-Control': 'private, max-age=300',
        });
        return;
      }
    }

    // 兜底 1：MediaMTX 官方录像取流接口（服务端按 start 精确切流）
    if (start && !progressive && mt.isRunning() && !ctx.res.headersSent) {
      // duration 是 playback 服务的必填项：优先用该分段真实时长，
      // 取不到就按「段长 + 1 分钟」兜底，避免播放到一半被截断。
      let dur = Number(ctx.query.duration);
      if (!Number.isFinite(dur) || dur <= 0) {
        dur = await segmentDuration(cfg, mtxPath, start);
      }
      const ok = await proxyRecording(cfg, mtxPath, start, dur, ctx.req, ctx.res, download);
      if (ok || ctx.res.headersSent || ctx.res.writableEnded || ctx.res.destroyed) return;
    }
    // 响应已被上游接管或客户端已断开：不能再 setHeader / writeHead
    if (ctx.res.headersSent || ctx.res.writableEnded || ctx.res.destroyed) return;
    // 兜底 2：引擎没跑时至少还能按文件播（0.3.39 行为）
    if (hasLocal) {
      const opts = { range: true, cache: 'private, max-age=300' };
      if (download) {
        ctx.res.setHeader('Content-Disposition',
          'attachment; filename="' + encodeURIComponent('通道' + ch.idx + '_' + path.basename(file)) + '"');
      }
      serveFile(ctx.req, ctx.res, abs, opts);
      return;
    }
    throw new HttpError(400, '缺少录像标识');
  });

  /**
   * 按时间裁剪下载。
   *
   * 跨段是常态（用户选了 30 分钟、而单段只有 5~10 分钟），所以要么用 concat 拼，
   * 要么只能让用户逐段下。这里用 concat 列表 + 一次 ffmpeg 搞定，产物是标准 mp4。
   * 全部走 -c copy，不转码，速度快且画质无损。
   */
  app.get('/api/playback/clip', async (ctx) => {
    requireAuth(ctx);
    const ch = getChannel(ctx.query.channel, ctx.user);
    const mtxPath = mt.pathName(ch, 'main');

    const start = Number(ctx.query.start);
    if (!Number.isFinite(start) || start <= 0) throw new HttpError(400, '缺少开始时间');
    const duration = Math.min(3600, Math.max(1, Math.round(Number(ctx.query.duration) || 300)));
    const wantEnd = start + duration * 1000;

    const segs = await loadSegments(cfg, mtxPath);
    const plan = planClip(segs, start, wantEnd);
    if (!plan) throw new HttpError(404, '该时间段没有录像，请调整起止时间');
    const hits = plan.hits;
    const clipStart = plan.clipStart;
    const clipSec = Math.max(1, Math.round((plan.clipEnd - clipStart) / 1000));

    const bin = (cfg.transcode && cfg.transcode.bin) || '';
    const name = 'ch' + String(ch.idx).padStart(2, '0') + '_' +
      tsName(clipStart) + '_' + clipSec + 's.mp4';

    // 裁剪时长上限（clipMaxMin，默认 30 分钟）：回源归档要临时拷回本地，太长会顶爆 20 GB 缓冲
    const offload = require('../sys/offload');
    const archiveFs = require('../util/archiveFs');
    const ac = offload.readConfig();
    const clipCapMin = Math.max(1, Math.min(60, Number(ac.clipMaxMin) || 30));
    if (clipSec > clipCapMin * 60) {
      throw new HttpError(400, '裁剪时长 ' + clipSec + ' 秒超过上限 ' + clipCapMin + ' 分钟（可在「存储管理 → 录像归档」调整）');
    }

    // 命中段：本地有 → 直接给 ffmpeg；本地没有但已归档 → 临时拷回 dataDir/tmp（完事即删）
    const locals = [];
    const temps = [];
    const tmpDir = path.join(cfg.dataDir, 'tmp');
    const cleanupTemps = () => {
      for (const t of temps) { try { fs.unlinkSync(t); } catch (_) {} }
      temps.length = 0;
    };
    try {
      for (const s of hits) {
        const abs = reclayout.absOf(cfg, mtxPath, String(s.file || s.name || ''));
        if (!abs) continue;
        if (fs.existsSync(abs)) {
          // 【2.1.19】段头有纯音频碎块 / 原文件 ffmpeg 读不了 → 用对齐副本，
          // 否则 concat 裁剪出来的片子同样会「画面不动」
          const segAbs = await alignedIfNeeded(cfg, abs);
          locals.push({ abs: segAbs, start: s.start, dur: Math.max(0.1, (s.end - s.start) / 1000) });
          continue;
        }
        const row = s.archived
          ? { archive_key: s.archiveKey, file: mtxPath + '/' + reclayout.normRel(s.file) }
          : archivedRowByFile(mtxPath, String(s.file || s.name || ''));
        if (!row) continue;
        if (!ac.enabled) throw new HttpError(503, '该段录像已归档，但归档目录未启用，无法裁剪');
        fs.mkdirSync(tmpDir, { recursive: true });
        const dest = path.join(tmpDir, 'clip-src-' + Date.now() + '-' +
          Math.random().toString(36).slice(2, 8) + '.mp4');
        try {
          await archiveFs.copyToFile(ac.fsDir, row.archive_key || row.file, dest);
        } catch (e) {
          throw new HttpError(503, '归档存储不可达，无法裁剪：' + (e && e.message ? e.message : e));
        }
        temps.push(dest);
        locals.push({ abs: dest, start: s.start, dur: Math.max(0.1, (s.end - s.start) / 1000) });
      }
    } catch (e) {
      cleanupTemps();
      throw e;
    }

    // 没有本地文件（引擎把录像写到了别处）时，退回引擎的 playback 服务按段取流
    if (!locals.length || !bin || !fs.existsSync(bin)) {
      cleanupTemps();
      const ok = await proxyRecording(cfg, mtxPath, new Date(clipStart).toISOString(), clipSec,
        ctx.req, ctx.res, true);
      if (ok || ctx.res.headersSent || ctx.res.writableEnded || ctx.res.destroyed) return;
      throw new HttpError(400, '裁剪失败：找不到录像文件，且转码组件不可用');
    }

    const dir = path.join(cfg.dataDir, 'clips');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    const out = path.join(dir, 'clip-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.mp4');

    try {
      await ffmpegCut(bin, locals, clipStart, clipSec, out, dir);
    } catch (e) {
      try { fs.unlinkSync(out); } catch (_) {}
      cleanupTemps();
      throw new HttpError(400, '裁剪失败：' + e.message);
    }
    cleanupTemps();   // 临时回源文件只在 ffmpeg 读的时候需要

    // ffmpeg 裁剪可能要跑几秒，期间客户端关掉页面就不能再 writeHead 了
    if (ctx.res.headersSent || ctx.res.writableEnded || ctx.res.destroyed) {
      try { fs.unlinkSync(out); } catch (_) {}
      return;
    }
    let size = 0;
    try { size = fs.statSync(out).size; } catch (_) {}
    ctx.res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': size,
      'Content-Disposition': 'attachment; filename="' + encodeURIComponent(name) + '"',
      'Cache-Control': 'no-store',
    });
    const rs = fs.createReadStream(out);
    const cleanup = () => { try { fs.unlinkSync(out); } catch (_) {} };
    rs.on('error', () => { cleanup(); try { ctx.res.end(); } catch (_) {} });
    rs.on('close', cleanup);
    ctx.res.on('close', cleanup);
    rs.pipe(ctx.res);
  });
}

/**
 * 计算一次裁剪要覆盖哪些分段。
 * 起点早于第一段就贴到第一段开头，终点晚于最后一段就截到最后一段结尾 ——
 * 宁可少给几秒，也不让产物里出现长时间黑屏。
 */
function planClip(segs, start, wantEnd) {
  const hits = (segs || []).filter((s) => s.end > start && s.start < wantEnd);
  if (!hits.length) return null;
  hits.sort((a, b) => a.start - b.start);
  const clipStart = Math.max(start, hits[0].start);
  const clipEnd = Math.min(wantEnd, hits[hits.length - 1].end);
  if (clipEnd - clipStart < 500) return null;
  return { hits, clipStart, clipEnd };
}

function tsName(ms) {
  const d = new Date(ms);
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

/**
 * 用 ffmpeg 切一段录像。
 * 单段：-ss 放在 -i 前（快速定位）；跨段：先写 concat 列表，-ss 放在 -i 后按时间戳裁，
 * 因为 concat 解复用器不支持在 -i 前做精确 seek。
 *
 * 部分 IPC（实测赛达 / 华目模组的 G.711 音频）会把音轨写成 ffmpeg 无法识别的
 * `ipcm`/`none`，`-c copy` 到 mp4 时报 "Could not write header / Could not find tag"。
 * 此时自动重试一次并加 `-an` 丢掉这条无效音轨：视频仍然全程 -c copy 无损，
 * 只是导出片段不带声音。音轨正常的设备（AAC/G.711 可识别）仍保留音频。
 */
function ffmpegCut(bin, locals, clipStart, clipSec, outPath, tmpDir) {
  const runOnce = (dropAudio) => new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    let listFile = null;

    if (locals.length === 1) {
      const off = Math.max(0, (clipStart - locals[0].start) / 1000);
      if (off > 0.2) args.push('-ss', off.toFixed(3));
      args.push('-i', locals[0].abs);
      args.push('-t', String(clipSec));
    } else {
      listFile = path.join(tmpDir, 'list-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.txt');
      // 必须给每一项写上 duration：concat 解复用器靠它把多段拼成一条连续时间线，
      // 缺了就会被最后一段的时长带偏，-ss 定位跟着整体错位。
      const body = locals.map((x) =>
        "file '" + x.abs.replace(/'/g, "'\\''") + "'\nduration " + x.dur.toFixed(3)
      ).join('\n') + '\n';
      try { fs.writeFileSync(listFile, body, 'utf8'); } catch (e) { return reject(e); }
      args.push('-f', 'concat', '-safe', '0', '-i', listFile);
      const off = Math.max(0, (clipStart - locals[0].start) / 1000);
      if (off > 0.2) args.push('-ss', off.toFixed(3));
      args.push('-t', String(clipSec));
    }

    args.push('-c', 'copy');
    if (dropAudio) args.push('-an');
    args.push('-movflags', '+faststart', '-avoid_negative_ts', 'make_zero', outPath);

    let err = '';
    let done = false;
    let proc;
    try {
      proc = spawn(bin, args, { windowsHide: true });
    } catch (e) {
      return reject(e);
    }
    const finish = (e) => {
      if (done) return;
      done = true;
      try { if (listFile) fs.unlinkSync(listFile); } catch (_) {}
      if (e) reject(e); else resolve();
    };
    proc.stderr.on('data', (d) => { err = (err + d.toString('utf8')).slice(-600); });
    proc.on('error', (e) => finish(e));
    proc.on('close', (code) => {
      if (code === 0) {
        let size = 0;
        try { size = fs.statSync(outPath).size; } catch (_) {}
        if (size < 1024) return finish(new Error('生成的文件为空，可能该时段录像不完整'));
        return finish();
      }
      finish(new Error((err.trim().split('\n').pop() || ('ffmpeg 退出码 ' + code)).slice(0, 200)));
    });
    setTimeout(() => {
      if (done) return;
      try { proc.kill('SIGKILL'); } catch (_) {}
      finish(new Error('裁剪超时（超过 120 秒）'));
    }, 120000).unref();
  });

  const AUDIO_MUX_ERROR = /Could not find tag|Could not write header|codec not currently supported|incorrect codec parameters|Decoder \(codec none\)/i;
  return runOnce(false).catch((e) => {
    if (!AUDIO_MUX_ERROR.test(String(e && e.message))) throw e;
    return runOnce(true);
  });
}

/**
 * 【2.1.19】结构异常的段 → 对齐副本。
 *
 * 两道判据：
 *   1. 索引里 skipped>0：段头有一串纯音频碎块（MediaMTX 触发录制刚起头时会这样）。
 *      拼流本身不会失败，但时间轴从 0 起、画面要从段内 +9 秒才出现 ——
 *      「回放画面是静止的」。用 recIndex.getAligned 生成 tfdt 归零到首个视频碎块
 *      的副本（只改几个 4/8 字节偏移，不转码、不解码）。
 *   2. 索引里 bad=1：上次拼流后 ffmpeg 读不了原文件（`trun track id unknown`）。
 * 任何一步拿不到索引/生成失败，都退回原文件，行为与旧版一致。
 */
async function alignedIfNeeded(cfg, abs, stIn) {
  try {
    let st = stIn;
    if (!st) { try { st = await fsp.stat(abs); } catch (_) { return abs; } }
    const idx = await recIndex.getIndex(cfg, abs, st);
    if (!idx || (!idx.skipped && !idx.bad)) return abs;
    const al = await recIndex.getAligned(cfg, abs, idx);
    return (al && al.path) || abs;
  } catch (_) {
    return abs;
  }
}

/**
 * 拼流产物 ffmpeg 到底能不能解？只解封装不解码（-c copy -f null），
 * 一个 1 分钟 3 MB 的段约 15 毫秒，比让用户对着黑屏猜便宜得多。
 * 返回 false 表示「原文件读不了」，调用方据此标记索引并改投对齐副本。
 */
function probeDecodable(bin, filePath) {
  return new Promise((resolve) => {
    if (!bin || !filePath) return resolve(true);
    let proc;
    try {
      proc = spawn(bin, ['-hide_banner', '-v', 'error', '-i', filePath,
        '-map', '0:v:0?', '-c', 'copy', '-f', 'null', '-'], { windowsHide: true });
    } catch (_) { return resolve(true); }
    let err = '';
    proc.stderr.on('data', (d) => { err = (err + d.toString('utf8')).slice(-400); });
    proc.on('error', () => resolve(true));       // 探测本身失败 → 不改变行为
    proc.on('close', () => resolve(!/error reading header|no tfhd was found|Invalid data found/i.test(err)));
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) {} resolve(true); }, 8000).unref();
  });
}

/** 查某个起始时间对应的分段时长（秒）；查不到按段长兜底 */
async function segmentDuration(cfg, mtxPath, start) {
  try {
    const list = await mtxRawList(cfg, mtxPath);
    for (const item of list || []) {
      const segs = (item && item.segments) || [];
      for (const s of segs) {
        if (s && s.start === start) {
          const d = Math.ceil(Number(s.duration) || 0);
          if (d > 0) return d;
        }
      }
    }
  } catch (_) {}
  return Math.max(60, (Number(cfg.record.segmentMinutes) || 5) * 60);
}

/**
 * 回放取流。
 * 新版 MediaMTX（1.21+）把「取一段录像」挪到了独立的 playback 服务
 * （playbackAddress = apiPort + 3），接口是 /get?path=&start=&duration=；
 * API 端口上的 /v3/recordings/get/... 现在只返回分段列表 JSON，不再是视频流。
 * 所以这里必须打 playback 端口，并且 duration 是必填项。
 */
/**
 * 代理 MediaMTX 的 playback 取流。
 *
 * 【0.3.24 修复】客户端拖动进度条 / 切换分段会中途断开连接。旧实现在
 * res.writeHead() 已经开始推流之后，遇到上游 socket 超时或出错仍 resolve(false)，
 * handler 便回退到本地文件再写一次响应头 → ERR_HTTP_HEADERS_SENT
 * （线上日志 16:04 / 16:43 / 16:45 稳定复现），回放直接断流并刷 500。
 * 现在：一旦接管响应就绝不回退，错误只安全结束当前响应；只有尚未接管
 * 才允许 fallback 到本地文件。
 */
function proxyRecording(cfg, mtxPath, start, duration, req, res, download) {
  return new Promise((resolve) => {
    const apiPath = '/get?path=' + encodeURIComponent(mtxPath) +
      '&start=' + encodeURIComponent(start) +
      '&duration=' + encodeURIComponent(String(duration));
    const headers = {};
    if (req.headers.range) headers.range = req.headers.range;

    let settled = false;
    let started = false;          // 已向客户端 writeHead → 不允许再 fallback
    let pr = null;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const abortUpstream = () => { if (pr) { try { pr.destroy(); } catch (_) {} } };
    const endResponse = () => {
      if (!res.writableEnded && !res.destroyed) { try { res.end(); } catch (_) {} }
    };

    // 客户端先断开（拖动进度条最常见）：立刻掐掉上游，别让引擎继续白跑；
    // 同时告诉 handler「这次请求已结束」，不要再写任何东西。
    res.on('close', () => { abortUpstream(); done(true); });

    pr = http.request({
      host: '127.0.0.1',
      port: cfg.mediamtx.apiPort + 3,
      method: 'GET',
      path: apiPath,
      headers,
    }, (r) => {
      if (r.statusCode >= 400 || res.headersSent || res.writableEnded || res.destroyed) {
        r.resume();
        done(res.headersSent || res.writableEnded || res.destroyed);
        return;
      }
      const out = {};
      for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified']) {
        if (r.headers[k]) out[k] = r.headers[k];
      }
      if (!out['content-type']) out['content-type'] = 'video/mp4';
      if (download) {
        out['content-disposition'] = 'attachment; filename="' +
          encodeURIComponent(mtxPath + '_' + String(start).replace(/[:.]/g, '-') + '.mp4') + '"';
      }
      started = true;
      res.writeHead(r.statusCode || 200, out);
      r.on('end', () => done(true));
      r.on('error', () => { done(true); endResponse(); });
      r.on('aborted', () => { done(true); endResponse(); });
      r.pipe(res);
    });

    // socket 空闲 30 秒：已经推流就收尾，还没推流就允许回退本地文件
    pr.setTimeout(30000, () => {
      if (started) { done(true); endResponse(); }
      else done(false);
      abortUpstream();
    });
    pr.on('error', (e) => {
      log.debug('录像取流失败：' + e.message);
      if (started) { done(true); endResponse(); }
      else done(false);
    });
    pr.end();
  });
}

module.exports = { routes, loadSegments, scanDir, normalizeMtx, refineByNeighbor, knownBps, learnBps,
  planClip, ffmpegCut, segmentDuration, proxyRecording, pickPlaybackSource,
  dayVisibleSegments, playbackOffsetMs, calendarDays,
  // 2.1.20：事件段打标（自测直接验这两个纯函数）
  motionWindows, overlapsAny, motionHoldMs };
// normalizeMtx / segmentDuration 导出供 test/playback-duration-check.js 回归「分段时长被算成 60 秒」
// proxyRecording 导出供 test/playback-headers-check.js 做断连回归
// pickPlaybackSource 导出供 test/playback-localfile-check.js 回归「本地文件优先」判定
