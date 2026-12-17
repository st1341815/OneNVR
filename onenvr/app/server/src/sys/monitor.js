'use strict';

/**
 * 录像监控（合并自 EasyNVR 录像监控的核心）：断流巡检 + 每日日报 + 配置/状态。
 *
 * 与老项目（erm）的差别只有一处，而且是本质差别：
 *   erm 靠扫「外部 EasyNVR 写出来的录像文件 mtime」推断在线状态；
 *   OneNVR 自己就是 NVR —— 录像分段已经由 scheduler.indexRecordings 写进 recordings 表，
 *   所以直接按索引表算「最后一段录像结束到现在的空洞」，不用扫盘，也不会被目录结构绑死。
 *
 * 判定（保留 erm 的业务口径）：
 *   - 通道未启用 / 录像模式 = off → 不判；
 *   - 事件录像（motion）默认也不判（画面静止不触发是正常行为，判了天天误报）；
 *   - 其余通道：now − 最后一段录像的 end_ts > thresholdMin 分钟 → 断流告警；
 *   - 告警去重：进入断流推一条；同一条断流按 alertRepeatMin 重推；恢复补一条「已恢复」；
 *   - 「立即巡检」只出结果、不改状态机也不推送（否则后台下一轮以为已经通知过）。
 */

const db = require('../db');
const log = require('../util/log');
const stats = require('./stats');
const notify = require('./notify');
const upstream = require('./upstream');
const backupJson = require('./backup-json');

const CFG_KEY = 'monitor.cfg';
const STATE_KEY = 'monitor.state';

const DEFAULTS = {
  enabled: true,
  thresholdMin: 30,       // 断流告警阈值（分钟）
  scanIntervalSec: 60,    // 巡检间隔（秒）
  alertRepeatMin: 240,    // 同一条断流重复提醒间隔（分钟）；0 = 只推一次
  motionSkip: true,       // 事件录像模式不判断流
  outageFloorMin: 2,      // 断流清单最小间隔（分钟）
  daily: { enabled: true, time: '08:00' },
  upstream: {
    enabled: true,
    url: '',              // 留空 = 巡检 OneNVR 自身
    intervalSec: 300,
    expireWarnDays: 7,
    repeatHours: 24,
  },
};

function clone(o) { return JSON.parse(JSON.stringify(o)); }

function readRaw(key) {
  try {
    const r = db.get().get('SELECT value FROM settings WHERE key=?', key);
    if (r && r.value) return JSON.parse(r.value) || {};
  } catch (_) {}
  return {};
}

function writeRaw(key, obj) {
  try {
    db.get().run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', key, JSON.stringify(obj));
    return true;
  } catch (e) {
    log.warn('写入 ' + key + ' 失败：' + e.message);
    return false;
  }
}

function readConfig() {
  const saved = readRaw(CFG_KEY);
  const c = Object.assign({}, clone(DEFAULTS), saved);
  c.daily = Object.assign({}, DEFAULTS.daily, saved.daily || {});
  c.upstream = Object.assign({}, DEFAULTS.upstream, saved.upstream || {});
  return c;
}

function clampInt(v, lo, hi, dflt) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}

