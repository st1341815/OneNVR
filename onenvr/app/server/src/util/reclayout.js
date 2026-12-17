'use strict';

/**
 * 录像目录布局（v1.0.7 起按天分目录）。
 *
 *   新版：<videoDir>/<chNN>/<YYYY-MM-DD>/<YYYY-MM-DD_HH-MM-SS-ffffff_+zzzz>.mp4
 *   旧版：<videoDir>/<chNN>/<YYYY-MM-DD_HH-MM-SS-ffffff_+zzzz>.mp4      （扁平，继续兼容）
 *
 * 约定：
 *   - 数据库 recordings.file、接口返回的 file 一律是「相对 videoDir 的路径」，
 *     带不带日期子目录都可能出现（旧数据是扁平的），例如：
 *       ch01/2026-12-17/2026-12-17_16-05-00-123456_+0800.mp4
 *       ch01/2026-12-07_23-47-17-123456_+0800.mp4
 *   - 任何来自客户端（query/body）的 file 都要先过 normRel / absOf，杜绝路径穿越。
 *   - 日期目录名只认 YYYY-MM-DD（与引擎模板 path.join(videoDir, '%path', '%Y-%m-%d', ...) 对齐）。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;
const MP4_RE = /\.mp4$/i;

function isDateDir(name) {
  return DATE_DIR_RE.test(String(name || ''));
}

/**
 * 把 file 归一化成「通道目录内的相对路径」：
 *   - '2026-12-17/xxx.mp4' → '2026-12-17/xxx.mp4'
 *   - 'xxx.mp4'            → 'xxx.mp4'
 *   - '任意/前缀/xxx.mp4'   → 'xxx.mp4'（非日期目录一律丢掉，只留 basename）
 * 返回 '' 表示无有效文件名。
 */
function normRel(file) {
  const parts = String(file == null ? '' : file).split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return '';
  const base = parts[parts.length - 1];
  if (!base || base === '.' || base === '..') return '';
  if (parts.length >= 2 && isDateDir(parts[parts.length - 2])) {
    return parts[parts.length - 2] + '/' + base;
  }
  return base;
}

/**
 * 录像文件绝对路径：<videoDir>/<mtxPath>/<normRel(file)>。
 * 解析后必须仍在通道目录内，否则返回 ''（不合法，调用方按缺文件处理）。
 */
function absOf(cfg, mtxPath, file) {
  const rel = normRel(file);
  if (!rel) return '';
  const dir = path.resolve(cfg.videoDir, mtxPath);
  const abs = path.resolve(dir, rel);
  if (abs !== dir && !abs.startsWith(dir + path.sep)) return '';
  return abs;
}

/**
 * 列出通道目录下的文件（通道根 + 日期子目录一层）。
 * opts.all = false（默认）只收 .mp4；true 时收所有普通文件（清理残片用）。
 * 返回 [{ rel, name, full }]，rel 相对通道目录，带日期子目录前缀。
 */
async function listFiles(dir, opts) {
  const all = !!(opts && opts.all);
  const out = [];
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return out; }
  const dateDirs = [];
  for (const e of entries) {
    if (e.isDirectory()) {
      if (isDateDir(e.name)) dateDirs.push(e.name);
    } else if (e.isFile() && (all || MP4_RE.test(e.name))) {
      out.push({ rel: e.name, name: e.name, full: path.join(dir, e.name) });
    }
  }
  dateDirs.sort();
  for (const dn of dateDirs) {
    const sub = path.join(dir, dn);
    let list;
    try { list = await fsp.readdir(sub, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of list) {
      if (!e.isFile() || (!all && !MP4_RE.test(e.name))) continue;
      out.push({ rel: dn + '/' + e.name, name: e.name, full: path.join(sub, e.name) });
    }
  }
  return out;
}

/**
 * 按文件绝对路径删掉它所在的空日期子目录（不是日期目录、或目录非空时静默不动）。
 */
