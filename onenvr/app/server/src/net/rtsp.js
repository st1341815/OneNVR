'use strict';

/**
 * RTSP 探活/探测（纯 Node，无外部依赖）。
 * 兼容：rtsp / rtsps(TLS)、绝对 RTSP URI、Digest(MD5/SHA-256)、Basic、
 * IPv6 字面量。分辨率等深度信息交给 ffprobe（若系统有）。
 */

const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

function stripBrackets(h) {
  return String(h || '').replace(/^\[/, '').replace(/\]$/, '');
}

function bracketHost(h) {
  const s = String(h || '');
  return s.includes(':') && !s.startsWith('[') ? '[' + s + ']' : s;
}

function parseUrl(u) {
  try {
    const url = new URL(u);
    const secure = url.protocol === 'rtsps:';
    const port = parseInt(url.port, 10) || (secure ? 322 : 554);
    return {
      protocol: url.protocol,
      secure,
      host: stripBrackets(url.hostname),
      port,
      path: (url.pathname || '/') + (url.search || ''),
      username: decodeURIComponent(url.username || ''),
      password: decodeURIComponent(url.password || ''),
    };
  } catch (_) {
    return null;
  }
}

function absoluteUri(p) {
  return p.protocol + '//' + bracketHost(p.host) + ':' + p.port + (p.path || '/');
}

function hashtext(algorithm, s) {
  const name = /sha-?256/i.test(algorithm) ? 'sha256' : 'md5';
  return crypto.createHash(name).update(s).digest('hex');
}

function get(header, key) {
  const m = new RegExp('(?:^|[\\s,])' + key + '="?([^",\\r\\n]+)"?', 'i').exec(header || '');
  return m ? m[1].trim() : '';
}

function authLines(head) {
  return String(head || '').split(/\r?\n/)
    .filter((l) => /^www-authenticate\s*:/i.test(l))
    .map((l) => l.replace(/^www-authenticate\s*:\s*/i, ''));
}

function digestAuth(header, method, uri, user, passwd) {
  if (!user) return null;
  const realm = get(header, 'realm');
  const nonce = get(header, 'nonce');
  if (!realm || !nonce) return null;
  const algorithm = get(header, 'algorithm') || 'MD5';
  const qopRaw = get(header, 'qop');
  const qop = qopRaw.split(',').map((s) => s.trim()).filter((s) => s === 'auth' || s === 'auth-int').includes('auth') ? 'auth' : '';
  const opaque = get(header, 'opaque');
  const ha1 = hashtext(algorithm, user + ':' + realm + ':' + passwd);
  const ha2 = hashtext(algorithm, method + ':' + uri);
  const cnonce = crypto.randomBytes(8).toString('hex');
  const nc = '00000001';
  const response = qop
    ? hashtext(algorithm, ha1 + ':' + nonce + ':' + nc + ':' + cnonce + ':' + qop + ':' + ha2)
    : hashtext(algorithm, ha1 + ':' + nonce + ':' + ha2);
  let out = 'Digest username="' + user + '", realm="' + realm + '", nonce="' + nonce +
    '", uri="' + uri + '", response="' + response + '"';
  if (/sha-?256/i.test(algorithm)) out += ', algorithm=' + algorithm;
  if (qop) out += ', qop=' + qop + ', nc=' + nc + ', cnonce="' + cnonce + '"';
  if (opaque) out += ', opaque="' + opaque + '"';
  return out;
}

function authFor(head, method, uri, p) {
  const lines = authLines(head);
  const dig = lines.find((l) => /^digest\s/i.test(l));
  if (dig) {
    const a = digestAuth(dig, method, uri, p.username, p.password);
    if (a) return a;
  }
  const basic = lines.find((l) => /^basic\s/i.test(l));
  if (basic && p.username) {
    return 'Basic ' + Buffer.from(p.username + ':' + p.password, 'utf8').toString('base64');
  }
  return '';
}

let CSeq = 1;
function rtspRequest(sock, method, uri, extraHeaders) {
  const cseq = CSeq++;
  let msg = method + ' ' + uri + ' RTSP/1.0\r\nCSeq: ' + cseq + '\r\nUser-Agent: NVR-Core/0.4\r\n';
  for (const k of Object.keys(extraHeaders || {})) msg += k + ': ' + extraHeaders[k] + '\r\n';
  msg += '\r\n';
  sock.write(msg);
  return cseq;
}

/**
 * @returns {Promise<{online:boolean, code:string, reason:string, codec?:string,
 *   authFailed?:boolean, secure?:boolean, sdp?:string, elapsed:number}>}
 */
