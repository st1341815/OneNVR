'use strict';

/**
 * 录像归档（本地缓冲层 → 局域网 SMB/NFS 挂载目录）。
 *
 * 状态机（recordings.archive_state）：
 *   ''（未入队，旧数据/归档关闭时）
 *   queued ─▶ uploading ─┬─▶ archived ─▶ (hotSweep) local_deleted=1
 *                        └─▶ failed ─(1m/5m/30m/2h 退避，无限重试)─▶ queued
 *   本地文件未归档就消失 → missing（告警，不再重试）
 *
 * 三条铁律：
 *   1. 永不删未归档的本地文件（hotSweep 只动 archive_state='archived'）；
 *   2. 30 秒 tick 在「无队列」时对归档目录零系统调用（只查 DB）；
 *   3. 单飞 + 每步超时（archiveFs.withTimeout），挂载卡死只让本轮失败退避，不阻塞 API。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const db = require('../db');
const log = require('../util/log');
const archiveFs = require('../util/archiveFs');
const recIndex = require('../media/recordingIndex');
const reclayout = require('../util/reclayout');
const alerts = require('./alerts');
const settings = require('./settings');

const KEY = 'archive.cfg';
const TICK_MS = 30000;
const GB = 1024 * 1024 * 1024;
const WRITING_MS = 120 * 1000;       // 与 recordingIndex.WRITING_MS 一致：mtime 太新视为还在写
const BACKOFF_SEC = [60, 300, 1800, 7200];
const PENDING_ALERT_BYTES = 4 * GB;
const UPLOAD_PER_TICK = 3;           // 一轮最多传几段（段小、LAN 快；避免把 tick 拖长）

const DEFAULTS = {
  mode: 'off',            // off | fs（s3 仅保留字段，本期不实现）
  fsDir: '',
  hotMaxGB: 12,           // 本地缓冲上限
  hotDays: 0,             // >0 时本地已归档段超过天数也清
  cacheGB: 1,             // 预留给回放缓存（本版未启用缓存文件，仅记录）
  concurrency: 1,
  rateKBps: 0,
  keepDays: 30,           // 归档保留天数
  clipMaxMin: 30,         // 单次裁剪最长分钟数
  s3: { endpoint: '', region: 'us-east-1', bucket: '', prefix: 'nvr/', accessKey: '', secretKey: '', pathStyle: true, verifySsl: true },
};

let timer = null;
let ticking = false;
let lastOkAt = 0;
let lastTryAt = 0;
let consecutiveFail = 0;
let lastError = '';
let lastAlertKey = '';

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }

function normalize(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const out = Object.assign({}, DEFAULTS, r);
  out.mode = ['off', 'fs', 's3'].includes(out.mode) ? out.mode : 'off';
  out.fsDir = String(out.fsDir || '').trim();
  out.hotMaxGB = Math.max(0, Math.round(num(out.hotMaxGB, DEFAULTS.hotMaxGB)));
  out.hotDays = Math.max(0, Math.round(num(out.hotDays, 0)));
  out.cacheGB = Math.max(0, num(out.cacheGB, 1));
  out.concurrency = Math.min(4, Math.max(1, Math.round(num(out.concurrency, 1))));
  out.rateKBps = Math.max(0, Math.round(num(out.rateKBps, 0)));
  out.keepDays = Math.min(365, Math.max(1, Math.round(num(out.keepDays, 30))));
  out.clipMaxMin = Math.min(60, Math.max(1, Math.round(num(out.clipMaxMin, 30))));
  out.s3 = Object.assign({}, DEFAULTS.s3, r.s3 || {});
  out.enabled = out.mode === 'fs' && !!out.fsDir;
  return out;
}

function readConfig() {
  try {
    const row = db.get().get('SELECT value FROM settings WHERE key=?', KEY);
    return normalize(row ? JSON.parse(row.value) : null);
  } catch (_) { return normalize(null); }
}

/** 校验并保存（patch 合并当前配置）；返回 {ok, errors, cfg} */
function saveConfig(patch, runtimeCfg) {
  const cur = readConfig();
  const src = Object.assign({}, cur, patch || {});
  const errors = {};
  const mode = ['off', 'fs'].includes(src.mode) ? src.mode : null;
  if (!mode) errors.mode = '归档模式只支持关闭（off）或挂载目录（fs）';
  const fsDir = String(src.fsDir || '').trim();
  if (mode === 'fs') {
    if (!fsDir || !path.isAbsolute(fsDir)) errors.fsDir = '归档目录需为绝对路径';
    else if (fsDir === '/' || fsDir.includes('..')) errors.fsDir = '归档目录不合法';
    else if (!settings.isAllowedDir(fsDir)) errors.fsDir = '只允许飞牛存储卷 / 挂载点目录（/vol*、/mnt/*、/volume*、/media/* 或已授权目录）';
    else {
      try {
        const st = fs.statSync(fsDir);
        if (!st.isDirectory()) errors.fsDir = '归档目录不是目录';
        else fs.accessSync(fsDir, fs.constants.W_OK);
      } catch (_) { errors.fsDir = '归档目录不存在或当前用户不可写（请检查挂载与共享权限）'; }
    }
  }
  const hotMaxGB = Math.round(num(src.hotMaxGB, DEFAULTS.hotMaxGB));
  if (hotMaxGB < 0 || hotMaxGB > 100000) errors.hotMaxGB = '本地缓冲上限需为 0-100000 GB';
  const hotDays = Math.round(num(src.hotDays, 0));
  if (hotDays < 0 || hotDays > 365) errors.hotDays = '本地保留天数需在 0-365 之间';
  const concurrency = Math.round(num(src.concurrency, 1));
  if (concurrency < 1 || concurrency > 4) errors.concurrency = '并发需在 1-4 之间';
  const keepDays = Math.round(num(src.keepDays, 30));
  if (keepDays < 1 || keepDays > 365) errors.keepDays = '归档保留天数需在 1-365 之间';
  const clipMaxMin = Math.round(num(src.clipMaxMin, 30));
  if (clipMaxMin < 1 || clipMaxMin > 60) errors.clipMaxMin = '裁剪时长上限需在 1-60 分钟之间';
  if (Object.keys(errors).length) return { ok: false, errors, cfg: cur };

  const next = normalize({
    mode, fsDir,
    hotMaxGB, hotDays,
    cacheGB: num(src.cacheGB, 1),
    concurrency, rateKBps: num(src.rateKBps, 0),
    keepDays, clipMaxMin,
    s3: src.s3,
  });
  const save = Object.assign({}, next);
  delete save.enabled;
  db.get().run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', KEY, JSON.stringify(save));
  return { ok: true, errors: {}, cfg: normalize(save) };
}

