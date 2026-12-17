'use strict';

/**
 * 从 MediaMTX 生成的录像文件名解析「起始绝对时刻」。
 *
 * 文件名形如 2026-11-05_10-30-00-000000_+0800.mp4：
 *   前半段是本地日期时间，末尾 %z 是时区偏移（冒号可能被短横线取代）。
 *
 * 必须用文件名自带的偏移换算成绝对时刻 —— 早先的实现把这个偏移直接丢了、
 * 按进程本地时区解析，一旦改系统时区或跨时区迁移数据，整批录像时间就会整体错位。
 * 索引（scheduler）与回放检索（api/playback）都要用同一套解析，否则两边算出来的
 * 起点会差一个时区，时间轴上就会出现「有文件但显示没有录像」。
 */
function startFromName(name, mtimeMs) {
  const m = /(\d{4})-(\d{2})-(\d{2})[_-](\d{2})-(\d{2})-(\d{2})(?:[-_.]\d+)?(?:_([+-]\d{2})[-:]?(\d{2}))?/.exec(name);
  if (!m) return Math.round((Number(mtimeMs) || Date.now()) - 60000);
  const y = +m[1], mo = +m[2] - 1, dd = +m[3], hh = +m[4], mi = +m[5], ss = +m[6];
  if (m[7] !== undefined && m[8] !== undefined) {
    const sign = m[7][0] === '-' ? -1 : 1;
    const offMin = sign * (Math.abs(parseInt(m[7], 10)) * 60 + parseInt(m[8], 10));
    return Date.UTC(y, mo, dd, hh, mi, ss) - offMin * 60000;
  }
  return new Date(y, mo, dd, hh, mi, ss).getTime();
}

module.exports = { startFromName };
