'use strict';

const crypto = require('crypto');
const jwt = require('../util/jwt');
const pass = require('../util/pass');
const db = require('../db');
const log = require('../util/log');
const recovery = require('../util/recovery');
const { HttpError } = require('../util/http');

const COOKIE = 'nvr_token';

/**
 * 密码指纹：把密码哈希再摘要一次，只放进 JWT，绝不放明文或哈希本身。
 * 改密码 / 重置密码 / 管理员改他人密码后哈希会变，旧令牌立即失效，
 * 不需要新建表、不需要黑名单、不需要重启应用。
 */
function passFingerprint(hash) {
  return crypto.createHash('sha256').update(String(hash || '')).digest('hex').slice(0, 16);
}
const MAX_FAIL = 5;
const LOCK_MS = 5 * 60 * 1000;

// 简易登录限流：ip -> {count, until}
const fails = new Map();
// 恢复码校验单独限流，避免与登录共用一个计数器导致互相锁定
const recoverFails = new Map();

function audit(d, ctx, action, target, detail) {
  d.run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
    Date.now(), ctx.user ? ctx.user.id : null, ctx.user ? ctx.user.username : '',
    action, String(target || ''), String(detail || ''), ctx.ip || '');
}

function strongPassword(p) {
  if (String(p).length < 8) throw new HttpError(400, '新密码至少 8 位');
  if (!/[a-zA-Z]/.test(p) || !/[0-9]/.test(p)) {
    throw new HttpError(400, '新密码需同时包含字母和数字');
  }
}

function checkRecoverLimit(ip) {
  const f = recoverFails.get(ip);
  if (f && f.until > Date.now()) {
    const sec = Math.ceil((f.until - Date.now()) / 1000);
    throw new HttpError(429, '尝试次数过多，请 ' + sec + ' 秒后再试', 'LOCKED');
  }
}

function noteRecoverFail(ip) {
  const rec = recoverFails.get(ip) || { count: 0, until: 0 };
  rec.count++;
  if (rec.count >= MAX_FAIL) {
    rec.count = 0;
    rec.until = Date.now() + LOCK_MS;
    log.warn('恢复码校验锁定：' + ip);
  }
  recoverFails.set(ip, rec);
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    enabled: !!u.enabled,
    channelScope: u.channel_scope || '',
  };
}