function validate(patch) {
  patch = patch || {};
  const cur = readConfig();
  const v = clone(cur);
  const errs = {};

  if (patch.enabled !== undefined) v.enabled = !!patch.enabled;
  if (patch.motionSkip !== undefined) v.motionSkip = !!patch.motionSkip;
  if (patch.thresholdMin !== undefined) {
    const n = Number(patch.thresholdMin);
    if (!Number.isFinite(n) || n < 1 || n > 1440) errs.thresholdMin = '阈值需在 1-1440 分钟之间';
    else v.thresholdMin = Math.round(n);
  }
  if (patch.scanIntervalSec !== undefined) {
    const n = Number(patch.scanIntervalSec);
    if (!Number.isFinite(n) || n < 15 || n > 3600) errs.scanIntervalSec = '巡检间隔需在 15-3600 秒之间';
    else v.scanIntervalSec = Math.round(n);
  }
  if (patch.alertRepeatMin !== undefined) {
    const n = Number(patch.alertRepeatMin);
    if (!Number.isFinite(n) || n < 0 || n > 1440) errs.alertRepeatMin = '重复提醒需在 0-1440 分钟之间（0 = 只推一次）';
    else v.alertRepeatMin = Math.round(n);
  }
  if (patch.outageFloorMin !== undefined) {
    const n = Number(patch.outageFloorMin);
    if (!Number.isFinite(n) || n < 1 || n > 120) errs.outageFloorMin = '最小断流间隔需在 1-120 分钟之间';
    else v.outageFloorMin = Math.round(n);
  }
  if (patch.daily && typeof patch.daily === 'object') {
    if (patch.daily.enabled !== undefined) v.daily.enabled = !!patch.daily.enabled;
    if (patch.daily.time !== undefined) {
      const t = String(patch.daily.time || '').trim();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) errs['daily.time'] = '日报时间格式应为 HH:MM';
      else v.daily.time = t;
    }
  }
  if (patch.upstream && typeof patch.upstream === 'object') {
    const p = patch.upstream;
    const u = v.upstream;
    if (p.enabled !== undefined) u.enabled = !!p.enabled;
    if (p.url !== undefined) {
      const s = String(p.url || '').trim();
      if (s && !/^https?:\/\/\S+$/i.test(s)) errs['upstream.url'] = '源端地址需以 http:// 或 https:// 开头（留空 = 巡检自身）';
      else u.url = s;
    }
    if (p.intervalSec !== undefined) {
      const n = Number(p.intervalSec);
      if (!Number.isFinite(n) || n < 60 || n > 86400) errs['upstream.intervalSec'] = '巡检间隔需在 60-86400 秒之间';
      else u.intervalSec = Math.round(n);
    }
    if (p.expireWarnDays !== undefined) {
      const n = Number(p.expireWarnDays);
      if (!Number.isFinite(n) || n < 0 || n > 365) errs['upstream.expireWarnDays'] = '到期预警天数需在 0-365 之间';
      else u.expireWarnDays = Math.round(n);
    }
    if (p.repeatHours !== undefined) {
      const n = Number(p.repeatHours);
      if (!Number.isFinite(n) || n < 0 || n > 720) errs['upstream.repeatHours'] = '重复提醒需在 0-720 小时之间（0 = 只推一次）';
      else u.repeatHours = Math.round(n);
    }
  }
  if (Object.keys(errs).length) return { ok: false, errors: errs, values: v };
  writeRaw(CFG_KEY, v);
  return { ok: true, errors: {}, values: v };
}

function readState() {
  const s = readRaw(STATE_KEY);
  return Object.assign({
    outages: {},        // channelId -> { since, lastPushAt }
    lastScanAt: 0,
    lastDailyDate: '',  // 已推送日报对应的「被统计日」
    lastError: '',
    upstream: null,
  }, s);
}

function writeState(st) { return writeRaw(STATE_KEY, st); }

/* ---------------- 数据读取 ---------------- */

function dbChannels() {
  try {
    return db.get().all('SELECT id,idx,name,enabled,record_mode,created_at FROM channels ORDER BY idx');
  } catch (_) { return []; }
}

function dbRecordings(from, to) {
  try {
    return db.get().all(
      'SELECT channel_id,start_ts,end_ts,size FROM recordings WHERE deleted=0 AND end_ts>=? AND start_ts<=?',
      from, to);
  } catch (_) { return []; }
}

function dbLastEndByChannel() {
  const out = new Map();
  try {
    const rows = db.get().all('SELECT channel_id, MAX(end_ts) AS last_end, COUNT(*) AS n FROM recordings WHERE deleted=0 GROUP BY channel_id');
    for (const r of rows) out.set(Number(r.channel_id), { lastEnd: Number(r.last_end) || 0, count: r.n });
  } catch (_) {}
  return out;
}

/** 概览（供 API 调用） */
function overview(range, now) {
  const b = stats.rangeBounds(range, now);
  const recordings = dbRecordings(b.from, b.to);
  return stats.computeOverview({ channels: dbChannels(), recordings, range: b.range, now: now == null ? Date.now() : now });
}

