'use strict';

/**
 * 事件与告警调度：把「发现了什么」统一落成 events 记录，并决定要不要推送出去。
 *
 * 之所以单独一层：
 *   - scheduler（录像/磁盘）、index（在线状态轮询）、motion（移动侦测）三个来源
 *     都要写事件，如果各写各的，格式和去重逻辑一定会分叉；
 *   - 推送是旁路，任何异常都不能冒泡到录像主链路，这里统一 try/catch 兜住。
 */

const db = require('../db');
const log = require('../util/log');
const notify = require('./notify');

const TYPES = ['motion', 'pet', 'offline', 'online', 'stall', 'disk', 'ip-follow', 'archive'];

/** 通道显示名：'02 大门' */
function chLabel(ch) {
  if (!ch) return '系统';
  const idx = ch.idx != null ? ch.idx : ch;
  return String(idx).padStart(2, '0') + ' ' + (ch.name || '未命名');
}

/**
 * 写一条事件。返回事件 id；库不可用时返回 0，不抛异常。
 */
function record(type, channelId, detail, at) {
  try {
    const ts = Number.isFinite(at) && at > 0 ? at : Date.now();
    const r = db.get().run(
      'INSERT INTO events (ts,channel_id,type,detail) VALUES (?,?,?,?)',
      ts, channelId == null ? null : Number(channelId), String(type || 'other'),
      String(detail || '').slice(0, 500)
    );
    return r.lastId;
  } catch (e) {
    log.warn('事件写入失败：' + e.message);
    return 0;
  }
}

/* ---------------- 移动侦测 ---------------- */

/**
 * @param {number} score 变化像素占比（0..1，2.1.20 起是「变化像素」而不是 scene 分数）
 * @param {number} [at]  事件时间：确认成立时回溯到「第一次动」的那一帧（见 motion.onLine）
 */
function motion(cfg, ch, score, at) {
  const label = chLabel(ch);
  const detail = '画面变化（变化像素 ' + (Math.round((Number(score) || 0) * 1000) / 10) + '%）';
  const ts = Number.isFinite(at) && at > 0 ? at : Date.now();
  record('motion', ch.id, detail, ts);
  log.info('移动侦测：' + label + ' ' + detail);
  return notify.pushEvent('motion', label, detail, ts, { channel: ch.idx });
}

/* ---------------- 宠物检测（猫 / 狗） ---------------- */

/**
 * 只记「出现了宠物」，不记次数/时长统计。
 * @param {string} kind  'cat' / 'dog'
 * @param {number} conf  置信度（0..1）
 * @param {number} [at]  事件时间
 */
function pet(cfg, ch, kind, conf, at) {
  const label = chLabel(ch);
  const name = kind === 'cat' ? '猫' : (kind === 'dog' ? '狗' : '宠物');
  const detail = '检测到' + name + '（置信度 ' + Math.round((Number(conf) || 0) * 100) + '%）';
  const ts = Number.isFinite(at) && at > 0 ? at : Date.now();
  record('pet', ch.id, detail, ts);
  log.info('宠物检测：' + label + ' ' + detail);
  return notify.pushEvent('pet', label, detail, ts, { channel: ch.idx });
}

/* ---------------- 通道在线状态 ---------------- */

// channelId -> { since, notified }：离线要持续一段时间才报，避免网络抖动刷屏
const offlineState = new Map();
const OFFLINE_CONFIRM_MS = 20 * 1000;

/**
 * 每轮状态轮询调用一次。
 * @param {boolean} online 引擎上报的 ready 状态
 * @param {boolean} enabled 通道是否启用（停用的通道不算离线）
 */
function markOnline(cfg, ch, online, enabled) {
  if (!ch) return;
  if (enabled === false) {
    offlineState.delete(ch.id);
    return;
  }
  const st = offlineState.get(ch.id);
  if (online) {
    if (st && st.notified) {
      const label = chLabel(ch);
      const secs = Math.round((Date.now() - st.since) / 1000);
      record('online', ch.id, '通道恢复在线（离线 ' + secs + ' 秒）');
      log.info('通道恢复在线：' + label);
      notify.pushEvent('online', label, '已恢复在线（离线 ' + secs + ' 秒）', Date.now(),
        { channel: ch.idx, force: false });
    }
    offlineState.delete(ch.id);
    return;
  }
  if (!st) {
    offlineState.set(ch.id, { since: Date.now(), notified: false });
    return;
  }
  if (!st.notified && Date.now() - st.since >= OFFLINE_CONFIRM_MS) {
    st.notified = true;
    const label = chLabel(ch);
    const detail = '摄像机无画面已超过 ' + Math.round(OFFLINE_CONFIRM_MS / 1000) + ' 秒';
    record('offline', ch.id, detail);
    log.warn('通道离线：' + label);
    notify.pushEvent('offline', label, detail, Date.now(), { channel: ch.idx });
  }
}

function resetOnline() {
  offlineState.clear();
}

/* ---------------- 录像停滞 / 磁盘 ---------------- */

let stalledWas = '';

