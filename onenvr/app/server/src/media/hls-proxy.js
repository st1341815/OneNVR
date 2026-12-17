'use strict';

/**
 * HLS 反向代理：把 MediaMTX 的 8888 端口收敛到本服务的 /hls 前缀下，
 * 这样飞牛只需要暴露一个 8080 端口，无需额外开端口/做端口映射。
 *
 * 【会话协商为什么要放在服务端】
 * MediaMTX 的 HLS 用两段 cookie 做防盗链：
 *   1) 首次请求 index.m3u8 → 302 到 ?cookieCheck=1 并下发 cookieCheck；
 *   2) 带 cookieCheck 再请求 → 200，同时下发 hlsSession；
 *   3) 之后所有 media playlist / 分片请求都必须带 hlsSession，否则 401。
 * 浏览器可以用 cookie jar 走完这三步，但 **安卓原生 VideoView / MediaPlayer
 * 不会保存跨请求的 Set-Cookie**，手机端 APK 因此永远停在 401「session not found」，
 * 表现为「看不了画面」。所以这里由反代自己维护会话 cookie：
 *   - 请求 MediaMTX 时自动补 cookieCheck / hlsSession；
 *   - 302 cookieCheck 由反代内部跟随，客户端直接拿到 200 m3u8；
 *   - 401 会话过期时自动重新协商一次。
 * 客户端自带同名 cookie 时以客户端为准（不影响浏览器 hls.js 的既有链路）。
 *
 * 【纯 HTTP 兼容】MediaMTX 默认下发 `HttpOnly; Secure; SameSite=None; Partitioned`，
 * 纯 HTTP 下浏览器会丢弃 Secure cookie，因此所有响应统一改写为可保存的形式。
 */

const http = require('http');
const log = require('../util/log');
const rtspProxy = require('./rtsp-proxy');

const PREFIX = '/hls';
const HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade'];
const SESSION_TTL = 6 * 60 * 60 * 1000;
const SESSION_MAX = 512;

/** clientKey -> { cookies: {cookieCheck, hlsSession}, at } */
const sessions = new Map();

function clientKey(req) {
  const ip = (req.socket && req.socket.remoteAddress) || '?';
  return ip + '|' + String(req.headers['user-agent'] || '').slice(0, 80);
}

