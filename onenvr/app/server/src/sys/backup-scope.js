'use strict';

/**
 * 配置备份的「表范围」唯一定义 —— api/system.js（/api/system/backup、/api/system/restore）
 * 与 sys/backup-json.js（备份页的单 JSON 备份 / 恢复）共用，两处不再各写一份白名单。
 *
 * ⚠️ 为什么列不写死：
 *   旧实现手写了一份 16 列 channels 白名单，但 db.js 的迁移后来给 channels 加了 6 列
 *   （v2 的 motion / motion_sensitivity / onvif_xaddr / ptz_token、v4 的 device_uid /
 *   ip_follow_at）。导出用 SELECT * 数据在包里，但恢复走「DELETE + 按白名单 INSERT」，
 *   白名单外的列只能取列默认值 → 一恢复：
 *     motion 回 0（移动侦测录像的定时计划失效）、device_uid 回空（IP 漂移自愈失效）、
 *     onvif_xaddr 空（云台 / 校时用不了）、ptz_token 空（云台要重连）、
 *     motion_sensitivity 回 50、ip_follow_at 回 0。
 *   现在恢复按 PRAGMA table_info 动态取列，db.js 以后再加列自动跟上，不会再漏。
 *
 * 不包含 recordings / events / audit：那是运行数据不是配置
 * （recordings 索引可扫盘重建，events / audit 是历史流水）。
 */

const BACKUP_TABLES = ['channels', 'users', 'schedules', 'settings'];

/** 当前数据库里这张表的全部列（顺序即建表顺序，不依赖备份文件里的列） */
function columnsOf(d, table) {
  return d.all('PRAGMA table_info(' + table + ')').map((r) => r.name);
}

/** 导出：每张表的全部行、全部列 */
function selectAll(d) {
  const out = {};
  for (const t of BACKUP_TABLES) {
    try { out[t] = d.all('SELECT * FROM ' + t); } catch (_) { out[t] = []; }
  }
  return out;
}

/**
 * 恢复：按表 DELETE 后逐行 INSERT。
 * - 列取「当前数据库该表的列 ∩ 备份行里实际存在的列」：
 *   备份来自旧版本（缺新列）时新列走列默认值，不会 NOT NULL 报错；
 *   备份里带着已删除的列时直接忽略。
 * - 早年的备份可能带 dow=7 的「假日」行，恢复时一并丢掉（迁移 v3 已取消假日计划）。
 */
function restoreAll(d, tables) {
  for (const t of BACKUP_TABLES) {
    const cols = columnsOf(d, t);
    d.run('DELETE FROM ' + t);
    const rows = (tables && Array.isArray(tables[t])) ? tables[t] : [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const use = cols.filter((c) => row[c] !== undefined);
      if (!use.length) continue;
      const ph = use.map(() => '?').join(',');
      d.run('INSERT INTO ' + t + ' (' + use.join(',') + ') VALUES (' + ph + ')',
        ...use.map((c) => row[c]));
    }
  }
  d.run('DELETE FROM schedules WHERE dow NOT BETWEEN 0 AND 6');
}

module.exports = { BACKUP_TABLES, columnsOf, selectAll, restoreAll };
