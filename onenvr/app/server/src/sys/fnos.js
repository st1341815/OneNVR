'use strict';

/**
 * 飞牛 fnOS 宿主机真实状态采集（零第三方依赖）。
 *
 * 设计边界（很重要）：
 *   - 存储：只读取 /proc/mounts、/sys/block、statfs、以及飞牛注入的 TRIM_* 路径；
 *     绝不格式化、挂载、卸载磁盘 —— 那是飞牛「存储空间」的职责。
 *   - 网络：只读取网卡、网关、DNS、监听状态；
 *     IP / 掩码 / 网关 / DNS 属于 NAS 系统设置，本应用一律只读，不修改。
 *   - 飞牛私有 API 需要 api-scope + TRIM_API_TOKEN，且不保证所有版本可用，
 *     所以这里用 Linux 通用接口，在飞牛任意版本、本机 Windows 开发环境都能跑。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';

const PSEUDO_FS = new Set([
  'proc', 'sysfs', 'devtmpfs', 'devpts', 'tmpfs', 'cgroup', 'cgroup2',
  'securityfs', 'pstore', 'efivarfs', 'bpf', 'tracefs', 'debugfs',
  'hugetlbfs', 'mqueue', 'fusectl', 'configfs', 'autofs', 'binfmt_misc',
  'overlay', 'squashfs', 'nsfs', 'ramfs',
]);

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (_) { return ''; }
}

function existsDir(p) {
  try { return p && fs.statSync(p).isDirectory(); } catch (_) { return false; }
}

function writableDir(p) {
  if (!existsDir(p)) return false;
  try { fs.accessSync(p, fs.constants.W_OK); return true; } catch (_) { return false; }
}

function statfsOf(dir) {
  try {
    const s = fs.statfsSync(dir);
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bfree) * Number(s.bsize);
    const avail = Number(s.bavail) * Number(s.bsize);
    if (!total) return null;
    return {
      total, free, avail, used: total - free,
      usedPercent: Math.round(((total - free) / total) * 1000) / 10,
    };
  } catch (_) { return null; }
}

/** 飞牛注入的运行时变量（安装后由 cmd/main 传给 Node 进程） */
function trimEnv() {
  const e = process.env;
  return {
    appName: e.TRIM_APPNAME || '',
    appDest: e.TRIM_APPDEST || '',
    pkgVar: e.TRIM_PKGVAR || '',
    pkgEtc: e.TRIM_PKGETC || '',
    pkgHome: e.TRIM_PKGHOME || '',
    servicePort: parseInt(e.TRIM_SERVICE_PORT, 10) || null,
    sharePaths: (e.TRIM_DATA_SHARE_PATHS || '').split(':').filter(Boolean),
    runUser: e.TRIM_RUN_USERNAME || '',
    appUser: e.TRIM_USERNAME || '',
    appVer: e.TRIM_APPVER || '',
  };
}