function pruneEmptyDateDirs(fileFull) {
  if (!fileFull) return false;
  const parent = path.dirname(String(fileFull));
  if (!isDateDir(path.basename(parent))) return false;
  try {
    fs.rmdirSync(parent);   // 非空会抛错，正好当保护
    return true;
  } catch (_) { return false; }
}

/** 扫一个通道目录，删掉里面所有空的日期子目录（定期维护用） */
function pruneEmptyDateDirsInChannel(dir) {
  let n = 0;
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return 0; }
  for (const e of list) {
    if (!e.isDirectory() || !isDateDir(e.name)) continue;
    try { fs.rmdirSync(path.join(dir, e.name)); n++; } catch (_) {}
  }
  return n;
}

/**
 * 通道目录（含日期子目录）的最新 mtime（毫秒）。读不到返回 0。
 * 用于录像停滞检测：新分段落盘时，若是已有日期目录则改它的 mtime，
 * 若是新的一天则改通道目录 + 新日期目录的 mtime —— 取两者最大值即可。
 */
function newestMtimeSync(dir) {
  let best = 0;
  let st;
  try { st = fs.statSync(dir); } catch (_) { return 0; }
  if (!st.isDirectory()) return 0;
  best = st.mtimeMs;
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return best; }
  for (const e of list) {
    if (!e.isDirectory() || !isDateDir(e.name)) continue;
    try {
      const s = fs.statSync(path.join(dir, e.name));
      if (s.mtimeMs > best) best = s.mtimeMs;
    } catch (_) {}
  }
  return best;
}

const FLAT_NAME_RE = /^(\d{4}-\d{2}-\d{2})_.+\.mp4$/i;

/**
 * 一次性的旧布局迁移：把通道根目录里的旧扁平录像（YYYY-MM-DD_xxx.mp4）
 * 挪进同名日期子目录，与新版布局统一。
 *
 * 为什么值得做：
 *   - 引擎播放（/get 录像取流）和 recordDeleteAfter 自动保留清理都按新
 *     recordPath 模板找文件，留在通道根目录的旧文件它们认不到；
 *   - 挪进日期目录后，旧录像重新能被引擎精确回放与按天过期。
 * 幂等：没有符合条件的文件就是空操作；目标已存在则跳过（绝不覆盖）。
 * 返回 { moved, skipped, pairs: [[fromRel, toRel]] }，fromRel/toRel 相对 videoDir。
 */
async function migrateFlatToDateDirs(cfg) {
  const res = { moved: 0, skipped: 0, pairs: [] };
  if (!cfg || !cfg.videoDir) return res;
  let chDirs = [];
  try {
    chDirs = (await fsp.readdir(cfg.videoDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && /^ch\d+$/.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch (_) { return res; }

  let n = 0;
  for (const ch of chDirs) {
    const dir = path.join(cfg.videoDir, ch);
    let list = [];
    try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of list) {
      if (!e.isFile()) continue;
      const m = FLAT_NAME_RE.exec(e.name);
      if (!m) continue;
      const date = m[1];
      const sub = path.join(dir, date);
      const src = path.join(dir, e.name);
      const dest = path.join(sub, e.name);
      try {
        await fsp.mkdir(sub, { recursive: true });
        try { await fsp.access(dest); res.skipped++; continue; } catch (_) { /* 不存在才挪 */ }
        await fsp.rename(src, dest);
        res.moved++;
        res.pairs.push([ch + '/' + e.name, ch + '/' + date + '/' + e.name]);
      } catch (_) { res.skipped++; }
      if (++n % 200 === 0) await new Promise((r) => setImmediate(r));
    }
  }
  return res;
}

module.exports = {
  DATE_DIR_RE,
  isDateDir,
  normRel,
  absOf,
  listFiles,
  pruneEmptyDateDirs,
  pruneEmptyDateDirsInChannel,
  newestMtimeSync,
  migrateFlatToDateDirs,
};
