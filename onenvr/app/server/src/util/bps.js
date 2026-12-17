'use strict';
/**
 * 码率计量器。
 *
 * 流媒体引擎的 paths 列表只给「累计接收字节数」，没有码率字段。想知道某一路
 * 此刻到底有没有数据在流动，只能自己在两次轮询之间求差。这里做三件事：
 *   1) 正常情况按 (Δbytes × 8 / Δt) 算瞬时码率；
 *   2) 用指数平滑压掉抖动（摄像机码率本身就在 VBR 波动，原始值会跳得很厉害）；
 *   3) 计数器回绕 / 引擎重启（字节数变小、或时间差过小）时只重置基线，
 *      绝不产出负数或天文数字 —— 那会让界面显示「-3.2 Gbps」这种明显错误。
 */

const DEFAULT_ALPHA = 0.4;    // 平滑系数，越大越跟手、越小越平稳
const DEFAULT_MIN_MS = 600;   // 两次采样间隔小于这个值就不算，避免除以近 0

function createMeter(opts) {
  const alpha = (opts && opts.alpha) || DEFAULT_ALPHA;
  const minMs = (opts && opts.minMs) || DEFAULT_MIN_MS;
  const last = new Map();     // name -> { bytes, at, bps }

  function sample(name, bytes, now) {
    // 注意别写成 now || Date.now()：时间戳 0 是合法值，falsy 判断会把它换成当前时间，
    // 之后 dt 变成负数、码率永远是 0（本函数的单测就是这么踩出来的）。
    const t = (now === undefined || now === null) ? Date.now() : now;
    const b = Number(bytes) || 0;
    const prev = last.get(name);
    let bps = prev ? prev.bps : 0;

    if (prev) {
      const dt = t - prev.at;
      if (b < prev.bytes) {
        // 计数器归零（引擎重启 / path 重建）
        bps = 0;
      } else if (dt >= minMs) {
        if (b === prev.bytes) {
          // 这一轮一个字节都没进来 = 流已停。必须立刻判 0，不能靠指数平滑慢慢衰减，
          // 否则停流后界面还会「2.0 Mbps」显示十几秒，正好把故障看漏。
          bps = 0;
        } else {
          const inst = ((b - prev.bytes) * 8) / (dt / 1000);
          bps = prev.bps > 0 ? prev.bps * (1 - alpha) + inst * alpha : inst;
        }
      }
    }

    last.set(name, { bytes: b, at: t, bps });
    return Math.round(bps);
  }

  function get(name) {
    const v = last.get(name);
    return v ? Math.round(v.bps) : 0;
  }

  return {
    sample,
    get,
    reset() { last.clear(); },
    size() { return last.size; },
  };
}

module.exports = { createMeter };
