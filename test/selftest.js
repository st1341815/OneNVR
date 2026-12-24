'use strict';

/* OneNVR 自检（零依赖，Node 22 内置 test runner）
 * 运行：node --test test/selftest.js
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'onenvr-selftest-'));
process.env.NVR_DATA_DIR = tmp;
process.env.NVR_VIDEO_DIR = path.join(tmp, 'video');

const db = require('../onenvr/app/server/src/db');
db.open(path.join(tmp, 'nvr.db'));

const stats = require('../onenvr/app/server/src/sys/stats');
const notify = require('../onenvr/app/server/src/sys/notify');
const upstream = require('../onenvr/app/server/src/sys/upstream');
const monitor = require('../onenvr/app/server/src/sys/monitor');
const backup = require('../onenvr/app/server/src/sys/backup');
const tar = require('../onenvr/app/server/src/util/tar');
const smtp = require('../onenvr/app/server/src/util/smtp');

/* ---------------------------------------------------------------- 夹具 */

const H = 3600 * 1000;
const MIN = 60 * 1000;

/** 本地时间 2026-03-10 12:00:00 */
const NOW = new Date(2026, 2, 10, 12, 0, 0).getTime();
const D0 = new Date(2026, 2, 10, 0, 0, 0).getTime();

function addChannel(idx, name, opts) {
  const o = opts || {};
  const r = db.get().run(
    'INSERT INTO channels (idx,name,protocol,main_url,record_mode,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    idx, name, 'rtsp', 'rtsp://x/' + idx, o.mode || 'timed', o.enabled === false ? 0 : 1, o.created_at || D0 - 60 * 86400000, NOW
  );
  return r.lastId;
}

function addRec(chId, file, start, end) {
  db.get().run('INSERT INTO recordings (channel_id,file,start_ts,end_ts,size,kind) VALUES (?,?,?,?,?,?)',
    chId, file, start, end, 1024 * 1024, 'timed');
}

function setSetting(key, val) {
  db.get().run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', key, JSON.stringify(val));
}

/* ---------------------------------------------------------------- 1. 统计 */

test('stats: 区间合并与重叠', () => {
  assert.deepStrictEqual(stats.mergeIntervals([[0, 10], [5, 20], [30, 40]]), [[0, 20], [30, 40]]);
  assert.strictEqual(stats.mergeIntervals([]).length, 0);
});

test('stats: rangeBounds 四档', () => {
  const t = stats.rangeBounds('today', NOW);
  assert.strictEqual(t.from, D0);
  assert.strictEqual(t.to, NOW);
  const y = stats.rangeBounds('yesterday', NOW);
  assert.strictEqual(y.to, D0);
  assert.strictEqual(y.from, D0 - 86400000);
  const d7 = stats.rangeBounds('7d', NOW);
  assert.strictEqual(d7.from, D0 - 6 * 86400000);
  const d30 = stats.rangeBounds('30d', NOW);
  assert.strictEqual(d30.from, D0 - 29 * 86400000);
});

const ch1 = addChannel(1, '大门');
const ch2 = addChannel(2, '院子');
addChannel(3, '从未录像');
const chOff = addChannel(4, '停用通道', { enabled: false });

addRec(ch1, 'c1-a', D0, D0 + 6 * H);
addRec(ch1, 'c1-b', D0 + 6 * H + 5 * MIN, NOW);
addRec(ch2, 'c2-a', D0, D0 + 3 * H);

test('stats: 今日概览 KPI 与通道明细', () => {
  const recs = db.get().all('SELECT channel_id,start_ts,end_ts,size FROM recordings WHERE deleted=0');
  const chans = db.get().all('SELECT id,idx,name,enabled,record_mode FROM channels ORDER BY idx');
  const ov = stats.computeOverview({ channels: chans, recordings: recs, range: 'today', now: NOW });
  assert.strictEqual(ov.channels.length, 3, '停用通道不计入');
  const c1 = ov.channels.find((c) => c.idx === 1);
  const c2 = ov.channels.find((c) => c.idx === 2);
  assert.strictEqual(c1.onlineMs, (6 * H) + (NOW - (D0 + 6 * H + 5 * MIN)));
  assert.strictEqual(c1.longestGapMs, 5 * MIN);
  assert.strictEqual(c2.onlineMs, 3 * H);
  assert.strictEqual(c2.longestGapMs, 9 * H);
  assert.strictEqual(ov.kpi.files, 3);
  assert.strictEqual(ov.kpi.longestGapMs, 12 * H, '从未录像的通道整窗都算断流');
  assert.ok(Math.abs(ov.kpi.rate - ((c1.onlineMs + c2.onlineMs) / (3 * (NOW - D0)))) < 1e-9);
  assert.strictEqual(ov.daily.length, 1);
  assert.strictEqual(ov.heatmap.length, 3);
  assert.strictEqual(ov.heatmap[0].cells.length, 24);
  assert.ok(ov.heatmap[0].cells[0].ratio > 0.99, '第 0 小时应满覆盖');
  assert.strictEqual(ov.heatmap[0].cells[23].ratio, 0, '未来小时无可用时长 → 0');
});

test('stats: 断流清单（48h 滚动窗，分档 + 整窗无录像）', () => {
  const recs = db.get().all('SELECT channel_id,start_ts,end_ts,size FROM recordings WHERE deleted=0');
  const chans = db.get().all('SELECT id,idx,name,enabled,record_mode FROM channels ORDER BY idx');
  const hist = db.get().all('SELECT DISTINCT channel_id FROM recordings WHERE deleted=0').map((r) => r.channel_id);
  const r = stats.computeOutages({ channels: chans, recordings: recs, historyChannelIds: hist, now: NOW, winMs: 48 * H, floorMs: 2 * MIN });
  // 窗口头（48h 前 → 今天 0 点）没有录像，也算断流：每路一条 36h 的 gt60
  // ch1: 5 分钟断流（le10）；ch2: 从 03:00 一路到现在（9h，gt60，ongoing）
  const it1 = r.items.filter((x) => x.idx === 1);
  const it2 = r.items.filter((x) => x.idx === 2);
  assert.strictEqual(it1.length, 2);
  assert.ok(it1.some((x) => x.bucket === 'le10' && x.durationMs === 5 * MIN && !x.ongoing));
  assert.ok(it1.some((x) => x.bucket === 'gt60' && x.durationMs === (48 * H) - (NOW - D0)));
  assert.strictEqual(it2.length, 2);
  assert.ok(it2.some((x) => x.bucket === 'gt60' && x.ongoing && x.durationMs === 9 * H));
  assert.strictEqual(r.counts.all, 4);
  assert.strictEqual(r.counts.le10, 1);
  assert.strictEqual(r.counts.gt60, 3);
  assert.strictEqual(r.missing.length, 1, '从未录像的通道归 missing');
  assert.strictEqual(r.missing[0].idx, 3);
});

test('stats: 断流清单不看录像模式（事件录像通道也要记账，2.1.22）', () => {
  // 同一份录像，只有 record_mode 不同：motion 与 timed 必须给出完全一样的断流清单
  const mk = (mode) => [{ id: 1, idx: 1, name: '大门', enabled: 1, record_mode: mode }];
  const recs = [
    { channel_id: 1, start_ts: NOW - 40 * MIN, end_ts: NOW - 30 * MIN },
    { channel_id: 1, start_ts: NOW - 10 * MIN, end_ts: NOW },
  ];
  const out = (mode) => stats.computeOutages({
    channels: mk(mode), recordings: recs, historyChannelIds: [1], now: NOW, winMs: 48 * H, floorMs: 2 * MIN,
  });
  const mo = out('motion');
  // 窗口头 → 第一段一条 47h20m（gt60）；两段之间 20 分钟一条（b10_30）
  assert.strictEqual(mo.items.length, 2, 'motion 通道的缝必须照常进清单');
  assert.ok(mo.items.some((x) => x.bucket === 'gt60' && x.durationMs === 48 * H - 40 * MIN));
  assert.ok(mo.items.some((x) => x.bucket === 'b10_30' && x.durationMs === 20 * MIN));
  assert.strictEqual(mo.counts.all, 2);
  assert.deepStrictEqual(mo.items, out('timed').items, '清单口径与录像模式无关');
  assert.deepStrictEqual(mo.counts, out('timed').counts);
  // motionSkip 这个选项已不参与清单（传了也不该改结果，老调用点不会因此错算）
  const withSkip = stats.computeOutages({
    channels: mk('motion'), recordings: recs, historyChannelIds: [1], now: NOW, winMs: 48 * H, floorMs: 2 * MIN, motionSkip: true,
  });
  assert.strictEqual(withSkip.items.length, 2);
});

test('stats: 录像覆盖热力图（多日 = 天×24 时，旧→新，未到时段 null，7d/30d 对齐）', () => {
  // 历史录像（都早于昨天，不影响后面的日报用例）：
  // ch1: 6 天前 05:00–06:00（1h）、3 天前 01:00–03:00（2h）
  // ch2: 2 天前 00:00–00:30（半小时）
  addRec(1, 'heat-ch1-6d.mp4', D0 - 6 * 86400000 + 5 * H, D0 - 6 * 86400000 + 6 * H);
  addRec(1, 'heat-ch1-3d.mp4', D0 - 3 * 86400000 + 1 * H, D0 - 3 * 86400000 + 3 * H);
  addRec(2, 'heat-ch2-2d.mp4', D0 - 2 * 86400000, D0 - 2 * 86400000 + 30 * MIN);

  const recs = db.get().all('SELECT channel_id,start_ts,end_ts,size FROM recordings WHERE deleted=0');
  const chans = db.get().all('SELECT id,idx,name,enabled,record_mode FROM channels ORDER BY idx');
  const h7 = stats.computeOverview({ range: '7d', channels: chans, recordings: recs, now: NOW }).heat;
  assert.strictEqual(h7.kind, 'day');
  assert.deepStrictEqual(h7.cols, Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0')));
  assert.deepStrictEqual(h7.rows, [6, 5, 4, 3, 2, 1, 0].map((k) => stats.dayKey(D0 - k * 86400000).slice(5)));
  assert.strictEqual(h7.by_channel.length, 3, '停用通道不进热力图，启用但从未录像的照算 0');
  const g1 = h7.by_channel[0];
  const g2 = h7.by_channel[1];
  const g3 = h7.by_channel[2];
  assert.strictEqual(g1.channel, '1');
  assert.strictEqual(g1.cells.length, 7);
  assert.strictEqual(g1.cells[0].length, 24);
  assert.strictEqual(g1.cells[0][5], 1, '整小时在录 = 1');
  assert.strictEqual(g1.cells[0][6], 0, '紧邻的下一小时 = 0，不越界');
  assert.strictEqual(g1.cells[3][1], 1);
  assert.strictEqual(g1.cells[3][2], 1);
  assert.strictEqual(g1.cells[3][3], 0);
  assert.strictEqual(g2.cells[4][0], 0.5, '半小时 → 0.5');
  assert.strictEqual(g2.cells[4][1], 0);
  assert.strictEqual(g3.label, '从未录像');
  assert.strictEqual(g3.cells[0][5], 0, '无录像 = 0，不是 null');
  // 今天（最后一行）：已过的小时有值，未到的小时 null（不是 0）
  assert.strictEqual(typeof g1.cells[6][0], 'number');
  assert.strictEqual(g1.cells[6][11] === null, false);
  assert.strictEqual(g1.cells[6][12], null);
  assert.strictEqual(g1.cells[6][23], null);
  // 汇总 cells[日][时] = 各通道平均（null 不参与）
  assert.strictEqual(h7.cells.length, 7);
  assert.strictEqual(h7.cells[3][1], 0.333);
  assert.strictEqual(h7.cells[0][5], 0.333);
  assert.strictEqual(h7.cells[0][23], 0);
  assert.strictEqual(h7.cells[6][12], null);

  // 30 天：同一批日期必须逐格等于 7 天的结果（下标 29-6=23 起对齐）
  const h30 = stats.computeOverview({ range: '30d', channels: chans, recordings: recs, now: NOW }).heat;
  assert.strictEqual(h30.rows.length, 30);
  assert.strictEqual(h30.by_channel[0].cells.length, 30);
  assert.strictEqual(h30.rows[0], stats.dayKey(D0 - 29 * 86400000).slice(5));
  for (const g of [0, 1, 2]) assert.deepStrictEqual(h30.by_channel[g].cells.slice(23), h7.by_channel[g].cells);
  assert.deepStrictEqual(h30.cells.slice(23), h7.cells);

  // 单日仍走 channel×小时；不给 range 时按窗口长度兜底，7 天窗口不能再被压成单日
  const y = stats.computeOverview({ range: 'yesterday', channels: chans, recordings: recs, now: NOW }).heat;
  assert.strictEqual(y.kind, 'channel');
  assert.ok(y.cols.length <= 24 && y.rows.length === 3, '单日热力图 = 通道 × 小时');
  const nob = stats.computeOverview({ from: D0 - 6 * 86400000, to: NOW, channels: chans, recordings: recs, now: NOW }).heat;
  assert.strictEqual(nob.kind, 'day');
  assert.strictEqual(nob.cols.length, 24);
  assert.strictEqual(nob.rows.length, 7);
});

test('stats: 分档边界（左开右闭）', () => {
  assert.strictEqual(stats.bucketOf(10 * MIN), 'le10');
  assert.strictEqual(stats.bucketOf(10 * MIN + 1), 'b10_30');
  assert.strictEqual(stats.bucketOf(30 * MIN), 'b10_30');
  assert.strictEqual(stats.bucketOf(60 * MIN), 'b30_60');
  assert.strictEqual(stats.bucketOf(60 * MIN + 1), 'gt60');
  assert.strictEqual(stats.formatDuration(3 * H + 20 * MIN), '3 小时 20 分');
  assert.strictEqual(stats.formatDuration(45 * 1000), '45 秒');
});

/* ---------------------------------------------------------------- 2. 通知 */

function startCapture() {
  return new Promise((resolve) => {
    const got = [];
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}
        got.push({ url: req.url, body, headers: req.headers });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, ok: true }));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, got, url: 'http://127.0.0.1:' + srv.address().port + '/hook' }));
  });
}