function initAdmin(cfg) {
  const d = db.get();
  const n = d.get('SELECT COUNT(*) AS c FROM users').c;
  if (n > 0) return null;

  const username = (cfg.adminUser || 'admin').trim() || 'admin';
  let password = cfg.adminPass;
  let generated = false;
  if (!password || String(password).length < 6) {
    password = Math.random().toString(36).slice(2, 8) + Math.floor(Math.random() * 90 + 10);
    generated = true;
  }
  d.run(
    'INSERT INTO users (username, password, role, enabled, channel_scope, created_at) VALUES (?,?,?,?,?,?)',
    username, pass.hash(password), 'admin', 1, '', Date.now()
  );
  if (generated) {
    try {
      const fs = require('fs');
      const path = require('path');
      // 明文凭据文件收紧到 0600（仅应用用户可读），避免同机其它用户读到初始密码。
      // 与 recovery.js 写「恢复码.txt」的权限口径保持一致。
      const initPassFile = path.join(cfg.dataDir, '初始管理员密码.txt');
      fs.writeFileSync(initPassFile,
        '用户名：' + username + '\n密码：' + password +
        '\n\n首次登录后请立即修改密码，本文件可在修改后删除。\n',
        { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(initPassFile, 0o600); } catch (_) {}
    } catch (_) {}
    log.warn('已生成初始管理员：' + username + ' / ' + password + '（请登录后立即修改）');
  } else {
    log.info('已创建管理员账号：' + username);
  }
  return { username, password, generated };
}

function issue(cfg, user) {
  const secret = jwt.readSecret(cfg.jwtSecretFile);
  return jwt.sign({
    uid: user.id, u: user.username, r: user.role,
    pv: passFingerprint(user.password),
  }, secret, cfg.tokenHours);
}

function cookieHeader(token, cfg) {
  const maxAge = Math.round(cfg.tokenHours * 3600);
  return COOKIE + '=' + encodeURIComponent(token) +
    '; Path=/; Max-Age=' + maxAge + '; HttpOnly; SameSite=Lax';
}

/** 从请求中解析用户，挂到 ctx.user（不抛错） */
function attach(cfg) {
  const secret = jwt.readSecret(cfg.jwtSecretFile);
  return function attachUser(ctx) {
    let token = ctx.cookies[COOKIE] || '';
    const auth = ctx.req.headers.authorization || '';
    if (!token && /^Bearer\s+/i.test(auth)) token = auth.replace(/^Bearer\s+/i, '');
    // 【0.3.40】URL 参数 token：<video> 媒体元素发不了 Authorization 自定义头，
    // WebView 里登录 cookie 又不一定会随跨源媒体请求带上（CapacitorHttp 的
    // Set-Cookie 不进 WebView cookie jar），手机端回放只能把 token 放进地址栏。
    // 只对无 cookie/无鉴权头的 GET/HEAD 放行，普通 API 流程不受影响。
    if (!token && ctx.query && ctx.query.token &&
        (ctx.req.method === 'GET' || ctx.req.method === 'HEAD')) {
      token = String(ctx.query.token);
    }
    if (!token) return;
    const payload = jwt.verify(token, secret);
    if (!payload) return;
    const d = db.get();
    const u = d.get('SELECT * FROM users WHERE id=? AND enabled=1', payload.uid);
    // 密码一变旧令牌立即作废；升级前的老令牌没有 pv，统一要求重新登录一次。
    // 这样改密 / 离线找回 / 管理员改他人密码都自动生效，无需黑名单或重启。
    if (u && payload.pv && payload.pv === passFingerprint(u.password)) {
      ctx.user = publicUser(u);
    }
  };
}

function requireAuth(ctx) {
  if (!ctx.user) throw new HttpError(401, '请先登录', 'UNAUTHORIZED');
  return ctx.user;
}

function requireRole(ctx, roles) {
  const u = requireAuth(ctx);
  const list = Array.isArray(roles) ? roles : [roles];
  if (!list.includes(u.role)) throw new HttpError(403, '权限不足', 'FORBIDDEN');
  return u;
}

function routes(app, cfg) {
  app.post('/api/auth/login', (ctx) => {
    const ip = ctx.ip || 'unknown';
    const f = fails.get(ip);
    if (f && f.until > Date.now()) {
      const sec = Math.ceil((f.until - Date.now()) / 1000);
      throw new HttpError(429, '密码错误次数过多，请 ' + sec + ' 秒后再试', 'LOCKED');
    }

    const username = String(ctx.body.username || '').trim();
    const password = String(ctx.body.password || '');
    if (!username || !password) throw new HttpError(400, '请输入用户名和密码');

    const d = db.get();
    const u = d.get('SELECT * FROM users WHERE username=?', username);
    if (!u || !u.enabled || !pass.verify(password, u.password)) {
      const rec = fails.get(ip) || { count: 0, until: 0 };
      rec.count++;
      if (rec.count >= MAX_FAIL) {
        rec.count = 0;
        rec.until = Date.now() + LOCK_MS;
        log.warn('登录锁定：' + ip);
      }
      fails.set(ip, rec);
      throw new HttpError(401, '用户名或密码错误', 'BAD_CREDENTIALS');
    }

    fails.delete(ip);
    d.run('UPDATE users SET last_login=? WHERE id=?', Date.now(), u.id);
    d.run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
      Date.now(), u.id, u.username, 'login', '', '', ip);

    const token = issue(cfg, u);
    ctx.res.setHeader('Set-Cookie', cookieHeader(token, cfg));
    return { ok: true, token, user: publicUser(u) };
  });

  app.post('/api/auth/logout', (ctx) => {
    ctx.res.setHeader('Set-Cookie', COOKIE + '=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
    return { ok: true };
  });

  app.get('/api/auth/me', (ctx) => {
    const u = requireAuth(ctx);
    const d = db.get();
    const row = d.get('SELECT * FROM users WHERE id=?', u.id);
    return { ok: true, user: publicUser(row) };
  });

  app.post('/api/auth/password', (ctx) => {
    const me = requireAuth(ctx);
    const oldPass = String(ctx.body.oldPassword || '');
    const newPass = String(ctx.body.newPassword || '');
    if (newPass.length < 8) throw new HttpError(400, '新密码至少 8 位');
    if (!/[a-zA-Z]/.test(newPass) || !/[0-9]/.test(newPass)) {
      throw new HttpError(400, '新密码需同时包含字母和数字');
    }
    const d = db.get();
    const u = d.get('SELECT * FROM users WHERE id=?', me.id);
    if (!pass.verify(oldPass, u.password)) throw new HttpError(400, '原密码不正确');
    d.run('UPDATE users SET password=? WHERE id=?', pass.hash(newPass), me.id);
    d.run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
      Date.now(), me.id, me.username, 'change-password', '', '', ctx.ip);
    log.info('用户 ' + me.username + ' 修改了密码');
    return { ok: true };
  });

  /* ---------------- 离线恢复码：忘记密码时自助找回 ---------------- */

  // 未登录可用：凭恢复码重置「第一个启用的管理员」密码，不写死用户名
  app.post('/api/auth/recover', (ctx) => {
    const ip = ctx.ip || 'unknown';
    checkRecoverLimit(ip);
    const code = String(ctx.body.code || '');
    const newPass = String(ctx.body.newPassword || '');
    if (!code || !newPass) throw new HttpError(400, '请填写恢复码和新密码');
    strongPassword(newPass);

    if (!recovery.verify(cfg, code)) {
      noteRecoverFail(ip);
      throw new HttpError(401, '恢复码不正确', 'BAD_RECOVERY_CODE');
    }

    const d = db.get();
    let admin = d.get("SELECT * FROM users WHERE role='admin' AND enabled=1 ORDER BY id LIMIT 1");
    if (!admin) admin = d.get("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1");
    if (!admin) throw new HttpError(400, '系统内没有管理员账号，请联系维护人员');

    d.run('UPDATE users SET password=? WHERE id=?', pass.hash(newPass), admin.id);
    recoverFails.delete(ip);
    audit(d, ctx, 'password-recover', admin.username, '使用离线恢复码重置');
    log.info('管理员 ' + admin.username + ' 通过离线恢复码重置了密码');
    return { ok: true, username: admin.username };
  });

  // 以下三项仅管理员可见；查看/重新生成都需要二次输入本人登录密码
  app.get('/api/auth/recovery', (ctx) => {
    requireRole(ctx, ['admin']);
    return Object.assign({ ok: true }, recovery.status(cfg));
  });

  app.post('/api/auth/recovery/reveal', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const d = db.get();
    const row = d.get('SELECT * FROM users WHERE id=?', me.id);
    if (!pass.verify(String(ctx.body.password || ''), row ? row.password : '')) {
      throw new HttpError(400, '登录密码不正确');
    }
    const code = recovery.reveal(cfg);
    if (!code) throw new HttpError(400, '恢复码不可读取，请重新生成');
    audit(d, ctx, 'recovery-reveal', '', '');
    return { ok: true, code };
  });

  app.post('/api/auth/recovery/regenerate', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const d = db.get();
    const row = d.get('SELECT * FROM users WHERE id=?', me.id);
    if (!pass.verify(String(ctx.body.password || ''), row ? row.password : '')) {
      throw new HttpError(400, '登录密码不正确');
    }
    const code = recovery.regenerate(cfg);
    audit(d, ctx, 'recovery-regenerate', '', '');
    return { ok: true, code, createdAt: recovery.status(cfg).createdAt };
  });

  // 本地明文凭据文件：查看状态 / 二次验证后清除。
  // 注意：清除只删磁盘上的便民副本，数据库里的 scrypt 哈希与加密恢复码仍在，
  // 因此不影响登录，也不影响「查看/重新生成恢复码」（那两个操作会按需重写文件）。
  app.get('/api/auth/plain-files', (ctx) => {
    requireRole(ctx, ['admin']);
    return { ok: true, files: recovery.plainFiles(cfg) };
  });

  app.post('/api/auth/plain-files/clear', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const d = db.get();
    const row = d.get('SELECT * FROM users WHERE id=?', me.id);
    if (!pass.verify(String(ctx.body.password || ''), row ? row.password : '')) {
      throw new HttpError(400, '登录密码不正确');
    }
    const removed = recovery.clearPlainFiles(cfg);
    audit(d, ctx, 'clear-plain-files', '', removed.join(','));
    log.info('管理员清除了本地明文凭据文件：' + (removed.join('、') || '（无）'));
    return { ok: true, removed, files: recovery.plainFiles(cfg) };
  });
}

module.exports = {
  routes, attach, requireAuth, requireRole, initAdmin, publicUser,
  issue, passFingerprint, COOKIE,
};
