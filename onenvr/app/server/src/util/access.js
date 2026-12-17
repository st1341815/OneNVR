'use strict';

/**
 * 通道访问控制与实际视频编码识别。
 *
 * channel_scope 是用户在「用户管理」里配置的通道号白名单（逗号/空格分隔，留空=全部）。
 * 管理员不受限制；操作员与普通用户只能看到白名单内的通道，并且回放/取流同样受限。
 * 以前这个字段只入库、从不生效，属于「看起来能配、其实没用」的假功能。
 */

/** 从 MediaMTX 的 tracks 数组判断视频编码 */
function codecOf(tracks) {
  const arr = Array.isArray(tracks) ? tracks : [];
  const s = arr.filter(Boolean).join(' ');
  if (/H265|HEVC|H\.265/i.test(s)) return 'H.265';
  if (/H264|AVC|H\.264/i.test(s)) return 'H.264';
  return '';
}

/** 返回允许访问的通道号集合；null 表示不限制 */
function allowedIdx(user) {
  if (!user || user.role === 'admin') return null;
  // ctx.user 来自 publicUser()（驼峰），数据库行是下划线，两种都兼容
  const raw = String(user.channelScope || user.channel_scope || '').trim();
  if (!raw) return null;
  const parts = raw.split(/[,，;\s]+/).map((x) => parseInt(x, 10));
  const set = new Set(parts.filter((n) => Number.isFinite(n) && n > 0 && n <= 64));
  return set.size ? set : null;
}

function canAccess(user, idx) {
  const set = allowedIdx(user);
  return set === null ? true : set.has(Number(idx));
}

function filterRows(user, rows) {
  const set = allowedIdx(user);
  if (set === null) return rows;
  return rows.filter((r) => set.has(Number(r.idx)));
}

module.exports = { codecOf, allowedIdx, canAccess, filterRows };
