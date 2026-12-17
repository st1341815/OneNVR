'use strict';

/**
 * 口令哈希。scrypt（Node 内置），格式：scrypt$N$r$p$salt$hash
 * 与飞牛 NVR 其它模块保持同一格式，便于后续迁移。
 */

const crypto = require('crypto');

const N = 16384, R = 8, P = 1, KEYLEN = 64;

function hash(password, opts) {
  const o = opts || {};
  const n = o.N || N, r = o.R || R, p = o.P || P;
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(password), salt, KEYLEN, { N: n, r, p, maxmem: 64 * 1024 * 1024 });
  return ['scrypt', n, r, p, salt.toString('hex'), key.toString('hex')].join('$');
}

function verify(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = parseInt(parts[1], 10), r = parseInt(parts[2], 10), p = parseInt(parts[3], 10);
  const salt = Buffer.from(parts[4], 'hex');
  const expect = Buffer.from(parts[5], 'hex');
  let key;
  try {
    key = crypto.scryptSync(String(password), salt, expect.length, { N: n, r, p, maxmem: 64 * 1024 * 1024 });
  } catch (_) {
    return false;
  }
  if (key.length !== expect.length) return false;
  return crypto.timingSafeEqual(key, expect);
}

module.exports = { hash, verify };
