'use strict';

/**
 * IP 漂移自愈：摄像机被光猫/路由器重新分配 IP 后，NVR 自动追上。
 *
 * 原理：认设备、不认 IP。添加通道时存下 ONVIF 序列号（device_uid）作为设备身份；
 * 某路连续重连失败（拉流代理 restarts 达到阈值）且带有 device_uid 时，触发一次
 * WS-Discovery 全网发现，对候选设备用通道保存的凭据 inspect 比对序列号，找到同型号
 * 同序列号的设备即认定为"同一台、只是 IP 变了"，然后把通道的主/子码流地址和
 * ONVIF 地址更新到新 IP，重建拉流。
 *
 * 设计约束：
 *   - 只在通道确实离线且重连多次失败后触发，不打扰正常设备；
 *   - 每台设备有冷却与失败退避，避免频繁全网扫描拖垮 NAS；
 *   - 全程用设备身份比对，绝不误改到别的通道；
 *   - 任何一步失败都只记日志，绝不让定时器抛异常。
 */

const db = require('../db');
const log = require('../util/log');
const secret = require('../util/secret');
const onvif = require('./onvif');

const DEFAULT_COOLDOWN_MS = 60000;     // 同一通道两次自愈尝试的最小间隔
const FAIL_BACKOFF_MS = 300000;        // 发现失败后拉长冷却（5 分钟）
const MIN_RESTARTS = 5;                // 拉流重连失败次数达到此值才判定"可能 IP 变了"
const INSPECT_TIMEOUT = 4000;          // 单个候选 inspect 超时
const MAX_CANDIDATES = 32;             // 一次最多比对多少候选，防止大网段卡顿

// 每个通道的自愈运行态（进程内即可，重启后靠数据库 ip_follow_at 兜底）
const runtime = new Map();             // channelId -> { lastTry, fails }

/** 从解密后的 RTSP 地址里取设备账号密码 */
function credsOf(plainUrl) {
  try {
    const u = new URL(String(plainUrl || ''));
    return {
      username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
    };
  } catch (_) {
    return { username: '', password: '' };
  }
}

/** 取 URL 主机（去掉方括号） */
function hostOf(u) {
  try {
    return new URL(String(u || '')).hostname.replace(/^\[/, '').replace(/\]$/, '');
  } catch (_) { return ''; }
}

/**
 * 把新设备 inspect 到的码流地址，与旧通道地址合成"更新后的地址"。
 * 优先用设备返回的新地址（含新 IP 与真实路径），缺哪个就沿用旧的对应字段。
 * 返回 { mainUrl, subUrl, xaddr, changed }。
 */
function mergeAddresses(row, plainMain, plainSub, fresh) {
  const oldHost = hostOf(plainMain) || hostOf(row.onvif_xaddr);
  const creds = credsOf(plainMain);
  const freshMain = String(fresh.mainUrl || '');
  const freshSub = String(fresh.subUrl || '');
  let mainUrl = plainMain;
  let subUrl = plainSub;
  let xaddr = String(row.onvif_xaddr || '');

  if (freshMain) {
    mainUrl = freshMain;
  } else if (oldHost && fresh.xaddr) {
    // inspect 没给码流但给了 xaddr：至少把 host 换掉，保留原路径/端口/凭据
    const nh = hostOf(fresh.xaddr);
    if (nh && nh !== oldHost) {
      try {
        const u = new URL(plainMain);
        u.hostname = nh;
        if (!u.username && creds.username) { u.username = creds.username; u.password = creds.password || ''; }
        mainUrl = u.toString();
      } catch (_) {}
    }
  }
  if (freshSub) subUrl = freshSub;

  // ONVIF 地址同步换成新设备的 xaddr（云台/画质/网络都靠它，不能指向旧 IP）
  if (fresh.xaddr) xaddr = fresh.xaddr;

  const changed = mainUrl !== plainMain || subUrl !== plainSub || xaddr !== String(row.onvif_xaddr || '');
  return { mainUrl, subUrl, xaddr, changed };
}

