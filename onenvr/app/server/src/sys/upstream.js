'use strict';

/**
 * 源端服务巡检（合并自 EasyNVR 录像监控 v1.2.0 / v1.4.3）。
 *
 * 为什么保留：断流告警只看「磁盘上有没有新录像」。可「没有录像」至少四种原因：
 *   ① 摄像机离线 ② 通道没开录像 ③ 画面静止不触发 ④ 上游自己挂了 / 授权过期
 * 前三种是被监控对象的事，第四种是「眼睛没了」—— 所有通道一起安静，
 * 长得和「家里没人」一模一样，只看通道一定会漏。
 *
 * 合并后的两种巡检对象：
 *   - url 留空：巡检 OneNVR 自己（引擎是否在跑、数据库是否可用），由调用方注入 selfHealth；
 *   - url 填写：巡检外部 EasyNVR（GET /cloud 同源的 /health，只读，不需要账号密码），
 *     保留老项目的语义 —— 包括最容易漏的 deadline（授权过期后 /health 依然 200、status 依然 ok）。
 *
 * 去重节奏（v1.4.3 的结论，原样保留）：
 *   - 等级变化 → 立即推；
 *   - 同等级 → 按 repeatHours 重推（默认 24 小时，0 = 同等级只推一次）；
 *   - 授权临期 → 固定每天一次（拖一天少一天，不该被重复间隔静默到过期）；
 *   - 恢复 → 补一条「已恢复」。
 */

const http = require('http');
const https = require('https');
const log = require('../util/log');
const notify = require('./notify');

const LEVEL_OK = 'ok';
const LEVEL_EXPIRING = 'expiring';
const LEVEL_EXPIRED = 'expired';
const LEVEL_BAD = 'bad_status';
const LEVEL_DOWN = 'unreachable';

const LEVEL_LABEL = {
  ok: '正常',
  expiring: '授权临期',
  expired: '授权已过期',
  bad_status: '服务异常',
  unreachable: '服务不可达',
};

const PROBE_TIMEOUT_MS = 5000;
const MAX_BODY = 64 * 1024;

const DEFAULT_CFG = {
  enabled: true,
  url: '',                  // 留空 = 巡检 OneNVR 自身
  intervalSec: 300,
  expireWarnDays: 7,
  repeatHours: 24,
};

/** 把用户粘进来的整条页面地址（http://host:port/cloud/#/login）规整成 scheme://host:port */
function originOf(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch (_) { return ''; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  const path = u.pathname.replace(/\/+$/, '');
  if (/\/health$/i.test(path)) return u.origin + path;
  return u.origin;
}

function healthUrl(raw) {
  const base = originOf(raw);
  if (!base) return '';
  if (/\/health$/i.test(base)) return base;
  return base + '/health';
}

/** 解析 deadline：既接受 'YYYY-MM-DD HH:MM:SS'（本地时间），也接受带时区的 ISO */
function parseDeadline(v) {
  if (!v) return 0;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  let s = String(v).trim();
  // '2026-11-10 19:03:18' → '2026-11-10T19:03:18'（无时区 = 本地时间，与 EasyNVR 输出一致）
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) {
    s = s.replace(' ', 'T');
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

function httpGetJson(urlStr, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (_) { return reject(new Error('地址无效')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error('只支持 http/https'));
    const secure = u.protocol === 'https:';
    const req = (secure ? https : http).get({
      hostname: u.hostname.replace(/^\[/, '').replace(/\]$/, ''),
      port: u.port || (secure ? 443 : 80),
      path: (u.pathname || '/') + (u.search || ''),
      headers: { Accept: 'application/json', 'User-Agent': 'OneNVR/upstream' },
      timeout: timeoutMs || PROBE_TIMEOUT_MS,
      rejectUnauthorized: false,   // 局域网自签证书常见，巡检只读探活，不校验证书
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (d) => {
        size += d.length;
        if (size > MAX_BODY) { req.destroy(new Error('响应过大')); return; }
        chunks.push(d);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 400) return reject(new Error('HTTP ' + res.statusCode));
        let j;
        try { j = JSON.parse(text); } catch (_) {
          return reject(new Error('返回的不是 JSON：' + text.slice(0, 80).replace(/\s+/g, ' ')));
        }
        resolve(j);
      });
    });
    req.on('timeout', () => req.destroy(new Error('探测超时（' + Math.round((timeoutMs || PROBE_TIMEOUT_MS) / 1000) + ' 秒）')));
    req.on('error', reject);
  });
}

/**
 * 判定等级。纯函数：健康响应 + 时间 → {level, detail, deadline, version}。
 * 顺序：不可达 → 已过期 → 服务异常 → 临期 → 正常。
 */
function judge(health, now, warnDays) {
  const n = now == null ? Date.now() : now;
  const wd = warnDays == null ? DEFAULT_CFG.expireWarnDays : Number(warnDays);
  if (!health || health.unreachable || health.error) {
    return {
      level: LEVEL_DOWN,
      detail: '连不上：' + String((health && (health.error || health.detail)) || '无响应'),
      deadline: 0, version: '',
    };
  }
  const deadline = parseDeadline(health.deadline);
  const status = String(health.status == null ? '' : health.status).toLowerCase();
  const version = String(health.version || '');
  if (deadline && deadline <= n) {
    return { level: LEVEL_EXPIRED, detail: '授权已过期（到期时间 ' + notify.timeStr(deadline) + '）', deadline, version };
  }
  if (status && status !== 'ok') {
    return { level: LEVEL_BAD, detail: '服务返回 status=' + status, deadline, version };
  }
  if (deadline && deadline - n <= wd * 86400 * 1000) {
    const days = Math.max(0, (deadline - n) / 86400000);
    return {
      level: LEVEL_EXPIRING,
      detail: '授权将在 ' + notify.timeStr(deadline) + ' 到期（还剩 ' + (days < 1 ? Math.round(days * 24) + ' 小时' : Math.ceil(days) + ' 天') + '）',
      deadline, version,
    };
  }
  return {
    level: LEVEL_OK,
    detail: version ? ('正常（' + version + '）') : '正常',
    deadline, version,
  };
}

