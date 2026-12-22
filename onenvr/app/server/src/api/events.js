'use strict';

/**
 * 事件中心与告警设置。
 *
 * 事件来源：移动侦测、通道离线/恢复、录像停滞、磁盘告警。
 * 这些数据以前在库里只有建表语句、没有任何读写代码，这里把它补成完整闭环：
 * 产生 → 查询 → 跳转回放 → 推送。
 */

const db = require('../db');
const log = require('../util/log');
const alerts = require('../sys/alerts');
const notify = require('../sys/notify');
const motion = require('../media/motion');
const pet = require('../media/pet');
const access = require('../util/access');
const { HttpError } = require('../util/http');
const { requireAuth, requireRole } = require('./auth');

/** 受限用户能看的通道 id 列表；null = 不限制 */
function scopeIds(user) {
  const set = access.allowedIdx(user);
  if (set === null) return null;
  const rows = db.get().all('SELECT id,idx FROM channels');
  return rows.filter((r) => set.has(Number(r.idx))).map((r) => r.id);
}

function routes(app, deps) {
  const cfg = deps.cfg;

  // 事件列表：默认最近 24 小时
  app.get('/api/events', (ctx) => {
    requireAuth(ctx);
    const q = ctx.query || {};
    const from = q.from ? Number(q.from) : (Date.now() - 24 * 3600000);
    const to = q.to ? Number(q.to) : Date.now();
    const r = alerts.list({
      from, to,
      channel: q.channel,
      type: q.type,
      limit: q.limit,
      offset: q.offset,
      channelIds: scopeIds(ctx.user),
    });
    return { ok: true, from, to, total: r.total, items: r.items };
  });

  app.get('/api/events/summary', (ctx) => {
    requireAuth(ctx);
    return Object.assign({ ok: true }, alerts.summary(ctx.query.hours, scopeIds(ctx.user)));
  });

  // 清理事件：不传 before 就是全清（仅管理员）
  app.del('/api/events', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const before = ctx.query && ctx.query.before ? Number(ctx.query.before) : 0;
    const n = alerts.clear(before);
    try {
      db.get().run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
        Date.now(), me.id, me.username, 'events-clear', before ? new Date(before).toISOString() : 'all',
        '删除 ' + n + ' 条', ctx.ip || '');
    } catch (_) {}
    log.info('事件记录已清理：' + n + ' 条');
    return { ok: true, deleted: n };
  });

  /* ---------------- 告警推送设置 ---------------- */

  app.get('/api/alert/settings', (ctx) => {
    requireAuth(ctx);
    return { ok: true, config: notify.toPublic(), kinds: notify.KIND_LABEL };
  });

  app.put('/api/alert/settings', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const r = notify.validate(ctx.body || {});
    if (!r.ok) {
      const e = new HttpError(400, '告警设置未保存：' + Object.values(r.errors).join('；'));
      e.fields = r.errors;
      throw e;
    }
    try {
      db.get().run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
        Date.now(), me.id, me.username, 'alert-save', 'alert.cfg',
        (r.values.enabled ? '开启' : '关闭') + ' ' + notify.detectType(r.values.webhook, r.values.type),
        ctx.ip || '');
    } catch (_) {}
    log.info('告警推送设置已更新：' + (r.values.enabled ? '已开启' : '已关闭'));
    return { ok: true, config: notify.toPublic() };
  });

  // 发一条测试消息，让用户当场确认地址填对了
  app.post('/api/alert/test', async (ctx) => {
    requireRole(ctx, ['admin']);
    const c = notify.current();
    if (!c.webhook) throw new HttpError(400, '请先填写 Webhook 地址并保存');
    const r = await notify.push('test',
      '【OneNVR】测试消息',
      '如果你收到这条消息，说明告警推送已经配置成功。\n时间：' + notify.timeStr(),
      { force: true });
    if (!r.ok) throw new HttpError(400, '推送失败：' + (r.error || r.skipped || '未知原因'));
    return { ok: true, target: notify.detectType(c.webhook, c.type) };
  });

  /* ---------------- 移动侦测运行状态 ---------------- */

  app.get('/api/motion/status', (ctx) => {
    requireAuth(ctx);
    const allowed = scopeIds(ctx.user);
    let items = motion.status();
    if (allowed !== null) {
      const ids = new Set(allowed);
      items = items.filter((x) => ids.has(x.channelId));
    }
    return {
      ok: true,
      items,
      engine: { rtspPort: (cfg.mediamtx && cfg.mediamtx.rtspPort) || 8554 },
    };
  });

  /* ---------------- 宠物检测运行状态 ---------------- */

  app.get('/api/pet/status', (ctx) => {
    requireAuth(ctx);
    const allowed = scopeIds(ctx.user);
    let items = pet.status();
    if (allowed !== null) {
      const ids = new Set(allowed);
      items = items.filter((x) => ids.has(x.channelId));
    }
    return { ok: true, items, confMin: pet.CONF_MIN, error: pet.modelError() };
  });
}

module.exports = { routes };