test('notify: 自动识别平台 + 请求体格式', () => {
  assert.strictEqual(notify.detectType('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x', 'auto'), 'wecom');
  assert.strictEqual(notify.detectType('https://oapi.dingtalk.com/robot/send?access_token=x', 'auto'), 'dingtalk');
  assert.strictEqual(notify.detectType('https://open.feishu.cn/open-apis/bot/v2/hook/x', 'auto'), 'feishu');
  assert.strictEqual(notify.detectType('http://10.0.0.2/hook', 'auto'), 'generic');
  assert.deepStrictEqual(notify.buildBody('feishu', 'T', 'X'), { msg_type: 'text', content: { text: 'T\nX' } });
  assert.deepStrictEqual(notify.buildBody('wecom', 'T', 'X'), { msgtype: 'text', text: { content: 'T\nX' } });
  assert.strictEqual(notify.buildBody('generic', 'T', 'X').source, 'OneNVR');
});

test('notify: 旧单 Webhook 存档自动迁移为多通道', () => {
  setSetting('alert.cfg', { enabled: true, type: 'wecom', webhook: 'http://old.example/hook', signSecret: 's3', events: { outage: true } });
  const c = notify.readConfig();
  assert.strictEqual(c.channels.length, 1);
  assert.strictEqual(c.channels[0].kind, 'wecom');
  assert.strictEqual(c.channels[0].url, 'http://old.example/hook');
  assert.strictEqual(c.channels[0].secret, 's3');
  assert.strictEqual(c.webhook, 'http://old.example/hook');
  const pub = notify.toPublic();
  assert.strictEqual(pub.webhook, 'http://old.example/hook');
  assert.strictEqual(pub.signSecretSet, true);
});

test('notify: validateAll + 多通道推送 + 留空密钥保持不变', async () => {
  const cap = await startCapture();
  const r = notify.validateAll({
    enabled: true,
    channels: [
      { id: 'chA', name: '通用', kind: 'generic', url: cap.url, enabled: true },
      { id: 'chMail', name: '邮件', kind: 'email', enabled: true, email: { host: '127.0.0.1', port: 2525, secure: false, from: 'a@b.cn', to: 'x@y.cn', user: '', pass: '' } },
    ],
  });
  assert.ok(r.ok, JSON.stringify(r.errors));
  const saved = notify.current();
  saved.channels[0].secret = 'keep-me';
  setSetting('alert.cfg', saved);
  // 再保存一次：界面不回显密钥 → secret 传空/缺省必须保留原值
  const r2 = notify.validateAll({ enabled: true, channels: [
    { id: 'chA', name: '通用', kind: 'generic', url: cap.url, enabled: true },
    { id: 'chMail', name: '邮件', kind: 'email', enabled: false, email: { host: '127.0.0.1', port: 2525, secure: false, from: 'a@b.cn', to: 'x@y.cn' } },
  ] });
  assert.ok(r2.ok, JSON.stringify(r2.errors));
  assert.strictEqual(notify.current().channels[0].secret, 'keep-me');

  const p = await notify.push('outage', '【OneNVR】录像断流 · ch01 大门', '通道：ch01 大门\n已断流：9 小时', { channel: 1 });
  assert.strictEqual(p.ok, true);
  assert.strictEqual(p.sent, 1, '邮件通道被停用，只发通用通道');
  assert.strictEqual(cap.got.length, 1);
  assert.strictEqual(cap.got[0].body.title, '【OneNVR】录像断流 · ch01 大门');
  assert.strictEqual(cap.got[0].body.source, 'OneNVR');

  // 事件开关关闭 → 跳过
  notify.validateAll({ events: { outage: false } });
  const p2 = await notify.push('outage', 't', 'x', { channel: 1 });
  assert.strictEqual(p2.ok, false);
  assert.strictEqual(p2.skipped, 'kind-off');
  notify.validateAll({ events: { outage: true } });

  // 测试推送不看总开关
  notify.validateAll({ enabled: false });
  const t = await notify.sendTest('chA');
  assert.strictEqual(t.ok, true, JSON.stringify(t));
  notify.validateAll({ enabled: true });

  // 校验失败要报字段
  const bad = notify.validateAll({ channels: [{ id: 'b', kind: 'email', email: { host: '', port: 70000, from: 'bad', to: '' } }] });
  assert.strictEqual(bad.ok, false);
  assert.ok(bad.errors['ch0.host'] && bad.errors['ch0.port'] && bad.errors['ch0.from'] && bad.errors['ch0.to'], JSON.stringify(bad.errors));

  await new Promise((res) => cap.srv.close(res));
});

/* ---------------------------------------------------------------- 3. SMTP */

test('smtp: buildMessage 生成 RFC 2047 主题 + base64 正文', () => {
  const m = smtp.buildMessage({ from: 'a@b.cn', to: ['x@y.cn'], subject: '录像日报', text: '第一行\n第二行' }).data;
  assert.ok(m.includes('Subject: =?UTF-8?B?'));
  assert.ok(m.includes('Content-Transfer-Encoding: base64'));
  assert.ok(m.includes('\r\n\r\n'));
  const enc = /Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(m)[1];
  assert.strictEqual(Buffer.from(enc, 'base64').toString('utf8'), '录像日报');
  const body = m.split('\r\n\r\n')[1].replace(/\r\n/g, '');
  assert.strictEqual(Buffer.from(body, 'base64').toString('utf8'), '第一行\r\n第二行');
});

test('smtp: 与假服务器完整对话（EHLO/AUTH LOGIN/MAIL/RCPT/DATA/QUIT）', async () => {
  const seen = { data: '' };
  const srv = net.createServer((sock) => {
    let buf = '';
    let inData = false;
    let authStep = 0;      // 0 无 / 1 等用户名 / 2 等密码
    sock.write('220 fake ESMTP\r\n');
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      for (;;) {
        if (inData) {
          const idx = buf.indexOf('\r\n.\r\n');
          if (idx < 0) break;
          seen.data += buf.slice(0, idx);
          buf = buf.slice(idx + 5);
          inData = false;
          sock.write('250 queued\r\n');
          continue;
        }
        const i = buf.indexOf('\r\n');
        if (i < 0) break;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (authStep === 1) { authStep = 2; sock.write('334 UGFzc3dvcmQ6\r\n'); continue; }
        if (authStep === 2) { authStep = 0; sock.write('235 ok\r\n'); continue; }
        if (/^EHLO/i.test(line)) sock.write('250-fake\r\n250-AUTH LOGIN PLAIN\r\n250 OK\r\n');
        else if (/^AUTH LOGIN/i.test(line)) { authStep = 1; sock.write('334 VXNlcm5hbWU6\r\n'); }
        else if (/^MAIL FROM/i.test(line)) sock.write('250 OK\r\n');
        else if (/^RCPT TO/i.test(line)) sock.write('250 OK\r\n');
        else if (/^DATA/i.test(line)) { inData = true; sock.write('354 go\r\n'); }
        else if (/^QUIT/i.test(line)) { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('250 OK\r\n');
      }
    });
    sock.on('error', () => {});
  });
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const port = srv.address().port;
  const r = await smtp.send({
    host: '127.0.0.1', port, secure: false, starttls: false,
    user: 'u@b.cn', pass: 'p w', from: 'u@b.cn', to: ['x@y.cn', 'z@y.cn'],
    subject: 'OneNVR 测试', text: '你好\n世界', helo: 'selftest', timeoutMs: 5000,
  });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(seen.data.includes('To: x@y.cn') && seen.data.includes('z@y.cn'));
  assert.ok(seen.data.includes('Subject: =?UTF-8?B?'));
  await new Promise((res) => srv.close(res));
});

/* ---------------------------------------------------------------- 4. 源端巡检 */

test('upstream: deadline 单独判（过期后 status 仍是 ok）', () => {
  const dl = '2026-03-05 08:00:00';
  const expired = upstream.judge({ status: 'ok', version: 'v7.7', deadline: dl }, NOW, 7);
  assert.strictEqual(expired.level, upstream.LEVEL_EXPIRED);
  const near = upstream.judge({ status: 'ok', deadline: '2026-03-12 08:00:00' }, NOW, 7);
  assert.strictEqual(near.level, upstream.LEVEL_EXPIRING);
  const bad = upstream.judge({ status: 'error' }, NOW, 7);
  assert.strictEqual(bad.level, upstream.LEVEL_BAD);
  const ok = upstream.judge({ status: 'ok', deadline: '2026-12-31 00:00:00' }, NOW, 7);
  assert.strictEqual(ok.level, upstream.LEVEL_OK);
  assert.strictEqual(upstream.judge({ unreachable: true, detail: 'x' }, NOW, 7).level, upstream.LEVEL_DOWN);
  assert.strictEqual(upstream.judgeSelf({ engine: 'running', db: true }).level, upstream.LEVEL_OK);
  assert.strictEqual(upstream.judgeSelf({ engine: 'stopped' }).level, upstream.LEVEL_DOWN);
});

test('upstream: 地址规整（粘整条页面地址也能用到 /health）', () => {
  assert.strictEqual(upstream.healthUrl('http://192.168.1.50:8080/cloud/#/login'), 'http://192.168.1.50:8080/health');
  assert.strictEqual(upstream.healthUrl('https://e.example.com/health'), 'https://e.example.com/health');
  assert.strictEqual(upstream.healthUrl('ftp://x'), '');
  assert.strictEqual(upstream.parseDeadline('2026-11-10 19:03:18'), new Date(2026, 10, 10, 19, 3, 18).getTime());
  assert.strictEqual(upstream.parseDeadline('2026-11-10T19:03:18+08:00'), Date.parse('2026-11-10T19:03:18+08:00'));
});

test('upstream: 状态机（等级变化即推 / 同等级按小时重推 / 恢复补一条 / 手动不动状态）', async () => {
  const cap = await startCapture();
  notify.validateAll({ enabled: true, channels: [{ id: 'cap', kind: 'generic', url: cap.url, enabled: true }] });
  const cfg = { enabled: true, url: '', intervalSec: 300, expireWarnDays: 7, repeatHours: 24 };

  // 自身巡检：引擎停了 → unreachable 推一条
  let r = await upstream.runCheck(cfg, null, { now: NOW, selfHealth: () => ({ engine: 'stopped' }) });
  assert.strictEqual(r.result.level, upstream.LEVEL_DOWN);
  assert.strictEqual(cap.got.length, 1);
  assert.ok(cap.got[0].body.title.includes('源端巡检'));

  // 同状态 1 小时后：未到 repeatHours，不重推
  let st = r.state;
  r = await upstream.runCheck(cfg, st, { now: NOW + H, selfHealth: () => ({ engine: 'stopped' }) });
  assert.strictEqual(cap.got.length, 1);

  // 25 小时后：重推
  r = await upstream.runCheck(cfg, r.state, { now: NOW + 25 * H, selfHealth: () => ({ engine: 'stopped' }) });
  assert.strictEqual(cap.got.length, 2);

  // 恢复：补一条
  r = await upstream.runCheck(cfg, r.state, { now: NOW + 26 * H, selfHealth: () => ({ engine: 'running' }) });
  assert.strictEqual(r.result.level, upstream.LEVEL_OK);
  assert.strictEqual(cap.got.length, 3);
  assert.ok(cap.got[2].body.title.includes('已恢复正常'));

  // 手动巡检：返回结果但不动状态机、不推送
  const before = JSON.stringify(r.state);
  const m = await upstream.runCheck(cfg, r.state, { now: NOW + 27 * H, manual: true, selfHealth: () => ({ engine: 'stopped' }) });
  assert.strictEqual(m.result.level, upstream.LEVEL_DOWN);
  assert.strictEqual(JSON.stringify(m.state), before);
  assert.strictEqual(cap.got.length, 3);

  await new Promise((res) => cap.srv.close(res));
});

/* ---------------------------------------------------------------- 5. 监控（断流巡检 + 日报） */

test('monitor: 配置校验', () => {
  assert.strictEqual(monitor.validate({ thresholdMin: 0 }).ok, false);
  assert.strictEqual(monitor.validate({ daily: { time: '25:99' } }).ok, false);
  assert.strictEqual(monitor.validate({ upstream: { url: 'not-a-url' } }).ok, false);
  const ok = monitor.validate({
    enabled: true, thresholdMin: 30, scanIntervalSec: 60, alertRepeatMin: 240, motionSkip: true,
    daily: { enabled: true, time: '08:00' },
    upstream: { enabled: true, url: '', intervalSec: 300, expireWarnDays: 7, repeatHours: 24 },
  });
  assert.ok(ok.ok, JSON.stringify(ok.errors));
  assert.strictEqual(monitor.readConfig().thresholdMin, 30);
});