function platform() {
  const env = trimEnv();
  const release = readText('/etc/os-release');
  const nameMatch = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(release);
  const onFnos = !IS_WIN && (
    !!env.appDest || !!env.pkgVar || fs.existsSync('/etc/fnos-release') ||
    /fnos|feiniu|飞牛/i.test(release)
  );
  return {
    onFnos,
    osName: IS_WIN ? (os.type() + ' ' + os.release()) : (nameMatch ? nameMatch[1] : (release ? 'Linux' : '未知')),
    hostname: os.hostname(),
    kernel: IS_WIN ? '' : os.release(),
    arch: os.arch(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || '',
    systemTime: new Date().toISOString(),
    runUser: env.runUser || (IS_WIN ? (process.env.USERNAME || '') : (typeof process.getuid === 'function' ? String(process.getuid()) : '')),
    env,
  };
}

/** 解析 /proc/mounts，只保留真实有容量的文件系统 */
function mounts() {
  if (IS_WIN) return [];
  const txt = readText('/proc/mounts');
  const out = [];
  for (const line of txt.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 3) continue;
    const [device, mount, fstype] = f;
    if (PSEUDO_FS.has(fstype)) continue;
    if (/^(\/proc|\/sys|\/dev|\/run|\/boot|\/snap)(\/|$)/.test(mount)) continue;
    if (/^(\/dev\/loop|overlay|tmpfs)/.test(device)) continue;
    if (/\/docker\//.test(mount) || /@appcenter/.test(mount)) continue;
    out.push({ device, mount, fstype, options: f[3] || '' });
  }
  return out;
}

function volumeLabel(mount, env) {
  if (/@appshare/.test(mount)) return '飞牛应用共享卷';
  if (env.sharePaths.some((p) => mount.startsWith(p.replace(/\/$/, '')))) return '已授权共享目录所在卷';
  if (env.pkgVar && mount.startsWith(env.pkgVar)) return '应用数据卷';
  if (/^\/vol\d+/.test(mount) || /^\/volume\d+/.test(mount)) return '飞牛存储空间';
  if (/^\/mnt\//.test(mount)) return '挂载目录';
  return '文件系统';
}

/** 真实存储卷列表（带容量），Windows 开发环境降级为当前盘 */
function volumes(cfg) {
  const env = trimEnv();
  const rows = [];
  const seen = new Set();
  for (const m of mounts()) {
    const key = m.device + '|' + m.mount;
    if (seen.has(key)) continue;
    seen.add(key);
    const space = statfsOf(m.mount);
    if (!space) continue;
    rows.push(Object.assign({
      device: m.device, mount: m.mount, fstype: m.fstype,
      label: volumeLabel(m.mount, env),
      isVideoVolume: false,
    }, space));
  }
  if (IS_WIN) {
    const root = path.parse(path.resolve(cfg && cfg.videoDir ? cfg.videoDir : process.cwd())).root;
    const space = statfsOf(root);
    if (space) rows.push(Object.assign({
      device: root, mount: root, fstype: 'NTFS',
      label: '本机磁盘（开发环境）', isVideoVolume: false,
    }, space));
  }
  // 标记录像目录所在卷：取挂载点最长前缀
  const video = path.resolve((cfg && cfg.videoDir) || '/');
  let best = -1;
  rows.forEach((v, i) => {
    const m = v.mount.replace(/\/$/, '');
    if (video === m || video.startsWith(m + (m === '/' ? '' : '/'))) {
      if (m.length > (best < 0 ? -1 : rows[best].mount.length)) best = i;
    }
  });
  if (best >= 0) rows[best].isVideoVolume = true;
  rows.sort((a, b) => (b.isVideoVolume - a.isVideoVolume) || a.mount.localeCompare(b.mount));
  return rows;
}

/** 物理磁盘（/sys/block），不含分区与虚拟设备 */
function blockDevices() {
  if (IS_WIN) return [];
  let list = [];
  try { list = fs.readdirSync('/sys/block'); } catch (_) { return []; }
  const out = [];
  for (const name of list) {
    if (!/^(sd|hd|vd|nvme|mmcblk|xvd)/.test(name)) continue;
    const sectors = parseInt(readText('/sys/block/' + name + '/size'), 10) || 0;
    const model = readText('/sys/block/' + name + '/device/model').trim();
    const removable = readText('/sys/block/' + name + '/removable').trim() === '1';
    const ro = readText('/sys/block/' + name + '/ro').trim() === '1';
    out.push({ name: '/dev/' + name, size: sectors * 512, model, removable, readOnly: ro });
  }
  return out;
}

function hexIpToV4(hex) {
  try {
    const n = parseInt(hex, 16);
    return [(n & 0xff), (n >> 8 & 0xff), (n >> 16 & 0xff), (n >> 24 & 0xff)].join('.');
  } catch (_) { return ''; }
}

function defaultGateway() {
  const txt = readText('/proc/net/route');
  for (const line of txt.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length >= 3 && f[1] === '00000000') return hexIpToV4(f[2]);
  }
  return '';
}

function dnsServers() {
  const out = [];
  for (const line of readText('/etc/resolv.conf').split('\n')) {
    const m = /^\s*nameserver\s+(\S+)/.exec(line);
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

function ifaceState(name) {
  if (IS_WIN) return 'up';
  const s = readText('/sys/class/net/' + name + '/operstate').trim();
  return s || 'unknown';
}

/** 真实网卡列表（IP/掩码/MAC/状态） */
function network() {
  const ifs = os.networkInterfaces();
  const items = [];
  for (const name of Object.keys(ifs)) {
    const state = ifaceState(name);
    for (const a of ifs[name] || []) {
      if (a.family !== 'IPv4' && a.family !== 'IPv6') continue;
      items.push({
        name, family: a.family, address: a.address,
        netmask: a.netmask || '', mac: a.mac || '', cidr: a.cidr || '',
        internal: !!a.internal, state,
      });
    }
  }
  return {
    hostname: os.hostname(),
    interfaces: items,
    gateway: defaultGateway(),
    dns: dnsServers(),
    // DHCP/静态由飞牛系统设置决定，应用无法也不应探测/修改
    addressMode: 'managed-by-fnos',
    fnosHttpPort: trimEnv().servicePort,
  };
}

/** 飞牛授权给本应用、可以作为录像目录的路径 */
function authorizedPaths() {
  const env = trimEnv();
  const out = [];
  const seen = new Set();
  function add(p, source) {
    if (!p || seen.has(p) || !existsDir(p)) return;
    seen.add(p);
    out.push({ path: p.replace(/\/+$/, '') || '/', source, writable: writableDir(p) });
  }
  for (const p of env.sharePaths) add(p, '飞牛应用共享目录');
  if (env.pkgVar) add(env.pkgVar, '应用数据目录');
  if (env.pkgHome) add(env.pkgHome, '应用家目录');
  return out;
}

/** 录像目录候选：飞牛已授权目录 + 其中的一级子目录 + 应用默认目录 */
function candidateVideoDirs(cfg) {
  const auth = authorizedPaths();
  const out = [];
  const seen = new Set();
  function add(p, label, source, createHint) {
    p = String(p || '').replace(/\/+$/, '') || '/';
    if (seen.has(p)) return;
    seen.add(p);
    if (!existsDir(p)) {
      if (createHint) out.push({ path: p, label, source, writable: false, needCreate: true });
      return;
    }
    out.push({ path: p, label, source, writable: writableDir(p), needCreate: false });
  }
  for (const a of auth) {
    add(a.path, a.path, a.source, false);
    if (a.source === '飞牛应用共享目录') {
      add(path.join(a.path, 'video'), a.path + '/video（录像）', '飞牛应用共享目录', true);
      try {
        const subs = fs.readdirSync(a.path, { withFileTypes: true })
          .filter((e) => e.isDirectory()).slice(0, 24);
        for (const e of subs) add(path.join(a.path, e.name), e.name, '共享目录子文件夹', false);
      } catch (_) {}
    }
  }
  const env = trimEnv();
  if (env.pkgVar) add(path.join(env.pkgVar, 'video'), '应用数据目录/video（默认）', '应用数据目录', true);
  if (cfg && cfg.videoDir) add(cfg.videoDir, '当前录像目录', '当前生效', false);
  if (IS_WIN && cfg && cfg.videoDir) add(cfg.videoDir, '本机开发目录', '当前生效', false);
  return out;
}

/** 生成可访问的 URL（局域网 IPv4 优先） */
function accessUrls(port, altPort) {
  const out = [];
  const net = network();
  const seen = new Set();
  for (const a of net.interfaces) {
    if (a.internal || a.state === 'down') continue;
    if (a.family === 'IPv6' && /^fe80/i.test(a.address)) continue;
    const host = a.family === 'IPv6' ? '[' + a.address + ']' : a.address;
    const url = 'http://' + host + ':' + port + '/';
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ label: a.name + ' · ' + a.family, url, family: a.family });
  }
  if (altPort) {
    const v4 = net.interfaces.find((a) => a.family === 'IPv4' && !a.internal);
    if (v4) out.push({ label: '备用端口', url: 'http://' + v4.address + ':' + altPort + '/', family: 'IPv4' });
  }
  return out;
}

/** HTTPS 访问地址（只取 IPv4，避免自签名证书在 IPv6 上更容易报错、也避免地址噪音） */
function accessUrlsTls(port) {
  const out = [];
  const seen = new Set();
  for (const a of network().interfaces) {
    if (a.internal || a.state === 'down') continue;
    if (a.family !== 'IPv4') continue;
    const url = 'https://' + a.address + ':' + port + '/';
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ label: a.name + ' · 加密', url, family: a.family });
  }
  return out;
}

module.exports = {
  IS_WIN, trimEnv, platform, mounts, volumes, blockDevices,
  network, authorizedPaths, candidateVideoDirs, accessUrls, accessUrlsTls,
  statfsOf, existsDir, writableDir,
};
