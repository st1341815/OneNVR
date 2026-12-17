'use strict';

/**
 * 从 mp4 文件里读真实时长。
 *
 * 为什么要读文件而不是估算：
 *   索引原先按「大小 ÷ 2Mbps」猜时长。实测一段 640x360 的录像实际 13.35 秒，
 *   按 2Mbps 算出来只有 2.19 秒 —— 差 6 倍。摄像机码率千差万别，
 *   这种估算会让时间轴、回放定位、磁盘清理的排序全部失真。
 *
 * 做法：只读 box 头做 seek，不整文件加载。
 *   - 普通 mp4：mvhd 的 timescale + duration
 *   - 分片 mp4（fragmented）：mvhd 常为 0，退回 moov/mvex/mehd 的 fragment_duration
 *   - 正在录制中的段还没有 moov（MediaMTX 先写 mdat 再写 moov），返回 null 交给调用方兜底
 */

const fs = require('fs');
const fsp = fs.promises;

const MAX_MOOV_READ = 64 * 1024;  // mvhd/mehd 都在 moov 开头，读这么多足够

function parseMvhd(buf, start, end) {
  // buf[start..end) 是 moov 的 payload
  let p = start;
  let mvhdTs = 0;   // mehd.fragment_duration 的单位是 mvhd.timescale，先记下来
  while (p + 8 <= end) {
    const size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    const head = size === 1 ? 16 : 8;
    let boxSize = size;
    if (size === 1) boxSize = Number(buf.readBigUInt64BE(p + 8));
    else if (size === 0) boxSize = end - p;
    if (boxSize < head || p + boxSize > end) break;

    if (type === 'mvhd') {
      const v = buf[p + 8];
      const ts = v === 1 ? buf.readUInt32BE(p + 28) : buf.readUInt32BE(p + 20);
      const du = v === 1 ? Number(buf.readBigUInt64BE(p + 32)) : buf.readUInt32BE(p + 24);
      if (ts > 0) mvhdTs = ts;
      // 0xFFFFFFFF 是「时长未知」的占位，分片 mp4 常见
      if (ts > 0 && du > 0 && du !== 0xFFFFFFFF) return du / ts;
    }

    if (type === 'mvex') {
      // 分片 mp4：mehd 里的 fragment_duration 才是总时长
      let q = p + head;
      const qEnd = p + boxSize;
      while (q + 8 <= qEnd) {
        const s2 = buf.readUInt32BE(q);
        const t2 = buf.toString('latin1', q + 4, q + 8);
        if (t2 === 'mehd' && s2 >= 12) {
          const v2 = buf[q + 8];
          const fd = v2 === 1 ? Number(buf.readBigUInt64BE(q + 12)) : buf.readUInt32BE(q + 12);
          if (fd > 0 && fd !== 0xFFFFFFFF && mvhdTs > 0) return fd / mvhdTs;
        }
        if (!s2) break;
        q += s2;
      }
    }

    p += boxSize;
  }
  return null;
}

/** 返回时长（秒，浮点）；解析不出来返回 null */
async function durationSec(filePath) {
  let fh = null;
  try {
    fh = await fsp.open(filePath, 'r');
    const st = await fh.stat();
    const total = st.size;
    if (total < 1024) return null;

    // 逐个 box 跳过，直到 moov。只读每个 box 的 16 字节头。
    let off = 0;
    const headBuf = Buffer.alloc(16);
    while (off + 8 <= total) {
      const { bytesRead } = await fh.read(headBuf, 0, 16, off);
      if (bytesRead < 8) return null;
      let size = headBuf.readUInt32BE(0);
      const type = headBuf.toString('latin1', 4, 8);
      let head = 8;
      if (size === 1) {
        if (bytesRead < 16) return null;
        size = Number(headBuf.readBigUInt64BE(8));
        head = 16;
      } else if (size === 0) {
        size = total - off;  // 一直延伸到文件尾
      }
      if (size < head || off + size > total) return null;

      if (type === 'moov') {
        const want = Math.min(size, MAX_MOOV_READ);
        const moovBuf = Buffer.alloc(want);
        const r2 = await fh.read(moovBuf, 0, want, off);
        if (r2.bytesRead < 16) return null;
        const ratio = parseMvhd(moovBuf, head, r2.bytesRead);
        return ratio && ratio > 0 ? ratio : null;
      }
      off += size;
    }
    return null;
  } catch (_) {
    return null;
  } finally {
    if (fh) { try { await fh.close(); } catch (_) {} }
  }
}

module.exports = { durationSec };
