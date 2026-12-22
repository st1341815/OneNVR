'use strict';

/**
 * 告警推送（合并版）。
 *
 * 来源：
 *   - OneNVR：单 Webhook（企微/钉钉/通用 JSON 三选一），做在线离线、移动侦测、录像停滞、磁盘告警；
 *   - EasyNVR 录像监控（erm）：钉钉（含加签）/ 飞书 / 企业微信 / 电子邮件（SMTP 直发），
 *     外加每日录像日报、源端服务巡检。
 * 合并后统一成「多通道」：一条告警可以同时发给多个目标，每个目标各自选平台。
 * 老的「单个 Webhook」配置仍能读、仍能改（兼容旧界面 /api/alert/settings），
 * 旧字段（enabled / webhook / type / signSecret / events / minIntervalSec / quietFrom / quietTo）
 * 读写的是 channels[0]，升级后已有配置不会丢。
 *
 * 配置存 settings 表（key=alert.cfg）：改完即时生效、不用重启，
 * 也不会因为飞牛向导重建 nvr.conf 而丢。推送失败只记日志、绝不影响录像主链路。
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const os = require('os');
const db = require('../db');
const log = require('../util/log');
const smtp = require('../util/smtp');

const KEY = 'alert.cfg';
const SOURCE = 'OneNVR';

const KINDS = ['auto', 'wecom', 'dingtalk', 'feishu', 'generic', 'email'];
const KIND_NAMES = {
  auto: '自动识别',
  wecom: '企业微信',
  dingtalk: '钉钉',
  feishu: '飞书',
  generic: '通用 Webhook',
  email: '电子邮件（SMTP）',
};

const DEFAULTS = {
  enabled: false,
  events: {
    motion: true, pet: true, offline: true, online: true, stall: true, disk: true, 'ip-follow': true,
    outage: true, upstream: true, report: true, test: true, archive: true,
  },
  minIntervalSec: 60,       // 同类事件最小间隔，防刷屏
  quietFrom: '',           // HH:MM，免打扰开始
  quietTo: '',             // HH:MM，免打扰结束
  channels: [],
};

const KIND_LABEL = {
  motion: '移动侦测',
  pet: '宠物检测',
  offline: '通道离线',
  online: '通道恢复',
  stall: '录像停滞',
  disk: '存储告警',
  archive: '归档告警',
  'ip-follow': 'IP 自动跟随',
  outage: '录像断流',
  upstream: '源端巡检',
  report: '录像日报',
  test: '测试消息',
};

let cfgCache = null;
const lastSent = new Map();   // kind:channel -> ts
let chain = Promise.resolve(); // 串行发送，避免一次事件风暴打出几十个并发请求
let seq = 0;

function pad2(n) { return n < 10 ? '0' + n : '' + n; }

function timeStr(ts) {
  const d = new Date(ts || Date.now());
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
    ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function nextId() {
  seq += 1;
  return 'ch' + Date.now().toString(36) + seq.toString(36);
}

function normChannel(c) {
  const out = {
    id: String((c && c.id) || nextId()),
    name: String((c && c.name) || '').slice(0, 40),
    kind: KINDS.includes(c && c.kind) ? c.kind : 'auto',
    url: String((c && c.url) || '').trim(),
    secret: String((c && c.secret) || ''),
    enabled: c && c.enabled === false ? false : true,
    email: null,
  };
  if (c && c.email) {
    const e = c.email || {};
    out.email = {
      host: String(e.host || '').trim(),
      port: parseInt(e.port, 10) || 465,
      secure: e.secure === false ? false : true,
      user: String(e.user || '').trim(),
      pass: String(e.pass || ''),
      from: String(e.from || '').trim(),
      to: String(e.to || '').trim(),
    };
  } else if (out.kind === 'email') {
    out.email = { host: '', port: 465, secure: true, user: '', pass: '', from: '', to: '' };
  }
  return out;
}

/** 读配置：兼容「旧版单 Webhook」存档，自动迁移成 channels[0] */
function readConfig() {
  let saved = {};
  try {
    const r = db.get().get('SELECT value FROM settings WHERE key=?', KEY);
    if (r && r.value) saved = JSON.parse(r.value) || {};
  } catch (_) { /* 库未就绪或 JSON 损坏：退回默认 */ }
  const out = Object.assign({}, DEFAULTS, saved);
  out.events = Object.assign({}, DEFAULTS.events, saved.events || {});
  let chans = Array.isArray(saved.channels) ? saved.channels.map(normChannel) : [];
  if (!chans.length && (saved.webhook || saved.signSecret)) {
    chans = [normChannel({
      id: 'c1', name: '默认 Webhook', type: saved.type, kind: saved.type || 'auto',
      url: saved.webhook || '', secret: saved.signSecret || '', enabled: true,
    })];
  }
  out.channels = chans;
  // 旧字段与 channels[0] 保持同一份事实（不要留着旧地址造成「界面显示 A、实际发 B」）
  const first = chans[0];
  out.webhook = first ? first.url : '';
  out.type = first ? first.kind : 'auto';
  out.signSecret = first ? first.secret : '';
  cfgCache = out;
  return out;
}

