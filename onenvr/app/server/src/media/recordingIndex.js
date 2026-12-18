'use strict';

/**
 * 录像 fMP4 位置索引 + 精确落点虚拟流（0.3.43）。
 *
 * 背景：MediaMTX 的录像文件是「ftyp+moov 初始化头 + 一串 moof/mdat 分片」。
 * 它不带 sidx 之类的检索索引，所以：
 *   - 直接把文件丢给 <video>（Range seek）：浏览器只能从头顺序扫 moof，
 *     落点越靠后越卡 —— 0.3.40 的失败方案。
 *   - 走引擎 playback /get：服务端能把落点切准，但每次请求都要把整段录像
 *     重新封装成 fMP4 并全速推给浏览器 —— 换段/拖动时 CPU 尖峰（现状）。
 *
 * 本模块走第三条路：给文件建一个很小的「目录」（每个 moof 的时间戳 + 字节偏移），
 * 播放时直接把「初始化头 + 从落点那个 moof 起的所有原始字节」拼成一条流。
 * 引擎完全不参与，没有重封装，CPU 只剩磁盘顺序读；落点是二分查找，秒到。
 *
 * 两个关键细节：
 *   1. 索引只读每个顶层 box 的 8 字节头，mdat 的数据体直接跳过（不读、不解码）。
 *      一个 30 分钟、1800 个分片的文件只需约 3600 次 8 字节读 + 1800 次 moof 读。
 *   2. 拼流时把每个 moof 里的 tfdt（baseMediaDecodeTime）统一减掉「落点片段的时间戳」，
 *      让流的时间轴从 0 开始 —— 与引擎 /get 的行为一致，前端位置数学（pbFrom）
 *      不用改。mdat 里的编码数据一个字节都不动。
 *
 * 索引按文件持久化在 dataDir/rec-index/，签名 = 大小 + mtime；文件还在写时
 * （mtime 很近）不建索引，交给引擎处理正在录制的段。任何结构异常一律返回 null，
 * 由调用方回退到引擎 /get，绝不把坏流推给播放器。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const MEM = new Map();       // abs -> { sig, idx }（有界 LRU，避免长期运行内存增长）
const MEM_MAX = 128;
const BUILDING = new Map();  // abs -> Promise（同一文件并发请求只建一次）
const MAX_MOOF = 256 * 1024;
const MAX_BOXES = 500000;
const WRITING_MS = 120 * 1000;
const INDEX_VER = 4;   // 3：tfdt 按轨道号对齐；4：允许前导纯音频碎块（只保留含主轨的碎块）

function sigOf(st) { return st.size + ':' + Math.round(st.mtimeMs); }

function memo(abs, sig, idx) {
  MEM.delete(abs);                    // 重新插入 = 最近使用
  MEM.set(abs, { sig, idx });
  while (MEM.size > MEM_MAX) MEM.delete(MEM.keys().next().value);
}

function sidecar(cfg, abs) {
  if (!cfg || !cfg.dataDir) return null;   // 测试/裁剪环境可能没有数据目录
  const h = crypto.createHash('md5').update(abs).digest('hex').slice(0, 24);
  return path.join(cfg.dataDir, 'rec-index', h + '.json');
}

/* ---------- box 解析（只认结构，不碰媒体数据） ---------- */

/** 扫描顶层 box：每个只读 8/16 字节头，mdat 数据体按 size 跳过 */
async function scanTopBoxes(fh, fileSize) {
  const boxes = [];
  const head = Buffer.alloc(16);
  let pos = 0;
  while (pos + 8 <= fileSize && boxes.length < MAX_BOXES) {
    const { bytesRead } = await fh.read(head, 0, 8, pos);
    if (bytesRead < 8) break;
    let size = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    let hdr = 8;
    if (size === 1) {
      const r = await fh.read(head, 8, 8, pos + 8);
      if (r.bytesRead < 8) break;
      size = Number(head.readBigUInt64BE(8));
      hdr = 16;
    } else if (size === 0) {
      size = fileSize - pos;
    }
    if (!Number.isFinite(size) || size < hdr || pos + size > fileSize) break;
    boxes.push({ type, start: pos, end: pos + size, hdr });
    pos += size;
  }
  return boxes;
}

