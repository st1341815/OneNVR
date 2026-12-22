'use strict';

const db = require('../db');
const log = require('../util/log');
const rtsp = require('../net/rtsp');
const { HttpError } = require('../util/http');
const { requireAuth, requireRole } = require('./auth');
const mt = require('../media/mediamtx');
const access = require('../util/access');
const scheduler = require('../scheduler');
const secret = require('../util/secret');

const RECORD_MODES = ['off', 'timed', 'motion', 'both'];

function audit(ctx, action, target, detail) {
  try {
    const d = db.get();
    // 审计里绝不落摄像机账号密码：任何 RTSP userinfo 一律抹掉
    d.run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
      Date.now(), ctx.user ? ctx.user.id : null, ctx.user ? ctx.user.username : '',
      action, secret.scrub(target), secret.scrub(detail), ctx.ip || '');
  } catch (_) {}
}

function normalizeUrl(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  return s;
}

/**
 * keyFile：凭据加密密钥路径。
 * 前端只拿到掩码地址；编辑时若提交掩码，这里用库中密文还原真实密码再重新加密。
 */
function validate(body, existing, keyFile) {
  const e = {};
  const out = {};

  if (body.name !== undefined || !existing) {
    const name = String(body.name || '').trim();
    if (!name) e.name = '请填写通道名称';
    else if (name.length > 40) e.name = '名称不能超过 40 个字符';
    out.name = name;
  }

  if (body.mainUrl !== undefined || !existing) {
    let url = normalizeUrl(body.mainUrl);
    if (secret.hasMask(url)) {
      if (!existing) e.mainUrl = '请填写真实的摄像机密码';
      else url = secret.restoreMask(url, existing.main_url, keyFile);
    }
    if (!url) e.mainUrl = '请填写主码流地址';
    else if (!/^rtsps?:\/\//i.test(url)) e.mainUrl = '地址需以 rtsp:// 或 rtsps:// 开头';
    out.main_url = secret.encryptUrl(url, keyFile);
  }

  if (body.subUrl !== undefined || !existing) {
    let url = normalizeUrl(body.subUrl);
    if (secret.hasMask(url)) {
      if (!existing) url = '';
      else url = secret.restoreMask(url, existing.sub_url, keyFile);
    }
    if (url && !/^rtsps?:\/\//i.test(url)) e.subUrl = '地址需以 rtsp:// 或 rtsps:// 开头';
    out.sub_url = secret.encryptUrl(url, keyFile);
  }

  if (body.idx !== undefined) {
    const idx = parseInt(body.idx, 10);
    if (!Number.isFinite(idx) || idx < 1 || idx > 64) e.idx = '通道号需在 1-64 之间';
    out.idx = idx;
  }

  if (body.recordMode !== undefined) {
    const m = String(body.recordMode);
    if (!RECORD_MODES.includes(m)) e.recordMode = '录像模式不正确';
    out.record_mode = m;
  }

  if (body.retentionDays !== undefined) {
    const n = parseInt(body.retentionDays, 10);
    if (!Number.isFinite(n) || n < 1 || n > 365) e.retentionDays = '保留天数需在 1-365 之间';
    out.retention_days = n;
  }

  if (body.enabled !== undefined) out.enabled = body.enabled ? 1 : 0;
  if (body.audio !== undefined) out.audio = body.audio ? 1 : 0;
  if (body.osdName !== undefined) out.osd_name = body.osdName ? 1 : 0;

  // 移动侦测：开关 + 灵敏度（1-100，越大越容易被触发）
  if (body.motion !== undefined) out.motion = body.motion ? 1 : 0;
  if (body.motionSensitivity !== undefined) {
    const n = parseInt(body.motionSensitivity, 10);
    if (!Number.isFinite(n) || n < 1 || n > 100) e.motionSensitivity = '灵敏度需在 1-100 之间';
    else out.motion_sensitivity = n;
  }
  // 宠物检测（猫/狗）：只回答「有没有」，命中记 events(type='pet') + 触发事件录像
  if (body.petDetect !== undefined) out.pet_detect = body.petDetect ? 1 : 0;
  // ONVIF 设备服务地址：添加设备时一并存下，云台与二次读取都靠它
  if (body.onvifXaddr !== undefined) {
    const u = String(body.onvifXaddr || '').trim();
    if (u && !/^https?:\/\//i.test(u)) e.onvifXaddr = 'ONVIF 地址需以 http:// 或 https:// 开头';
    else out.onvif_xaddr = u.slice(0, 200);
  }
  // 设备身份（ONVIF 序列号）：IP 漂移自愈靠它认设备，不认 IP
  if (body.deviceUid !== undefined) {
    out.device_uid = String(body.deviceUid || '').trim().slice(0, 120);
  }

  if (body.manufacturer !== undefined) out.manufacturer = String(body.manufacturer || '').slice(0, 40);
  if (body.model !== undefined) out.model = String(body.model || '').slice(0, 60);
  if (body.note !== undefined) out.note = String(body.note || '').slice(0, 200);
  if (body.protocol !== undefined) out.protocol = String(body.protocol || 'rtsp');

  if (Object.keys(e).length) {
    const err = new HttpError(400, '表单校验未通过');
    err.fields = e;
    throw err;
  }
  return out;
}

/** 去掉账号密码后的「设备端点」，用于判断是不是同一路码流被重复添加 */
function endpointOf(url) {
  try {
    const u = new URL(String(url || ''));
    const port = u.port || (u.protocol === 'rtsps:' ? '322' : '554');
    return u.protocol.toLowerCase() + '//' + u.hostname.toLowerCase() + ':' + port +
      (u.pathname || '/') + (u.search || '');
  } catch (_) {
    return String(url || '').toLowerCase();
  }
}

function assertNoDuplicate(d, plainUrl, excludeId, keyFile) {
  if (!plainUrl) return;
  const key = endpointOf(plainUrl);
  const rows = d.all('SELECT id, idx, name, main_url FROM channels');
  for (const r of rows) {
    if (excludeId && Number(r.id) === Number(excludeId)) continue;
    const existing = secret.decryptUrl(r.main_url, keyFile);
    if (existing && endpointOf(existing) === key) {
      throw new HttpError(400, '这个码流地址已经加在通道 ' + r.idx + '（' + r.name +
        '）上，同一路码流不要重复添加');
    }
  }
}

/** 插入一条通道并铺好默认录像计划；POST 单条与批量接口共用 */
function insertChannel(d, v, cfg) {
  const now = Date.now();
  const r = d.run(
    `INSERT INTO channels (idx,name,protocol,main_url,sub_url,manufacturer,model,enabled,
      record_mode,retention_days,audio,osd_name,note,created_at,updated_at,motion,motion_sensitivity,onvif_xaddr,device_uid,pet_detect)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    v.idx, v.name, v.protocol || 'rtsp', v.main_url, v.sub_url || '',
    v.manufacturer || '', v.model || '', v.enabled === undefined ? 1 : v.enabled,
    v.record_mode || 'timed', v.retention_days || cfg.record.defaultRetentionDays,
    v.audio || 0, v.osd_name === undefined ? 1 : v.osd_name, v.note || '', now, now,
    v.motion || 0, v.motion_sensitivity || 50, v.onvif_xaddr || '', v.device_uid || '',
    v.pet_detect || 0
  );
  // 0..6 = 周一…周日（前端画布顺序），调度器查库时把 JS getDay() 换算成这个顺序。
  for (let dow = 0; dow < 7; dow++) {
    for (let h = 0; h < 24; h++) {
      d.run('INSERT OR REPLACE INTO schedules (channel_id,dow,hour,mode) VALUES (?,?,?,?)',
        r.lastId, dow, h, (v.record_mode === 'off') ? 'off' : 'timed');
    }
  }
  return r.lastId;
}

function nextFreeIdx(d, skip) {
  const used = new Set(d.all('SELECT idx FROM channels').map((x) => x.idx));
  (skip || []).forEach((i) => used.add(i));
  let i = 1;
  while (used.has(i)) i++;
  return i;
}

function rowToApi(r, states, keyFile) {
  const pathMain = mt.pathName({ idx: r.idx }, 'main');
  const pathSub = mt.pathName({ idx: r.idx }, 'sub');
  const st = states && states[pathMain];
  const stSub = states && states[pathSub];
  return {
    id: r.id,
    idx: r.idx,
    name: r.name,
    protocol: r.protocol,
    // 前端只拿到掩码地址；真实密码永不出现在通道列表接口里
    mainUrl: secret.maskUrl(r.main_url, keyFile),
    subUrl: secret.maskUrl(r.sub_url, keyFile),
    passwordSaved: /^rtsps?:\/\/[^@/]*@/i.test(secret.decryptUrl(r.main_url, keyFile)),
    manufacturer: r.manufacturer,
    model: r.model,
    enabled: !!r.enabled,
    recordMode: r.record_mode,
    retentionDays: r.retention_days,
    audio: !!r.audio,
    osdName: !!r.osd_name,
    motion: !!r.motion,
    motionSensitivity: r.motion_sensitivity === undefined ? 50 : r.motion_sensitivity,
    petDetect: !!r.pet_detect,
    onvifXaddr: r.onvif_xaddr || '',
    deviceUid: r.device_uid || '',
    ipFollowAt: r.ip_follow_at || 0,
    note: r.note,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    codec: access.codecOf(st && st.tracks),
    // 双码流：主码流 H.265 存盘、子码流 H.264 预览/转码兜底，
    // 前端据此判断「能不能免转码直接看子码流」
    subCodec: access.codecOf(stSub && stSub.tracks),
    subOnline: !!(stSub && stSub.ready),
    status: {
      online: !!(st && st.ready),
      recording: !!(st && st.recording),
      readers: (st && st.readers) || 0,
      tracks: (st && st.tracks) || [],
      lastError: (st && st.lastError) || '',
    },
  };
}

function listAll() {
  return db.get().all('SELECT * FROM channels ORDER BY idx ASC');
}

function routes(app, deps) {
  const cfg = deps.cfg;
  const states = deps.states;

  /**
   * 最近一次读到的编码配置（进程内缓存，不落库）。
   * 只用于把分辨率显示到通道列表上，避免列表页去逐台连设备。
   */
  const encoderCache = new Map();

  app.get('/api/channels', (ctx) => {
    requireAuth(ctx);
    const rows = access.filterRows(ctx.user, listAll());
    return {
      ok: true,
      items: rows.map((r) => {
        const o = rowToApi(r, states.map, cfg.credKeyFile);
        // 分辨率只从「最近一次读过的编码配置」里带出来：列表页不去逐台连设备，
        // 否则 8 路通道每次刷新都要打 8 次 ONVIF，页面会明显变慢。
        const c = encoderCache.get(r.id);
        if (c) {
          o.res = c.width + '×' + c.height;
          o.resFps = c.fps;
          o.resBitrate = c.bitrate;
        }
        return o;
      }),
    };
  });

  app.get('/api/channels/:id', (ctx) => {
    requireAuth(ctx);
    const r = db.get().get('SELECT * FROM channels WHERE id=?', Number(ctx.params.id));
    if (!r) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, r.idx)) throw new HttpError(403, '无权访问该通道');
    return { ok: true, item: rowToApi(r, states.map, cfg.credKeyFile) };
  });

  app.post('/api/channels', async (ctx) => {
    requireRole(ctx, ['admin', 'operator']);
    const v = validate(ctx.body, null, cfg.credKeyFile);
    const d = db.get();

    if (!v.idx) v.idx = nextFreeIdx(d);
    else {
      const dup = d.get('SELECT id FROM channels WHERE idx=?', v.idx);
      if (dup) throw new HttpError(400, '通道号 ' + v.idx + ' 已被占用');
    }
    assertNoDuplicate(d, secret.decryptUrl(v.main_url, cfg.credKeyFile), null, cfg.credKeyFile);

    const id = insertChannel(d, v, cfg);
    audit(ctx, 'channel-add', '通道 ' + v.idx, v.name + ' ' + v.main_url);
    // 路径级应用：只把这一路加入运行期 MediaMTX，不重启整进程，其他通道不受影响。
    const all = secret.decryptRows(listAll(), cfg.credKeyFile);
    mt.writeConfig(cfg, all);
    try { require('../media/rtsp-proxy').reload(cfg, all, false); } catch (e) { log.warn('RTSP 拉流代理重建失败：' + (e && e.message ? e.message : e)); }
    const row = d.get('SELECT * FROM channels WHERE id=?', id);
    const decryptedNew = secret.decryptRows([row], cfg.credKeyFile)[0] || row;
    try { await mt.addChannelPaths(cfg, decryptedNew); } catch (_) {}
    log.info('新增通道 ' + v.idx + ' ' + v.name);
    return { ok: true, item: rowToApi(row, states.map, cfg.credKeyFile) };
  });

  /**
   * 批量添加：扫描结果可一次勾选多台，全部写库后只重建一次流媒体配置。
   * 单条失败不影响其它设备，逐条回报原因。
   */
  app.post('/api/channels/batch', async (ctx) => {
    requireRole(ctx, ['admin', 'operator']);
    const items = Array.isArray(ctx.body.items) ? ctx.body.items.slice(0, 32) : [];
    if (!items.length) throw new HttpError(400, '没有要添加的通道');
    const d = db.get();
    const added = [];
    const failed = [];
    const taken = [];
    for (const it of items) {
      try {
        const v = validate(it, null, cfg.credKeyFile);
        if (v.idx) {
          const dup = d.get('SELECT id FROM channels WHERE idx=?', v.idx);
          if (dup || taken.includes(v.idx)) throw new HttpError(400, '通道号 ' + v.idx + ' 已被占用');
        } else {
          v.idx = nextFreeIdx(d, taken);
        }
        const plain = secret.decryptUrl(v.main_url, cfg.credKeyFile);
        assertNoDuplicate(d, plain, null, cfg.credKeyFile);
        // 批内去重：已经写进库的会被上一步查到，这里再挡一层保险
        if (added.some((x) => x.endpoint === endpointOf(plain))) {
          throw new HttpError(400, '本次批量里有重复的码流地址');
        }
        const id = insertChannel(d, v, cfg);
        taken.push(v.idx);
        added.push({ id, idx: v.idx, name: v.name, endpoint: endpointOf(plain) });
      } catch (e) {
        failed.push({ name: String((it && it.name) || ''), error: e.message || '添加失败' });
      }
    }
    if (added.length) {
      audit(ctx, 'channel-batch-add', '批量添加 ' + added.length + ' 路',
        added.map((x) => x.idx + ':' + x.name).join(','));
      // 路径级应用：逐路加入运行期 MediaMTX，不重启整进程，其他通道不受影响。
      const all = secret.decryptRows(listAll(), cfg.credKeyFile);
      mt.writeConfig(cfg, all);
      try { require('../media/rtsp-proxy').reload(cfg, all, false); } catch (e) { log.warn('RTSP 拉流代理重建失败：' + (e && e.message ? e.message : e)); }
      for (const a of added) {
        const r = d.get('SELECT * FROM channels WHERE id=?', a.id);
        const dec = secret.decryptRows([r], cfg.credKeyFile)[0] || r;
        try { await mt.addChannelPaths(cfg, dec); } catch (_) {}
      }
    }
    return { ok: true, added: added.map((x) => ({ id: x.id, idx: x.idx, name: x.name })), failed };
  });

  app.put('/api/channels/:id', async (ctx) => {
    requireRole(ctx, ['admin', 'operator']);
    const id = Number(ctx.params.id);
    const d = db.get();
    const cur = d.get('SELECT * FROM channels WHERE id=?', id);
    if (!cur) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, cur.idx)) throw new HttpError(403, '无权修改该通道');

    const v = validate(ctx.body, cur, cfg.credKeyFile);
    if (v.main_url !== undefined) {
      assertNoDuplicate(d, secret.decryptUrl(v.main_url, cfg.credKeyFile), id, cfg.credKeyFile);
    }
    if (v.idx !== undefined && v.idx !== cur.idx) {
      const dup = d.get('SELECT id FROM channels WHERE idx=? AND id<>?', v.idx, id);
      if (dup) throw new HttpError(400, '通道号 ' + v.idx + ' 已被占用');
    }

    const fields = Object.keys(v);
    if (!fields.length) return { ok: true, item: rowToApi(cur, states.map, cfg.credKeyFile) };

    const sets = fields.map((f) => f + '=?').join(', ');
    const params = fields.map((f) => v[f]);
    params.push(Date.now(), id);
    d.run('UPDATE channels SET ' + sets + ', updated_at=? WHERE id=?', ...params);

    audit(ctx, 'channel-edit', '通道 ' + cur.idx, JSON.stringify(v));
    // 路径级应用：只动这一路，不重启整进程，其他通道不受影响（v1.21.3 无全局 reload）。
    const all = secret.decryptRows(listAll(), cfg.credKeyFile);
    mt.writeConfig(cfg, all);
    try { require('../media/rtsp-proxy').reload(cfg, all, false); } catch (e) { log.warn('RTSP 拉流代理重建失败：' + (e && e.message ? e.message : e)); }
    const decryptedCur = secret.decryptRows([cur], cfg.credKeyFile)[0] || cur;
    const row = d.get('SELECT * FROM channels WHERE id=?', id);
    const decryptedNew = secret.decryptRows([row], cfg.credKeyFile)[0] || row;
    try { await mt.removeLivePaths(cfg, [decryptedCur]); } catch (_) {}
    try { await mt.addChannelPaths(cfg, decryptedNew); } catch (_) {}
    log.info('修改通道 ' + cur.idx + ' ' + cur.name);
    return { ok: true, item: rowToApi(row, states.map, cfg.credKeyFile) };
  });

  app.del('/api/channels/:id', async (ctx) => {
    requireRole(ctx, ['admin']);
    const id = Number(ctx.params.id);
    const d = db.get();
    const cur = d.get('SELECT * FROM channels WHERE id=?', id);
    if (!cur) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, cur.idx)) throw new HttpError(403, '无权删除该通道');
    d.run('DELETE FROM channels WHERE id=?', id);
    d.run('DELETE FROM schedules WHERE channel_id=?', id);
    d.run('DELETE FROM recordings WHERE channel_id=?', id);
    // 配置落盘：去掉被删通道，下次引擎重启不会把它复活
    const decryptedCur = secret.decryptRows([cur], cfg.credKeyFile)[0] || cur;
    const remaining = secret.decryptRows(listAll(), cfg.credKeyFile);
    mt.writeConfig(cfg, remaining);
    // 拉流代理只保留剩余通道，停掉被删通道的 ffmpeg 推流
    try { require('../media/rtsp-proxy').reload(cfg, remaining, true); } catch (e) { log.warn('RTSP 拉流代理重建失败：' + (e && e.message ? e.message : e)); }
    // 关键：只撤回被删通道在 MediaMTX 运行时的 path，不动其他通道、不重启整服务。
    // v1.21.3 没有 /v3/config/reload，原写法会整进程重启，把其他通道的实况/录像一起带断。
    try { await mt.removeLivePaths(cfg, [decryptedCur]); } catch (_) {}
    audit(ctx, 'channel-delete', '通道 ' + cur.idx, cur.name);
    log.info('删除通道 ' + cur.idx + ' ' + cur.name);
    return { ok: true };
  });

  // 启用/停用
  app.post('/api/channels/:id/toggle', async (ctx) => {
    requireRole(ctx, ['admin', 'operator']);
    const id = Number(ctx.params.id);
    const d = db.get();
    const cur = d.get('SELECT * FROM channels WHERE id=?', id);
    if (!cur) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, cur.idx)) throw new HttpError(403, '无权操作该通道');
    const on = ctx.body.enabled === undefined ? !cur.enabled : !!ctx.body.enabled;
    d.run('UPDATE channels SET enabled=?, updated_at=? WHERE id=?', on ? 1 : 0, Date.now(), id);
    audit(ctx, on ? 'channel-enable' : 'channel-disable', '通道 ' + cur.idx, cur.name);
    // 路径级应用：启用=只加这一路，停用=只撤这一路，不重启整进程，其他通道不受影响。
    const all = secret.decryptRows(listAll(), cfg.credKeyFile);
    mt.writeConfig(cfg, all);
    try { require('../media/rtsp-proxy').reload(cfg, all, false); } catch (e) { log.warn('RTSP 拉流代理重建失败：' + (e && e.message ? e.message : e)); }
    const decryptedCur = secret.decryptRows([cur], cfg.credKeyFile)[0] || cur;
    if (on) { try { await mt.addChannelPaths(cfg, decryptedCur); } catch (_) {} }
    else { try { await mt.removeLivePaths(cfg, [decryptedCur]); } catch (_) {} }
    return { ok: true, enabled: on };
  });

  // 录像计划
  app.get('/api/channels/:id/schedule', (ctx) => {
    requireAuth(ctx);
    const id = Number(ctx.params.id);
    const d = db.get();
    const ch = d.get('SELECT id,idx,name FROM channels WHERE id=?', id);
    if (!ch) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, ch.idx)) throw new HttpError(403, '无权查看该通道计划');
    const rows = d.all('SELECT dow,hour,mode FROM schedules WHERE channel_id=?', id);
    // 7 行：0..6 = 周一…周日（前端画布顺序）
    const grid = [];
    for (let dow = 0; dow < 7; dow++) grid.push(new Array(24).fill('off'));
    for (const r of rows) {
      if (grid[r.dow]) grid[r.dow][r.hour] = r.mode;
    }
    return { ok: true, channel: ch, grid };
  });

  app.put('/api/channels/:id/schedule', (ctx) => {
    requireRole(ctx, ['admin', 'operator']);
    const id = Number(ctx.params.id);
    const d = db.get();
    const ch = d.get('SELECT id,idx FROM channels WHERE id=?', id);
    if (!ch) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, ch.idx)) throw new HttpError(403, '无权修改该通道计划');
    const grid = ctx.body.grid;
    // 只接受 7 行（周一～周日），多出来的行一律拒掉，避免写进无效 dow
    if (!Array.isArray(grid) || grid.length !== 7) {
      throw new HttpError(400, '计划格式不正确');
    }

    d.tx(() => {
      for (let dow = 0; dow < grid.length; dow++) {
        const row = grid[dow];
        if (!Array.isArray(row) || row.length !== 24) throw new HttpError(400, '第 ' + dow + ' 行计划格式不正确');
        for (let h = 0; h < 24; h++) {
          const m = String(row[h]);
          if (!['off', 'timed', 'motion'].includes(m)) throw new HttpError(400, '录像类型不正确');
          d.run('INSERT OR REPLACE INTO schedules (channel_id,dow,hour,mode) VALUES (?,?,?,?)', id, dow, h, m);
        }
      }
    });
    audit(ctx, 'schedule-save', '通道 ' + ch.idx, '');
    // 保存后立刻重算录像开关，不必等下一轮 30 秒调度
    scheduler.evaluateRecord(cfg).catch((e) => log.warn('录像计划重算失败：' + e.message));
    return { ok: true, applied: true };
  });

  /**
   * 编辑通道时前端只拿到掩码地址（admin:***@host/path）。
   * 测试连接 / 读 ONVIF 需要真实凭据，这里按 channelId 从库中密文补回密码，
   * 密码不经过浏览器，也不写日志。
   */
  function savedRow(ctx, channelId) {
    const id = Number(channelId);
    if (!id) return null;
    const row = db.get().get('SELECT * FROM channels WHERE id=?', id);
    if (!row) return null;
    if (!access.canAccess(ctx.user, row.idx)) throw new HttpError(403, '无权访问该通道');
    return row;
  }

  // 连通性测试（不需要先保存）
  app.post('/api/channels/probe', async (ctx) => {
    requireAuth(ctx);
    let url = normalizeUrl(ctx.body.url);
    if (!url) throw new HttpError(400, '请填写要测试的地址');
    if (secret.hasMask(url)) {
      const row = savedRow(ctx, ctx.body.channelId);
      if (!row) throw new HttpError(400, '请先填写摄像机密码再测试');
      url = secret.restoreMask(url, row.main_url, cfg.credKeyFile);
    }
    const scanCfg = cfg.scan || {};
    const timeoutMs = Math.max(1000, Math.min(30000,
      parseInt(ctx.body.timeoutMs, 10) || scanCfg.probeTimeoutMs || 5000));
    const t0 = Date.now();
    const r = await rtsp.probe(url, timeoutMs);
    return {
      ok: true,
      result: Object.assign({}, r, { elapsed: Date.now() - t0, timeoutMs }),
    };
  });

  /** 通道离线时就地诊断：用库里已存的真实凭据重测一次，给出可执行的中文原因 */
  app.post('/api/channels/:id/diagnose', async (ctx) => {
    requireAuth(ctx);
    const id = Number(ctx.params.id);
    const row = db.get().get('SELECT * FROM channels WHERE id=?', id);
    if (!row) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, row.idx)) throw new HttpError(403, '无权诊断该通道');
    const url = secret.decryptUrl(row.main_url, cfg.credKeyFile);
    if (!url) throw new HttpError(400, '该通道没有码流地址');
    const r = await rtsp.probe(url, (cfg.scan && cfg.scan.probeTimeoutMs) || 5000);
    let hint = '';
    if (!r.online) hint = '检查摄像机是否通电联网、IP 与 RTSP 端口是否正确、防火墙是否放行';
    else if (r.authFailed) hint = '检查摄像机账号密码；若确认无误，请在摄像机网页里校准设备时间';
    else if (r.reason && r.reason.indexOf('描述失败') >= 0) hint = '码流路径可能不对，请选厂商模板重新生成或查说明书';
    audit(ctx, 'channel-diagnose', '通道 ' + row.idx, secret.scrub(r.reason || ''));
    return { ok: true, channel: { id, idx: row.idx, name: row.name }, result: r, hint };
  });

  // 设备发现：ONVIF 组播发现 + TCP 端口扫描并行，合并结果
  // 只靠组播会漏掉没开 ONVIF 的设备，只靠端口扫描又拿不到型号和码流地址
  app.post('/api/channels/discover', async (ctx) => {
    requireRole(ctx, ['admin', 'operator']);
    const onvif = require('../net/onvif');
    const tcp = require('../net/discover');
    const scanCfg = cfg.scan || {};
    // 网页「网络配置 → 设备发现」里可人工指定；留空则按网卡真实掩码自动扫描
    const cidr = String(ctx.body.cidr || '').trim() || scanCfg.subnets || '';
    const ports = String(ctx.body.ports || '').trim() || scanCfg.ports || '554';
    const maxHosts = parseInt(ctx.body.maxHosts, 10) || scanCfg.maxHosts || 512;
    const timeoutMs = parseInt(ctx.body.timeoutMs, 10) || 4500;

    // 网页「网络配置」里的 ONVIF 自动发现开关：关掉后只做端口扫描
    const useOnvif = cfg.onvifDiscover !== false;
    const [onvifItems, tcpHits] = await Promise.all([
      useOnvif ? onvif.discover({ cidr, timeoutMs, maxHosts }) : Promise.resolve([]),
      tcp.scan(cidr, 5000, { ports, maxHosts }).catch(() => []),
    ]);

    let items = onvifItems.slice();
    const seen = new Set(items.map((i) => i.ip));

    // 补上「开了 554 但没应答组播」的主机，再探一次 ONVIF 服务是否存在
    const extras = tcpHits.filter((h) => !seen.has(h.ip));
    if (extras.length) {
      const extraItems = await Promise.all(extras.map(async (h) => {
        const xaddr = 'http://' + h.ip + '/onvif/device_service';
        let isOnvif = false;
        if (useOnvif) {
          try { isOnvif = await onvif.probeService(xaddr, 1500); } catch (_) {}
        }
        return {
          ip: h.ip,
          xaddr: isOnvif ? xaddr : '',
          name: '',
          hardware: '',
          types: '',
          location: '',
          onvif: isOnvif,
          source: isOnvif ? 'probe' : 'rtsp',
          port: h.port,
          codec: h.codec || '',
          suggestedUrl: h.suggestedUrl || '',
        };
      }));
      items = items.concat(extraItems);
    }

    // 同一 IP 只留一条，ONVIF 的优先
    const byIp = new Map();
    for (const it of items) {
      const old = byIp.get(it.ip);
      if (!old || (!old.onvif && it.onvif)) byIp.set(it.ip, it);
    }
    items = Array.from(byIp.values()).sort((a, b) => {
      if (a.onvif !== b.onvif) return a.onvif ? -1 : 1;
      return a.ip.localeCompare(b.ip, 'en', { numeric: true });
    });

    const ovCount = items.filter((i) => i.onvif).length;
    const mode = !items.length ? 'none' : (ovCount === items.length ? 'onvif' : (ovCount ? 'mixed' : 'rtsp'));

    // 诊断信息：把飞牛本机 IP 与本次实际扫描的网段透传给前端，
    // 扫描为空时直接告诉用户「我扫了哪个段、我的 IP 是什么」，避免盲目猜网段。
    const selfIps = tcp.localSubnets().map((s) => s.ip);
    const scanned = cidr
      ? cidr.split(/[,，;；\s]+/).filter(Boolean)
      : tcp.localSubnets().map((s) => s.cidr);

    log.info('设备发现（' + mode + '）：ONVIF ' + ovCount + ' 台 / 共 ' + items.length + ' 台；飞牛IP ' + selfIps.join(',') + '；扫描段 ' + scanned.join(','));
    return { ok: true, mode, items, selfIps, scanned };
  });

  /* ---------------- 云台（PTZ） ---------------- */
  // 服务地址与 profile token 只在首次用到时解析一次，之后缓存在内存里，
  // 否则每按一下方向键都要先发两个 SOAP 请求，手感会很迟钝。
  const ptzCache = new Map();

  function ptzCreds(row) {
    const plain = secret.decryptUrl(row.main_url, cfg.credKeyFile);
    let host = '', user = '', pass = '';
    try {
      const u = new URL(plain);
      host = u.hostname.replace(/^\[/, '').replace(/\]$/, '');
      user = decodeURIComponent(u.username || '');
      pass = decodeURIComponent(u.password || '');
    } catch (_) {}
    const xaddr = row.onvif_xaddr ||
      (host ? 'http://' + host + '/onvif/device_service' : '');
    // stored = 库里真正存的地址（可能是空）。云台那边不能直接用上面的兜底值：
    // 兜底值按 80 端口拼，而不少设备 ONVIF 并不在 80（这批赛达在 8000），
    // 于是「库里没存过」和「存了 80」两种情况被混为一谈，永远探不到真端口。
    return { xaddr, host, stored: String(row.onvif_xaddr || ''), creds: user ? { username: user, password: pass } : null };
  }

  // ONVIF 服务的实际端口各厂商不统一：多数在 80，但这批赛达 IPC 放在 8000，
  // 另有 8080 / 2020 / 8899 等。手动填 RTSP 地址添加的通道没有 onvif_xaddr
  // （表单只在「接入协议 = ONVIF」时才存它），早先一律按 80 拼，遇到非 80 的设备
  // 云台就永远提示「不可用」，而界面上也没有可填端口的入口。
  // 这里按常见端口并行探一次，探到就写回 channels.onvif_xaddr，之后不再探。
  const ONVIF_PORT_CANDIDATES = [80, 8000, 8080, 2020, 8899];
  const onvifProbeCache = new Map(); // host -> { xaddr, reason, at }
  const PROBE_TTL = 10 * 60 * 1000;      // 探到的地址：10 分钟内不再探
  const PROBE_FAIL_TTL = 60 * 1000;      // 没探到：只记 60 秒，用户去设备上开了 ONVIF 后能马上重试

  function onvifAddrOf(host, port) {
    return 'http://' + host + (port === 80 ? '' : ':' + port) + '/onvif/device_service';
  }

  /** 在常见端口上找 ONVIF 设备服务；返回地址，都找不到则抛错 */
  async function guessOnvifXaddr(host, creds) {
    const hit = onvifProbeCache.get(host);
    if (hit && Date.now() - hit.at < (hit.xaddr ? PROBE_TTL : PROBE_FAIL_TTL)) {
      if (hit.xaddr) return hit.xaddr;
      throw new HttpError(400, hit.reason || '设备 ONVIF 端口未开放');
    }
    const onvif = require('../net/onvif');
    const cands = ONVIF_PORT_CANDIDATES.map((p) => onvifAddrOf(host, p));
    // 认证失败也算「这个端口有 ONVIF」—— 说明地址对了，只是账号密码不对
    let authUrl = '';
    let authErr = null;
    const results = await Promise.all(cands.map(async (u) => {
      try {
        await onvif.listProfiles(u, creds, 1500);
        return { url: u, ok: true };
      } catch (e) {
        if (e && e.code === 'AUTH') { if (!authUrl) { authUrl = u; authErr = e; } }
        return { url: u, ok: false, err: e };
      }
    }));
    const win = results.find((r) => r.ok);
    if (win) {
      onvifProbeCache.set(host, { xaddr: win.url, at: Date.now() });
      return win.url;
    }
    if (authUrl) {
      onvifProbeCache.set(host, { xaddr: authUrl, at: Date.now() });
      const err = new Error(authErr && authErr.message ? authErr.message : '设备要求认证');
      err.code = 'AUTH';
      throw err;
    }
    const reason = '设备 ONVIF 端口未开放（已试 80 / 8000 / 8080 / 2020 / 8899）。' +
      '请在设备端开启 ONVIF，或在通道编辑里把「接入协议」改为 ONVIF 并填正确端口。';
    onvifProbeCache.set(host, { xaddr: '', reason, at: Date.now() });
    throw new HttpError(400, reason);
  }

  async function resolvePtz(row) {
    const hit = ptzCache.get(row.id);
    if (hit && hit.token && hit.svc) return hit;
    const onvif = require('../net/onvif');
    const info = ptzCreds(row);
    const creds = info.creds;
    let xaddr = info.stored;

    // 库里没存过 ONVIF 地址（手动填 RTSP 添加的通道都是这种）时，
    // 不能直接按 80 拼 —— 先按常见端口探一遍，探到再写回库。
    if (!xaddr) {
      if (!info.host) throw new HttpError(400, '该通道没有 ONVIF 地址，无法使用云台');
      xaddr = await guessOnvifXaddr(info.host, creds);
    }

    const svc = await onvif.ptzService(xaddr, creds, 6000);
    let token = row.ptz_token || '';
    if (!token) {
      const profs = await onvif.listProfiles(xaddr, creds, 6000);
      if (!profs.length) throw new HttpError(400, '设备没有返回可用的媒体配置，无法控制云台');
      const isMain = (p) => /main|major|主码/i.test(p.name || '');
      const pick = profs.find(isMain) ||
        profs.slice().sort((a, b) => (b.width * b.height) - (a.width * a.height))[0];
      token = pick.token;
      try { db.get().run('UPDATE channels SET ptz_token=? WHERE id=?', token, row.id); } catch (_) {}
    }
    if (!row.onvif_xaddr && xaddr) {
      try { db.get().run('UPDATE channels SET onvif_xaddr=? WHERE id=?', xaddr, row.id); } catch (_) {}
    }
    const out = { svc, token, creds, xaddr };
    ptzCache.set(row.id, out);
    return out;
  }

  // 云台能力探测：前端打开面板时先问一次，避免对不支持的通道显示一堆按钮
  app.get('/api/channels/:id/ptz', async (ctx) => {
    requireAuth(ctx);
    const row = db.get().get('SELECT * FROM channels WHERE id=?', Number(ctx.params.id));
    if (!row) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, row.idx)) throw new HttpError(403, '无权访问该通道');
    const onvif = require('../net/onvif');
    try {
      const p = await resolvePtz(row);
      let presets = [];
      try { presets = await onvif.ptzPresets(p.svc, p.creds, p.token, 5000); } catch (_) {}
      return { ok: true, available: true, presets, token: p.token };
    } catch (e) {
      ptzCache.delete(row.id);
      return {
        ok: true, available: false,
        reason: e.code === 'AUTH' ? '设备拒绝访问：云台需要单独授权该账号' : (e.message || '设备不支持云台'),
      };
    }
  });

  // 下发动作：方向按住即连续移动，松开调 stop
  app.post('/api/channels/:id/ptz', async (ctx) => {
    requireRole(ctx, ['admin', 'operator']);
    const row = db.get().get('SELECT * FROM channels WHERE id=?', Number(ctx.params.id));
    if (!row) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, row.idx)) throw new HttpError(403, '无权操作该通道');

    const body = ctx.body || {};
    const action = String(body.action || '').toLowerCase();
    const DIR = {
      up: [0, 1, 0], down: [0, -1, 0], left: [-1, 0, 0], right: [1, 0, 0],
      upleft: [-0.7, 0.7, 0], upright: [0.7, 0.7, 0], downleft: [-0.7, -0.7, 0], downright: [0.7, -0.7, 0],
      zoomin: [0, 0, 1], zoomout: [0, 0, -1],
    };
    const onvif = require('../net/onvif');
    let p;
    try {
      p = await resolvePtz(row);
    } catch (e) {
      ptzCache.delete(row.id);
      throw new HttpError(400, e.code === 'AUTH' ? '设备拒绝访问：请检查摄像机账号密码' : (e.message || '云台不可用'));
    }

    const sp = Math.min(1, Math.max(0.1, Number(body.speed) || 0.6));
    try {
      if (action === 'stop') {
        await onvif.ptzCommand(p.svc, p.creds, p.token, 'stop', {});
      } else if (action === 'home') {
        await onvif.ptzCommand(p.svc, p.creds, p.token, 'home', {});
      } else if (action === 'preset') {
        await onvif.ptzCommand(p.svc, p.creds, p.token, 'preset', { preset: body.preset });
      } else if (action === 'setpreset') {
        await onvif.ptzCommand(p.svc, p.creds, p.token, 'setpreset',
          { preset: body.preset, name: body.name });
      } else if (DIR[action]) {
        const d = DIR[action];
        await onvif.ptzCommand(p.svc, p.creds, p.token, 'move',
          { x: d[0] * sp, y: d[1] * sp, z: d[2] * sp });
      } else {
        throw new HttpError(400, '不支持的云台动作');
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(400, '云台指令未执行：' + (e.message || '设备无响应'));
    }
    return { ok: true, action };
  });

  /* ---------------- 设备校时 ---------------- */

  /**
   * 读设备时间与服务器时间的偏差（只读，不改配置）。
   *
   * 摄像机时间跑偏会连带出三个问题：
   *   1) 录像文件名的时间戳错位，回放时间轴跟画面对不上；
   *   2) ONVIF 认证失败 —— WS-Security 的 Created 与设备时间差太多会被判过期；
   *   3) 画面 OSD 时间与手机/服务器的时间不一致，用户以为网络卡了。
   * 所以先让用户看清差多少，再决定要不要写。
   */
  app.get('/api/channels/:id/time', async (ctx) => {
    requireAuth(ctx);
    const row = db.get().get('SELECT * FROM channels WHERE id=?', Number(ctx.params.id));
    if (!row) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, row.idx)) throw new HttpError(403, '无权访问该通道');
    const onvif = require('../net/onvif');
    const { xaddr, creds } = ptzCreds(row);
    if (!xaddr) throw new HttpError(400, '该通道没有 ONVIF 地址，无法读取设备时间');

    const t0 = Date.now();
    let info;
    try {
      info = await onvif.getDeviceTime(xaddr, creds, 6000);
    } catch (e) {
      if (e.code === 'AUTH') {
        throw new HttpError(403, '摄像机拒绝账号密码，请先在后台修正通道密码', 'DEVICE_AUTH_FAILED');
      }
      throw new HttpError(400, '读取设备时间失败：' + (e.message || '设备无响应'), 'DEVICE_TIME_FAILED');
    }
    const t1 = Date.now();
    // 用往返中点当"读的那一刻"，把网络延迟从偏差里扣掉
    const serverMs = Math.round((t0 + t1) / 2);
    return {
      ok: true,
      device: info.date.toISOString(),
      tz: info.tz,
      type: info.type,
      server: new Date(serverMs).toISOString(),
      skewSec: Math.round((info.date.getTime() - serverMs) / 1000),
      rttMs: t1 - t0,
    };
  });

  /**
   * 把设备时间校准到服务器时间（或按人工指定的偏移量校准）。
   *
   * body: { mode: 'server' | 'offset', offsetSec?: number }
   *   - server：直接写服务器当前时间（最常用）
   *   - offset：写成「服务器时间 + offsetSec 秒」，用于个别用户希望摄像机
   *     与某台上级设备保持固定差值的情况（不硬编码，留给人工决定）
   *
   * 写完必须回读确认：有些设备会返回成功但实际没生效（固件 bug / 只读账号）。
   */
  app.post('/api/channels/:id/time', async (ctx) => {
    requireRole(ctx, ['admin']);
    const row = db.get().get('SELECT * FROM channels WHERE id=?', Number(ctx.params.id));
    if (!row) throw new HttpError(404, '通道不存在');
    const onvif = require('../net/onvif');
    const { xaddr, creds } = ptzCreds(row);
    if (!xaddr) throw new HttpError(400, '该通道没有 ONVIF 地址，无法校时');

    const body = ctx.body || {};
    const mode = body.mode === 'offset' ? 'offset' : 'server';
    const offsetSec = Math.max(-2592000, Math.min(2592000, Math.round(Number(body.offsetSec) || 0)));

    let before = null;
    try { before = await onvif.getDeviceTime(xaddr, creds, 6000); } catch (_) { before = null; }

    // 沿用设备原来的时区：改 UTC 时刻即可，时区串乱改会让设备自己的 OSD 显示差 8 小时
    const tz = (before && before.tz) || onvif.posixTz(-new Date().getTimezoneOffset());
    const target = new Date(Date.now() + (mode === 'offset' ? offsetSec * 1000 : 0));

    try {
      await onvif.setDeviceTime(xaddr, creds, target, tz, 8000);
    } catch (e) {
      if (e.code === 'AUTH') {
        throw new HttpError(403, '设备拒绝改时间：当前账号没有校时权限（需管理员）', 'DEVICE_AUTH_FAILED');
      }
      throw new HttpError(400,
        '设备未接受校时指令：' + (e.message || '设备不支持 ONVIF 手动校时') +
        '；若该型号只接受 NTP，请在摄像机网页里配置 NTP 服务器', 'DEVICE_TIME_FAILED');
    }

    // 回读确认（设备写时间后可能有一两秒内部刷新，留一点余量）
    await new Promise((r) => setTimeout(r, 800));
    let after = null;
    try { after = await onvif.getDeviceTime(xaddr, creds, 6000); } catch (_) { after = null; }
    const afterSkewSec = after ? Math.round((after.date.getTime() - Date.now()) / 1000) : null;
    const beforeSkewSec = before ? Math.round((before.date.getTime() - Date.now()) / 1000) : null;

    audit(ctx, 'channel-sync-time', '通道 ' + row.idx,
      '偏差 ' + (beforeSkewSec === null ? '未知' : beforeSkewSec + 's') +
      ' → ' + (afterSkewSec === null ? '未知' : afterSkewSec + 's'));

    const okApplied = afterSkewSec !== null && Math.abs(afterSkewSec) <= 5;
    return {
      ok: true,
      applied: okApplied,
      mode,
      tz,
      beforeSkewSec,
      afterSkewSec,
      message: okApplied ? '设备时间已校准'
        : '已下发指令，但回读偏差仍有 ' + (afterSkewSec === null ? '未知' : Math.abs(afterSkewSec) + ' 秒') +
          '；设备可能只接受 NTP 对时',
    };
  });

  /* ---------------- 摄像机编码配置：分辨率 / 码率 / 帧率 / I 帧间隔 ---------------- */

  /**
   * 读一路摄像机的编码配置与可选范围。
   *
   * 这里读的是**摄像机自己的编码器**，不是 NVR 的显示设置。改它等于登录摄像机
   * 网页后台改，只是不必另外开页面。可选项由设备决定，不能在前端写死。
   */
  app.get('/api/channels/:id/encoder', async (ctx) => {
    requireAuth(ctx);
    const row = db.get().get('SELECT * FROM channels WHERE id=?', Number(ctx.params.id));
    if (!row) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, row.idx)) throw new HttpError(403, '无权访问该通道');

    const onvif = require('../net/onvif');
    const { xaddr, creds } = ptzCreds(row);
    if (!xaddr) throw new HttpError(400, '该通道没有 ONVIF 地址，无法读取编码配置');

    let mediaUrl = '';
    let list = [];
    try {
      mediaUrl = await onvif.mediaService(xaddr, creds, 6000);
      list = await onvif.getEncoderConfigs(mediaUrl, creds, 8000);
    } catch (e) {
      if (e.code === 'AUTH') {
        throw new HttpError(403, '摄像机拒绝账号密码，请先在后台修正通道密码', 'DEVICE_AUTH_FAILED');
      }
      throw new HttpError(400, '读取编码配置失败：' + (e.message || '设备无响应'), 'DEVICE_ENCODER_FAILED');
    }
    if (!list.length) throw new HttpError(400, '设备没有返回任何编码配置', 'DEVICE_ENCODER_FAILED');

    // 哪个 token 对应哪个 profile：用它才能准确标出「主码流 / 子码流」
    const pmap = await onvif.profileEncoderMap(mediaUrl, creds, 6000);
    const byArea = list.slice().sort((a, b) => (b.width * b.height) - (a.width * a.height));
    const items = list.map((c) => {
      const pm = pmap.get(c.token) || {};
      const nm = String(pm.profileName || c.name || '');
      let role = 'other';
      if (/main|major|主码/i.test(nm)) role = 'main';
      else if (/sub|minor|子码/i.test(nm)) role = 'sub';
      return Object.assign({}, c, {
        _inner: undefined,
        role,
        profileToken: pm.profileToken || '',
        profileName: pm.profileName || '',
      });
    });
    // 设备没给出名字线索时，按面积兜底：最大的是主码流，次大的是子码流
    if (!items.some((i) => i.role === 'main')) {
      const big = byArea[0];
      if (big) items.forEach((i) => { if (i.token === big.token) i.role = 'main'; });
      const rest = byArea.filter((i) => i.token !== (big && big.token));
      if (rest[0]) items.forEach((i) => { if (i.token === rest[0].token && i.role !== 'main') i.role = 'sub'; });
    }

    const pick = items.find((i) => i.role === 'main') || items[0];
    // 实际流编码：配置查询在部分固件上陈旧（实测赛达：实际已切 H.265，配置接口仍报 H.264）。
    // 一并返回给前端，让它显示/比对真实编码，否则用户看到旧值、下拉选「相同值」时前端不会下发 encoding。
    const pathLive = mt.pathName({ idx: row.idx }, 'main');
    const liveSt = states && states.map && states.map[pathLive];
    const liveCodec = access.codecOf(liveSt && liveSt.tracks);   // 'H.264' / 'H.265' / ''
    encoderCache.set(row.id, { width: pick.width, height: pick.height, fps: pick.fps, bitrate: pick.bitrate });
    let options = null;
    try {
      options = await onvif.getEncoderOptions(mediaUrl, creds, pick.profileToken, 8000);
    } catch (_) { options = null; }   // 设备不支持查选项时，前端退化成只读展示

    return {
      ok: true,
      channel: { id: row.id, idx: row.idx, name: row.name },
      xaddr,
      items,
      options,
      pickedToken: pick.token,
      pickedEncoding: pick.encoding,
      liveCodec,   // 实际流编码：优先于陈旧的 pickedEncoding，供前端显示与比对
    };
  });

  /**
   * 改一路摄像机的编码配置。
   *
   * 允许改：分辨率、码率、帧率、I 帧间隔、画质等级、编码格式（H.264 ↔ H.265）。
   * 编码切换曾经刻意禁用（HLS 输出与手机端解码可能失配），但手机端现在已有
   * 解码能力预判 + 自动降子码流 + 回放按需转码三重兜底，切换编码后最坏结果
   * 是「老手机自动走兼容通道」而不是黑屏，风险可控，故放开。
   * 代价必须讲清楚：录像文件会出现新旧编码混存；切到 H.265 后解不了 H.265 的
   * 设备回放要吃转码 CPU。建议在录像空档期切换。
   *
   * 写完必须回读确认，因为部分设备会「返回成功但没真生效」（固件 bug 或只读账号）；
   * 编码切换不少设备根本不支持（只认自家私有接口），回读不一致就如实报告。
   */
  app.put('/api/channels/:id/encoder', async (ctx) => {
    requireRole(ctx, ['admin']);
    const row = db.get().get('SELECT * FROM channels WHERE id=?', Number(ctx.params.id));
    if (!row) throw new HttpError(404, '通道不存在');

    const body = ctx.body || {};
    const token = String(body.token || '').trim();
    if (!token) throw new HttpError(400, '缺少编码配置 token');

    const num = (v, lo, hi) => {
      if (v === undefined || v === null || v === '') return undefined;
      const n = Math.round(Number(v));
      if (!Number.isFinite(n)) return undefined;
      return Math.min(hi, Math.max(lo, n));
    };
    // 编码格式：前端传展示名（H.264/H.265）或设备原始名（H264/H265）都收
    const RAW_ENC = { 'H.264': 'H264', 'H.265': 'H265', 'H264': 'H264', 'H265': 'H265' };
    const encRaw = RAW_ENC[String(body.encoding || '').trim()];
    if (body.encoding !== undefined && body.encoding !== '' && !encRaw) {
      throw new HttpError(400, '编码格式只支持在 H.264 与 H.265 之间切换');
    }
    const patch = {
      encoding: encRaw,
      width: num(body.width, 64, 8192),
      height: num(body.height, 64, 8192),
      fps: num(body.fps, 1, 60),
      bitrate: num(body.bitrate, 16, 102400),
      gop: num(body.gop, 1, 300),
      quality: num(body.quality, 0, 10),
    };
    // 宽高必须成对给：只给宽会让设备按老比例算出奇怪的分辨率
    if ((patch.width && !patch.height) || (!patch.width && patch.height)) {
      throw new HttpError(400, '分辨率必须同时提供宽和高');
    }
    const touched = Object.keys(patch).filter((k) => patch[k] !== undefined);
    if (!touched.length) throw new HttpError(400, '没有要修改的项');

    const onvif = require('../net/onvif');
    const { xaddr, creds } = ptzCreds(row);
    if (!xaddr) throw new HttpError(400, '该通道没有 ONVIF 地址，无法调整编码配置');

    let mediaUrl = '';
    let before = null;
    try {
      mediaUrl = await onvif.mediaService(xaddr, creds, 6000);
      const list = await onvif.getEncoderConfigs(mediaUrl, creds, 8000);
      before = list.find((c) => c.token === token) || null;
    } catch (e) {
      if (e.code === 'AUTH') {
        throw new HttpError(403, '摄像机拒绝账号密码，请先在后台修正通道密码', 'DEVICE_AUTH_FAILED');
      }
      throw new HttpError(400, '读取编码配置失败：' + (e.message || '设备无响应'), 'DEVICE_ENCODER_FAILED');
    }
    if (!before) throw new HttpError(400, '设备上没有该编码配置（' + token + '）');

    // 实际流编码比配置回读更可信：部分固件（实测赛达）配置接口陈旧——实际流已切到 H.265，
    // GetVideoEncoderConfigurations 却仍报 H.264。下发前先读一次，用来判断「是否必须强制写入」。
    const pathMainLive = mt.pathName({ idx: row.idx }, 'main');
    const readLiveCodec = () => {
      const st = states && states.map && states.map[pathMainLive];
      return access.codecOf(st && st.tracks);
    };
    const liveCodecBefore = readLiveCodec();
    const wantCodec = patch.encoding ? (patch.encoding === 'H265' ? 'H.265' : 'H.264') : '';
    // 目标编码 ≠ 实际流（或读不到实际流）→ 配置接口可能陈旧，必须强制下发，
    // 否则 setEncoderConfig 逐字段比对会以为「本来就是目标值」直接 noop 跳过 → 改不回来。
    const forceEncoding = !!patch.encoding &&
      (!liveCodecBefore || liveCodecBefore.replace('.', '').toUpperCase() !== patch.encoding);

    let result;
    try {
      result = await onvif.setEncoderConfig(mediaUrl, creds, token, patch, 15000, forceEncoding);
    } catch (e) {
      if (e.code === 'AUTH') {
        throw new HttpError(403, '设备拒绝修改：当前账号没有编码配置权限（需管理员）', 'DEVICE_AUTH_FAILED');
      }
      throw new HttpError(400,
        '设备未接受修改：' + (e.message || '设备不支持 ONVIF 写入编码配置') +
        '；若该型号只允许在摄像机网页里改，请登录设备后台调整', 'DEVICE_ENCODER_FAILED');
    }

    // 回读确认：设备改完编码器会有一两秒的重新初始化
    await new Promise((r) => setTimeout(r, 1200));
    let after = null;
    try {
      const list2 = await onvif.getEncoderConfigs(mediaUrl, creds, 8000);
      after = list2.find((c) => c.token === token) || null;
    } catch (_) { after = null; }

    // 编码器重启后流切换比配置回读慢几秒：轮询实际流最多约 7 秒，等它切到目标值。
    let liveCodec = readLiveCodec();
    if (patch.encoding) {
      for (let i = 0; i < 7 && liveCodec !== wantCodec; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        liveCodec = readLiveCodec();
      }
    }

    const same = (a, b) => Number(a) === Number(b);
    // ONVIF 配置回读在部分国产固件上「陈旧」——写入已生效、查询仍报旧值
    // （实测赛达 ipc_4m707f2：下发 H265 后 GetVideoEncoderConfigurations 仍报 H264，
    //  但 MediaMTX 实际拉到的流已是 H265）。故编码成败以实际流为准（上面已轮询 liveCodec）。
    let verified = !!after;
    if (after) {
      if (patch.encoding) {
        const cfgOk = String(after.rawEncoding || '').toUpperCase() === patch.encoding;
        const liveOk = !!liveCodec && liveCodec.replace('.', '').toUpperCase() === patch.encoding;
        // 实际流优先：读得到就以它为准（配置接口在赛达等固件上陈旧，会「假报成功」）；
        // 只有实在读不到实际流时才退回配置回读兜底。
        verified = verified && (liveCodec ? liveOk : cfgOk);
      }
      if (patch.width) verified = verified && same(after.width, patch.width) && same(after.height, patch.height);
      if (patch.fps !== undefined) verified = verified && same(after.fps, patch.fps);
      if (patch.bitrate !== undefined) verified = verified && same(after.bitrate, patch.bitrate);
      if (patch.gop !== undefined) verified = verified && same(after.gop, patch.gop);
      encoderCache.set(row.id, { width: after.width, height: after.height, fps: after.fps, bitrate: after.bitrate });
    }

    const desc = [];
    if (patch.encoding && before && String(before.rawEncoding || '').toUpperCase() !== patch.encoding) {
      desc.push('编码 ' + (before.encoding || before.rawEncoding) + ' → ' + (patch.encoding === 'H264' ? 'H.264' : 'H.265'));
    }
    if (patch.width) desc.push('分辨率 ' + before.width + 'x' + before.height + ' → ' + patch.width + 'x' + patch.height);
    if (patch.fps !== undefined && patch.fps !== before.fps) desc.push('帧率 ' + before.fps + ' → ' + patch.fps);
    if (patch.bitrate !== undefined && patch.bitrate !== before.bitrate) desc.push('码率 ' + before.bitrate + ' → ' + patch.bitrate + 'kbps');
    if (patch.gop !== undefined && patch.gop !== before.gop) desc.push('I 帧间隔 ' + before.gop + ' → ' + patch.gop);
    audit(ctx, 'channel-set-encoder', '通道 ' + row.idx, desc.join('，') || '无变化');

    return {
      ok: true,
      applied: verified,
      noop: !!result.noop,
      changed: result.changed || [],
      before,
      after,
      liveCodec,   // 实际流编码：前端据此显示，避免配置回读陈旧导致「成功报失败」
      // 改分辨率会让摄像机重启编码器，这一路必然短暂断流，如实告诉前端
      interrupted: !result.noop,
      message: result.noop ? '配置本来就是目标值，无需写入'
        : (verified ? '已生效' : '已下发，但设备回读与实际流均未确认目标值；可能只允许在自身网页里修改'),
    };
  });

  /* ---------------- 摄像机图像画质：亮度/对比度/饱和度/锐度/曝光/白平衡/宽动态/红外夜视 ---------------- */

  /**
   * 读一路摄像机的图像画质设置与可选范围。
   *
   * 与编码配置同一原则：这是**摄像机自己的 ISP 参数**，改它等于登录摄像机网页
   * 后台调画面，只是不必另开页面。可调范围由设备决定（GetOptions），读不出来
   * 的项前端就只展示当前值，绝不写死。图像调整不会断流（不像改分辨率会重启编码器）。
   */
  app.get('/api/channels/:id/imaging', async (ctx) => {
    requireAuth(ctx);
    const row = db.get().get('SELECT * FROM channels WHERE id=?', Number(ctx.params.id));
    if (!row) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, row.idx)) throw new HttpError(403, '无权访问该通道');

    const onvif = require('../net/onvif');
    const { xaddr, creds } = ptzCreds(row);
    if (!xaddr) throw new HttpError(400, '该通道没有 ONVIF 地址，无法读取图像设置');
    if (!creds) throw new HttpError(400, '该通道没有可用的摄像机账号密码');

    let mediaUrl = '';
    let imagingUrl = '';
    let vsToken = '';
    let settings = null;
    let options = null;
    try {
      mediaUrl = await onvif.mediaService(xaddr, creds, 6000);
      imagingUrl = await onvif.imagingService(xaddr, creds, 6000);
      vsToken = await onvif.videoSourceToken(mediaUrl, creds, 6000);
      settings = await onvif.getImagingSettings(imagingUrl, vsToken, creds, 8000);
    } catch (e) {
      if (e.code === 'AUTH') {
        throw new HttpError(403, '摄像机拒绝账号密码，请先在后台修正通道密码', 'DEVICE_AUTH_FAILED');
      }
      // 摄像机自身返回 "End of file or no input / timed out after 2s" 这类图像服务故障：
      // 设备端 Web 服务 2 秒就放弃处理（实测连打 5 次完全一致，重试无用）。这是固件缺陷，
      // 不是账号密码/端口问题，翻译成人话，免得用户误以为密码错了去反复改。
      const m = String(e.message || '');
      const devFault = /end of file|no input|timed out|operation interrupted/i.test(m);
      throw new HttpError(400,
        devFault
          ? '摄像机图像服务故障：设备读取自身画质参数时超时（摄像机固件问题，与密码/端口无关，重试也无效），该摄像机不支持画质调整；不影响实况与录像'
          : '读取图像设置失败：' + (m || '设备无响应'),
        'DEVICE_IMAGING_FAILED');
    }
    try {
      options = await onvif.getImagingOptions(imagingUrl, vsToken, creds, 8000);
    } catch (_) { options = null; }   // 设备不支持查选项时，前端退化成只读展示

    return {
      ok: true,
      channel: { id: row.id, idx: row.idx, name: row.name },
      settings,
      options,
      vsToken,
    };
  });

  /**
   * 改一路摄像机的图像画质。
   *
   * 数值按设备回报的范围收口（越界会被设备拒），模式类字段先按设备支持列表校验；
   * 写完回读确认（部分设备会「返回成功但没生效」），审计日志记录改动明细。
   * 与编码配置不同：图像调整通常**不会**断流，画面即时变化。
   */
  app.put('/api/channels/:id/imaging', async (ctx) => {
    requireRole(ctx, ['admin']);
    const row = db.get().get('SELECT * FROM channels WHERE id=?', Number(ctx.params.id));
    if (!row) throw new HttpError(404, '通道不存在');

    const body = ctx.body || {};
    const onvif = require('../net/onvif');
    const { xaddr, creds } = ptzCreds(row);
    if (!xaddr) throw new HttpError(400, '该通道没有 ONVIF 地址，无法调整图像设置');
    if (!creds) throw new HttpError(400, '该通道没有可用的摄像机账号密码');

    // 先读当前值与可选范围：数值收口、模式校验都以设备说的为准
    let mediaUrl = '';
    let imagingUrl = '';
    let vsToken = '';
    let options = null;
    try {
      mediaUrl = await onvif.mediaService(xaddr, creds, 6000);
      imagingUrl = await onvif.imagingService(xaddr, creds, 6000);
      vsToken = await onvif.videoSourceToken(mediaUrl, creds, 6000);
    } catch (e) {
      if (e.code === 'AUTH') {
        throw new HttpError(403, '摄像机拒绝账号密码，请先在后台修正通道密码', 'DEVICE_AUTH_FAILED');
      }
      throw new HttpError(400, '连接摄像机失败：' + (e.message || '设备无响应'), 'DEVICE_IMAGING_FAILED');
    }
    try {
      options = await onvif.getImagingOptions(imagingUrl, vsToken, creds, 8000);
    } catch (_) { options = null; }

    const clamp = (v, range) => {
      const n = Math.round(Number(v) * 10) / 10;
      if (!Number.isFinite(n)) return undefined;
      if (range && Number.isFinite(range.min) && Number.isFinite(range.max)) {
        return Math.min(range.max, Math.max(range.min, n));
      }
      return n;
    };
    // 模式类：设备给了支持列表就按列表校验，没给就按 ONVIF 标准枚举白名单校验
    const pickMode = (raw, devModes, stdModes) => {
      const v = String(raw || '').trim().toUpperCase();
      if (!v) return undefined;
      const pool = (devModes && devModes.length ? devModes : stdModes).map((m) => String(m).toUpperCase());
      if (pool.indexOf(v) < 0) {
        throw new HttpError(400, '该值设备不支持（可选：' + pool.join(' / ') + '）');
      }
      return v;
    };
    const stdOnOff = ['OFF', 'ON'];
    const patch = {
      brightness: clamp(body.brightness, options && options.brightness),
      colorSaturation: clamp(body.colorSaturation, options && options.colorSaturation),
      contrast: clamp(body.contrast, options && options.contrast),
      sharpness: clamp(body.sharpness, options && options.sharpness),
      exposureMode: pickMode(body.exposureMode, options && options.exposure && options.exposure.modes, ['AUTO', 'MANUAL']),
      exposureLevel: clamp(body.exposureLevel, options && options.exposure && options.exposure.level),
      whiteBalanceMode: pickMode(body.whiteBalanceMode, options && options.whiteBalance && options.whiteBalance.modes, ['AUTO', 'MANUAL']),
      wdrMode: pickMode(body.wdrMode, options && options.wideDynamicRange && options.wideDynamicRange.modes, stdOnOff),
      wdrLevel: clamp(body.wdrLevel, options && options.wideDynamicRange && options.wideDynamicRange.level),
      blcMode: pickMode(body.blcMode, options && options.backlightCompensation && options.backlightCompensation.modes, stdOnOff),
      blcLevel: clamp(body.blcLevel, options && options.backlightCompensation && options.backlightCompensation.level),
      irCutFilter: pickMode(body.irCutFilter, options && options.irCutFilterModes, ['AUTO', 'ON', 'OFF']),
    };
    const touched = Object.keys(patch).filter((k) => patch[k] !== undefined);
    if (!touched.length) throw new HttpError(400, '没有要修改的项');

    let before = null;
    try {
      before = await onvif.getImagingSettings(imagingUrl, vsToken, creds, 8000);
    } catch (e) {
      throw new HttpError(400, '读取当前图像设置失败：' + (e.message || '设备无响应'), 'DEVICE_IMAGING_FAILED');
    }

    let result;
    try {
      result = await onvif.setImagingSettings(imagingUrl, vsToken, creds, patch, 15000);
    } catch (e) {
      if (e.code === 'AUTH') {
        throw new HttpError(403, '设备拒绝修改：当前账号没有图像设置权限（需管理员）', 'DEVICE_AUTH_FAILED');
      }
      throw new HttpError(400,
        '设备未接受修改：' + (e.message || '设备不支持 ONVIF 写入图像设置') +
        '；若该型号只允许在摄像机网页里改，请登录设备后台调整', 'DEVICE_IMAGING_FAILED');
    }

    // 回读确认（部分设备「返回成功但没生效」，或当前曝光模式下不接手动数值）
    await new Promise((r) => setTimeout(r, 1200));
    let after = null;
    try {
      after = await onvif.getImagingSettings(imagingUrl, vsToken, creds, 8000);
    } catch (_) { after = null; }

    const numSame = (a, b) => (a === null || b === null) ? false : Math.abs(Number(a) - Number(b)) < 0.51;
    const strSame = (a, b) => String(a || '').toUpperCase() === String(b || '').toUpperCase();
    let verified = !!after;
    const mismatch = [];
    const cmp = (label, want, got, isNum) => {
      if (want === undefined || want === null) return;
      const same = isNum ? numSame(want, got) : strSame(want, got);
      if (!same) mismatch.push(label);
      verified = verified && same;
    };
    cmp('亮度', patch.brightness, after && after.brightness, true);
    cmp('饱和度', patch.colorSaturation, after && after.colorSaturation, true);
    cmp('对比度', patch.contrast, after && after.contrast, true);
    cmp('锐度', patch.sharpness, after && after.sharpness, true);
    cmp('红外夜视', patch.irCutFilter, after && after.irCutFilter, false);
    cmp('曝光模式', patch.exposureMode, after && after.exposureMode, false);
    cmp('曝光量', patch.exposureLevel, after && after.exposureLevel, true);
    cmp('白平衡模式', patch.whiteBalanceMode, after && after.whiteBalanceMode, false);
    cmp('宽动态', patch.wdrMode, after && after.wdrMode, false);
    cmp('宽动态等级', patch.wdrLevel, after && after.wdrLevel, true);
    cmp('背光补偿', patch.blcMode, after && after.blcMode, false);
    cmp('背光补偿等级', patch.blcLevel, after && after.blcLevel, true);

    const desc = result.changed.map((c) => c.field + ' ' + c.from + ' → ' + c.to);
    audit(ctx, 'channel-set-imaging', '通道 ' + row.idx, desc.join('，') || '无变化');

    return {
      ok: true,
      applied: verified,
      noop: !!result.noop,
      changed: result.changed || [],
      before,
      after,
      mismatch,
      message: result.noop ? '配置本来就是目标值，无需写入'
        : (verified ? '已生效' : '已下发，但这些项回读值与目标不一致：' + mismatch.join('、') +
           '；可能设备在该模式下不接受此值，或只允许在自身网页里修改'),
    };
  });

  /* ---------------- 重启摄像机 ---------------- */

  /**
   * 重启一路摄像机（ONVIF SystemReboot）。
   * 重启期间该路画面中断、录像缺口，一般 30~60 秒自动恢复——前端必须二次确认。
   */
  app.post('/api/channels/:id/reboot', async (ctx) => {
    requireRole(ctx, ['admin']);
    const row = db.get().get('SELECT * FROM channels WHERE id=?', Number(ctx.params.id));
    if (!row) throw new HttpError(404, '通道不存在');

    const onvif = require('../net/onvif');
    const { xaddr, creds } = ptzCreds(row);
    if (!xaddr) throw new HttpError(400, '该通道没有 ONVIF 地址，无法重启设备');
    if (!creds) throw new HttpError(400, '该通道没有可用的摄像机账号密码');

    let msg = '';
    try {
      const r = await onvif.systemReboot(xaddr, creds, 15000);
      msg = r.message || '设备已接受重启指令';
    } catch (e) {
      if (e.code === 'AUTH') {
        throw new HttpError(403, '设备拒绝指令：当前账号没有管理员权限', 'DEVICE_AUTH_FAILED');
      }
      throw new HttpError(400, '重启指令发送失败：' + (e.message || '设备无响应'), 'DEVICE_REBOOT_FAILED');
    }
    audit(ctx, 'channel-reboot', '通道 ' + row.idx, '下发摄像机重启指令');
    return { ok: true, message: msg };
  });

  /* ---------------- 摄像机网络配置：读/改 IP / 掩码 / 网关 / DHCP ---------------- */

  /** IPv4 地址格式校验（改动写错一个数字相机就失联，必须在 API 层拦住） */
  function ipv4OrNull(v) {
    const s = String(v || '').trim();
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
    if (!m) return null;
    if (m.slice(1).some((x) => Number(x) > 255)) return null;
    return s;
  }

  /**
   * 读一路摄像机的网络配置。
   */
  app.get('/api/channels/:id/network', async (ctx) => {
    requireAuth(ctx);
    const row = db.get().get('SELECT * FROM channels WHERE id=?', Number(ctx.params.id));
    if (!row) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, row.idx)) throw new HttpError(403, '无权访问该通道');

    const onvif = require('../net/onvif');
    const { xaddr, creds } = ptzCreds(row);
    if (!xaddr) throw new HttpError(400, '该通道没有 ONVIF 地址，无法读取网络配置');
    if (!creds) throw new HttpError(400, '该通道没有可用的摄像机账号密码');

    let network = null;
    try {
      network = await onvif.getNetworkSetup(xaddr, creds, 8000);
    } catch (e) {
      if (e.code === 'AUTH') {
        throw new HttpError(403, '摄像机拒绝账号密码，请先在后台修正通道密码', 'DEVICE_AUTH_FAILED');
      }
      throw new HttpError(400, '读取网络配置失败：' + (e.message || '设备无响应'), 'DEVICE_NETWORK_FAILED');
    }
    // 顺带告诉前端通道 RTSP 地址现在指向谁，改 IP 时前端能提示是否一致
    let rtspHost = '';
    try {
      rtspHost = new URL(secret.decryptUrl(row.main_url, cfg.credKeyFile)).hostname;
    } catch (_) { /* 解不开就不展示 */ }

    // DHCP 模式下 ONVIF 只报静态配置（Manual/Address 为空），设备当前实际 IP 不通过
    // GetNetworkInterfaces 暴露。用通道拉流地址里的 IP 兜底展示——拉流正常就说明它是当前真实 IP。
    // 这样「当前 IP」不会显示成「—」，也不会误报「拉流地址与相机 IP 不一致」。
    const dhcpMode = !!(network && network.dhcp);
    if (dhcpMode && !network.ip && rtspHost) network.ip = rtspHost;
    return {
      ok: true,
      channel: { id: row.id, idx: row.idx, name: row.name },
      network,
      rtspHost,
      dhcpMode,
      // DHCP 由路由器分配、无固定 IP 可比对，不报警告；静态模式下才真正比对。
      rtspMatches: dhcpMode ? true : !!(rtspHost && network.ip && rtspHost === network.ip),
    };
  });

  /**
   * 改一路摄像机的网络配置（DHCP / IP / 掩码前缀 / 网关）。
   *
   * ⚠️ 全系统风险最高的写入：IP 写错相机立即失联，只能去现场恢复。所以：
   *   1. 地址格式在 API 层严格校验（IPv4、每段 0-255、前缀 1-32）；
   *   2. 成功且 IP 变化后，**自动把通道的 RTSP 主/子码流地址改成新 IP**
   *      （仅当原地址确实指向旧 IP，路径与凭据原样保留）——否则用户改完 IP
   *      还得手动去改通道地址，等于白改；
   *   3. 回读确认并如实报告不一致（部分设备拒绝 ONVIF 改网，只认自家网页）。
   * 相机网络栈重启期间画面/录像中断，前端必须二次确认。
   */
  app.put('/api/channels/:id/network', async (ctx) => {
    requireRole(ctx, ['admin']);
    const row = db.get().get('SELECT * FROM channels WHERE id=?', Number(ctx.params.id));
    if (!row) throw new HttpError(404, '通道不存在');

    const body = ctx.body || {};
    const onvif = require('../net/onvif');
    const { xaddr, creds } = ptzCreds(row);
    if (!xaddr) throw new HttpError(400, '该通道没有 ONVIF 地址，无法修改网络配置');
    if (!creds) throw new HttpError(400, '该通道没有可用的摄像机账号密码');

    const ip = ipv4OrNull(body.ip);
    if (body.ip !== undefined && body.ip !== '' && !ip) {
      throw new HttpError(400, 'IP 地址格式不正确（应为 192.168.1.203 这样的 IPv4 地址）');
    }
    const gw = ipv4OrNull(body.gateway);
    if (body.gateway !== undefined && body.gateway !== '' && !gw) {
      throw new HttpError(400, '网关地址格式不正确');
    }
    const prefix = parseInt(body.prefixLength, 10);
    if (body.prefixLength !== undefined && body.prefixLength !== '' && (!Number.isFinite(prefix) || prefix < 1 || prefix > 32)) {
      throw new HttpError(400, '子网掩码前缀需在 1-32 之间（常见 24）');
    }

    const before = await onvif.getNetworkSetup(xaddr, creds, 8000);
    const patch = {
      dhcp: body.dhcp === undefined ? undefined : !!body.dhcp,
      ip: ip || undefined,
      prefixLength: (Number.isFinite(prefix) ? prefix : undefined),
      gateway: gw || undefined,
    };
    // DHCP 开着时手动地址没有意义（设备会自动分配），但把 ip 一起带上不报错：
    // 很多固件要求 Manual 段照常存在，设备自己会忽略。

    let result;
    try {
      result = await onvif.setNetworkSetup(xaddr, creds, before.token, patch, 15000);
    } catch (e) {
      if (e.code === 'AUTH') {
        throw new HttpError(403, '设备拒绝修改：当前账号没有管理员权限', 'DEVICE_AUTH_FAILED');
      }
      throw new HttpError(400,
        '设备未接受修改：' + (e.message || '设备不支持 ONVIF 改网络配置') +
        '；若该型号只允许在摄像机网页里改，请登录设备后台调整', 'DEVICE_NETWORK_FAILED');
    }

    // 回读确认：设备网络栈重启需要几秒
    await new Promise((r) => setTimeout(r, 2000));
    let after = null;
    try {
      after = await onvif.getNetworkSetup(xaddr, creds, 8000);
    } catch (_) { after = null; }
    let verified = !!after;
    if (after) {
      if (patch.dhcp !== undefined) verified = verified && after.dhcp === patch.dhcp;
      if (patch.ip) verified = verified && after.ip === patch.ip;
      if (Number.isFinite(patch.prefixLength)) verified = verified && after.prefixLength === patch.prefixLength;
      if (patch.gateway) verified = verified && after.gateway === patch.gateway;
    }

    // IP 变了：自动把通道 RTSP 地址改成新 IP（仅当原地址确实指向旧 IP）
    let rtspUpdated = false;
    const newIp = (after && after.ip) || patch.ip || '';
    const oldIp = before.ip;
    if (!verified && !after) {
      // 回读失败（设备正在重启网络栈）：无法确认新 IP，宁可不动通道地址
      rtspUpdated = false;
    } else if (newIp && oldIp && newIp !== oldIp && !patch.dhcp) {
      const oldHost = newIp === '' ? '' : oldIp;
      for (const col of ['main_url', 'sub_url']) {
        const raw = row[col];
        if (!raw) continue;
        let plain = '';
        try { plain = secret.decryptUrl(raw, cfg.credKeyFile); } catch (_) { continue; }
        let u;
        try { u = new URL(plain); } catch (_) { continue; }
        if (u.hostname !== oldHost) continue;    // 不指向旧 IP 的地址不动
        u.hostname = newIp;
        const newUrl = u.toString();
        db.get().run('UPDATE channels SET ' + col + '=? WHERE id=?',
          secret.encryptUrl(newUrl, cfg.credKeyFile), row.id);
        rtspUpdated = true;
      }
      // ONVIF 地址里存的也是旧 IP，一并改掉，否则云台/画质/网络全指向旧地址
      const stored = String(row.onvif_xaddr || '');
      if (stored && stored.indexOf(oldHost) >= 0) {
        db.get().run('UPDATE channels SET onvif_xaddr=? WHERE id=?',
          stored.split(oldHost).join(newIp), row.id);
      }
    }
    // IP 变了：清掉这台设备的各层缓存（编码/云台/端口探测都按旧地址缓存的）
    if (newIp && oldIp && newIp !== oldIp) {
      encoderCache.delete(row.id);
      ptzCache.delete(row.id);
    }

    const desc = result.changed.map((c) => c.field + ' ' + c.from + ' → ' + c.to);
    audit(ctx, 'channel-set-network', '通道 ' + row.idx,
      desc.join('，') + (rtspUpdated ? '；通道拉流地址已同步改为新 IP' : ''));

    return {
      ok: true,
      applied: verified,
      noop: !!result.noop,
      changed: result.changed || [],
      before,
      after,
      rtspUpdated,
      message: result.noop ? '配置本来就是目标值，无需写入'
        : (verified
          ? '已生效' + (rtspUpdated ? '，通道拉流地址已自动改为新 IP' : '') +
            '；相机网络重启中，画面约 10~30 秒后恢复'
          : '已下发，但回读值与目标不一致；设备可能只允许在自身网页里修改，' +
            '或正在重启网络栈（可稍后在「诊断」里确认连通性）'),
    };
  });

  // ONVIF 详情：设备信息 + 全部 profile + 主/子码流地址
  app.post('/api/channels/onvif/inspect', async (ctx) => {
    requireRole(ctx, ['admin', 'operator']);
    const xaddr = String(ctx.body.xaddr || '').trim();
    if (!xaddr) throw new HttpError(400, '缺少设备服务地址');
    const onvif = require('../net/onvif');
    const t0 = Date.now();
    // 编辑已有通道时密码框留空表示「沿用已保存的凭据」，这里从密文补回
    let password = String(ctx.body.password || '');
    if (!password && ctx.body.channelId) {
      const row = savedRow(ctx, ctx.body.channelId);
      if (row) password = secret.passwordOf(row.main_url, cfg.credKeyFile);
    }
    let r;
    try {
      r = await onvif.inspect({
        xaddr,
        username: String(ctx.body.username || '').trim(),
        password,
        timeoutMs: 6000,
      });
    } catch (e) {
      // 摄像机拒绝账号密码属于「业务失败」，绝不能用 401：前端全局会把 401
      // 当成登录会话过期并跳回登录页。改用 403 + 专用 code，前端据此提示改密码。
      if (e.code === 'AUTH') {
        throw new HttpError(403, '摄像机拒绝账号密码，请填写正确的设备账号与密码', 'DEVICE_AUTH_FAILED');
      }
      throw new HttpError(400, e.message || '读取设备信息失败', 'DEVICE_INSPECT_FAILED');
    }
    return { ok: true, result: Object.assign({}, r, { elapsed: Date.now() - t0 }) };
  });
}

module.exports = { routes, rowToApi, listAll, validate };