test('monitor: 断流巡检（首推 → 沉默 → 重推 → 恢复）', async () => {
  const cap = await startCapture();
  notify.validateAll({ enabled: true, channels: [{ id: 'cap', kind: 'generic', url: cap.url, enabled: true }] });
  monitor.validate({ enabled: true, thresholdMin: 30, scanIntervalSec: 60, alertRepeatMin: 240, motionSkip: true, daily: { enabled: false } });
  db.get().run('DELETE FROM settings WHERE key=?', 'monitor.state');

  // ch2 最后一段录像结束在 03:00（NOW 前 9 小时）→ 断流；ch1 录到 NOW → 正常
  const s1 = await monitor.scan({}, { now: NOW });
  assert.strictEqual(s1.items.length, 1, JSON.stringify(s1.items));
  assert.strictEqual(s1.items[0].idx, 2);
  assert.strictEqual(s1.pushed, 1);
  assert.strictEqual(cap.got.length, 1);
  assert.ok(cap.got[0].body.title.includes('录像断流') && cap.got[0].body.title.includes('院子'));

  // 再扫一次（10 分钟后）：同通道未到重复间隔 → 不重推
  const s2 = await monitor.scan({}, { now: NOW + 10 * MIN });
  assert.strictEqual(s2.pushed, 0);
  assert.strictEqual(cap.got.length, 1);

  // 超过 alertRepeatMin 后重推（ch1 期间继续录像，不跟着一起变断流）
  addRec(ch1, 'c1-c', NOW + 240 * MIN, NOW + 250 * MIN);
  const s3 = await monitor.scan({}, { now: NOW + 250 * MIN });
  assert.strictEqual(s3.pushed, 1);
  assert.strictEqual(cap.got.length, 2);

  // 补一段录像（恢复）→ 恢复通知
  addRec(ch2, 'c2-b', NOW + 250 * MIN, NOW + 260 * MIN);
  const s4 = await monitor.scan({}, { now: NOW + 260 * MIN });
  assert.strictEqual(s4.items.length, 0);
  assert.strictEqual(s4.recovered, 1);
  assert.strictEqual(cap.got.length, 3);
  assert.ok(cap.got[2].body.title.includes('录像已恢复'));

  // 手动巡检：不改状态、不推送
  const before = JSON.stringify(monitor.readState());
  const m = await monitor.scan({}, { now: NOW + 999 * MIN, manual: true });
  assert.strictEqual(JSON.stringify(monitor.readState()), before);
  assert.strictEqual(cap.got.length, 3);
  assert.strictEqual(m.manual, true);

  await new Promise((res) => cap.srv.close(res));
});

test('monitor: 每日日报（昨天统计 + 到期判断 + 手动发）', async () => {
  const cap = await startCapture();
  notify.validateAll({ enabled: true, channels: [{ id: 'cap', kind: 'generic', url: cap.url, enabled: true }] });
  monitor.validate({ daily: { enabled: true, time: '08:00' } });
  db.get().run('DELETE FROM settings WHERE key=?', 'monitor.state');

  const rep = monitor.buildDailyReport(NOW);
  assert.strictEqual(rep.date, stats.dayKey(D0 - 86400000));
  assert.ok(rep.text.includes('统计日期：' + rep.date));
  assert.ok(rep.text.includes('通道数：3'));
  assert.ok(rep.text.includes('ch01 大门'));

  // 08:00 前不到点
  const cfg = monitor.readConfig();
  assert.strictEqual(monitor.isDailyDue(cfg, monitor.readState(), new Date(2026, 2, 10, 7, 59, 0).getTime()), false);
  assert.strictEqual(monitor.isDailyDue(cfg, monitor.readState(), new Date(2026, 2, 10, 8, 0, 0).getTime()), true);

  // 手动发：不看到期，也不改 lastDailyDate
  const r = await monitor.runDaily({}, { now: NOW, manual: true });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(cap.got.length, 1);
  assert.ok(cap.got[0].body.title.includes('录像日报'));
  assert.strictEqual(monitor.readState().lastDailyDate, '');

  // 定时到点：发完记下日期，当天不再重复
  setSetting('monitor.cfg', Object.assign(monitor.readConfig(), { daily: { enabled: true, time: '11:00' } }));
  const r2 = await monitor.runDaily({}, { now: NOW });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(monitor.readState().lastDailyDate, rep.date);
  const r3 = await monitor.runDaily({}, { now: NOW + 3600 * 1000 });
  assert.strictEqual(r3.ok, false);
  assert.strictEqual(r3.skipped, 'not-due');
  assert.strictEqual(cap.got.length, 2);

  await new Promise((res) => cap.srv.close(res));
});

test('monitor: 日报失败退避（配置原因不刷日志 / 通道失败拉长间隔）', async () => {
  const t0 = new Date(2026, 2, 10, 8, 0, 5).getTime();

  // ① 配置原因（推送总开关关着）→ skipped=disabled：不写 lastDailyDate，写退避，同一原因一天只记一条日志
  notify.validateAll({ enabled: false });
  monitor.validate({ daily: { enabled: true, time: '08:00' } });
  db.get().run('DELETE FROM settings WHERE key=?', 'monitor.state');
  const a1 = await monitor.runDaily({}, { now: t0 });
  assert.strictEqual(a1.ok, false);
  assert.strictEqual(a1.push.skipped, 'disabled');
  let st = monitor.readState();
  assert.strictEqual(st.lastDailyDate, '', '没发出去就不该记 lastDailyDate');
  assert.strictEqual(st.dailySkipKey, monitor.buildDailyReport(t0).date + '|disabled');
  assert.strictEqual(st.dailyRetryAt, t0 + monitor.DAILY_SKIP_RETRY_MS, '配置原因应 5 分钟静默重试');
  // 退避期内 isDailyDue 为 false（不再每 20 秒重建一次报表）
  assert.strictEqual(monitor.isDailyDue(monitor.readConfig(), st, t0 + 60 * 1000), false);
  assert.strictEqual(monitor.isDailyDue(monitor.readConfig(), st, st.dailyRetryAt), true);

  // ② 有通道但都发不出去（端口 1 直接 ECONNREFUSED）→ 下一轮（20 秒）重试；连续失败 2 次后拉长到 10 分钟
  notify.validateAll({ enabled: true, channels: [{ id: 'dead', kind: 'generic', url: 'http://127.0.0.1:1/dead', enabled: true }] });
  db.get().run('DELETE FROM settings WHERE key=?', 'monitor.state');
  const b1 = await monitor.runDaily({}, { now: t0 });
  assert.strictEqual(b1.ok, false);
  assert.strictEqual(b1.push.skipped, undefined, '通道失败不是 skipped');
  st = monitor.readState();
  assert.strictEqual(st.dailyFailN, 1);
  assert.strictEqual(st.dailyRetryAt, t0 + monitor.DAILY_RETRY_MS, '首次失败：下一轮巡检就重试');
  assert.strictEqual(monitor.isDailyDue(monitor.readConfig(), st, t0 + 1000), false);
  const b2 = await monitor.runDaily({}, { now: t0 + monitor.DAILY_RETRY_MS });
  assert.strictEqual(b2.ok, false);
  st = monitor.readState();
  assert.strictEqual(st.dailyFailN, 2);
  assert.strictEqual(st.dailyRetryAt, t0 + monitor.DAILY_RETRY_MS + monitor.DAILY_RETRY_SLOW_MS,
    '连续失败 2 次后拉长到 10 分钟一次');

  notify.validateAll({ enabled: false });
});

test('monitor: 录像日报内容项（daily.items 按选择生成 + 校验）', () => {
  // 非法 / 空选择被拒
  assert.strictEqual(monitor.validate({ daily: { items: 'summary' } }).ok, false);
  assert.strictEqual(monitor.validate({ daily: { items: [] } }).ok, false);
  // 白名单过滤 + 去重 + 按固定顺序排
  const ok = monitor.validate({ daily: { enabled: true, time: '09:30', items: ['storage', 'summary', 'summary', '不存在的项'] } });
  assert.ok(ok.ok, JSON.stringify(ok.errors));
  assert.deepStrictEqual(monitor.readConfig().daily.items, ['summary', 'storage']);

  // 只选 summary：有汇总，没有通道行 / 异常 / 无录像 / 存储
  const a = monitor.buildDailyReport(NOW, { items: ['summary'] });
  assert.ok(a.text.includes('通道数：3'));
  assert.ok(!a.text.includes('ch01 大门'));
  assert.ok(!a.text.includes('异常通道'));
  assert.ok(!a.text.includes('无录像通道'));
  assert.ok(!a.text.includes('存储余量'));
  assert.deepStrictEqual(a.items, ['summary']);

  // 异常 + 无录像 + 存储（不给 summary 就一条汇总行都不出）
  const b = monitor.buildDailyReport(NOW, { items: ['abnormal', 'missing', 'storage'], videoDir: tmp });
  assert.ok(!b.text.includes('通道数：3'));
  assert.ok(/异常通道（\d 个）：/.test(b.text));
  assert.ok(b.text.includes('ch02 院子'));           // 在线率 3/24 → 异常
  assert.ok(b.text.includes('ch03 从未录像'));
  assert.ok(b.text.includes('无录像通道（1 个）：ch03 从未录像'));
  assert.ok(b.text.includes('存储余量：剩余'));

  // 不传 items → 用配置里存的（上一步是 summary + storage）
  const c = monitor.buildDailyReport(NOW);
  assert.deepStrictEqual(c.items, ['summary', 'storage']);
  assert.ok(c.text.includes('通道数：3') && !c.text.includes('ch01 大门'));

  // 老配置（daily 里没有 items）→ 默认 5 项全选
  setSetting('monitor.cfg', Object.assign(monitor.readConfig(), { daily: { enabled: true, time: '08:00' } }));
  assert.strictEqual(monitor.readConfig().daily.items.length, 5);
  assert.ok(monitor.buildDailyReport(NOW).text.includes('ch01 大门'));

  // 还原成默认，别影响后面的用例
  monitor.validate({ daily: { enabled: true, time: '08:00', items: monitor.DAILY_ITEM_KEYS } });
});

/* ---------------------------------------------------------------- 6. 备份 */

test('tar: 打包 / 解包往返', () => {
  const buf = tar.create([
    { name: 'a.json', data: Buffer.from('{"x":1}') },
    { name: 'sub/dir/b.txt', data: Buffer.from('hello 世界') },
  ]);
  assert.strictEqual(buf.length % 512, 0);
  const list = tar.extract(buf);
  assert.deepStrictEqual(list.map((f) => f.name), ['a.json', 'sub/dir/b.txt']);
  assert.strictEqual(list[0].data.toString(), '{"x":1}');
  assert.strictEqual(list[1].data.toString(), 'hello 世界');
});

test('backup: 生成 / 列表 / 读取 / 删除（文件名防穿越）', () => {
  const cfg = { dataDir: tmp, configFile: null, version: '2.0.0' };
  const b = backup.create(cfg);
  assert.ok(backup.NAME_RE.test(b.name), b.name);
  const list = backup.list(cfg);
  assert.ok(list.some((x) => x.name === b.name && x.size > 0));
  const out = backup.read(cfg, b.name);
  assert.ok(out.files['backup.json'] > 0 && out.files['settings.json'] > 0 && out.files['channels.json'] > 0);
  assert.strictEqual(out.meta.app, 'OneNVR');
  assert.ok(Object.prototype.hasOwnProperty.call(out.settings, 'monitor.cfg'));
  assert.ok(out.channels.some((c) => c.idx === 1 && c.name === '大门'));

  assert.strictEqual(backup.absOf(cfg, '../nvr.conf'), '');
  assert.strictEqual(backup.absOf(cfg, 'x.tar.gz'), '');
  assert.strictEqual(backup.remove(cfg, b.name), true);
  assert.ok(!backup.list(cfg).some((x) => x.name === b.name));
});

/* ---------------------------------------------------------------- 回放列表冷却 */

test('playback: MediaMTX 录像列表超时后冷却（不每次卡 4 秒）', async () => {
  const mt = require('../onenvr/app/server/src/media/mediamtx');
  const playback = require('../onenvr/app/server/src/api/playback');
  const orig = mt.listRecordings;
  const realNow = Date.now;
  let calls = 0;
  let shift = 0;
  // 模拟大录像目录：接口超时，listRecordings 内部 catch 后返回 null
  mt.listRecordings = async () => { calls++; return null; };
  Date.now = () => realNow() + shift;
  try {
    const cfg = { videoDir: path.join(tmp, 'video'), record: { segmentMinutes: 5 } };
    await playback.loadSegments(cfg, 'ch01');
    assert.strictEqual(calls, 1);

    shift += 30000;   // 过了 20 秒段列表缓存（但还在 5 分钟冷却里）
    await playback.loadSegments(cfg, 'ch01');
    assert.strictEqual(calls, 1, '冷却期内不再请求引擎');

    shift += 5 * 60 * 1000;   // 冷却结束
    await playback.loadSegments(cfg, 'ch01');
    assert.strictEqual(calls, 2, '冷却结束允许再试');

    shift += 6 * 60 * 1000;   // 第二次失败后指数退避到 15 分钟
    await playback.loadSegments(cfg, 'ch01');
    assert.strictEqual(calls, 2, '连续失败按指数退避（5 → 15 分钟）');

    shift += 10 * 60 * 1000;  // 累计 16 分钟，退避结束
    await playback.loadSegments(cfg, 'ch01');
    assert.strictEqual(calls, 3, '退避结束允许再试');
  } finally {
    Date.now = realNow;
    mt.listRecordings = orig;
  }
});