/** 在一段已读入内存的 buf 里遍历子 box，返回带【文件绝对偏移】的列表 */
function walk(buf, base, start, end) {
  const out = [];
  let pos = start;
  while (pos + 8 <= end) {
    const o = pos - base;
    if (o < 0 || o + 8 > buf.length) break;
    let size = buf.readUInt32BE(o);
    const type = buf.toString('latin1', o + 4, o + 8);
    let hdr = 8;
    if (size === 1) {
      if (o + 16 > buf.length) break;
      size = Number(buf.readBigUInt64BE(o + 8));
      hdr = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (!Number.isFinite(size) || size < hdr || pos + size > end) break;
    out.push({ type, start: pos, end: pos + size, hdr });
    pos += size;
  }
  return out;
}

async function readRange(fh, start, end) {
  const len = end - start;
  if (len <= 0 || len > MAX_MOOF * 4) return null;
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, start);
  return bytesRead === len ? buf : null;
}

/**
 * moov -> 每个 trak 的身份：{ tid(tkhd 轨道号), timescale(mdhd), hdlr(视频/音频) }。
 *
 * 【2.1.6】必须有轨道号：MediaMTX 写出的 fMP4 是「一视频 + 一音频」两条轨，
 * 每个 moof 里两个 traf（各自一个 tfdt），而且**哪个 traf 在前并不固定**
 * （实测 2026-12-17 的段里同一文件相邻 moof 会交替）。旧实现只看 timescale、
 * 按数组下标取 tf[0]，于是拿音频的 tfdt 当视频时间轴、并仍按视频 90000 换算，
 * 结果 ms 非单调 → buildIndex 直接判死返回 null → 所有回放都退回引擎重封装。
 * 现在：轨道身份只认 tfhd/tkhd 的 track_ID，主轨优先 hdlr=vide 的那条。
 */
function tracksOf(moovBuf, base, hdr) {
  const out = [];
  const outer = walk(moovBuf, base, base + hdr, base + moovBuf.length);
  for (const trak of outer.filter((b) => b.type === 'trak')) {
    const mid = walk(moovBuf, base, trak.start + trak.hdr, trak.end);
    const tkhd = mid.find((b) => b.type === 'tkhd');
    if (!tkhd) continue;
    const tp = tkhd.start + tkhd.hdr - base;
    if (tp + 4 > moovBuf.length) continue;
    const tver = moovBuf[tp];
    const tAt = tp + 4 + (tver === 1 ? 16 : 8);   // 跳过 creation/modification
    if (tAt + 4 > moovBuf.length) continue;
    const tid = moovBuf.readUInt32BE(tAt);
    const mdia = mid.find((b) => b.type === 'mdia');
    if (!mdia) continue;
    const inner = walk(moovBuf, base, mdia.start + mdia.hdr, mdia.end);
    const mdhd = inner.find((b) => b.type === 'mdhd');
    if (!mdhd) continue;
    const p = mdhd.start + mdhd.hdr - base;
    if (p + 24 > moovBuf.length) continue;
    const ver = moovBuf[p];
    const at = p + 4 + (ver === 1 ? 16 : 8);
    if (at + 4 > moovBuf.length) continue;
    const timescale = moovBuf.readUInt32BE(at);
    if (!(timescale > 0)) continue;
    const h = inner.find((b) => b.type === 'hdlr');
    let kind = '';
    if (h) {
      const hp = h.start + h.hdr - base + 8;   // version/flags(4) + pre_defined(4)
      if (hp + 4 <= moovBuf.length) kind = moovBuf.toString('latin1', hp, hp + 4);
    }
    out.push({ tid, timescale, kind });
  }
  return out;
}

/** 主轨（时间轴基准）：有 hdlr=vide 就取它，否则取第一轨 */
function mainTrackOf(tracks) {
  return tracks.find((t) => t.kind === 'vide') || tracks[0] || null;
}

/** 兼容旧导出：主轨的 timescale */
function timescaleOf(moovBuf, base, hdr) {
  const m = mainTrackOf(tracksOf(moovBuf, base, hdr));
  return m ? m.timescale : 0;
}

/** moof -> mfhd.sequenceNumber 的字段位置（拼流后要从 1 重新编号） */
function seqNoOffset(moofBuf, base, hdr) {
  const outer = walk(moofBuf, base, base + hdr, base + moofBuf.length);
  const mfhd = outer.find((b) => b.type === 'mfhd');
  if (!mfhd) return null;
  const at = mfhd.start + mfhd.hdr + 4 - base;   // fullbox 头 4 字节
  if (at < 0 || at + 4 > moofBuf.length) return null;
  return at + base;
}

