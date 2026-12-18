'use strict';

/**
 * 单 JSON 配置备份（对齐 erm 的备份页）：手动 + 每日定时，可列表 / 恢复 / 删除 / 导入 / 导出，
 * 落点可选「本机目录 / 对象存储 / 两者」（backup_target），并保留最近 N 份（backup_keep / s3_keep）。
 *
 * 与老 tar.gz 本机快照（backup.js）并存：那份是「留档」，这份是「能一键恢复、能搬到另一台、能上云」。
 *
 * 为什么单 JSON：
 *   - 只用标准库，单文件恢复不涉及压缩包路径穿越；
 *   - 备份的是配置本身，直接能看、能 diff；
 *   - 配置通常几十 KB，压缩收益为零。
 *
 * 恢复时保护 backup.cfg（备份开关 / 目录 / 对象存储参数是「管理面」—— 从旧快照恢复业务配置，
 * 不该顺手把备份功能自己关掉 / 退回旧落点）。
 */

const fs = require('fs');
const path = require('path');
const db = require('../db');
const log = require('../util/log');
const S3 = require('../util/s3');
const secret = require('../util/secret');
const settings = require('./settings');
const backupScope = require('./backup-scope');

const PREFIX = 'onenvr-backup-';
const SUFFIX = '.json';
// 只认自己写出来的文件名，防止 restore/delete 被 ../ 之类的话术带出备份目录
const NAME_RE = /^onenvr-backup-\d{8}-\d{6}(?:-\d+)?\.json$/;

const CFG_KEY = 'backup.cfg';
const STATE_KEY = 'backup.state';
const KIND = 'onenvr-backup';

const MAX_IMPORT_BYTES = 8 * 1024 * 1024;   // 手动导入上限 8 MB（正常几十 KB）

// 备份范围（四张表 + nvr.conf）与列清单唯一定义在 sys/backup-scope.js：
// 列按 PRAGMA table_info 动态取 —— 旧版手写白名单漏过 v2/v4 给 channels 加的 6 列，
// 恢复时 motion / device_uid / onvif_xaddr / ptz_token 等整列回默认值。
// 不含 recordings / events / audit：运行数据不是配置。

const DEFAULTS = {
  backup_enabled: false,
  backup_dir: '',                 // 空 = dataDir/backups-json
  backup_time: '03:00',
  backup_weekdays: [1, 2, 3, 4, 5, 6, 7],
  backup_keep: 20,
  backup_include_config: true,
  // 摄像机凭据密钥（dataDir/cred.key）是否随备份走：通道 URL 在库里是密文，跨机 / 重装后
  // 没有这把密钥就解不开（只能重填摄像机密码），恢复码也一样。上对象存储时等于把
  // 密文 + 密钥一起放云端（同桶可解），关闭它则须手工迁移 cred.key。
  backup_include_cred: true,
  backup_extra_files: [],
  backup_target: 'local',         // local / s3 / both
  s3_endpoint: '',
  s3_region: 'us-east-1',
  s3_bucket: '',
  s3_prefix: '',
  s3_access_key: '',
  s3_secret_key: '',
  s3_path_style: true,
  s3_verify_ssl: true,
  s3_keep: 20,
};

// 恢复时 settings 表里不覆盖的键（管理面 / 状态，属于当前实例）
//   backup.cfg   备份开关、落点、S3 参数 —— 别让旧快照把备份功能自己关掉 / 退回旧落点
//   backup.state 上次备份水位 —— 回退成旧日期会让当天再触发一次定时备份
const PROTECTED_KEYS = ['backup.cfg', 'backup.state', 'archive.cfg'];

function pad2(n) { return n < 10 ? '0' + n : '' + n; }

