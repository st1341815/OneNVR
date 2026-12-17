'use strict';

/**
 * 监控中心 API（合并自 EasyNVR 录像监控的四大页签：概览 / 配置 / 备份 / 日志）。
 *
 *   GET  /api/monitor/overview?range=today|yesterday|7d|30d   录像概览（KPI + 每日 + 热力图）
 *   GET  /api/monitor/outages                                  最近 48 小时断流清单（分档）
 *   GET  /api/monitor/config  ·  PUT /api/monitor/config       监控阈值 / 巡检 / 日报 / 源端巡检
 *   POST /api/monitor/scan                                     立即巡检（只出结果，不动告警状态机）
 *   POST /api/monitor/report                                   立即推送昨天的录像日报
 *   POST /api/monitor/report/preview                            预览昨天的录像日报（不推送；body.items 可临时指定内容）
 *   GET  /api/monitor/notify  ·  PUT /api/monitor/notify       多通道推送配置（钉钉/企微/飞书/邮件/通用）
 *   POST /api/monitor/notify/test                              发测试消息（可只测某一条通道）
 *   POST /api/monitor/upstream/check                           立即探测源端（自身或外部 EasyNVR）
 *   GET  /api/monitor/backups · POST /api/monitor/backups · GET|DELETE /api/monitor/backups/:name
 *   GET  /api/monitor/logs?lines=200                           日志（时间倒序、按记录块)
 */

const fs = require('fs');
const path = require('path');
const db = require('../db');
const log = require('../util/log');
const { HttpError, serveFile } = require('../util/http');
const { requireAuth, requireRole } = require('./auth');
const access = require('../util/access');
const monitor = require('../sys/monitor');
const notify = require('../sys/notify');
const upstream = require('../sys/upstream');
const backup = require('../sys/backup');
const backupJson = require('../sys/backup-json');
const stats = require('../sys/stats');

const RANGES = ['today', 'yesterday', '7d', '30d'];

function audit(ctx, me, action, target, detail) {
  try {
    db.get().run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
      Date.now(), me ? me.id : null, me ? me.username : '', action, target, String(detail || '').slice(0, 300), ctx.ip || '');
  } catch (_) {}
}

/** 受限用户只能看自己的通道：返回允许的通道号集合，null = 全部 */
function scope(user) { return access.allowedIdx(user); }

/** 日志行首时间戳：落盘格式是 `[2026-03-10 10:00:01] [INFO] ...`（带方括号），
 *  【2.1.11】旧正则没带 `[` 可选前缀 → 永远匹配不上 → splitBlocks 把整个尾部当成一个块，
 *  `.reverse()` 只反转了一个块 = 没反转 → 日志页是正序（最新在最下面）。 */
