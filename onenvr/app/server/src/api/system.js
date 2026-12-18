'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const db = require('../db');
const log = require('../util/log');
const pass = require('../util/pass');
const mt = require('../media/mediamtx');
const fnos = require('../sys/fnos');
const settings = require('../sys/settings');
const backupScope = require('../sys/backup-scope');
const backupJson = require('../sys/backup-json');
const secret = require('../util/secret');
const scheduler = require('../scheduler');
const offload = require('../sys/offload');
const archiveFs = require('../util/archiveFs');
const { HttpError } = require('../util/http');
const { requireAuth, requireRole, publicUser } = require('./auth');

const START = Date.now();

function dirSize(dir, depth) {
  let total = 0, files = 0;
  const maxDepth = depth === undefined ? 2 : depth;
  function walk(d, lv) {
    let list;
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of list) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (lv < maxDepth) walk(p, lv + 1);
      } else if (e.isFile()) {
        try {
          const s = fs.statSync(p);
          total += s.size;
          files++;
        } catch (_) {}
      }
    }
  }
  walk(dir, 0);
  return { bytes: total, files };
}

function diskOf(dir) {
  try {
    const s = fs.statfsSync(dir);
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bfree) * Number(s.bsize);
    const avail = Number(s.bavail) * Number(s.bsize);
    return {
      total, free, avail,
      used: total - free,
      usedPercent: total ? Math.round(((total - free) / total) * 1000) / 10 : 0,
    };
  } catch (_) {
    return null;
  }
}

function ffmpegVersion(bin) {
  return new Promise((resolve) => {
    execFile(bin || 'ffmpeg', ['-version'], { timeout: 4000 }, (err, stdout) => {
      if (err) return resolve(null);
      const m = /ffmpeg version (\S+)/.exec(String(stdout));
      resolve(m ? m[1] : 'unknown');
    });
  });
}