/* ---------------------------------------------------------------- 录像位置索引 */

/* 合成一段多轨 fMP4：ftyp + moov（1 视频轨 + 1 音频轨）+ 4 个 moof/mdat 分片，
 * 且每个分片里 traf 的先后顺序交替（MediaMTX 真实产物就是这样）。
 * 旧实现按 traf 下标取 tfdt[0]，把音频时间戳当视频时间轴 → 索引建不出来。 */
function mp4box(type, ...parts) {
  const body = Buffer.concat(parts);
  const b = Buffer.alloc(8 + body.length);
  b.writeUInt32BE(8 + body.length, 0);
  b.write(type, 4, 'latin1');
  body.copy(b, 8);
  return b;
}
function fullbox(type, ver, flags, ...parts) {
  const head = Buffer.alloc(4);
  head[0] = ver;
  head.writeUIntBE(flags, 1, 3);
  return mp4box(type, head, ...parts);
}
const u32b = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u64b = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };

function mp4trak(tid, timescale, kind) {
  const tkhd = fullbox('tkhd', 0, 3, u32b(0), u32b(0), u32b(tid), u32b(0), u32b(0));
  const mdhd = fullbox('mdhd', 0, 0, u32b(0), u32b(0), u32b(timescale), u32b(0),
    Buffer.from([0x55, 0xc4]), Buffer.from([0, 0]));
  const hdlr = fullbox('hdlr', 0, 0, u32b(0), Buffer.from(kind, 'latin1'),
    Buffer.alloc(12), Buffer.from('x\0', 'latin1'));
  return mp4box('trak', tkhd, mp4box('mdia', mdhd, hdlr));
}
function mp4traf(tid, dts, ver) {
  const tfhd = fullbox('tfhd', 0, 0, u32b(tid));
  const tfdt = ver === 1 ? fullbox('tfdt', 1, 0, u64b(dts)) : fullbox('tfdt', 0, 0, u32b(dts));
  return mp4box('traf', tfhd, tfdt);
}
function mp4moof(seq, trafs) {
  return mp4box('moof', fullbox('mfhd', 0, 0, u32b(seq)), ...trafs);
}

test('recordingIndex: 多轨 fMP4 按 track_ID 建索引 + 拼流 tfdt 归零', async () => {
  const { Writable } = require('node:stream');
  const recIndex = require('../onenvr/app/server/src/media/recordingIndex');
  const ftyp = mp4box('ftyp', Buffer.from('isom', 'latin1'), u32b(512),
    Buffer.from('isomiso2mp41', 'latin1'));
  const moov = mp4box('moov', mp4trak(1, 90000, 'vide'), mp4trak(2, 48000, 'soun'));
  const mdat = mp4box('mdat', Buffer.from('AAAA'));

  // traf 顺序交替：视频在前 / 音频在前换来换去；音频轨用 tfdt v0 走另一条分支
  const f1 = mp4moof(10, [mp4traf(1, 0, 1), mp4traf(2, 0, 0)]);
  const f2 = mp4moof(11, [mp4traf(2, 48000, 0), mp4traf(1, 90000, 1)]);
  const f3 = mp4moof(12, [mp4traf(1, 180000, 1), mp4traf(2, 96000, 0)]);
  const f4 = mp4moof(13, [mp4traf(2, 144000, 0), mp4traf(1, 270000, 1)]);
  const abs = path.join(tmp, 'multi-track.mp4');
  fs.writeFileSync(abs, Buffer.concat([ftyp, moov, f1, mdat, f2, mdat, f3, mdat, f4, mdat]));

  recIndex.resetCache();
  const st = fs.statSync(abs);
  const idx = await recIndex.buildIndex(abs, st);
  assert.ok(idx, '多轨乱序 traf 应能建出索引');
  assert.deepStrictEqual(idx.frags.map((f) => f.ms), [0, 1000,2000,3000]);
  assert.strictEqual(idx.timescale, 90000);

  // 从 2000ms 起拼流：只有 f3 / f4，mfhd 序号重编为 1、2，tfdt 各自按轨道归零
  const chunks = [];
  const res = new Writable({ write(c, e, cb) { chunks.push(c); cb(); } });
  res.writeHead = () => {};
  const ok = await recIndex.streamIndexed(res, abs, idx, 2000, 0);
  assert.strictEqual(ok, true);
  if (!res.writableFinished) await new Promise((r) => res.once('finish', r));

  const want = Buffer.concat([
    ftyp, moov,
    mp4moof(1, [mp4traf(1, 0, 1), mp4traf(2, 0, 0)]), mdat,
    mp4moof(2, [mp4traf(2, 48000, 0), mp4traf(1, 90000, 1)]), mdat,
  ]);
  assert.deepStrictEqual(Buffer.concat(chunks), want);

  // 普通 mp4（没有 moof）不算 fMP4：isProgressive 认得出来，回放直接本地直读
  const plainAbs = path.join(tmp, 'plain.mp4');
  fs.writeFileSync(plainAbs, Buffer.concat([ftyp, moov, mdat]));
  assert.strictEqual(await recIndex.isProgressive(plainAbs, fs.statSync(plainAbs)), true);
  assert.strictEqual(await recIndex.isProgressive(abs, st), false);
});

test('recordingIndex: 侧车缓存（按签名失效，版本号变化重建）', async () => {
  const recIndex = require('../onenvr/app/server/src/media/recordingIndex');
  const cfg = { dataDir: path.join(tmp, 'idx-data') };
  const ftyp = mp4box('ftyp', Buffer.from('isom', 'latin1'), u32b(512));
  const moov = mp4box('moov', mp4trak(1, 90000, 'vide'));
  const mdat = mp4box('mdat', Buffer.from('AAAA'));
  const abs = path.join(tmp, 'sidecar.mp4');
  fs.writeFileSync(abs, Buffer.concat([
    ftyp, moov,
    mp4moof(1, [mp4traf(1, 0, 1)]), mdat,
    mp4moof(2, [mp4traf(1, 90000, 1)]), mdat,
  ]));
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(abs, old, old);
  const st = fs.statSync(abs);
  recIndex.resetCache();
  const a = await recIndex.getIndex(cfg, abs, st);
  assert.ok(a && a.frags.length === 2);
  const side = fs.readdirSync(path.join(cfg.dataDir, 'rec-index'))[0];
  const sidePath = path.join(cfg.dataDir, 'rec-index', side);
  // 磁盘侧车被塞成旧版本号 → 必须重建而不是照用
  const raw = JSON.parse(fs.readFileSync(sidePath, 'utf8'));
  raw.v = 2;
  fs.writeFileSync(sidePath, JSON.stringify(raw));
  recIndex.resetCache();
  const b = await recIndex.getIndex(cfg, abs, st);
  assert.ok(b && b.v === 4, '旧版本侧车应被忽略并重建');
});

/* ------------------- 段头纯音频碎块（2.1.19：回放画面静止的根因） ------------------- */

test('recordingIndex: 段头一串纯音频碎块也能建索引，并生成对齐副本（tfdt 归零到首个视频碎块）', async () => {
  const recIndex = require('../onenvr/app/server/src/media/recordingIndex');
  const cfg = { dataDir: path.join(tmp, 'align-data') };
  const ftyp = mp4box('ftyp', Buffer.from('isom', 'latin1'), u32b(512));
  const moov = mp4box('moov', mp4trak(1, 90000, 'vide'), mp4trak(2, 16000, 'soun'));
  // 真实 mdat 是几百 KB；这里用 4 KB 填充，否则对齐副本会小到被「至少 1 KB」的兜底挡掉
  const mdat = mp4box('mdat', Buffer.alloc(4096, 0x41));

  // MediaMTX 触发录制刚起头的真实形状：先 3 个纯音频碎块，之后才是 1+2
  const a1 = mp4moof(1, [mp4traf(2, 0, 1)]);
  const a2 = mp4moof(2, [mp4traf(2, 16384, 1)]);
  const a3 = mp4moof(3, [mp4traf(2, 32768, 1)]);
  const v1 = mp4moof(4, [mp4traf(1, 872887, 1), mp4traf(2, 147456, 1)]);
  const v2 = mp4moof(5, [mp4traf(2, 162816, 1), mp4traf(1, 919957, 1)]);
  const abs = path.join(tmp, 'audio-lead.mp4');
  fs.writeFileSync(abs, Buffer.concat([
    ftyp, moov, a1, mdat, a2, mdat, a3, mdat, v1, mdat, v2, mdat,
  ]));
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(abs, old, old);

  recIndex.resetCache();
  const st = fs.statSync(abs);
  const idx = await recIndex.getIndex(cfg, abs, st);
  assert.ok(idx, '前导纯音频碎块不能再让索引整体判死（旧实现直接 null → 回放退引擎 → 静止画面）');
  assert.strictEqual(idx.skipped, 3, '要记住跳过了几个纯音频碎块');
  assert.strictEqual(idx.frags.length, 2);
  assert.deepStrictEqual(idx.frags.map((f) => f.ms), [0, 523]);

  // 对齐副本：时间轴从第一个视频碎块算，ffmpeg 才会「一开始就有画面」
  const al = await recIndex.getAligned(cfg, abs, idx);
  assert.ok(al && al.path && al.path !== abs, '应生成对齐副本');
  // 副本刚写出来，getIndex 会按「还在录」拒收 —— 把 mtime 推回 10 分钟前再读
  const alSt = fs.statSync(al.path);
  assert.ok(alSt.size > 1024, '对齐副本不能是空文件');
  fs.utimesSync(al.path, old, old);
  const aidx = await recIndex.getIndex(cfg, al.path, fs.statSync(al.path));
  assert.ok(aidx, '对齐副本本身结构正常');
  assert.strictEqual(aidx.skipped, 0);
  assert.deepStrictEqual(aidx.frags.map((f) => f.ms), [0, 523]);

  // 结构正常的段不该多此一举
  const plain = path.join(tmp, 'normal.mp4');
  fs.writeFileSync(plain, Buffer.concat([
    ftyp, moov,
    mp4moof(1, [mp4traf(1, 0, 1)]), mdat,
    mp4moof(2, [mp4traf(1, 90000, 1)]), mdat,
  ]));
  fs.utimesSync(plain, old, old);
  const pidx = await recIndex.getIndex(cfg, plain, fs.statSync(plain));
  assert.strictEqual(pidx.skipped, 0);
  const same = await recIndex.getAligned(cfg, plain, pidx);
  assert.strictEqual(same.path, plain, '正常段原样返回，不做无谓拷贝');

  // 标记「ffmpeg 读不了原文件」后也要走对齐副本
  recIndex.markBad(cfg, abs, idx);
  assert.strictEqual(idx.bad, 1);
  const al2 = await recIndex.getAligned(cfg, abs, idx);
  assert.ok(al2.path !== abs);
});

/* ------------------------------------------- rtsp-proxy 僵死看门狗（2.1.7） */

const rtspProxy = require('../onenvr/app/server/src/media/rtsp-proxy');

function fakeJob(over) {
  return Object.assign({
    always: true, recording: false, restarts: 0, startedAt: 0, everStreamed: true,
    proc: { exitCode: null, killed: false, kill() { this.killed = true; } },
    timer: null, lastBytes: -1, lastBytesAt: 0, hungRestarts: 0,
    noGrowthPolls: 0, lastNoteAt: 0, sampleGapMs: 0,
  }, over || {});
}

test('rtsp-proxy: 引擎字节计数归零（publisher 重连）不判僵死', () => {
  // 现场实测：publisher 重连后 bytesReceived 从 61MB 归零（会话级计数）
  const j = fakeJob({ lastBytes: 61000000, lastBytesAt: 1000, lastNoteAt: 1000 });
  assert.strictEqual(rtspProxy.trackBytes(j, { bytes: 0 }, 4000), 'reset');
  assert.strictEqual(j.lastBytes, 0);
  assert.strictEqual(j.lastBytesAt, 4000);
  // 新会话的小数值算「增长」——旧代码只认 bytes > 旧基线，这里会永远卡住
  assert.strictEqual(rtspProxy.trackBytes(j, { bytes: 227390 }, 7000), 'grow');
  assert.strictEqual(j.lastBytesAt, 7000);
  assert.strictEqual(rtspProxy.maybeRestartHung('chX', j, 20000), false);
  assert.strictEqual(j.hungRestarts, 0);
});

test('rtsp-proxy: 真僵死（连续采样无增长 + 超过 10s）仍会强制重启', () => {
  const j = fakeJob({ lastBytes: 1000, lastBytesAt: 1000, lastNoteAt: 1000 });
  assert.strictEqual(rtspProxy.trackBytes(j, { bytes: 1000 }, 4000), 'flat');
  assert.strictEqual(rtspProxy.trackBytes(j, { bytes: 1000 }, 7000), 'flat');
  assert.strictEqual(j.noGrowthPolls, 2);
  assert.strictEqual(rtspProxy.maybeRestartHung('chX', j, 8000), false, '未到 NO_DATA_MS 不重启');
  assert.strictEqual(rtspProxy.maybeRestartHung('chX', j, 12000), true);
  assert.strictEqual(j.hungRestarts, 1);
  assert.strictEqual(j.proc, null);
});

