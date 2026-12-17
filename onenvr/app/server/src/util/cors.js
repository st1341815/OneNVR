'use strict';

/**
 * 全局 CORS（0.3.40）。
 *
 * 背景：手机端 0.1.18 起直播改用 WebView 内 hls.js（页面内 XHR）。
 * API 请求由 CapacitorHttp 走原生连接、绕过了跨域限制，但 **媒体流绕不过**：
 *   - 直播 hls.js 用 XHR 拉 m3u8/分片 → 服务端没有 CORS 头 → 一律被拦
 *     （表现为「画面播放异常」，桌面同源不受影响）；
 *   - 回放 <video> 媒体请求不带 CORS 也能加载，但带不了 Authorization 头，
 *     依赖 cookie 或下面的「URL 参数 token」方案。
 *
 * 安全考量：这是局域网 NAS 服务，鉴权靠 Bearer token（登录才有），
 * 放开 Origin 为 * 不会泄露跨站凭据（我们不发 credential cookie 给第三方）。
 * 桌面网页与本服务同源，CORS 头对同源请求无副作用。
 */

const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Range, If-None-Match',
  // <video> 拖动依赖 Range 协商，浏览器要能读到这些响应头
  'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, Content-Disposition, ETag, Last-Modified',
  'Access-Control-Max-Age': '86400',
};

/** 给本次响应补齐 CORS 头（在任何 writeHead 之前调用都有效） */
function apply(res) {
  for (const k in HEADERS) {
    try { res.setHeader(k, HEADERS[k]); } catch (_) {}
  }
}

/** 浏览器对带自定义头（如 Authorization）的 XHR 会先发 OPTIONS 预检 */
function isPreflight(req) {
  return req.method === 'OPTIONS' && !!req.headers['access-control-request-method'];
}

/** 应答预检：204 + CORS 头，不进业务路由 */
function preflight(res) {
  res.writeHead(204, HEADERS);
  res.end();
}

module.exports = { apply, isPreflight, preflight, HEADERS };
