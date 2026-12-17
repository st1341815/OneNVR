'use strict';

/**
 * 配置备份（合并自 EasyNVR 录像监控的备份页）。
 *
 * 备份内容（tar.gz）：
 *   backup.json     元信息（应用名、版本、生成时间、包含清单）
 *   settings.json   settings 表全部键值（含告警通道、监控阈值、录像计划参数等）
 *   channels.json   channels 表全部行（摄像机地址与凭据保持库内原样：库里是密文）
 *   nvr.conf        当前 nvr.conf（若存在）
 *
 * 明确「不备份」的：录像文件、recordings 索引、events、audit、日志 —— 那是运行数据不是配置，
 * 打进去只会让备份包变成几十 GB。恢复说明见 README（恢复 = 换回本机数据目录并重启，
 * 或只取 settings.json / nvr.conf 手工回填）。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const tar = require('../util/tar');
const db = require('../db');
const log = require('../util/log');

const NAME_RE = /^OneNVR-backup-[0-9]{8}-[0-9]{6}\.tar\.gz$/;
const KEEP = 20;

function dirOf(cfg) {
  return path.join(cfg.dataDir, 'backups');
}

function pad2(n) { return n < 10 ? '0' + n : '' + n; }

function stamp(ts) {
  const d = new Date(ts);
  return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' +
    pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
}

/** 生成一个备份包，返回 {name,size,mtime,path,files} */
function create(cfg, opts) {
  const o = opts || {};
  const now = o.now == null ? Date.now() : o.now;
  const name = 'OneNVR-backup-' + stamp(now) + '.tar.gz';
  const dir = dirOf(cfg);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const d = db.get();
  const settings = {};
  try {
    for (const r of d.all('SELECT key,value FROM settings')) settings[r.key] = r.value;
  } catch (_) {}
  let channels = [];
  try {
    channels = d.all('SELECT * FROM channels ORDER BY idx');
  } catch (_) {}

  const meta = {
    app: 'OneNVR',
    version: o.version || '',
    createdAt: now,
    format: 1,
    includes: ['settings.json', 'channels.json', 'nvr.conf(如有)'],
    note: '摄像机凭据为库内密文；恢复到另一台机器需连同 cred.key 一起迁移，否则请在通道管理里重填摄像机密码。',
  };

  const entries = [
    { name: 'backup.json', data: Buffer.from(JSON.stringify(meta, null, 2), 'utf8'), mtime: now },
    { name: 'settings.json', data: Buffer.from(JSON.stringify(settings, null, 2), 'utf8'), mtime: now },
    { name: 'channels.json', data: Buffer.from(JSON.stringify(channels, null, 2), 'utf8'), mtime: now },
  ];
  try {
    const conf = cfg.configFile || path.join(cfg.dataDir, 'nvr.conf');
    if (conf && fs.existsSync(conf)) {
      entries.push({ name: 'nvr.conf', data: fs.readFileSync(conf), mtime: now });
    }
  } catch (_) {}

  const raw = tar.create(entries);
  const gz = zlib.gzipSync(raw, { level: 6 });
  const abs = path.join(dir, name);
  fs.writeFileSync(abs, gz, { mode: 0o600 });
  prune(cfg);
  log.info('已生成配置备份：' + name + '（' + gz.length + ' 字节）');
  return { name, size: gz.length, mtime: now, files: entries.map((e) => e.name) };
}

function list(cfg) {
  const dir = dirOf(cfg);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => NAME_RE.test(n)); } catch (_) { return []; }
  const out = [];
  for (const n of names) {
    try {
      const st = fs.statSync(path.join(dir, n));
      out.push({ name: n, size: st.size, mtime: Math.round(st.mtimeMs) });
    } catch (_) {}
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

/** 把备份名解析成绝对路径；名字不合法（含路径穿越）返回 '' */
function absOf(cfg, name) {
  const n = String(name || '');
  if (!NAME_RE.test(n)) return '';
  const dir = path.resolve(dirOf(cfg));
  const abs = path.resolve(dir, n);
  if (!abs.startsWith(dir + path.sep)) return '';
  return fs.existsSync(abs) ? abs : '';
}

function read(cfg, name) {
  const abs = absOf(cfg, name);
  if (!abs) return null;
  const buf = zlib.gunzipSync(fs.readFileSync(abs));
  const files = tar.extract(buf);
  const out = { name, files: {} };
  for (const f of files) {
    if (f.name === 'backup.json') { try { out.meta = JSON.parse(f.data.toString('utf8')); } catch (_) {} }
    else if (f.name === 'settings.json') { try { out.settings = JSON.parse(f.data.toString('utf8')); } catch (_) {} }
    else if (f.name === 'channels.json') { try { out.channels = JSON.parse(f.data.toString('utf8')); } catch (_) {} }
    out.files[f.name] = f.data.length;
  }
  return out;
}

function remove(cfg, name) {
  const abs = absOf(cfg, name);
  if (!abs) return false;
  try { fs.unlinkSync(abs); return true; } catch (_) { return false; }
}

function prune(cfg) {
  const all = list(cfg);
  for (const f of all.slice(KEEP)) {
    try { fs.unlinkSync(path.join(dirOf(cfg), f.name)); } catch (_) {}
  }
}

module.exports = { NAME_RE, dirOf, create, list, absOf, read, remove, prune };
