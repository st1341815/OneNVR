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
const fnos = require('./fnos');

const CFG_KEY = 'monitor.cfg';
const STATE_KEY = 'monitor.state';

const DEFAULTS = {
  enabled: true,
  thresholdMin: 30,       // 断流告警阈值（分钟）
  scanIntervalSec: 60,    // 巡检间隔（秒）
  alertRepeatMin: 240,    // 同一条断流重复提醒间隔（分钟）；0 = 只推一次
  motionSkip: true,       // 事件录像模式不发断流告警（2.1.22 起只影响告警，断流清单照常记录）
  outageFloorMin: 2,      // 断流清单最小间隔（分钟）
  // 【2.1.14】daily.items = 日报推送哪些内容（配置 → 告警通知 → 录像日报 可勾选）
  daily: { enabled: true, time: '08:00', items: ['summary', 'channels', 'abnormal', 'missing', 'storage'] },
  upstream: {
    enabled: true,
    url: '',              // 留空 = 巡检 OneNVR 自身
    intervalSec: 300,
    expireWarnDays: 7,
    repeatHours: 24,
  },
};

/** 录像日报可选内容项（顺序即文本里的出现顺序；key 存进 monitor.cfg.daily.items） */
const DAILY_ITEMS = [
  ['summary', '总体概览', '通道数、平均在线率、录像文件数、平均在线 / 闲置、最长连续 / 最长断流'],
  ['channels', '各通道明细', '每个通道一行：在线时长、在线率、文件数、最长断流'],
  ['abnormal', '异常通道', '在线率低于 98% 或最长断流超过断流阈值的通道'],
  ['missing', '无录像通道', '昨天一个录像文件都没有的启用通道'],
  ['storage', '存储余量', '录像盘剩余空间 / 按近 7 天用量估算还能录几天'],
];
const DAILY_ITEM_KEYS = DAILY_ITEMS.map((x) => x[0]);
const ABNORMAL_RATE = 0.98;   // 在线率低于 98% 记为异常通道

/* 【2.1.30】日报没发出去时的重试节奏。
 * 之前只有一个分支：「明天同一时间会再试」—— 文案是错的，实际每 20 秒一轮就重试，
 * 而且「推送总开关关着 / 没有启用通道」这类配置原因永远不会成功 → 日志被刷爆
 * （2026-12-17 一天刷了 800 条 WARN）。现在分两类：
 *   - 通道失败（网络 / 平台限流）：下一轮（约 20 秒）重试，连续失败 2 次后拉长到 10 分钟；
 *   - 配置原因（skipped）：静默 5 分钟再试一次（用户改好配置能很快补发），同一原因一天只记一条日志。 */
const DAILY_RETRY_MS = 20 * 1000;
const DAILY_RETRY_SLOW_MS = 10 * 60 * 1000;
const DAILY_SKIP_RETRY_MS = 5 * 60 * 1000;
const DAILY_SKIP_TEXT = {
  disabled: '告警通知总开关是关的',
  'no-channel': '没有启用的推送通道',
};

/** 归一化日报内容项：只认白名单、去重、按 DAILY_ITEMS 顺序排；不是数组 → null */
function normalizeDailyItems(list) {
  if (!Array.isArray(list)) return null;
  const set = new Set(list.map((x) => String(x || '')));
  return DAILY_ITEM_KEYS.filter((k) => set.has(k));
}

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
  c.daily = Object.assign({}, clone(DEFAULTS.daily), saved.daily || {});
  // 老配置没有 items（或存了非法值）→ 回到默认全选，不把「没配过」当成「一项都不推」
  const items = normalizeDailyItems(c.daily.items);
  c.daily.items = (items && items.length) ? items : DAILY_ITEM_KEYS.slice();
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
    // items 不给 = 保持原选择（老界面只存 enabled/time，不会把内容清空）
    if (patch.daily.items !== undefined) {
      const items = normalizeDailyItems(patch.daily.items);
      if (!items) errs['daily.items'] = '日报内容格式不正确（应为内容项数组）';
      else if (!items.length) errs['daily.items'] = '日报内容至少选一项';
      else v.daily.items = items;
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
    dailyRetryAt: 0,    // 【2.1.30】下一次允许重试日报的时间戳（失败退避）
    dailyFailN: 0,      // 连续通道失败次数（≥2 拉长到 10 分钟一次）
    dailySkipKey: '',   // 「被统计日|skipped」：同一个配置原因只记一条日志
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
    now, winMs, floorMs: cfg.outageFloorMin * 60000,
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
    // 2.1.22：只跳过告警，不跳过断流清单（清单里 motion 通道的缝由 stats.computeOutages 照常记账）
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

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 ** 4) return (v / 1024 ** 4).toFixed(1) + ' TB';
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(1) + ' GB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(0) + ' MB';
  return Math.round(v / 1024) + ' KB';
}

