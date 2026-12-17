'use strict';

/**
 * 录像统计（概览 / 断流清单）—— 纯函数层，不碰数据库、不碰文件系统。
 *
 * 数据源是 recordings 索引表（scheduler.indexRecordings 每轮把磁盘上的新分段写进去），
 * 而不是现场扫目录：一张表就能按时间范围做 SQL，页面轮询也不用等磁盘 IO。
 *
 * 口径（与飞牛版 EasyNVR 录像监控对齐，合并进 OneNVR 时原样保留）：
 *   - 在线时长 = 窗口内被录像文件「覆盖」的时长，多段重叠先合并再求和；
 *   - 闲置时长 = 窗口总长 − 在线时长；
 *   - 在线率   = 在线时长 / 窗口总长；
 *   - 最长连续 = 合并后最长的单段连续录像；
 *   - 最长断流 = 窗口内最长的无录像区间（含窗口头尾两段，即「一直没录」也算）。
 *   时间一律用本地日历算（日界、小时桶都跟用户时区一致），不按 UTC 切日。
 */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

function pad2(n) { return n < 10 ? '0' + n : '' + n; }

/** 本地日界 YYYY-MM-DD */
function dayKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function startOfDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function addDays(ts, n) {
  const d = new Date(ts);
  d.setDate(d.getDate() + n);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 时间范围 → [from, to)。today/7d/30d/7d 的 to 是「现在」（不超出未来），yesterday 是整日。 */
function rangeBounds(range, now) {
  const n = now == null ? Date.now() : now;
  switch (range) {
    case 'yesterday': {
      const today = startOfDay(n);
      return { range: 'yesterday', from: addDays(today, -1), to: today };
    }
    case '7d':
      return { range: '7d', from: addDays(startOfDay(n), -6), to: n };
    case '30d':
      return { range: '30d', from: addDays(startOfDay(n), -29), to: n };
    case 'today':
    default:
      return { range: 'today', from: startOfDay(n), to: n };
  }
}

/** 区间合并：输入 [[s,e],...]，返回按起点升序、互不重叠的段。 */
function mergeIntervals(list) {
  const arr = (list || [])
    .filter((s) => s && Number.isFinite(s[0]) && Number.isFinite(s[1]) && s[1] > s[0])
    .map((s) => [s[0], s[1]])
    .sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const seg of arr) {
    const last = out[out.length - 1];
    if (last && seg[0] <= last[1]) {
      if (seg[1] > last[1]) last[1] = seg[1];
    } else {
      out.push(seg);
    }
  }
  return out;
}

/** 合并段在 [from,to) 内的覆盖毫秒数 */
function overlapMs(segs, from, to) {
  let acc = 0;
  for (const seg of segs) {
    if (seg[1] <= from) continue;
    if (seg[0] >= to) break;
    acc += Math.min(seg[1], to) - Math.max(seg[0], from);
  }
  return acc;
}

/**
 * 单通道在 [from,to) 内的统计。
 * @param {number} recCount 窗口内（未裁剪前）命中的录像条数
 */
function channelStats(ch, recs, from, to) {
  const span = Math.max(0, to - from);
  const segs = mergeIntervals(recs.map((r) => [Math.max(r.start_ts, from), Math.min(r.end_ts, to)]));
  let online = 0;
  let longestRun = 0;
  for (const s of segs) {
    const d = s[1] - s[0];
    online += d;
    if (d > longestRun) longestRun = d;
  }
  // 断流：头段（from→第一段）、段间、尾段（最后一段→to）
  let longestGap = 0;
  let gaps = 0;
  let cursor = from;
  for (const s of segs) {
    if (s[0] > cursor) { const g = s[0] - cursor; gaps += g; if (g > longestGap) longestGap = g; }
    if (s[1] > cursor) cursor = s[1];
  }
  if (to > cursor) { const g = to - cursor; gaps += g; if (g > longestGap) longestGap = g; }
  return {
    id: ch.id,
    idx: ch.idx,
    name: ch.name || ('通道 ' + ch.idx),
    enabled: !!ch.enabled,
    recordMode: ch.record_mode || ch.recordMode || 'timed',
    files: recs.length,
    onlineMs: online,
    idleMs: Math.max(0, span - online),
    longestRunMs: longestRun,
    longestGapMs: longestGap,
    rate: span > 0 ? online / span : 0,
    segs: segs,
  };
}