function archiveKeyOf(row) { return String(row.archive_key || row.file || ''); }

function backoffMs(attempts) {
  const i = Math.min(BACKOFF_SEC.length - 1, Math.max(0, attempts - 1));
  return BACKOFF_SEC[i] * 1000;
}

/* ---------------- 启动恢复 ---------------- */

/** 进程上次崩溃/断电时停在 uploading 的行回 queued；对账缺失文件（异步，不阻塞启动） */
function recover() {
  try {
    const d = db.get();
    const r = d.run("UPDATE recordings SET archive_state='queued', archive_attempts=0, archive_next_try=0 WHERE archive_state='uploading'");
    if (r.changes) log.info('归档恢复：' + r.changes + ' 段 uploading 回 queued');
  } catch (_) {}
}

function reset() {
  lastOkAt = 0; lastTryAt = 0; consecutiveFail = 0; lastError = ''; lastAlertKey = '';
  recoveryDone = false;
}
let recoveryDone = false;

/* ---------------- 单段上传 ---------------- */

async function uploadOne(cfg, ac, row) {
  const d = db.get();
  const abs = path.join(cfg.videoDir, row.file);
  let st = null;
  try { st = await fsp.stat(abs); } catch (_) { st = null; }
  if (!st || !st.isFile()) {
    d.run("UPDATE recordings SET archive_state='missing', archive_attempts=archive_attempts+1, archive_next_try=0 WHERE id=?", row.id);
    log.warn('归档：本地文件不存在，标记 missing → ' + row.file);
    return 'missing';
  }
  // 封口判定：mtime 稳定 + 大小与索引一致（不一致说明索引建于半截文件，等 indexRecordings 校正）
  const closed = (Date.now() - st.mtimeMs) > WRITING_MS;
  if (!closed || st.size < 4096) return 'wait';
  if (Number(row.size) > 0 && Number(row.size) !== st.size) return 'wait';

  d.run("UPDATE recordings SET archive_state='uploading' WHERE id=?", row.id);
  const key = archiveKeyOf(row);
  try {
    const idx = await recIndex.buildIndex(abs, st);
    const res = await archiveFs.put(ac.fsDir, abs, key);
    if (idx) {
      // 索引随对象：回放取索引不现算（失败不影响录像本体已归档）
      try { await archiveFs.putBuffer(ac.fsDir, key + '.idx.json', JSON.stringify(idx)); } catch (e) {
        log.warn('归档索引上传失败（回放将回退整段直读）：' + e.message);
      }
    }
    d.run("UPDATE recordings SET archive_state='archived', archive_key=?, archive_etag=?, archived_at=?, archive_attempts=0, archive_next_try=0, size=? WHERE id=?",
      key, res.etag || '', Date.now(), st.size, row.id);
    lastOkAt = Date.now();
    consecutiveFail = 0;
    lastError = '';
    return 'archived';
  } catch (e) {
    const attempts = Number(row.archive_attempts || 0) + 1;
    const wait = backoffMs(attempts);
    d.run("UPDATE recordings SET archive_state='failed', archive_attempts=?, archive_next_try=? WHERE id=?",
      attempts, Date.now() + wait, row.id);
    consecutiveFail++;
    lastError = (e && e.message) || String(e);
    log.warn('归档失败（第 ' + attempts + ' 次，' + Math.round(wait / 1000) + 's 后重试）：' +
      path.basename(row.file) + ' — ' + lastError);
    return 'failed';
  }
}