function stamp(ts) {
  const d = new Date(ts);
  return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' +
    pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
}
function dayStr(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}
function dtStr(ts) {
  const d = new Date(ts);
  return dayStr(ts) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

/* ---------------- 设置读写（settings 表） ---------------- */

function readCfg() {
  const out = Object.assign({}, DEFAULTS);
  try {
    const r = db.get().get('SELECT value FROM settings WHERE key=?', CFG_KEY);
    if (r && r.value) Object.assign(out, JSON.parse(r.value));
  } catch (_) {}
  if (!Array.isArray(out.backup_weekdays)) out.backup_weekdays = [1, 2, 3, 4, 5, 6, 7];
  if (!Array.isArray(out.backup_extra_files)) out.backup_extra_files = [];
  return out;
}

function writeCfg(v) {
  // 先读现有再合并：未提供的字段（如留空的 s3_secret_key）保留原值，不被打回默认
  const merged = Object.assign({}, readCfg(), v || {});
  db.get().run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', CFG_KEY, JSON.stringify(merged));
  return merged;
}

function readState() {
  try {
    const r = db.get().get('SELECT value FROM settings WHERE key=?', STATE_KEY);
    return (r && r.value) ? JSON.parse(r.value) : {};
  } catch (_) { return {}; }
}

function writeState(st) {
  db.get().run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', STATE_KEY, JSON.stringify(st || {}));
}

function toPublic() {
  const c = readCfg();
  // 密钥不回显给前端；用「是否已填」代替原文
  return {
    ok: true,
    config: c,
    hasSecret: !!c.s3_secret_key,
    defaults: DEFAULTS,
    targets: ['local', 's3', 'both'],
    next: nextBackupStr(c),
    state: readState(),
  };
}

/* ---------------- 落点 / S3 ---------------- */

function dirOf(cfg) {
  const c = readCfg();
  return c.backup_dir || path.join(cfg.dataDir, 'backups-json');
}

function target() { const t = String(readCfg().backup_target || 'local').toLowerCase(); return ['local', 's3', 'both'].includes(t) ? t : 'local'; }
function wantLocal() { return target() !== 's3'; }
function wantS3() { return target() !== 'local'; }

function s3Ready() {
  const c = readCfg();
  if (!wantS3()) return { ok: false, error: '未启用对象存储' };
  const miss = [];
  if (!String(c.s3_endpoint || '').trim()) miss.push('服务地址');
  if (!String(c.s3_bucket || '').trim()) miss.push('Bucket');
  if (!String(c.s3_access_key || '').trim()) miss.push('Access Key');
  if (!String(c.s3_secret_key || '').trim()) miss.push('Secret Key');
  if (miss.length) return { ok: false, error: '缺少：' + miss.join('、') };
  const ep = String(c.s3_endpoint || '');
  if (!/^https?:\/\//.test(ep)) return { ok: false, error: '服务地址要以 http:// 或 https:// 开头' };
  return { ok: true, error: '' };
}

function s3Client() {
  const c = readCfg();
  return new S3.S3Client({
    endpoint: c.s3_endpoint,
    accessKey: c.s3_access_key,
    secretKey: c.s3_secret_key,
    region: c.s3_region || 'us-east-1',
    pathStyle: c.s3_path_style !== false,
    verifySsl: c.s3_verify_ssl !== false,
  });
}

function keyOf(name) { return String(readCfg().s3_prefix || '') + String(name); }
function nameOf(key) {
  const pre = String(readCfg().s3_prefix || '');
  if (pre && !String(key).startsWith(pre)) return '';
  return String(key).slice(pre.length);
}

async function s3Test() {
  const ready = s3Ready();
  if (!ready.ok) return { ok: false, error: ready.error };
  const c = readCfg();
  const bucket = c.s3_bucket;
  let cli;
  try { cli = s3Client(); } catch (e) { return { ok: false, error: '初始化失败：' + e.message }; }
  try { await cli.headBucket(bucket); }
  catch (e) { return { ok: false, error: '连接失败：' + e.message }; }
  const probe = keyOf('.probe-' + Date.now() + '.json');
  try {
    await cli.putObject(bucket, probe, Buffer.from('{"probe":true}'), 'application/json');
    const got = await cli.getObject(bucket, probe);
    if (got.toString('utf8') !== '{"probe":true}') return { ok: false, error: '写入后读回内容不一致' };
  } catch (e) {
    return { ok: false, error: '读写测试失败：' + e.message };
  } finally {
    try { await cli.deleteObject(bucket, probe); } catch (_) {}
  }
  return { ok: true, message: '连接正常（' + c.s3_endpoint + ' / ' + bucket + '）' };
}

async function s3List() {
  const ready = s3Ready();
  if (!ready.ok) return [];
  try {
    const c = readCfg();
    const cli = s3Client();
    const rows = await cli.listAll(c.s3_bucket, c.s3_prefix || '');
    const out = [];
    for (const r of rows) {
      const name = nameOf(r.key || '');
      if (!NAME_RE.test(name)) continue;
      out.push({
        file: name,
        size: r.size || 0,
        time_str: nameTime(name) || r.lastModified || '',
        reason: '',
        items: [],
        version: '',
        readable: true,
        source: 's3',
      });
    }
    out.sort((a, b) => (a.file < b.file ? 1 : -1));
    return out;
  } catch (e) {
    log.warn('[backup] 对象存储列举失败：' + e.message);
    return [];
  }
}

async function s3Prune(exclude) {
  const c = readCfg();
  const keep = Number(c.s3_keep || 0);
  if (keep <= 0) return [];
  try {
    const cli = s3Client();
    const rows = (await cli.listAll(c.s3_bucket, c.s3_prefix || '')).filter((r) => NAME_RE.test(nameOf(r.key || '')));
    rows.sort((a, b) => (a.key < b.key ? 1 : -1));
    const removed = [];
    for (const r of rows.slice(keep)) {
      const key = r.key || '';
      if (key && nameOf(key) === exclude) continue;
      try { await cli.deleteObject(c.s3_bucket, key); removed.push(key); }
      catch (e) { log.warn('[backup] 对象存储清理失败 ' + key + '：' + e.message); }
    }
    return removed;
  } catch (e) { log.warn('[backup] 对象存储清理异常：' + e.message); return []; }
}

/* ---------------- 采集 ---------------- */

function collectConfig(cfg, version) {
  const d = db.get();
  const c = readCfg();
  let nvrConf = '';
  try { nvrConf = fs.readFileSync(settings.fileOf(cfg), 'utf8'); } catch (_) {}
  const uv = (d.get('PRAGMA user_version') || {}).user_version || 0;
  const out = {
    product: 'OneNVR',
    type: 'config-backup',
    appVersion: version || '',
    userVersion: uv,
    exportedAt: new Date().toISOString(),
    nvrConf,
    tables: backupScope.selectAll(d),
  };
  // 摄像机凭据密钥：库里 main_url/sub_url 与恢复码（recovery_enc）都是这把 key 加密的，
  // 不带它跨机 / 重装后整批密文解不开。与密文同包等价于同权，故给个开关能关掉。
  if (c.backup_include_cred !== false) {
    try {
      const k = String(fs.readFileSync(cfg.credKeyFile, 'utf8') || '').trim();
      if (/^[0-9a-fA-F]{64}$/.test(k)) out.credKey = k;
    } catch (_) {}
  }
  return out;
}

/**
 * 把备份里的摄像机凭据密钥写回 cfg.credKeyFile（与当前不同才写，旧值留一份 .bak-<时间>）。
 * 合法值 = 64 位 hex（util/secret.js 的格式）。写回成功后清掉 secret 的进程内密钥缓存
 * —— 不清的话 loadKey 仍返回旧 key，恢复回来的密文一条都解不开。
 * 返回 { restored, warn }；warn 是给界面 / 日志的提示文案（无问题为空串）。
 */
function applyCredKey(cfg, raw) {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key) {
    return { restored: false, warn: '这份备份不含摄像机凭据密钥（2.1.13 起才带）：通道密码 / 恢复码仍是密文，跨机恢复后需重填摄像机密码' };
  }
  if (!/^[0-9a-fA-F]{64}$/.test(key)) {
    return { restored: false, warn: '备份里的摄像机凭据密钥格式不对，已跳过（未改当前密钥）' };
  }
  if (!cfg.credKeyFile) return { restored: false, warn: '' };
  let cur = '';
  try { cur = String(fs.readFileSync(cfg.credKeyFile, 'utf8') || '').trim(); } catch (_) {}
  if (cur.toLowerCase() === key.toLowerCase()) return { restored: false, warn: '' };
  try {
    if (cur) fs.writeFileSync(cfg.credKeyFile + '.bak-' + stamp(Date.now()), cur, { mode: 0o600 });
    fs.writeFileSync(cfg.credKeyFile, key, { mode: 0o600 });
    try { fs.chmodSync(cfg.credKeyFile, 0o600); } catch (_) {}
  } catch (e) {
    return { restored: false, warn: '写回摄像机凭据密钥失败：' + e.message };
  }
  if (typeof secret.resetKeyCache === 'function') secret.resetKeyCache();
  return { restored: true, warn: '' };
}

/* ---------------- 备份生成 ---------------- */

function nameTaken(dir, name) {
  try { if (fs.existsSync(path.join(dir, name))) return true; } catch (_) {}
  return false;
}

function writeAtomic(abs, text) {
  const tmp = abs + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, abs);
}