function routes(app, deps) {
  const cfg = deps.cfg;

  app.get('/api/system/info', async (ctx) => {
    requireAuth(ctx);
    const mem = { total: os.totalmem(), free: os.freemem() };
    const ff = await ffmpegVersion(process.env.FFMPEG_PATH || 'ffmpeg');
    return {
      ok: true,
      version: deps.version,
      hostname: os.hostname(),
      platform: process.platform + ' ' + process.arch,
      node: process.version,
      uptime: Math.round(process.uptime()),
      serverUptime: Math.round((Date.now() - START) / 1000),
      cpu: {
        model: (os.cpus()[0] || {}).model || '',
        cores: os.cpus().length,
        load: os.loadavg().map((n) => Math.round(n * 100) / 100),
      },
      memory: { total: mem.total, free: mem.free, used: mem.total - mem.free,
        usedPercent: Math.round(((mem.total - mem.free) / mem.total) * 100) },
      timezone: cfg.timezone,
      capabilities: {
        mediamtx: { available: mt.exists(cfg), running: mt.isRunning(), binary: cfg.mediamtx.bin },
        ffmpeg: ff,
        sqlite: true,
      },
      paths: { dataDir: cfg.dataDir, videoDir: cfg.videoDir, config: cfg.configFile },
      // 录像健康：应录却停滞的通道、最近一次计划/索引时间，供页面与运维判断「该录没录」
      recording: scheduler.getHealth(),
      disk: scheduler.getDiskState(),
    };
  });

  /* ---------------- 飞牛宿主机真实状态（存储 / 网络 / 设置） ---------------- */

  app.get('/api/system/host', (ctx) => {
    requireAuth(ctx);
    const p = fnos.platform();
    return {
      ok: true,
      platform: p,
      volumes: fnos.volumes(cfg),
      disks: fnos.blockDevices(),
      authorizedPaths: fnos.authorizedPaths(),
      settingsFile: settings.fileOf(cfg),
      paths: {
        appDest: p.env.appDest, pkgVar: p.env.pkgVar,
        pkgEtc: p.env.pkgEtc, sharePaths: p.env.sharePaths,
        videoDir: cfg.videoDir, dataDir: cfg.dataDir,
      },
    };
  });

  /* ---------------- 网络连通性自检（不依赖命令行） ---------------- */
  // 飞牛对一个目标 IP:端口做 TCP 探测，让用户在网页上直接判断
  // 「飞牛到底能不能碰到摄像机」，免去临时去命令行 ping / telnet。
  app.post('/api/system/netcheck', async (ctx) => {
    requireAuth(ctx);
    const tcp = require('../net/discover');
    const ip = String(ctx.body.ip || '').trim();
    const port = Math.max(1, Math.min(65535, parseInt(ctx.body.port, 10) || 554));
    if (!tcp.ipToInt(ip)) throw new HttpError(400, '请输入合法的 IPv4 地址');
    const t0 = Date.now();
    const ok = await tcp.tcpPing(ip, port, 1500);
    return {
      ok: true,
      ip, port,
      reachable: ok,
      ms: ok ? (Date.now() - t0) : null,
      message: ok
        ? ('可达：' + ip + ':' + port + '（' + (Date.now() - t0) + 'ms）')
        : ('不可达：' + ip + ':' + port + '（超时或被防火墙拦截，说明飞牛到该地址三层不通）'),
    };
  });

  app.get('/api/system/network', (ctx) => {
    requireAuth(ctx);
    const net = fnos.network();
    const listen = (deps.runtime && deps.runtime.listen) || null;
    return {
      ok: true,
      hostname: net.hostname,
      interfaces: net.interfaces,
      gateway: net.gateway,
      dns: net.dns,
      addressMode: net.addressMode,
      fnosHttpPort: net.fnosHttpPort,
      service: {
        port: cfg.port,
        altPort: cfg.altPort,
        host: cfg.host,
        family: listen ? listen.family : (process.platform === 'win32' ? 'IPv4' : '未知'),
        dualStack: !!(listen && listen.family === 'IPv6'),
        mediamtx: {
          rtsp: cfg.mediamtx.rtspPort,
          hls: cfg.mediamtx.hlsPort,
          api: cfg.mediamtx.apiPort,
          running: mt.isRunning(),
        },
      },
      urls: fnos.accessUrls(cfg.port, cfg.altPort),
      tls: {
        enabled: !!cfg.tls.enabled && !!(deps.runtime && deps.runtime.tls),
        port: cfg.tls.port,
        selfSigned: !!(deps.runtime && deps.runtime.tls && deps.runtime.tls.selfSigned),
      },
      httpsUrls: (deps.runtime && deps.runtime.tls) ? fnos.accessUrlsTls(cfg.tls.port) : [],
      note: 'IP 地址、子网掩码、默认网关与 DNS 属于飞牛 NAS 系统设置，本应用只读取、不修改。',
    };
  });

  app.get('/api/system/settings', (ctx) => {
    requireAuth(ctx);
    const s = settings.read(cfg);
    return {
      ok: true,
      settings: settings.toPublic(s.values, cfg, s.file),
      options: {
        segments: settings.SEGMENTS,
        timezones: settings.TIMEZONES,
        policies: settings.POLICIES,
        probeRequires: settings.PROBE_REQUIRES,
      },
      videoDirs: fnos.candidateVideoDirs(cfg),
    };
  });

  /** 网页保存：写 ${TRIM_PKGETC}/nvr.conf（与飞牛向导同一份），并立即应用到运行时 */
  app.put('/api/system/settings', async (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const before = settings.read(cfg);
    const v = settings.validate(ctx.body, cfg);
    if (Object.keys(v.errors).length) {
      const e = new HttpError(400, '设置未保存：' + Object.values(v.errors).join('；'));
      e.fields = v.errors;
      throw e;
    }

    const changed = Object.keys(settings.DEFAULTS).filter((k) => before.values[k] !== v.values[k]);
    const file = settings.write(v.values, cfg);
    settings.applyTo(cfg, v.values);
    try { fs.mkdirSync(cfg.videoDir, { recursive: true }); } catch (_) {}

    // 全局保留天数必须同步到每条通道，否则通道自己的 retention_days 会盖掉全局值
    if (changed.includes('RETENTION_DAYS')) {
      db.get().run('UPDATE channels SET retention_days=?', Number(v.values.RETENTION_DAYS));
    }

    // 引擎级配置分级应用（2026-11-11 起，尽量不打扰正在录/正在看的通道）：
    //   1. 引擎 yml 级键（录像目录/单段时长/四个端口）→ 全量 applyConfig
    //      （v1.21.3 下为重启引擎，属低频操作）；
    //   2. RTSP 兼容拉流开关 → 逐通道路径级 delete+add（引擎不重启），
    //      再强刷拉流代理按新模式启停 ffmpeg；
    //   3. 全局保留天数 → 只热 PATCH 各主码流 path 的 recordDeleteAfter，
    //      完全不断流。
    //   其余键（探测参数/转码参数/HTTP 模式等）都是应用层即时生效，不碰引擎。
    const ENGINE_YML_KEYS = ['VIDEO_DIR', 'SEGMENT_MINUTES',
      'RTSP_PORT', 'HLS_PORT', 'API_PORT', 'RTMP_PORT'];
    const needChannels = changed.some((k) => ENGINE_YML_KEYS.includes(k)
      || k === 'RTSP_PROXY' || k === 'RETENTION_DAYS');
    const channels = needChannels ? secret.decryptRows(
      db.get().all('SELECT * FROM channels ORDER BY idx'), cfg.credKeyFile) : null;

    let engine = null;
    if (changed.some((k) => ENGINE_YML_KEYS.includes(k))) {
      // 数据库里存的是密文，上面已解密（否则引擎会拿到乱码凭据）
      try { engine = await mt.applyConfig(cfg, channels); } catch (err) {
        log.warn('保存设置后重建流媒体配置失败：' + err.message);
      }
    } else if (changed.includes('RTSP_PROXY')) {
      try {
        for (const ch of channels.filter((c) => c.enabled)) {
          await mt.addChannelPaths(cfg, ch);
        }
        engine = { ok: true, mode: 'path-level' };
        log.info('RTSP 兼容拉流开关已按路径级应用到全部通道（引擎未重启）');
      } catch (err) {
        log.warn('RTSP 兼容拉流开关热应用失败：' + err.message);
      }
      // 拉流进程按新模式强刷（旧模式拉起的 ffmpeg 要停掉/按需重启）
      try {
        require('../media/rtsp-proxy').reload(cfg, channels, true);
      } catch (err) {
        log.warn('刷新 RTSP 拉流代理失败：' + (err && err.message ? err.message : err));
      }
    } else if (changed.includes('RETENTION_DAYS')) {
      const hot = await mt.patchRecordRetention(cfg, channels, v.values.RETENTION_DAYS);
      if (!hot) log.warn('保留天数未能热更新到引擎运行中的 path，将在下次通道变更或引擎重启时生效');
    }

    try {
      db.get().run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
        Date.now(), me.id, me.username, 'settings-save', file, changed.join(',') || '无变更', ctx.ip || '');
    } catch (_) {}
    log.info('系统设置已保存：' + (changed.join(',') || '无变更') + ' → ' + file);

    // 端口与 TZ 由 cmd/main 在启动时注入 Node，运行期内不切换监听，明确告知需重启
    const needRestart = changed.filter((k) => ['TIMEZONE', 'ALT_PORT', 'HTTPS_ENABLED', 'HTTPS_PORT', 'RTSP_PORT', 'HLS_PORT', 'API_PORT'].includes(k));
    return {
      ok: true,
      file,
      changed,
      needRestart,
      engine,
      settings: settings.toPublic(v.values, cfg, file),
      message: needRestart.length
        ? '已保存。端口/时区需在应用中心「停止 → 启动」后完全生效。'
        : '已保存并即时生效。',
    };
  });

  app.get('/api/system/storage', (ctx) => {
    requireAuth(ctx);
    const disk = diskOf(cfg.videoDir);
    const d = db.get();
    const recBytes = d.get('SELECT COALESCE(SUM(size),0) AS s, COUNT(*) AS c FROM recordings WHERE deleted=0');
    const perCh = d.all(
      `SELECT c.idx, c.name, COALESCE(SUM(r.size),0) AS bytes, COUNT(r.id) AS files
       FROM channels c LEFT JOIN recordings r ON r.channel_id=c.id AND r.deleted=0
       GROUP BY c.id ORDER BY c.idx`
    );

    // 预计可录天数：优先用最近 7 天真实占用推算，没录像时按 4 Mbps/路估算并标明口径
    const since = Date.now() - 7 * 86400000;
    const recent = d.get('SELECT COALESCE(SUM(size),0) AS s, MIN(start_ts) AS f FROM recordings WHERE deleted=0 AND start_ts>?', since);
    const chCount = d.get('SELECT COUNT(*) AS c FROM channels WHERE enabled=1').c || 0;
    let estimate = null;
    if (disk) {
      if (recent && recent.s > 0 && recent.f) {
        const days = Math.max(1, (Date.now() - recent.f) / 86400000);
        estimate = { days: Math.floor(disk.avail / (recent.s / days)), basis: 'history', dailyBytes: Math.round(recent.s / days) };
      } else if (chCount) {
        const daily = chCount * 4 * 1024 * 1024 / 8 * 86400;
        estimate = { days: Math.floor(disk.avail / daily), basis: 'nominal', dailyBytes: Math.round(daily) };
      }
    }

    return {
      ok: true,
      videoDir: cfg.videoDir,
      disk,
      volumes: fnos.volumes(cfg),
      disks: fnos.blockDevices(),
      candidates: fnos.candidateVideoDirs(cfg),
      indexed: { bytes: recBytes.s || 0, files: recBytes.c || 0 },
      perChannel: perCh,
      channelCount: chCount,
      estimate,
      diskState: scheduler.getDiskState(),
      retentionDays: cfg.record.defaultRetentionDays,
      diskFullPolicy: cfg.diskFullPolicy,
      archive: offload.stats(),
    };
  });

  /* ---------------- 录像归档（本地缓冲 + 局域网 SMB/NFS 挂载目录） ---------------- */

  function archivePublic() {
    const ac = offload.readConfig();
    return {
      ok: true,
      config: {
        mode: ac.mode, fsDir: ac.fsDir, enabled: ac.enabled,
        hotMaxGB: ac.hotMaxGB, hotDays: ac.hotDays,
        concurrency: ac.concurrency, keepDays: ac.keepDays,
        clipMaxMin: ac.clipMaxMin, cacheGB: ac.cacheGB,
      },
      stats: offload.stats(ac),
      videoDirs: fnos.candidateVideoDirs(cfg),
    };
  }

  app.get('/api/system/archive', (ctx) => {
    requireAuth(ctx);
    return archivePublic();
  });

  app.put('/api/system/archive', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const patch = ctx.body || {};
    const fields = ['mode', 'fsDir', 'hotMaxGB', 'hotDays', 'concurrency', 'keepDays', 'clipMaxMin'];
    const p = {};
    for (const k of fields) if (patch[k] !== undefined) p[k] = patch[k];
    const r = offload.saveConfig(p);
    if (!r.ok) {
      const e = new HttpError(400, '归档设置未保存：' + Object.values(r.errors).join('；'));
      e.fields = r.errors;
      throw e;
    }
    try {
      db.get().run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
        Date.now(), me.id, me.username, 'archive-save', r.cfg.fsDir || '', JSON.stringify(p).slice(0, 300), ctx.ip || '');
    } catch (_) {}
    log.info('归档设置已保存：模式=' + r.cfg.mode + '，目录=' + (r.cfg.fsDir || '—') +
      '，本地缓冲=' + r.cfg.hotMaxGB + ' GB，归档保留=' + r.cfg.keepDays + ' 天');
    return archivePublic();
  });

  app.post('/api/system/archive/test', async (ctx) => {
    requireRole(ctx, ['admin']);
    const dir = String((ctx.body && ctx.body.fsDir) || offload.readConfig().fsDir || '').trim();
    if (!dir || !path.isAbsolute(dir) || dir === '/' || dir.includes('..')) {
      throw new HttpError(400, '请填写归档目录的绝对路径（对端 NAS 共享挂载点）');
    }
    if (!settings.isAllowedDir(dir)) {
      throw new HttpError(400, '只允许飞牛存储卷 / 挂载点目录（/vol*、/mnt/*、/volume*、/media/* 或已授权目录）');
    }
    const r = await archiveFs.test(dir);
    return r.ok
      ? { ok: true, dir, message: '测试写入成功（写入 / 落位 / 读回 / 删除 均正常）' }
      : { ok: false, dir, error: r.error || '测试写入失败' };
  });

  /** 立即跑一轮归档（上传排队段 + 清理） */
  app.post('/api/system/archive/run', async (ctx) => {
    requireRole(ctx, ['admin']);
    const ac = offload.readConfig();
    if (!ac.enabled) throw new HttpError(400, '归档尚未启用（先在设置里选「归档到挂载目录」并保存）');
    const r = await offload.trigger(cfg);
    return { ok: true, summary: r,
      message: '本轮：上传 ' + (r.uploaded || 0) + ' 段，失败 ' + (r.failed || 0) +
        '，待封口 ' + (r.wait || 0) + '，缺失 ' + (r.missing || 0) +
        '，本地清理 ' + (r.localRemoved || 0) + '，归档到期清理 ' + (r.keepRemoved || 0) };
  });

  /** 存量回填：开启归档前已索引的本地录像全部入队 */
  app.post('/api/system/archive/backfill', (ctx) => {
    requireRole(ctx, ['admin']);
    const ac = offload.readConfig();
    if (!ac.enabled) throw new HttpError(400, '归档尚未启用');
    const n = offload.backfill();
    return { ok: true, queued: n, message: '已把 ' + n + ' 段历史录像加入归档队列（每 30 秒自动处理 3 段）' };
  });

  // 按目录实际占用（可能较慢，前端按需调用）
  app.get('/api/system/usage', (ctx) => {
    requireAuth(ctx);
    const per = [];
    let total = 0, files = 0;
    try {
      const dirs = fs.readdirSync(cfg.videoDir, { withFileTypes: true }).filter((e) => e.isDirectory());
      for (const e of dirs) {
        const r = dirSize(path.join(cfg.videoDir, e.name), 2);
        total += r.bytes;
        files += r.files;
        per.push({ path: e.name, bytes: r.bytes, files: r.files });
      }
    } catch (_) {}
    return { ok: true, total, files, per, disk: diskOf(cfg.videoDir) };
  });

  app.get('/api/system/logs', (ctx) => {
    requireRole(ctx, ['admin']);
    const n = Math.min(2000, parseInt(ctx.query.lines, 10) || 300);
    const file = log.file();
    if (!file || !fs.existsSync(file)) return { ok: true, lines: [] };
    try {
      const buf = fs.readFileSync(file);
      const text = buf.toString('utf8');
      const lines = text.split(/\r?\n/).filter(Boolean);
      return { ok: true, total: lines.length, lines: lines.slice(-n) };
    } catch (e) {
      throw new HttpError(500, '读取日志失败：' + e.message);
    }
  });

  app.get('/api/system/audit', (ctx) => {
    requireRole(ctx, ['admin']);
    const n = Math.min(500, parseInt(ctx.query.limit, 10) || 100);
    const rows = db.get().all('SELECT * FROM audit ORDER BY id DESC LIMIT ?', n);
    return { ok: true, items: rows };
  });

  /* ---------------- 用户管理 ---------------- */

  app.get('/api/users', (ctx) => {
    requireRole(ctx, ['admin']);
    const rows = db.get().all('SELECT * FROM users ORDER BY id');
    return { ok: true, items: rows.map((r) => Object.assign(publicUser(r), {
      createdAt: r.created_at,
      lastLogin: r.last_login,
    })) };
  });

  app.post('/api/users', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const username = String(ctx.body.username || '').trim();
    const password = String(ctx.body.password || '');
    const role = String(ctx.body.role || 'viewer');
    const scope = String(ctx.body.channelScope || '');

    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) throw new HttpError(400, '用户名需 3-32 位字母数字');
    if (password.length < 8) throw new HttpError(400, '密码至少 8 位');
    if (!['admin', 'operator', 'viewer'].includes(role)) throw new HttpError(400, '角色不正确');

    const d = db.get();
    if (d.get('SELECT id FROM users WHERE username=?', username)) throw new HttpError(400, '用户名已存在');

    const r = d.run('INSERT INTO users (username,password,role,enabled,channel_scope,created_at) VALUES (?,?,?,?,?,?)',
      username, pass.hash(password), role, 1, scope, Date.now());
    d.run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
      Date.now(), me.id, me.username, 'user-add', username, role, ctx.ip || '');
    log.info('新增用户 ' + username + '（' + role + '）');
    return { ok: true, id: r.lastId };
  });

  app.put('/api/users/:id', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const id = Number(ctx.params.id);
    const d = db.get();
    const u = d.get('SELECT * FROM users WHERE id=?', id);
    if (!u) throw new HttpError(404, '用户不存在');

    const sets = [], params = [];
    if (ctx.body.role !== undefined) {
      if (!['admin', 'operator', 'viewer'].includes(ctx.body.role)) throw new HttpError(400, '角色不正确');
      sets.push('role=?'); params.push(ctx.body.role);
    }
    if (ctx.body.enabled !== undefined) {
      if (u.id === me.id && !ctx.body.enabled) throw new HttpError(400, '不能停用当前登录的账号');
      sets.push('enabled=?'); params.push(ctx.body.enabled ? 1 : 0);
    }
    if (ctx.body.channelScope !== undefined) {
      sets.push('channel_scope=?'); params.push(String(ctx.body.channelScope || ''));
    }
    if (ctx.body.password) {
      if (String(ctx.body.password).length < 8) throw new HttpError(400, '密码至少 8 位');
      sets.push('password=?'); params.push(pass.hash(ctx.body.password));
    }
    if (!sets.length) return { ok: true };
    params.push(id);
    d.run('UPDATE users SET ' + sets.join(', ') + ' WHERE id=?', ...params);
    d.run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
      Date.now(), me.id, me.username, 'user-edit', u.username, sets.join(','), ctx.ip || '');
    return { ok: true };
  });

  app.del('/api/users/:id', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const id = Number(ctx.params.id);
    if (id === me.id) throw new HttpError(400, '不能删除自己');
    const d = db.get();
    const u = d.get('SELECT * FROM users WHERE id=?', id);
    if (!u) throw new HttpError(404, '用户不存在');
    const admins = d.get('SELECT COUNT(*) AS c FROM users WHERE role=? AND enabled=1', 'admin').c;
    if (u.role === 'admin' && admins <= 1) throw new HttpError(400, '至少保留一个管理员');
    d.run('DELETE FROM users WHERE id=?', id);
    d.run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
      Date.now(), me.id, me.username, 'user-delete', u.username, '', ctx.ip || '');
    return { ok: true };
  });

  /* ---------------- 配置备份 / 恢复 ---------------- */

  // 随配置一起迁移的表：通道 / 用户 / 录像计划 / 设置（见 sys/backup-scope.js）。
  // 不包含 recordings / events / audit —— 那是运行数据，不是「配置」。
  // 列不写死：按 PRAGMA table_info 动态取当前库的列，不然 db.js 再加列（v2/v4 就漏过 6 列）恢复时整列回默认值。

  // 导出：nvr.conf 原文 + 上述表的全部行。摄像机密码是密文，密钥不随包导出。
  app.get('/api/system/backup', (ctx) => {
    requireRole(ctx, ['admin']);
    const d = db.get();
    const file = settings.fileOf(cfg);
    let nvrConf = '';
    try { nvrConf = fs.readFileSync(file, 'utf8'); } catch (_) {}
    const tables = backupScope.selectAll(d);
    const uv = (d.get('PRAGMA user_version') || {}).user_version || 0;
    const out = {
      product: 'OneNVR',
      type: 'config-backup',
      appVersion: deps.version,
      userVersion: uv,
      exportedAt: new Date().toISOString(),
      nvrConf,
      tables,
    };
    // 摄像机凭据密钥（2.1.13 起随导出，受「包含摄像机凭据密钥」开关控制）：
    // 通道 URL 与恢复码都是这把 key 加密的，不带它跨机 / 重装后整批密文解不开。
    try {
      if (backupJson.readCfg().backup_include_cred !== false) {
        const k = String(fs.readFileSync(cfg.credKeyFile, 'utf8') || '').trim();
        if (/^[0-9a-fA-F]{64}$/.test(k)) out.credKey = k;
      }
    } catch (_) {}
    return out;
  });

  // 导入：先写回 nvr.conf（逐行校验避免写坏），再事务重建表；
  // 端口 / 时区类改动需重启应用才完全生效（沿用设置页既有 UX）。
  app.post('/api/system/restore', (ctx) => {
    const me = requireRole(ctx, ['admin']);
    const b = ctx.body;
    if (!b || typeof b !== 'object') throw new HttpError(400, '文件不是合法配置备份');
    if (b.type !== 'config-backup') throw new HttpError(400, '这不是本应用的配置备份文件');
    if (!b.tables || typeof b.tables !== 'object') throw new HttpError(400, '备份缺少数据表');
    const d = db.get();
    const uv = (d.get('PRAGMA user_version') || {}).user_version || 0;
    if (Number(b.userVersion) > Number(uv)) {
      throw new HttpError(400, '备份来自更高版本（' + (b.appVersion || '') +
        '），无法恢复到当前版本 ' + deps.version);
    }

    // 1) nvr.conf 原样写回，先逐行校验
    if (typeof b.nvrConf === 'string') {
      for (const ln of b.nvrConf.split(/\r?\n/)) {
        const s = ln.trim();
        if (!s || s.startsWith('#')) continue;
        const i = s.indexOf('=');
        if (i <= 0 || !s.slice(0, i).trim()) {
          throw new HttpError(400, 'nvr.conf 含有非法行：' + s);
        }
      }
      const file = settings.fileOf(cfg);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp.' + process.pid;
      fs.writeFileSync(tmp, b.nvrConf, 'utf8');
      fs.renameSync(tmp, file);
    }

    // 1.5) 摄像机凭据密钥：与备份里不同才写回（旧值留 .bak-<时间>），并清掉 secret 的
    //      进程内密钥缓存；否则恢复回来的通道密码 / 恢复码全都解不开
    const credRes = backupJson.applyCredKey(cfg, b.credKey);

    // 2) SQLite 表按备份重建（先删后插，置于事务内；列按当前库动态取，见 backup-scope.js）
    d.tx(() => {
      backupScope.restoreAll(d, b.tables);
    });

    // 3) 非端口类配置立即映射到运行时（端口 / 时区仍建议重启）
    try { settings.applyTo(cfg, settings.read(cfg).values); } catch (_) {}

    // 4) 审计
    try {
      d.run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
        Date.now(), me.id, me.username, 'config-restore', String(b.appVersion || ''),
        'channels/users/schedules/settings', ctx.ip || '');
    } catch (_) {}
    log.info('配置已恢复（来自 ' + (b.appVersion || '未知版本') + '）');
    return {
      ok: true,
      appVersion: b.appVersion,
      needRestart: true,
      message: '配置已恢复。请在飞牛「应用中心 → OneNVR」停止并重新启动，使端口 / 时区等改动完全生效。' +
        (Number(b.userVersion) !== Number(uv) ? '（备份版本与当前数据库版本不同，已尽量兼容恢复）' : '') +
        (credRes.restored ? '摄像机凭据密钥已随备份写回。' : '') +
        (credRes.warn ? credRes.warn + '。' : ''),
    };
  });
}

module.exports = { routes };