/** 断流清单（固定最近 48 小时滚动窗口） */
function outages(opts) {
  const o = opts || {};
  const now = o.now == null ? Date.now() : o.now;
  const cfg = readConfig();
  const winMs = (o.winHours || 48) * 3600 * 1000;
  const from = now - winMs;
  const recordings = dbRecordings(from, now);
  let historyChannelIds = [];
  try {
    historyChannelIds = db.get().all('SELECT DISTINCT channel_id FROM recordings WHERE deleted=0').map((r) => r.channel_id);
  } catch (_) {}
  return stats.computeOutages({
    channels: dbChannels(), recordings, historyChannelIds,
    now, winMs, floorMs: cfg.outageFloorMin * 60000, motionSkip: cfg.motionSkip,
  });
}

/* ---------------- 断流巡检 ---------------- */

/**
 * 算当前哪些通道处于断流（纯查询，不改状态）。
 * @returns {Array<{id,idx,name,gapMs,lastEnd,thresholdMs}>}
 */
function findOutages(cfg, now) {
  const rows = dbChannels();
  const lastEnd = dbLastEndByChannel();
  const thresholdMs = cfg.thresholdMin * 60000;
  const out = [];
  for (const ch of rows) {
    if (!ch.enabled) continue;
    const mode = ch.record_mode || 'timed';
    if (mode === 'off') continue;
    if (cfg.motionSkip && mode === 'motion') continue;
    // 从未录过像的通道不算断流（那是「没装/没开录像」，归断流清单的「从未录像」）
    const info = lastEnd.get(Number(ch.id));
    if (!info || !info.count || !info.lastEnd) continue;
    const anchor = info.lastEnd;
    const gapMs = now - anchor;
    if (gapMs > thresholdMs) {
      out.push({
        id: ch.id, idx: ch.idx, name: ch.name || ('通道 ' + ch.idx),
        gapMs, lastEnd: anchor, neverRecorded: !(info && info.count),
        thresholdMs,
      });
    }
  }
  return out;
}

/**
 * 断流巡检（会改状态机 + 推送）。
 * manual=true 时只返回快照，不动状态、不推送。
 */
async function scan(deps, opts) {
  const o = opts || {};
  const now = o.now == null ? Date.now() : o.now;
  const cfg = readConfig();
  const st = readState();
  const list = findOutages(cfg, now);

  if (o.manual) {
    return { ok: true, manual: true, at: now, thresholdMin: cfg.thresholdMin, items: list.map(publicOutageItem) };
  }

  const prev = st.outages || {};
  const next = {};
  const repeatMs = (Number(cfg.alertRepeatMin) || 0) * 60000;
  const pushed = [];

  for (const it of list) {
    const k = String(it.id);
    const old = prev[k];
    next[k] = { since: old ? old.since : now, lastPushAt: old ? old.lastPushAt : 0 };
    const firstTime = !old;
    const dueRepeat = !firstTime && repeatMs > 0 && (now - (old.lastPushAt || old.since || now) >= repeatMs);
    if (firstTime || dueRepeat) {
      const durTxt = stats.formatDuration(it.gapMs);
      const title = '【OneNVR】录像断流 · ch' + String(it.idx).padStart(2, '0') + ' ' + it.name;
      const lines = [
        '通道：ch' + String(it.idx).padStart(2, '0') + ' ' + it.name,
        '已断流：' + durTxt + '（阈值 ' + cfg.thresholdMin + ' 分钟）',
        it.neverRecorded ? '该通道尚未录入任何录像分段' : ('最后一段录像结束：' + notify.timeStr(it.lastEnd)),
        '检查：通道管理里的录像计划 / 摄像机是否在线 / 存储是否可写',
      ];
      if (!o.noPush) {
        try {
          // 不 force：走免打扰时段与事件开关；被跳过（免打扰）时 lastPushAt 不推进，下一轮再试
          const r = await notify.push('outage', title, lines.join('\n'), { channel: it.idx, skipThrottle: true });
          if (r && r.ok) next[k].lastPushAt = now;
        } catch (e) { log.warn('断流告警推送异常：' + e.message); }
      }
      pushed.push({ id: it.id, idx: it.idx, name: it.name, gapMs: it.gapMs, first: firstTime });
    }
  }

  // 已恢复的通道：补一条恢复通知
  const curIds = new Set(list.map((x) => String(x.id)));
  for (const k of Object.keys(prev)) {
    if (curIds.has(k)) continue;
    const rec = prev[k] || {};
    const ch = dbChannels().find((c) => String(c.id) === k);
    const idx = ch ? ch.idx : k;
    const name = ch ? (ch.name || ('通道 ' + ch.idx)) : ('通道 ' + k);
    const durTxt = stats.formatDuration(now - (rec.since || now));
    if (!o.noPush) {
      try {
        await notify.push('outage', '【OneNVR】录像已恢复 · ch' + String(idx).padStart(2, '0') + ' ' + name,
          '通道：' + name + '\n断流始于：' + notify.timeStr(rec.since || now) + '\n持续：' + durTxt + '\n恢复时间：' + notify.timeStr(now),
          { channel: Number(idx), force: true });
      } catch (e) { log.warn('恢复通知推送异常：' + e.message); }
    }
  }

  st.outages = next;
  st.lastScanAt = now;
  st.lastError = '';
  writeState(st);
  if (pushed.length) log.warn('录像断流告警：' + pushed.map((p) => 'ch' + String(p.idx).padStart(2, '0')).join('、'));
  return { ok: true, at: now, thresholdMin: cfg.thresholdMin, items: list.map(publicOutageItem), pushed: pushed.length, recovered: Object.keys(prev).filter((k) => !curIds.has(k)).length };
}

