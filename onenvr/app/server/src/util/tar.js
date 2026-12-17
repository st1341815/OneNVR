'use strict';

/**
 * 极简 tar（ustar）读写 —— 只为备份服务，零依赖。
 *
 * 只支持普通文件（typeflag '0'），不支持目录项/符号链接/长文件名扩展（GNU 'L'）。
 * 文件名超过 100 字节时按 POSIX ustar 的 prefix 字段切（备份里的路径都很短，够用）。
 */

function octal(n, len) {
  // len 含结尾的 NUL
  return (Number(n) >>> 0).toString(8).padStart(len - 1, '0').slice(-(len - 1)) + '\0';
}

function octalSize(n, len) {
  return Math.max(0, Number(n) || 0).toString(8).padStart(len - 1, '0').slice(-(len - 1)) + '\0';
}

function splitName(name) {
  const clean = String(name || '').replace(/^\/+/, '').replace(/\\/g, '/');
  if (Buffer.byteLength(clean) <= 100) return { name: clean, prefix: '' };
  // 从后往前找一个 '/'，让后半段 ≤ 100 字节、前半段 ≤ 155 字节
  const parts = clean.split('/');
  for (let i = parts.length - 1; i > 0; i--) {
    const base = parts.slice(i).join('/');
    const pre = parts.slice(0, i).join('/');
    if (Buffer.byteLength(base) <= 100 && Buffer.byteLength(pre) <= 155) return { name: base, prefix: pre };
  }
  return { name: clean.slice(-100), prefix: '' };
}

function header(entry) {
  const b = Buffer.alloc(512);
  const { name, prefix } = splitName(entry.name);
  const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
  const size = data.length;
  b.write(name, 0, 100, 'utf8');
  b.write(octal(entry.mode || 0o644, 8), 100, 8, 'ascii');
  b.write(octal(0, 8), 108, 8, 'ascii');
  b.write(octal(0, 8), 116, 8, 'ascii');
  b.write(octalSize(size, 12), 124, 12, 'ascii');
  b.write(octalSize(Math.floor((entry.mtime || Date.now()) / 1000), 12), 136, 12, 'ascii');
  b.write('        ', 148, 8, 'ascii');       // 校验和占位 = 8 个空格
  b.write('0', 156, 1, 'ascii');              // 普通文件
  b.write('ustar', 257, 5, 'ascii');
  b.write('00', 263, 2, 'ascii');
  if (prefix) b.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += b[i];
  b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return { block: b, data };
}

/** entries: [{name, data(Buffer|string), mtime?(ms), mode?}] → Buffer */
function create(entries) {
  const chunks = [];
  for (const e of (entries || [])) {
    const { block, data } = header(e);
    chunks.push(block, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

function parseOctal(buf, off, len) {
  const s = buf.toString('ascii', off, off + len).replace(/\0.*$/, '').trim();
  if (!s) return 0;
  const n = parseInt(s, 8);
  return Number.isFinite(n) ? n : 0;
}

/** 解析 tar → [{name, data}]；遇非 0/NUL 类型（目录项等）跳过 */
function extract(buf) {
  const out = [];
  let off = 0;
  const zero = Buffer.alloc(512);
  while (off + 512 <= buf.length) {
    const head = buf.subarray(off, off + 512);
    if (head.equals(zero)) break;
    const name = head.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const prefix = head.toString('utf8', 345, 500).replace(/\0.*$/, '');
    const size = parseOctal(head, 124, 12);
    const type = String.fromCharCode(head[156]);
    off += 512;
    const data = buf.subarray(off, off + size);
    off += Math.ceil(size / 512) * 512;
    if (type !== '0' && type !== '\0') continue;
    const full = prefix ? (prefix + '/' + name) : name;
    if (!full || full.includes('..')) continue;
    out.push({ name: full, data: Buffer.from(data) });
  }
  return out;
}

module.exports = { create, extract };
