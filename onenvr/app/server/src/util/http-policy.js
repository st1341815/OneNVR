'use strict';

/**
 * 明文 HTTP 入口策略。
 *
 * 背景：应用默认同时监听 8080（HTTP）与 8443（自签 HTTPS）。飞牛应用中心的
 * 「打开」按钮与内网老地址都指向 8080，直接关掉会让整站打不开，所以提供
 * 「只跳转」模式：明文端口仍然监听，但除了探活接口外一律 301 到 HTTPS，
 * 页面、接口、画面都不再经明文传输，飞牛入口与探活照常可用。
 *
 * 这里只放纯函数，方便不启服务就能回归；index.js 负责把它们套到 server 上。
 */

// 飞牛用明文 8080 探活，这几个路径必须继续返回 200，不能被 301 带走
const PLAIN_EXEMPT = ['/api/health'];

function mode(cfg) {
  return String((cfg && cfg.httpMode) || 'both').toLowerCase() === 'redirect'
    ? 'redirect' : 'both';
}

/** 是否应把这次明文请求 301 到 HTTPS */
function shouldRedirect(cfg, runtime, url) {
  if (mode(cfg) !== 'redirect') return false;
  // HTTPS 没就绪时绝不跳转，否则用户会被导向一个不存在的端口、彻底访问不了
  if (!runtime || !runtime.tls || !runtime.tls.port) return false;
  const p = String(url || '').split('?')[0];
  return !PLAIN_EXEMPT.includes(p);
}

/**
 * 从 Host 头取出主机名（去掉原端口）。
 * 只放行域名 / IPv4 / 带方括号的 IPv6 字面量，拒绝 @、斜杠、协议等，
 * 避免把外部可控的 Host 拼成开放重定向。取不到就返回空串，由调用方拒绝请求。
 */
function hostOf(req) {
  const raw = String((req && req.headers && req.headers.host) || '').trim();
  if (!raw || raw.length > 253) return '';
  const v6 = raw.match(/^(\[[0-9a-fA-F:.]+\])(?::\d+)?$/);
  if (v6) return v6[1];
  const h = raw.replace(/:\d+$/, '');
  return /^[A-Za-z0-9.\-]+$/.test(h) ? h : '';
}

function redirectLocation(req, cfg, runtime) {
  const host = hostOf(req);
  if (!host || !runtime || !runtime.tls) return '';
  return 'https://' + host + ':' + runtime.tls.port + String(req.url || '/');
}

/**
 * HSTS 只在「正式证书 + 只跳转」时下发。
 * 自签证书下发 HSTS 会让浏览器长期强制 HTTPS，用户想退回明文排障都退不了。
 */
function securityHeaders(cfg, runtime) {
  if (mode(cfg) !== 'redirect') return null;
  if (!runtime || !runtime.tls || runtime.tls.selfSigned) return null;
  return { 'Strict-Transport-Security': 'max-age=15552000; includeSubDomains' };
}

module.exports = {
  mode, shouldRedirect, hostOf, redirectLocation, securityHeaders, PLAIN_EXEMPT,
};