/**
 * moof -> 每个 traf 的 tfdt 字段（带所属轨道号）。
 *
 * 【2.1.6】轨道号来自同一 traf 里的 tfhd.track_ID；不再假设「tf[0] 就是视频」
 * ——多轨 fMP4 的 traf 先后顺序由封装器决定，同一文件内也会变。
 */
function tfdtOf(moofBuf, base, hdr) {
  const out = [];
  const outer = walk(moofBuf, base, base + hdr, base + moofBuf.length);
  for (const traf of outer.filter((b) => b.type === 'traf')) {
    const kids = walk(moofBuf, base, traf.start + traf.hdr, traf.end);
    const tfhd = kids.find((b) => b.type === 'tfhd');
    if (!tfhd) return null;
    const tp = tfhd.start + tfhd.hdr - base + 4;   // fullbox 4 字节之后 = track_ID
    if (tp < 0 || tp + 4 > moofBuf.length) return null;
    const tid = moofBuf.readUInt32BE(tp);
    for (const tfdt of kids.filter((b) => b.type === 'tfdt')) {
      const p = tfdt.start + tfdt.hdr - base;
      if (p + 8 > moofBuf.length) return null;
      const ver = moofBuf[p];
      const at = p + 4;
      let dts;
      if (ver === 0) {
        if (at + 4 > moofBuf.length) return null;
        dts = moofBuf.readUInt32BE(at);
      } else if (ver === 1) {
        if (at + 8 > moofBuf.length) return null;
        const big = moofBuf.readBigUInt64BE(at);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
        dts = Number(big);
      } else {
        return null;
      }
      out.push({ tid, off: at + base, ver, dts });   // 绝对文件偏移（拼流时相对 moof 起点换算）
    }
  }
  return out.length ? out : null;
}

/* ---------- 索引构建 / 缓存 / 持久化 ---------- */

async function buildIndex(abs, st) {
  const fh = await fsp.open(abs, 'r');
  try {
    const boxes = await scanTopBoxes(fh, st.size);
    const moov = boxes.find((b) => b.type === 'moov');
    const moofAt = boxes.map((b, i) => (b.type === 'moof' ? i : -1)).filter((i) => i >= 0);
    if (!moov || moofAt.length < 2) return null;

    const moovBuf = await readRange(fh, moov.start, moov.end);
    if (!moovBuf) return null;
    const tracks = tracksOf(moovBuf, moov.start, moov.hdr);
    const mainTrack = mainTrackOf(tracks);
    if (!mainTrack) return null;
    const mainTid = mainTrack.tid;
    const timescale = mainTrack.timescale;
    if (!(timescale > 0) || !mainTid) return null;

    // 初始化头：ftyp / moov / free 等（sidx/ssix 描述的是原文件布局，拼流后失效，排除）
    const header = boxes.slice(0, moofAt[0])
      .filter((b) => b.type !== 'sidx' && b.type !== 'ssix')
      .map((b) => [b.start, b.end]);
    if (!header.some(([s, e]) => s <= moov.start && e >= moov.end)) return null;

    const frags = [];
    for (let k = 0; k < moofAt.length; k++) {
      const b = boxes[moofAt[k]];
      if (b.end - b.start > MAX_MOOF) return null;
      const end = k + 1 < moofAt.length ? boxes[moofAt[k + 1]].start : st.size;
      if (end <= b.end) return null;
      const buf = await readRange(fh, b.start, b.end);
      if (!buf) return null;
      const tf = tfdtOf(buf, b.start, b.hdr);
      const seq = seqNoOffset(buf, b.start, b.hdr);
      if (!tf || seq === null) return null;
      frags.push({ s: b.start, m: b.end, e: end, seq, tf });
    }

    // 时间轴只跟主轨（视频）。
    //
    // 【2.1.19】此前这里要求「每个 moof 都必须有主轨的 tfdt」，缺一个就整体返回 null。
    // 后果极重：MediaMTX 每段录像开头会先写若干**纯音频**碎块（只有 tid=2 的 traf），
    // 视频轨的第一个碎块出现在第 9 个（实测 2026-12-18 14:29 ch03 事件段：
    // moof 顺序 = 9 个音频-only，之后才是 1+2 交错；58/64 个碎块带视频）。
    // 于是「事件录像」这种刚触发、时间戳对齐点特殊的段，索引一律建不出来 →
    // 回放退回 MediaMTX 的 **record playback** 接口，而该接口在这类段上
    // 只吐音频/极小数据 → 用户看到「回放画面是静止的 / 没有画面」。
    // 现在：允许前面缺视频轨，只保留含主轨的碎块（音频-only 碎块直接丢掉，
    // 它们的数据与视频碎块对应的同一时间段重复，丢掉不影响画面）。
    const mainDts = [];
    const keep = [];
    for (let i = 0; i < frags.length; i++) {
      const m = frags[i].tf.find((t) => t.tid === mainTid);
      if (!m) continue;            // 纯音频碎块：跳过，不参与时间轴
      keep.push(frags[i]);
      mainDts.push(m.dts);
    }
    if (keep.length < 2) return null;
    for (let i = 0; i < keep.length; i++) {
      keep[i].ms = Math.round((mainDts[i] - mainDts[0]) * 1000 / timescale);
    }
    if (keep.some((f, i) => i && f.ms < keep[i - 1].ms)) return null;
    const fragsOut = keep;

    return {
      v: INDEX_VER, sig: sigOf(st), timescale,
      file: abs,   // 侧车清理时用来判断原录像是否还在
      fileSize: Number(st.size) || 0,
      skipped: frags.length - fragsOut.length,   // >0 = 有纯音频碎块被跳过，回放要先对齐
      bad: 0,      // 运行时探测：1 = ffmpeg 读不了原文件（见 playback.js markBad）
      header, frags: fragsOut,
      durMs: fragsOut[fragsOut.length - 1].ms + 1000,
    };
  } finally {
    await fh.close();
  }
}