async function runBackup(cfg, reason, version, now) {
  const c = readCfg();
  const ts = now == null ? Date.now() : now;
  const toLocal = wantLocal(), toS3 = wantS3();

  if (toS3) {
    const ready = s3Ready();
    if (!ready.ok) return { ok: false, error: '对象存储未配置好：' + ready.error };
  }

  let dir = '';
  let staging = null;
  if (toLocal) {
    dir = dirOf(cfg);
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) {
      return { ok: false, error: '备份目录不可用：' + e.message };
    }
  } else {
    staging = fs.mkdtempSync(path.join(require('os').tmpdir(), 'onenvr-backup-'));
    dir = staging;
  }

  const files = {};
  const items = [];
  if (c.backup_include_config !== false) {
    const conf = collectConfig(cfg, version);
    files['config.json'] = conf;
    items.push('config.json');
  }
  // 额外文件：按绝对路径收集（超出 2 MB 或读不了就跳过并告警）
  const extra = [];
  const warns = [];
  for (const raw of c.backup_extra_files) {
    const p = String(raw || '').trim();
    if (!p) continue;
    if (!path.isAbsolute(p)) { warns.push('跳过（不是绝对路径）：' + p); continue; }
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) { warns.push('跳过（文件不存在）：' + p); continue; }
      if (st.size > 2 * 1024 * 1024) { warns.push('跳过（超过 2 MB）：' + p); continue; }
      const blob = fs.readFileSync(p);
      const item = { path: p, size: st.size };
      try {
        const text = blob.toString('utf8');
        try { item.kind = 'json'; item.data = JSON.parse(text); }
        catch (_) { item.kind = 'text'; item.data = text; }
      } catch (_) { item.kind = 'binary'; item.data = blob.toString('base64'); }
      extra.push(item);
    } catch (e) { warns.push('读取失败 ' + p + '：' + e.message); }
  }
  if (!Object.keys(files).length && !extra.length) {
    if (staging) { try { fs.rmSync(staging, { recursive: true, force: true }); } catch (_) {} }
    return { ok: false, error: '没有可备份的内容：配置没勾，额外文件也没读到' };
  }

  const doc = {
    app: 'OneNVR',
    kind: KIND,
    version: version || '',
    created_at: dtStr(ts),
    created_ts: Math.floor(ts / 1000),
    reason: reason,
    items: items.concat(extra.map((e) => e.path)),
    files,
    extra,
  };
  const text = JSON.stringify(doc, null, 2);

  let name = PREFIX + stamp(ts) + SUFFIX;
  let n = 2;
  while (nameTaken(dir, name)) { name = PREFIX + stamp(ts) + '-' + (n++) + SUFFIX; }
  const abs = path.join(dir, name);
  try {
    writeAtomic(abs, text);
    try { fs.chmodSync(abs, 0o600); } catch (_) {}
  } catch (e) {
    if (staging) { try { fs.rmSync(staging, { recursive: true, force: true }); } catch (_) {} }
    return { ok: false, error: '写备份失败：' + e.message };
  }

  let s3Res = null;
  if (toS3) {
    try {
      const cli = s3Client();
      const bucket = c.s3_bucket;
      const key = keyOf(name);
      await cli.putObject(bucket, key, Buffer.from(text, 'utf8'), 'application/json');
      s3Res = { ok: true, bucket, key, removed: await s3Prune(name) };
    } catch (e) {
      s3Res = { ok: false, error: e.message };
      if (!toLocal) {
        if (staging) { try { fs.rmSync(staging, { recursive: true, force: true }); } catch (_) {} }
        return { ok: false, error: '上传对象存储失败：' + e.message };
      }
      warns.push('上传对象存储失败：' + e.message);
    }
  }

  const removed = toLocal ? prune(cfg, c.backup_keep, name) : [];
  if (staging) { try { fs.rmSync(staging, { recursive: true, force: true }); } catch (_) {} }

  // 记录水位线
  const st = readState();
  st.last_backup_day = dayStr(ts);
  st.last_backup_ts = Math.floor(ts / 1000);
  st.last_backup_file = name;
  writeState(st);

  return {
    ok: true, file: name, size: Buffer.byteLength(text, 'utf8'), items: doc.items,
    removed, warnings: warns, created_at: doc.created_at, reason, target: target(), s3: s3Res,
  };
}