/**
 * 发现并比对：返回序列号匹配的候选 { xaddr, ip, device }。
 */
async function findByUid(uid, cfg, auth, preferPort) {
  const opts = {
    timeoutMs: Math.min(10000, (cfg.scan && cfg.scan.probeTimeoutMs) || 5000),
    maxHosts: (cfg.scan && cfg.scan.maxHosts) || 512,
  };
  if (cfg.scanSubnets) opts.cidr = cfg.scanSubnets;
  if (cfg.onvifDiscover === false) opts.unicast = false;

  let found = await onvif.discover(opts);
  if (!Array.isArray(found)) found = [];

  // 兜底：组播被交换机/AP 隔离时 WS-Discovery 会一个都搜不到。此时按 TCP 端口
  // 扫网段里的候选主机，用通道原 ONVIF 端口优先拼 xaddr，再逐个 inspect 比对序列号。
  if (!found.length) {
    try {
      const netScan = require('./discover');
      const spec = cfg.scanSubnets || '';
      const ports = [preferPort, 80, 8000, 8080].filter((p, i, a) => p && a.indexOf(p) === i);
      const hits = await netScan.scan(spec, Math.min(12000, opts.timeoutMs * 2), {
        ports: ports.join(','), maxHosts: opts.maxHosts,
      });
      found = [];
      const seen = new Set();
      for (const h of (hits || [])) {
        const ps = [h.port, preferPort, 80, 8000].filter((p, i, a) => p && a.indexOf(p) === i);
        for (const p of ps) {
          const key = h.ip + ':' + p;
          if (seen.has(key)) continue;
          seen.add(key);
          found.push({ ip: h.ip, xaddr: 'http://' + h.ip + ':' + p + '/onvif/device_service', onvif: false });
        }
      }
    } catch (_) {}
  }
  if (!found.length) return null;

  // 限制并发，避免大网段同时打爆 CPU。
  const list = found.slice(0, MAX_CANDIDATES);
  for (let i = 0; i < list.length; i += 4) {
    const batch = list.slice(i, i + 4);
    const results = await Promise.all(batch.map(async (dev) => {
      try {
        // 先带凭据读（GetDeviceInformation 多数设备免鉴权，少数要鉴权），
        // 失败再不带凭据重试一次，兼顾两种设备。
        let device = null;
        try {
          const r = await onvif.inspect({
            xaddr: dev.xaddr,
            username: (auth && auth.username) || '',
            password: (auth && auth.password) || '',
            timeoutMs: INSPECT_TIMEOUT,
          });
          device = r.device || {};
        } catch (_) {
          const r = await onvif.inspect({ xaddr: dev.xaddr, timeoutMs: INSPECT_TIMEOUT });
          device = r.device || {};
        }
        return { dev, device };
      } catch (_) {
        return null;
      }
    }));
    for (const r of results) {
      if (!r) continue;
      const serial = String(r.device.serial || '').trim();
      if (serial && serial === uid) return { xaddr: r.dev.xaddr, ip: r.dev.ip, device: r.device };
    }
  }
  return null;
}

/**
 * 尝试自愈单路通道。
 * @returns {Promise<{status:string, detail?:string}>}
 */