function validBody(idx) {
  return !!idx && idx.v === INDEX_VER &&
    Array.isArray(idx.header) && idx.header.length > 0 &&
    Array.isArray(idx.frags) && idx.frags.length >= 2 &&
    idx.frags.every((f) => Number.isFinite(f.s) && Number.isFinite(f.m) &&
      Number.isFinite(f.e) && Number.isFinite(f.seq) &&
      f.e > f.m && f.m > f.s && Array.isArray(f.tf) && f.tf.length &&
      f.tf.every((t) => Number.isFinite(t.tid) && t.tid > 0 &&
        Number.isFinite(t.off) && Number.isFinite(t.dts) &&
        (t.ver === 0 || t.ver === 1)));
}

function valid(idx, sig) {
  return validBody(idx) && idx.sig === sig;
}

/** 取索引：内存 -> 磁盘侧车 -> 现场构建（同文件并发去重）。结构不合规返回 null */
async function getIndex(cfg, abs, st) {
  if (!st || !st.isFile() || st.size < 64) return null;
  if (Date.now() - st.mtimeMs < WRITING_MS) return null;   // 还在录的段交给引擎
  const sig = sigOf(st);
  const hit = MEM.get(abs);
  if (hit && hit.sig === sig && valid(hit.idx, sig)) return hit.idx;

  if (BUILDING.has(abs)) return BUILDING.get(abs);
  const job = (async () => {
    const side = sidecar(cfg, abs);
    if (side) {
      try {
        const raw = JSON.parse(await fsp.readFile(side, 'utf8'));
        if (valid(raw, sig)) { memo(abs, sig, raw); return raw; }
      } catch (_) {}
    }

    let idx = null;
    try { idx = await buildIndex(abs, st); } catch (_) {}
    if (!valid(idx, sig)) return null;
    memo(abs, sig, idx);
    if (side) {
      try {
        await fsp.mkdir(path.dirname(side), { recursive: true });
        await fsp.writeFile(side, JSON.stringify(idx));
      } catch (_) {}   // 侧车写不了不影响内存索引
    }
    return idx;
  })().finally(() => BUILDING.delete(abs));
  BUILDING.set(abs, job);
  return job;
}

/**
 * 归档段的索引：随对象存在 <key>.idx.json；本地只留一份 LRU 缓存
 * （dataDir/rec-cache/idx/，不进 rec-index 的孤儿清理范围）。
 * 签名用归档对象大小（本地 mtime 归档后不可得），结构不合格返回 null。
 */