/**
 * 概览：KPI + 每通道 + 每日在线率 + 24 小时覆盖热力图。
 * channels：`SELECT id,idx,name,enabled,record_mode FROM channels ORDER BY idx`
 * recordings：窗口内（含跨界）的录像行 `{channel_id,start_ts,end_ts}`
 */
function computeOverview(opts) {
  const now = opts.now == null ? Date.now() : opts.now;
  const b = rangeBounds(opts.range, now);
  const from = opts.from != null ? opts.from : b.from;
  const to = opts.to != null ? opts.to : b.to;
  const span = Math.max(0, to - from);
  const channels = (opts.channels || []).slice().sort((a, c) => (a.idx || 0) - (c.idx || 0));
  const byCh = new Map();
  for (const r of (opts.recordings || [])) {
    const k = Number(r.channel_id);
    if (!byCh.has(k)) byCh.set(k, []);
    byCh.get(k).push(r);
  }

  // 只把「启用」的通道算进 KPI 与热力图（停用/拆掉的通道不该拉低在线率）；
  // 全部停用时退回全部通道，避免页面变成一片空白。
  let active = channels.filter((c) => c.enabled);
  if (!active.length) active = channels;

  const per = active.map((c) => channelStats(c, byCh.get(Number(c.id)) || [], from, to));

  // 每日一句话
  const daily = [];
  for (let d = startOfDay(from); d < to; d = addDays(d, 1)) {
    const a = Math.max(d, from);
    const bnd = Math.min(addDays(d, 1), to);
    let online = 0;
    for (const p of per) online += overlapMs(p.segs, a, bnd);
    const total = per.length * Math.max(0, bnd - a);
    daily.push({
      date: dayKey(d),
      onlineMs: online,
      totalMs: total,
      rate: total > 0 ? online / total : 0,
    });
  }

  // 24 小时覆盖热力图：每通道每小时「窗口内所有天」的合计覆盖率
  const heatmap = per.map((p) => {
    const cells = [];
    for (let h = 0; h < 24; h++) {
      let avail = 0;
      let occ = 0;
      for (let d = startOfDay(from); d < to; d = addDays(d, 1)) {
        const a = Math.max(d + h * HOUR, from);
        const bnd = Math.min(d + (h + 1) * HOUR, to);
        if (bnd <= a) continue;
        avail += bnd - a;
        occ += overlapMs(p.segs, a, bnd);
      }
      cells.push({ hour: h, ratio: avail > 0 ? occ / avail : 0 });
    }
    return { channelId: p.id, idx: p.idx, name: p.name, cells };
  });

  const n = per.length || 1;
  let sumOnline = 0;
  let files = 0;
  let longestRun = 0;
  let longestGap = 0;
  for (const p of per) {
    sumOnline += p.onlineMs;
    files += p.files;
    if (p.longestRunMs > longestRun) longestRun = p.longestRunMs;
    if (p.longestGapMs > longestGap) longestGap = p.longestGapMs;
  }
  const avgOnline = Math.round(sumOnline / n);
  const rate = span > 0 ? sumOnline / (n * span) : 0;

  return {
    range: b.range,
    from,
    to,
    spanMs: span,
    channels: per.map((p) => ({
      id: p.id, idx: p.idx, name: p.name, enabled: p.enabled, recordMode: p.recordMode,
      files: p.files, onlineMs: p.onlineMs, idleMs: p.idleMs,
      longestRunMs: p.longestRunMs, longestGapMs: p.longestGapMs, rate: p.rate,
    })),
    kpi: {
      channels: per.length,
      onlineMs: avgOnline,
      idleMs: Math.max(0, span - avgOnline),
      rate,
      files,
      longestRunMs: longestRun,
      longestGapMs: longestGap,
    },
    daily,
    heatmap,
  };
}

const OUTAGE_BUCKETS = ['le10', 'b10_30', 'b30_60', 'gt60'];
const OUTAGE_LABEL = {
  le10: '≤10 分钟',
  b10_30: '10–30 分钟',
  b30_60: '30 分钟–1 小时',
  gt60: '> 1 小时',
};