async function followOne(row, cfg) {
  const uid = String(row.device_uid || '').trim();
  if (!uid) return { status: 'no-uid' };

  const d = db.get();
  const keyFile = cfg.credKeyFile;
  // 冷却：数据库时间戳优先，运行态兜底
  const now = Date.now();
  const lastDb = Number(row.ip_follow_at || 0);
  const rt = runtime.get(row.id) || { lastTry: 0, fails: 0 };
  const cooldown = rt.fails > 0 ? FAIL_BACKOFF_MS : DEFAULT_COOLDOWN_MS;
  const lastTry = Math.max(lastDb, rt.lastTry);
  if (now - lastTry < cooldown) return { status: 'cooldown' };

  rt.lastTry = now;
  runtime.set(row.id, rt);
  try { d.run('UPDATE channels SET ip_follow_at=? WHERE id=?', now, row.id); } catch (_) {}

  let plainMain = '';
  let plainSub = '';
  try {
    plainMain = secret.decryptUrl(row.main_url, keyFile);
    plainSub = secret.decryptUrl(row.sub_url, keyFile);
  } catch (_) {}
  const { username, password } = credsOf(plainMain);
  const oldHost = hostOf(plainMain) || hostOf(row.onvif_xaddr);
  // 原 ONVIF 端口（你那台摄像机在 8000）作为兜底扫描的优先端口
  let preferPort = 0;
  try { preferPort = parseInt(new URL(row.onvif_xaddr).port, 10) || 0; } catch (_) {}

  const hit = await findByUid(uid, cfg, { username, password }, preferPort);
  if (!hit) {
    rt.fails = (rt.fails || 0) + 1;
    runtime.set(row.id, rt);
    return { status: 'not-found', detail: '未发现序列号匹配的摄像机' };
  }
  if (!hit.ip || hit.ip === oldHost) {
    rt.fails = 0;
    runtime.set(row.id, rt);
    return { status: 'same-ip' };
  }

  // 用带凭据的 inspect 取新地址（GetStreamUri 通常需要鉴权）
  let fresh = { mainUrl: '', subUrl: '', xaddr: hit.xaddr, device: hit.device };
  try {
    const detailed = await onvif.inspect({
      xaddr: hit.xaddr, username, password, timeoutMs: INSPECT_TIMEOUT,
    });
    fresh = {
      mainUrl: detailed.mainUrl || '',
      subUrl: detailed.subUrl || '',
      xaddr: detailed.xaddr || hit.xaddr,
      device: detailed.device || hit.device,
    };
  } catch (_) {
    // inspect 拿不到码流就退化为"只换 host"，仍有机会恢复
  }

  const merged = mergeAddresses(row, plainMain, plainSub, fresh);
  if (!merged.changed) {
    rt.fails = 0;
    runtime.set(row.id, rt);
    return { status: 'same-ip' };
  }

  // 写库：地址 + 身份（确保 device_uid 保留）+ 时间戳
  try {
    d.run('UPDATE channels SET main_url=?, sub_url=?, onvif_xaddr=?, device_uid=?, ip_follow_at=?, updated_at=? WHERE id=?',
      secret.encryptUrl(merged.mainUrl, keyFile),
      merged.subUrl ? secret.encryptUrl(merged.subUrl, keyFile) : '',
      merged.xaddr, uid, Date.now(), Date.now(), row.id);
  } catch (e) {
    rt.fails = (rt.fails || 0) + 1;
    runtime.set(row.id, rt);
    return { status: 'db-error', detail: e.message };
  }

  rt.fails = 0;
  runtime.set(row.id, rt);

  // 事件 + 审计日志：记录"从哪个 IP 跟到哪个 IP"
  const detail = '摄像机 IP 变化，已自动跟随：' + oldHost + ' → ' + hit.ip;
  try {
    const alerts = require('../sys/alerts');
    alerts.record('ip-follow', row.id, detail);
  } catch (_) {}
  log.warn('[IP自愈] 通道 ' + row.idx + ' ' + row.name + '：' + detail);

  return { status: 'updated', detail, from: oldHost, to: hit.ip };
}

/**
 * 主入口：由 index.js 的轮询周期性调用。
 * @param cfg          运行时配置
 * @param proxyStatus  rtspProxy.status() 的结果数组
 * @returns {Promise<{checked:number, updated:Array}>}
 */
