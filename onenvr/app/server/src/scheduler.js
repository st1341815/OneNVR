'use strict';

/**
 * 录像计划执行器 + 录像索引。
 *
 * 计划执行：每 30 秒比对「当前星期几 + 小时」应该处于什么录像状态，
 * 若与 MediaMTX 当前状态不一致，就 PATCH 那一路上/下录像。
 *
 * 索引：定期扫描录像目录，把落盘的 mp4 写进 recordings 表，
 * 用于存储统计、日历快速查询与保留策略。
 */

const fs = require('fs');
const path = require('path');
const db = require('./db');
const log = require('./util/log');
const mt = require('./media/mediamtx');
const recIndex = require('./media/recordingIndex');
const mp4 = require('./util/mp4');
const disk = require('./util/disk');
const { startFromName } = require('./util/recname');
const reclayout = require('./util/reclayout');
const alerts = require('./sys/alerts');
const motionSpans = require('./sys/motionSpans');

const fsp = fs.promises;

const TICK_MS = 30000;
const INDEX_MS = 5 * 60 * 1000;
const MAINTAIN_MS = 6 * 60 * 60 * 1000;   // 数据维护（清审计、回收索引、按需 VACUUM）
const YIELD_EVERY = 80;                    // 每处理这么多文件让出一次事件循环

let tickTimer = null;
let indexTimer = null;
let mainTimer = null;
let timeSyncTimer = null;
const desired = new Map();   // path -> bool
const applied = new Map();   // path -> bool
const manual = new Map();    // path -> {until} 手动录像覆盖（0 = 一直有效直到手动关）
const motionHold = new Map(); // path -> 到期时间戳：移动侦测命中（录像状态页看这个）
const MOTION_HOLD_MS = motionSpans.HOLD_MS;   // 最后一次侦测后再保持 60 秒（span 窗口共用同一常量）
const SEG_WRITING_MS = 120 * 1000;            // 新分段落盘后 mtime 稳定这么久才算「封口」（与 recordingIndex 一致）

// 路径重建（改通道 / 启停通道 / 引擎重启）时，MediaMTX 的 record 字段由这里回答，
// 不再由 record_mode 自己拍板 —— 否则 motion 模式一被重建就变成长录，且 applied 缓存
// 会认为「已经关了」而永不纠正（2.1.18）。
mt.setDesiredResolver((name) => desired.get(name) === true);

// 录像健康快照：供 /api/system/info 暴露，便于前端/运维发现「该录没录」
const health = {
  stalled: [],            // 应录但长时间没有新文件的通道号
  lastTickAt: 0,
  lastIndexAt: 0,
  junkRemoved: 0,
  indexAdded: 0,
  idleRemoved: 0,         // 【2.1.23】事件时段「常开预录」里没有事件、被自动删掉的空白段数
};
let evaluating = false;   // 防抖：上一轮 evaluate 未结束时不再并发进入
const dirMtime = new Map(); // 通道目录 -> { mt, since }，用于停滞检测
const warnAt = new Map();   // 通道 -> 上次告警时间（切录像失败日志节流）

function getHealth() {
  return {
    stalled: health.stalled.slice(),
    lastTickAt: health.lastTickAt,
    lastIndexAt: health.lastIndexAt,
    junkRemoved: health.junkRemoved,
    indexAdded: health.indexAdded,
    idleRemoved: health.idleRemoved,
  };
}

/* ---------------- 空间不足策略（网页设置真正落地的地方） ---------------- */
let diskState = {
  available: false, usedPercent: 0, avail: 0, total: 0,
  policy: 'overwrite', warnPercent: 85, stopAll: false,
  storageMaxGB: 0, nvrBytes: 0, quotaActive: false,
  alert: '', lastCleanup: 0, deletedFiles: 0, deletedBytes: 0,
};
let alertWas = false;

function getDiskState() { return Object.assign({}, diskState); }

function spaceOf(dir) {
  try {
    const s = fs.statfsSync(dir);
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bfree) * Number(s.bsize);
    const avail = Number(s.bavail) * Number(s.bsize);
    if (!total) return null;
    return { total, free, avail, usedPercent: ((total - free) / total) * 100 };
  } catch (_) { return null; }
}

/**
 * NVR 自身目录实际占用（字节）：只统计录像目录下的文件，
 * 不作为整盘百分比的依据，专用于「配额上限」判定 —— 这样即使录像盘是
 * 和系统/其它套件共用的共享目录，NVR 也只吃自己那一份、不挤占别人。
 *
 * 2026-11-11 起改用 util/disk.js 的异步限并发版本：
 * 旧实现是递归 readdirSync/statSync，几万段录像时会把 Node 单线程
 * 占死几百毫秒到几秒（整站卡顿、心跳超时）。统计逻辑见 util/disk.js。
 */

/**
 * 删除最早的一批本地录像，给新录像腾空间。
 * 归档模式下：已归档的段只删本地副本（local_deleted=1，归档仍在），
 * 未归档段沿用旧行为（deleted=1）—— 磁盘紧急回收不能让索引继续指向不存在的本地文件。
 */
function deleteOldest(cfg, limit) {
  const d = db.get();
  const rows = d.all('SELECT id,file,size,archive_state FROM recordings WHERE deleted=0 AND local_deleted=0 ORDER BY start_ts ASC LIMIT ?', limit);
  let files = 0, bytes = 0;
  for (const r of rows) {
    const full = path.join(cfg.videoDir, r.file);
    try { fs.unlinkSync(full); } catch (_) { /* 已不存在也要更新索引 */ }
    reclayout.pruneEmptyDateDirs(full);   // 日期子目录删空后顺手回收
    recIndex.forget(cfg, full);   // 回放位置索引侧车随录像一起清掉
    if (r.archive_state === 'archived') {
      d.run('UPDATE recordings SET local_deleted=1 WHERE id=?', r.id);
    } else {
      d.run('UPDATE recordings SET deleted=1, local_deleted=1 WHERE id=?', r.id);
    }
    files++;
    bytes += Number(r.size) || 0;
  }
  return { files, bytes };
}