/** 分档：左开右闭（(0,10] / (10,30] / (30,60] / (60,∞)） */
function bucketOf(durMs) {
  const m = durMs / MIN;
  if (m <= 10) return 'le10';
  if (m <= 30) return 'b10_30';
  if (m <= 60) return 'b30_60';
  return 'gt60';
}

/**
 * 断流清单：固定盯最近 winMs（默认 48 小时，滚动窗口，不从整点起算）。
 *
 * 规则（与 erm v1.2.1 一致）：
 *   - 整窗都没录像、但历史上录过的通道 → 也算一条断流（从窗口起点至今）；
 *   - 从来没录过的通道不算（那是「没装 / 没开录像」，归「从未录像」列表）；
 *   - 停用通道、录像模式 off 的通道不参与；事件（motion）模式默认也不参与，
 *     因为「画面静止不触发」时本来就不写文件。
 *   - 短于 floorMs（默认 2 分钟）的缝是分段切换的正常间隙，不算断流。
 */
function computeOutages(opts) {
  const now = opts.now == null ? Date.now() : opts.now;
  const winMs = opts.winMs || 48 * HOUR;
  const floorMs = opts.floorMs == null ? 2 * MIN : opts.floorMs;
  const motionSkip = opts.motionSkip !== false;
  const from = opts.from != null ? opts.from : now - winMs;
  const to = now;

  const channels = (opts.channels || []).slice().sort((a, c) => (a.idx || 0) - (c.idx || 0));
  const byCh = new Map();
  for (const r of (opts.recordings || [])) {
    const k = Number(r.channel_id);
    if (!byCh.has(k)) byCh.set(k, []);
    byCh.get(k).push(r);
  }
  const histSet = new Set((opts.historyChannelIds || []).map(Number));

  const items = [];
  const missing = [];
  const counts = { all: 0, le10: 0, b10_30: 0, b30_60: 0, gt60: 0 };

  for (const ch of channels) {
    if (!ch.enabled) continue;
    const mode = ch.record_mode || ch.recordMode || 'timed';
    if (mode === 'off') continue;
    if (motionSkip && mode === 'motion') continue;

    const all = byCh.get(Number(ch.id)) || [];
    const inWin = all.filter((r) => r.end_ts > from && r.start_ts < to);
    const hasHist = all.length > 0 || histSet.has(Number(ch.id));
    if (!inWin.length) {
      if (!hasHist) { missing.push({ id: ch.id, idx: ch.idx, name: ch.name || ('通道 ' + ch.idx) }); continue; }
      // 整窗都没录像 → 一条从窗口起点到现在的断流
      pushItem(from, to);
      continue;
    }
    const segs = mergeIntervals(inWin.map((r) => [Math.max(r.start_ts, from), Math.min(r.end_ts, to)]));
    let cursor = from;
    for (const s of segs) {
      if (s[0] > cursor) pushItem(cursor, s[0]);
      if (s[1] > cursor) cursor = s[1];
    }
    if (to > cursor) pushItem(cursor, to);

    function pushItem(a, b) {
      const dur = b - a;
      if (dur <= floorMs) return;
      const bucket = bucketOf(dur);
      counts[bucket] += 1;
      counts.all += 1;
      items.push({
        channelId: ch.id,
        idx: ch.idx,
        name: ch.name || ('通道 ' + ch.idx),
        from: a,
        to: b,
        durationMs: dur,
        bucket,
        // 尾巴一直顶到现在的，算「仍在断流」，界面打红点
        ongoing: b >= to - 90 * 1000,
      });
    }
  }

  items.sort((x, y) => y.durationMs - x.durationMs || y.from - x.from);
  return { from, to, winMs, floorMs, counts, items, missing };
}

/** 中文时长：'3 小时 20 分' / '12 分' / '45 秒' */
function formatDuration(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s < 60) return s + ' 秒';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' 分';
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? (h + ' 小时 ' + rm + ' 分') : (h + ' 小时');
}

/** 'YYYY-MM-DD HH:MM'（本地） */
function fmtTime(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
    ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

module.exports = {
  MIN, HOUR,
  dayKey, startOfDay, addDays, rangeBounds,
  mergeIntervals, overlapMs, channelStats,
  computeOverview, computeOutages, bucketOf, formatDuration, fmtTime,
  OUTAGE_BUCKETS, OUTAGE_LABEL,
};