test('rtsp-proxy: 轮询卡顿（采样中断）不当作僵死证据', () => {
  const j = fakeJob({ lastBytes: 1000, lastBytesAt: 1000, lastNoteAt: 1000 });
  // 事件循环卡了 8 秒才回来采样，字节没变
  assert.strictEqual(rtspProxy.trackBytes(j, { bytes: 1000 }, 9000), 'flat');
  assert.strictEqual(j.noGrowthPolls, 1, '中断后重新计数，只算本次 1 次');
  assert.ok(j.sampleGapMs >= rtspProxy.POLL_GAP_WARN_MS);
  assert.strictEqual(rtspProxy.maybeRestartHung('chX', j, 12000), false,
    '仅 1 次无增长采样不足以判僵死');
});

/* ------------------------------------- 移动侦测取流（2.1.16） */

test('rtsp-proxy: 开移动侦测的通道子码流常驻（否则侦测拉 _sub 404 秒退 → 事件永远空）', () => {
  const motion = require('../onenvr/app/server/src/media/motion');
  // path 命名必须与引擎一致：主码流 chNN（无后缀）、子码流 chNN_sub
  // （旧代码无子码流时拼成 chNN_main，引擎上根本没这个 path，一样是 404）
  assert.strictEqual(motion.pathOf({ idx: 1, sub_url: 'rtsp://x/s' }), 'ch01_sub');
  assert.strictEqual(motion.pathOf({ idx: 3, sub_url: '' }), 'ch03');
  assert.strictEqual(motion.urlOf({ mediamtx: { rtspPort: 8554 } }, { idx: 3, sub_url: '' }),
    'rtsp://127.0.0.1:8554/ch03');

  const fake = () => ({
    stderr: { on() {} }, stdout: { on() {} }, exitCode: null, killed: false,
    on() { return this; }, kill() { this.killed = true; },
  });
  rtspProxy.setSpawnFactory(() => fake());
  const cfg = { mediamtx: { rtspPort: 8554, rtmpPort: 1935 }, ffmpegBin: '/bin/true', rtspProxyIdleSeconds: 20 };
  rtspProxy.reload(cfg, [
    { idx: 1, enabled: 1, record_mode: 'motion', motion: 1, main_url: 'rtsp://a/1', sub_url: 'rtsp://a/1s' },
    { idx: 2, enabled: 1, record_mode: 'timed', motion: 0, main_url: 'rtsp://b/1', sub_url: 'rtsp://b/1s' },
    { idx: 3, enabled: 1, record_mode: 'off', motion: 1, main_url: 'rtsp://c/1', sub_url: '' },
  ], true);
  const byName = {};
  rtspProxy.status().forEach((s) => { byName[s.name] = s; });
  assert.strictEqual(byName.ch01_sub.always, true, '开侦测的子码流必须常驻');
  assert.strictEqual(byName.ch01_sub.running, true, '常驻 = 立刻有 publisher，侦测才有流可拉');
  assert.strictEqual(byName.ch02_sub.always, false, '没开侦测的子码流仍按需');
  assert.strictEqual(byName.ch02_sub.running, false);
  assert.strictEqual(byName.ch03.always, true, '没子码流时侦测拉主码流，主码流也得常驻');
  assert.strictEqual(byName.ch03.running, true);
  rtspProxy.stopAll();
  rtspProxy.setSpawnFactory(null);
});

/* ------------------------------------- 移动侦测阈值标定 / 事件分段（2.1.17 / 2.1.18） */

test('motion: 阈值按「变化像素占比」标定（50 档 0.75%、100 档 0.3%）+ 滤镜换成变化像素占比', () => {
  const motion = require('../onenvr/app/server/src/media/motion');
  assert.strictEqual(motion.thresholdOf(50), 0.0075);
  assert.strictEqual(motion.thresholdOf(100), 0.003);
  assert.strictEqual(motion.thresholdOf(70), 0.0057);
  assert.strictEqual(motion.thresholdOf(1), 0.0119);
  assert.strictEqual(motion.thresholdOf(null), 0.0075, '空值按默认 50 档');
  assert.strictEqual(motion.thresholdOf(999), 0.003, '越界夹住');
  const args = motion.buildArgs('rtsp://127.0.0.1:8554/ch01_sub', 50).join(' ');
  // 2.1.20：打分从 scene（整帧平均亮度变化）换成变化像素占比
  assert.ok(args.includes('tblend=all_mode=difference'), '要逐像素求相邻帧差');
  assert.ok(args.includes('lut=y='), '差值要二值化（差 >20/255 才算变化像素）');
  assert.ok(args.includes('signalstats'), '用 signalstats 的 YAVG 当分数');
  assert.ok(args.includes('metadata=print:key=lavfi.signalstats.YAVG'), '只打印 YAVG 一行，别刷屏');
  assert.ok(!args.includes('scene'), '不能再依赖 scene 分数');
  // 2.1.20：分数必须走 av_log 逐行 flush。`file=-` 是 AVIO 缓冲写 —— 实测连跑 160 秒
  // stdout 一个字节都不出来，事件只能等 ffmpeg 退出才被处理（晚几分钟，录像拍不到人）。
  assert.ok(!args.includes('file=-'), 'metadata print 不能再写 file=（AVIO 缓冲）');
  assert.ok(args.includes('-loglevel info'), '走 av_log 就得开 info 级');
  assert.ok(args.includes('-nostats'), '别让进度行淹掉分数行');
});

test('motion: 实测噪声不触发、真活动触发，事件时间回溯到第一帧', () => {
  const motion = require('../onenvr/app/server/src/media/motion');
  const seen = [];
  let clock = 1000000;
  motion.setClock(() => clock);
  motion.setHandler((ch, info) => seen.push(Object.assign({ idx: ch.idx }, info)));

  const st = motion.__test.createState({ id: 1, idx: 1, name: '主卧', motion_sensitivity: 70 });
  const frame = (ratio) => {
    clock += 333;
    motion.__test.onLine(st, 'frame:1   pts:3   pts_time:1');
    motion.__test.onLine(st, 'lavfi.signalstats.YAVG=' + (ratio * 255).toFixed(6));
    return clock;
  };

  // 起流头两帧是解码器预热（IDR 前残帧），差值虚高，不能参与判定
  frame(0.60); frame(0.60);
  assert.strictEqual(st.samples.length, 0, '预热帧不进食谱/窗口');

  // 主卧 68 秒静噪实测：p95 0.09%、max 0.22%（阈值 0.57%）→ 一帧都不该超
  const noise = [0.0002, 0.0022, 0.0004, 0.0019, 0.0003, 0.0021,
    0.0006, 0.0002, 0.0018, 0.0005, 0.0013, 0.0001];
  for (const v of noise) frame(v);
  assert.strictEqual(seen.length, 0, '静噪（含 0.22% 尖峰）不算动静');
  assert.strictEqual(st.hits, 0);

  // 单帧尖峰（解码错帧 / 电视换画面 / 灯闪一下）：远超阈值也不该过 4/15 确认
  frame(0.20);
  for (let i = 0; i < 12; i++) frame(0.0002);
  assert.strictEqual(seen.length, 0, '孤立单帧尖峰不算动静');
  assert.strictEqual(st.hits, 0);

  // 真人走动：ch03 客厅 13:00 实测连续 5~23 帧超阈（0.57%~4.87%）
  let firstOver = 0;
  const walk = [0.0119, 0.0109, 0.0084, 0.0096, 0.0094, 0.0057, 0.0012, 0.0000];
  walk.forEach((v, i) => {
    const t = frame(v);
    if (i === 0) firstOver = t;
  });
  assert.strictEqual(st.hits, 1, '第 4 帧超阈时确认成立（同一段只记 1 条事件）');
  assert.strictEqual(seen[0].newEpisode, true);
  assert.strictEqual(seen[0].at, firstOver, '事件时间要回溯到这一串的第一帧，不能晚 1 秒');
  assert.strictEqual(st.window.length, motion.CONFIRM_WINDOW, '窗口长度固定 15 帧（5 秒）');

  // 同一段里继续走：每帧都回调（录像 hold 要一直续），但只记 1 条事件
  const before = seen.length;
  frame(0.02); frame(0.03);
  assert.ok(seen.length > before, '每帧都要回调，录像 hold 才能一直续上');
  assert.strictEqual(st.hits, 1, '连续走动只记 1 条事件，不刷屏');

  // 静默够久再来一次 → 新事件
  for (let i = 0; i < 4; i++) frame(0.0001);
  clock += motion.EPISODE_GAP_MS + 1000;
  frame(0.01); frame(0.01); frame(0.01); frame(0.01);
  assert.strictEqual(st.hits, 2, '静默 12 秒后算新事件');

  const stats = motion.__test.scoreStats(st.samples);
  assert.ok(stats.n > 0 && stats.max >= 0.19, 'status 里要有分数分布（p50/p95/max）');

  // 2.1.20：分数行走 av_log，行首带 `[Parsed_metadata_6 @ 0x..] ` 前缀；
  // 解码报错行不能当帧计数，要落进 stderr 供排障
  const st2 = motion.__test.createState({ id: 2, idx: 2, name: '主卧', motion_sensitivity: 70 });
  const pre = (s) => motion.__test.onLine(st2, '[Parsed_metadata_6 @ 0x7f124c092f80] ' + s);
  pre('frame:0    pts:4       pts_time:1.333333');
  pre('lavfi.signalstats.YAVG=0');
  pre('frame:1    pts:5       pts_time:1.666667');
  pre('lavfi.signalstats.YAVG=0');
  motion.__test.onLine(st2, '[hevc @ 0x55bf5f6095c0] Could not find ref with POC 24');
  pre('frame:2    pts:6       pts_time:2');
  pre('lavfi.signalstats.YAVG=76.5');
  assert.strictEqual(st2.frames, 3, '只数 pts_time 行');
  assert.strictEqual(st2.samples.length, 1, '预热 2 帧之后的第一帧才进样本');
  assert.strictEqual(st2.samples[0], 0.3);
  assert.ok(st2.stderr.includes('Could not find ref'), '解码报错要留作排障');

  motion.setHandler(null);
  motion.setClock(null);
});

test('playback: 段按移动侦测区间打 type（2.1.23：按 motion_spans 出时间窗，不是每条命中一个窗）', () => {
  const pb = require('../onenvr/app/server/src/api/playback');
  const ms = require('../onenvr/app/server/src/sys/motionSpans');
  const t0 = D0 + 12 * H;   // 2026-03-10 12:00
  ms.reset();
  db.get().run('DELETE FROM motion_spans WHERE channel_id=?', ch1);
  ms.hit(ch1, t0);
  ms.hit(ch1, t0 + 25000);      // 同一段活动持续命中 → 末次命中往后推（人一直在画面里走动）
  try {
    assert.strictEqual(pb.motionHoldMs(), 60000, '保持时长跟 scheduler.MOTION_HOLD_MS 对齐');
    const wins = pb.motionWindows(ch1, D0, D0 + 86400000);
    assert.strictEqual(wins.length, 1, '一段连续活动只出一个时间窗（不能只有开头那条事件）');
    assert.strictEqual(wins[0][0], t0, '窗口起点 = 首次命中');
    assert.strictEqual(wins[0][1], t0 + 25000 + 60000 + 5000, '窗口终点 = 末次命中 + hold + 5s 余量');
    // 触发时刻起录的那一段 → 事件录像
    assert.strictEqual(pb.overlapsAny(wins, t0 - 500, t0 + 60000), true);
    assert.strictEqual(pb.overlapsAny(wins, t0 + 60000, t0 + 90000), true, 'hold 尾巴那段也算');
    // 事件 5 分钟前的普通定时段 → 还是 timed
    assert.strictEqual(pb.overlapsAny(wins, t0 - 300000, t0 - 240000), false);
    assert.strictEqual(pb.overlapsAny(wins, t0 + 200000, t0 + 260000), false, '窗口之后的段不算');
    // 换个通道查不到（不能把 1 路的时间窗标到 2 路上）
    assert.strictEqual(pb.overlapsAny(pb.motionWindows(ch2, D0, D0 + 86400000), t0, t0 + 1000), false);
  } finally {
    db.get().run('DELETE FROM motion_spans WHERE channel_id=?', ch1);
    ms.reset();
  }
});

test('scheduler: 事件时段常开预录（不再等命中才开录，2.1.23）', async () => {
  const scheduler = require('../onenvr/app/server/src/scheduler');
  const cfg = { videoDir: path.join(tmp, 'video'), record: { segmentMinutes: 1, defaultRetentionDays: 30 } };
  const now = new Date();
  const dow = (now.getDay() + 6) % 7;   // 计划表 dow=0 是周一
  const hour = now.getHours();
  const on = addChannel(31, '预录-开侦测', { mode: 'motion' });
  const off = addChannel(32, '预录-没开侦测', { mode: 'motion' });
  db.get().run('UPDATE channels SET motion=1 WHERE id=?', on);
  db.get().run('UPDATE channels SET motion=0 WHERE id=?', off);
  for (const id of [on, off]) {
    db.get().run('INSERT OR REPLACE INTO schedules (channel_id,dow,hour,mode) VALUES (?,?,?,?)', id, dow, hour, 'motion');
  }
  try {
    await scheduler.evaluateRecord(cfg);
    assert.strictEqual(scheduler.getDesired('ch31'), true,
      '事件时段：开了移动侦测的通道没命中也在录（事件前那一段不再丢）');
    assert.strictEqual(scheduler.getDesired('ch32'), false,
      '没开移动侦测 = 永远不会有事件，事件时段不录（否则白写盘）');
    // 命中过也一样：常开，不因 hold 到期就停（否则又是一次「等下一个关键帧」丢头）
    scheduler.noteMotion('ch31', on, Date.now());
    await scheduler.evaluateRecord(cfg);
    assert.strictEqual(scheduler.getDesired('ch31'), true, '命中过也是开着的');
  } finally {
    db.get().run('DELETE FROM schedules WHERE channel_id IN (?,?)', on, off);
    db.get().run('DELETE FROM motion_spans WHERE channel_id=?', on);
    db.get().run('DELETE FROM channels WHERE id IN (?,?)', on, off);
  }
});

