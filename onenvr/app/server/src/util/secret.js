'use strict';

/**
 * 摄像机凭据加密（AES-256-GCM，Node 内置 crypto，零外部依赖）。
 *
 * 设计要点：
 * 1) 密钥文件放在应用数据目录，首次启动随机生成，权限 0600；密钥不进代码、不进包。
 * 2) 只加密 RTSP URL 的 userinfo 段（user:password），主机与路径保持明文：
 *    - 排障时仍能看到设备 IP 与码流路径
 *    - /api/live/status、录像路径等不依赖凭据的代码无需改动
 *    - 已有库可以平滑迁移，不影响 MediaMTX 配置格式
 * 3) 加密后的 userinfo 形如 ~nvr1~<base64url>，全部字符在 URL userinfo 中合法。
 * 4) 前端永远只拿到掩码地址（admin:***@host/path）；编辑时提交掩码，
 *    由后端用已存的密文还原真实密码，避免密码在页面与请求里来回传输。
 * 5) 注意：MediaMTX 需要明文 URL 才能真正拉流，写 mediamtx.yml 时会临时解密，
 *    因此该文件必须以 0600 落盘（见 media/mediamtx.js writeConfig）。
 */

const crypto = require('crypto');
const fs = require('fs');

const PREFIX = '~nvr1~';
const SEAL_PREFIX = 'enc1:';
const MASK = '***';
const RE_USERINFO = /^(rtsps?:\/\/)([^@/]*)(@)(.*)$/i;

let cached = { file: null, key: null };

/**
 * 丢掉进程内密钥缓存。凭据密钥文件被换掉后（配置备份里带 credKey 恢复回来）必须调用，
 * 否则 loadKey 仍命中缓存里的旧 key，恢复回来的密文一条都解不开。
 */
function resetKeyCache() {
  cached = { file: null, key: null };
}

/** 读取（必要时生成）32 字节密钥；文件权限 0600 */
function loadKey(file) {
  if (cached.file === file && cached.key) return cached.key;
  let hex = '';
  try { hex = fs.readFileSync(file, 'utf8').trim(); } catch (_) {}
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    hex = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, hex, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch (_) {}
  }
  cached = { file, key: Buffer.from(hex, 'hex') };
  return cached.key;
}

function sealText(plain, file) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', loadKey(file), iv);
  const body = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  const blob = Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
  return PREFIX + blob;
}

function unsealText(token, file) {
  if (typeof token !== 'string' || !token.startsWith(PREFIX)) return null;
  try {
    const b = Buffer.from(token.slice(PREFIX.length), 'base64url');
    if (b.length < 29) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', loadKey(file), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch (_) {
    // 密钥换了 / 数据被改过：GCM 校验失败，绝不返回猜测值
    return null;
  }
}

/** 通用字符串加解密（恢复码等小段敏感数据复用同一密钥） */
function seal(plain, file) { return SEAL_PREFIX + sealText(plain, file); }
function unseal(token, file) {
  if (typeof token !== 'string' || !token.startsWith(SEAL_PREFIX)) return null;
  return unsealText(token.slice(SEAL_PREFIX.length), file);
}

function userinfoOf(url) {
  const m = RE_USERINFO.exec(String(url || ''));
  return m ? { scheme: m[1], info: m[2], at: m[3], rest: m[4] } : null;
}

/** 加密 URL 中的账号密码段；已加密或无凭据时原样返回（幂等） */
function encryptUrl(url, file) {
  const s = String(url || '').trim();
  const p = userinfoOf(s);
  if (!p) return s;
  if (p.info.startsWith(PREFIX) || p.info.indexOf(MASK) >= 0) return s;
  return p.scheme + sealText(p.info, file) + p.at + p.rest;
}

/** 解密 URL 中的账号密码段；非本模块密文时原样返回（兼容旧数据） */
function decryptUrl(url, file) {
  const s = String(url || '');
  const p = userinfoOf(s);
  if (!p || !p.info.startsWith(PREFIX)) return s;
  const plain = unsealText(p.info, file);
  return plain === null ? s : (p.scheme + plain + p.at + p.rest);
}

/** 给前端看的掩码地址：保留用户名与主机路径，只盖住密码 */
function maskUrl(url, file) {
  const plain = decryptUrl(url, file);
  const p = userinfoOf(plain);
  if (!p) return plain;
  const i = p.info.indexOf(':');
  const shown = i >= 0 ? p.info.slice(0, i) + ':' + MASK : MASK;
  return p.scheme + shown + p.at + p.rest;
}

/** URL 中是否含掩码密码 */
function hasMask(url) {
  return /^rtsps?:\/\/[^@/]*\*\*\*[^@/]*@/i.test(String(url || ''));
}

/** 取出真实密码（ONVIF 读取等场景需要带凭据访问设备） */
function passwordOf(url, file) {
  const p = userinfoOf(decryptUrl(url, file));
  if (!p) return '';
  const i = p.info.indexOf(':');
  if (i < 0) return '';
  try { return decodeURIComponent(p.info.slice(i + 1)); } catch (_) { return p.info.slice(i + 1); }
}

/**
 * 前端提交掩码 URL 时，用数据库里已存的密文还原真实密码。
 * 用户名以本次提交为准（允许用户改账号），密码沿用旧值。
 * stored 是数据库里的加密 URL，不是明文。
 */
function restoreMask(masked, stored, file) {
  const p = userinfoOf(String(masked || ''));
  if (!p) return String(masked || '');
  const old = userinfoOf(decryptUrl(stored, file));
  const oldInfo = old ? old.info : '';
  const i = p.info.indexOf(':');
  const user = i >= 0 ? p.info.slice(0, i) : '';
  const oldPass = oldInfo.indexOf(':') >= 0 ? oldInfo.slice(oldInfo.indexOf(':') + 1) : '';
  if (!oldPass) {
    // 原本就没有密码：去掉掩码，生成不带凭据的地址（p.rest 是 @ 之后的 host/path）
    return p.scheme + (user ? user + p.at : '') + p.rest;
  }
  const newInfo = (user || (oldInfo.indexOf(':') >= 0 ? oldInfo.slice(0, oldInfo.indexOf(':')) : '')) + ':' + oldPass;
  return p.scheme + newInfo + p.at + p.rest;
}

/** 把数据库行里的凭据解密成 MediaMTX 可用的明文（不改原对象） */
function decryptRows(rows, file) {
  return (rows || []).map((r) => Object.assign({}, r, {
    main_url: decryptUrl(r.main_url, file),
    sub_url: decryptUrl(r.sub_url, file),
  }));
}

/** 首次升级到加密版本时，把库里存量的明文凭据就地加密 */
function migrate(d, file) {
  const rows = d.all('SELECT id,main_url,sub_url FROM channels');
  let n = 0;
  for (const r of rows) {
    const m = encryptUrl(r.main_url, file);
    const s = encryptUrl(r.sub_url, file);
    if (m !== r.main_url || s !== r.sub_url) {
      d.run('UPDATE channels SET main_url=?, sub_url=? WHERE id=?', m, s, r.id);
      n++;
    }
  }
  return n;
}

/** 日志 / 审计里统一脱敏，任何 URL 的 userinfo 都不落盘 */
function scrub(text) {
  return String(text == null ? '' : text).replace(/(rtsps?:\/\/)[^@/\s]*@/gi, '$1***@');
}

module.exports = {
  loadKey, resetKeyCache, seal, unseal, encryptUrl, decryptUrl, maskUrl, hasMask,
  passwordOf, restoreMask, decryptRows, migrate, scrub,
  PREFIX, MASK,
};