/* ---------------- 本地热清理 / 归档保留清理 ---------------- */

function localUsage() {
  const r = db.get().get('SELECT COALESCE(SUM(size),0) AS s, COUNT(*) AS c FROM recordings WHERE deleted=0 AND local_deleted=0');
  return { bytes: Number(r && r.s) || 0, files: Number(r && r.c) || 0 };
}

/** 本地缓冲超 hotMaxGB（或已归档段超 hotDays）→ 只删已归档的本地文件，标 local_deleted=1 */
async function hotSweep(cfg, ac) {
  const d = db.get();
  const maxB = ac.hotMaxGB > 0 ? ac.hotMaxGB * GB : 0;
  let used = localUsage().bytes;
  const dayCut = ac.hotDays > 0 ? Date.now() - ac.hotDays * 86400000 : 0;
  if ((!maxB || used <= maxB) && !dayCut) return 0;
  const rows = d.all(
    "SELECT id,file,size,start_ts FROM recordings WHERE deleted=0 AND local_deleted=0 AND archive_state='archived' ORDER BY start_ts ASC LIMIT 200");
  let removed = 0;
  for (const r of rows) {
    if (used <= maxB && !(dayCut && r.start_ts < dayCut)) break;
    const full = path.join(cfg.videoDir, r.file);
    try {
      await fsp.unlink(full).catch((e) => { if (e.code !== 'ENOENT') throw e; });
      reclayout.pruneEmptyDateDirs(full);
      recIndex.forget(cfg, full);
      d.run('UPDATE recordings SET local_deleted=1 WHERE id=?', r.id);
      used -= Number(r.size) || 0;
      removed++;
    } catch (e) {
      log.warn('本地已归档段清理失败：' + path.basename(r.file) + ' — ' + e.message);
      break;
    }
  }
  if (removed) log.info('归档本地清理：删除已归档本地段 ' + removed + ' 个（本地余 ' + Math.round(Math.max(0, used) / 1048576) + ' MB）');
  return removed;
}

