'use strict';

/**
 * 物理核数与转码线程预算。
 *
 * 为什么要区分物理核/逻辑核：libx264 软转是 CPU 密集任务，超线程带来的
 * 「逻辑核」并不能翻倍吞吐，开到逻辑核数量只会把 NAS 其它服务拖慢。
 * 用户要求「x264 线程别超过物理核 50%」，所以这里按物理核计算预算，
 * 再按并发路数分摊到每一路 ffmpeg。
 *
 * Linux（飞牛）：读 /proc/cpuinfo，用 (physical id, core id) 去重得到真实物理核。
 *   - 有 physical id/core id（Intel/AMD x86，含超线程）→ 去重计数
 *   - 只有 processor（多数 ARM，无 SMT）→ processor 个数即物理核
 * Windows 开发机：没有 /proc/cpuinfo，按逻辑核一半估算并在状态里如实标注。
 */

const fs = require('fs');
const os = require('os');

let cached = null;

function clampInt(v, def, min, max) {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : def;
}

function physicalCores() {
  if (cached) return cached;
  const logical = Math.max(1, (os.cpus() || []).length || 1);
  let physical = 0;
  let source = 'estimate';

  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync('/proc/cpuinfo', 'utf8');
      const blocks = raw.split(/\n\s*\n/).filter((b) => /^processor\s*:/m.test(b));
      const pairs = new Set();
      let seenPhysicalId = false;
      for (const b of blocks) {
        const p = /^physical id\s*:\s*(\S+)/m.exec(b);
        const c = /^core id\s*:\s*(\S+)/m.exec(b);
        if (p) seenPhysicalId = true;
        if (p && c) pairs.add(p[1] + ':' + c[1]);
      }
      if (seenPhysicalId && pairs.size) {
        physical = pairs.size;
        source = 'cpuinfo-smt';
      } else if (blocks.length) {
        // 无 physical id/core id：ARM 等没有超线程的 CPU，一个 processor 就是一个物理核
        physical = blocks.length;
        source = 'cpuinfo-no-smt';
      }
    } catch (_) { /* 容器里可能读不到，走下面兜底 */ }
  }

  if (!physical) {
    // 开发机/受限容器：按 2 线程/核估算，仅用于显示与自测，不影响 Linux 实机
    physical = Math.max(1, Math.ceil(logical / 2));
    source = 'estimate-logical/2';
  }

  cached = { physical, logical, source };
  return cached;
}

/**
 * cpuPercent：允许占用的物理核百分比（默认 50）。
 * maxSessions：配置的同时转码路数。
 *
 * 返回：
 *   totalThreads   所有 ffmpeg 加起来的 x264 编码线程上限
 *   perSession     每一路允许开的 x264 线程
 *   allowedSessions 实际生效的并发上限（保证并发路数 × 每路线程 ≤ totalThreads）
 */
function threadBudget(cpuPercent, maxSessions) {
  const c = physicalCores();
  const percent = clampInt(cpuPercent, 50, 10, 100);
  const sessions = clampInt(maxSessions, 2, 1, 8);
  const totalThreads = Math.max(1, Math.floor(c.physical * percent / 100));
  const allowedSessions = Math.max(1, Math.min(sessions, totalThreads));
  const perSession = Math.max(1, Math.floor(totalThreads / allowedSessions));
  return {
    physical: c.physical,
    logical: c.logical,
    source: c.source,
    percent,
    totalThreads,
    allowedSessions,
    perSession,
  };
}

module.exports = { physicalCores, threadBudget, clampInt };
