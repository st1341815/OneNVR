#!/usr/bin/env node
'use strict';

/**
 * EasyNVR → OneNVR 设备迁移（一次性工具，可重复执行）。
 *
 * 迁移对象：EasyNVR `configs/data.db` 里的 devices（摄像机）与 channels（profile_1/2）
 *   → OneNVR nvr.db 的 channels 一条 = 一台摄像机（主码流 + 子码流）
 *
 * 字段映射：
 *   device.name            → channels.name
 *   device.protocol=ONVIF  → channels.protocol='onvif' + onvif_xaddr
 *   profile_1.uri          → main_url（按OneNVR 的 aes-256-gcm 规则加密 userinfo 后入库）
 *   profile_2.uri          → sub_url
 *   ONVIF Serial           → device_uid（IP 漂移自愈认设备不认 IP 用的稳定身份）
 *   manufacturer/model     → manufacturer / model
 *   device.audio='1'       → audio=1
 *   device.remark          → note
 *   record_with_channels + record_plans → record_mode / motion / motion_sensitivity / schedules
 *       record_type='1'（事件/画面变化） → record_mode='motion'，sensitivity 取 event_types[].sensitivity
 *       record_type='0'（全天）          → record_mode='timed'
 *       没绑录像计划                     → record_mode='off'（忠实保留「原来不录」）
 *
 * 用法（在 OneNVR 的 server 目录下执行，或用绝对路径）：
 *   node tools/migrate-easynvr.js                       # 预演，只打印不写库
 *   node tools/migrate-easynvr.js --apply               # 真正写入 nvr.db
 *   node tools/migrate-easynvr.js --data-dir /vol1/@appdata/onenvr --apply
 *        --easy-db  <EasyNVR data.db 路径>   默认 /vol1/@appdata/easynvr/configs/data.db
 *        --data-dir <OneNVR 数据目录>        默认取 env NVR_DATA_DIR
 *        --no-onvif                          跳过 ONVIF 探测（用厂商模板拼码流地址）
 *
 * 幂等：同一台设备（同 device_uid，或同主码流端点）已存在则跳过，不会重复加通道。
 * 写入后需要重启OneNVR 服务，运行中的进程才会重建 mediamtx 配置并拉流。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SERVER_ROOT = (() => {
  // 正常从 <server>/tools/ 下运行；若脚本被拷到别处（如 /home/admin）跑，
  // 用环境变量 NVR_SERVER_ROOT 或 fnOS 默认安装路径兜底。
  if (process.env.NVR_SERVER_ROOT) return process.env.NVR_SERVER_ROOT;
  const local = path.resolve(__dirname, '..');
  if (fs.existsSync(path.join(local, 'src', 'config.js'))) return local;
  return '/vol1/@appcenter/onenvr/server';
})();
const DEFAULT_EASY_DB = '/vol1/@appdata/easynvr/configs/data.db';

function parseArgs(argv) {
  const o = { apply: false, onvif: true, easyDb: DEFAULT_EASY_DB, dataDir: '' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') o.apply = true;
    else if (a === '--no-onvif') o.onvif = false;
    else if (a === '--easy-db') o.easyDb = argv[++i];
    else if (a === '--data-dir') o.dataDir = argv[++i];
    else if (a === '-h' || a === '--help') o.help = true;
    else throw new Error('未知参数：' + a);
  }
  return o;
}

function usage() {
  console.log('用法：node tools/migrate-easynvr.js [--apply] [--no-onvif] [--easy-db 路径] [--data-dir 路径]');
}

/** 厂商模板兜底：ONVIF 探测不到时按常见 RTSP 模板拼码流地址 */
function templateUrls(dev) {
  const u = encodeURIComponent(dev.username || '');
  const p = encodeURIComponent(dev.password || '');
  const auth = u || p ? (u + (p ? ':' + p : '') + '@') : '';
  const base = 'rtsp://' + auth + dev.ip + ':554';
  const maker = String((dev.ext && dev.ext.manufacturer) || '').toLowerCase();
  const model = String(dev.model || '');
  if (/tp-?link/i.test(maker) || /TL-IPC/i.test(model)) {
    return { mainUrl: base + '/stream1', subUrl: base + '/stream2' };
  }
  // 国内 IPC 的通用双码流路径，命中不了就只给主码流
  return { mainUrl: base + '/Streaming/Channels/101', subUrl: base + '/Streaming/Channels/102' };
}