/** 归档保留到期 → 先删 .idx.json 再删对象 → deleted=1（本地若有也一并清） */
async function keepSweep(cfg, ac) {
  const d = db.get();
  const cut = Date.now() - ac.keepDays * 86400000;
  const rows = d.all(
    "SELECT id,file,archive_key,size FROM recordings WHERE deleted=0 AND archive_state='archived' AND archived_at>0 AND archived_at<? ORDER BY start_ts ASC LIMIT 100", cut);
  let removed = 0, freed = 0;
  for (const r of rows) {
    const key = archiveKeyOf(r);
    try {
      try { await archiveFs.del(ac.fsDir, key + '.idx.json'); } catch (_) {}
      await archiveFs.del(ac.fsDir, key);
    } catch (e) {
      log.warn('归档到期删除失败（下轮重试）：' + key + ' — ' + e.message);
      break;
    }
    recIndex.forgetArchive(cfg, key);
    const full = path.join(cfg.videoDir, r.file);
    try { await fsp.unlink(full); reclayout.pruneEmptyDateDirs(full); } catch (_) {}
    recIndex.forget(cfg, full);
    d.run('UPDATE recordings SET deleted=1, local_deleted=1 WHERE id=?', r.id);
    removed++;
    freed += Number(r.size) || 0;
  }
  if (removed) log.info('归档保留清理：到期删除 ' + removed + ' 段 / ' + Math.round(freed / 1048576) + ' MB');
  return removed;
}

/* ---------------- 统计 / 告警 ---------------- */

function stats(ac) {
  const d = db.get();
  const by = {};
  try {
    for (const r of d.all("SELECT COALESCE(NULLIF(archive_state,''),'none') AS st, COUNT(*) AS c, COALESCE(SUM(size),0) AS b, COALESCE(SUM(local_deleted=0),0) AS lc FROM recordings WHERE deleted=0 GROUP BY 1")) {
      by[r.st] = { files: Number(r.c) || 0, bytes: Number(r.b) || 0, localFiles: Number(r.lc) || 0 };
    }
  } catch (_) {}
  const q = by.queued || { files: 0, bytes: 0 };
  const f = by.failed || { files: 0, bytes: 0 };
  const u = by.uploading || { files: 0, bytes: 0 };
  const a = by.archived || { files: 0, bytes: 0 };
  const m = by.missing || { files: 0, bytes: 0 };
  const local = localUsage();
  const ac2 = ac || readConfig();
  return {
    enabled: !!ac2.enabled,
    mode: ac2.mode, fsDir: ac2.fsDir,
    byState: by,
    pending: { files: q.files + f.files + u.files, bytes: q.bytes + f.bytes + u.bytes },
    queued: q, failed: f, uploading: u, archived: a, missing: m,
    local,
    hotMaxBytes: ac2.hotMaxGB > 0 ? ac2.hotMaxGB * GB : 0,
    keepDays: ac2.keepDays,
    lastOkAt, lastTryAt, consecutiveFail, lastError,
  };
}

function alertBudget(cfg, ac) {
  const lim = Number(cfg.storageMaxGB) > 0 ? Number(cfg.storageMaxGB) * GB
    : (Number(ac.hotMaxGB) > 0 ? Number(ac.hotMaxGB) * GB : 0);
  return lim > 0 ? lim * 0.7 : 0;
}

function checkAlert(cfg, ac) {
  if (!ac.enabled) {
    if (lastAlertKey) { lastAlertKey = ''; try { alerts.archive(cfg, ''); } catch (_) {} }
    return;
  }
  const st = stats(ac);
  const reasons = [];
  if (consecutiveFail >= 3) reasons.push('连续失败 ' + consecutiveFail + ' 次（' + (lastError || '归档不可达') + '）');
  if (st.pending.bytes > PENDING_ALERT_BYTES) reasons.push('待归档积压 ' + (st.pending.bytes / GB).toFixed(1) + ' GB');
  const budget = alertBudget(cfg, ac);
  if (budget > 0 && st.local.bytes > budget) reasons.push('本地缓冲已用 ' + Math.round(st.local.bytes / GB * 10) / 10 + ' GB（超 70% 预算）');
  if (st.missing.files > 0) reasons.push(st.missing.files + ' 段未归档的本地文件已消失');
  const detail = reasons.join('；');
  // 同因合并变化才记事件（alerts.archive 内部也去重，但这里要给盘面一个「当前告警」）
  try { alerts.archive(cfg, detail); } catch (_) {}
}

/* ---------------- tick ---------------- */