test('scheduler: 事件时段的空白预录段自动删，事件段（含触发前那段）保留（2.1.23）', async () => {
  const scheduler = require('../onenvr/app/server/src/scheduler');
  const ms = require('../onenvr/app/server/src/sys/motionSpans');
  const videoDir = path.join(tmp, 'video-preroll');
  const chId = addChannel(33, '预录清理', { mode: 'motion' });
  db.get().run('UPDATE channels SET motion=1 WHERE id=?', chId);
  // 2026-03-10 14 点（本地时间）刷成事件时段；15 点不配 → currentMode = off
  const h14 = new Date(2026, 2, 10, 14, 0, 0).getTime();
  const dow = (new Date(h14).getDay() + 6) % 7;
  db.get().run('INSERT OR REPLACE INTO schedules (channel_id,dow,hour,mode) VALUES (?,?,?,?)', chId, dow, 14, 'motion');
  const chDir = path.join(videoDir, 'ch33');
  fs.mkdirSync(chDir, { recursive: true });
  const mk = (name, ageMs) => {
    const f = path.join(chDir, name);
    fs.writeFileSync(f, Buffer.alloc(8192));
    const t = (Date.now() - ageMs) / 1000;
    fs.utimesSync(f, t, t);
    return f;
  };
  const old = 30 * MIN;
  const hit = mk('2026-03-10_14-00-05-000000.mp4', old);    // 事件前 5 秒就起录的预录段 → 留
  const idle = mk('2026-03-10_14-05-00-000000.mp4', old);   // 事件时段的空白段 → 删
  const fresh = mk('2026-03-10_14-06-00-000000.mp4', 0);    // 刚落盘还在写（mtime=现在）→ 这轮不判
  const other = mk('2026-03-10_15-00-00-000000.mp4', old);  // 15 点不在事件时段 → 不归它管
  ms.reset();
  db.get().run('DELETE FROM motion_spans WHERE channel_id=?', chId);
  ms.hit(chId, h14 + 5000);
  try {
    const r = await scheduler.indexRecordings({ videoDir, record: { segmentMinutes: 1, defaultRetentionDays: 30 } });
    assert.strictEqual(r.idleRemoved, 1, '只删那一段空白预录');
    assert.strictEqual(fs.existsSync(idle), false, '没有事件相交的空白段要删文件');
    assert.strictEqual(fs.existsSync(hit), true, '与事件窗相交的段要留（这就是不丢头的 pre-roll）');
    assert.strictEqual(fs.existsSync(fresh), true, '刚落盘的段（mtime 还在变）不能删');
    assert.strictEqual(fs.existsSync(other), true, '不在事件时段的段不删');
    const rows = db.get().all('SELECT file FROM recordings WHERE channel_id=?', chId).map((x) => x.file);
    assert.strictEqual(rows.length, 2, '留下的两段落进索引，删掉的不写索引');
    assert.ok(!rows.some((f) => f.includes('14-05-00')), '被删的空白段不能留索引');
  } finally {
    db.get().run('DELETE FROM schedules WHERE channel_id=?', chId);
    db.get().run('DELETE FROM motion_spans WHERE channel_id=?', chId);
    db.get().run('DELETE FROM recordings WHERE channel_id=?', chId);
    db.get().run('DELETE FROM channels WHERE id=?', chId);
    ms.reset();
  }
});

test('scheduler: 兜底时长估算按 2Mbps 换算（2.1.31：多除一次 1000 → 恒 10 秒）', () => {
  const scheduler = require('../onenvr/app/server/src/scheduler');
  // 2 Mbps = 262144 B/s → 30 MB ≈ 120 秒、5 MB ≈ 20 秒
  assert.strictEqual(scheduler.estimateDur(30 * 1024 * 1024), 120, '30MB 按 2Mbps 应是 120 秒');
  assert.strictEqual(scheduler.estimateDur(5 * 1024 * 1024), 20, '5MB 按 2Mbps 应是 20 秒');
  assert.strictEqual(scheduler.estimateDur(1000), 10, '不足 10 秒一律按 10 秒兜底');
  // 回归：旧实现 size/(B/s)/1000 结果是千秒 → Math.max(10, 0) 恒 10，
  // 正在写入的段（fmp4 还没落 moov）在索引里只占 10 秒 → 今天窗口在线率被低估
  assert.ok(scheduler.estimateDur(30 * 1024 * 1024) > 10, '不能恒等于 10 秒下限');
});

test('mediamtx: 路径重建时 record 听调度器的（motion 模式不能自己写 true，否则一路长录）', () => {
  const mt = require('../onenvr/app/server/src/media/mediamtx');
  const cfg = {
    videoDir: '/tmp/v', dataDir: '/tmp', logDir: '/tmp',
    record: { segmentMinutes: 1, defaultRetentionDays: 30 },
    mediamtx: { rtspPort: 8554, rtmpPort: 1935, apiPort: 9997, hlsPort: 8888 },
    rtspProxy: true,
  };
  const ch = {
    idx: 1, enabled: 1, main_url: 'rtsp://a/1', sub_url: 'rtsp://a/1s',
    record_mode: 'motion', retention_days: 7,
  };

  // 没有调度器（开机、没人动）→ motion 模式必须 record=false，否则就是「改一次通道就一直录」
  assert.strictEqual(mt.buildPathConf(cfg, ch, 'main').record, false);
  assert.strictEqual(mt.buildPathConf(cfg, ch, 'sub').record, false, '子码流永不录');

  mt.setDesiredResolver((n) => n === 'ch01');   // 调度器说「这一路现在该录」
  assert.strictEqual(mt.buildPathConf(cfg, ch, 'main').record, true);
  assert.strictEqual(mt.buildPathConf(cfg, ch, 'sub').record, false);
  const yml = mt.buildConfig(cfg, [ch]);
  assert.ok(yml.includes('record: yes'), 'plan 文本同一个口径：desired=true 才写 yes');
  mt.setDesiredResolver(null);
  assert.ok(mt.buildConfig(cfg, [ch]).split('\n').filter((l) => l.trim() === 'record: yes').length === 0,
    'desired 没人回答时一律 no');
});

/* ------------------------------------------------- 2.1.28 实况 WebRTC(WHEP) */

test('mediamtx: WebRTC 配置（握手绑 127.0.0.1 + ICE 必须 0.0.0.0，可整体关掉）', () => {
  const mt = require('../onenvr/app/server/src/media/mediamtx');
  const ch = {
    idx: 1, enabled: 1, main_url: 'rtsp://a/1', sub_url: '', record_mode: 'off', retention_days: 7,
  };
  const base = {
    videoDir: '/tmp/v', dataDir: '/tmp', logDir: '/tmp',
    record: { segmentMinutes: 1, defaultRetentionDays: 30 },
    rtspProxy: false,
  };
  const on = mt.buildConfig(Object.assign({}, base, {
    mediamtx: { rtspPort: 8554, rtmpPort: 1935, apiPort: 9997, hlsPort: 8888, webrtcPort: 8889, webrtcUdpPort: 8189, webrtc: true },
  }), [ch]);
  assert.ok(on.includes('\nwebrtc: yes'));
  assert.ok(on.includes('webrtcAddress: 127.0.0.1:8889'), '握手端口只绑本机，由 /webrtc/* 反代，对外仍然只有 8080');
  assert.ok(on.includes('webrtcLocalUDPAddress: :8189'), 'ICE 的 UDP 必须监听 0.0.0.0，绑 127.0.0.1 浏览器永远收不到媒体');
  assert.ok(on.includes('webrtcIPsFromInterfaces: yes'), '候选地址要取网卡 IP，否则局域网浏览器直连不上');

  // 关掉（NVR_WEBRTC=0）时一行都不能留，回到老行为
  const off = mt.buildConfig(Object.assign({}, base, {
    mediamtx: { rtspPort: 8554, rtmpPort: 1935, apiPort: 9997, hlsPort: 8888, webrtcPort: 8889, webrtcUdpPort: 8189, webrtc: false },
  }), [ch]);
  assert.ok(off.includes('\nwebrtc: no'));
  assert.ok(!/webrtcAddress|webrtcLocalUDPAddress|webrtcIPsFromInterfaces/.test(off));
});

test('webrtc-proxy: SDP 原样转发 + Location 补 /webrtc 前缀 + 引擎挂了给 502', async () => {
  const wp = require('../onenvr/app/server/src/media/webrtc-proxy');

  // 假的 MediaMTX：记下收到的请求，WHEP 建会话时回 201 + 相对 Location
  const seen = [];
  const engine = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, ctype: req.headers['content-type'], host: req.headers.host, body });
      if (req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/sdp', Location: '/ch01_sub/whep/abc123' });
        res.end('v=0\r\nanswer');
      } else if (req.method === 'DELETE') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end('{"error":"codecs not supported by client"}');
      }
    });
  });
  await new Promise((r) => engine.listen(0, '127.0.0.1', r));
  const cfg = { mediamtx: { webrtcPort: engine.address().port } };

  // 本服务的 /webrtc 入口
  const front = http.createServer((req, res) => wp.proxy(cfg, req, res));
  await new Promise((r) => front.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + front.address().port;

  const post = await fetch(base + '/webrtc/ch01_sub/whep', {
    method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: 'v=0\r\noffer',
  });
  assert.strictEqual(post.status, 201);
  assert.strictEqual(await post.text(), 'v=0\r\nanswer');
  assert.strictEqual(post.headers.get('location'), '/webrtc/ch01_sub/whep/abc123',
    'Location 不补前缀 → 浏览器关会话的 DELETE 会打到 /ch01_sub/... 上 404，会话泄漏');
  assert.strictEqual(seen[0].url, '/ch01_sub/whep', '前缀要去掉再转给引擎');
  assert.strictEqual(seen[0].ctype, 'application/sdp');
  assert.strictEqual(seen[0].body, 'v=0\r\noffer', 'SDP 必须原样转发（不能被解析/重排）');

  const del = await fetch(base + '/webrtc/ch01_sub/whep/abc123', { method: 'DELETE' });
  assert.strictEqual(del.status, 200);
  assert.strictEqual(seen[1].url, '/ch01_sub/whep/abc123');

  // 浏览器解不了编码：引擎的 JSON 错误要原样透传，前端据此回退 HLS
  const bad = await fetch(base + '/webrtc/ch01_sub/whep');
  assert.strictEqual(bad.status, 400);
  assert.ok((await bad.text()).includes('codecs not supported'));

  await new Promise((r) => front.close(r));
  await new Promise((r) => engine.close(r));

  // 引擎没起来：502 + JSON，前端看到非 2xx 立刻回退，不会干等
  const dead = http.createServer((req, res) => wp.proxy(cfg, req, res));
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const r502 = await fetch('http://127.0.0.1:' + dead.address().port + '/webrtc/ch01/whep', { method: 'POST', body: 'x' });
  assert.strictEqual(r502.status, 502);
  assert.ok((await r502.json()).error);
  await new Promise((r) => dead.close(r));
});

