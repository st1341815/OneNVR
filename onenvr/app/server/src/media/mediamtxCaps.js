'use strict';

/**
 * MediaMTX 能力探测层（B1）。
 *
 * 原先与版本相关的怪癖（无 /v3/config/reload、不支持 rtspKeepalivePeriod、
 * hlsVariant 历史只认 mpegts 等）散落在 mediamtx.js 各处并写死成「v1.21.3 行为」。
 * 经二进制校验，随包 v1.21.3 实际同时支持 mpegts 与 fmp4（仅 lowLatency/LL-HLS
 * 才是原生 VideoView 解不了的，那个需 B3 移动端架构）。
 * 这里把它们集中成单一真源：升级引擎时只需 (1) 更新 BUNDLED_VERSION；
 * (2) 在 CAP_TABLE 增加一条版本 → 能力映射。其它代码无需改动。
 *
 * 设计要点：
 * - BUNDLED_VERSION 是「随包分发的引擎版本」的显式 pin（也属于 B2 的「显式升级」）。
 * - capsFor() 同步返回能力，不依赖引擎 API，避免首次启动前（引擎未起）拿不到版本、
 *   以及网络探测的抖动。
 * - detectRunningVersion(cfg) 在引擎就绪后做一次「运行中版本」探测，若与 pin 不一致
 *   仅告警（仍用 pin 对应的能力，保证行为可预测）。
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const log = require('../util/log');

// 随包引擎版本（升级时改这里；同时需重新打包以刷新校验文件，见 sync.js）
const BUNDLED_VERSION = '1.21.3';

// 各版本的能力映射。键为 major.minor（如 "1.21"），解析版本时截断到此处匹配。
const CAP_TABLE = {
  '1.21': {
    label: 'v1.21.x',
    hasConfigReload: false,       // 无 /v3/config/reload → 改配置需重启进程
    hasPathApi: true,             // 支持 paths/add|patch|delete（通道级增删改）
    supportsRtspKeepalive: false, // path 配置不支持 rtspKeepalivePeriod
    // 经二进制校验 v1.21.3 支持 mpegts 与 fmp4 两种 HLS 变体；
    // 选 fmp4：分片更紧凑、效率更高，浏览器 hls.js 与 Android 7+ 原生 VideoView 均支持。
    // 注意：lowLatency（LL-HLS，200ms part）才是原生 VideoView 解不了的，本系统不用。
    hlsVariants: ['mpegts', 'fmp4'],
    preferredHlsVariant: 'fmp4',
  },
  // 未来版本示例（引擎升级时取消注释并按实测补全）：
  // '1.23': {
  //   label: 'v1.23+',
  //   hasConfigReload: true,
  //   hasPathApi: true,
  //   supportsRtspKeepalive: true,
  //   hlsVariants: ['mpegts', 'fmp4', 'lowLatency'],
  //   preferredHlsVariant: 'fmp4', // 若要 LL-HLS 低延迟，需先完成 B3（移动端改 hls.js）
  // },
};

function normalizeVersion(v) {
  if (!v) return null;
  const s = String(v).trim().replace(/^v/i, '');
  const m = s.match(/^(\d+)\.(\d+)/);
  if (!m) return null;
  return m[1] + '.' + m[2];
}

function resolveCaps(version) {
  const key = normalizeVersion(version);
  if (key && CAP_TABLE[key]) return Object.assign({ version: version, unknown: false }, CAP_TABLE[key]);
  // 未知版本：退回最保守（与 v1.21.3 等价）的行为，避免写出引擎不支持的字段。
  log.warn('未识别的 MediaMTX 版本 "' + version + '"，按保守默认值（v1.21.x 行为）运行；' +
    '如需启用新版本能力请在 mediamtxCaps.js 的 CAP_TABLE 登记。');
  return {
    version: version, unknown: true,
    hasConfigReload: false, hasPathApi: true, supportsRtspKeepalive: false,
    hlsVariants: ['mpegts'], preferredHlsVariant: 'mpegts',
  };
}

let _caps = null;
function capsFor() {
  if (!_caps) _caps = resolveCaps(BUNDLED_VERSION);
  return _caps;
}

// 仅供测试 / 显式重载：清空缓存，使下一次 capsFor() 重新按 BUNDLED_VERSION 解析。
function resetCaps() { _caps = null; }

// 引擎就绪后探测「运行中版本」，与 pin 不一致仅告警（能力仍以 pin 为准）。
function detectRunningVersion(cfg) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port: cfg.mediamtx.apiPort, method: 'GET',
      path: '/v3/about', timeout: 2000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(j && j.mediamtxVersion ? j.mediamtxVersion : null);
        } catch (_) { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}

async function checkVersionDrift(cfg) {
  const running = await detectRunningVersion(cfg);
  if (!running) return;
  if (normalizeVersion(running) !== normalizeVersion(BUNDLED_VERSION)) {
    log.warn('MediaMTX 运行中版本 ' + running + ' 与随包版本 ' + BUNDLED_VERSION +
      ' 不一致；仍按随包版本能力运行（如需启用新版本能力请更新 mediamtxCaps.js）。');
  }
}

// ---------- B2：二进制完整性校验 ----------

function sha256File(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(p);
    s.on('error', reject);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * 校验引擎二进制完整性：
 * - sidecar（{bin}.sha256）缺失 → ok:true, skipped:true（仅告警，兼容开发/未生成场景）；
 * - sidecar 存在但哈希不符 → ok:false, reason:'mismatch'（视为被替换/升级未重新生成 pin）；
 * - 读取失败 → ok:false 并给出具体 reason。
 */
async function verifyBinaryIntegrity(cfg) {
  const bin = cfg.mediamtx && cfg.mediamtx.bin;
  if (!bin) return { ok: false, reason: 'no-bin' };
  const sidecar = bin + '.sha256';
  if (!fs.existsSync(sidecar)) {
    log.warn('未找到引擎二进制校验文件 ' + sidecar + '，跳过完整性校验（建议重新打包以生成 pin）');
    return { ok: true, skipped: true };
  }
  let expected;
  try {
    expected = fs.readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0].toLowerCase();
  } catch (e) {
    return { ok: false, reason: 'sidecar-unreadable' };
  }
  let actual;
  try { actual = await sha256File(bin); } catch (e) {
    return { ok: false, reason: 'bin-unreadable' };
  }
  if (actual !== expected) {
    log.error('引擎二进制校验失败：' + bin +
      '（实际 sha256 与前次打包记录不符，可能被替换或升级未重新生成校验文件）');
    return { ok: false, reason: 'mismatch', actual, expected };
  }
  return { ok: true };
}

module.exports = {
  BUNDLED_VERSION, CAP_TABLE, normalizeVersion, resolveCaps, capsFor, resetCaps,
  detectRunningVersion, checkVersionDrift, sha256File, verifyBinaryIntegrity,
};