function endpointOf(url) {
  try {
    const u = new URL(String(url || ''));
    const port = u.port || (u.protocol === 'rtsps:' ? '322' : '554');
    return u.protocol.toLowerCase() + '//' + u.hostname.toLowerCase() + ':' + port +
      (u.pathname || '/') + (u.search || '');
  } catch (_) {
    return String(url || '').toLowerCase();
  }
}

function loadEasy(easyDb) {
  const { DatabaseSync } = require('node:sqlite');
  if (!fs.existsSync(easyDb)) throw new Error('找不到 EasyNVR 数据库：' + easyDb);
  const d = new DatabaseSync(easyDb);
  const parse = (s, dflt) => { try { return s ? JSON.parse(s) : dflt; } catch (_) { return dflt; } };

  const devices = d.prepare('SELECT * FROM devices ORDER BY created_at ASC').all().map((r) => {
    const o = Object.assign({}, r);
    o.ext = parse(o.ext, {});
    o.onvif = parse(o.onvif, {});
    o.ability = parse(o.ability, {});
    // jsonb 列在 gorm 下可能落成 BLOB
    for (const k of ['ext', 'onvif', 'ability']) {
      if (Buffer.isBuffer(r[k])) o[k] = parse(r[k].toString('utf8'), {});
    }
    return o;
  });

  const chans = d.prepare('SELECT * FROM channels').all().map((r) => Object.assign({}, r));
  const plans = d.prepare('SELECT * FROM record_plans').all().map((r) => {
    const o = Object.assign({}, r);
    for (const k of ['event_types', 'event_config']) {
      if (Buffer.isBuffer(r[k])) o[k] = parse(r[k].toString('utf8'), {});
      else o[k] = parse(o[k], {});
    }
    return o;
  });
  const bound = d.prepare('SELECT * FROM record_with_channels').all().map((r) => Object.assign({}, r));
  try { d.close(); } catch (_) {}

  const planById = new Map(plans.map((p) => [Number(p.id), p]));
  const planByChannel = new Map();
  for (const b of bound) {
    const p = planById.get(Number(b.plan_id));
    if (p && Number(p.enabled)) planByChannel.set(String(b.channel_id), p);
  }

  return { devices, chans, planByChannel };
}