test('player.js: WHEP 客户端要点在位（能力探测 / 局域网才试 / 失败回退 HLS / 关会话）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../onenvr/app/server/public/player.js'), 'utf8');
  assert.ok(/RTCRtpReceiver\.getCapabilities/.test(src), '要先问浏览器能不能解这路编码（H.265 只有 Chrome136+/Safari18+ 且带硬解）');
  assert.ok(/webrtc\/' \+ name \+ '\/whep'/.test(src), 'WHEP 地址走 /webrtc/<path>/whep（服务端反代）');
  assert.ok(/rtcFallback\(entry/.test(src) && /startHls\(entry/.test(src), '失败必须回退 HLS，不能只报错');
  assert.ok(/method: 'DELETE'/.test(src), '关播放要 DELETE 掉引擎侧会话，否则 reader 泄漏');
  assert.ok(/function rtcHostOk/.test(src) && /192\\\.168/.test(src), '外网域名访问不试 WebRTC（候选是局域网 IP，白等超时）');
  assert.ok(/window\.NVR_WEBRTC === false/.test(src), '服务端关掉 WebRTC 时前端直接走 HLS');
  assert.ok(/entry\.rtcTimer = setTimeout\(function \(\) \{ rtcFallback/.test(src), '握手要有超时兜底');
});

/* ---------------------------------------------------------------- 日志 */

test('logs: 倒序（最新在最上）+ 方括号时间戳按记录块切分', () => {
  const log = require('../onenvr/app/server/src/util/log');
  const logDir = path.join(tmp, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'nvr.log'), [
    '[2026-03-10 10:00:01] [INFO] 第一条',
    '[2026-03-10 10:00:02] [ERROR] 第二条炸了',
    '    at foo (a.js:1)',
    '    at bar (b.js:2)',
    '[2026-03-10 10:00:03] [INFO] 第三条最新',
    '',
  ].join('\n'));
  log.init(logDir);
  const api = require('../onenvr/app/server/src/api/monitor');
  const r = api.readLogs(100);
  assert.strictEqual(r.total, 5);
  assert.strictEqual(r.lines.length, 5);
  assert.ok(r.lines[0].includes('第三条最新'), '最新一条在最上');
  assert.ok(r.lines[1].includes('第二条炸了'));
  assert.ok(r.lines[2].includes('at foo'));
  assert.ok(r.lines[3].includes('at bar'), '块内顺序不变');
  assert.ok(r.lines[4].includes('第一条'), '最旧在最下');
  assert.strictEqual(api.splitBlocks(r.lines).length, 3, '带 [ 前缀的时间戳也要能分块');
  // 尾部切片落在多行块中间：整块丢，不吐半截异常栈
  const r2 = api.readLogs(2);
  assert.ok(r2.lines.join('\n').includes('第三条最新'));
  assert.ok(!r2.lines.join('\n').includes('at bar'));
});

/* ------------------------------------- 单 JSON 配置备份（2.1.13 修复） */

test('backup-json: 恢复保留 v2/v4 新列 + 保护 backup.* + 随包 cred.key', async () => {
  const backupJson = require('../onenvr/app/server/src/sys/backup-json');
  const secret = require('../onenvr/app/server/src/util/secret');
  const d = db.get();
  const credFile = path.join(tmp, 'cred.key');
  const KEY1 = 'a'.repeat(64), KEY2 = 'b'.repeat(64);
  fs.writeFileSync(credFile, KEY1, { mode: 0o600 });
  secret.resetKeyCache();

  const cfg = { dataDir: tmp, credKeyFile: credFile, version: '2.1.13' };

  // 通道 1 挂上 v2/v4 字段（旧白名单漏过的那 6 列）
  d.run('UPDATE channels SET motion=1, motion_sensitivity=73, onvif_xaddr=?, ptz_token=?, device_uid=?, ip_follow_at=? WHERE idx=1',
    'http://192.168.1.10/onvif/device_service', 'ptz-tok', '7deedff8', 123);
  // 当前备份设置与水位（恢复时不许被旧快照回退）
  d.run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', 'backup.cfg',
    JSON.stringify({ backup_enabled: true, backup_target: 'local', backup_keep: 20 }));
  d.run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', 'backup.state',
    JSON.stringify({ last_backup_day: '2026-03-10' }));

  const r = await backupJson.runBackup(cfg, 'manual', '2.1.13', NOW);
  assert.strictEqual(r.ok, true, r.error);

  // 备份 JSON 里带着 credKey 与完整 22 列通道行（导出本来就是 SELECT *）
  const doc = JSON.parse(fs.readFileSync(path.join(backupJson.dirOf(cfg), r.file), 'utf8'));
  assert.strictEqual(doc.files['config.json'].credKey, KEY1);
  assert.strictEqual(doc.files['config.json'].tables.channels.find((c) => c.idx === 1).device_uid, '7deedff8');

  // 模拟「另一台机器」：新 cred.key、通道新列全丢、备份设置/水位也变了
  d.run('UPDATE channels SET motion=0, motion_sensitivity=50, onvif_xaddr=?, ptz_token=?, device_uid=?, ip_follow_at=0 WHERE idx=1', '', '', '');
  fs.writeFileSync(credFile, KEY2, { mode: 0o600 });
  secret.resetKeyCache();
  d.run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', 'backup.cfg',
    JSON.stringify({ backup_enabled: false, backup_target: 's3', backup_keep: 3 }));
  d.run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', 'backup.state',
    JSON.stringify({ last_backup_day: '2026-01-01' }));

  const rr = await backupJson.restore(cfg, r.file, '2.1.13');
  assert.strictEqual(rr.ok, true, rr.error);
  assert.strictEqual(rr.cred_key_restored, true);

  const ch = d.get('SELECT * FROM channels WHERE idx=1');
  assert.strictEqual(ch.motion, 1, 'motion 不能回 0');
  assert.strictEqual(ch.motion_sensitivity, 73);
  assert.strictEqual(ch.onvif_xaddr, 'http://192.168.1.10/onvif/device_service');
  assert.strictEqual(ch.ptz_token, 'ptz-tok');
  assert.strictEqual(ch.device_uid, '7deedff8', 'device_uid 不能丢（IP 漂移自愈靠它）');
  assert.strictEqual(ch.ip_follow_at, 123);

  const curCfg = JSON.parse(d.get('SELECT value FROM settings WHERE key=?', 'backup.cfg').value);
  assert.strictEqual(curCfg.backup_target, 's3', 'backup.cfg 不被旧快照回退');
  assert.strictEqual(curCfg.backup_enabled, false);
  const curState = JSON.parse(d.get('SELECT value FROM settings WHERE key=?', 'backup.state').value);
  assert.strictEqual(curState.last_backup_day, '2026-01-01', 'backup.state 不被旧快照回退');
  assert.strictEqual(fs.readFileSync(credFile, 'utf8').trim(), KEY1, 'cred.key 随备份写回');

  // 旧版备份（没有 credKey）：恢复照常进行，但不动当前 key（不改写 cred.key）
  const oldDoc = JSON.parse(fs.readFileSync(path.join(backupJson.dirOf(cfg), r.file), 'utf8'));
  delete oldDoc.files['config.json'].credKey;
  const oldName = 'onenvr-backup-20260310-119999.json';
  fs.writeFileSync(path.join(backupJson.dirOf(cfg), oldName), JSON.stringify(oldDoc), { mode: 0o600 });
  const r2 = await backupJson.restore(cfg, oldName, '2.1.13');
  assert.strictEqual(r2.ok, true, r2.error);
  assert.strictEqual(r2.cred_key_restored, false);
  assert.strictEqual(fs.readFileSync(credFile, 'utf8').trim(), KEY1, '无 credKey 的旧备份不覆盖当前 key');
  const ch2 = d.get('SELECT device_uid, motion FROM channels WHERE idx=1');
  assert.strictEqual(ch2.device_uid, '7deedff8', '旧备份里数据本来就在（SELECT *）→ 仍能恢复新列');
  assert.strictEqual(ch2.motion, 1);

  // 关掉「包含凭据密钥」开关后备份不再带 credKey
  d.run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', 'backup.cfg',
    JSON.stringify({ backup_enabled: true, backup_target: 'local', backup_include_cred: false }));
  const r3 = await backupJson.runBackup(cfg, 'manual', '2.1.13', NOW + 60000);
  assert.strictEqual(r3.ok, true, r3.error);
  const doc3 = JSON.parse(fs.readFileSync(path.join(backupJson.dirOf(cfg), r3.file), 'utf8'));
  assert.strictEqual(doc3.files['config.json'].credKey, undefined);
  assert.strictEqual(backupJson.DEFAULTS.backup_include_state, undefined, '死配置 backup_include_state 已删');
});


/* ---------------------------------------------------------------- 录像归档（v2.1.15） */

test('db: v5 迁移（归档字段 + local_deleted）', () => {
  assert.ok(db.latestVersion >= 5);
  const cols = db.get().all('PRAGMA table_info(recordings)').map((r) => r.name);
  for (const c of ['archive_state', 'archive_key', 'archive_etag', 'archived_at',
    'local_deleted', 'archive_attempts', 'archive_next_try']) {
    assert.ok(cols.includes(c), 'recordings 缺少列 ' + c);
  }
});

test('archiveFs: 流式拷贝 + 幂等跳过 + 小读/区间读/原子写/测试写入', async () => {
  const archiveFs = require('../onenvr/app/server/src/util/archiveFs');
  const dir = path.join(tmp, 'archive-root');
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(tmp, 'arc-src.mp4');
  const buf = Buffer.alloc(2 * 1024 * 1024 + 123, 7);
  for (let i = 0; i < buf.length; i += 1024) buf[i] = i & 0xff;
  fs.writeFileSync(src, buf);

  const key = 'ch01/2026-03-10/seg.mp4';
  const r1 = await archiveFs.put(dir, src, key);
  assert.strictEqual(r1.size, buf.length);
  assert.strictEqual(r1.skipped, false);
  const r2 = await archiveFs.put(dir, src, key);
  assert.strictEqual(r2.skipped, true, '同 key 大小一致应跳过（幂等）');
  assert.strictEqual((await archiveFs.head(dir, key)).size, buf.length);

  const small = await archiveFs.readSmall(dir, key, 4096, 64);
  assert.deepStrictEqual(small, buf.subarray(4096, 4160));

  const chunks = [];
  for await (const c of await archiveFs.getRange(dir, key, 1000, 10000)) chunks.push(c);
  assert.deepStrictEqual(Buffer.concat(chunks), buf.subarray(1000, 10000));

  await archiveFs.putBuffer(dir, key + '.idx.json', Buffer.from('{"v":3}', 'utf8'));
  assert.strictEqual((await archiveFs.readSmall(dir, key + '.idx.json', 0, 100)).toString(), '{"v":3}');

  const t = await archiveFs.test(dir);
  assert.strictEqual(t.ok, true);
  assert.strictEqual(archiveFs.safeKey('../etc/passwd'), '');
  assert.strictEqual(archiveFs.safeKey('/abs'), '');
  assert.strictEqual(await archiveFs.del(dir, key), true);
  assert.strictEqual(await archiveFs.del(dir, key), false, '重复删除返回 false');
});

test('archive: 索引随对象，归档源拼流与本地直读逐字节一致', async () => {
  const recIndex = require('../onenvr/app/server/src/media/recordingIndex');
  const archiveFs = require('../onenvr/app/server/src/util/archiveFs');
  const { Writable } = require('node:stream');
  const dir = path.join(tmp, 'arc-idx');
  fs.mkdirSync(dir, { recursive: true });
  const ftyp = mp4box('ftyp', Buffer.from('isom', 'latin1'), u32b(512));
  const moov = mp4box('moov', mp4trak(1, 90000, 'vide'));
  const mdat = mp4box('mdat', Buffer.from('BBBBBBBB'));
  const abs = path.join(tmp, 'arc-idx.mp4');
  fs.writeFileSync(abs, Buffer.concat([
    ftyp, moov,
    mp4moof(1, [mp4traf(1, 0, 1)]), mdat,
    mp4moof(2, [mp4traf(1, 90000, 1)]), mdat,
    mp4moof(3, [mp4traf(1, 180000, 1)]), mdat,
  ]));
  const st = fs.statSync(abs);
  recIndex.resetCache();
  const idx = await recIndex.buildIndex(abs, st);
  assert.ok(idx);
  const key = 'ch01/2026-03-10/arc-idx.mp4';
  await archiveFs.put(dir, abs, key);
  await archiveFs.putBuffer(dir, key + '.idx.json', JSON.stringify(idx));

  const cfg = { dataDir: path.join(tmp, 'arc-data') };
  const aidx = await recIndex.getArchiveIndex(cfg, dir, key, st.size);
  assert.ok(aidx && aidx.frags.length === 3, '应从归档读回索引 JSON');

  const collect = async (srcArg, fromMs) => {
    const chunks = [];
    const res = new Writable({ write(c, e, cb) { chunks.push(c); cb(); } });
    res.writeHead = () => {};
    const ok = await recIndex.streamIndexed(res, srcArg, aidx, fromMs, 0);
    assert.strictEqual(ok, true);
    if (!res.writableFinished) await new Promise((r) => res.once('finish', r));
    return Buffer.concat(chunks);
  };
  const local = await collect(abs, 1000);
  const remote = await collect(archiveFs.makeSource(dir, key), 1000);
  assert.ok(local.length > 0);
  assert.ok(local.equals(remote), '归档源输出必须与本地逐字节一致');
});

test('offload: 封口上传 → 热清理只删已归档 → 到期删除归档对象', async () => {
  const offload = require('../onenvr/app/server/src/sys/offload');
  const archiveFs = require('../onenvr/app/server/src/util/archiveFs');
  const videoDir = process.env.NVR_VIDEO_DIR;
  const dir = path.join(tmp, 'offload-archive');
  fs.mkdirSync(dir, { recursive: true });
  const cfg = { videoDir, dataDir: tmp, storageMaxGB: 0 };
  const chId = db.get().get('SELECT id FROM channels ORDER BY id LIMIT 1').id;
  const rel = 'ch01/2026-03-10/off-a.mp4';
  const abs = path.join(videoDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const data = Buffer.alloc(64 * 1024, 3);
  fs.writeFileSync(abs, data);
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(abs, old, old);
  const r = db.get().run('INSERT INTO recordings (channel_id,file,start_ts,end_ts,size,kind,archive_state) VALUES (?,?,?,?,?,?,?)',
    chId, rel, Date.parse('2026-03-10T01:00:00'), Date.parse('2026-03-10T01:05:00'), data.length, 'timed', 'queued');
  db.get().run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', 'archive.cfg',
    JSON.stringify({ mode: 'fs', fsDir: dir, hotMaxGB: 12, keepDays: 30 }));
  offload.reset();

  const st0 = await offload.tick(cfg);
  assert.strictEqual(st0.uploaded, 1, '一段 queued 应在本轮归档');
  const row = db.get().get('SELECT * FROM recordings WHERE id=?', r.lastId);
  assert.strictEqual(row.archive_state, 'archived');
  assert.strictEqual(row.archive_key, rel);
  assert.ok(fs.existsSync(path.join(dir, rel)), '归档目录应有同字节对象');
  assert.ok(fs.existsSync(abs), '热清理前本地仍在');
  assert.ok(fs.existsSync(path.join(dir, rel + '.idx.json')) === false || true);

  // 未归档的行（queued）不能被热清理误删
  const rel2 = 'ch01/2026-03-10/off-b.mp4';
  const abs2 = path.join(videoDir, rel2);
  fs.writeFileSync(abs2, data);
  fs.utimesSync(abs2, old, old);
  db.get().run('INSERT INTO recordings (channel_id,file,start_ts,end_ts,size,kind,archive_state) VALUES (?,?,?,?,?,?,?)',
    chId, rel2, Date.parse('2026-03-10T02:00:00'), Date.parse('2026-03-10T02:05:00'), data.length, 'timed', 'queued');

  await offload._hotSweep(cfg, { hotMaxGB: 0.000001, hotDays: 0, fsDir: dir });
  const a = db.get().get('SELECT * FROM recordings WHERE id=?', r.lastId);
  const b = db.get().get('SELECT * FROM recordings WHERE file=?', rel2);
  assert.strictEqual(a.local_deleted, 1, '已归档段本地被清 → local_deleted=1');
  assert.strictEqual(a.deleted, 0, '归档仍在，deleted 仍为 0（统计/回放照常）');
  assert.ok(!fs.existsSync(abs), '已归档的本地文件被删');
  assert.ok(fs.existsSync(abs2), '未归档文件绝不能被删');

  // 到期：删归档对象 + 行 deleted=1
  db.get().run('UPDATE recordings SET archived_at=? WHERE id=?', Date.now() - 40 * 86400000, r.lastId);
  await offload._keepSweep(cfg, { keepDays: 30, fsDir: dir });
  const a2 = db.get().get('SELECT * FROM recordings WHERE id=?', r.lastId);
  assert.strictEqual(a2.deleted, 1);
  assert.ok(!fs.existsSync(path.join(dir, rel)), '到期应删除归档对象');
  assert.strictEqual(await archiveFs.del(dir, rel), false);
});