function probe(url, timeoutMs) {
  const t0 = Date.now();
  const p = parseUrl(url);
  if (!p) return Promise.resolve({ online: false, code: 'BADURL', reason: '地址格式不正确', elapsed: 0 });
  if (!/^rtsps?:$/.test(p.protocol)) {
    return Promise.resolve({ online: false, code: 'BADURL', reason: '仅支持 rtsp:// 或 rtsps:// 地址', elapsed: 0 });
  }

  const limit = Math.max(1000, Math.min(30000, Number(timeoutMs) || 5000));
  const uri = absoluteUri(p);

  return new Promise((resolve) => {
    let done = false;
    let buf = '';
    let stage = 'options';
    let retried = false;
    let firstTryAuth = '';
    let sock;

    const finish = (result) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (_) {}
      resolve(Object.assign({ elapsed: Date.now() - t0, secure: p.secure }, result));
    };

    const sendDescribe = (authHeader) => {
      const headers = { Accept: 'application/sdp' };
      if (authHeader) headers.Authorization = authHeader;
      rtspRequest(sock, 'DESCRIBE', uri, headers);
    };

    if (p.secure) {
      // 摄像机 RTSPS 基本都用自签证书，这里只验证「能不能通」，不做证书校验
      sock = tls.connect({
        host: p.host, port: p.port, rejectUnauthorized: false,
        servername: /^\d+\.\d+\.\d+\.\d+$/.test(p.host) ? undefined : p.host,
      });
    } else {
      sock = net.connect({ host: p.host, port: p.port });
    }
    sock.setTimeout(limit);

    sock.on(p.secure ? 'secureConnect' : 'connect', () => {
      rtspRequest(sock, 'OPTIONS', uri, {});
    });

    sock.on('data', (d) => {
      buf += d.toString('latin1');
      const headEnd = buf.indexOf('\r\n\r\n');
      if (headEnd < 0) return;
      const head = buf.slice(0, headEnd);
      const body = buf.slice(headEnd + 4);
      const status = /RTSP\/1\.0\s+(\d{3})\s*(.*)/.exec(head);
      if (!status) return finish({ online: false, code: 'PROTO', reason: '设备返回的不是 RTSP 协议' });

      const code = status[1];
      const reason = status[2].trim();

      if (stage === 'options') {
        if (code === '200' || code === '401') {
          stage = 'describe';
          firstTryAuth = code === '401' ? authFor(head, 'DESCRIBE', uri, p) : '';
          buf = '';
          sendDescribe(firstTryAuth);
          return;
        }
        return finish({ online: false, code, reason: 'RTSP 拒绝：' + code + ' ' + reason });
      }

      // DESCRIBE 阶段
      if (code === '200') {
        const sdp = body;
        let codec = '';
        if (/H265|HEVC/i.test(sdp)) codec = 'H.265';
        else if (/H264/i.test(sdp)) codec = 'H.264';
        else if (/MP4V|MPEG4/i.test(sdp)) codec = 'MPEG-4';
        else if (/MJPEG/i.test(sdp)) codec = 'MJPEG';
        const dim = /a=(?:x-dimensions|framesize)[:=]\s*(\d+)[-x ](\d+)/i.exec(sdp);
        return finish({
          online: true, code: '200', reason: '在线',
          codec, width: dim ? Number(dim[1]) : undefined, height: dim ? Number(dim[2]) : undefined,
          sdp: sdp.slice(0, 2000),
        });
      }
      if (code === '401') {
        // 换 challenge 里的新 nonce 再试一次；仍失败就是凭据被拒，而不是「只是需要认证」
        if (!retried) {
          const again = authFor(head, 'DESCRIBE', uri, p);
          if (again) {
            retried = true;
            buf = '';
            sendDescribe(again);
            return;
          }
        }
        return finish({
          online: true, code: '401', authFailed: true,
          reason: '设备在线，但拒绝账号或密码（也可能是设备时间与本机相差过大）',
        });
      }
      // DESCRIBE 失败但 OPTIONS 通过，仍算在线
      return finish({ online: true, code, reason: '在线（描述失败：' + code + ' ' + reason + '）' });
    });

    sock.on('timeout', () => finish({ online: false, code: 'TIMEOUT', reason: '连接超时（' + limit + 'ms）' }));
    sock.on('error', (e) => {
      const map = {
        ECONNREFUSED: '设备拒绝连接（端口未开放或被防火墙拦截）',
        EHOSTUNREACH: '主机不可达（IP 不在当前网段？）',
        ENETUNREACH: '网络不可达',
        ENOTFOUND: '域名解析失败',
        ECONNRESET: '连接被设备重置',
        ERR_TLS_CERT_ALTNAME_INVALID: '设备证书与地址不匹配',
      };
      finish({ online: false, code: e.code || 'ERR', reason: map[e.code] || e.message });
    });
  });
}

module.exports = { probe, parseUrl, absoluteUri, authFor };