function arcCachePath(cfg, key) {
  if (!cfg || !cfg.dataDir) return null;
  const h = crypto.createHash('md5').update(String(key)).digest('hex').slice(0, 24);
  return path.join(cfg.dataDir, 'rec-cache', 'idx', h + '.json');
}

async function getArchiveIndex(cfg, fsDir, key, size) {
  if (!key) return null;
  const sig = 's:' + size;
  const ck = 'arc:' + key;
  const hit = MEM.get(ck);
  if (hit && hit.sig === sig && validBody(hit.idx)) return hit.idx;
  const cp = arcCachePath(cfg, key);
  if (cp) {
    try {
      const raw = JSON.parse(await fsp.readFile(cp, 'utf8'));
      if (validBody(raw) && Number(raw.archiveSize) === Number(size)) { memo(ck, sig, raw); return raw; }
    } catch (_) {}
  }
  try {
    const archiveFs = require('../util/archiveFs');
    const buf = await archiveFs.readSmall(fsDir, key + '.idx.json', 0, 4 * 1024 * 1024);
    if (buf && buf.length) {
      const raw = JSON.parse(buf.toString('utf8'));
      if (validBody(raw)) {
        raw.archiveSize = Number(size) || raw.archiveSize || 0;
        memo(ck, sig, raw);
        if (cp) {
          try {
            await fsp.mkdir(path.dirname(cp), { recursive: true });
            await fsp.writeFile(cp, JSON.stringify(raw));
          } catch (_) {}
        }
        return raw;
      }
    }
  } catch (_) {}
  return null;
}

function forgetArchive(cfg, key) {
  MEM.delete('arc:' + key);
  const cp = arcCachePath(cfg, key);
  if (cp) fsp.unlink(cp).catch(() => {});
}

/**
 * 【2.1.6】普通 mp4（ftyp + moov + mdat，没有 moof 分片）。
 *
 * 旧 wangluonvr 时期录的存量文件（占绝大多数）是这种结构：MediaMTX 的
 * playback 只认自己写的 fMP4，对它只会白扫一遍录像目录再报
 * `no recording segments found`（实测每次 0.45 秒）。认出来就直接走本地
 * 直读 serveFile，别再请引擎。
 *
 * 只认「有 moov 且一个 moof 都没有」——结构看不懂的、可能还在写的，
 * 一律返回 false 保留原来的回退链路。
 */
async function isProgressive(abs, st) {
  if (!st || !st.isFile() || st.size < 64) return false;
  let fh;
  try { fh = await fsp.open(abs, 'r'); } catch (_) { return false; }
  try {
    const boxes = await scanTopBoxes(fh, st.size);
    if (!boxes.some((b) => b.type === 'moov')) return false;
    return !boxes.some((b) => b.type === 'moof');
  } catch (_) {
    return false;
  } finally {
    try { await fh.close(); } catch (_) {}
  }
}

