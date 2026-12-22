'use strict';

/**
 * 数据层：Node 22 内置 node:sqlite（零原生模块，跨平台免编译）。
 * - WAL 模式，适合「一直有写入」的录像索引
 * - 迁移用 PRAGMA user_version 顺序执行，升级不丢数据
 * - 注意：全部使用位置参数（?），不做命名参数，避免版本差异
 */

const fs = require('fs');
const path = require('path');
const log = require('./util/log');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (e) {
  // 低版本 Node 需要显式开关
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (_) {}
}

if (!DatabaseSync) {
  throw new Error(
    '当前 Node 不支持内置 node:sqlite，请使用 Node 22.5 以上版本' +
    '（若版本较低，请以 --experimental-sqlite 启动）'
  );
}

const MIGRATIONS = [
  // v1：基础表
  `
  CREATE TABLE users (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    username    TEXT NOT NULL UNIQUE,
    password    TEXT NOT NULL,
    role        TEXT NOT NULL DEFAULT 'admin',   -- admin / operator / viewer
    enabled     INTEGER NOT NULL DEFAULT 1,
    channel_scope TEXT NOT NULL DEFAULT '',      -- 空=全部；否则 "1,2,3"
    created_at  INTEGER NOT NULL,
    last_login  INTEGER
  );

  CREATE TABLE channels (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    idx           INTEGER NOT NULL UNIQUE,       -- 通道号，从 1 开始
    name          TEXT NOT NULL,
    protocol      TEXT NOT NULL DEFAULT 'rtsp',  -- rtsp / onvif
    main_url      TEXT NOT NULL,
    sub_url       TEXT NOT NULL DEFAULT '',
    manufacturer  TEXT NOT NULL DEFAULT '',
    model         TEXT NOT NULL DEFAULT '',
    enabled       INTEGER NOT NULL DEFAULT 1,
    record_mode   TEXT NOT NULL DEFAULT 'timed', -- off / timed / motion / both
    retention_days INTEGER NOT NULL DEFAULT 30,
    audio         INTEGER NOT NULL DEFAULT 0,
    osd_name      INTEGER NOT NULL DEFAULT 1,
    note          TEXT NOT NULL DEFAULT '',
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL
  );

  CREATE TABLE schedules (
    channel_id INTEGER NOT NULL,
    dow        INTEGER NOT NULL,                 -- 0=周日 … 6=周六
    hour       INTEGER NOT NULL,                 -- 0..23
    mode       TEXT NOT NULL DEFAULT 'timed',    -- off / timed / motion
    PRIMARY KEY (channel_id, dow, hour)
  );

  CREATE TABLE recordings (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER NOT NULL,
    file       TEXT NOT NULL UNIQUE,
    start_ts   INTEGER NOT NULL,
    end_ts     INTEGER NOT NULL,
    size       INTEGER NOT NULL DEFAULT 0,
    kind       TEXT NOT NULL DEFAULT 'timed',    -- timed / motion / manual
    deleted    INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_rec_ch_time ON recordings (channel_id, start_ts);

  CREATE TABLE events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    ts         INTEGER NOT NULL,
    channel_id INTEGER,
    type       TEXT NOT NULL,
    detail     TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX idx_ev_ts ON events (ts);

  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE audit (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    ts       INTEGER NOT NULL,
    user_id  INTEGER,
    username TEXT NOT NULL DEFAULT '',
    action   TEXT NOT NULL,
    target   TEXT NOT NULL DEFAULT '',
    detail   TEXT NOT NULL DEFAULT '',
    ip       TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX idx_audit_ts ON audit (ts);
  `,

  // v2：移动侦测与云台。加上这些字段后 events 表才真正有数据来源。
  `
  ALTER TABLE channels ADD COLUMN motion INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE channels ADD COLUMN motion_sensitivity INTEGER NOT NULL DEFAULT 50;
  ALTER TABLE channels ADD COLUMN onvif_xaddr TEXT NOT NULL DEFAULT '';
  ALTER TABLE channels ADD COLUMN ptz_token TEXT NOT NULL DEFAULT '';
  CREATE INDEX IF NOT EXISTS idx_ev_ch_ts ON events (channel_id, ts);
  `,

  // v3：取消「假日计划」。早期开发库曾经建过 holidays 表和 dow=7 的假日行；
  // 保留这个迁移号（避免旧库被判成更高版本），但只做清理、不再建表。
  `
  DELETE FROM schedules WHERE dow NOT BETWEEN 0 AND 6;
  DROP TABLE IF EXISTS holidays;
  `,

  // v4：IP 漂移自愈。device_uid 存摄像机 ONVIF 序列号（设备的稳定身份，
  // 认设备不认 IP）；ip_follow_at 记录上次自动跟随的时间戳，用于冷却/退避。
  `
  ALTER TABLE channels ADD COLUMN device_uid TEXT NOT NULL DEFAULT '';
  ALTER TABLE channels ADD COLUMN ip_follow_at INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS idx_ch_device_uid ON channels (device_uid);
  `,

  // v5：录像归档（本地缓冲 + 局域网归档目录）。
  //   archive_state  '' | queued | uploading | archived | failed | missing
  //   archive_key    归档目录内相对路径，与 file 一一对应（chNN/[YYYY-MM-DD/]xxx.mp4）
  //   local_deleted  本地文件已删但归档仍在（deleted=1 才是两端都没了）
  `
  ALTER TABLE recordings ADD COLUMN archive_state TEXT NOT NULL DEFAULT '';
  ALTER TABLE recordings ADD COLUMN archive_key TEXT NOT NULL DEFAULT '';
  ALTER TABLE recordings ADD COLUMN archive_etag TEXT NOT NULL DEFAULT '';
  ALTER TABLE recordings ADD COLUMN archived_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE recordings ADD COLUMN local_deleted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE recordings ADD COLUMN archive_attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE recordings ADD COLUMN archive_next_try INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS idx_rec_archive ON recordings (archive_state, local_deleted);
  `,

  // v6：【2.1.23】移动侦测「活动区间」。events 只在「新事件」时记一条（静默 12 秒才算新段），
  // 人一直在画面里走动几分钟时只有开头一条 —— 拿它当事件时间窗会把长活动的后半截漏掉。
  // motion_spans 每段活动一行：首次命中 start_ts，每次命中把 end_ts 往后推（10 秒节流），
  // 最后一次命中过 hold（60 秒）后封口。回放打标「仅事件录像」与「空白预录段自动删」共用它。
  // 升级时把每条旧 motion 事件补成 [ts, ts] 的 span，与旧版 events.ts + hold 窗口等价。
  `
  CREATE TABLE motion_spans (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER NOT NULL,
    start_ts   INTEGER NOT NULL,
    end_ts     INTEGER NOT NULL
  );
  CREATE INDEX idx_msp_ch_start ON motion_spans (channel_id, start_ts);
  CREATE INDEX idx_msp_end ON motion_spans (end_ts);
  INSERT INTO motion_spans (channel_id, start_ts, end_ts)
    SELECT channel_id, ts, ts FROM events WHERE type='motion' AND channel_id IS NOT NULL;
  `,

  // v7：宠物检测（猫 / 狗）。只回答「画面里有没有宠物」，不做次数/时长统计：
  // 命中写 events（type='pet'），录像复用 scheduler.noteMotion 的 hold 与 motion_spans。
  // 模型与运行时都在包里（models/yolov8n.onnx + node_modules/onnxruntime-node）。
  `
  ALTER TABLE channels ADD COLUMN pet_detect INTEGER NOT NULL DEFAULT 0;
  `,
];