/** 本地实际占用（DB 口径：deleted=0 且 local_deleted=0）；DB 无行返回 null 让调用方退回目录扫描 */
function localDbBytes(d) {
  try {
    const r = d.get('SELECT COALESCE(SUM(size),0) AS s, COUNT(*) AS n FROM recordings WHERE deleted=0 AND local_deleted=0');
    if (Number(r.n) > 0 || Number(r.s) > 0) return Number(r.s) || 0;
  } catch (_) {}
  return null;
}

/**
 * DB 索引为空或滞后时的兜底：直接扫目录按 mtime 删最旧的文件。
 * 断电、恢复备份、索引还没跟上时，避免「盘满了却删不动」。
 * 全异步 IO，避免大目录阻塞事件循环。
 */
async function deleteOldestFromDisk(cfg, limit) {
  const d = db.get();
  const chans = d.all('SELECT idx FROM channels');
  const files = [];
  for (const ch of chans) {
    const name = 'ch' + String(ch.idx).padStart(2, '0');
    const dir = path.join(cfg.videoDir, name);
    let entries = [];
    try { entries = await reclayout.listFiles(dir); } catch (_) { continue; }
    for (const f of entries) {
      const full = f.full;
      let st;
      try { st = await fsp.stat(full); } catch (_) { continue; }
      files.push({ full, mtime: st.mtimeMs, size: st.size });
    }
  }
  files.sort((a, b) => a.mtime - b.mtime);
  let n = 0, bytes = 0;
  for (const f of files.slice(0, limit)) {
    try {
      await fsp.unlink(f.full);
      reclayout.pruneEmptyDateDirs(f.full);
      recIndex.forget(cfg, f.full); n++; bytes += f.size;
    } catch (_) {}
  }
  return { files: n, bytes };
}

/**
 * 启动清理：删掉 0 字节 / 过小的残片、.tmp/.part 临时文件（断电或异常退出留下）。
 * 只处理 10 分钟没有更新的文件，绝不碰正在写入的当前分段。
 * 全异步 IO（目录数量 = 通道数，文件数可能上万）。
 */
async function cleanupJunk(cfg) {
  const d = db.get();
  const chans = d.all('SELECT id,idx FROM channels');
  let removed = 0;
  const now = Date.now();
  for (const ch of chans) {
    const name = 'ch' + String(ch.idx).padStart(2, '0');
    const dir = path.join(cfg.videoDir, name);
    let entries = [];
    try { entries = await reclayout.listFiles(dir, { all: true }); } catch (_) { continue; }
    for (const f of entries) {
      const full = f.full;
      let st;
      try { st = await fsp.stat(full); } catch (_) { continue; }
      if (!st.isFile()) continue;
      const tmp = /\.tmp$/i.test(f.name) || /\.part$/i.test(f.name);
      const tiny = st.size < 4096 && /\.mp4$/i.test(f.name);
      if (!tmp && !tiny) continue;
      if (now - st.mtimeMs < 10 * 60 * 1000) continue; // 可能是正在写的分段
      try { await fsp.unlink(full); removed++; reclayout.pruneEmptyDateDirs(full); } catch (_) {}
    }
  }
  if (removed) log.info('录像残片清理：删除 ' + removed + ' 个无效文件');
  health.junkRemoved += removed;
  return removed;
}

/**
 * 每 30 秒检查录像盘：
 *   overwrite → 删最早的录像直到低于警戒线/配额
 *   stop      → 停止全部录像并告警，空间恢复后自动恢复
 *
 * 判定优先级：录像盘「配额上限」优先于整盘百分比；整盘百分比只作为
 * 兜底安全网（别的应用把盘填满时也要能停录，避免录像写爆分区）。
 *
 * 2026-11-11 起改为 async（配额判定要用异步的目录用量统计），
 * 并加防重入：上一轮还没跑完时本轮直接跳过，避免慢盘上越积越多。
 */
let diskChecking = false;

async function enforceDiskPolicy(cfg) {
  if (diskChecking) return;
  diskChecking = true;
  try {
    await enforceDiskPolicyInner(cfg);
  } finally {
    diskChecking = false;
  }
}

