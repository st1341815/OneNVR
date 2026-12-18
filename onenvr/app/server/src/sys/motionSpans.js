'use strict';

/**
 * 移动侦测「活动区间」（motion_spans）—— 事件录像的时间窗真相来源（2.1.23）。
 *
 * 为什么不用 events 表：events 只在「新事件」时记一条（静默 12 秒才算新事件，
 * 见 media/motion.js EPISODE_GAP_MS），人一直在镜头里走动几分钟也只有开头一条；
 * 拿「事件 ts + hold 60s」当事件时间窗，会把长活动的后半截漏掉。
 * 这里由 scheduler.noteMotion 在**每一帧命中**时调用 hit()，一段连续活动只占一行：
 *   - 首次命中插一行（start_ts = 事件时间，回放到最早超阈帧），
 *   - 之后只把 end_ts 往后推（按事件时间 10 秒节流落盘，断电最多丢 10 秒），
 *   - 最后一次命中过 hold（60 秒）后由 settle 封口（end_ts = 最后一次命中）。
 *
 * 时间窗 = [start_ts, end_ts + HOLD_MS + 段边界余量]：
 *   - 回放页「仅事件录像」按它给录像段打标（api/playback.motionWindows）；
 *   - 录像索引扫到事件时段里的「空白预录段」时按它决定删还是留
 *     （scheduler.isIdlePreRoll）。
 * 两边必须同一口径 —— 留下的段 == 标成事件录像的段。
 *
 * 旧数据：db v6 迁移把每条 motion 事件补成 [ts, ts] 的 span，与升级前
 * 「events.ts + hold + 5s 余量」的时间窗完全等价。
 */

const db = require('../db');

const HOLD_MS = 60 * 1000;          // 最后一次命中后再保持 60 秒（= scheduler.MOTION_HOLD_MS）
const TAIL_MARGIN_MS = 5000;        // 段边界余量：段起止都不对齐整点，两头各留一点
const WRITE_EVERY_MS = 10 * 1000;   // 活动中的 span 至少每 10 秒把 end_ts 落一次盘

const active = new Map();           // channelId -> { id, start, lastHit, lastWrite }

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }

/** 封口：end_ts 定在最后一次命中，移出活动表 */
function close(chId, st) {
  try { db.get().run('UPDATE motion_spans SET end_ts=? WHERE id=?', st.lastHit, st.id); } catch (_) {}
  active.delete(chId);
}

/**
 * 一次命中（每一帧确认成立都会调）：开新 span 或把当前 span 的 end_ts 往后推。
 * @param {number} channelId
 * @param {number} [at] 命中时刻（ms）：新段首帧是「最早超阈帧」的回溯时间，
 *                      后续帧是当前时刻。缺省取此刻。
 * @returns {number|null} 对应 motion_spans.id
 */
function hit(channelId, at) {
  const chId = num(channelId, 0);
  if (!chId) return null;
  const now = Date.now();
  let ts = num(at, now);
  if (ts > now) ts = now;   // 事件时间只可能往回（motion.js 把最早超阈帧当事件时间）
  const d = db.get();

  let st = active.get(chId);
  // 上一段已经过了 hold（settle 还没跑到）→ 先封口，再另起一段
  if (st && ts - st.lastHit >= HOLD_MS) {
    close(chId, st);
    st = null;
  }
  if (!st) {
    let id = 0;
    try {
      id = d.run('INSERT INTO motion_spans (channel_id,start_ts,end_ts) VALUES (?,?,?)', chId, ts, ts).lastId;
    } catch (e) {
      return null;
    }
    active.set(chId, { id, start: ts, lastHit: ts, lastWrite: ts });
    return id;
  }
  if (ts > st.lastHit) st.lastHit = ts;
  if (ts - st.lastWrite >= WRITE_EVERY_MS) {
    try { d.run('UPDATE motion_spans SET end_ts=? WHERE id=?', st.lastHit, st.id); } catch (_) {}
    st.lastWrite = ts;
  }
  return st.id;
}

/**
 * 把 hold 已过期的活动区间封口（scheduler.evaluateRecord 每轮调）。
 * @param {number} [now] 当前时刻（ms），缺省 Date.now()
 * @param {number} [holdMs] 保持时长，缺省 HOLD_MS
 * @returns {number} 封口了几段
 */
function settle(now, holdMs) {
  const n = num(now, Date.now());
  const hold = num(holdMs, HOLD_MS);
  let closed = 0;
  for (const [chId, st] of Array.from(active.entries())) {
    if (n - st.lastHit >= hold) { close(chId, st); closed++; }
  }
  return closed;
}

/**
 * 事件时间窗（含 hold + 段边界余量）：[[start, end], ...]。
 * 只要和 [fromTs, toTs] 有交集的都返回（跨天活动不能被当天的边界截掉）。
 */
function windows(channelId, fromTs, toTs, tailMs) {
  const tail = num(tailMs, HOLD_MS + TAIL_MARGIN_MS);
  try {
    const rows = db.get().all(
      'SELECT start_ts,end_ts FROM motion_spans WHERE channel_id=? AND start_ts<=? AND end_ts>=? ORDER BY start_ts ASC',
      Number(channelId), num(toTs, 0), num(fromTs, 0) - tail);
    return rows.map((r) => {
      const a = Number(r.start_ts);
      const b = Math.max(Number(r.end_ts), a);
      return [a, b + tail];
    });
  } catch (_) { return []; }
}

/** 两个区间是否有交集 */
function overlaps(wins, start, end) {
  for (const w of wins || []) if (start < w[1] && end > w[0]) return true;
  return false;
}

/** [start, end] 这一段里有没有移动侦测活动（时间窗相交） */
function hasMotion(channelId, start, end, tailMs) {
  return overlaps(windows(channelId, start, end, tailMs), start, end);
}

/** 数据维护：删掉早于 beforeTs 的区间行（跟着录像保留期走） */
function prune(beforeTs) {
  try { return db.get().run('DELETE FROM motion_spans WHERE end_ts < ?', beforeTs).changes; } catch (_) { return 0; }
}

/** 测试用：清内存里的活动区间（不动库） */
function reset() { active.clear(); }

module.exports = {
  HOLD_MS, TAIL_MARGIN_MS, WRITE_EVERY_MS,
  hit, settle, windows, overlaps, hasMotion, prune, reset,
};
