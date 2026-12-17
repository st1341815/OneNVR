'use strict';

/**
 * 局域网设备发现：按真实子网掩码计算网段，TCP 探测常见 RTSP 端口。
 * 纯 Node，不依赖 nmap / arp；网段、端口、上限都可由应用设置人工指定。
 */

const os = require('os');
const net = require('net');
const rtsp = require('./rtsp');

const DEFAULT_PORTS = [554];
const DEFAULT_MAX_HOSTS = 512;
const HARD_MAX_HOSTS = 4096;
const CONCURRENCY = 96;

function ipToInt(s) {
  const p = String(s).split('.').map((x) => parseInt(x, 10));
  if (p.length !== 4 || p.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return null;
  return (((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0);
}

function intToIp(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function maskToPrefix(mask) {
  const m = ipToInt(mask || '');
  if (m === null) return 24;
  let bits = 0;
  let v = m;
  while (v & 0x80000000) { bits++; v = (v << 1) >>> 0; }
  return bits >= 8 && bits <= 32 ? bits : 24;
}

function cidrOf(ip, mask) {
  const prefix = maskToPrefix(mask);
  const base = (ipToInt(ip) & (prefix === 32 ? 0xFFFFFFFF : (0xFFFFFFFF << (32 - prefix)) >>> 0)) >>> 0;
  return { cidr: intToIp(base) + '/' + prefix, prefix, network: base >>> 0 };
}

/** 本机所有可扫描的 IPv4 网段：用真实 netmask，不再一律当成 /24 */
function localSubnets() {
  const out = [];
  const seen = new Set();
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] || []) {
      if (ni.family !== 'IPv4' && ni.family !== 4) continue;
      if (ni.internal) continue;
      const ip = ni.address;
      if (!ip || /^169\.254\./.test(ip) || /^127\./.test(ip)) continue;
      if (ipToInt(ip) === null) continue;
      const c = cidrOf(ip, ni.netmask);
      if (seen.has(c.cidr)) continue;
      seen.add(c.cidr);
      out.push({
        iface: name,
        ip,
        netmask: ni.netmask || '255.255.255.0',
        cidr: c.cidr,
        prefix: c.prefix,
        gatewayGuess: intToIp((c.network + 1) >>> 0),
      });
    }
  }
  return out;
}

/** 用户填的端口串：554,8554,10554 → [554,8554,10554]（最多 8 个，去重） */
function parsePorts(v) {
  const raw = Array.isArray(v) ? v.join(',') : String(v === undefined || v === null ? '' : v);
  const out = [];
  for (const s of raw.split(/[,，\s]+/)) {
    const n = parseInt(s, 10);
    if (!Number.isFinite(n) || n < 1 || n > 65535) continue;
    if (!out.includes(n)) out.push(n);
    if (out.length >= 8) break;
  }
  return out.length ? out : DEFAULT_PORTS.slice();
}

function clampInt(v, lo, hi, dflt) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
}

/**
 * 展开用户给的网段描述，支持：
 *   192.168.1.0/24、10.0.0.0/16、192.168.1.20-80、192.168.1.64、多段逗号分隔
 * 留空则按本机所有网卡的真实掩码自动展开。
 * @returns {Array<{ip:string,subnet:string}>} 最多 maxHosts 个，跳过网络号与广播地址
 */