/* ---------------- 列表 / 计数 ---------------- */

function nameTime(name) {
  const m = /^onenvr-backup-(\d{8})-(\d{6})/.exec(String(name || ''));
  if (!m) return '';
  const y = +m[1].slice(0, 4), mo = +m[1].slice(4, 6) - 1, d = +m[1].slice(6, 8);
  const hh = +m[2].slice(0, 2), mi = +m[2].slice(2, 4), ss = +m[2].slice(4, 6);
  const dt = new Date(y, mo, d, hh, mi, ss);
  return isNaN(dt.getTime()) ? '' : dtStr(dt.getTime());
}

function listLocal(cfg, limit) {
  const dir = dirOf(cfg);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => NAME_RE.test(n)); } catch (_) { return []; }
  names.sort((a, b) => (a < b ? 1 : -1));
  const out = [];
  for (const name of names.slice(0, Math.max(1, Number(limit) || 100))) {
    try {
      const st = fs.statSync(path.join(dir, name));
      let meta = {};
      try { meta = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch (_) {}
      out.push({
        file: name, size: st.size, time_str: nameTime(name),
        reason: meta.reason || '', items: meta.items || [], version: meta.version || '',
        readable: !!meta.kind, source: 'local',
      });
    } catch (_) {}
  }
  return out;
}