/** 二分查找落点分片（最后一个 <= fromMs），越界返回 null 让调用方回退引擎 */
function fragmentAt(idx, fromMs) {
  const frags = idx.frags;
  if (fromMs > idx.durMs + 2000) return -1;
  let lo = 0, hi = frags.length - 1, at = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (frags[mid].ms <= fromMs) { at = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return at;
}

/* ---------- 虚拟流：文件头 + 精确落点起的原始字节 ---------- */

function waitDrain(res) {
  return new Promise((resolve) => {
    if (res.destroyed || res.writableEnded) return resolve(false);
    const done = (v) => { res.removeListener('drain', ok); res.removeListener('close', bye); resolve(v); };
    const ok = () => done(true);
    const bye = () => done(false);
    res.once('drain', ok);
    res.once('close', bye);
  });
}

async function put(res, buf) {
  if (res.destroyed || res.writableEnded) return false;
  if (res.write(buf)) return true;
  return waitDrain(res);
}

/**
 * 把虚拟流写进 HTTP 响应。
 * fromMs / durationSec 都是「相对本段开头」；durationSec<=0 表示推到文件尾。
 * 返回 false = 没写出任何响应（调用方可安全回退引擎）；true = 响应已接管。
 */
async function streamIndexed(res, src, idx, fromMs, durationSec) {
  const at = fragmentAt(idx, fromMs);
  if (at < 0) return false;
  const endMs = durationSec > 0 ? fromMs + durationSec * 1000 : Infinity;
  // 每条轨各自的归零基准（按 track_ID）：落点片段里该轨的 tfdt；
  // 落点片段缺某条轨时才往后找第一次出现的位置（多轨 fMP4 里几乎不会发生）
  const baseOf = new Map();
  for (const t of idx.frags[at].tf) if (!baseOf.has(t.tid)) baseOf.set(t.tid, t.dts);
  if (baseOf.size < 2) {
    for (let i = at + 1; i < idx.frags.length && baseOf.size < 8; i++) {
      for (const t of idx.frags[i].tf) if (!baseOf.has(t.tid)) baseOf.set(t.tid, t.dts);
    }
  }

  // 数据源：字符串 = 本地文件路径（原路径，字节级不变）；
  // 对象 = 归档 source（{ readRange(s,e), createStream(s,e) }，见 util/archiveFs.makeSource）
  const isObj = !!src && typeof src === 'object';
  let fh = null;
  if (!isObj) {
    try { fh = await fsp.open(src, 'r'); } catch (_) { return false; }
  }
  const readAt = async (s, e) => {
    if (!isObj) return readRange(fh, s, e);
    try {
      const b = await src.readRange(s, e);
      return b && b.length === e - s ? b : null;
    } catch (_) { return null; }
  };

  let started = false;
  try {
    // 结构全部预检通过后才 writeHead；此后出错只能收尾，不能回退
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Cache-Control': 'private, max-age=300',
      // 刻意不声明 Accept-Ranges：这是按落点即时拼出来的流，与引擎 /get 一致
    });
    started = true;

    for (const [s, e] of idx.header) {
      const b = await readAt(s, e);
      if (!b || !(await put(res, b))) { res.end(); return true; }
    }

    for (let i = at; i < idx.frags.length; i++) {
      if (res.destroyed || res.writableEnded) break;
      if (idx.frags[i].ms >= endMs) break;
      const f = idx.frags[i];
      const moof = await readAt(f.s, f.m);
      if (!moof) break;
      // tfdt 归零（时间轴 0 = 落点）+ mfhd 序号从 1 重编
      // 只改 moof 里的这几个 4/8 字节，mdat 一个字节不动
      const q = f.seq - f.s;
      if (q >= 0 && q + 4 <= moof.length) moof.writeUInt32BE(1 + (i - at), q);
      for (let t = 0; t < f.tf.length; t++) {
        const info = f.tf[t];
        const p = info.off - f.s;
        const b = baseOf.get(info.tid);
        const shifted = info.dts - (Number.isFinite(b) ? b : 0);
        if (p < 0 || p + (info.ver === 1 ? 8 : 4) > moof.length || shifted < 0) continue;
        if (info.ver === 1) moof.writeBigUInt64BE(BigInt(shifted), p);
        else moof.writeUInt32BE(shifted >>> 0, p);
      }
      if (!(await put(res, moof))) break;

      // mdat 直接按字节范围流式转发，不进 JS 内存逐帧处理
      if (f.e > f.m) {
        let rs = null;
        try {
          rs = isObj ? await src.createStream(f.m, f.e)
            : fs.createReadStream(src, { start: f.m, end: f.e - 1 });
        } catch (_) { break; }
        if (!rs) break;
        for await (const chunk of rs) {
          if (res.destroyed || res.writableEnded) { rs.destroy(); break; }
          if (!(await put(res, chunk))) { rs.destroy(); break; }
        }
      }
    }
    if (!res.writableEnded && !res.destroyed) res.end();
    return true;
  } catch (e) {
    if (!started) return false;
    if (!res.writableEnded && !res.destroyed) res.end();
    return true;
  } finally {
    if (fh) { try { await fh.close(); } catch (_) {} }
  }
}

/**
 * 整段「流式重封装」：逐碎块搬字节，不经过 ffmpeg。
 *
 * 【2.1.19】为什么需要：有些段（实测 MediaMTX 触发录制刚起头的事件段）开头
 * 先写 9 个**纯音频**碎块，之后才出现视频轨。这种段：
 *   - 位置索引以前直接判死 → 回放退回引擎 record playback；
 *   - 而引擎 playback 在这类段上只吐几百字节就结束 → 用户看到「画面静止 / 全黑」。
 * 索引现在会跳过纯音频碎块（见 buildIndex），拼出来的流 ffmpeg 能正常解，
 * 但 tt 时间轴从 0 起、画面从段内 +9 秒处才开始（实测 start 9.698744）。
 * 定位要求「点 14:29:28 → 画面就是 14:29:28」，所以先做一遍顺序重封装：
 * 丢掉纯音频碎块、tfdt 全部归零到第一个视频碎块，输出一条干净的 fMP4。
 *
 * 做法与 streamIndexed 完全同源：只改 moof 里 mfhd 序号与 tfdt 那几个 4/8 字节，
 * mdat 一个字节不动，因此**不做解码、不转码、CPU 只剩磁盘顺序读**。
 * 输出用临时文件 + 原子 rename，并发请求互不干扰（sidecar 缓存复用）。
 *
 * 返回 { path } 成功（path 可能是本文件自身）；失败返回 null，调用方回退原链路。
 */
