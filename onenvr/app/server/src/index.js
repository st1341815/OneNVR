'use strict';

/**
 * NVR 内核入口
 * 组装：配置 → 日志 → 数据库 → 路由 → 流媒体引擎 → 录像计划
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const os = require('os');

const config = require('./config');
const settings = require('./sys/settings');
const log = require('./util/log');
const db = require('./db');
const httpUtil = require('./util/http');
const tlsutil = require('./util/tls');
const httpPolicy = require('./util/http-policy');
const auth = require('./api/auth');
const secret = require('./util/secret');
const recovery = require('./util/recovery');
const channelsApi = require('./api/channels');
const liveApi = require('./api/live');
const playbackApi = require('./api/playback');
const transcodeApi = require('./api/transcode');
const systemApi = require('./api/system');
const eventsApi = require('./api/events');
const recordStatusApi = require('./api/record-status');
const monitorApi = require('./api/monitor');
const mediamtx = require('./media/mediamtx');
const rtspProxy = require('./media/rtsp-proxy');
const transcode = require('./media/transcode');
const motion = require('./media/motion');
const pet = require('./media/pet');
const alerts = require('./sys/alerts');
const offload = require('./sys/offload');
const hlsProxy = require('./media/hls-proxy');
const webrtcProxy = require('./media/webrtc-proxy');
const scheduler = require('./scheduler');
const ipFollow = require('./net/ip-follow');
const { createMeter } = require('./util/bps');
const { healthDecision } = require('./util/health');
const cors = require('./util/cors');

const VERSION = require('../package.json').version;

const cfg = config.build();

// 飞牛建议应用自读持久化配置，而不是只依赖 cmd/main 注入的环境变量：
// 系统自动拉起、升级后重启等场景都能拿到同一份 ${TRIM_PKGETC}/nvr.conf。
try {
  const saved = settings.read(cfg);
  settings.applyTo(cfg, saved.values);
} catch (e) {
  console.warn('读取持久化配置失败，使用默认配置：' + e.message);
}

/** 运行时端口状态，供 /api/health 暴露（排障用） */
const runtime = { listen: null, altPort: null, tls: null };

/** 绑定端口；host 为空时交给 Node 选（IPv6 可用则双栈 ::，否则 0.0.0.0） */
function listenOn(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (e) => {
      server.removeListener('listening', onOk);
      reject(e);
    };
    const onOk = () => {
      server.removeListener('error', onError);
      resolve(server.address());
    };
    server.once('error', onError);
    server.once('listening', onOk);
    if (host) server.listen(port, host);
    else server.listen(port);
  });
}

/** 本机所有对外地址（跳过回环与 fe80 链路本地） */
function localAddrs() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if (a.internal) continue;
      if (a.family !== 'IPv4' && a.family !== 'IPv6') continue;
      if (a.family === 'IPv6' && /^fe80/i.test(a.address)) continue;
      out.push({ name, family: a.family, address: a.address });
    }
  }
  return out;
}

function banner() {
  log.info('==============================================');
  log.info(' NVR 内核 v' + VERSION + '  启动中');
  log.info(' 平台：' + process.platform + ' ' + process.arch + '   Node：' + process.version);
  log.info(' 数据目录：' + cfg.dataDir);
  log.info(' 录像目录：' + cfg.videoDir);
  log.info(' 配置文件：' + (cfg.configFile || '（无，使用默认值）'));
  log.info(' 监听：' + cfg.host + ':' + cfg.port);
  log.info('==============================================');
  if (cfg.configError) log.warn('配置文件解析失败：' + cfg.configError);
}

