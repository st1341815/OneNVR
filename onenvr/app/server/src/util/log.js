'use strict';

/**
 * 应用日志。
 *
 * 为什么必须自带轮转：
 *   这是个 7x24 常驻的录像服务，日志用 append 模式写，永不截断。
 *   按「录像状态每秒变化一次」的量级估算，一年能写掉几个 GB，
 *   一旦把所在分区写满，数据库和录像都会跟着写失败 —— 这是定时炸弹，
 *   而不是「日志有点大」这种小事。所以这里按大小自行轮转，只保留最近几份。
 *
 * 同时暴露 rotateIfLarge()，给引擎自己的 mediamtx.log 用（MediaMTX 不会轮转）。
 */

const fs = require('fs');
const path = require('path');

// 单文件 8MB 触发轮转；测试可通过环境变量调小，避免真写 8MB
const MAX_BYTES = Number(process.env.NVR_LOG_MAX_BYTES) || 8 * 1024 * 1024;
const KEEP = 3;                     // 保留 nvr.log.1 ~ nvr.log.3

let logFile = null;
let written = 0;                    // 当前文件已写字节数（自己记账，免每次 stat）

/** 把 src 滚成 src.1、src.1 滚成 src.2 …… 最旧的一份丢弃 */
function rollFiles(file, keep) {
  for (let i = keep - 1; i >= 1; i--) {
    const from = file + '.' + i;
    const to = file + '.' + (i + 1);
    try {
      if (!fs.existsSync(from)) continue;
      if (fs.existsSync(to)) fs.unlinkSync(to);
      fs.renameSync(from, to);
    } catch (_) { /* 单份滚动失败不影响继续写 */ }
  }
  try {
    if (fs.existsSync(file)) {
      const first = file + '.1';
      if (fs.existsSync(first)) fs.unlinkSync(first);
      fs.renameSync(file, first);
    }
  } catch (_) { /* 文件被占用（Windows）时放弃本轮，下轮再试 */ }
}

/**
 * 通用：文件超过 maxBytes 就轮转。给外部写入者（引擎）的日志用。
 * 返回是否真的滚动了，便于调用方记一笔。
 */
function rotateIfLarge(file, maxBytes, keep) {
  const max = maxBytes || MAX_BYTES;
  const cnt = keep || KEEP;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size < max) return false;
    rollFiles(file, cnt);
    return true;
  } catch (_) {
    return false;  // 文件不存在等情况，正常
  }
}

/**
 * 写入用同步 append 而不是可写流。
 * 原因是流有缓冲：轮转时 end() 是异步的，紧接着 rename 会让尚未落盘的内容
 * 写进已改名的旧文件，顺序错乱甚至丢失。日志量本来就低（几秒一条），
 * 同步写的开销可以忽略，换来的是「轮转那一刻绝不会丢日志」。
 */
function rotate() {
  if (!logFile) return;
  rollFiles(logFile, KEEP);
  written = 0;
}

function init(dir) {
  if (!dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    logFile = path.join(dir, 'nvr.log');
    // 接着已有文件继续记账，否则重启后要等写满一轮才发现超限
    try { written = fs.statSync(logFile).size; } catch (_) { written = 0; }
    if (written >= MAX_BYTES) rotate();
  } catch (_) {
    logFile = null;
  }
}

function ts() {
  const d = new Date();
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return (
    d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
  );
}

function write(level, args) {
  const line = '[' + ts() + '] [' + level + '] ' +
    args.map((a) => {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === 'object') {
        try { return JSON.stringify(a); } catch (_) { return String(a); }
      }
      return String(a);
    }).join(' ');
  if (level === 'ERROR') console.error(line);
  else console.log(line);
  if (!logFile) return;

  const payload = line + '\n';
  try {
    fs.appendFileSync(logFile, payload);
    // 按字节累计（中文是多字节，不能用 length）
    written += Buffer.byteLength(payload, 'utf8');
    if (written >= MAX_BYTES) rotate();
  } catch (_) {}
}

module.exports = {
  init,
  file: () => logFile,
  rotateIfLarge,
  info: (...a) => write('INFO', a),
  warn: (...a) => write('WARN', a),
  error: (...a) => write('ERROR', a),
  debug: (...a) => { if (process.env.NVR_DEBUG) write('DEBUG', a); },
};