function parseCookie(str) {
  const out = {};
  for (const part of String(str || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function serializeCookie(obj) {
  return Object.keys(obj).map((k) => k + '=' + obj[k]).join('; ');
}

function collectSetCookie(headers) {
  const out = {};
  for (const s of [].concat(headers['set-cookie'] || [])) {
    const kv = String(s).split(';')[0];
    const i = kv.indexOf('=');
    if (i > 0) out[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  }
  return out;
}

function sessionOf(key) {
  let s = sessions.get(key);
  if (s && Date.now() - s.at > SESSION_TTL) {
    sessions.delete(key);
    s = null;
  }
  if (!s) {
    if (sessions.size > SESSION_MAX) sessions.clear();
    s = { cookies: {}, at: Date.now() };
    sessions.set(key, s);
  }
  return s;
}

/** 客户端自带的 cookie 优先，反代只补缺的；cookieCheck 恒为 1（跳过首次 302） */
function cookieFor(key, original) {
  const own = parseCookie(original);
  const jar = sessionOf(key).cookies;
  for (const k of Object.keys(jar)) if (!own[k]) own[k] = jar[k];
  if (!own.cookieCheck) own.cookieCheck = '1';
  return serializeCookie(own);
}

function filterHeaders(h) {
  const out = {};
  for (const k of Object.keys(h)) {
    if (!HOP.includes(k.toLowerCase())) out[k] = h[k];
  }
  return out;
}

/**
 * 把 MediaMTX 下发的 Set-Cookie 改写为纯 HTTP 也能保存的形式：
 * 去掉 Secure / Partitioned，SameSite=None 改为 Lax（None 必须配 Secure）。
 */
function safeHeaders(h) {
  const out = filterHeaders(h);
  if (out['set-cookie']) {
    out['set-cookie'] = [].concat(out['set-cookie']).map((s) => String(s)
      .replace(/;\s*Secure\b/ig, '')
      .replace(/;\s*Partitioned\b/ig, '')
      .replace(/SameSite=None/ig, 'SameSite=Lax'));
  }
  return out;
}

/**
 * 把 playlist 里的相对 / 根相对地址改写成「绝对地址」。
 *
 * 【为什么必须绝对地址】
 * 手机端 WebView 的页面源是 http://localhost，但 HLS 流在 http://<nas>:8080。
 * hls.js 拿到 playlist 里的相对地址（如 video1_stream.m3u8、分片、#EXT-X-MAP 的 init）
 * 时，会按「页面源」(http://localhost) 拼出 http://localhost/video1_stream.m3u8，
 * 直接 404。桌面因为页面源与流同源（都是 nas:8080）所以看似正常，手机端必黑屏。
 * 这里统一改写成 http(s)://<host>/hls/<stream>/... 的绝对地址，任何客户端都能直连。
 *
 * @param {string} body      playlist 原文
 * @param {string} prefix    HLS 路径前缀，如 /hls
 * @param {string} basePath  stream 目录，如 /hls/ch01/（相对地址补这里）
 * @param {string} absBase   方案+主机，如 http://192.168.1.222:8080
 */
function rewriteM3u8(body, prefix, basePath, absBase) {
  const abs = function (uri) {
    if (/^[a-z][a-z0-9+.\-]*:\/\//i.test(uri)) return uri;        // 已是绝对地址
    if (uri.charAt(0) === '/') {                                   // 服务器根相对
      return uri.indexOf(prefix) === 0 ? absBase + uri : absBase + prefix + uri;
    }
    return absBase + basePath + uri;                                // 相对：补 stream 目录
  };
  return body.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.charAt(0) === '#') {
      // #EXT-X-MAP / #EXT-X-I-FRAMES-ONLY / #EXT-X-KEY / #EXT-X-MEDIA 里的 URI="..."
      return line.replace(/URI="([^"]*)"/g, function (_, u) { return 'URI="' + abs(u) + '"'; });
    }
    return abs(t);
  }).join('\n');
}

function proxy(cfg, req, res) {
  const rel = req.url.startsWith(PREFIX) ? req.url.slice(PREFIX.length) : req.url;
  const target = rel || '/';
  const key = clientKey(req);
  const port = cfg.mediamtx.hlsPort;
  const m = /^\/([^/?]+)/.exec(target);
  let streamName = '';
  try { streamName = m ? decodeURIComponent(m[1]) : ''; } catch (_) {}
  // publisher 刚被按需拉起时，引擎会先回 404；这段时间内部重试，客户端无感。
  // 0.3.24：真机实测 H.265 子码流首屏约 21 秒（copy 失败→libx264 重推→首个分片），
  // 原 16×500ms=8 秒远不够，扩到 60×500ms=30 秒，与 isStarting() 窗口对齐。
  const boot = streamName && rtspProxy.isStarting(streamName) ? 60 : 0;

  // 【0.3.24】首屏窗口里的「挂起式请求」保活。
  // MediaMTX 在 publisher 还没 ready 时会把 index.m3u8 请求挂住等首个分片，
  // 而不是立刻回 404。这段时间客户端不会再发第二个请求，index.js 的 touch
  // 也就不会再来，空闲巡检会把刚拉起的 ffmpeg 掐掉 → 首屏死锁。
  // 这里每秒主动续期一次，直到响应完成或客户端断开；最多 60 秒兜底。
  let keepAlive = null;
  if (boot > 0 && streamName) {
    let ticks = 0;
    keepAlive = setInterval(() => {
      ticks++;
      if (res.destroyed || res.writableEnded || ticks > 60) {
        if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
        return;
      }
      rtspProxy.touch(streamName);
    }, 1000);
    const clearKeepAlive = () => {
      if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
    };
    res.once('close', clearKeepAlive);
    res.once('finish', clearKeepAlive);
  }

  function baseHeaders(cookie, path) {
    const headers = filterHeaders(req.headers);
    headers.host = '127.0.0.1:' + port;
    headers.cookie = cookie;
    // 内部重试时不能沿用原请求的 method/path 语义
    headers.accept = headers.accept || '*/*';
    return { host: '127.0.0.1', port, method: req.method, path, headers };
  }

  function forward(path, cookie, done, depth, boot) {
    const pr = http.request(baseHeaders(cookie, path), (r) => {
      const fresh = collectSetCookie(r.headers);
      if (Object.keys(fresh).length) {
        const s = sessionOf(key);
        s.cookies = Object.assign({}, s.cookies, fresh);
        s.at = Date.now();
        sessions.set(key, s);
      }

      // ① cookieCheck 302：反代内部跟随，客户端永远看到 200
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location &&
          /cookieCheck/i.test(String(r.headers.location)) && depth < 3) {
        r.resume();
        forward(String(r.headers.location), cookieFor(key, ''), done, depth + 1, boot);
        return;
      }

      // ② 会话失效：重新协商 hlsSession，再用新会话重试原请求
      if (r.statusCode === 401 && depth < 3) {
        r.resume();
        const s = sessionOf(key);
        delete s.cookies.hlsSession;
        s.at = Date.now();
        sessions.set(key, s);
        const m = /^\/([^/?]+)/.exec(path);
        const master = (m ? '/' + m[1] : '') + '/index.m3u8?cookieCheck=1';
        const nego = http.request({
          host: '127.0.0.1', port, method: 'GET', path: master,
          headers: { host: '127.0.0.1:' + port, cookie: 'cookieCheck=1', accept: '*/*' },
        }, (nr) => {
          const nc = collectSetCookie(nr.headers);
          if (Object.keys(nc).length) {
            const s2 = sessionOf(key);
            s2.cookies = Object.assign({}, s2.cookies, nc);
            s2.at = Date.now();
            sessions.set(key, s2);
          }
          nr.resume();
          forward(path, cookieFor(key, ''), done, depth + 1, boot);
        });
        nego.on('error', () => forward(path, cookieFor(key, ''), done, depth + 1, boot));
        nego.setTimeout(5000, () => {});
        nego.end();
        return;
      }

      // ③ 按需拉流首屏：publisher 刚被 touch 拉起、引擎 path 还没 ready 时，
      //    MediaMTX 会先回 404。hls.js 会自己重试，但安卓原生 VideoView 不会，
      //    必须由反代在这里兜住（500ms × 60 = 最多 30 秒），否则手机首屏黑屏。
      if (r.statusCode === 404 && boot > 0 && /\.m3u8(\?|$)/.test(path)) {
        r.resume();
        if (res.destroyed) return;
        // 内部重试不会经过 index.js 的 touch，这里必须自己续期，
        // 否则 ffmpeg 会在启动窗口里被「空闲回收」误停，永远等不到画面。
        if (streamName) rtspProxy.touch(streamName);
        setTimeout(() => forward(path, cookie, done, depth, boot - 1), 500);
        return;
      }

      done(r);
    });

    // LL-HLS 的阻塞式请求会挂很久，这里只限制「连不上」的情况
    pr.setTimeout(30000, () => {});
    pr.on('error', (e) => {
      log.debug('HLS 代理失败 ' + path + ': ' + e.message);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('实况服务未就绪');
    });

    if (req.method === 'POST' || req.method === 'PUT') req.pipe(pr);
    else pr.end();
  }

  forward(target, cookieFor(key, req.headers.cookie || ''), (r) => {
    const ct = String(r.headers['content-type'] || '');
    const isPlaylist = /mpegurl/i.test(ct) || /\.m3u8(\?|$)/.test(target);

    // 非 cookieCheck 的普通重定向：Location 必须加回 /hls 前缀
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
      const out = safeHeaders(r.headers);
      out.location = String(r.headers.location).startsWith('/')
        ? PREFIX + r.headers.location
        : r.headers.location;
      try { res.writeHead(r.statusCode, out); } catch (_) {}
      r.resume();
      res.end();
      return;
    }

    if (isPlaylist) {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        let body = Buffer.concat(chunks).toString('utf8');
        // 绝对地址所需的「方案+主机」与 stream 目录，确保手机端跨源也能直连
        const proto = req.headers['x-forwarded-proto']
          || (req.socket && req.socket.encrypted ? 'https' : 'http');
        const absBase = proto + '://' + (req.headers.host || ('127.0.0.1:' + port));
        const basePath = PREFIX + '/' + (streamName || '') + '/';
        body = rewriteM3u8(body, PREFIX, basePath, absBase);
        const buf = Buffer.from(body, 'utf8');
        const out = safeHeaders(r.headers);
        out['content-length'] = buf.length;
        out['cache-control'] = 'no-cache';
        delete out['content-encoding'];
        try {
          res.writeHead(r.statusCode || 200, out);
          res.end(buf);
        } catch (_) {}
      });
      return;
    }

    try {
      res.writeHead(r.statusCode || 200, safeHeaders(r.headers));
    } catch (_) {}
    r.pipe(res);
  }, 0, boot);
}

module.exports = { proxy };