async function enforceDiskPolicyInner(cfg) {
  const sp = spaceOf(cfg.videoDir);
  const policy = cfg.diskFullPolicy === 'stop' ? 'stop' : 'overwrite';
  const warnPercent = Number(cfg.record.diskWarnPercent) || 85;
  const GB = 1024 * 1024 * 1024;
  const maxGB = Number(cfg.storageMaxGB) || 0;
  const limitBytes = maxGB > 0 ? maxGB * GB : 0;

  diskState.policy = policy;
  diskState.warnPercent = warnPercent;
  diskState.storageMaxGB = maxGB;

  // NVR 自身本地录像占用（配额判定依据，不受整盘其它文件影响）
  // 归档模式下只统计「本地仍在」的行（local_deleted=0）；DB 还没有记录时退回目录扫描
  const d = db.get();
  let nvrBytes = localDbBytes(d);
  if (nvrBytes === null) {
    try { nvrBytes = await disk.dirUsageBytes(cfg.videoDir); } catch (_) { nvrBytes = 0; }
  }
  diskState.nvrBytes = nvrBytes;
  diskState.quotaActive = limitBytes > 0;

  // 整盘策略（安全网）：整盘已用 >= 警戒线 或 剩余 < 2GB
  const diskFull = !!sp && (sp.usedPercent >= warnPercent || sp.avail < 2 * GB);
  // 配额策略（优先）：NVR 自身目录占用 >= 上限
  const quotaFull = limitBytes > 0 && nvrBytes >= limitBytes;

  if (!sp && !limitBytes) {
    diskState.available = false;
    diskState.stopAll = false;
    diskState.alert = '';
    return;
  }
  diskState.available = !!sp;
  if (sp) {
    diskState.total = sp.total;
    diskState.avail = sp.avail;
    diskState.usedPercent = Math.round(sp.usedPercent * 10) / 10;
  }

  const full = diskFull || quotaFull;
  diskState.stopAll = full && policy === 'stop';
  diskState.alert = full
    ? (quotaFull && !diskFull
      ? ('NVR 录像占用已达上限 ' + maxGB + ' GB，' + (policy === 'stop'
        ? '已按设置暂停所有录像；请扩容或调大上限。'
        : '正在按设置自动删除最早的录像。'))
      : (policy === 'stop'
        ? '录像盘空间不足，已按设置暂停所有录像；请在飞牛存储空间中扩容或清理。'
        : '录像盘空间不足，正在按设置自动删除最早的录像。'))
    : '';

  if (full && !alertWas) log.warn('录像盘空间告警：' + (quotaFull ? ('NVR 占用 ' + Math.round(nvrBytes / GB * 10) / 10 + ' GB ≥ 上限 ' + maxGB + ' GB') : ('整盘已用 ' + diskState.usedPercent + '%，策略=' + policy)));
  if (!full && alertWas) log.info('录像盘空间恢复正常');
  alertWas = full;
  try { alerts.disk(cfg, diskState); } catch (e) { log.warn('存储事件记录失败：' + e.message); }

  if (full && policy === 'overwrite') {
    let removed = { files: 0, bytes: 0 };
    for (let i = 0; i < 4; i++) {
      if (limitBytes > 0) {
        // 配额模式：删到低于上限（留 2GB 余量，避免临界抖动反复触发）
        const margin = Math.min(2 * GB, limitBytes * 0.02);
        const dbNow = localDbBytes(db.get());
        const curBytes = dbNow === null ? await disk.dirUsageBytes(cfg.videoDir) : dbNow;
        if (curBytes < limitBytes - margin) break;
      } else {
        const cur = spaceOf(cfg.videoDir);
        if (!cur || (cur.usedPercent < warnPercent - 3 && cur.avail >= 2 * GB)) break;
      }
      let r = deleteOldest(cfg, 20);
      // 索引为空/滞后（断电、恢复备份后）时，退化为直接扫盘删除最旧文件
      if (!r.files) r = await deleteOldestFromDisk(cfg, 20);
      if (!r.files) break;
      removed.files += r.files;
      removed.bytes += r.bytes;
    }
    if (removed.files) {
      diskState.lastCleanup = Date.now();
      diskState.deletedFiles += removed.files;
      diskState.deletedBytes += removed.bytes;
      log.info('空间回收：删除最早录像 ' + removed.files + ' 个 / ' + Math.round(removed.bytes / 1048576) + ' MB');
    }
  }
}

/** 手动录像开关：优先级高于录像计划，直到用户关闭或进程重启 */
function setManual(mtxPath, on) {
  if (on) manual.set(mtxPath, { until: 0 });
  else manual.delete(mtxPath);
}

function isManualOn(mtxPath) {
  return manual.has(mtxPath);
}

/**
 * 移动侦测命中。
 *   - motionHold：录像状态页看「最后一次命中是否在 60 秒内」；
 *   - motionSpans：记进活动区间（2.1.23 起），回放打标与「空白预录段」判定都靠它。
 * @param {string} mtxPath 引擎 path 名（chNN）
 * @param {number} [channelId] 通道 id（缺了只刷新 hold，不记区间 —— 老调用点兼容）
 * @param {number} [at] 命中时刻：新段首帧是「最早超阈帧」的回溯时间，其余帧是当前时刻
 */
function noteMotion(mtxPath, channelId, at) {
  motionHold.set(mtxPath, Date.now() + MOTION_HOLD_MS);
  if (channelId) {
    try { motionSpans.hit(channelId, at); } catch (e) { log.warn('移动侦测区间记录失败：' + e.message); }
  }
}

function isMotionHold(mtxPath) {
  const until = motionHold.get(mtxPath);
  if (!until) return false;
  if (Date.now() > until) { motionHold.delete(mtxPath); return false; }
  return true;
}

/** 当前时段该用什么录像模式：周一～周日 7 行，按画布顺序查库。 */
function currentMode(channelId, at) {
  const d = db.get();
  const now = at || new Date();
  // 前端画布第 1 行是「周一」，所以 dow=0 表示周一；JS 的 getDay() 0 表示周日，
  // 必须换算，否则用户配的「周一」会在周日生效（0.3.29 及以前一直有这个错位）。
  const weekday = (now.getDay() + 6) % 7;
  const hour = now.getHours();
  const row = d.get('SELECT mode FROM schedules WHERE channel_id=? AND dow=? AND hour=?', channelId, weekday, hour);
  return row ? row.mode : 'off';
}

/** 调度器当前对某一路的期望录像状态，给「录像状态」页做诊断 */
function getDesired(name) {
  return desired.get(name) === true;
}

/* ---------------- 【2.1.23】事件时段常开预录（pre-roll） ---------------- */

/** 这条通道会走「事件时段常开预录」（record_mode 认 motion 且开了移动侦测） */
function isPreRollChannel(ch) {
  return !!ch && !!ch.motion && (ch.record_mode === 'motion' || ch.record_mode === 'both');
}

/** [start, end] 整段都落在这条通道的「事件时段」（计划格子 = motion）里吗 */
function inMotionHours(channelId, start, end) {
  const cur = new Date(start);
  cur.setMinutes(0, 0, 0);
  while (cur.getTime() < end) {
    if (currentMode(channelId, cur) !== 'motion') return false;
    cur.setHours(cur.getHours() + 1);
  }
  return true;
}