function publicOutageItem(it) {
  return {
    id: it.id, idx: it.idx, name: it.name, gapMs: it.gapMs,
    gapText: stats.formatDuration(it.gapMs),
    lastEnd: it.lastEnd, neverRecorded: !!it.neverRecorded, thresholdMin: Math.round(it.thresholdMs / 60000),
  };
}

/* ---------------- 每日日报 ---------------- */

/** 构造前一天的录像日报（纯计算，不推送） */
function buildDailyReport(now) {
  const n = now == null ? Date.now() : now;
  const b = stats.rangeBounds('yesterday', n);
  const channels = dbChannels();
  const recordings = dbRecordings(b.from, b.to);
  const ov = stats.computeOverview({ channels, recordings, from: b.from, to: b.to, now: n });
  const dateStr = stats.dayKey(b.from);
  const pct = (x) => Math.round((x || 0) * 100) + '%';
  const lines = [
    '统计日期：' + dateStr,
    '通道数：' + ov.kpi.channels + '   平均在线率：' + pct(ov.kpi.rate) + '   录像文件：' + ov.kpi.files + ' 个',
    '平均在线：' + stats.formatDuration(ov.kpi.onlineMs) + '   平均闲置：' + stats.formatDuration(ov.kpi.idleMs),
    '最长连续：' + stats.formatDuration(ov.kpi.longestRunMs) + '   最长断流：' + stats.formatDuration(ov.kpi.longestGapMs),
    '',
  ];
  const chs = ov.channels.slice().sort((a, c) => (a.idx || 0) - (c.idx || 0));
  if (!chs.length) {
    lines.push('（没有启用的通道）');
  } else {
    for (const c of chs) {
      lines.push(
        'ch' + String(c.idx).padStart(2, '0') + ' ' + c.name +
        '：在线 ' + stats.formatDuration(c.onlineMs) +
        '（' + pct(c.rate) + '），文件 ' + c.files + ' 个' +
        (c.longestGapMs > 0 ? '，最长断流 ' + stats.formatDuration(c.longestGapMs) : ''));
    }
  }
  return {
    title: '【OneNVR】录像日报 · ' + dateStr,
    text: lines.join('\n'),
    date: dateStr,
    from: b.from,
    to: b.to,
    overview: ov,
  };
}