/** 停滞通道集合变化时才记事件，否则每 30 秒一条会把事件中心刷满 */
function stall(cfg, idxs) {
  const key = (idxs || []).join(',');
  if (key === stalledWas) return;
  const was = stalledWas ? stalledWas.split(',') : [];
  stalledWas = key;
  for (const n of idxs || []) {
    if (was.includes(String(n))) continue;
    const detail = '该通道应录但超过阈值没有新分段落盘';
    record('stall', null, 'ch' + String(n).padStart(2, '0') + '：' + detail);
    log.warn('录像停滞：ch' + String(n).padStart(2, '0'));
    notify.pushEvent('stall', '通道 ' + String(n).padStart(2, '0'), detail, Date.now(), { channel: n });
  }
}

let diskWas = '';

function disk(cfg, state) {
  const key = state && state.alert ? (state.policy + '|' + state.usedPercent) : '';
  // 只在「首次告警」和「恢复」两个时刻记事件；中间每 30 秒的重复状态不再记
  const wasAlert = !!diskWas;
  const nowAlert = !!key;
  if (wasAlert === nowAlert) return;
  diskWas = nowAlert ? key : '';
  if (nowAlert) {
    const detail = '录像盘已用 ' + state.usedPercent + '%，策略：' +
      (state.policy === 'stop' ? '停止录像' : '覆盖最早录像');
    record('disk', null, detail);
    log.warn('存储告警：' + detail);
    notify.pushEvent('disk', '系统', detail, Date.now());
  } else {
    record('disk', null, '录像盘空间已恢复正常');
    notify.pushEvent('disk', '系统', '录像盘空间已恢复正常', Date.now());
  }
}

/* ---------------- 归档告警 ---------------- */

let archiveWas = '';

/**
 * 归档异常状态（detail 空 = 已恢复）。只在「首次告警 / 恢复 / 原因类别变化」时记事件与推送，
 * 避免每 30 秒 tick 刷屏（与 disk() 同一套路）。
 */
function archive(cfg, detail) {
  const txt = String(detail || '').trim();
  const now = !!txt;
  if (now === !!archiveWas) {
    if (!now) return;
  }
  archiveWas = txt;
  if (now) {
    record('archive', null, txt);
    log.warn('归档告警：' + txt);
    notify.pushEvent('archive', '系统', '录像归档异常：' + txt, Date.now());
  } else {
    record('archive', null, '录像归档已恢复正常');
    notify.pushEvent('archive', '系统', '录像归档已恢复正常', Date.now());
  }
}

/* ---------------- 查询 ---------------- */

function list(q) {
  const d = db.get();
  const where = [];
  const params = [];
  if (q.from) { where.push('e.ts>=?'); params.push(Number(q.from)); }
  if (q.to) { where.push('e.ts<=?'); params.push(Number(q.to)); }
  if (q.channel) { where.push('e.channel_id=?'); params.push(Number(q.channel)); }
  // 受限用户只看得到自己有权限的通道（含系统事件）
  if (Array.isArray(q.channelIds)) {
    if (!q.channelIds.length) return { total: 0, items: [] };
    where.push('(e.channel_id IS NULL OR e.channel_id IN (' + q.channelIds.map(() => '?').join(',') + '))');
    for (const id of q.channelIds) params.push(Number(id));
  }
  if (q.type && TYPES.includes(String(q.type))) { where.push('e.type=?'); params.push(String(q.type)); }
  const w = where.length ? (' WHERE ' + where.join(' AND ')) : '';
  const limit = Math.min(500, Math.max(1, parseInt(q.limit, 10) || 100));
  const offset = Math.max(0, parseInt(q.offset, 10) || 0);

  const total = Number((d.get('SELECT COUNT(*) AS n FROM events e' + w, ...params) || {}).n || 0);
  const rows = d.all(
    'SELECT e.id,e.ts,e.channel_id,e.type,e.detail,c.idx AS ch_idx,c.name AS ch_name ' +
    'FROM events e LEFT JOIN channels c ON c.id=e.channel_id' + w +
    ' ORDER BY e.ts DESC LIMIT ? OFFSET ?',
    ...params, limit, offset
  );
  return {
    total,
    items: rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      channelId: r.channel_id,
      channelIdx: r.ch_idx,
      channelName: r.ch_name || '',
      type: r.type,
      label: notify.KIND_LABEL[r.type] || r.type,
      detail: r.detail,
    })),
  };
}

/** 24 小时内的分类计数，给事件页做概览（受限用户只统计有权限的通道） */
function summary(hours, channelIds) {
  const d = db.get();
  const h = Math.min(720, Math.max(1, parseInt(hours, 10) || 24));
  const since = Date.now() - h * 3600000;
  let sql = 'SELECT type, COUNT(*) AS n FROM events WHERE ts>=?';
  const params = [since];
  if (Array.isArray(channelIds)) {
    if (!channelIds.length) return { hours: h, since, counts: {}, total: 0 };
    sql += ' AND (channel_id IS NULL OR channel_id IN (' + channelIds.map(() => '?').join(',') + '))';
    for (const id of channelIds) params.push(Number(id));
  }
  sql += ' GROUP BY type';
  const rows = d.all(sql, ...params);
  const counts = {};
  for (const r of rows) counts[r.type] = Number(r.n);
  let total = 0;
  for (const k of Object.keys(counts)) total += counts[k];
  return { hours: h, since, counts, total };
}

function clear(before) {
  const d = db.get();
  if (!before) return d.run('DELETE FROM events').changes;
  return d.run('DELETE FROM events WHERE ts<?', Number(before)).changes;
}

module.exports = {
  TYPES, chLabel, record, motion, pet, markOnline, resetOnline, stall, disk, archive, list, summary, clear,
};