/**
 * 事件时段的「空白预录段」：整段都在事件时段里、却没有命中过移动侦测。
 *
 * 常开预录是为了保住事件发生前那几十秒（等关键帧丢头）；没事件的段要删掉，
 * 占盘结果才和旧版「没事件就不录」一样。判定口径与回放打标一致（都走
 * motionSpans 时间窗），否则会出现「留下的段被标成定时录像」。
 * 边界保守：段尾多留 60 秒余量（时长估算可能偏短，别把下一小时的段误删了）；
 * 手动录像期间不删。
 */
function isIdlePreRoll(ch, start, end) {
  if (!isPreRollChannel(ch)) return false;
  if (isManualOn(mt.pathName(ch, 'main'))) return false;
  if (!inMotionHours(ch.id, start, end + 60000)) return false;
  return !motionSpans.hasMotion(ch.id, start, end);
}

async function evaluateRecord(cfg) {
  if (evaluating) return;      // 上一轮还没结束（引擎 API 慢）时跳过，避免并发重复下发
  evaluating = true;
  try {
    const d = db.get();
    // 移动侦测区间收口：最后一次命中已过 hold 的 span 封口（end_ts = 最后一次命中）
    try { motionSpans.settle(Date.now(), MOTION_HOLD_MS); } catch (_) {}
    const chans = d.all('SELECT * FROM channels WHERE enabled=1');
    for (const ch of chans) {
      const name = mt.pathName(ch, 'main');
      let want = false;
      if (ch.record_mode !== 'off') {
        const mode = currentMode(ch.id);
        // 计划里每小时的三种状态：
        //   timed  → 这一段全部录
        //   motion → 事件时段。**2.1.23 起常开预录**（不再等命中才开录）：命中之前那段
        //            画面已经在录，事件录像不再丢「等下一个关键帧」那 0~GOP 秒；没有命中
        //            的空白段由 indexRecordings 按 motion_spans 判掉删除（见 isIdlePreRoll）。
        //   off    → 不录
        // 通道录像模式再压一道：timed 只认 timed，motion/both 才认 motion 时段。
        // motion 时段要求通道开了移动侦测（没开 = 永远不会有事件，常开只会白写盘）。
        if (mode === 'timed') want = (ch.record_mode === 'timed' || ch.record_mode === 'motion' || ch.record_mode === 'both');
        else if (mode === 'motion') want = !!ch.motion && (ch.record_mode === 'motion' || ch.record_mode === 'both');
      }
      // 手动录像优先，但空间不足且策略为「停止录像」时一律停
      if (isManualOn(name)) want = true;
      if (diskState.stopAll) want = false;
      desired.set(name, want);
      if (applied.get(name) !== want) {
        const ok = await mt.setRecord(cfg, name, want);
        if (ok) {
          applied.set(name, want);
          log.info('通道 ' + ch.idx + ' 录像 → ' + (want ? '开' : '关'));
        } else {
          // 失败不写入 applied，下一轮自动重试（引擎未就绪/短暂不可用时很关键）。
          // 日志按通道 5 分钟节流，避免引擎长时间不可用时每 30 秒刷屏。
          const last = warnAt.get(name) || 0;
          if (Date.now() - last > 5 * 60 * 1000) {
            warnAt.set(name, Date.now());
            log.warn('通道 ' + ch.idx + ' 录像状态切换失败，将在下一轮重试（引擎可能未就绪）');
          }
        }
      }
    }
    // 清理已删除通道的残留状态
    const names = new Set(chans.map((c) => mt.pathName(c, 'main')));
    for (const k of Array.from(applied.keys())) {
      if (!names.has(k)) applied.delete(k);
    }
    health.lastTickAt = Date.now();
    checkStalls(cfg);
  } finally {
    evaluating = false;
  }
}

/** 应录却在长时间内没有新分段 → 记为停滞，供页面/日志发现「该录没录」 */
function checkStalls(cfg) {
  const d = db.get();
  const chans = d.all('SELECT idx FROM channels WHERE enabled=1');
  const seg = Math.max(1, Number(cfg.record.segmentMinutes) || 5);
  const limit = (seg * 2 + 2) * 60 * 1000;
  const now = Date.now();
  const stalled = [];
  for (const ch of chans) {
    const name = 'ch' + String(ch.idx).padStart(2, '0');
    if (desired.get(name) !== true) { dirMtime.delete(name); continue; }
    let mtNow;
    try { mtNow = reclayout.newestMtimeSync(path.join(cfg.videoDir, name)); } catch (_) { dirMtime.delete(name); continue; }
    if (!mtNow) { dirMtime.delete(name); continue; }
    const cur = dirMtime.get(name);
    if (!cur || mtNow !== cur.mt) {
      // 目录（含当天日期子目录）mtime 变化 = 新分段落盘，重置计时
      dirMtime.set(name, { mt: mtNow, since: now });
      continue;
    }
    if (now - cur.since > limit) stalled.push(ch.idx);
  }
  health.stalled = stalled;
  if (stalled.length) log.warn('检测到录像可能停滞的通道：' + stalled.map((n) => 'ch' + String(n).padStart(2, '0')).join(','));
  try { alerts.stall(cfg, stalled); } catch (e) { log.warn('停滞事件记录失败：' + e.message); }
}

/** 扫描录像目录，把新文件写入索引 */
/*
 * 从引擎生成的文件名解析起始时间，实现已抽到 util/recname.js——
 * 回放检索（api/playback）也要按同一套规则解析，两边必须一致。
 */
const FALLBACK_BPS = 2 * 1024 * 1024;   // 读不到真实时长时按 2Mbps 兜底估算

/**
 * 兜底时长（秒）= 字节数 ÷ 每秒字节数。2 Mbps = 262144 B/s。
 * 【2.1.31】旧实现写成 `sizeBytes / (FALLBACK_BPS / 8) / 1000` —— 前面算出来已经是**秒**，
 * 再除 1000 变成千秒，于是除 2.6 GB 以上的巨型文件外结果恒为下限 10 秒：
 * 正在写入的段（fmp4 还没落 moov，realDur 返回 null）在索引里一律只占 10 秒，
 * 今天窗口的在线时长被低估、断流清单里多出一条假的「仍在断流」。
 */