async function tick(cfg, opts) {
  const ac = readConfig();
  if (!ac.enabled) return { skipped: true, stats: stats(ac) };
  if (ticking) return { skipped: true, busy: true };
  ticking = true;
  const o = opts || {};
  const summary = { uploaded: 0, failed: 0, missing: 0, wait: 0, localRemoved: 0, keepRemoved: 0 };
  try {
    lastTryAt = Date.now();
    if (!recoveryDone) { recover(); recoveryDone = true; }

    // 1) 队列：只查 DB（无队列时对归档目录零系统调用）
    const d = db.get();
    const limit = o.limit || UPLOAD_PER_TICK;
    const rows = d.all(
      "SELECT id,file,size,archive_state,archive_attempts,archive_key FROM recordings " +
      "WHERE deleted=0 AND local_deleted=0 AND (archive_state='queued' OR (archive_state='failed' AND archive_next_try<=?)) " +
      "ORDER BY start_ts ASC LIMIT ?", Date.now(), limit);
    if (rows.length) {
      // 归档目录探活失败 → 本轮整批记失败（每段 attempt+1，统一退避），不反复撞超时
      let probeOk = true;
      try {
        const h = await fsp.stat(ac.fsDir);
        if (!h.isDirectory()) probeOk = false;
      } catch (_) { probeOk = false; }
      if (!probeOk) {
        log.warn('归档目录不可达：' + ac.fsDir + '（本轮 ' + rows.length + ' 段顺延重试）');
        consecutiveFail++;
        lastError = '归档目录不可达';
        for (const r of rows) {
          const attempts = Number(r.archive_attempts || 0) + 1;
          d.run("UPDATE recordings SET archive_state='failed', archive_attempts=?, archive_next_try=? WHERE id=?",
            attempts, Date.now() + backoffMs(attempts), r.id);
          summary.failed++;
        }
      } else {
        for (const r of rows) {
          const res = await uploadOne(cfg, ac, r);
          summary[res === 'archived' ? 'uploaded' : res]++;
        }
      }
    }

    // 2) 本地热清理（只删已归档）3) 归档到期清理
    summary.localRemoved = await hotSweep(cfg, ac);
    summary.keepRemoved = await keepSweep(cfg, ac);

    checkAlert(cfg, ac);
    return Object.assign({ skipped: false }, summary, { stats: stats(ac) });
  } catch (e) {
    consecutiveFail++;
    lastError = (e && e.message) || String(e);
    log.warn('归档 tick 异常：' + lastError);
    return Object.assign({ skipped: false, error: lastError }, summary);
  } finally {
    ticking = false;
  }
}

function start(cfg) {
  stop();
  timer = setInterval(() => {
    tick(cfg).catch((e) => log.warn('归档 tick 失败：' + e.message));
  }, TICK_MS);
  if (timer.unref) timer.unref();
  // 启动 20 秒后先跑一轮（等引擎/索引先起来）；关闭态只读配置，几乎零成本
  const t0 = setTimeout(() => { tick(cfg).catch(() => {}); }, 20000);
  if (t0.unref) t0.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** 立即跑一轮（设置页「立即归档」/测试按钮用） */
function trigger(cfg) { return tick(cfg, { limit: 20 }); }

/** 存量回填：把归档开启前已索引、尚未入队的行全部置 queued */
function backfill() {
  try {
    const r = db.get().run("UPDATE recordings SET archive_state='queued', archive_attempts=0, archive_next_try=0 WHERE deleted=0 AND local_deleted=0 AND archive_state=''");
    if (r.changes) log.info('归档存量回填：' + r.changes + ' 段入队');
    return r.changes;
  } catch (_) { return 0; }
}

/** 新插入的 recordings 行入队（归档开时；indexRecordings 与测试共用） */
function enqueueRow(id, ac) {
  const a = ac || readConfig();
  if (!a.enabled) return false;
  try {
    db.get().run("UPDATE recordings SET archive_state='queued' WHERE id=? AND archive_state=''", id);
    return true;
  } catch (_) { return false; }
}

module.exports = {
  KEY, DEFAULTS, TICK_MS, BACKOFF_SEC,
  readConfig, saveConfig, normalize,
  start, stop, tick, trigger, recover, backfill, enqueueRow,
  stats, reset, _hotSweep: hotSweep, _keepSweep: keepSweep, _uploadOne: uploadOne,
  _isTicking: () => ticking,
};