/**
 * 构造前一天的录像日报（纯计算，不推送）。
 * 内容按 `monitor.cfg.daily.items`（opts.items 可临时覆盖，供「预览」用）挑选，默认全选。
 * opts.videoDir = 录像目录（存储余量那一项要用；不给就只写「存储：不可用」）。
 */
function buildDailyReport(now, opts) {
  const o = opts || {};
  const n = now == null ? Date.now() : now;
  const b = stats.rangeBounds('yesterday', n);
  const channels = dbChannels();
  const recordings = dbRecordings(b.from, b.to);
  const ov = stats.computeOverview({ channels, recordings, from: b.from, to: b.to, now: n });
  const dateStr = stats.dayKey(b.from);
  const pct = (x) => Math.round((x || 0) * 100) + '%';
  const cfg = readConfig();
  const picked = normalizeDailyItems(o.items) && normalizeDailyItems(o.items).length
    ? normalizeDailyItems(o.items)
    : (cfg.daily.items || DAILY_ITEM_KEYS.slice());
  const has = (k) => picked.indexOf(k) >= 0;
  const chs = ov.channels.slice().sort((a, c) => (a.idx || 0) - (c.idx || 0));
  const chTag = (c) => 'ch' + String(c.idx).padStart(2, '0') + ' ' + c.name;

  const lines = ['统计日期：' + dateStr];

  if (has('summary')) {
    lines.push(
      '通道数：' + ov.kpi.channels + '   平均在线率：' + pct(ov.kpi.rate) + '   录像文件：' + ov.kpi.files + ' 个',
      '平均在线：' + stats.formatDuration(ov.kpi.onlineMs) + '   平均闲置：' + stats.formatDuration(ov.kpi.idleMs),
      '最长连续：' + stats.formatDuration(ov.kpi.longestRunMs) + '   最长断流：' + stats.formatDuration(ov.kpi.longestGapMs),
    );
  }

  if (has('channels')) {
    if (!chs.length) {
      lines.push('（没有启用的通道）');
    } else {
      if (has('summary')) lines.push('');
      for (const c of chs) {
        lines.push(
          chTag(c) + '：在线 ' + stats.formatDuration(c.onlineMs) +
          '（' + pct(c.rate) + '），文件 ' + c.files + ' 个' +
          (c.longestGapMs > 0 ? '，最长断流 ' + stats.formatDuration(c.longestGapMs) : ''));
      }
    }
  }

  if (has('abnormal')) {
    const thMs = (Number(cfg.thresholdMin) || 30) * 60000;
    const ab = chs.filter((c) => c.rate < ABNORMAL_RATE || c.longestGapMs >= thMs)
      .sort((a, c) => (a.rate || 0) - (c.rate || 0));
    if (!ab.length) {
      lines.push('异常通道：无');
    } else {
      lines.push('异常通道（' + ab.length + ' 个）：');
      for (const c of ab) {
        lines.push('  ' + chTag(c) + '：在线率 ' + pct(c.rate) + '，最长断流 ' + stats.formatDuration(c.longestGapMs));
      }
    }
  }

  if (has('missing')) {
    const miss = chs.filter((c) => !c.files);
    lines.push(!chs.length ? '无录像通道：无' : (miss.length
      ? '无录像通道（' + miss.length + ' 个）：' + miss.map(chTag).join('、')
      : '无录像通道：无'));
  }

  if (has('storage')) {
    const disk = o.videoDir ? fnos.statfsOf(o.videoDir) : null;
    if (!disk) {
      lines.push('存储余量：不可用');
    } else {
      let extra = '';
      try {
        const recent = db.get().get(
          'SELECT COALESCE(SUM(size),0) AS s, MIN(start_ts) AS f FROM recordings WHERE deleted=0 AND start_ts>?',
          n - 7 * 86400000);
        if (recent && recent.s > 0 && recent.f) {
          const days = Math.max(1, (n - recent.f) / 86400000);
          const perDay = recent.s / days;
          extra = '，按近 7 天用量（' + fmtBytes(perDay) + '/天）预计还能录 ' + Math.floor(disk.avail / perDay) + ' 天';
        }
      } catch (_) {}
      lines.push('存储余量：剩余 ' + fmtBytes(disk.avail) + ' / 共 ' + fmtBytes(disk.total) +
        '（已用 ' + disk.usedPercent + '%）' + extra);
    }
  }

  if (!picked.length) lines.push('（未选择推送内容）');

  return {
    title: '【OneNVR】录像日报 · ' + dateStr,
    text: lines.join('\n'),
    date: dateStr,
    from: b.from,
    to: b.to,
    items: picked,
    overview: ov,
  };
}