function alignPath(cfg, abs) {
  if (!cfg || !cfg.dataDir) return null;
  const h = crypto.createHash('md5').update('align:' + abs).digest('hex').slice(0, 24);
  return path.join(cfg.dataDir, 'rec-align', h + '.mp4');
}

async function writeAligned(srcAbs, idx, outAbs, expectSize) {
  try { await fsp.mkdir(path.dirname(outAbs), { recursive: true }); } catch (_) {}
  const tmp = outAbs + '.tmp' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  // 先建空文件：createWriteStream 的 open 是异步的，若不先落盘，紧接着的 fsp.stat 会 ENOENT
  try { await fsp.writeFile(tmp, ''); } catch (_) { return null; }
  const ws = fs.createWriteStream(tmp);
  ws.setMaxListeners(0);   // 每个 mdat 一个 close 监听，碎块多时必然超阈值
  let ok = false;
  try {
    // 用与线上同一个拼流函数，保证「能播的那份」就是被验证的那份
    const collector = {
      writeHead() {},
      write(b) { return ws.write(b); },
      end() { ws.end(); },
      destroyed: false,
      writableEnded: false,
      once(ev, cb) {
        if (ev === 'drain') ws.once('drain', () => cb());
        else ws.once('close', () => cb(false));
      },
      removeListener() {},
      on() {},
    };
    // fromMs=0 → 从第一个视频碎块起，后续 tfdt 全部减掉基准
    const done = await streamIndexed(collector, srcAbs, idx, 0, 0);
    if (!done) return null;
    await new Promise((r, j) => {
      ws.once('error', j);
      ws.once('close', r);
      if (!ws.writableEnded) ws.end();
    });
    const st = await fsp.stat(tmp);
    // 兜底校验：产物必须是个能用的分段，且不比原段大，否则宁可回退原链路
    if (!(st.size > 1024) || (expectSize && st.size > expectSize)) {
      lastAlignErr = 'size ' + st.size + '/' + expectSize;
      return null;
    }
    await fsp.rename(tmp, outAbs);
    ok = true;
    return { path: outAbs, size: st.size };
  } catch (e) {
    lastAlignErr = (e && e.message) || String(e);
    return null;
  } finally {
    if (!ok) fsp.unlink(tmp).catch(() => {});
  }
}

let lastAlignErr = '';   // 最近一次对齐失败原因（排障用：/api/playback 日志里打出来）
const ALIGNING = new Map();   // abs -> Promise（同一文件并发只做一次）

/**
 * 取「已对齐」的段文件。返回 { path } 或 null（null = 结构正常 / 做不到，直接用原文件）。
 * 结构正常（索引里每个碎块都含主轨）的段原样返回，不做任何多余工作。
 */
async function getAligned(cfg, abs, idx) {
  // skipped=0 表示结构正常（每个碎块都含主轨），原文件直接可用
  const bad = idx && (idx.skipped > 0 || idx.bad);
  if (!cfg || !cfg.dataDir || !idx || !bad) return { path: abs, reused: true };
  const out = alignPath(cfg, abs);
  if (!out) return { path: abs, reused: true };
  const sig = idx.sig;
  const key = out;
  const hit = MEM.get('al:' + key);
  if (hit && hit.sig === sig) {
    try {
      const st = await fsp.stat(out);
      // 命中就刷新 mtime：pruneAligned 用「比原录像旧 1 小时」判孤儿，靠这里续命
      const now = new Date();
      try { await fsp.utimes(out, now, now); } catch (_) {}
      if (st.size > 1024) return { path: out, reused: true, size: st.size };
    } catch (_) {}
  }
  if (ALIGNING.has(key)) return ALIGNING.get(key);
  const job = (async () => {
    let expect = 0;
    try { expect = Number(idx.fileSize) || 0; } catch (_) {}
    const r = await writeAligned(abs, idx, out, expect);
    if (!r) return { path: abs, reused: false };
    memo('al:' + key, sig, { at: Date.now() });
    return { path: out, reused: false, size: r.size };
  })().catch(() => ({ path: abs, reused: false }))
    .finally(() => ALIGNING.delete(key));
  ALIGNING.set(key, job);
  return job;
}