const LINE_TS = /^\[?\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/;

/** 把日志按「记录块」切分（首行是 YYYY-MM-DD HH:MM:SS），块倒序、块内顺序不变 */
function splitBlocks(lines) {
  const blocks = [];
  let cur = null;
  for (const line of lines) {
    if (LINE_TS.test(line)) {
      if (cur) blocks.push(cur);
      cur = [line];
    } else if (cur) {
      cur.push(line);
    } else {
      cur = [line];
    }
  }
  if (cur) blocks.push(cur);
  return blocks;
}

/** 读日志尾部 N 行，按记录块倒序（最新在最上），必要时补到完整块 */
function readLogs(n) {
  const file = log.file();
  if (!file || !fs.existsSync(file)) return { lines: [], total: 0 };
  const text = fs.readFileSync(file, 'utf8');
  const all = text.split(/\r?\n/).filter(Boolean);
  const tail = all.slice(-Math.max(n, 1));
  const blocks = splitBlocks(tail);
  // 尾部切片可能落在一个多行块的中间：首块不以时间戳开头 → 别把半截异常栈吐出去
  if (blocks.length && !LINE_TS.test(blocks[0][0] || '')) blocks.shift();
  blocks.reverse();
  const out = [];
  for (const b of blocks) {
    if (out.length && out.length + b.length > n) break;
    out.push(...b);
  }
  return { lines: out, total: all.length };
}

function routes(app, deps) {
  const cfg = deps.cfg;

  /* ---------------- 概览 ---------------- */

  /** 概览 / 热力图共用：按权限裁剪通道与录像，再算一份统计 */
  function buildOverview(ctx, range) {
    const user = requireAuth(ctx);
    const b = stats.rangeBounds(range, Date.now());
    let chans = monitor.dbChannels();
    const allowed = scope(user);
    if (allowed) chans = chans.filter((c) => allowed.has(Number(c.idx)));
    const recs = monitor.dbRecordings(b.from, b.to)
      .filter((r) => !allowed || allowed.has(Number((chans.find((c) => Number(c.id) === Number(r.channel_id)) || {}).idx)));
    const ov = stats.computeOverview({ range: b.range, channels: chans, recordings: recs, from: b.from, to: b.to, now: Date.now() });
    return ov;
  }

  app.get('/api/monitor/overview', (ctx) => {
    requireAuth(ctx);
    const range = RANGES.includes(ctx.query.range) ? ctx.query.range : 'today';
    const ov = buildOverview(ctx, range);
    return { ok: true, range, ranges: RANGES, labels: { range: { today: '今天', yesterday: '昨天', '7d': '近 7 天', '30d': '近 30 天' } }, overview: ov };
  });

  /**
   * 录像覆盖热力图（2.1.8）：独立于概览页的时间范围，只认 7d / 30d，默认 7d。
   * 结构与前端一一对应：cols = 24 个小时（00..23），rows = 日期（近 7 / 近 30 天，旧→新），
   * 每个通道一份 cells[日期下标][小时下标]，null = 尚未发生的时段（今天还没到的小时）。
   */
  app.get('/api/monitor/heat', (ctx) => {
    const range = ctx.query.range === '30d' ? '30d' : '7d';
    const ov = buildOverview(ctx, range);
    const heat = ov.heat || {};
    const rows = (heat.rows || []).map((label, i) => ({ date: (ov.day_labels || [])[i] || label, label }));
    return {
      ok: true,
      range,
      range_label: ov.range_label,
      from: ov.from,
      to: ov.to,
      start_str: ov.start_str,
      end_str: ov.end_str,
      cols: heat.cols || [],
      rows,
      day_labels: ov.day_labels || [],
      channels: (heat.by_channel || []).map((g) => ({
        channel: g.channel, label: g.label, cells: g.cells || [],
      })),
      generated_at: Date.now(),
    };
  });

  app.get('/api/monitor/outages', (ctx) => {
    const user = requireAuth(ctx);
    let out = monitor.outages({});
    const allowed = scope(user);
    if (allowed) {
      out.items = out.items.filter((it) => allowed.has(Number(it.idx)));
      out.missing = out.missing.filter((it) => allowed.has(Number(it.idx)));
      const counts = { all: 0, le10: 0, b10_30: 0, b30_60: 0, gt60: 0 };
      for (const it of out.items) { counts[it.bucket] += 1; counts.all += 1; }
      out.counts = counts;
    }
    return Object.assign({ ok: true, labels: stats.OUTAGE_LABEL, buckets: stats.OUTAGE_BUCKETS }, out, {
      items: out.items.map((it) => Object.assign({}, it, { fromText: stats.fmtTime(it.from), toText: stats.fmtTime(it.to), durationText: stats.formatDuration(it.durationMs) })),
    });
  });

  /* ---------------- 监控配置 ---------------- */

  app.get('/api/monitor/config', (ctx) => {
    requireRole(ctx, ['admin', 'operator']);
    return monitor.toPublic();
  });

  app.put('/api/monitor/config', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const r = monitor.validate(ctx.body || {});
    if (!r.ok) {
      const e = new HttpError(400, '监控配置未保存：' + Object.values(r.errors).join('；'));
      e.fields = r.errors;
      throw e;
    }
    audit(ctx, me, 'monitor-config', 'monitor.cfg', JSON.stringify({
      thresholdMin: r.values.thresholdMin, daily: r.values.daily, upstream: r.values.upstream,
    }).slice(0, 280));
    log.info('监控配置已更新：阈值 ' + r.values.thresholdMin + ' 分钟，日报 ' +
      (r.values.daily.enabled ? r.values.daily.time + '（内容 ' + (r.values.daily.items || []).length + ' 项）' : '关'));
    return monitor.toPublic();
  });

  app.post('/api/monitor/scan', async (ctx) => {
    requireRole(ctx, ['admin', 'operator']);
    // 手动巡检只出结果，不动告警状态机（否则后台下一轮会以为「已经通知过」）
    const r = await monitor.scan(deps, { manual: true });
    return r;
  });

  app.post('/api/monitor/report/preview', (ctx) => {
    requireRole(ctx, ['admin', 'operator']);
    const b = ctx.body || {};
    const items = Array.isArray(b.items) ? b.items : undefined;
    const rep = monitor.buildDailyReport(Date.now(), {
      items,
      videoDir: deps.cfg && deps.cfg.videoDir,
    });
    return { ok: true, date: rep.date, title: rep.title, text: rep.text, items: rep.items };
  });

  app.post('/api/monitor/report', async (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const r = await monitor.runDaily(deps, { manual: true });
    audit(ctx, me, 'monitor-report', r.date, '立即推送日报：' + (r.push && r.push.sent ? '已发送 ' + r.push.sent : '未发出（' + ((r.push && (r.push.skipped || '无可用通道')) || '') + '）'));
    return { ok: true, date: r.date, title: r.title, text: r.text, push: r.push };
  });

  /* ---------------- 推送通道（多渠道） ---------------- */

  app.get('/api/monitor/notify', (ctx) => {
    requireRole(ctx, ['admin']);
    return notify.toPublicFull();
  });

  app.put('/api/monitor/notify', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const r = notify.validateAll(ctx.body || {});
    if (!r.ok) {
      const e = new HttpError(400, '推送设置未保存：' + Object.values(r.errors).join('；'));
      e.fields = r.errors;
      throw e;
    }
    audit(ctx, me, 'monitor-notify', 'alert.cfg', (r.values.enabled ? '开启' : '关闭') + ' / ' + (r.values.channels || []).length + ' 个通道');
    log.info('推送通道已更新：' + (r.values.channels || []).length + ' 个，' + (r.values.enabled ? '已开启' : '已关闭'));
    return notify.toPublicFull();
  });

  app.post('/api/monitor/notify/test', async (ctx) => {
    requireRole(ctx, ['admin']);
    const id = ctx.body && ctx.body.id ? String(ctx.body.id) : '';
    const r = await notify.sendTest(id);
    if (!r.ok) {
      const first = (r.results || []).find((x) => !x.ok);
      throw new HttpError(400, '测试消息未发出：' + ((first && first.error) || r.skipped || '未知原因'));
    }
    return { ok: true, sent: r.sent, results: r.results };
  });

  /* ---------------- 源端巡检 ---------------- */

  app.post('/api/monitor/upstream/check', async (ctx) => {
    requireRole(ctx, ['admin', 'operator']);
    const cfgM = monitor.readConfig();
    const r = await upstream.probe(cfgM.upstream, {
      selfHealth: deps.selfHealth ? deps.selfHealth() : {},
    });
    return {
      ok: true,
      level: r.level,
      label: upstream.LEVEL_LABEL[r.level] || r.level,
      detail: r.detail,
      mode: r.mode,
      url: r.url,
      version: r.version || '',
      deadline: r.deadline || 0,
    };
  });

  /* ---------------- 备份 ---------------- */

  app.get('/api/monitor/backups', (ctx) => {
    requireRole(ctx, ['admin']);
    return { ok: true, items: backup.list(cfg), keep: 20 };
  });

  app.post('/api/monitor/backups', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const r = backup.create(cfg, { version: deps.version });
    audit(ctx, me, 'monitor-backup', r.name, '生成配置备份（' + r.size + ' 字节）');
    return { ok: true, item: r };
  });

  app.get('/api/monitor/backups/:name', (ctx) => {
    requireRole(ctx, ['admin']);
    const abs = backup.absOf(cfg, ctx.params.name);
    if (!abs) throw new HttpError(404, '备份文件不存在');
    serveFile(ctx.req, ctx.res, abs, { contentType: 'application/gzip', cache: 'no-store' });
    return undefined;
  });

  app.del('/api/monitor/backups/:name', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const name = ctx.params.name;
    if (!backup.remove(cfg, name)) throw new HttpError(404, '备份文件不存在');
    audit(ctx, me, 'monitor-backup-del', name, '删除配置备份');
    return { ok: true };
  });

  /* ---------------- 单 JSON 备份（对齐 erm：设置 / 对象存储 / 定时 / 恢复） ---------------- */

  app.get('/api/monitor/backup/settings', (ctx) => {
    requireRole(ctx, ['admin']);
    return backupJson.toPublic();
  });

  app.put('/api/monitor/backup/settings', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const v = backupJson.writeCfg(ctx.body || {});
    audit(ctx, me, 'backup-settings', 'backup.cfg',
      (v.backup_enabled ? '开启' : '关闭') + ' / 落点 ' + v.backup_target);
    return backupJson.toPublic();
  });

  app.post('/api/monitor/backup/s3-test', async (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const r = await backupJson.s3Test();
    audit(ctx, me, 'backup-s3-test', 'backup.cfg', r.ok ? '连接正常' : r.error);
    return r;
  });

  app.post('/api/monitor/backup/now', async (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const r = await backupJson.runBackup(cfg, 'manual', deps.version, Date.now());
    audit(ctx, me, 'backup-now', r.file || '', r.ok ? ('生成单 JSON 备份（' + r.size + ' 字节）') : r.error);
    return r;
  });

  app.get('/api/monitor/backup/list', async (ctx) => {
    requireRole(ctx, ['admin']);
    const limit = Math.min(200, Math.max(10, parseInt(ctx.query.limit, 10) || 100));
    const items = await backupJson.listBackups(cfg, limit);
    return { ok: true, items, target: backupJson.target() };
  });

  app.get('/api/monitor/backup/export/:name', async (ctx) => {
    requireRole(ctx, ['admin']);
    const r = await backupJson.exportText(cfg, ctx.params.name);
    if (!r.ok) throw new HttpError(404, r.error);
    ctx.res.setHeader('Content-Type', 'application/json; charset=utf-8');
    ctx.res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(r.file) + '"');
    ctx.res.end(r.content);
    return undefined;
  });

  app.post('/api/monitor/backup/import', async (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const b = ctx.body || {};
    const r = await backupJson.importFile(cfg, b.name, b.content, deps.version);
    if (r.ok) audit(ctx, me, 'backup-import', r.file, '导入单 JSON 备份（' + r.size + ' 字节）');
    return r;
  });

  app.post('/api/monitor/backup/restore', async (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const r = await backupJson.restore(cfg, (ctx.body || {}).name, deps.version);
    if (r.ok) audit(ctx, me, 'backup-restore', r.restored_from, '从单 JSON 备份恢复配置');
    return r;
  });

  app.del('/api/monitor/backup/:name', async (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const r = await backupJson.remove(cfg, ctx.params.name);
    if (r.ok) audit(ctx, me, 'backup-del', r.deleted, '删除单 JSON 备份');
    return r;
  });

  /* ---------------- 日志（倒序） ---------------- */

  app.get('/api/monitor/logs', (ctx) => {
    requireRole(ctx, ['admin']);
    const n = Math.min(2000, Math.max(20, parseInt(ctx.query.lines, 10) || 200));
    const r = readLogs(n);
    return { ok: true, total: r.total, lines: r.lines, order: 'desc', size: r.lines.length };
  });
}

/** 给 index.js 用：启动监控心跳（由 index 提供 selfHealth 供源端巡检） */
function start(deps, opts) {
  monitor.start(deps, opts);
}

function stop() { monitor.stop(); }

module.exports = { routes, start, stop, readLogs, splitBlocks };