function isDailyDue(cfg, st, now) {
  if (!cfg.daily.enabled) return false;
  if (now < (st.dailyRetryAt || 0)) return false;   // 上一轮失败了，还在退避期里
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
  const videoDir = o.videoDir || (deps && deps.cfg && deps.cfg.videoDir) || '';
  const rep = buildDailyReport(now, { videoDir, items: o.items });
  if (!o.manual && !isDailyDue(cfg, st, now)) {
    return { ok: false, skipped: 'not-due', date: rep.date };
  }
  const r = await notify.push('report', rep.title, rep.text, { force: true });
  if (!o.manual) {
    if (r.ok) {
      st.lastDailyDate = rep.date;
      st.dailyRetryAt = 0;
      st.dailyFailN = 0;
      st.dailySkipKey = '';
      writeState(st);
    } else if (r.skipped) {
      // 配置 / 环境原因（推送总开关关着、没有启用通道）：重试也不会成功，只能把日志刷爆。
      // 静默 5 分钟再试一次（改好配置后能很快补发），同一原因一天只记一条日志。
      const key = rep.date + '|' + r.skipped;
      st.dailyRetryAt = now + DAILY_SKIP_RETRY_MS;
      if (st.dailySkipKey !== key) {
        st.dailySkipKey = key;
        log.warn('录像日报未发出（' + (DAILY_SKIP_TEXT[r.skipped] || r.skipped) + '）—— 每 ' +
          Math.round(DAILY_SKIP_RETRY_MS / 60000) + ' 分钟静默重试，改好配置也会补发');
      }
      writeState(st);
    } else {
      // 通道全失败（网络 / 平台限流）：下一轮巡检（约 20 秒）就重试，连续失败 2 次后拉长到 10 分钟
      st.dailyFailN = (st.dailyFailN || 0) + 1;
      const slow = st.dailyFailN >= 2;
      st.dailyRetryAt = now + (slow ? DAILY_RETRY_SLOW_MS : DAILY_RETRY_MS);
      const first = (r.results || []).find((x) => !x.ok);
      log.warn('录像日报推送未成功（' + ((first && first.error) || '全部通道失败') + '），' +
        (slow ? Math.round(DAILY_RETRY_SLOW_MS / 60000) + ' 分钟后' : '下一轮巡检') + '会再试');
      writeState(st);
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
      dailyRetryAt: st.dailyRetryAt || 0,
      dailyFailN: st.dailyFailN || 0,
      outages: st.outages || {},
      upstream: st.upstream || null,
    },
    upstreamLevels: upstream.LEVEL_LABEL,
    dailyItems: DAILY_ITEMS.map((it) => ({ key: it[0], label: it[1], desc: it[2] })),
    defaults: DEFAULTS,
  };
}

module.exports = {
  CFG_KEY, STATE_KEY, DEFAULTS, DAILY_ITEMS, DAILY_ITEM_KEYS, normalizeDailyItems,
  DAILY_RETRY_MS, DAILY_RETRY_SLOW_MS, DAILY_SKIP_RETRY_MS,
  readConfig, validate, readState, writeState,
  overview, outages, findOutages, scan, buildDailyReport, runDaily, isDailyDue,
  tick, start, stop, toPublic,
  dbChannels, dbRecordings, dbLastEndByChannel,
};