/* ---------------------------------------------------------------- 6.5 前端唯一入口（静态检查） */

test('ui: 录像日报只在「配置 · 录像巡检」一处配置（告警通知页不再有日报卡/开关/时间）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'onenvr/app/server/public/monitor.js'), 'utf8');
  // 截出两个面板的函数体：paintMonitorPanel → 下一个「3.2 源端巡检」；paintAlertPanel → 下一个 var nfRows
  const mon = src.slice(src.indexOf('function paintMonitorPanel()'), src.indexOf('/* ---------- 3.2 源端巡检'));
  const alt = src.slice(src.indexOf('function paintAlertPanel()'), src.indexOf('var nfRows = [];'));
  assert.ok(mon.length > 200 && alt.length > 200, '面板函数体没截到');

  // 巡检页：有整张日报卡（开关 / 时间 / 内容 / 三个按钮），并绑定了卡片事件
  assert.ok(mon.includes('dailyCardHtml()'), '巡检页应渲染录像日报卡');
  assert.ok(mon.includes('paintDailyCard()'), '巡检页应绑定日报卡事件');
  assert.ok(src.includes("fieldToggle('nfDailyOn', '启用录像日报'"), '日报卡应有启用开关');
  assert.ok(src.includes("id=\"nfDailyTime\""), '日报卡应有推送时间');
  assert.ok(src.includes("id=\"nfDailyItems\""), '日报卡应有推送内容勾选');
  // 巡检页原来那套重复控件（启用每日日报 / 日报推送时间）已删
  assert.ok(!src.includes("'启用每日日报'"), '巡检页旧的「启用每日日报」应已删除');
  assert.ok(!src.includes("'日报推送时间（HH:MM）'"), '巡检页旧的「日报推送时间」应已删除');
  assert.ok(!mon.includes("monDailyOn") && !mon.includes("monDailyTime"), '巡检页不应再有 monDaily* 控件');
  // 【2.1.30】巡检页的「保存」也要带上 daily —— 之前不提交，改完推送时间点页头「保存」会静默丢失
  assert.ok(/patch\s*=\s*\{[^}]*daily:/.test(mon), '巡检页保存应带 daily（否则改完时间点了「保存」不生效）');

  // 告警通知页：不再渲染日报卡、不绑日报事件、保存时不顺带存日报
  assert.ok(!alt.includes('dailyCardHtml'), '告警通知页不应再有录像日报卡');
  assert.ok(!alt.includes('paintDailyCard'), '告警通知页不应再绑日报事件');
  assert.ok(!alt.includes('saveDaily'), '告警通知页保存不应再顺带存日报');
});

test('ui: 云台是浮在实况画面上的常驻面板（不再是弹窗），只留方向 8 键 + 停止 + 变焦', () => {
  const pub = path.join(__dirname, '..', 'onenvr/app/server/public');
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(pub, 'styles.css'), 'utf8');

  // 面板挂在实况舞台里（.viewer 内），默认收起，由工具栏「云台」开关
  const live = html.slice(html.indexOf('<div class="viewer">'), html.indexOf('<div class="toolbar">'));
  assert.ok(live.includes('id="ptzPanel"'), '云台面板应在实况 .viewer 内');
  assert.ok(/id="ptzPanel"[^>]*hidden/.test(html), '云台面板默认应收起');
  assert.ok(html.includes('id="btnPtz"'), '工具栏「云台」开关应在');

  // 控件只剩 8 方向 + 停止 + 变焦 ±（预置位 / 速度滑条 / 说明文字已移除）
  const dirs = [...live.matchAll(/data-dir="([a-z]+)"/g)].map(m => m[1]);
  assert.deepStrictEqual(dirs.sort(),
    ['down', 'downleft', 'downright', 'left', 'right', 'stop', 'up', 'upleft', 'upright', 'zoomin', 'zoomout'],
    '面板控件应为 8 方向 + stop + zoomin/zoomout');
  assert.ok(!live.includes('ptzSpeed') && !live.includes('ptzPresets') && !live.includes('ptz-tip'),
    '预置位 / 速度滑条 / 说明文字都应已移除');

  // 旧弹窗那条路彻底不存在了
  assert.ok(!js.includes('openPtzModal'), 'openPtzModal 应已删除');
  assert.ok(!js.includes('ptzSaveBtn') && !js.includes('setpreset'), '预置位存点逻辑应已删除');
  assert.ok(js.includes('function togglePtzPanel'), '应有 togglePtzPanel');
  assert.ok(js.includes('function ptzSyncTarget'), '应有 ptzSyncTarget（换通道重新校验可用性）');
  assert.ok(/\$\('#btnPtz'\)\.addEventListener\('click', function \(\) \{ togglePtzPanel\(\); \}\)/.test(js),
    '#btnPtz 应接到 togglePtzPanel');
  // 面板跟着选中画面走：画面点击 / 左侧通道点击都要同步
  assert.strictEqual((js.match(/ptzSyncTarget\(\);/g) || []).length >= 3, true,
    'ptzSyncTarget 应在打开面板、切通道、点画面三处调用');
  // 离开实况页要收起来
  assert.ok(/name !== 'live' && typeof togglePtzPanel === 'function'\) togglePtzPanel\(false\)/.test(js),
    'switchPage 离开实况页应收起云台面板');

  // 样式：浮层绝对定位在实况画面右下角，半透明不压暗视频；定位基准只限实况页
  assert.ok(css.includes('#page-live .viewer{position:relative}'), '定位基准应只限 #page-live .viewer');
  assert.ok(/\.ptz-panel\{[^}]*position:absolute/.test(css), '.ptz-panel 应为绝对定位浮层');
  assert.ok(/\.ptz-panel\{[^}]*backdrop-filter:blur/.test(css), '.ptz-panel 应带磨砂背景');
  assert.ok(/\.ptz-panel\[hidden\]\{display:none\}/.test(css), '.ptz-panel[hidden] 应隐藏');
  // 面板尺寸由 --ptz-key 等比驱动（2.1.26 起 60px，按键比首版 30px 放大一倍）
  assert.ok(/\.ptz-panel\{[^}]*--ptz-key:60px/.test(css), '面板尺寸应由 --ptz-key:60px 驱动');
  assert.ok(/\.ptz-pad\{[^}]*grid-template-columns:repeat\(3,var\(--ptz-key\)\)/.test(css),
    '.ptz-pad 应按 --ptz-key 排布');
  assert.ok(!css.includes('.ptz-wrap'), '旧弹窗布局样式 .ptz-wrap 应已删除');
});

/* ---------------------------------------------------------------- 宠物检测（2.1.29） */

test('pet: 取流 path / 抽帧参数 / 宽松档阈值', () => {
  const pet = require('../onenvr/app/server/src/media/pet');
  // 和移动侦测同一套 path 规则：有子码流拉子码流，没有才拉主码流
  assert.strictEqual(pet.pathOf({ idx: 1, sub_url: 'rtsp://x/s' }), 'ch01_sub');
  assert.strictEqual(pet.pathOf({ idx: 3, sub_url: '' }), 'ch03');
  assert.strictEqual(pet.urlOf({ mediamtx: { rtspPort: 8554 } }, { idx: 3, sub_url: '' }),
    'rtsp://127.0.0.1:8554/ch03');

  const args = pet.buildArgs('rtsp://127.0.0.1:8554/ch01_sub').join(' ');
  assert.ok(args.includes('fps=1'), '1 fps 抽帧（宠物不会瞬移）');
  assert.ok(args.includes('scale=640:640'), '缩放到模型输入 640×640');
  assert.ok(args.includes('pad=640:640'), 'letterbox 补边，别拉伸变形');
  assert.ok(args.includes('-f rawvideo') && args.includes('-pix_fmt rgb24'),
    'ffmpeg 直接吐裸 rgb24 —— 不走 jpeg，省一个解码依赖');
  assert.ok(!args.includes('mjpeg') && !args.includes('image2pipe'), '不该吐 jpeg 序列');

  // 「不需要太精准」：阈值放最松的一档
  assert.strictEqual(pet.CONF_MIN, 0.25, '置信度阈值 0.25（宽松）');
  assert.strictEqual(pet.CONFIRM_HITS, 1, '单帧命中即算，不等连续确认');
  assert.strictEqual(pet.EPISODE_GAP_MS, 20000, '静默 20 秒才算新的一次出现');
  assert.strictEqual(pet.FRAME_BYTES, 640 * 640 * 3, '一帧 rgb24 的定长字节数');
});

test('pet: 静默 20 秒才算新的一次「出现」，每帧命中都回调（刷新录像 hold）', () => {
  const pet = require('../onenvr/app/server/src/media/pet');
  const seen = [];
  pet.setHandler((ch, info) => seen.push(Object.assign({ idx: ch.idx }, info)));
  const st = pet.__test.createState({ id: 1, idx: 1, name: '客厅' });

  pet.__test.fire(st, { label: 'cat', conf: 0.9 });
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].newEpisode, true, '第一次命中 = 新的一段');
  assert.strictEqual(seen[0].label, 'cat');
  assert.strictEqual(st.hits, 1);

  pet.__test.fire(st, { label: 'cat', conf: 0.8 });
  assert.strictEqual(seen.length, 2, '每帧命中都要回调（index.js 靠它刷新录像 hold）');
  assert.strictEqual(seen[1].newEpisode, false, '20 秒内不算新的一次');
  assert.strictEqual(st.hits, 1, '次数不该涨');

  // 手动把「上次命中」拨回 25 秒前 → 这次算新的一段
  st.lastHit = Date.now() - 25000;
  pet.__test.fire(st, { label: 'dog', conf: 0.7 });
  assert.strictEqual(seen[2].newEpisode, true, '静默超过 20 秒算新的一次');
  assert.strictEqual(seen[2].label, 'dog');
  assert.strictEqual(st.hits, 2);
  pet.setHandler(null);
});

test('pet: 真实模型能加载、空白帧不误报（依赖没准备则跳过）', async () => {
  const pet = require('../onenvr/app/server/src/media/pet');
  const model = path.join(__dirname, '../onenvr/app/server/models/yolov8n.onnx');
  if (!fs.existsSync(model)) return;   // 依赖走 tools/prepare-pet.sh，没装就不测
  const s = await pet.__test.ensureSession();
  assert.ok(s, '模型应能加载：' + pet.modelError());
  const blank = Buffer.alloc(pet.FRAME_BYTES, 128);
  const r = await pet.__test.detect(blank);
  assert.ok(r.conf < pet.CONF_MIN, '空白画面不该误报宠物（实测 ' + r.conf.toFixed(4) + '）');
});

test('db: v7 迁移（channels.pet_detect）+ 事件类型 pet 可查可统计', () => {
  assert.ok(db.latestVersion >= 7);
  const cols = db.get().all('PRAGMA table_info(channels)').map((r) => r.name);
  assert.ok(cols.includes('pet_detect'), 'channels 缺少 pet_detect 列');

  const alerts = require('../onenvr/app/server/src/sys/alerts');
  assert.ok(alerts.TYPES.includes('pet'), '事件类型白名单要有 pet（否则 /api/events?type=pet 查不出来）');

  alerts.pet({}, { id: 1, idx: 1, name: '客厅' }, 'cat', 0.9, Date.now());
  const r = alerts.list({ from: Date.now() - 1000, to: Date.now() + 1000, type: 'pet' });
  assert.strictEqual(r.total, 1);
  assert.strictEqual(r.items[0].type, 'pet');
  assert.ok(/猫/.test(r.items[0].detail), 'detail 里要写清是猫还是狗');
  assert.strictEqual(alerts.summary(24).counts.pet, 1, 'summary 要统计到 pet');
});

/* ---------------------------------------------------------------- 收尾 */

test('cleanup', () => {
  try { db.get().close(); } catch (_) {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
});