function expandSpec(spec, maxHosts) {
  const limit = clampInt(maxHosts, 1, HARD_MAX_HOSTS, DEFAULT_MAX_HOSTS);
  const s = String(spec || '').trim();
  const chunks = s ? s.split(/[,，;；\s]+/).filter(Boolean) : localSubnets().map((x) => x.cidr);
  const out = [];
  const seen = new Set();

  for (const chunk of chunks) {
    // 范围：192.168.1.20-80
    const range = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.(\d{1,3})\s*-\s*(\d{1,3})$/.exec(chunk);
    if (range) {
      const from = Math.max(0, Math.min(255, parseInt(range[2], 10)));
      const to = Math.max(0, Math.min(255, parseInt(range[3], 10)));
      for (let i = Math.min(from, to); i <= Math.max(from, to) && out.length < limit; i++) {
        const ip = range[1] + '.' + i;
        if (!seen.has(ip)) { seen.add(ip); out.push({ ip, subnet: chunk }); }
      }
      continue;
    }

    const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?:\/(\d{1,2}))?$/.exec(chunk);
    if (!m) continue;
    const addr = ipToInt(m[1]);
    if (addr === null) continue;
    const prefix = m[2] === undefined ? 32 : clampInt(m[2], 8, 32, 24);
    const size = Math.pow(2, 32 - prefix);
    const network = (addr & (prefix === 32 ? 0xFFFFFFFF : (0xFFFFFFFF << (32 - prefix)) >>> 0)) >>> 0;
    const first = prefix >= 31 ? 0 : 1;
    const last = prefix >= 31 ? size - 1 : size - 2;
    for (let i = first; i <= last && out.length < limit; i++) {
      const ip = intToIp((network + i) >>> 0);
      if (!seen.has(ip)) { seen.add(ip); out.push({ ip, subnet: intToIp(network) + '/' + prefix }); }
    }
  }
  return out;
}

function tcpPing(host, port, timeout) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let done = false;
    const fin = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (_) {}
      resolve(ok);
    };
    sock.setTimeout(timeout || 400);
    sock.on('connect', () => fin(true));
    sock.on('timeout', () => fin(false));
    sock.on('error', () => fin(false));
  });
}

async function pool(tasks, limit) {
  const results = [];
  let i = 0;
  const workers = new Array(Math.min(limit, tasks.length)).fill(0).map(async () => {
    while (i < tasks.length) {
      const idx = i++;
      try { results.push(await tasks[idx]()); } catch (_) {}
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * @param {string} spec 网段描述，留空自动按真实掩码扫描所有网卡网段
 * @param {number} budgetMs 总时间预算
 * @param {{ports?:string|number[],maxHosts?:number,selfIps?:string[]}} opts 可人工调整
 */
async function scan(spec, budgetMs, opts) {
  opts = opts || {};
  const maxHosts = clampInt(opts.maxHosts, 1, HARD_MAX_HOSTS, DEFAULT_MAX_HOSTS);
  const ports = parsePorts(opts.ports);
  const targets = expandSpec(spec, maxHosts);
  if (!targets.length) return [];

  const selfIps = new Set(opts.selfIps || localSubnets().map((s) => s.ip));
  const budget = Number(budgetMs) ||
    Math.max(8000, Math.ceil(targets.length / CONCURRENCY) * 350 + 3000);
  const deadline = Date.now() + budget;
  const tasks = targets.map((t) => async () => {
    if (Date.now() > deadline || selfIps.has(t.ip)) return null;
    for (const port of ports) {
      if (await tcpPing(t.ip, port, 300)) return { ip: t.ip, port, subnet: t.subnet };
    }
    return null;
  });

  const hits = (await pool(tasks, CONCURRENCY)).filter(Boolean).slice(0, maxHosts);

  // 对命中的地址做一次 RTSP 探测，拿编码信息（探测失败不影响「端口开着」这一事实）
  const enriched = await Promise.all(hits.map(async (h) => {
    const url = 'rtsp://' + h.ip + ':' + h.port + '/';
    let p;
    try { p = await rtsp.probe(url, 1200); } catch (_) { p = {}; }
    return Object.assign({}, h, {
      reachable: true,
      rtsp: true,
      codec: p.codec || '',
      hint: p.reason || '',
      suggestedUrl: url,
    });
  }));

  return enriched;
}

module.exports = {
  scan, localSubnets, tcpPing, expandSpec, parsePorts, cidrOf, ipToInt, intToIp,
  DEFAULT_PORTS, DEFAULT_MAX_HOSTS, HARD_MAX_HOSTS,
};