async function listBackups(cfg, limit) {
  const rows = listLocal(cfg, limit);
  if (wantS3()) {
    const s3rows = await s3List();
    const by = {};
    for (const r of rows) by[r.file] = r;
    for (const r of s3rows) {
      const hit = by[r.file];
      if (!hit) by[r.file] = r;
      else { hit.source = 'both'; hit.readable = true; }
    }
    return Object.values(by).sort((a, b) => (a.file < b.file ? 1 : -1)).slice(0, Math.max(1, Number(limit) || 100));
  }
  return rows;
}

/* ---------------- 读 / 导出 / 删除 ---------------- */

async function loadText(cfg, name) {
  if (!NAME_RE.test(String(name || ''))) throw new Error('备份文件名不合法');
  const dir = dirOf(cfg);
  const abs = path.join(dir, String(name));
  if (fs.existsSync(abs)) return { text: fs.readFileSync(abs, 'utf8'), source: 'local' };
  if (wantS3()) {
    const ready = s3Ready();
    if (!ready.ok) throw new Error('本地没有这份备份，且对象存储未配置好：' + ready.error);
    try {
      const c = readCfg();
      const raw = await s3Client().getObject(c.s3_bucket, keyOf(String(name)));
      return { text: raw.toString('utf8'), source: 's3' };
    } catch (e) {
      if (e.status === 404 || e.code === 'NoSuchKey' || e.code === 'NoSuchBucket') throw new Error('备份不存在：' + name);
      throw new Error('从对象存储读取失败：' + e.message);
    }
  }
  throw new Error('备份不存在：' + name);
}

async function exportText(cfg, name) {
  try {
    const { text } = await loadText(cfg, name);
    const size = Buffer.byteLength(text, 'utf8');
    if (size > MAX_IMPORT_BYTES) return { ok: false, error: '文件太大，不通过页面导出' };
    return { ok: true, file: name, content: text, size };
  } catch (e) { return { ok: false, error: e.message }; }
}

async function remove(cfg, name) {
  if (!NAME_RE.test(String(name || ''))) return { ok: false, error: '备份文件名不合法' };
  const hit = [];
  const dir = dirOf(cfg);
  const abs = path.join(dir, String(name));
  if (fs.existsSync(abs)) {
    try { fs.unlinkSync(abs); hit.push('local'); }
    catch (e) { return { ok: false, error: '删除失败：' + e.message }; }
  }
  if (wantS3() && s3Ready().ok) {
    try {
      const c = readCfg();
      await s3Client().deleteObject(c.s3_bucket, keyOf(String(name)));
      hit.push('s3');
    } catch (e) {
      if (!(e.status === 404 || e.code === 'NoSuchKey' || e.code === 'NoSuchBucket')) {
        return { ok: false, error: '对象存储删除失败：' + e.message };
      }
    }
  }
  if (!hit.length) return { ok: false, error: '备份不存在：' + name };
  return { ok: true, deleted: name, where: hit };
}

