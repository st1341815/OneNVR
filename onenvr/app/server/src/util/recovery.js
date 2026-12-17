'use strict';

/**
 * 离线恢复码：忘记管理员密码时的自助找回凭证。
 *
 * 为什么不用邮箱/短信：飞牛可完全离线安装，没有任何可信任的外部通道；
 * 也不该让「点一下就重置管理员密码」的接口裸奔。恢复码是本地物理凭证：
 *   - 首次启动自动生成，只把 scrypt 哈希用于校验；明文用 AES-GCM 加密存库
 *   - 已登录管理员在网页里二次输入自己的密码才能查看/重新生成
 *   - 未登录时凭恢复码可重置「第一个启用的管理员」密码（不写死用户名）
 *   - 全程无需命令行、无需联网、无需重装
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../db');
const pass = require('./pass');
const secret = require('./secret');
const log = require('./log');

const K_HASH = 'recovery_hash';
const K_ENC = 'recovery_enc';
const K_AT = 'recovery_at';

function normalize(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function pretty(code) {
  const s = normalize(code);
  return s.replace(/(.{4})(?=.)/g, '$1-');
}

function generate() {
  return crypto.randomBytes(12).toString('hex').toUpperCase(); // 24 位
}

function setting(d, key) {
  const r = d.get('SELECT value FROM settings WHERE key=?', key);
  return r ? r.value : '';
}

function put(d, key, value) {
  d.run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', key, String(value));
}

function writePlainFile(cfg, code) {
  try {
    const file = path.join(cfg.dataDir, '恢复码.txt');
    const text = 'OneNVR · 离线恢复码\n\n' + pretty(code) + '\n\n' +
      '用于忘记管理员密码时在登录页自助重置密码。请抄写后妥善保管，不要截图外传。\n' +
      '登录后可在「配置 → 用户管理 → 离线找回密码」中查看或重新生成。\n' +
      '生成时间：' + new Date().toLocaleString('zh-CN') + '\n';
    fs.writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch (_) {}
  } catch (e) {
    log.warn('恢复码备份文件写入失败（不影响使用）：' + e.message);
  }
}

function make(cfg, d, code) {
  const c = code || generate();
  put(d, K_HASH, pass.hash(normalize(c)));
  put(d, K_ENC, secret.seal(c, cfg.credKeyFile));
  put(d, K_AT, String(Date.now()));
  writePlainFile(cfg, c);
  return c;
}

/** 首次启动时生成；已有则不动（幂等） */
function ensure(cfg) {
  const d = db.get();
  if (setting(d, K_HASH)) return null;
  const c = make(cfg, d);
  log.info('已生成离线恢复码，管理员可在「用户管理 → 离线找回密码」中查看');
  return c;
}

function status(cfg) {
  const d = db.get();
  const at = Number(setting(d, K_AT) || 0);
  return {
    configured: !!setting(d, K_HASH),
    createdAt: at || null,
  };
}

/** 查看明文：调用方必须先校验「已登录管理员 + 二次输入登录密码」 */
function reveal(cfg) {
  const d = db.get();
  const code = secret.unseal(setting(d, K_ENC), cfg.credKeyFile);
  if (!code) return null;
  return pretty(code);
}

function regenerate(cfg) {
  const d = db.get();
  const c = make(cfg, d);
  log.info('管理员重新生成了离线恢复码');
  return pretty(c);
}

function verify(cfg, code) {
  const d = db.get();
  const hash = setting(d, K_HASH);
  if (!hash || !normalize(code)) return false;
  return pass.verify(normalize(code), hash);
}

const PLAIN_FILES = ['初始管理员密码.txt', '恢复码.txt'];

/**
 * 列出本地明文凭据文件是否存在（只报存在与否，不返回内容）。
 * 这两个文件是初次安装/首次启动时落盘的便民副本，用户抄走后可删除，
 * 删除不影响功能：真正的校验凭据在数据库（scrypt 哈希 + AES 密文）里。
 */
function plainFiles(cfg) {
  const out = [];
  for (const name of PLAIN_FILES) {
    const file = path.join(cfg.dataDir, name);
    let exists = false;
    try { exists = fs.existsSync(file); } catch (_) {}
    out.push({ name, exists });
  }
  return out;
}

/** 删除本地明文凭据文件；返回实际删掉的文件名列表。只读配置库，不碰凭据本身。 */
function clearPlainFiles(cfg) {
  const removed = [];
  for (const name of PLAIN_FILES) {
    const file = path.join(cfg.dataDir, name);
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
        removed.push(name);
      }
    } catch (e) {
      log.warn('清除明文文件失败：' + name + '（' + e.message + '）');
    }
  }
  return removed;
}

module.exports = { ensure, status, reveal, regenerate, verify, normalize, pretty, plainFiles, clearPlainFiles };
