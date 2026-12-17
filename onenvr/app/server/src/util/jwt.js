'use strict';

/**
 * 极简 JWT（HS256）。不引三方库，避免打包体积与供应链风险。
 * 仅实现本项目需要的能力：签发 / 校验 / 过期检查。
 */

const crypto = require('crypto');

function b64url(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  str = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  return Buffer.from(str, 'base64');
}

function sign(payload, secret, hours) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const body = Object.assign({ iat: now, exp: now + Math.round(hours * 3600) }, payload);
  const p1 = b64url(JSON.stringify(header));
  const p2 = b64url(JSON.stringify(body));
  const data = p1 + '.' + p2;
  const sig = b64url(crypto.createHmac('sha256', secret).update(data).digest());
  return data + '.' + sig;
}

function verify(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const data = parts[0] + '.' + parts[1];
  const expect = b64url(crypto.createHmac('sha256', secret).update(data).digest());
  const a = Buffer.from(expect);
  const b = Buffer.from(parts[2]);
  if (a.length !== b.length) return null;
  if (!crypto.timingSafeEqual(a, b)) return null;
  let body;
  try {
    body = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
  } catch (_) {
    return null;
  }
  if (!body || typeof body.exp !== 'number') return null;
  if (Math.floor(Date.now() / 1000) > body.exp) return null;
  return body;
}

let cachedSecret = null;
let cachedFile = null;

function readSecret(file) {
  if (cachedSecret && cachedFile === file) return cachedSecret;
  const fs = require('fs');
  let s = '';
  try {
    s = fs.readFileSync(file, 'utf8').trim();
  } catch (_) {}
  if (s.length < 32) {
    s = crypto.randomBytes(48).toString('hex');
    try { fs.writeFileSync(file, s, { mode: 0o600 }); } catch (_) {}
  }
  cachedSecret = s;
  cachedFile = file;
  return s;
}

module.exports = { sign, verify, readSecret };