/* ---------------- 导入 ---------------- */

async function importFile(cfg, name, text, version) {
  const c = readCfg();
  let dir = dirOf(cfg);
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) {
    return { ok: false, error: '备份目录不可用：' + e.message };
  }
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: '文件是空的' };
  const size = Buffer.byteLength(text, 'utf8');
  if (size > MAX_IMPORT_BYTES) return { ok: false, error: '文件太大（上限 8 MB）' };
  let doc;
  try { doc = JSON.parse(text); } catch (e) { return { ok: false, error: '不是合法 JSON：' + e.message }; }
  if (!doc || typeof doc !== 'object' || doc.kind !== KIND) return { ok: false, error: '不是本应用的备份文件（缺 kind=' + KIND + '）' };
  const files = doc.files && typeof doc.files === 'object' ? doc.files : {};
  if (!files['config.json'] && !(doc.extra || []).length) return { ok: false, error: '这份备份里既没有 config.json，也没有额外文件' };

  // 文件名时间戳取内容里的 created_at，取不到才用当前时间
  let baseStamp = stamp(Date.now());
  if (doc.created_at) {
    const t = Date.parse(String(doc.created_at).replace(' ', 'T'));
    if (!isNaN(t)) baseStamp = stamp(t);
  }
  let fname = PREFIX + baseStamp + SUFFIX, k = 2;
  while (nameTaken(dir, fname)) { fname = PREFIX + baseStamp + '-' + (k++) + SUFFIX; }

  try { writeAtomic(path.join(dir, fname), text); try { fs.chmodSync(path.join(dir, fname), 0o600); } catch (_) {} }
  catch (e) { return { ok: false, error: '写入备份目录失败：' + e.message }; }

  const removed = prune(cfg, c.backup_keep, fname);
  return {
    ok: true, file: fname, original: String(name || ''), size,
    items: doc.items || [], reason: doc.reason || 'imported',
    version: doc.version || version || '', created_at: doc.created_at || '', removed,
  };
}

/* ---------------- 恢复 ---------------- */

async function restore(cfg, name, version) {
  if (!NAME_RE.test(String(name || ''))) return { ok: false, error: '备份文件名不合法' };
  let doc;
  try { doc = JSON.parse((await loadText(cfg, name)).text); }
  catch (e) { return { ok: false, error: e.message }; }
  const conf = (doc.files || {}).config || (doc.files || {})['config.json'];
  if (!conf || typeof conf !== 'object' || !conf.tables) return { ok: false, error: '这份备份里没有 config，恢复不了配置' };

  // 先把当前配置存一份（reason=pre-restore），恢复错了还能回去
  const pre = await runBackup(cfg, 'pre-restore', version, Date.now());

  const d = db.get();
  const curUv = (d.get('PRAGMA user_version') || {}).user_version || 0;
  if (Number(conf.userVersion) > Number(curUv)) {
    return { ok: false, error: '备份来自更高版本（' + (conf.appVersion || '') + '），无法恢复到当前版本' };
  }

  // 保护管理面 / 状态：backup.cfg（备份设置）与 backup.state（上次水位）不随旧快照回退。
  // 当前实例没有这个键（全新）时不写回，保留备份里的值。
  const protectedVals = {};
  for (const k of PROTECTED_KEYS) {
    try { const r = d.get('SELECT value FROM settings WHERE key=?', k); if (r) protectedVals[k] = r.value; } catch (_) {}
  }
  const warns = [];

  // 1) nvr.conf 原样写回（先逐行校验，避免写坏）
  if (typeof conf.nvrConf === 'string') {
    for (const ln of conf.nvrConf.split(/\r?\n/)) {
      const s = ln.trim();
      if (!s || s.startsWith('#')) continue;
      const i = s.indexOf('=');
      if (i <= 0 || !s.slice(0, i).trim()) return { ok: false, error: '备份里的 nvr.conf 含有非法行：' + s };
    }
    const file = settings.fileOf(cfg);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeAtomic(file, conf.nvrConf);
  }

  // 1.5) 摄像机凭据密钥：库里通道 URL 与恢复码都是这把 key 加密的，备份里有且与当前
  //      不同就写回（旧的留一份 .bak-<时间>），否则恢复回来的密文全都解不开。
  const credRes = applyCredKey(cfg, conf.credKey);
  if (credRes.warn) warns.push(credRes.warn);
  const credRestored = credRes.restored;

  // 2) SQLite 表按备份重建（先删后插，置于事务内；列按当前库动态取，见 backup-scope.js）
  d.tx(() => {
    backupScope.restoreAll(d, conf.tables);
    // 恢复后写回受保护键，避免备份功能自己关掉 / 退回旧落点 / 水位回退重复备份
    for (const k of PROTECTED_KEYS) {
      if (protectedVals[k] !== undefined) {
        d.run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', k, protectedVals[k]);
      }
    }
  });

  try { settings.applyTo(cfg, settings.read(cfg).values); } catch (_) {}
  log.info('配置已从备份恢复：' + name + '（pre-restore：' + (pre.file || '') + '）' +
    (credRestored ? '，摄像机凭据密钥已随备份写回' : ''));
  return {
    ok: true, restored_from: name, restored_files: backupScope.BACKUP_TABLES.concat(['nvr.conf']),
    skipped_keys: PROTECTED_KEYS.slice(), pre_backup: pre.file || '',
    cred_key_restored: credRestored, warnings: warns,
    created_at: doc.created_at || '', needRestart: true,
  };
}