function current() { return cfgCache || readConfig(); }

function saveConfig(v) {
  const first = (v.channels || [])[0];
  v.webhook = first ? first.url : '';
  v.type = first ? first.kind : 'auto';
  v.signSecret = first ? first.secret : '';
  db.get().run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', KEY, JSON.stringify(v));
  cfgCache = v;
  return v;
}

/** 自动识别目标平台：地址里带域名特征就够了，用户不用去查文档 */
function detectType(url, type) {
  if (type && type !== 'auto') return type;
  const s = String(url || '').toLowerCase();
  if (s.includes('qyapi.weixin.qq.com')) return 'wecom';
  if (s.includes('oapi.dingtalk.com')) return 'dingtalk';
  if (s.includes('open.feishu.cn') || s.includes('open.larksuite.com')) return 'feishu';
  return 'generic';
}

function validUrl(u) {
  return /^https?:\/\/\S+$/i.test(String(u || '').trim());
}

/** 校验一条通道；返回 {errors:{...}, value} */
function checkChannel(c) {
  const errs = {};
  const v = normChannel(c);
  if (!KINDS.includes(v.kind)) errs.kind = '不支持的推送平台';
  if (v.kind === 'email') {
    const e = v.email || {};
    if (!e.host) errs.host = '请填写 SMTP 服务器';
    else if (/\s/.test(e.host)) errs.host = 'SMTP 服务器不能带空格';
    if (!(e.port >= 1 && e.port <= 65535)) errs.port = '端口需在 1-65535';
    if (!e.from || !/^[^\s@]+@[^\s@]+$/.test(e.from)) errs.from = '发件人邮箱格式不对';
    const rcpts = String(e.to || '').split(/[,;，；\s]+/).filter(Boolean);
    if (!rcpts.length) errs.to = '请填写收件人邮箱';
    else if (rcpts.some((x) => !/^[^\s@]+@[^\s@]+$/.test(x))) errs.to = '收件人邮箱格式不对';
  } else if (v.enabled) {
    if (!v.url) errs.url = '请填写 Webhook 地址';
    else if (!validUrl(v.url)) errs.url = 'Webhook 地址需以 http:// 或 https:// 开头';
  } else if (v.url && !validUrl(v.url)) {
    errs.url = 'Webhook 地址需以 http:// 或 https:// 开头';
  }
  return { errors: errs, value: v };
}

function checkCommon(v, patch, errs) {
  if (patch.minIntervalSec !== undefined) {
    const n = parseInt(patch.minIntervalSec, 10);
    if (!Number.isFinite(n) || n < 0 || n > 3600) errs.minIntervalSec = '最小间隔需在 0-3600 秒之间';
    else v.minIntervalSec = n;
  }
  for (const k of ['quietFrom', 'quietTo']) {
    if (patch[k] === undefined) continue;
    const s = String(patch[k] || '').trim();
    if (s && !/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) errs[k] = '时间格式应为 HH:MM';
    else v[k] = s;
  }
  if (patch.events !== undefined && patch.events && typeof patch.events === 'object') {
    v.events = Object.assign({}, v.events);
    for (const k of Object.keys(DEFAULTS.events)) {
      if (patch.events[k] !== undefined) v.events[k] = !!patch.events[k];
    }
  }
}

