'use strict';

/**
 * TLS 证书管理。
 *
 * 目标：让本机也能「开箱即用」地跑 HTTPS，同时允许换成正式证书。
 *   1) 配置里给了 certFile/keyFile → 直接用（正式证书，浏览器不告警）；
 *   2) 否则 autoGenerate=true → 用系统 openssl 生成一张 10 年期自签名证书，
 *      放在数据目录 certs/ 下，SAN 覆盖本机主机名与所有 IPv4 地址；
 *   3) 都没有/生成失败 → 返回 ok:false，调用方降级为仅 HTTP，不影响主服务。
 *
 * 自签名证书浏览器首次访问会提示「不受信任」，点继续即可；生产环境建议换成
 * 正式证书（把路径填到 TLS_CERT / TLS_KEY 或 nvr.conf 的 tls 段）。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

/** 本机可用于 SAN 的 IPv4（跳过回环与链路本地） */
function ipv4List() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if (a.internal) continue;
      if (a.family !== 'IPv4') continue;
      if (/^169\.254\./.test(a.address)) continue;
      if (!out.includes(a.address)) out.push(a.address);
    }
  }
  return out;
}

function buildSan(hostname) {
  const names = ['DNS:' + hostname, 'DNS:localhost', 'IP:127.0.0.1'];
  for (const ip of ipv4List()) names.push('IP:' + ip);
  return names.join(',');
}

// 有的运行环境 PATH 很精简，openssl 未必在 PATH 里：探测一次常见绝对路径兜底
let OPENSSL_BIN = null;
function opensslBin() {
  if (OPENSSL_BIN) return OPENSSL_BIN;
  for (const b of ['openssl', '/usr/bin/openssl', '/bin/openssl', '/usr/local/bin/openssl']) {
    const r = spawnSync(b, ['version'], { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
    if (!r.error && r.status === 0) { OPENSSL_BIN = b; return b; }
  }
  return null;
}

function runOpenSSL(args, timeoutMs) {
  const bin = opensslBin();
  if (!bin) throw new Error('系统未安装 openssl，无法生成自签名证书（可改用正式证书或关闭 HTTPS）');
  const r = spawnSync(bin, args, {
    timeout: timeoutMs || 20000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error) throw new Error('无法执行 openssl：' + r.error.message);
  if (r.status !== 0) {
    const msg = String(r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(-3).join(' ');
    throw new Error('openssl 返回 ' + r.status + '：' + (msg || '未知错误'));
  }
  return String(r.stdout || '');
}

/** 证书是否仍然有效（距离过期 > 30 天） */
function stillFresh(certPath) {
  try {
    const bin = opensslBin();
    if (!bin) return true;
    const r = spawnSync(bin, ['x509', '-checkend', '2592000', '-noout', '-in', certPath], {
      timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return r.status === 0;
  } catch (_) {
    // 没有 openssl 时退回「文件存在即复用」
    return true;
  }
}

/** 用 openssl 生成自签名证书；-addext 不被旧版本支持时退回最小参数 */
function generate(hostname, certPath, keyPath) {
  const san = buildSan(hostname);
  const base = [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '3650', '-nodes',
    '-keyout', keyPath, '-out', certPath,
    '-subj', '/CN=' + hostname,
  ];
  try {
    runOpenSSL(base.concat([
      '-addext', 'subjectAltName=' + san,
      '-addext', 'keyUsage=digitalSignature,keyEncipherment',
      '-addext', 'extendedKeyUsage=serverAuth',
    ]));
  } catch (e) {
    // 旧版 openssl 不支持 -addext
    runOpenSSL(base.concat(['-addext', 'subjectAltName=' + san]));
  }
  try { fs.chmodSync(keyPath, 0o600); } catch (_) {}
  try { fs.chmodSync(certPath, 0o644); } catch (_) {}
}

/**
 * 确保拿到可用的证书。
 * @returns {{ok:boolean, cert?:Buffer, key?:Buffer, selfSigned?:boolean, reason?:string, error?:string}}
 */
function ensure(cfg) {
  const tls = cfg.tls || {};
  if (!tls.enabled) return { ok: false, reason: 'disabled' };

  // 1) 正式证书优先
  if (tls.certFile && tls.keyFile) {
    try {
      if (fs.existsSync(tls.certFile) && fs.existsSync(tls.keyFile)) {
        return {
          ok: true,
          cert: fs.readFileSync(tls.certFile),
          key: fs.readFileSync(tls.keyFile),
          selfSigned: false,
        };
      }
      return { ok: false, reason: 'cert-missing', error: '指定证书文件不存在：' + tls.certFile };
    } catch (e) {
      return { ok: false, reason: 'cert-read-error', error: e.message };
    }
  }

  // 2) 自签名
  if (!tls.autoGenerate) return { ok: false, reason: 'auto-generate-disabled' };

  const dir = path.join(cfg.dataDir, 'certs');
  const certPath = path.join(dir, 'nvr.crt');
  const keyPath = path.join(dir, 'nvr.key');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}

  const haveBoth = fs.existsSync(certPath) && fs.existsSync(keyPath) &&
    fs.statSync(certPath).size > 0 && fs.statSync(keyPath).size > 0;

  if (!haveBoth || !stillFresh(certPath)) {
    try {
      generate(os.hostname() || 'nvr', certPath, keyPath);
    } catch (e) {
      return { ok: false, reason: 'generate-failed', error: e.message };
    }
  }

  try {
    return {
      ok: true,
      cert: fs.readFileSync(certPath),
      key: fs.readFileSync(keyPath),
      selfSigned: true,
      certPath,
      keyPath,
    };
  } catch (e) {
    return { ok: false, reason: 'read-failed', error: e.message };
  }
}

module.exports = { ensure, buildSan, ipv4List };
