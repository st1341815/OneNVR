'use strict';

/**
 * 磁盘用量统计（异步、限并发、定期让出事件循环）。
 *
 * 背景（2026-11-11）：原 scheduler.js 里的 dirUsageBytes 用递归
 * readdirSync/statSync 统计录像目录，几万段录像时会连续几百毫秒到几秒
 * 占死 Node 单线程——表现为整站卡顿、心跳超时、连引擎自重启定时器都
 * 发不出去。这里改为全异步 IO + 有界并发 + 每 N 次 IO 让出一次事件循环，
 * 统计期间其余请求照常处理。
 */

const fs = require('fs');
const path = require('path');

const fsp = fs.promises;

const DEFAULT_CONCURRENCY = 16;  // 同时在途的 readdir/stat 数
const YIELD_EVERY = 200;         // 每累计这么多次 IO 让出一次事件循环

/**
 * 统计目录实际占用（字节）。目录不存在/读不了返回 0，不抛错。
 * @param {string} dir
 * @param {{concurrency?: number}} [opts]
 * @returns {Promise<number>}
 */
async function dirUsageBytes(dir, opts) {
  const concurrency = Math.max(1, (opts && opts.concurrency) || DEFAULT_CONCURRENCY);
  let total = 0;
  let io = 0;
  const dirs = [dir];

  return await new Promise((resolve) => {
    let done = false;
    let inFlight = 0;

    const finish = () => {
      if (!done) { done = true; resolve(total); }
    };

    const pump = () => {
      if (done) return;
      if (!dirs.length) {
        if (inFlight === 0) finish();
        return;
      }
      while (inFlight < concurrency && dirs.length) {
        const p = dirs.pop();
        inFlight++;
        fsp.readdir(p, { withFileTypes: true })
          .then(async (list) => {
            const sub = [];
            for (const e of list) {
              if (done) return;
              const full = path.join(p, e.name);
              try {
                if (e.isDirectory()) sub.push(full);
                else if (e.isFile()) {
                  const st = await fsp.stat(full);
                  total += st.size;
                  if (++io % YIELD_EVERY === 0) {
                    await new Promise((r) => setImmediate(r));
                  }
                }
              } catch (_) { /* 文件被并发删掉等，忽略 */ }
            }
            dirs.push(...sub);
          })
          .catch(() => { /* 目录消失/无权限：跳过 */ })
          .then(() => {
            inFlight--;
            pump();
          });
      }
    };

    pump();
  });
}

module.exports = { dirUsageBytes };