function estimateDur(sizeBytes) {
  return Math.max(10, Math.round(sizeBytes / (FALLBACK_BPS / 8)));
}

/** 真实时长优先；正在录制中的段还没有 moov，只能先估算，等写完下一轮再校正 */
async function realDur(abs, size) {
  try {
    const s = await mp4.durationSec(abs);
    if (s && s > 0) return s;
  } catch (_) {}
  return estimateDur(size);
}

/**
 * 启动时一次性迁移：把旧版扁平录像（chNN/xxx.mp4）挪进 chNN/YYYY-MM-DD/。
 * 这样引擎回放与 recordDeleteAfter 保留清理都能重新认到旧文件（它们只按新模板扫）。
 * 幂等；同时把 recordings.file 的旧路径原地改成新路径，历史索引不丢。
 */
async function migrateFlatRecordings(cfg) {
  let r;
  try { r = await reclayout.migrateFlatToDateDirs(cfg); } catch (e) {
    log.warn('旧录像迁移失败：' + e.message);
    return { moved: 0, skipped: 0 };
  }
  if (!r.moved) return r;
  const d = db.get();
  for (const [from, to] of r.pairs) {
    try { d.run('UPDATE recordings SET file=? WHERE file=?', to, from); } catch (_) {}
  }
  log.info('录像目录整理：' + r.moved + ' 个旧录像移入日期子目录' +
    (r.skipped ? '（跳过 ' + r.skipped + '）' : ''));
  return r;
}

/**
 * 扫描录像目录，把落盘的 mp4 写进索引。
 *
 * 这里刻意全用异步 IO 并分批让出事件循环：8 路 × 30 天 ≈ 3.4 万个文件，
 * 原来的 readdirSync/statSync 同步版本会在这几秒里把 Node 单线程完全占住，
 * 表现为整站卡顿、心跳超时、转码会话被误判为无人观看而回收。
 */