async function main() {
  config.ensureDirs(cfg);
  log.init(cfg.logDir);
  banner();

  db.open(cfg.dbFile);

  // 凭据加密：先确保密钥存在，再把存量明文 RTSP 地址就地加密（可重复执行，幂等）
  secret.loadKey(cfg.credKeyFile);
  const migrated = secret.migrate(db.get(), cfg.credKeyFile);
  if (migrated) log.info('已加密 ' + migrated + ' 个通道的存量摄像机凭据');

  const created = auth.initAdmin(cfg);
  if (created && created.generated) {
    log.warn('首次启动，管理员密码已生成到：' + path.join(cfg.dataDir, '初始管理员密码.txt'));
  }
  // 离线找回密码用的恢复码：首次启动生成一次，管理员可在网页里查看/重新生成
  recovery.ensure(cfg);

  const states = { map: {}, at: 0 };
  // 每次轮询之间的字节差 → 实测码率（引擎只给累计字节数，没有码率字段）
  const bpsMeter = createMeter();

  const app = httpUtil.createApp();
  app.use(auth.attach(cfg));

  /* ---------------- 健康检查（不鉴权，供飞牛探活） ----------------
   * 关键修复：过去一直硬编码 ok:true，导致引擎其实挂了、fnOS 仍判应用健康、不会自愈。
   * 现在改为真实反映引擎状态：
   *   - engine 是否真正在跑（mediamtx.isRunning + 带缓存的 ping，避免每次请求都打 API）
   *   - 已启用通道里有多少路实际在流（ready/standby）
   *   - 启动后 60s 宽限期内引擎未起算 "starting"，不算故障，避免 fnOS 在开机阶段误重启
   *   - 引擎彻底没起来（宽限期后）→ HTTP 503 + ok:false，fnOS 的 status 探活据此重启应用
   */
  let _pingCache = { at: 0, ok: false };
  let lastStreamAt = 0;
  async function livePing() {
    const now = Date.now();
    if (now - _pingCache.at < 3000) return _pingCache.ok;
    try { _pingCache.ok = await mediamtx.ping(cfg); } catch (_) { _pingCache.ok = false; }
    _pingCache.at = now;
    return _pingCache.ok;
  }
  function enabledChannelCount() {
    try { return db.get().get('SELECT COUNT(*) AS n FROM channels WHERE enabled=1').n || 0; }
    catch (_) { return 0; }
  }
  function onlineChannelCount() {
    // 统计「至少有主/子码流一路 ready 或 standby」的通道数，避免主+子双计
    const set = new Set();
    for (const name of Object.keys(states.map)) {
      const st = states.map[name];
      if (st && (st.ready || st.standby)) {
        const m = /^ch(\d+)/.exec(name);
        if (m) set.add(m[1]);
      }
    }
    return set.size;
  }
  async function buildHealth() {
    const uptime = Math.round(process.uptime());
    const engineRunning = mediamtx.isRunning() && (await livePing());
    const channels = enabledChannelCount();
    const streams = onlineChannelCount();
    const fresh = (Date.now() - states.at) < 8000;
    const dec = healthDecision({ engineRunning, channels, streams, uptime, lastStreamAt, statesFresh: fresh });
    return {
      body: {
        ok: dec.ok,
        status: dec.status,
        version: VERSION,
        tls: runtime.tls ? { port: runtime.tls.port, selfSigned: !!runtime.tls.selfSigned } : null,
        httpMode: httpPolicy.mode(cfg),
        uptime,
        engine: engineRunning ? 'running' : 'stopped',
        streams,
        channels,
        transcode: transcode.available(cfg).ok,
        transcoding: transcode.status(cfg).count,
        // 当前真正在拉流的 ffmpeg 路数（无人观看时应只余录像路）
        streaming: rtspProxy.status().filter((s) => s.running).length,
        db: true,
        time: Date.now(),
        listen: runtime.listen
          ? {
              port: cfg.port,
              family: runtime.listen.family,
              dualStack: runtime.listen.family === 'IPv6',
              altPort: runtime.altPort || null,
              addrs: localAddrs().map((a) => a.address),
            }
          : null,
      },
      http: dec.http,
    };
  }
  app.get('/api/health', async (ctx) => {
    const { body, http } = await buildHealth();
    // 返回 undefined 阻止框架自动补 200；由我们显式设置状态码（引擎挂时 503）
    httpUtil.sendJson(ctx.res, http, body);
  });

  const deps = { cfg, states, version: VERSION, runtime };
  auth.routes(app, cfg);
  channelsApi.routes(app, deps);
  liveApi.routes(app, deps);
  playbackApi.routes(app, deps);
  transcodeApi.routes(app, deps);
  systemApi.routes(app, deps);
  eventsApi.routes(app, deps);
  recordStatusApi.routes(app, deps);
  monitorApi.routes(app, deps);

  app.setErrorHandler((e, ctx) => {
    log.error('未捕获异常 ' + (ctx && ctx.req ? ctx.req.url : ''), e);
  });

  /* ---------------- 静态前端 ---------------- */
  const publicDir = path.join(config.SERVER_ROOT, 'public');
  const indexHtml = path.join(publicDir, 'index.html');

  const handler = (req, res) => {
    // 全局 CORS：手机 App 的 WebView 里，hls.js（页面内 XHR）拉直播流必须过
    // 跨域检查；API 虽然走 CapacitorHttp 原生通道绕过了跨域，媒体流绕不过。
    // 在入口统一补头 + 应答预检，/hls/、/api/、静态与回放文件全覆盖。
    cors.apply(res);
    if (cors.isPreflight(req)) { cors.preflight(res); return; }

    const url = req.url.split('?')[0];

    // 实况 HLS 反代。每次请求都告诉拉流代理「这一路有人在看」，
    // 没人请求的通道会在空闲若干秒后自动停掉 ffmpeg（录像路除外）。
    if (url.startsWith('/hls/')) {
      const m = /^\/hls\/([^/?]+)/.exec(url);
      if (m) {
        try { rtspProxy.touch(decodeURIComponent(m[1])); } catch (_) {}
      }
      hlsProxy.proxy(cfg, req, res);
      return;
    }

    // 实况 WebRTC(WHEP) 反代：握手是 HTTP，媒体走 UDP 直连（端口见 mediamtx.yml）。
    // 同样要 touch：一次 WHEP 握手只算「有人在看」一次，长会话的保活靠 poll 里
    // 认引擎的 webRTCSession reader（见 poll()），这里先把按需拉流立刻拉起来。
    if (url.startsWith('/webrtc/')) {
      const m = /^\/webrtc\/([^/?]+)/.exec(url);
      if (m) {
        try { rtspProxy.touch(decodeURIComponent(m[1])); } catch (_) {}
      }
      webrtcProxy.proxy(cfg, req, res);
      return;
    }

    if (url.startsWith('/api/')) {
      app.handle(req, res);
      return;
    }

    // 静态资源
    if (req.method === 'GET' || req.method === 'HEAD') {
      const abs = httpUtil.safeJoin(publicDir, url === '/' ? '/index.html' : url);
      if (abs && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        // 一律走 ETag 协商：改了文件立刻生效，未改则 304，不会拿到旧版前端
        httpUtil.serveFile(req, res, abs, { cache: 'no-cache' });
        return;
      }
      // 单页应用回退
      if (fs.existsSync(indexHtml)) {
        httpUtil.serveFile(req, res, indexHtml, { cache: 'no-cache' });
        return;
      }
      httpUtil.sendText(res, 404, '前端尚未安装');
      return;
    }

    res.writeHead(405);
    res.end();
  };

  /*
   * 明文入口（主端口与备用端口共用）：选「只跳转」时只回 301，页面 / 接口 /
   * 画面一律不再经明文传输。/api/health 例外——飞牛用 8080 探活，跳走会被判异常。
   * HTTPS 尚未就绪时 httpPolicy 会自动降级为正常响应，避免把人锁在门外。
   */
  const plainHandler = (req, res) => {
    if (httpPolicy.shouldRedirect(cfg, runtime, req.url)) {
      const loc = httpPolicy.redirectLocation(req, cfg, runtime);
      if (!loc) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Host header is not valid');
        return;
      }
      res.writeHead(301, { Location: loc, 'Cache-Control': 'no-store', 'Content-Length': '0' });
      res.end();
      return;
    }
    handler(req, res);
  };

  const secureHandler = (req, res) => {
    const h = httpPolicy.securityHeaders(cfg, runtime);
    if (h) for (const k of Object.keys(h)) res.setHeader(k, h[k]);
    handler(req, res);
  };

  const server = http.createServer(plainHandler);
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 70000;

  /*
   * 监听策略（很关键）：
   *   cfg.host 为默认的 0.0.0.0 时，**不传 host** 让 Node 自己选。
   *   Node 的行为是：系统支持 IPv6 就绑 :: （同时接受 IPv4 与 IPv6），
   *   否则回退 0.0.0.0。
   *   若显式写 0.0.0.0，则只监听 IPv4 —— 当访问域名只有 AAAA 记录
   *   （纯 IPv6）时，浏览器连的是 IPv6，而服务在 IPv6 上根本没有监听，
   *   结果就是「域名能解析但网页打不开」。
   */
  const wantHost = (cfg.host && cfg.host !== '0.0.0.0' && cfg.host !== '::') ? cfg.host : null;

  let listenInfo = null;
  listenInfo = await listenOn(server, cfg.port, wantHost);
  runtime.listen = listenInfo;

  const dualStack = !!(listenInfo && listenInfo.family === 'IPv6');
  log.info('HTTP 服务已就绪：端口 ' + cfg.port +
    (dualStack ? '（IPv4 + IPv6 双栈）' : '（仅 IPv4）'));

  // 列出本机可用地址，排障时一眼能看出该用哪个地址访问
  for (const a of localAddrs()) {
    log.info('  可访问地址：http://' + (a.family === 'IPv6' ? '[' + a.address + ']' : a.address) + ':' + cfg.port + '  (' + a.name + ')');
  }

  /* ---------------- 备用入口 ---------------- */
  let altInfo = null;
  let altServer = null;
  if (cfg.altPort && cfg.altPort !== cfg.port) {
    altServer = http.createServer(plainHandler);
    altServer.keepAliveTimeout = 65000;
    altServer.headersTimeout = 70000;
    try {
      altInfo = await listenOn(altServer, cfg.altPort, wantHost);
      runtime.altPort = cfg.altPort;
      log.info('备用入口已监听：端口 ' + cfg.altPort + '（主端口不可用时可临时改用）');
    } catch (e) {
      log.warn('备用端口 ' + cfg.altPort + ' 无法监听（' + (e.code || e.message) + '），已忽略');
      try { altServer.close(); } catch (_) {}
      altServer = null;
      altInfo = null;
    }
  }

  /* ---------------- HTTPS（与 HTTP 并行监听，互不影响） ---------------- */
  // 保留明文 HTTP：飞牛应用入口与内网旧地址都指向它，贸然切换会整站打不开。
  // HTTPS 另开一个端口，用户可自愿改用；证书优先用配置里的正式证书，否则自签名。
  let tlsServer = null;
  if (cfg.tls.enabled) {
    const t = tlsutil.ensure(cfg);
    if (!t.ok) {
      log.warn('HTTPS 未启用（' + (t.reason || 'unknown') + (t.error ? '：' + t.error : '') + '）');
    } else {
      try {
        tlsServer = https.createServer({ cert: t.cert, key: t.key, minVersion: 'TLSv1.2' }, secureHandler);
        tlsServer.keepAliveTimeout = 65000;
        tlsServer.headersTimeout = 70000;
        const ti = await listenOn(tlsServer, cfg.tls.port, wantHost);
        runtime.tls = { port: cfg.tls.port, selfSigned: !!t.selfSigned, family: ti && ti.family };
        log.info('HTTPS 服务已就绪：端口 ' + cfg.tls.port +
          (t.selfSigned ? '（自签名证书，浏览器首次会提示不受信任）' : '（正式证书）'));
        for (const a of localAddrs()) {
          if (a.family !== 'IPv4') continue;
          log.info('  加密访问地址：https://' + a.address + ':' + cfg.tls.port + '  (' + a.name + ')');
        }
      } catch (e) {
        log.warn('HTTPS 端口 ' + cfg.tls.port + ' 监听失败（' + (e.code || e.message) + '），已降级为仅 HTTP');
        try { if (tlsServer) tlsServer.close(); } catch (_) {}
        tlsServer = null;
        runtime.tls = null;
      }
    }
  }

  if (httpPolicy.mode(cfg) === 'redirect') {
    if (runtime.tls) {
      log.info('明文入口已设为「只跳转 HTTPS」：' + cfg.port + ' 除 /api/health 外一律 301 到 ' + cfg.tls.port);
    } else {
      log.warn('已设置「只跳转 HTTPS」，但 HTTPS 未就绪；明文入口暂时保持可用，避免无法访问');
    }
  }

  /* ---------------- 流媒体引擎 ---------------- */
  // MediaMTX 必须用明文 RTSP 拉流，这里在写配置前临时解密；配置文件本身 0600
  const rows = secret.decryptRows(
    db.get().all('SELECT * FROM channels ORDER BY idx'), cfg.credKeyFile);
  const r = await mediamtx.start(cfg, rows);
  // RTSP 拉流兼容层（默认开启）：ffmpeg 从摄像机取流后 RTMP 推给引擎。
  // 独立于引擎启动，即使引擎暂时未就绪，代理也会退避重连直到引擎可用。
  try { rtspProxy.reload(cfg, rows, true); } catch (e) {
    log.warn('RTSP 拉流代理启动失败：' + e.message);
  }
  if (r.started) {
    mediamtx.waitReady(cfg, 12000).then((ok) => {
      log.info(ok ? 'MediaMTX 已就绪' : 'MediaMTX 未在预期时间内就绪，请查看 media 日志');
      if (ok) {
        // 引擎就绪后立刻按计划校准一次，避免开机后要等下一个 30 秒 tick 才续录
        scheduler.evaluateRecord(cfg).catch((e) => log.warn('引擎就绪后校准录像失败：' + e.message));
        scheduler.enforceDiskPolicy(cfg).catch(() => {});
      }
    });
  } else {
    log.warn('MediaMTX 未启动（' + r.reason + '），实况与录像暂不可用');
  }

  /* ---------------- 状态轮询 ---------------- */
  async function poll() {
    const list = await mediamtx.listPaths(cfg);
    if (!list) {
      states.map = {};
      states.at = Date.now();
      return;
    }
    // 新版引擎的 paths/list 不再带 record 字段，录像状态改从配置接口取（一次请求拿全部）
    const confs = await mediamtx.listConfigPaths(cfg);
    const recMap = {};
    for (const c of confs || []) {
      if (c && c.name) recMap[c.name] = !!c.record;
    }
    const map = {};
    const sampledAt = Date.now();
    for (const p of list) {
      const bytes = p.bytesReceived || 0;
      // WebRTC 会话的保活：WHEP 握手只有一次请求，之后浏览器只发 UDP 媒体包，
      // 不会像 HLS 那样每秒来拉分片，所以「有人看」这件事只能从引擎的 reader 上看。
      // 这里每轮 poll（3 秒）看到 webRTCSession 就续一次空闲计时，否则按需拉流的
      // ffmpeg 会在 20 秒后被当成「没人看」掐掉，画面直接黑。
      if (Array.isArray(p.readers) && p.readers.some((r) => r && /webrtc/i.test(String(r.type || '')))) {
        try { rtspProxy.touch(p.name); } catch (_) {}
      }
      map[p.name] = {
        ready: !!p.ready,
        readers: Array.isArray(p.readers) ? p.readers.length : 0,
        // tracks 在旧版是对象数组、新版是字符串数组（如 ["H264"]），两种都要认
        tracks: (p.tracks || []).map(function (t) {
          if (typeof t === 'string') return t;
          return t && (t.codec || t.type);
        }).filter(Boolean),
        bytes: bytes,
        bps: bpsMeter.sample(p.name, bytes, sampledAt),
        recording: recMap[p.name] !== undefined ? recMap[p.name] : !!p.record,
        // 流媒体引擎报出的拉流失败原因（不同版本字段略有差异，取不到就留给诊断接口）
        lastError: String(p.lastError || p.error || ''),
      };
    }
    // 按需拉流：把引擎 readers/录像状态喂给代理（录像路常驻、有人看的路保活）。
    // 主动停掉拉流的 path 标 standby —— 设备正常、只是没人看，不能误判成「离线」。
    try {
      rtspProxy.noteState(map);
      for (const s of rtspProxy.status()) {
        if (!s.standby) continue;
        if (!map[s.name]) {
          map[s.name] = { ready: false, readers: 0, tracks: [], bytes: 0, bps: 0, recording: false, lastError: '' };
        }
        map[s.name].standby = true;
      }
    } catch (e) {
      log.debug('RTSP 拉流代理状态同步失败：' + e.message);
    }
    states.map = map;
    states.at = Date.now();
    if (onlineChannelCount() > 0) lastStreamAt = Date.now();

    // 在线状态变化 → 记事件 + 推送。离线要持续 20 秒才算数，避免网络抖动刷屏。
    try {
      const chans = db.get().all('SELECT id,idx,name,enabled FROM channels');
      for (const ch of chans) {
        const name = mediamtx.pathName(ch, 'main');
        const st = map[name];
        alerts.markOnline(cfg, ch, !!(st && (st.ready || st.standby)), !!ch.enabled);
      }
    } catch (e) {
      log.debug('在线状态事件记录失败：' + e.message);
    }
  }
  poll();
  const pollTimer = setInterval(poll, 3000);
  pollTimer.unref();

  /* ---------------- IP 漂移自愈 ----------------
   * 摄像机被光猫/路由器重分配 IP 后，连续重连失败的通道自动按 ONVIF 序列号
   * 重新发现并跟随新地址。30 秒一轮，内部有冷却/退避，正常时不产生任何扫描。
   */
  const ipFollowTimer = setInterval(async () => {
    try {
      const res = await ipFollow.sweep(cfg, rtspProxy.status());
      if (res && res.updated && res.updated.length) {
        log.info('[IP自愈] 本轮跟随 ' + res.updated.length + ' 路：' +
          res.updated.map((u) => u.idx + ' ' + u.from + '→' + u.to).join('，'));
      }
    } catch (e) {
      log.debug('[IP自愈] 巡检异常：' + (e && e.message ? e.message : e));
    }
  }, 30000);
  ipFollowTimer.unref();
  // 启动后先回填老通道的设备身份（老版本添加的通道没有 device_uid），
  // 再跑一次巡检（等拉流稳定、能拿到 restarts 状态）。
  setTimeout(() => {
    ipFollow.backfillUids(cfg).catch(() => {});
  }, 15000).unref();
  setTimeout(() => {
    ipFollow.sweep(cfg, rtspProxy.status()).catch(() => {});
  }, 20000).unref();

  /* ---------------- 引擎看门狗（进程内自愈） ----------------
   * fnOS 的 checkport 只探 8080 端口，探不到引擎真实状态；这里在进程内兜底：
   *   - 引擎「以为在跑其实卡死」（API 不可达）→ rebuild 恢复；
   *   - 引擎整段未在运行（且已过启动宽限期）→ rebuild 恢复。
   * 注意：仅对「引擎自身故障」触发。所有相机都离线（API 仍可达、只是无流）不触发，
   * 避免无谓地打断录像。引擎崩溃由 mediamtx 的 exit 回调退避重启，这里再补一道网。
   */
  const engineWatchdog = setInterval(async () => {
    try {
      if (!mediamtx.isRunning()) {
        if (process.uptime() > 60) {
          log.warn('[看门狗] 引擎未在运行且已过启动宽限期，尝试重建');
          const rows = secret.decryptRows(
            db.get().all('SELECT * FROM channels ORDER BY idx'), cfg.credKeyFile);
          await mediamtx.rebuild(cfg, rows).catch((e) => log.error('[看门狗] 重建失败', e));
        }
        return;
      }
      if (!(await mediamtx.ping(cfg))) {
        log.warn('[看门狗] 引擎标记为运行但 API 不可达，判定卡死，重建');
        const rows = secret.decryptRows(
          db.get().all('SELECT * FROM channels ORDER BY idx'), cfg.credKeyFile);
        await mediamtx.rebuild(cfg, rows).catch((e) => log.error('[看门狗] 重建失败', e));
      }
    } catch (e) {
      log.error('[看门狗] 异常', e);
    }
  }, 15000);
  engineWatchdog.unref();

  /* ---------------- 录像计划 ---------------- */
  scheduler.start(cfg);
  // 录像归档（本地缓冲 + 局域网归档目录）：未启用时 tick 只做一次配置读取
  offload.start(cfg);

  /* ---------------- 录像监控（断流巡检 / 每日日报 / 源端巡检） ----------------
   * 数据来自 recordings 索引与通道表；推送走 sys/notify 的多通道层。
   * 自身健康快照同步给源端巡检：url 留空时它巡检的是 OneNVR 自己。
   */
  const selfHealth = () => ({
    engine: mediamtx.isRunning() ? 'running' : 'stopped',
    streams: onlineChannelCount(),
    channels: enabledChannelCount(),
    db: true,
    time: Date.now(),
  });
  monitorApi.start(Object.assign({}, deps, { selfHealth }));

  /* ---------------- 移动侦测 ---------------- */
  // 侦测到动作 → 记事件 + 推送 + 让这一路进入「事件录像」保持状态。
  let lastKick = 0;
  motion.setHandler((ch, info) => {
    try {
      // 事件只按段记（info.newEpisode）；但 hold 每帧命中都要刷新，
      // 否则人一直在画面里时录像只录第一分钟就断了（2.1.17）。
      if (info.newEpisode) alerts.motion(cfg, ch, info.score, info.at);
      // 2.1.23：命中同时记移动侦测区间（motion_spans），回放打标与空白预录段清理都按它
      scheduler.noteMotion(mediamtx.pathName(ch, 'main'), ch.id, info.at);
      // 保持时间每命中一次都要刷新，但不必每次都跑一遍计划评估
      if (Date.now() - lastKick > 5000) {
        lastKick = Date.now();
        scheduler.evaluateRecord(cfg).catch(() => {});
      }
    } catch (e) {
      log.warn('移动侦测处理失败：' + e.message);
    }
  });

  const syncMotion = () => {
    try {
      const rows = secret.decryptRows(db.get().all('SELECT * FROM channels'), cfg.credKeyFile);
      motion.sync(cfg, rows);
    } catch (e) {
      log.warn('移动侦测同步失败：' + e.message);
    }
  };
  syncMotion();
  // 通道增删/改灵敏度后最多 30 秒生效，不必为此在保存接口里到处埋回调
  const motionTimer = setInterval(syncMotion, 30000);
  motionTimer.unref();

  /* ---------------- 宠物检测（猫 / 狗） ----------------
   * 只回答「画面里有没有宠物」，不做次数/时长统计。
   * 命中 → 记一条 pet 事件（静默 20 秒才算新的一次出现）+ 复用移动侦测那一套
   * 事件录像 hold 与 motion_spans（回放「仅事件录像」筛选靠它）。
   */
  pet.setHandler((ch, info) => {
    try {
      if (info.newEpisode) alerts.pet(cfg, ch, info.label, info.conf, info.at);
      scheduler.noteMotion(mediamtx.pathName(ch, 'main'), ch.id, info.at);
      if (Date.now() - lastKick > 5000) {
        lastKick = Date.now();
        scheduler.evaluateRecord(cfg).catch(() => {});
      }
    } catch (e) {
      log.warn('宠物检测处理失败：' + e.message);
    }
  });

  const syncPet = () => {
    try {
      const rows = secret.decryptRows(db.get().all('SELECT * FROM channels'), cfg.credKeyFile);
      pet.sync(cfg, rows);
    } catch (e) {
      log.warn('宠物检测同步失败：' + e.message);
    }
  };
  syncPet();
  const petTimer = setInterval(syncPet, 30000);
  petTimer.unref();

  /* ---------------- 优雅退出 ---------------- */
  let shuttingDown = false;
  function shutdown(sig) {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('收到 ' + sig + '，正在停止…');
    clearInterval(pollTimer);
    clearInterval(ipFollowTimer);
    clearInterval(motionTimer);
    clearInterval(petTimer);
    scheduler.stop();
    offload.stop();
    monitorApi.stop();
    motion.stopAll();
    pet.stopAll();
    // 先停 ffmpeg 再停引擎：转码进程推流依赖 MediaMTX，倒过来会留下孤儿进程
    transcode.stopAll();
    rtspProxy.stopAll();
    mediamtx.stop();
    try { server.close(); } catch (_) {}
    if (altServer) { try { altServer.close(); } catch (_) {} }
    if (tlsServer) { try { tlsServer.close(); } catch (_) {} }
    setTimeout(() => {
      db.get().close();
      log.info('已退出');
      process.exit(0);
    }, 600).unref();
  }
  ['SIGINT', 'SIGTERM', 'SIGHUP'].forEach((s) => process.on(s, () => shutdown(s)));
  process.on('uncaughtException', (e) => log.error('未捕获异常', e));
  process.on('unhandledRejection', (e) => log.error('未处理的 Promise 拒绝', e));
}

main().catch((e) => {
  log.error('启动失败', e);
  process.exit(1);
});