/* ---------------- 清理 / 定时 ---------------- */

function prune(cfg, keep, exclude) {
  const dir = dirOf(cfg);
  const k = keep == null ? Number(readCfg().backup_keep || 0) : Number(keep);
  if (k <= 0) return [];
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => NAME_RE.test(n)); } catch (_) { return []; }
  names.sort((a, b) => (a < b ? 1 : -1));
  const removed = [];
  for (const name of names.slice(k)) {
    if (name === exclude) continue;
    try { fs.unlinkSync(path.join(dir, name)); removed.push(name); } catch (_) {}
  }
  return removed;
}

function hmOf() {
  const raw = String(readCfg().backup_time || '03:00').trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!m) return [3, 0];
  const h = Number(m[1]), mm = Number(m[2]);
  return (h >= 0 && h <= 23 && mm >= 0 && mm <= 59) ? [h, mm] : [3, 0];
}

function readyToBackup() {
  // 本机目录总有默认（dataDir/backups-json），云端落点才要连接参数齐备
  if (wantS3() && !s3Ready().ok) return false;
  return true;
}

function backupDue(state) {
  const c = readCfg();
  if (!c.backup_enabled) return false;
  if (!readyToBackup()) return false;
  const now = new Date();
  const days = (c.backup_weekdays || []).map(Number);
  const dow = now.getDay() === 0 ? 7 : now.getDay();  // ISO 1-7
  if (!days.includes(dow)) return false;
  const [hh, mm] = hmOf();
  if (now.getHours() < hh || (now.getHours() === hh && now.getMinutes() < mm)) return false;
  const st = state || readState();
  return st.last_backup_day !== dayStr(Date.now());
}

function nextBackupStr(c) {
  const cfg = c || readCfg();
  if (!cfg.backup_enabled) return '未启用';
  if (wantS3()) {
    const ready = s3Ready();
    if (!ready.ok) return '对象存储未配置好：' + ready.error;
  }
  const days = (cfg.backup_weekdays || []).map(Number);
  const [hh, mm] = hmOf();
  const now = new Date();
  for (let i = 0; i < 15; i++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, hh, mm, 0, 0);
    const dow = day.getDay() === 0 ? 7 : day.getDay();
    if (!days.includes(dow)) continue;
    if (day.getTime() > now.getTime()) return dayStr(day.getTime()) + ' ' + pad2(hh) + ':' + pad2(mm);
  }
  return '—';
}

module.exports = {
  CFG_KEY, STATE_KEY, DEFAULTS, KIND, NAME_RE, PROTECTED_KEYS,
  readCfg, writeCfg, readState, writeState, toPublic, applyCredKey,
  dirOf, target, wantLocal, wantS3, s3Ready, s3Test,
  runBackup, listBackups, restore, remove, exportText, importFile, prune,
  backupDue, nextBackupStr,
};