async function indexRecordings(cfg) {
  const d = db.get();
  const chans = d.all('SELECT id,idx,name,enabled,record_mode,motion FROM channels');
  let added = 0, fixed = 0, done = 0, idleRemoved = 0, idleBytes = 0;

  const seenDirs = new Set();    // 本轮成功读到的通道目录
  const seenFiles = new Set();   // 本轮实际存在的文件（相对的 chXX/xxx.mp4）

  for (const ch of chans) {
    const name = 'ch' + String(ch.idx).padStart(2, '0');
    const dir = path.join(cfg.videoDir, name);
    let entries = [];
    try {
      await fsp.readdir(dir, { withFileTypes: true });
      seenDirs.add(name);
    } catch (_) {
      continue;   // 目录不存在或暂时读不到：不参与「失效」判定
    }
    // 通道目录 + 日期子目录里的 mp4 一起收（兼容旧版扁平文件）
    entries = await reclayout.listFiles(dir);

    for (const e of entries) {
      const full = e.full;
      const rel = name + '/' + e.rel;
      seenFiles.add(rel);

      let st;
      try { st = await fsp.stat(full); } catch (_) { continue; }
      if (st.size < 4096) continue;   // 刚开写、还看不出内容的空壳

      const start = startFromName(e.name, st.mtimeMs);
      const exists = d.get('SELECT id,size FROM recordings WHERE file=?', rel);

      if (exists) {
        // 分段写入过程中被索引过时，文件会继续变大：刷新大小与结束时间，
        // 否则空间统计偏小、磁盘满时删不足量。顺便用此时已写完的 moov 校正时长。
        if (Number(exists.size) !== st.size) {
          const dur = await realDur(full, st.size);
          try {
            d.run('UPDATE recordings SET size=?, end_ts=? WHERE id=?',
              st.size, start + Math.round(dur * 1000), exists.id);
            fixed++;
          } catch (_) {}
        }
        continue;
      }

      // 【2.1.23】事件时段「常开预录」写出来的段，刚落盘先别判去留：
      //   - 正在写的段 moov 在文件尾，读不出真时长（moov 没写完前 realDur 只能估 10 秒），
      //     也判断不了归不归事件时段，删了就丢录像；
      //   - 等 mtime 稳定 SEG_WRITING_MS（封口）后再判断：整段落在事件时段里、又没有任何
      //     移动侦测时间窗与它相交 → 直接删文件，不写索引、不入归档队列
      //     （占盘结果等价于旧版「没事件就不录」）。
      // 定时录像的段不设等待，保持原样（刚录完的段马上能回放）。
      if (isPreRollChannel(ch) && inMotionHours(ch.id, start, start + 1) &&
          Date.now() - st.mtimeMs <= SEG_WRITING_MS) continue;

      const dur = await realDur(full, st.size);
      const end = start + Math.round(dur * 1000);
      if (isIdlePreRoll(ch, start, end)) {
        try {
          await fsp.unlink(full);
          reclayout.pruneEmptyDateDirs(full);
          idleRemoved++;
          idleBytes += st.size;
        } catch (err) {
          log.warn('空白预录段清理失败：' + rel + ' — ' + err.message);
        }
        done++;
        if (done % YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
        continue;
      }

      try {
        const r = d.run('INSERT OR IGNORE INTO recordings (channel_id,file,start_ts,end_ts,size,kind) VALUES (?,?,?,?,?,?)',
          ch.id, rel, start, end, st.size, 'timed');
        if (r.changes && r.lastId) require('./sys/offload').enqueueRow(r.lastId);
        added++;
      } catch (_) {}

      done++;
      if (done % YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
    }
  }

  // 清理已不存在的文件索引。
  // 只对本轮成功读到的目录做判断，读失败的目录整段跳过 ——
  // 否则一块盘临时没挂上，就会把上面所有录像一次性判成「已删除」。
  const rows = d.all('SELECT id,file,archive_state,local_deleted FROM recordings WHERE deleted=0');
  let gone = 0;
  for (const r of rows) {
    const dir = String(r.file).split('/')[0];
    if (!seenDirs.has(dir)) continue;
    if (seenFiles.has(r.file)) continue;
    // 归档模式下本地文件不在了 ≠ 录像没了：已归档的段只标本地已删，在线率/回放回源照常
    if (r.archive_state === 'archived') {
      if (!r.local_deleted) {
        d.run('UPDATE recordings SET local_deleted=1 WHERE id=?', r.id);
        gone++;
      }
      continue;
    }
    d.run('UPDATE recordings SET deleted=1 WHERE id=?', r.id);
    gone++;
  }

  if (added || gone || fixed || idleRemoved) {
    log.info('录像索引更新：新增 ' + added + '，校正 ' + fixed + '，失效 ' + gone +
      (idleRemoved ? ('，清空白预录段 ' + idleRemoved + '（' + Math.round(idleBytes / 1048576) + ' MB）') : ''));
  }
  health.lastIndexAt = Date.now();
  health.indexAdded = added;
  health.idleRemoved += idleRemoved;
  return { added, gone, fixed, idleRemoved };
}

/* ---------------- 数据维护：审计清理 / 索引回收 / 按需 VACUUM ---------------- */

const AUDIT_KEEP_DAYS = 90;
const AUDIT_MAX_ROWS = 20000;

/**
 * 长期运行必须有人收垃圾，否则只有「涨」没有「降」：
 *   - audit 表每操作一条、只写不删；
 *   - recordings 的软删除行（deleted=1）永久滞留，库文件只涨不缩。
 * 这里每 6 小时扫一次，成本可忽略；VACUUM 只在确实产生大量空闲页时才做，
 * 它对大库是重操作，不能每次都跑。
 */
function maintain(cfg) {
  const d = db.get();
  let auditDel = 0, recDel = 0, vacuumed = false;

  // 1. 审计日志：先按天保留，再兜一道行数硬上限（高频操作也能撑爆 90 天）
  try {
    const cut = Date.now() - AUDIT_KEEP_DAYS * 86400000;
    auditDel = d.run('DELETE FROM audit WHERE ts < ?', cut).changes;
    const cnt = Number((d.get('SELECT COUNT(*) AS n FROM audit') || {}).n || 0);
    if (cnt > AUDIT_MAX_ROWS) {
      auditDel += d.run(
        'DELETE FROM audit WHERE id IN (SELECT id FROM audit ORDER BY id ASC LIMIT ?)',
        cnt - AUDIT_MAX_ROWS
      ).changes;
    }
  } catch (e) {
    log.warn('审计日志清理失败：' + e.message);
  }

  // 2. 录像索引：物理删掉「已失效且远早于最长保留期」的行。
  //    recordings 没有 deleted_at 列，用录像自身 start_ts 判断 ——
  //    软删除基本都是磁盘策略「删最早」造成的，这些行的 start_ts 天然最老。
  //    只动索引不动文件，即使判断偏保守也不会丢实际录像。
  try {
    const mx = d.get('SELECT MAX(retention_days) AS m FROM channels');
    const keepDays = Number(mx && mx.m) ||
      Number(cfg.record && cfg.record.defaultRetentionDays) || 30;
    const cut = Date.now() - (keepDays + 7) * 86400000;
    recDel = d.run('DELETE FROM recordings WHERE deleted=1 AND start_ts < ?', cut).changes;
  } catch (e) {
    log.warn('录像索引回收失败：' + e.message);
  }

  // 2.5) 空日期子目录回收：引擎 recordDeleteAfter 删完旧录像后不会删目录，
  //      按天分目录后每月会攒 30 个空目录/通道，这里顺手扫掉（只删空目录）
  let dirsPruned = 0;
  try {
    const chans = d.all('SELECT idx FROM channels');
    for (const ch of chans) {
      dirsPruned += reclayout.pruneEmptyDateDirsInChannel(
        path.join(cfg.videoDir, 'ch' + String(ch.idx).padStart(2, '0')));
    }
  } catch (e) {
    log.warn('空日期目录清理失败：' + e.message);
  }

  // 3. 事件表：同样只增不减，按天保留 + 行数上限
  let evDel = 0;
  try {
    evDel = d.run('DELETE FROM events WHERE ts < ?', Date.now() - 90 * 86400000).changes;
    const n = Number((d.get('SELECT COUNT(*) AS n FROM events') || {}).n || 0);
    if (n > 50000) {
      evDel += d.run(
        'DELETE FROM events WHERE id IN (SELECT id FROM events ORDER BY id ASC LIMIT ?)',
        n - 50000
      ).changes;
    }
  } catch (e) {
    log.warn('事件清理失败：' + e.message);
  }

  // 3.5) 移动侦测区间（2.1.23）：跟着录像保留期一起清，别让「时间窗」比录像活得久
  let spanDel = 0;
  try {
    const mx = d.get('SELECT MAX(retention_days) AS m FROM channels');
    const keepDays = Number(mx && mx.m) ||
      Number(cfg.record && cfg.record.defaultRetentionDays) || 30;
    spanDel = motionSpans.prune(Date.now() - (keepDays + 7) * 86400000);
  } catch (e) {
    log.warn('移动侦测区间清理失败：' + e.message);
  }

  // 4. 碎片回收：空闲页占比够高才 VACUUM，避免每次白扫一遍全库
  if (auditDel + recDel + evDel > 200) {
    try {
      const pc = Number((d.get('PRAGMA page_count') || {}).page_count || 0);
      const fl = Number((d.get('PRAGMA freelist_count') || {}).freelist_count || 0);
      if (pc > 500 && fl / pc > 0.2) {
        d.vacuum();
        vacuumed = true;
      }
    } catch (e) {
      log.warn('数据库整理失败：' + e.message);
    }
  }

  if (auditDel || recDel || evDel || spanDel || vacuumed) {
    log.info('数据维护：清审计 ' + auditDel + ' 条，回收索引 ' + recDel + ' 条，清事件 ' + evDel + ' 条' +
      (spanDel ? ('，清侦测区间 ' + spanDel + ' 条') : '') +
      (vacuumed ? '，已整理数据库' : ''));
  }

  // 4. 引擎日志体积监控。
  //    mediamtx.log 由引擎进程自己持有句柄，运行中改名会让它继续写旧文件（等于没轮转），
  //    所以只能在引擎重启时轮转。这里只负责「别让它静默涨到写满分区」。
  const engineLogMB = (() => {
    try {
      const mlog = path.join(cfg.logDir || '', 'mediamtx.log');
      const mb = Math.round(fs.statSync(mlog).size / 1048576);
      if (mb >= 200) {
        log.warn('mediamtx.log 已达 ' + mb + ' MB；在应用中心「停止 → 启动」可触发轮转');
      }
      return mb;
    } catch (_) { return 0; }
  })();

  return { auditDel, recDel, vacuumed, engineLogMB };
}

/* ==================== 摄像机时间自动校准 ==================== */
// 设计原则：默认关；偏差超过阈值才写；写后回读确认；失败通道限流，绝不反复打扰设备。
// 部分国产 IPC 写系统时间会重启 RTSP（正好打断刚修好的录像连续性），
// 所以用「大阈值 + 低频率 + 失败冷却」把写入压到最少。
const TIME_SYNC_MIN_INTERVAL_MS = 60 * 1000;   // 巡检最小间隔，防配置为 0 时狂刷
const timeSyncState = new Map();               // channelId -> { fails, lastTryAt }

/** 偏差是否达到校时阈值。skewSec = 设备时间 - 服务器时间（秒） */
function timeSyncNeeded(skewSec, thresholdSec) {
  if (!Number.isFinite(skewSec) || !Number.isFinite(thresholdSec)) return false;
  return Math.abs(skewSec) >= thresholdSec;
}

/** 失败冷却：连续失败越多，间隔越长（1→1个周期、2→2个周期…封顶 24 小时），成功后清零 */
function timeSyncCooling(fails, lastTryAt, now, intervalHours) {
  if (!fails || !lastTryAt) return 0;
  const periods = Math.min(fails, Math.max(1, Math.floor(24 / Math.max(1, intervalHours))));
  const cooldownMs = periods * intervalHours * 3600000;
  return Math.max(0, cooldownMs - (now - lastTryAt));
}

/** 从通道行的加密 URL 解析 ONVIF 地址与凭证（与 channels.js 的 ptzCreds 同口径） */
function timeSyncCreds(row, credKeyFile) {
  const secret = require('./util/secret');
  let host = '', user = '', pass = '';
  try {
    const u = new URL(secret.decryptUrl(row.main_url, credKeyFile));
    host = u.hostname.replace(/^\[/, '').replace(/\]$/, '');
    user = decodeURIComponent(u.username || '');
    pass = decodeURIComponent(u.password || '');
  } catch (_) {}
  const xaddr = row.onvif_xaddr || (host ? 'http://' + host + '/onvif/device_service' : '');
  return { xaddr, creds: user ? { username: user, password: pass } : null };
}

/**
 * 跑一轮自动校时巡检。
 * @param {object} cfg 运行时配置（读 cfg.autoSyncTime）
 * @param {object} [deps] 依赖注入，便于单测：{ now, onvif, credKeyFile, channels, audit }
 * @returns {Promise<{enabled, checked, synced, failed, cooled, skipped}>}
 */
async function autoSyncDeviceTime(cfg, deps) {
  const d = deps || {};
  const conf = (cfg && cfg.autoSyncTime) || {};
  const result = { enabled: false, checked: 0, synced: 0, failed: 0, cooled: 0, skipped: 0 };
  if (!conf.enabled) return result;
  result.enabled = true;

  const thresholdSec = Number(conf.thresholdSec) || 60;
  const intervalHours = Number(conf.intervalHours) || 6;
  const onvif = d.onvif || require('./net/onvif');
  const nowFn = d.now || (() => Date.now());
  const now = nowFn();
  const credKeyFile = d.credKeyFile || (cfg && cfg.credKeyFile);

  let channels = d.channels;
  if (!channels) {
    try { channels = db.get().all('SELECT * FROM channels WHERE enabled=1 ORDER BY idx'); }
    catch (e) { log.warn('自动校时读取通道失败：' + e.message); return result; }
  }
  if (!Array.isArray(channels)) return result;

  const writeAudit = (row, detail) => {
    try {
      db.get().run(
        'INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
        Date.now(), null, '', 'auto-sync-time', 'ch' + row.idx, detail, '');
    } catch (_) {}
  };

  for (const row of channels) {
    const st = timeSyncState.get(row.id) || { fails: 0, lastTryAt: 0 };
    // 失败冷却：没到时间就跳过，不碰设备
    if (timeSyncCooling(st.fails, st.lastTryAt, now, intervalHours) > 0) {
      result.cooled++;
      continue;
    }
    const { xaddr, creds } = timeSyncCreds(row, credKeyFile);
    if (!xaddr || !creds) { result.skipped++; continue; }

    let before = null;
    try {
      before = await onvif.getDeviceTime(xaddr, creds, 6000);
    } catch (e) {
      st.fails = (st.fails || 0) + 1; st.lastTryAt = now;
      timeSyncState.set(row.id, st);
      result.failed++;
      log.warn('自动校时 ch' + row.idx + ' 读设备时间失败（第' + st.fails + '次）：' + e.message);
      continue;
    }
    result.checked++;
    const skewSec = Math.round((before.date.getTime() - now) / 1000);
    if (!timeSyncNeeded(skewSec, thresholdSec)) continue; // 阈值内，不动设备

    // 沿用设备原时区，避免改 UTC 时刻时把设备 OSD 折腾差 8 小时
    const tz = before.tz || (cfg && cfg.timezone) || 'UTC-8:00';
    try {
      await onvif.setDeviceTime(xaddr, creds, new Date(now), tz, 8000);
      // 回读确认：设备可能返回成功却没生效（固件 bug / 只读账号）
      const after = await onvif.getDeviceTime(xaddr, creds, 6000);
      const afterSkew = Math.round((after.date.getTime() - Date.now()) / 1000);
      const ok = Math.abs(afterSkew) <= 5;
      st.fails = 0; st.lastTryAt = 0;
      timeSyncState.set(row.id, st);
      if (ok) result.synced++;
      else result.failed++;
      log.warn('自动校时 ch' + row.idx + ' 偏差 ' + skewSec + 's → ' +
        (ok ? '已校准' : '回读仍偏差 ' + afterSkew + 's（设备可能只认 NTP）'));
      writeAudit(row, '偏差 ' + skewSec + 's → ' + (ok ? '已校准' : '回读偏差 ' + afterSkew + 's（未生效）'));
    } catch (e) {
      st.fails = (st.fails || 0) + 1; st.lastTryAt = now;
      timeSyncState.set(row.id, st);
      result.failed++;
      log.warn('自动校时 ch' + row.idx + ' 写时间失败（第' + st.fails + '次）：' + e.message);
    }
  }
  return result;
}

/** 供测试/运维手动触发；清冷却状态可用 force */
function resetTimeSyncState() { timeSyncState.clear(); }

function start(cfg) {
  stop();
  // 先清掉断电/异常退出留下的残片，再按磁盘策略初始化（均异步，不阻塞启动）
  cleanupJunk(cfg).catch((e) => log.warn('录像残片清理失败：' + e.message));
  // 回放位置索引：把已回收录像留下的侧车清掉（异步、不阻塞启动）
  recIndex.prune(cfg, true).catch(() => {});
  // 回放对齐副本（rec-align/）：原录像被回收后副本不能越攒越多
  recIndex.pruneAligned(cfg).catch(() => {});
  // 旧版扁平录像迁入日期子目录（幂等）；索引扫描在 15 秒后，先迁完避免旧行被判失效
  migrateFlatRecordings(cfg).catch((e) => log.warn('旧录像迁移失败：' + e.message));
  enforceDiskPolicy(cfg).catch(() => {});
  evaluateRecord(cfg).catch((e) => log.warn('录像计划执行失败：' + e.message));
  tickTimer = setInterval(() => {
    enforceDiskPolicy(cfg).catch((e) => log.warn('磁盘策略检查失败：' + e.message));
    recIndex.prune(cfg).catch(() => {});   // 内部 6 小时节流，正常 tick 几乎零成本
    recIndex.pruneAligned(cfg).catch(() => {});
    evaluateRecord(cfg).catch((e) => log.warn('录像计划执行失败：' + e.message));
  }, TICK_MS);
  tickTimer.unref && tickTimer.unref();

  const runIndex = () => {
    indexRecordings(cfg).catch((e) => log.warn('录像索引失败：' + e.message));
  };
  setTimeout(runIndex, 15000).unref();
  indexTimer = setInterval(runIndex, INDEX_MS);
  indexTimer.unref && indexTimer.unref();

  // 数据维护：启动 3 分钟后先跑一次，之后每 6 小时一次
  const runMaintain = () => {
    try { maintain(cfg); } catch (e) { log.warn('数据维护失败：' + e.message); }
  };
  setTimeout(runMaintain, 180000).unref();
  mainTimer = setInterval(runMaintain, MAINTAIN_MS);
  mainTimer.unref && mainTimer.unref();

  // 自动校时：每分钟 tick 一次，内部按配置周期判断是否到点（配置改动即时生效，
  // 不用重启）。默认关；开启后启动 2 分钟先跑一轮，之后按 AUTO_SYNC_TIME_INTERVAL 走。
  const runTimeSync = () => {
    const c = (cfg && cfg.autoSyncTime) || {};
    if (!c.enabled) return;
    autoSyncDeviceTime(cfg).then((r) => {
      if (r.synced || r.failed) {
        log.info('自动校时巡检完成：校准 ' + r.synced + '、失败 ' + r.failed +
          '、阈值内跳过 ' + r.checked + '、冷却跳过 ' + r.cooled);
      }
    }).catch((e) => log.warn('自动校时巡检失败：' + e.message));
  };
  setTimeout(runTimeSync, 120000).unref();
  let lastSyncAt = 0;
  timeSyncTimer = setInterval(() => {
    const c = (cfg && cfg.autoSyncTime) || {};
    if (!c.enabled) { lastSyncAt = 0; return; }
    const periodMs = Math.max(TIME_SYNC_MIN_INTERVAL_MS,
      (Number(c.intervalHours) || 6) * 3600000);
    const now = Date.now();
    if (!lastSyncAt || now - lastSyncAt >= periodMs) {
      lastSyncAt = now;
      runTimeSync();
    }
  }, TIME_SYNC_MIN_INTERVAL_MS);
  timeSyncTimer.unref && timeSyncTimer.unref();
}

function stop() {
  clearInterval(tickTimer);
  clearInterval(indexTimer);
  clearInterval(mainTimer);
  clearInterval(timeSyncTimer);
  tickTimer = null;
  indexTimer = null;
  mainTimer = null;
  timeSyncTimer = null;
}

module.exports = {
  start, stop, indexRecordings, evaluateRecord, currentMode, getDesired,
  migrateFlatRecordings,
  setManual, isManualOn, getDiskState, enforceDiskPolicy,
  getHealth, cleanupJunk, maintain,
  noteMotion, isMotionHold, MOTION_HOLD_MS,
  isIdlePreRoll, inMotionHours, isPreRollChannel,
  // 兜底时长估算（纯函数，2.1.31 修单位后导出便于单测）
  estimateDur,
  // 自动校时（导出纯函数与巡检，便于单测/手动触发）
  autoSyncDeviceTime, timeSyncNeeded, timeSyncCooling, timeSyncCreds, resetTimeSyncState,
};