/** 把 EasyNVR 的录像计划翻译成 OneNVR 的通道录像参数 */
function recordOf(devChannels, planByChannel) {
  // 只看主码流（profile_1 / mainStream）；EasyNVR 的录像计划也绑在主码流上
  const main = devChannels.find((c) => /profile_?1$/i.test(c.bid || '') || /main/i.test(c.name || '')) ||
    devChannels[0];
  const plan = main ? planByChannel.get(String(main.id)) : null;
  if (!plan) return { recordMode: 'off', motion: 0, motionSensitivity: 50, plan: null };
  if (String(plan.record_type) === '1') {
    let sens = 50;
    try {
      const et = Array.isArray(plan.event_types) ? plan.event_types : JSON.parse(plan.event_types || '[]');
      const first = et && et[0];
      if (first && Number(first.sensitivity) >= 1 && Number(first.sensitivity) <= 100) sens = Number(first.sensitivity);
    } catch (_) {}
    return { recordMode: 'motion', motion: 1, motionSensitivity: sens, plan: plan.name };
  }
  return { recordMode: 'timed', motion: 0, motionSensitivity: 50, plan: plan.name };
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) { usage(); return; }

  // 让 config.build() 指向目标数据目录（必须在 require config 之前设置）
  if (args.dataDir) process.env.NVR_DATA_DIR = args.dataDir;
  const config = require(path.join(SERVER_ROOT, 'src', 'config'));
  const cfg = config.build();
  if (!process.env.NVR_DATA_DIR && !cfg.dataDir) throw new Error('未指定 --data-dir，也读不到 NVR_DATA_DIR');

  const db = require(path.join(SERVER_ROOT, 'src', 'db'));
  const secret = require(path.join(SERVER_ROOT, 'src', 'util', 'secret'));
  const onvif = require(path.join(SERVER_ROOT, 'src', 'net', 'onvif'));

  console.log('EasyNVR 库：' + args.easyDb);
  console.log('OneNVR 数据目录：' + cfg.dataDir);
  console.log('模式：' + (args.apply ? '写入（--apply）' : '预演（不写库，加 --apply 才落盘）'));
  console.log('');

  const easy = loadEasy(args.easyDb);
  const chByDev = new Map();
  for (const c of easy.chans) {
    const k = String(c.device_id || '');
    if (!chByDev.has(k)) chByDev.set(k, []);
    chByDev.get(k).push(c);
  }

  const plan = [];
  for (const dev of easy.devices) {
    const chans = chByDev.get(String(dev.id)) || [];
    const rec = recordOf(chans, easy.planByChannel);
    let mainUrl = '';
    let subUrl = '';
    let serial = '';
    let manufacturer = '';
    let model = '';
    let source = '';
    let warn = '';

    if (args.onvif && /onvif/i.test(String(dev.protocol || ''))) {
      const p = Number(dev.port) || 80;
      const xaddr = 'http://' + dev.ip + (p === 80 ? '' : ':' + p) + '/onvif/device_service';
      try {
        const r = await onvif.inspect({
          xaddr,
          username: String(dev.username || ''),
          password: String(dev.password || ''),
          timeoutMs: 7000,
        });
        mainUrl = r.mainUrl || '';
        subUrl = r.subUrl || '';
        serial = (r.device && r.device.serial) || '';
        manufacturer = (r.device && r.device.manufacturer) || '';
        model = (r.device && r.device.model) || '';
        source = 'onvif:' + xaddr;
      } catch (e) {
        warn = 'ONVIF 探测失败（' + String((e && e.message) || e).slice(0, 80) + '），改用厂商模板拼地址';
      }
    }
    if (!mainUrl) {
      const t = templateUrls(dev);
      mainUrl = t.mainUrl;
      subUrl = subUrl || t.subUrl;
      source = source || 'template';
      manufacturer = manufacturer || String((dev.ext && dev.ext.manufacturer) || '');
      model = model || String(dev.model || '');
    }
    if (!mainUrl) { warn = (warn ? warn + '；' : '') + '拿不到主码流地址，跳过'; }

    plan.push({
      name: String(dev.name || ('设备 ' + dev.ip)).slice(0, 40),
      ip: dev.ip,
      xaddr: 'http://' + dev.ip + (Number(dev.port) === 80 ? '' : ':' + (Number(dev.port) || 80)) + '/onvif/device_service',
      mainUrl,
      subUrl,
      serial,
      manufacturer,
      model,
      protocol: /onvif/i.test(String(dev.protocol || '')) ? 'onvif' : 'rtsp',
      audio: String(dev.audio || '0') === '1' ? 1 : 0,
      note: String(dev.remark || '').slice(0, 200),
      enabled: Number(dev.status) === 0 ? 0 : 1,
      recordMode: rec.recordMode,
      motion: rec.motion,
      motionSensitivity: rec.motionSensitivity,
      planName: rec.plan || '',
      source,
      warn,
    });
  }

  // 打开目标库（open 会顺带跑完 PRAGMA user_version 迁移）
  if (!args.apply) {
    // 预演也要读现有通道去重，用只读方式尽量少动目标库
  }
  db.open(cfg.dbFile);
  const d = db.get();
  const existing = d.all('SELECT id, idx, name, main_url, device_uid FROM channels');
  const existingUids = new Set(existing.map((r) => String(r.device_uid || '')).filter(Boolean));
  const existingEndpoints = new Set();
  for (const r of existing) {
    const plain = secret.decryptUrl(r.main_url, cfg.credKeyFile);
    if (plain) existingEndpoints.add(endpointOf(plain));
  }
  const usedIdx = new Set(existing.map((r) => Number(r.idx)));
  const nextIdx = () => { let i = 1; while (usedIdx.has(i)) i++; usedIdx.add(i); return i; };

  // 写库前先做一份完整快照（VACUUM INTO 是原子一致的，WAL 里未落盘的改动也在内）
  if (args.apply) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const bak = cfg.dbFile + '.pre-easynvr-' + stamp + '.bak';
    try {
      d.exec("VACUUM INTO '" + bak.replace(/'/g, "''") + "'");
      console.log('已备份原库 → ' + bak);
    } catch (e) {
      throw new Error('备份失败，已中止迁移：' + (e && e.message ? e.message : e));
    }
  }

  const retention = (cfg.record && cfg.record.defaultRetentionDays) || 30;
  const summary = [];

  for (const p of plan) {
    if (!p.mainUrl) { summary.push({ ...p, action: 'skip', reason: p.warn || '没有主码流地址' }); continue; }
    // 去重：认设备序列号，其次认主码流端点
    if (p.serial && existingUids.has(p.serial)) { summary.push({ ...p, action: 'skip', reason: '设备已存在（device_uid 相同）' }); continue; }
    if (existingEndpoints.has(endpointOf(p.mainUrl))) { summary.push({ ...p, action: 'skip', reason: '主码流地址已存在' }); continue; }

    if (!args.apply) { summary.push({ ...p, action: 'would-add', idx: '?' }); continue; }

    const idx = nextIdx();
    const now = Date.now();
    const lastId = d.tx(() => {
      const r = d.run(
        `INSERT INTO channels (idx,name,protocol,main_url,sub_url,manufacturer,model,enabled,
          record_mode,retention_days,audio,osd_name,note,created_at,updated_at,
          motion,motion_sensitivity,onvif_xaddr,device_uid)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        idx, p.name, p.protocol, secret.encryptUrl(p.mainUrl, cfg.credKeyFile),
        secret.encryptUrl(p.subUrl, cfg.credKeyFile), p.manufacturer || '', p.model || '',
        p.enabled, p.recordMode, retention, p.audio, 1, p.note || '', now, now,
        p.motion, p.motionSensitivity, p.xaddr || '', p.serial || ''
      );
      // 录像计划：与 insertChannel 一致，铺满 7×24
      const schedMode = p.recordMode === 'off' ? 'off' : (p.recordMode === 'motion' ? 'motion' : 'timed');
      for (let dow = 0; dow < 7; dow++) {
        for (let h = 0; h < 24; h++) {
          d.run('INSERT OR REPLACE INTO schedules (channel_id,dow,hour,mode) VALUES (?,?,?,?)',
            r.lastId, dow, h, schedMode);
        }
      }
      d.run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
        now, null, 'migrate-easynvr', 'channel-import', '通道 ' + idx,
        secret.scrub(p.name + ' ' + p.mainUrl + ' ← easynvr ' + p.ip), '');
      return r.lastId;
    });
    if (!lastId) throw new Error('通道 ' + p.name + ' 写入失败');
    existingUids.add(p.serial || '');
    existingEndpoints.add(endpointOf(p.mainUrl));
    summary.push({ ...p, action: 'added', idx });
  }

  // 输出结果
  const pad = (s, n) => { let x = String(s === undefined || s === null ? '' : s); while (x.length < n) x += ' '; return x; };
  console.log(pad('动作', 10) + pad('idx', 5) + pad('名称', 10) + pad('IP', 18) + pad('录像', 8) + pad('来源', 26) + '说明');
  console.log('-'.repeat(110));
  for (const s of summary) {
    console.log(
      pad(s.action, 10) + pad(s.idx === undefined ? '-' : s.idx, 5) + pad(s.name, 10) + pad(s.ip, 18) +
      pad(s.recordMode, 8) + pad(s.source || '', 26) + (s.reason || s.warn || (s.planName ? '计划：' + s.planName : ''))
    );
  }
  console.log('');
  const added = summary.filter((s) => s.action === 'added' || s.action === 'would-add');
  const skipped = summary.filter((s) => s.action === 'skip');
  console.log('共 ' + summary.length + ' 台设备：' + (args.apply ? '已写入 ' : '待写入 ') + added.length +
    ' 路，跳过 ' + skipped.length + ' 路。');
  if (!args.apply && added.length) {
    console.log('这是预演。确认无误后加 --apply 执行：');
    console.log('  node ' + path.join(SERVER_ROOT, 'tools', 'migrate-easynvr.js') + ' --apply'
      + (args.dataDir ? ' --data-dir ' + args.dataDir : '') + (args.easyDb !== DEFAULT_EASY_DB ? ' --easy-db ' + args.easyDb : ''));
  }
  if (args.apply && added.length) {
    console.log('');
    console.log('已写入数据库。重启OneNVR 服务后新通道才会拉流：');
    console.log('  trim-cli --profile <名字> --allow-insecure-http app restart onenvr');
  }
  try { db.get().close(); } catch (_) {}
}

main().then(() => process.exit(0)).catch((e) => {
  console.error('迁移失败：' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