/**
 * 标记「这个段的原文件 ffmpeg 读不了」（实测：段头是一串纯音频碎块时，
 * MP4 分片解析器会报 `trun track id unknown, no tfhd was found` / `error reading header`，
 * 索引看着没毛病，播放器却黑屏）。标记写进侧车，下次回放直接走对齐副本。
 * 只在「初次拼流后 ffmpeg 探测失败」时调用一次，不会反复写盘。
 */
function markBad(cfg, abs, idx) {
  if (!idx || idx.bad) return false;
  idx.bad = 1;
  const side = sidecar(cfg, abs);
  if (side) fsp.writeFile(side, JSON.stringify(idx)).catch(() => {});
  return true;
}

/** 仅供测试 / 排障：清掉内存缓存 */

function resetCache() { MEM.clear(); BUILDING.clear(); ALIGNING.clear(); }

/** 录像被回收时同步删掉它的索引侧车（不阻塞调用方） */
function forget(cfg, abs) {
  MEM.delete(abs);
  const al = alignPath(cfg, abs);
  if (al) {
    MEM.delete('al:' + al);
    fsp.unlink(al).catch(() => {});
  }
  const side = sidecar(cfg, abs);
  if (side) fsp.unlink(side).catch(() => {});
}

let lastPrune = 0;
/**
 * 对齐副本的孤儿清理：原录像被保留策略删掉后，rec-align/ 里的副本不能越攒越多。
 * 判据是「副本比原录像旧 1 小时以上」——getAligned 每次命中都会刷新 mtime，
 * 正在用的副本不会被误删。每次启动 + 6 小时一轮，开销只是一次 readdir。
 */
async function pruneAligned(cfg) {
  if (!cfg || !cfg.dataDir) return 0;
  const dir = path.join(cfg.dataDir, 'rec-align');
  let names;
  try { names = await fsp.readdir(dir); } catch (_) { return 0; }
  let removed = 0;
  const now = Date.now();
  for (const n of names) {
    const p = path.join(dir, n);
    try {
      const st = await fsp.stat(p);
      if (now - st.mtimeMs > 3600 * 1000) { await fsp.unlink(p); removed++; }
    } catch (_) {}
  }
  return removed;
}

/** 启动时/定期扫一遍侧车：原录像已不在的删掉，避免随保留天数无限堆积 */
async function prune(cfg, force) {
  const now = Date.now();
  if (!force && now - lastPrune < 6 * 3600 * 1000) return 0;
  lastPrune = now;
  if (!cfg || !cfg.dataDir) return 0;
  const dir = path.join(cfg.dataDir, 'rec-index');
  let names;
  try { names = await fsp.readdir(dir); } catch (_) { return 0; }
  let removed = 0;
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const p = path.join(dir, n);
    let stale = false;
    try {
      const j = JSON.parse(await fsp.readFile(p, 'utf8'));
      // 只判定孤儿，绝不在这里批量预热内存 —— 上万段录像会把内存吃满
      stale = !j.file || !fs.existsSync(j.file);
    } catch (_) { stale = true; }                            // 坏 JSON 也清掉
    if (stale) {
      try { await fsp.unlink(p); removed++; } catch (_) {}
      if (removed % 50 === 0) await new Promise((r) => setImmediate(r));  // 别卡住事件循环
    }
  }
  return removed;
}

module.exports = {
  getIndex, buildIndex, fragmentAt, streamIndexed, resetCache, forget, prune,
  getAligned, pruneAligned, markBad,
  alignError: () => lastAlignErr,
  isProgressive,
  getArchiveIndex, forgetArchive, validBody,
  // 内部函数导出供单元测试直接验证
  _scanTopBoxes: scanTopBoxes, _walk: walk, _timescaleOf: timescaleOf,
  _tracksOf: tracksOf, _mainTrackOf: mainTrackOf, _tfdtOf: tfdtOf, _seqNoOffset: seqNoOffset,
};