class Db {
  constructor(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.file = file;
    this.driver = new DatabaseSync(file);
    this.db = this.driver;
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA synchronous=NORMAL');
    this.db.exec('PRAGMA foreign_keys=ON');
    this.db.exec('PRAGMA busy_timeout=5000');
    this.migrate();
    this._cache = new Map();
  }

  migrate() {
    const cur = Number(this.db.prepare('PRAGMA user_version').get().user_version || 0);
    for (let v = cur; v < MIGRATIONS.length; v++) {
      log.info('数据库迁移 → v' + (v + 1));
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATIONS[v]);
        this.db.exec('PRAGMA user_version=' + (v + 1));
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
    // 已经升到 v3 的早期开发库不会再跑上面的迁移，这里兜底清一次（幂等，
    // 没有残留时两条语句都是 no-op）。旧备份恢复带进来的 dow=7 也一并清掉。
    this.db.exec('DELETE FROM schedules WHERE dow NOT BETWEEN 0 AND 6');
    this.db.exec('DROP TABLE IF EXISTS holidays');
  }

  /** 复用 prepared statement（高频写入场景减少解析开销） */
  prep(sql) {
    let s = this._cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this._cache.set(sql, s);
    }
    return s;
  }

  run(sql, ...params) {
    const r = this.prep(sql).run(...params);
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
  }

  get(sql, ...params) {
    return this.prep(sql).get(...params);
  }

  all(sql, ...params) {
    return this.prep(sql).all(...params);
  }

  exec(sql) {
    this.db.exec(sql);
  }

  /**
   * 整理数据库（回收空闲页）。
   * VACUUM 会重写整个库文件，此前缓存的 prepared statement 可能失效，
   * 所以结束后必须清空缓存，否则后续查询可能落到已失效的语句上。
   */
  vacuum() {
    this.db.exec('VACUUM');
    this._cache.clear();
  }

  tx(fn) {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (_) {}
      throw e;
    }
  }

  close() {
    try { this.db.close(); } catch (_) {}
  }
}

let instance = null;

function open(file) {
  if (instance) return instance;
  instance = new Db(file);
  return instance;
}

function get() {
  if (!instance) throw new Error('数据库尚未初始化');
  return instance;
}

// latestVersion 供升级类测试读取，避免测试里写死「user_version=2」——
// 每次加一段迁移就要改一遍测试，很容易漏。
module.exports = { open, get, Db, latestVersion: MIGRATIONS.length };
