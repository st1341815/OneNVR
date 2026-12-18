'use strict';

/**
 * 归档落点：SMB / NFS 挂载目录（fs adapter）。
 *
 * 设计要点（见 docs/plan-archive-offload-final.md §6.2 / §7）：
 *   - 全部异步 fs / 流，不整包进内存（1 MB 分块），进程内存不随录像大小涨；
 *   - 每一次文件操作都套超时（withTimeout）：挂载点卡死时宁可报错交给上层退避，
 *     也不能让 libuv 线程池被半死挂载吃满（默认 4 线程，一占满整站卡）；
 *   - 原子落位：先写 <key>.part → fsync → rename；同 key 已存在且大小一致 = 幂等跳过；
 *   - key 一律相对归档根，任何 `..` / 绝对路径直接拒绝（防穿越）。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const CHUNK = 1 << 20;              // 1 MB：SMB/NFS 上减少 read/write RPC 次数
const OP_TIMEOUT_MS = 15000;        // 单次 read/write/open 超时
const TEST_TIMEOUT_MS = 8000;

function timeoutError(label, ms) {
  const e = new Error('归档存储超时（' + label + ' ' + ms + 'ms）');
  e.code = 'ETIMEDOUT';
  return e;
}

/** 给一个 fs promise 套超时；超时后原 promise 仍可能在后台跑，但调用方立刻解脱 */
function withTimeout(p, ms, label) {
  const t = ms || OP_TIMEOUT_MS;
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timeoutError(label || 'fs', t)), t);
    if (timer.unref) timer.unref();
  });
  return Promise.race([p, guard]).finally(() => { clearTimeout(timer); });
}

/** 归档 key 规整：只允许相对路径，且不能爬出根 */
function safeKey(key) {
  const raw = String(key == null ? '' : key).replace(/\\/g, '/').trim();
  if (!raw || raw.startsWith('/') || raw.includes('\0')) return '';
  const parts = raw.split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '.' || p === '..')) return '';
  return parts.join('/');
}

function resolveKey(fsDir, key) {
  const root = path.resolve(String(fsDir || ''));
  const k = safeKey(key);
  if (!k) throw new Error('归档 key 非法');
  const abs = path.resolve(root, k);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('归档 key 越界');
  return abs;
}

async function ensureParent(abs) {
  await withTimeout(fsp.mkdir(path.dirname(abs), { recursive: true }), OP_TIMEOUT_MS, 'mkdir');
}

async function existsStat(abs) {
  try { return await withTimeout(fsp.stat(abs), OP_TIMEOUT_MS, 'stat'); } catch (_) { return null; }
}

/**
 * 流式拷贝：源文件 → 归档目录内 <key>。
 * 返回 { size, etag, skipped }。已存在且大小一致直接跳过（幂等）。
 */
async function put(fsDir, srcAbs, key) {
  const abs = resolveKey(fsDir, key);
  let srcSt;
  try { srcSt = await withTimeout(fsp.stat(srcAbs), OP_TIMEOUT_MS, 'src stat'); }
  catch (e) { const err = new Error('源文件不可读：' + e.message); err.code = e.code || 'ENOENT'; throw err; }
  if (!srcSt.isFile()) throw new Error('源文件不是普通文件');

  const have = await existsStat(abs);
  if (have && have.isFile() && Number(have.size) === Number(srcSt.size)) {
    return { size: Number(srcSt.size), etag: 'fs:' + srcSt.size, skipped: true };
  }

  await ensureParent(abs);
  const part = abs + '.part';
  let src = null, dst = null, ok = false;
  try {
    src = await withTimeout(fsp.open(srcAbs, 'r'), OP_TIMEOUT_MS, 'open src');
    dst = await withTimeout(fsp.open(part, 'w'), OP_TIMEOUT_MS, 'open dst');
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = 0;
    for (;;) {
      const r = await withTimeout(src.read(buf, 0, CHUNK, pos), OP_TIMEOUT_MS, 'read src');
      if (!r.bytesRead) break;
      let off = 0;
      while (off < r.bytesRead) {
        const w = await withTimeout(dst.write(buf, off, r.bytesRead - off, pos + off), OP_TIMEOUT_MS, 'write dst');
        if (!w.bytesWritten) throw new Error('写入归档失败（0 字节）');
        off += w.bytesWritten;
      }
      pos += r.bytesRead;
    }
    if (pos !== Number(srcSt.size)) throw new Error('拷贝不完整（' + pos + '/' + srcSt.size + '）');
    await withTimeout(dst.sync(), OP_TIMEOUT_MS, 'fsync dst');
    await withTimeout(dst.close(), OP_TIMEOUT_MS, 'close dst'); dst = null;
    await withTimeout(src.close(), OP_TIMEOUT_MS, 'close src'); src = null;
    // 挂载点偶发一次 rename 不成：已有同尺寸目标也算到位（幂等重跑）
    try {
      await withTimeout(fsp.rename(part, abs), OP_TIMEOUT_MS, 'rename');
    } catch (e) {
      const after = await existsStat(abs);
      if (!(after && Number(after.size) === Number(srcSt.size))) throw e;
      try { await fsp.unlink(part); } catch (_) {}
    }
    const chk = await withTimeout(fsp.stat(abs), OP_TIMEOUT_MS, 'verify stat');
    if (!chk.isFile() || Number(chk.size) !== Number(srcSt.size)) {
      throw new Error('归档校验失败：大小 ' + (chk && chk.size) + ' ≠ ' + srcSt.size);
    }
    ok = true;
    return { size: Number(chk.size), etag: 'fs:' + chk.size, skipped: false };
  } finally {
    if (dst) { try { await dst.close(); } catch (_) {} }
    if (src) { try { await src.close(); } catch (_) {} }
    if (!ok) { try { await fsp.unlink(part); } catch (_) {} }
  }
}