/** 自身巡检：把索引层的健康结果折算成同一套等级 */
function judgeSelf(self) {
  const h = self || {};
  const stopped = h.engineStopped || (h.engine && h.engine !== 'running');
  if (stopped) return { level: LEVEL_DOWN, detail: '录像引擎未在运行', deadline: 0, version: h.version || '' };
  if (h.db === false) return { level: LEVEL_BAD, detail: '数据库不可用', deadline: 0, version: h.version || '' };
  return { level: LEVEL_OK, detail: 'OneNVR 自身运行正常' + (h.version ? '（' + h.version + '）' : ''), deadline: 0, version: h.version || '' };
}

/** 探测一次（不推送）。opts.selfHealth = 提供一个返回健康快照的函数（url 留空时用）。 */
async function probe(cfg, opts) {
  const o = opts || {};
  const c = Object.assign({}, DEFAULT_CFG, cfg || {});
  const now = o.now == null ? Date.now() : o.now;
  const target = (c.url || '').trim();
  if (!target) {
    let self = {};
    try { self = typeof o.selfHealth === 'function' ? (o.selfHealth() || {}) : (o.selfHealth || {}); } catch (e) { self = { db: false }; }
    return Object.assign({ mode: 'self', url: '' }, judgeSelf(self));
  }
  const u = healthUrl(target);
  if (!u) return Object.assign({ mode: 'external', url: target }, judge(unreachable('地址格式不对（需 http:// 或 https:// 开头）'), now, c.expireWarnDays));
  try {
    const j = await httpGetJson(u, PROBE_TIMEOUT_MS);
    return Object.assign({ mode: 'external', url: u, raw: j }, judge(j, now, c.expireWarnDays));
  } catch (e) {
    return Object.assign({ mode: 'external', url: u }, judge(unreachable(e.message), now, c.expireWarnDays));
  }
}

function unreachable(msg) { return { unreachable: true, detail: msg }; }

/**
 * 探测 + 告警状态机（state 由调用方持久化）。
 * state: { level, lastPushAt, detail, version, deadline, checkedAt }
 */
async function runCheck(cfg, state, opts) {
  const o = opts || {};
  const c = Object.assign({}, DEFAULT_CFG, cfg || {});
  const now = o.now == null ? Date.now() : o.now;
  const st = Object.assign({ level: '', lastPushAt: 0, detail: '', version: '', deadline: 0, checkedAt: 0 }, state || {});
  const r = await probe(c, o);
  // 手动巡检只报结果，不动告警状态机（否则后台下一轮会以为「已经通知过」把发现吞掉）
  if (o.manual) return { state: state || null, result: r, pushed: null, manual: true };
  const prev = st.level;
  st.checkedAt = now;
  st.detail = r.detail;
  st.version = r.version || '';
  st.deadline = r.deadline || 0;

  let pushed = null;
  const titleName = '【OneNVR】源端巡检';
  const where = r.mode === 'self' ? 'OneNVR 自身' : r.url;

  const send = async (title, text) => notify.push('upstream', title, text, { force: true });

  if (r.level !== prev) {
    st.level = r.level;
    if (r.level === LEVEL_OK) {
      if (prev && prev !== LEVEL_OK) {
        pushed = await send(titleName + '：已恢复正常', '对象：' + where + '\n状态：正常\n时间：' + notify.timeStr(now));
        if (pushed && pushed.ok) st.lastPushAt = now;
      }
    } else {
      pushed = await send(titleName + '：' + LEVEL_LABEL[r.level], '对象：' + where + '\n状态：' + LEVEL_LABEL[r.level] + '\n详情：' + r.detail + '\n时间：' + notify.timeStr(now));
      if (pushed && pushed.ok) st.lastPushAt = now;
    }
  } else if (r.level !== LEVEL_OK) {
    // 同等级重推：临期固定每天一次；其余按 repeatHours（0 = 只推一次）
    let gapMs;
    if (r.level === LEVEL_EXPIRING) gapMs = 24 * 3600 * 1000;
    else if (!c.repeatHours) gapMs = 0;
    else gapMs = Math.max(1, Number(c.repeatHours) || 24) * 3600 * 1000;
    if (gapMs && st.lastPushAt && now - st.lastPushAt >= gapMs) {
      pushed = await send(titleName + '：' + LEVEL_LABEL[r.level] + '（仍未恢复）',
        '对象：' + where + '\n状态：' + LEVEL_LABEL[r.level] + '\n详情：' + r.detail + '\n时间：' + notify.timeStr(now));
      if (pushed && pushed.ok) st.lastPushAt = now;
    }
  }

  return { state: st, result: r, pushed };
}

module.exports = {
  LEVELS: { OK: LEVEL_OK, EXPIRING: LEVEL_EXPIRING, EXPIRED: LEVEL_EXPIRED, BAD: LEVEL_BAD, DOWN: LEVEL_DOWN },
  LEVEL_LABEL, LEVEL_OK, LEVEL_EXPIRING, LEVEL_EXPIRED, LEVEL_BAD, LEVEL_DOWN,
  DEFAULT_CFG, originOf, healthUrl, parseDeadline, judge, judgeSelf, probe, runCheck, httpGetJson,
  _log: log,
};