/** 旧接口：PUT /api/alert/settings（单 Webhook 字段），写 channels[0] */
function validate(patch) {
  patch = patch || {};
  const cur = readConfig();
  const v = JSON.parse(JSON.stringify(cur));
  const errs = {};
  if (patch.enabled !== undefined) v.enabled = !!patch.enabled;
  checkCommon(v, patch, errs);

  let first = v.channels[0];
  const touchesFirst = patch.webhook !== undefined || patch.type !== undefined || patch.signSecret !== undefined;
  if (touchesFirst) {
    if (!first) first = normChannel({ id: 'c1', name: '默认 Webhook' });
    if (patch.webhook !== undefined) {
      const u = String(patch.webhook || '').trim();
      if (u && !/^https?:\/\//i.test(u)) errs.webhook = 'Webhook 地址需以 http:// 或 https:// 开头';
      first.url = u;
    }
    if (patch.type !== undefined) {
      if (!KINDS.includes(patch.type)) errs.type = '推送平台不正确';
      else first.kind = patch.type;
    }
    if (patch.signSecret !== undefined) first.secret = String(patch.signSecret || '').trim();
    v.channels[0] = first;
  }
  if (v.enabled) {
    const usable = v.channels.filter((c) => c.enabled && (c.kind === 'email' ? (c.email && c.email.host && c.email.to) : c.url));
    if (!usable.length && !errs.webhook) errs.webhook = '开启推送前请先配置至少一个可用的推送通道';
  }
  if (Object.keys(errs).length) return { ok: false, errors: errs, values: v };
  try { saveConfig(v); } catch (e) { return { ok: false, errors: { _: '保存失败：' + e.message }, values: v }; }
  return { ok: true, errors: {}, values: v };
}

/** 新接口：PUT /api/monitor/notify，整份多通道配置 */
function validateAll(patch) {
  patch = patch || {};
  const cur = readConfig();
  const v = JSON.parse(JSON.stringify(cur));
  const errs = {};
  if (patch.enabled !== undefined) v.enabled = !!patch.enabled;
  checkCommon(v, patch, errs);

  if (patch.channels !== undefined) {
    if (!Array.isArray(patch.channels)) {
      errs.channels = '通道列表格式不对';
    } else {
      const old = new Map((cur.channels || []).map((c) => [c.id, c]));
      const out = [];
      const seen = new Set();
      patch.channels.forEach((raw, i) => {
        const c = Object.assign({}, raw);
        const prev = old.get(String(c.id || ''));
        if (prev) {
          // 留空 = 不改（密钥类字段界面永远不回显明文）
          if (c.secret === undefined || c.secret === '') c.secret = prev.secret || '';
          if (c.email && (c.email.pass === undefined || c.email.pass === '')) {
            c.email = Object.assign({}, c.email, { pass: (prev.email && prev.email.pass) || '' });
          }
        }
        const r = checkChannel(c);
        if (r.value.id && seen.has(r.value.id)) r.value.id = nextId();
        seen.add(r.value.id);
        for (const k of Object.keys(r.errors)) errs['ch' + i + '.' + k] = r.errors[k];
        out.push(r.value);
      });
      v.channels = out;
    }
  }
  if (v.enabled) {
    const usable = (v.channels || []).filter((c) => c.enabled &&
      (c.kind === 'email' ? (c.email && c.email.host && c.email.to) : c.url));
    if (!usable.length && !errs.channels) errs.channels = '开启推送前请先配置至少一个可用的推送通道';
  }
  if (Object.keys(errs).length) return { ok: false, errors: errs, values: v };
  try { saveConfig(v); } catch (e) { return { ok: false, errors: { _: '保存失败：' + e.message }, values: v }; }
  return { ok: true, errors: {}, values: v };
}

/** 免打扰：支持跨零点（22:00-08:00） */
function inQuietHours(c, now) {
  if (!c.quietFrom || !c.quietTo) return false;
  const d = new Date(now || Date.now());
  const cur = d.getHours() * 60 + d.getMinutes();
  const [fh, fm] = c.quietFrom.split(':').map(Number);
  const [th, tm] = c.quietTo.split(':').map(Number);
  const from = fh * 60 + fm;
  const to = th * 60 + tm;
  if (from === to) return false;
  return from < to ? (cur >= from && cur < to) : (cur >= from || cur < to);
}

function buildBody(type, title, text) {
  if (type === 'wecom') {
    return { msgtype: 'text', text: { content: title + '\n' + text } };
  }
  if (type === 'dingtalk') {
    return { msgtype: 'text', text: { content: title + '\n' + text } };
  }
  if (type === 'feishu') {
    return { msg_type: 'text', content: { text: title + '\n' + text } };
  }
  return { title, text, source: SOURCE, ts: Date.now() };
}

function postJson(urlStr, obj) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (_) { return reject(new Error('Webhook 地址无效')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return reject(new Error('只支持 http/https 的 Webhook 地址'));
    }
    const secure = u.protocol === 'https:';
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const req = (secure ? https : http).request({
      hostname: u.hostname.replace(/^\[/, '').replace(/\]$/, ''),
      port: u.port || (secure ? 443 : 80),
      path: (u.pathname || '/') + (u.search || ''),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'User-Agent': 'OneNVR/notify',
      },
      timeout: 8000,
    }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').slice(0, 400);
        if (res.statusCode >= 400) {
          return reject(new Error('HTTP ' + res.statusCode + (text ? '：' + text : '')));
        }
        // 企业微信/钉钉/飞书出错时 HTTP 仍是 200，错误在 body 的错误码里
        let j = null;
        try { j = JSON.parse(text); } catch (_) {}
        if (j) {
          const code = Number(j.errcode !== undefined ? j.errcode : (j.code !== undefined ? j.code : j.StatusCode));
          if (Number.isFinite(code) && code !== 0) {
            return reject(new Error('平台返回错误：' + (j.errmsg || j.msg || j.message || text)));
          }
        }
        resolve({ status: res.statusCode, text });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('推送超时')); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function dingtalkSigned(url, secret) {
  if (!secret) return url;
  const ts = Date.now();
  const sign = crypto.createHmac('sha256', secret).update(ts + '\n' + secret).digest('base64');
  return url + (url.includes('?') ? '&' : '?') + 'timestamp=' + ts + '&sign=' + encodeURIComponent(sign);
}

/** 发到一条通道 */
async function sendToChannel(ch, title, text, opts) {
  const o = opts || {};
  if (ch.kind === 'email') {
    const e = ch.email || {};
    const to = String(e.to || '').split(/[,;，；\s]+/).filter(Boolean);
    await smtp.send({
      host: e.host, port: e.port, secure: e.secure !== false,
      user: e.user, pass: e.pass, from: e.from, to,
      subject: title, text: title + '\n\n' + text,
      timeoutMs: o.timeoutMs || 15000, rejectUnauthorized: o.rejectUnauthorized,
    });
    return { ok: true, kind: 'email', to };
  }
  const kind = detectType(ch.url, ch.kind);
  let url = ch.url;
  if (kind === 'dingtalk') url = dingtalkSigned(url, ch.secret);
  const body = buildBody(kind, title, text);
  await postJson(url, body);
  return { ok: true, kind };
}

function usableChannels(c, opts) {
  let list = (c.channels || []).filter((x) => x.enabled !== false);
  if (opts && opts.only) list = list.filter((x) => x.id === opts.only);
  if (opts && opts.kind) list = list.filter((x) => detectType(x.url, x.kind) === opts.kind);
  return list;
}

/**
 * 推送一条告警到所有启用的通道。
 * @param {string} kind motion / offline / online / stall / disk / outage / upstream / report / test
 * @param {{channel?:number, force?:boolean, only?:string, skipThrottle?:boolean}} opts
 * @returns {Promise<{ok:boolean, sent:number, results:Array<{ok:boolean,error?:string,kind?:string}>, skipped?:string}>}
 */
function push(kind, title, text, opts) {
  opts = opts || {};
  const c = current();
  if (!c.enabled) return Promise.resolve({ ok: false, sent: 0, results: [], skipped: 'disabled' });
  if (!opts.force && c.events && c.events[kind] === false) {
    return Promise.resolve({ ok: false, sent: 0, results: [], skipped: 'kind-off' });
  }
  if (!opts.force && inQuietHours(c)) {
    return Promise.resolve({ ok: false, sent: 0, results: [], skipped: 'quiet' });
  }
  const targets = usableChannels(c, opts);
  if (!targets.length) return Promise.resolve({ ok: false, sent: 0, results: [], skipped: 'no-channel' });

  const dedupKey = kind + ':' + (opts.channel || '');
  const gap = Math.max(0, Number(c.minIntervalSec) || 0) * 1000;
  const last = lastSent.get(dedupKey) || 0;
  if (!opts.force && !opts.skipThrottle && gap && Date.now() - last < gap) {
    return Promise.resolve({ ok: false, sent: 0, results: [], skipped: 'throttled' });
  }
  lastSent.set(dedupKey, Date.now());

  const run = async () => {
    const results = [];
    let sent = 0;
    for (const ch of targets) {
      try {
        const r = await sendToChannel(ch, title, text, opts);
        results.push(Object.assign({ ok: true, id: ch.id, name: ch.name || ch.kind }, r));
        sent += 1;
      } catch (e) {
        results.push({ ok: false, id: ch.id, name: ch.name || ch.kind, error: e.message });
        log.warn('告警推送失败（' + (ch.name || ch.kind) + '）：' + e.message);
      }
    }
    if (sent) log.info('告警已推送（' + sent + '/' + targets.length + ' 个通道）：' + title);
    return { ok: sent > 0, sent, results };
  };

  const p = chain.then(run, run);
  chain = p.then(() => {}, () => {});
  return p;
}

/** 供事件中心复用：把一条事件转成推送文案 */
function pushEvent(kind, chLabel, detail, at, opts) {
  const title = '【' + SOURCE + '】' + (KIND_LABEL[kind] || kind);
  const lines = [
    '通道：' + (chLabel || '系统'),
    '时间：' + timeStr(at),
  ];
  if (detail) lines.push('详情：' + detail);
  return push(kind, title, lines.join('\n'), opts);
}

/**
 * 发一条测试消息（可指定某条通道）。
 * 测试**不受总开关/免打扰/事件过滤/节流**约束 —— 否则「先测通再开」这件事就做不了。
 */
function sendTest(onlyId) {
  const c = current();
  const targets = usableChannels(c, onlyId ? { only: onlyId } : {});
  if (!targets.length) return Promise.resolve({ ok: false, sent: 0, results: [], skipped: 'no-channel' });
  const title = '【' + SOURCE + '】测试消息';
  const text = '如果你收到这条消息，说明告警推送已经配置成功。\n时间：' + timeStr();
  const run = async () => {
    const results = [];
    let sent = 0;
    for (const ch of targets) {
      try {
        const r = await sendToChannel(ch, title, text, {});
        results.push(Object.assign({ ok: true, id: ch.id, name: ch.name || ch.kind }, r));
        sent += 1;
      } catch (e) {
        results.push({ ok: false, id: ch.id, name: ch.name || ch.kind, error: e.message });
      }
    }
    return { ok: sent > 0, sent, results };
  };
  const p = chain.then(run, run);
  chain = p.then(() => {}, () => {});
  return p;
}

/** 旧版公开形状（/api/alert/settings 用，保持老前端不改也能跑） */
function toPublic() {
  const c = readConfig();
  const first = (c.channels || [])[0] || null;
  return {
    enabled: c.enabled,
    type: first ? first.kind : 'auto',
    webhook: first ? first.url : '',
    signSecretSet: !!(first && first.secret),
    events: c.events,
    minIntervalSec: c.minIntervalSec,
    quietFrom: c.quietFrom,
    quietTo: c.quietTo,
    detected: detectType(first ? first.url : '', first ? first.kind : 'auto'),
    channelCount: (c.channels || []).filter((x) => x.enabled !== false).length,
  };
}

/** 新版公开形状（监控页「通知渠道」用）：密钥只回显「是否已设置」 */
function toPublicFull() {
  const c = readConfig();
  return {
    ok: true,
    enabled: c.enabled,
    events: c.events,
    minIntervalSec: c.minIntervalSec,
    quietFrom: c.quietFrom,
    quietTo: c.quietTo,
    kinds: KIND_NAMES,
    kindKeys: KINDS,
    channels: (c.channels || []).map((x) => ({
      id: x.id,
      name: x.name,
      kind: x.kind,
      url: x.url,
      enabled: x.enabled !== false,
      secretSet: !!x.secret,
      email: x.email ? {
        host: x.email.host, port: x.email.port, secure: x.email.secure !== false,
        user: x.email.user, from: x.email.from, to: x.email.to,
        passSet: !!x.email.pass,
      } : null,
    })),
  };
}

module.exports = {
  DEFAULTS, KINDS, KIND_NAMES, KIND_LABEL,
  readConfig, current, detectType, validate, validateAll,
  push, pushEvent, sendTest, sendToChannel, inQuietHours,
  postJson, buildBody, dingtalkSigned, timeStr,
  toPublic, toPublicFull,
};