async function sweep(cfg, proxyStatus) {
  const updated = [];
  try {
    if (cfg.ipFollow === false) return { checked: 0, updated };
    if (!db.get()) return { checked: 0, updated };

    const rows = db.get().all(
      "SELECT * FROM channels WHERE enabled=1 AND device_uid<>'' AND (protocol='onvif' OR onvif_xaddr<>'')");
    if (!rows.length) return { checked: 0, updated };

    const statusByPath = {};
    for (const s of (proxyStatus || [])) {
      statusByPath[s.name] = s;
    }
    const mt = require('../media/mediamtx');
    let checked = 0;
    for (const row of rows) {
      const path = mt.pathName(row, 'main');
      const st = statusByPath[path];
      // 只处理正在重连、且重连次数已达阈值的路（正常/待机/主动停流的都不动）
      const restarts = st ? Number(st.restarts || 0) : 0;
      if (restarts < MIN_RESTARTS) continue;
      checked++;
      try {
        const r = await followOne(row, cfg);
        if (r.status === 'updated') updated.push({ id: row.id, idx: row.idx, name: row.name, ...r });
      } catch (e) {
        log.debug('[IP自愈] 通道 ' + row.idx + ' 处理异常：' + (e && e.message ? e.message : e));
      }
    }
    if (updated.length) {
      // 只重启地址变化的那几路，其他正常通道不受影响
      try {
        const all = secret.decryptRows(db.get().all('SELECT * FROM channels'), cfg.credKeyFile);
        const proxy = require('../media/rtsp-proxy');
        proxy.reload(cfg, all, false);
        const mt2 = require('../media/mediamtx');
        mt2.writeConfig(cfg, all);
      } catch (e) {
        log.warn('[IP自愈] 重建拉流失败：' + (e && e.message ? e.message : e));
      }
    }
    return { checked, updated };
  } catch (e) {
    log.debug('[IP自愈] 巡检异常：' + (e && e.message ? e.message : e));
    return { checked: 0, updated };
  }
}

/**
 * 首次启用自愈时回填设备身份：老版本添加的通道没有 device_uid，
 * 用它们已保存的 onvif_xaddr + 凭据读一次序列号补上，让这些通道也能自愈。
 * 只在缺 device_uid 且有 ONVIF 地址时尝试；失败留空、下次启动再试。
 * @returns {Promise<{checked:number, filled:number}>}
 */
async function backfillUids(cfg) {
  const out = { checked: 0, filled: 0 };
  try {
    if (cfg.ipFollow === false) return out;
    const rows = db.get().all("SELECT id,idx,name,main_url,onvif_xaddr FROM channels WHERE device_uid='' AND onvif_xaddr<>''");
    for (const row of rows) {
      out.checked++;
      let plainMain = '';
      try { plainMain = secret.decryptUrl(row.main_url, cfg.credKeyFile); } catch (_) {}
      const { username, password } = credsOf(plainMain);
      let serial = '';
      try {
        const r = await onvif.inspect({
          xaddr: row.onvif_xaddr, username, password, timeoutMs: INSPECT_TIMEOUT,
        });
        serial = String((r.device && r.device.serial) || '').trim();
      } catch (_) {}
      if (!serial) continue;
      try {
        db.get().run('UPDATE channels SET device_uid=?, updated_at=? WHERE id=?',
          serial.slice(0, 120), Date.now(), row.id);
        out.filled++;
        log.info('[IP自愈] 通道 ' + row.idx + ' ' + row.name + ' 已记录设备身份 ' + serial);
      } catch (_) {}
    }
  } catch (e) {
    log.debug('[IP自愈] 身份回填异常：' + (e && e.message ? e.message : e));
  }
  return out;
}

/** 供测试注入/重置运行态 */
function resetRuntime() { runtime.clear(); }

module.exports = { sweep, followOne, findByUid, mergeAddresses, credsOf, hostOf, backfillUids, resetRuntime, MIN_RESTARTS, DEFAULT_COOLDOWN_MS, FAIL_BACKOFF_MS };