function isDailyDue(cfg, st, now) {
  if (!cfg.daily.enabled) return false;
  const [hh, mm] = String(cfg.daily.time || '08:00').split(':').map(Number);
  const d = new Date(now);
  const dueAt = new Date(now);
  dueAt.setHours(hh || 0, mm || 0, 0, 0);
  if (d.getTime() < dueAt.getTime()) return false;
  const yKey = stats.dayKey(stats.addDays(stats.startOfDay(now), -1));
  return st.lastDailyDate !== yKey;
}

async function runDaily(deps, opts) {
  const o = opts || {};
  const now = o.now == null ? Date.now() : o.now;
  const cfg = readConfig();
  const st = readState();
  const rep = buildDailyReport(now);
  if (!o.manual && !isDailyDue(cfg, st, now)) {
    return { ok: false, skipped: 'not-due', date: rep.date };
  }
  const r = await notify.push('report', rep.title, rep.text, { force: true });
  if (!o.manual) {
    if (r.ok) {
      st.lastDailyDate = rep.date;
      writeState(st);
    } else {
      log.warn('录像日报推送未成功（' + (r.skipped || '全部通道失败') + '），明天同一时间会再试');
    }
  }
  return { ok: !!r.ok, manual: !!o.manual, date: rep.date, title: rep.title, text: rep.text, push: r };
}

/* ---------------- 定时心跳 ---------------- */

let timer = null;
let busy = false;

async function tick(deps) {
  if (busy) return;
  busy = true;
  try {
    const now = Date.now();
    const cfg = readConfig();
    const st = readState();

    if (cfg.enabled) {
      const dueScan = !st.lastScanAt || (now - st.lastScanAt) >= cfg.scanIntervalSec * 1000;
      if (dueScan) {
        try { await scan(deps, { now }); } catch (e) { log.warn('断流巡检异常：' + e.message); }
      }
    }

    // 源端巡检：自身 / 外部 EasyNVR
    try {
      const u = cfg.upstream;
      const ust = st.upstream || {};
      const due = u.enabled && (!ust.checkedAt || (now - ust.checkedAt) >= u.intervalSec * 1000);
      if (due) {
        const r = await upstream.runCheck(u, ust, {
          now,
          selfHealth: deps && typeof deps.selfHealth === 'function' ? deps.selfHealth() : {},
        });
        st.upstream = r.state;
        writeState(st);
      }
    } catch (e) { log.debug('源端巡检异常：' + e.message); }

    // 每日日报
    if (cfg.daily.enabled && isDailyDue(cfg, st, now)) {
      await runDaily(deps, { now });
    }

    // 定时配置备份（对齐 erm）：backup_enabled + 每日到点一次
    try {
      if (backupJson.backupDue()) {
        await backupJson.runBackup(deps.cfg, 'scheduled', deps.version, now);
      }
    } catch (e) { log.warn('定时备份异常：' + e.message); }
  } catch (e) {
    log.warn('监控心跳异常：' + e.message);
  } finally {
    busy = false;
  }
}

function start(deps, opts) {
  if (timer) return;
  const every = (opts && opts.everyMs) || 20000;
  // 启动后先等 30 秒：让引擎、录像索引跑过一轮再判断流，避免刚重启就报一片
  setTimeout(() => { tick(deps).catch(() => {}); }, 30000).unref();
  timer = setInterval(() => { tick(deps).catch(() => {}); }, every);
  timer.unref();
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
}

/* ---------------- 给界面的配置快照 ---------------- */

function toPublic() {
  const cfg = readConfig();
  const st = readState();
  return {
    ok: true,
    config: cfg,
    state: {
      lastScanAt: st.lastScanAt || 0,
      lastDailyDate: st.lastDailyDate || '',
      outages: st.outages || {},
      upstream: st.upstream || null,
    },
    upstreamLevels: upstream.LEVEL_LABEL,
    defaults: DEFAULTS,
  };
}

module.exports = {
  CFG_KEY, STATE_KEY, DEFAULTS,
  readConfig, validate, readState, writeState,
  overview, outages, findOutages, scan, buildDailyReport, runDaily, isDailyDue,
  tick, start, stop, toPublic,
  dbChannels, dbRecordings, dbLastEndByChannel,
};