/** 小数据写入（索引 JSON 等）：同样 .part → fsync → rename */
async function putBuffer(fsDir, key, buf) {
  const abs = resolveKey(fsDir, key);
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  await ensureParent(abs);
  const part = abs + '.part';
  let fh = null, ok = false;
  try {
    fh = await withTimeout(fsp.open(part, 'w'), OP_TIMEOUT_MS, 'open buf dst');
    let off = 0;
    while (off < data.length) {
      const w = await withTimeout(fh.write(data, off, data.length - off, off), OP_TIMEOUT_MS, 'write buf');
      if (!w.bytesWritten) throw new Error('写入归档失败（0 字节）');
      off += w.bytesWritten;
    }
    await withTimeout(fh.sync(), OP_TIMEOUT_MS, 'fsync buf');
    await withTimeout(fh.close(), OP_TIMEOUT_MS, 'close buf'); fh = null;
    await withTimeout(fsp.rename(part, abs), OP_TIMEOUT_MS, 'rename buf');
    ok = true;
    return { size: data.length };
  } finally {
    if (fh) { try { await fh.close(); } catch (_) {} }
    if (!ok) { try { await fsp.unlink(part); } catch (_) {} }
  }
}

/** 读一小段（索引 / moof）：pos 起 len 字节，超时抛错；越界返回实际读到的短 Buffer */
async function readSmall(fsDir, key, pos, len) {
  const abs = resolveKey(fsDir, key);
  const want = Math.max(0, Number(len) || 0);
  const start = Math.max(0, Number(pos) || 0);
  if (!want) return Buffer.alloc(0);
  const fh = await withTimeout(fsp.open(abs, 'r'), OP_TIMEOUT_MS, 'open read');
  try {
    const buf = Buffer.allocUnsafe(want);
    let got = 0;
    while (got < want) {
      const r = await withTimeout(fh.read(buf, got, want - got, start + got), OP_TIMEOUT_MS, 'read');
      if (!r.bytesRead) break;
      got += r.bytesRead;
    }
    return got === want ? buf : buf.subarray(0, got);
  } finally {
    try { await fh.close(); } catch (_) {}
  }
}

async function head(fsDir, key) {
  const abs = resolveKey(fsDir, key);
  const st = await withTimeout(fsp.stat(abs), OP_TIMEOUT_MS, 'head');
  if (!st.isFile()) throw new Error('不是普通文件');
  return { size: Number(st.size), mtimeMs: st.mtimeMs };
}

/**
 * 顺序读流：返回 Readable（高水位 1 MB），end 为排他终点（可省略 = 到文件尾）。
 * 先异步 open 拿到 fd 再交给 createReadStream —— open 本身带超时，卡死能在打开阶段报错。
 */
async function getRange(fsDir, key, start, end) {
  const abs = resolveKey(fsDir, key);
  const s = Math.max(0, Number(start) || 0);
  const e = (end === undefined || end === null) ? undefined : Math.max(0, Number(end) - 1);
  const fh = await withTimeout(fsp.open(abs, 'r'), OP_TIMEOUT_MS, 'open stream');
  const opt = { autoClose: true, highWaterMark: CHUNK, start: s };
  if (e !== undefined) opt.end = e;
  try {
    // 【2.1.18】用 FileHandle 自己建流。旧写法 `fs.createReadStream(abs, { fd: fh.fd, autoClose:true })`
    // 会让 fd 被关两次：流结束关一次，FileHandle 对象被 GC 时又 try close 一次 →
    // 「EBADF: Closing file descriptor N on garbage collection failed」（自检里 1/4 概率炸）。
    return fh.createReadStream(opt);
  } catch (err) {
    try { await fh.close(); } catch (_) {}
    throw err;
  }
}

