'use strict';

/**
 * 极简 HTTP 框架（零依赖）。
 * - 路由：支持 :param 占位符
 * - 请求体：JSON / 表单，10MB 上限
 * - 静态文件：ETag + Range（录像回放依赖 Range）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.m4s': 'video/iso.segment',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || null;
  }
}

function sendJson(res, status, obj) {
  // 响应头一旦发出就不能再写：录像回放里客户端拖动进度条会中途断开，
  // 此时任何兜底逻辑再写一次 JSON 都会抛 ERR_HTTP_HEADERS_SENT。
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = Buffer.from(String(text), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
  });
  res.end(body);
}

function readBody(req, limit) {
  const max = limit || 10 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        reject(new HttpError(413, '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function parseBody(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  const type = String(req.headers['content-type'] || '');
  if (type.includes('application/json')) {
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch (_) {
      throw new HttpError(400, '请求体不是合法 JSON');
    }
  }
  if (type.includes('application/x-www-form-urlencoded')) {
    const out = {};
    new URLSearchParams(buf.toString('utf8')).forEach((v, k) => { out[k] = v; });
    return out;
  }
  return buf;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  raw.split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    if (!k) return;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch (_) { out[k] = part.slice(i + 1).trim(); }
  });
  return out;
}

function compile(pattern) {
  const keys = [];
  const re = pattern
    .replace(/[.+*?^${}()|[\]\\]/g, '\\$&')
    .replace(/\/:([A-Za-z0-9_]+)/g, (_, k) => {
      keys.push(k);
      return '/([^/]+)';
    });
  return { re: new RegExp('^' + re + '/?$'), keys };
}

function createApp() {
  const routes = [];
  const middlewares = [];
  let onError = null;

  function add(method, pattern, handler) {
    const c = compile(pattern);
    routes.push({ method, re: c.re, keys: c.keys, handler });
  }

  const app = {
    get: (p, h) => add('GET', p, h),
    post: (p, h) => add('POST', p, h),
    put: (p, h) => add('PUT', p, h),
    patch: (p, h) => add('PATCH', p, h),
    del: (p, h) => add('DELETE', p, h),
    use: (fn) => { middlewares.push(fn); return app; },
    setErrorHandler: (fn) => { onError = fn; },
  };

  app.handle = async function handle(req, res) {
    const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    const pathname = decodeURIComponent(u.pathname);
    let matched = null;
    let params = {};

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(pathname);
      if (!m) continue;
      matched = r;
      params = {};
      r.keys.forEach((k, i) => { params[k] = m[i + 1]; });
      break;
    }

    if (!matched) {
      // 该方法下存在同路径路由 → 405
      const exists = routes.some((r) => r.re.test(pathname));
      sendJson(res, exists ? 405 : 404, {
        ok: false,
        error: exists ? '方法不被允许' : '接口不存在',
        path: pathname,
      });
      return;
    }

    const ctx = {
      req,
      res,
      params,
      query: Object.fromEntries(u.searchParams.entries()),
      url: u,
      body: {},
      user: null,
      ip: (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim(),
      cookies: parseCookies(req),
    };

    try {
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') {
        ctx.body = await parseBody(req);
      }
      for (const mw of middlewares) {
        await mw(ctx);
        if (ctx.res.writableEnded) return;
      }
      const ret = await matched.handler(ctx);
      // handler 直接返回对象 → 自动作为 JSON 响应
      if (ret !== undefined && !ctx.res.writableEnded && !ctx.res.headersSent) {
        sendJson(ctx.res, 200, ret);
      }
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status >= 500) {
        require('./log').error('接口异常 ' + req.method + ' ' + pathname, e);
      }
      if (onError && !(e instanceof HttpError)) {
        try { onError(e, ctx); } catch (_) {}
      }
      if (!res.headersSent) {
        sendJson(res, status, {
          ok: false,
          error: e.message || '服务器内部错误',
          code: e.code || undefined,
          fields: e.fields || undefined,
        });
      } else {
        try { res.end(); } catch (_) {}
      }
    }
  };

  return app;
}

/**
 * 静态文件服务。带 ETag / Range，可用于录像播放。
 */
function serveFile(req, res, filePath, opts) {
  // 上游代理可能已经接管了响应（回放取流成功后客户端又断开），
  // 这里绝不能二次 writeHead，否则抛 ERR_HTTP_HEADERS_SENT 把回放打断。
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const o = opts || {};
  let st;
  try {
    st = fs.statSync(filePath);
  } catch (_) {
    sendJson(res, 404, { ok: false, error: '文件不存在' });
    return;
  }
  if (!st.isFile()) {
    sendJson(res, 404, { ok: false, error: '不是文件' });
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const type = o.contentType || MIME[ext] || 'application/octet-stream';
  const etag = '"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';

  const headers = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': o.cache || 'no-cache',
    ETag: etag,
    'Last-Modified': new Date(st.mtimeMs).toUTCString(),
  };

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  const range = req.headers.range;
  if (o.range !== false && range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (m) {
      let start = m[1] === '' ? null : parseInt(m[1], 10);
      let end = m[2] === '' ? null : parseInt(m[2], 10);
      if (start === null && end !== null) {
        start = Math.max(0, st.size - end);
        end = st.size - 1;
      } else {
        if (start === null) start = 0;
        if (end === null || end >= st.size) end = st.size - 1;
      }
      if (start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + st.size });
        res.end();
        return;
      }
      res.writeHead(206, Object.assign({}, headers, {
        'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size,
        'Content-Length': end - start + 1,
      }));
      if (req.method === 'HEAD') { res.end(); return; }
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
  }

  headers['Content-Length'] = st.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(filePath).pipe(res);
}

/** 安全地把 URL 路径映射到目录内文件（防目录穿越） */
function safeJoin(root, relPath) {
  const clean = String(relPath || '/').split('?')[0].replace(/\\/g, '/');
  const norm = path.posix.normalize('/' + clean).replace(/^(\.\.[/\\])+/, '');
  const abs = path.join(root, norm);
  const rootAbs = path.resolve(root);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) return null;
  return abs;
}

function etagOf(buf) {
  return '"' + crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20) + '"';
}

module.exports = {
  createApp, HttpError, sendJson, sendText, readBody, parseBody,
  parseCookies, serveFile, safeJoin, etagOf, MIME,
};
