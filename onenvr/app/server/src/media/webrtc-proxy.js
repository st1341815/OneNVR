'use strict';

/**
 * WebRTC(WHEP) 反向代理：把 MediaMTX 的 8889 端口收敛到本服务的 /webrtc 前缀下。
 *
 * 为什么还要反代：MediaMTX 的 WebRTC 握手是 HTTP（WHEP：POST 一份 SDP offer 回来一份
 * answer），和 HLS 一样可以塞进 8080 单端口；真正需要另开端口的只有 ICE 的 UDP
 * （媒体包直连，不走 HTTP，没法反代）——那个在 mediamtx.yml 里绑 0.0.0.0 即可。
 *
 * 相对 HLS 简单很多：没有 cookie 协商、没有 m3u8 改写，只有三点：
 *   1) 请求体是 SDP 文本（Content-Type: application/sdp），原样转发；
 *   2) 响应 201 带 `Location: /<stream>/whep/<id>`，必须补回 /webrtc 前缀，
 *      否则浏览器后续 DELETE 关会话会打到 /ch01_sub/... 上去（404，会话泄漏）；
 *   3) 会话建立失败时 MediaMTX 会回 JSON 错误（如 "codecs not supported by client"），
 *      原样透传，前端据此回退 HLS。
 */

const http = require('http');
const log = require('../util/log');

const PREFIX = '/webrtc';
const HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade'];

function filterHeaders(h) {
  const out = {};
  for (const k of Object.keys(h)) {
    if (!HOP.includes(k.toLowerCase())) out[k] = h[k];
  }
  return out;
}

/** @param {object} cfg  @param {http.IncomingMessage} req @param {http.ServerResponse} res */
function proxy(cfg, req, res) {
  const port = cfg.mediamtx.webrtcPort;
  const rel = req.url.startsWith(PREFIX) ? req.url.slice(PREFIX.length) : req.url;
  const target = rel && rel.charAt(0) === '/' ? rel : '/' + (rel || '');

  const headers = filterHeaders(req.headers);
  headers.host = '127.0.0.1:' + port;
  delete headers['accept-encoding'];   // SDP 很小，别让引擎压缩（省得解压）

  const pr = http.request({
    host: '127.0.0.1', port, method: req.method, path: target, headers,
  }, (r) => {
    const out = filterHeaders(r.headers);
    if (out.location && out.location.charAt(0) === '/') {
      out.location = PREFIX + out.location;
    }
    if (!res.headersSent) {
      try { res.writeHead(r.statusCode || 200, out); } catch (_) {}
    }
    r.pipe(res);
  });

  pr.setTimeout(15000, () => {
    try { pr.destroy(new Error('timeout')); } catch (_) {}
  });
  pr.on('error', (e) => {
    log.debug('WebRTC 代理失败 ' + target + ': ' + e.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    }
    res.end(JSON.stringify({ status: 'error', error: 'WebRTC 服务未就绪' }));
  });

  if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT') req.pipe(pr);
  else pr.end();
}

module.exports = { proxy, PREFIX };