async function del(fsDir, key) {
  const abs = resolveKey(fsDir, key);
  try { await withTimeout(fsp.unlink(abs), OP_TIMEOUT_MS, 'unlink'); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

/** 目录可写探测：写 → fsync → rename → 读回 → 删（不留在归档里） */
async function test(fsDir) {
  const dir = String(fsDir || '').trim();
  if (!dir || !path.isAbsolute(dir)) return { ok: false, error: '归档目录需为绝对路径' };
  const token = process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const a = path.join(dir, '.nvr-archive-test-' + token + '.part');
  const b = path.join(dir, '.nvr-archive-test-' + token + '.done');
  let ok = false;
  try {
    const st = await withTimeout(fsp.stat(dir), TEST_TIMEOUT_MS, 'stat dir');
    if (!st.isDirectory()) return { ok: false, error: '归档目录不是目录' };
    const payload = Buffer.from('onenvr archive test ' + token, 'utf8');
    const fh = await withTimeout(fsp.open(a, 'w'), TEST_TIMEOUT_MS, 'open');
    try {
      await withTimeout(fh.write(payload, 0, payload.length, 0), TEST_TIMEOUT_MS, 'write');
      await withTimeout(fh.sync(), TEST_TIMEOUT_MS, 'fsync');
    } finally { try { await fh.close(); } catch (_) {} }
    await withTimeout(fsp.rename(a, b), TEST_TIMEOUT_MS, 'rename');
    const back = await withTimeout(fsp.readFile(b), TEST_TIMEOUT_MS, 'read');
    if (!back.equals(payload)) return { ok: false, error: '读回内容不一致' };
    ok = true;
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.code === 'EACCES' || e.code === 'EPERM'
      ? '目录不可写（请检查共享权限 / 挂载参数 uid,gid）' : (e.message || String(e)) };
  } finally {
    if (!ok) { try { await fsp.unlink(a); } catch (_) {} }
    try { await fsp.unlink(b); } catch (_) {}
  }
}

/** 把归档对象流式拉到本地临时文件（裁剪 / 缓存用），校验大小 */
async function copyToFile(fsDir, key, destAbs) {
  const srcAbs = resolveKey(fsDir, key);
  const st = await withTimeout(fsp.stat(srcAbs), OP_TIMEOUT_MS, 'src stat');
  if (!st.isFile()) throw new Error('归档对象不存在');
  await withTimeout(fsp.mkdir(path.dirname(destAbs), { recursive: true }), OP_TIMEOUT_MS, 'mkdir');
  let src = null, dst = null, ok = false;
  try {
    src = await withTimeout(fsp.open(srcAbs, 'r'), OP_TIMEOUT_MS, 'open src');
    dst = await withTimeout(fsp.open(destAbs, 'w'), OP_TIMEOUT_MS, 'open dst');
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = 0;
    for (;;) {
      const r = await withTimeout(src.read(buf, 0, CHUNK, pos), OP_TIMEOUT_MS, 'read');
      if (!r.bytesRead) break;
      let off = 0;
      while (off < r.bytesRead) {
        const w = await withTimeout(dst.write(buf, off, r.bytesRead - off, pos + off), OP_TIMEOUT_MS, 'write');
        if (!w.bytesWritten) throw new Error('写入临时文件失败');
        off += w.bytesWritten;
      }
      pos += r.bytesRead;
    }
    await withTimeout(dst.close(), OP_TIMEOUT_MS, 'close dst'); dst = null;
    await withTimeout(src.close(), OP_TIMEOUT_MS, 'close src'); src = null;
    if (pos !== Number(st.size)) throw new Error('归档对象读取不完整（' + pos + '/' + st.size + '）');
    ok = true;
    return { size: pos };
  } finally {
    if (dst) { try { await dst.close(); } catch (_) {} }
    if (src) { try { await src.close(); } catch (_) {} }
    if (!ok) { try { await fsp.unlink(destAbs); } catch (_) {} }
  }
}

/** 给 recordingIndex.streamIndexed 用的数据源：把「归档目录 + key」伪装成本地文件 */
function makeSource(fsDir, key) {
  return {
    kind: 'archive',
    readRange(start, end) { return readSmall(fsDir, key, start, end - start); },
    createStream(start, end) { return getRange(fsDir, key, start, end); },
    close() {},
  };
}

module.exports = {
  CHUNK, OP_TIMEOUT_MS,
  safeKey, resolveKey, withTimeout,
  put, putBuffer, readSmall, head, getRange, del, test, copyToFile, makeSource,
};
