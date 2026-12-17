'use strict';

/**
 * ONVIF 设备发现与码流地址获取（纯 Node，无第三方依赖）。
 *
 * 发现：WS-Discovery —— 向 UDP 组播 239.255.255.250:3702 发 Probe，
 *       设备回 ProbeMatch，里面带自己的 XAddrs（设备服务地址）。
 * 取流：SOAP 调 GetDeviceInformation / GetProfiles / GetStreamUri，
 *       认证用 WS-Security UsernameToken（PasswordDigest）。
 */

const dgram = require('dgram');
const http = require('http');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const netScan = require('./discover');

const MULTICAST = '239.255.255.250';
const DISCOVERY_PORT = 3702;

const NS = {
  tds: 'http://www.onvif.org/ver10/device/wsdl',
  trt: 'http://www.onvif.org/ver10/media/wsdl',
  timg: 'http://www.onvif.org/ver20/imaging/wsdl',
  ptz: 'http://www.onvif.org/ver20/ptz/wsdl',
  ptz10: 'http://www.onvif.org/ver10/ptz/wsdl',
  sec: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd',
  wsu: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd',
  pwdDigest: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest',
  b64: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary',
};

/* ============================ XML 小工具 ============================ */

function unesc(s) {
  return String(s == null ? '' : s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 取第一个同名标签的文本（不区分命名空间前缀） */
function tagText(xml, local) {
  const re = new RegExp('<(?:[\\w.-]+:)?' + local + '(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?' + local + '>');
  const m = re.exec(String(xml || ''));
  return m ? unesc(m[1]).trim() : '';
}

/** 取全部同名标签块：[{ attrs, inner }] */
function tagBlocks(xml, local) {
  const re = new RegExp('<(?:[\\w.-]+:)?' + local + '(\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?' + local + '>', 'g');
  const out = [];
  const s = String(xml || '');
  let m;
  while ((m = re.exec(s)) !== null) out.push({ attrs: m[1] || '', inner: m[2] });
  return out;
}

function attr(attrs, name) {
  const m = new RegExp('\\b' + name + '\\s*=\\s*"([^"]*)"').exec(String(attrs || ''));
  return m ? m[1] : '';
}

/* ============================ 网络工具 ============================ */

function localIPv4() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] || []) {
      const fam = ni.family;
      if (fam !== 'IPv4' && fam !== 4) continue;
      if (ni.internal) continue;
      if (/^169\.254\./.test(ni.address)) continue;
      out.push({ iface: name, address: ni.address, netmask: ni.netmask });
    }
  }
  return out;
}

/**
 * 网段 → IP 列表。支持任意前缀（/8~/32）、范围、多段逗号；
 * 留空时按本机网卡真实掩码自动展开，供单播补发使用（组播被交换机拦时也能发现）。
 */
function expandCidr(cidr, maxHosts) {
  const limit = maxHosts || 512;
  const s = String(cidr || '').trim();
  const spec = s || netScan.localSubnets().map((x) => x.cidr).join(',');
  return netScan.expandSpec(spec, limit).map((x) => x.ip);
}

/* ============================ WS-Discovery ============================ */

function buildProbe(messageId) {
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope"' +
    ' xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing"' +
    ' xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery"' +
    ' xmlns:dn="http://www.onvif.org/ver10/network/wsdl">' +
    '<e:Header>' +
    '<w:MessageID>uuid:' + messageId + '</w:MessageID>' +
    '<w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>' +
    '<w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action>' +
    '</e:Header>' +
    '<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body>' +
    '</e:Envelope>';
}

/** 从 Scopes 里取 onvif://www.onvif.org/<key>/<value> */
function scopeValue(scopes, key) {
  for (const s of scopes) {
    const re = new RegExp('/' + key + '/(.+)$');
    const m = re.exec(s);
    if (m && m[1]) {
      let v = m[1];
      try { v = decodeURIComponent(v); } catch (_) {}
      // ONVIF 规范里空格常被写成下划线
      return v.replace(/_/g, ' ').trim();
    }
  }
  return '';
}

function parseProbeMatch(text, fromIp) {
  const out = [];
  for (const blk of tagBlocks(text, 'ProbeMatch')) {
    const xaddrs = tagText(blk.inner, 'XAddrs').split(/\s+/).filter(Boolean);
    const httpAddr = xaddrs.find((x) => /^https?:\/\//i.test(x)) || xaddrs[0] || '';
    if (!httpAddr) continue;

    let host = fromIp;
    try { host = new URL(httpAddr).hostname || fromIp; } catch (_) {}

    const scopes = tagText(blk.inner, 'Scopes').split(/\s+/).filter(Boolean);
    out.push({
      ip: host,
      xaddr: httpAddr,
      endpoint: tagText(blk.inner, 'Address'),
      types: tagText(blk.inner, 'Types'),
      name: scopeValue(scopes, 'name'),
      hardware: scopeValue(scopes, 'hardware'),
      location: scopeValue(scopes, 'location'),
      onvif: true,
      source: 'onvif',
    });
  }
  return out;
}

/**
 * 发现 ONVIF 设备。
 * @param {{cidr?:string, timeoutMs?:number}} opts
 * @returns {Promise<Array>}
 */
function discover(opts) {
  opts = opts || {};
  const timeoutMs = Math.min(20000, Math.max(1500, Number(opts.timeoutMs) || 4500));
  // 组播过不了 VLAN / AP 隔离，所以除组播外再按真实网段补发单播 Probe；
  // 用户也可以关掉（unicast:false）只走组播。
  const extraTargets = opts.unicast === false ? [] : expandCidr(opts.cidr, opts.maxHosts);
  const buf = Buffer.from(buildProbe(crypto.randomUUID()), 'utf8');
  const found = new Map();

  return new Promise((resolve) => {
    let sock;
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch (e) {
      return resolve([]);
    }

    let closed = false;
    let idleTimer = null;
    let timer = null;
    const finish = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      try { sock.close(); } catch (_) {}
      resolve(Array.from(found.values()));
    };

    sock.on('error', () => finish());

    sock.on('message', (data, rinfo) => {
      const text = data.toString('utf8');
      if (!/ProbeMatches?/i.test(text)) return;
      let added = false;
      for (const item of parseProbeMatch(text, rinfo.address)) {
        const key = (item.xaddr || item.ip).toLowerCase();
        if (found.has(key)) continue;
        found.set(key, item);
        added = true;
      }
      // 收到应答后若 1.2 秒没有新设备，就提前收工，不用等满整个窗口
      if (added) {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(finish, 1200);
      }
    });

    timer = setTimeout(finish, timeoutMs);

    sock.bind(() => {
      try { sock.setMulticastTTL(2); } catch (_) {}
      try { sock.setMulticastLoopback(true); } catch (_) {}

      const ifaces = localIPv4();
      const send = (target) => {
        try { sock.send(buf, 0, buf.length, DISCOVERY_PORT, target, () => {}); } catch (_) {}
      };

      // 组播：每个网卡各发一次，避免只走默认路由
      if (ifaces.length) {
        for (const it of ifaces) {
          try { sock.setMulticastInterface(it.address); } catch (_) {}
          send(MULTICAST);
        }
      } else {
        send(MULTICAST);
      }

      // 指定网段时补发单播（跨网段、组播不通的场景）
      if (extraTargets.length) {
        let i = 0;
        const tick = setInterval(() => {
          if (closed || i >= extraTargets.length) {
            clearInterval(tick);
            return;
          }
          // 每 5ms 发 8 个，254 个地址约 160ms 发完
          for (let k = 0; k < 8 && i < extraTargets.length; k++, i++) send(extraTargets[i]);
        }, 5);
        timer.unref && timer.unref();
      }
    });
  });
}

/* ============================ SOAP 调用 ============================ */

function wsSecurity(username, password, skewMs) {
  const nonce = crypto.randomBytes(16);
  // 摄像机没校时的时候，本机时间生成的 Created 会被设备判为过期；
  // 允许按设备 HTTP Date 头算出的偏移重试一次。
  const created = new Date(Date.now() + (Number(skewMs) || 0)).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const digest = crypto.createHash('sha1')
    .update(Buffer.concat([nonce, Buffer.from(created, 'utf8'), Buffer.from(String(password || ''), 'utf8')]))
    .digest('base64');

  return '<Security xmlns="' + NS.sec + '">' +
    '<UsernameToken>' +
    '<Username>' + esc(username) + '</Username>' +
    '<Password Type="' + NS.pwdDigest + '">' + digest + '</Password>' +
    '<Nonce EncodingType="' + NS.b64 + '">' + nonce.toString('base64') + '</Nonce>' +
    '<Created xmlns="' + NS.wsu + '">' + created + '</Created>' +
    '</UsernameToken>' +
    '</Security>';
}

function envelope(bodyXml, creds, skewMs) {
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"' +
    ' xmlns:tds="' + NS.tds + '"' +
    ' xmlns:trt="' + NS.trt + '"' +
    ' xmlns:tt="http://www.onvif.org/ver10/schema"' +
    ' xmlns:ter="http://www.onvif.org/ver10/error">' +
    '<s:Header>' + (creds && creds.username ? wsSecurity(creds.username, creds.password, skewMs) : '') + '</s:Header>' +
    '<s:Body>' + bodyXml + '</s:Body>' +
    '</s:Envelope>';
}

/**
 * 调一次 ONVIF SOAP 接口。
 * @returns {Promise<string>} 响应 XML
 */
function soapCall(xaddr, action, bodyXml, creds, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(xaddr); } catch (_) {
      return reject(new Error('设备服务地址无效：' + xaddr));
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return reject(new Error('只支持 http/https 方式的 ONVIF 服务地址'));
    }
    const secure = u.protocol === 'https:';
    const agent = secure ? https : http;
    const timeout = Math.min(15000, Math.max(2000, Number(timeoutMs) || 6000));
    const timeHint = '；若密码确认无误，请检查摄像机时间是否与飞牛一致（时间偏差过大会导致 ONVIF 认证失败）';

    function once(skewMs, retried) {
      const payload = Buffer.from(envelope(bodyXml, creds, skewMs), 'utf8');
      const req = agent.request({
        hostname: u.hostname.replace(/^\[/, '').replace(/\]$/, ''),
        port: u.port || (secure ? 443 : 80),
        path: (u.pathname || '/') + (u.search || ''),
        method: 'POST',
        rejectUnauthorized: false, // 设备普遍是自签证书
        headers: {
          'Content-Type': 'application/soap+xml; charset=utf-8; action="' + action + '"',
          SOAPAction: '"' + action + '"',
          'Content-Length': payload.length,
          Connection: 'close',
          'User-Agent': 'NVR-Core/0.4',
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const authFail = res.statusCode === 401 || res.statusCode === 403 ||
            /NotAuthorized|Not Authenticated/i.test(text);

          // 设备未校时：拿它 HTTP Date 头当参考时间，用偏移后的 Created 重试一次
          if (authFail && !retried && creds && creds.username) {
            const devDate = Date.parse(res.headers.date || '');
            if (Number.isFinite(devDate) && Math.abs(devDate - Date.now()) > 60000) {
              try { req.destroy(); } catch (_) {}
              return once(devDate - Date.now(), true);
            }
          }

          const fault = tagBlocks(text, 'Fault');
          if (fault.length) {
            const reason = tagText(fault[0].inner, 'Text') || tagText(fault[0].inner, 'Value') || '设备返回错误';
            const err = new Error(/NotAuthorized|Not Authenticated|认证/i.test(text)
              ? '设备拒绝访问：用户名或密码错误' + timeHint
              : String(reason).replace(/\s+/g, ' ').trim());
            err.code = /NotAuthorized|Not Authenticated/i.test(text) ? 'AUTH' : 'FAULT';
            return reject(err);
          }
          if (authFail) {
            const err = new Error('设备要求认证，请检查用户名和密码' + timeHint);
            err.code = 'AUTH';
            return reject(err);
          }
          if (res.statusCode >= 400) {
            const err = new Error('设备返回 HTTP ' + res.statusCode);
            err.code = 'HTTP';
            return reject(err);
          }
          resolve(text);
        });
      });

      req.setTimeout(timeout, () => {
        const err = new Error('连接设备超时');
        err.code = 'TIMEOUT';
        req.destroy(err);
      });
      req.on('error', (e) => {
        if (e.code === 'TIMEOUT') return reject(e);
        const hint = e.code === 'ECONNREFUSED' ? '设备拒绝连接（ONVIF 端口未开放）'
          : e.code === 'EHOSTUNREACH' ? '主机不可达（不在同一网段？）'
            : (e.message || '无法连接设备');
        reject(new Error(hint));
      });
      req.write(payload);
      req.end();
    }
    once(0, false);
  });
}

/* ============================ 业务接口 ============================ */

function area(p) {
  return (Number(p.width) || 0) * (Number(p.height) || 0);
}

/** 从 profile 列表里挑主码流 / 子码流 */
function pickStreams(list) {
  // 有些设备把抓拍/JPEG profile 也算进 GetProfiles，不能当成实况码流
  const items = (list || []).filter((p) => p && p.uri &&
    !/jpeg|snapshot|抓拍/i.test(String(p.name || '') + ' ' + String(p.encoding || '')));
  if (!items.length) return { main: null, sub: null, extras: [] };

  const isMain = (p) => /main|major|主码/i.test(p.name || '');
  const isSub = (p) => /sub|minor|子码/i.test(p.name || '');

  let main = items.find(isMain) || null;
  let sub = items.find((p) => isSub(p) && p !== main) || null;

  if (!main) {
    main = items.slice().sort((a, b) => area(b) - area(a))[0];
  }
  if (!sub) {
    const rest = items.filter((p) => p !== main);
    const smaller = rest.filter((p) => area(p) > 0 && area(main) > 0 && area(p) < area(main))
      .sort((a, b) => area(a) - area(b));
    sub = smaller[0] || null;
  }
  const extras = items.filter((p) => p !== main && p !== sub);
  return { main, sub, extras };
}

/**
 * 把账号密码塞回 RTSP 地址（设备一般不回传凭据）。
 * 部分设备 GetStreamUri 会回 rtsp://127.0.0.1/... 这种「设备自己视角」的地址，
 * 飞牛按这个地址是拉不到流的，这里用实际连接的设备地址纠正。
 */
function withCredential(uri, username, password, xaddr) {
  if (!uri) return '';
  try {
    const u = new URL(uri);
    let hostFixed = false;
    const h = u.hostname.replace(/^\[/, '').replace(/\]$/, '');
    let xh = '';
    try { xh = xaddr ? new URL(xaddr).hostname.replace(/^\[/, '').replace(/\]$/, '') : ''; } catch (_) {}
    if (/^(127\.|0\.0\.0\.0$|::1$|localhost$)/i.test(h) && xh) {
      u.hostname = xh;
      hostFixed = true;
    }
    if (!u.username && username) {
      u.username = username;
      u.password = password || '';
    }
    return { url: u.toString(), hostFixed };
  } catch (_) {
    return { url: uri, hostFixed: false };
  }
}

/**
 * 读取设备信息 + 全部 profile + 每个 profile 的 RTSP 地址。
 * @param {{xaddr:string, username?:string, password?:string, timeoutMs?:number}} opts
 */
async function inspect(opts) {
  opts = opts || {};
  const xaddr = String(opts.xaddr || '').trim();
  if (!xaddr) throw new Error('缺少设备服务地址');
  const creds = opts.username ? { username: opts.username, password: opts.password || '' } : null;
  const t = opts.timeoutMs || 6000;

  const out = {
    xaddr,
    device: { manufacturer: '', model: '', firmware: '', serial: '', hardwareId: '' },
    profiles: [],
    mainUrl: '',
    subUrl: '',
    hostFixed: false,
    main: null,
    sub: null,
  };

  // 设备信息：拿不到不影响后续
  try {
    const info = await soapCall(xaddr, NS.tds + '/GetDeviceInformation', '<tds:GetDeviceInformation/>', creds, t);
    out.device = {
      manufacturer: tagText(info, 'Manufacturer'),
      model: tagText(info, 'Model'),
      firmware: tagText(info, 'FirmwareVersion'),
      serial: tagText(info, 'SerialNumber'),
      hardwareId: tagText(info, 'HardwareId'),
    };
  } catch (e) {
    if (e.code === 'AUTH') throw e;   // 认证错误必须抛，否则用户以为设备没码流
  }

  const px = await soapCall(xaddr, NS.trt + '/GetProfiles', '<trt:GetProfiles/>', creds, t);
  const blocks = tagBlocks(px, 'Profiles');

  const list = blocks.map((b) => {
    const inner = b.inner;
    return {
      token: attr(b.attrs, 'token'),
      name: tagText(inner, 'Name'),
      encoding: tagText(inner, 'Encoding'),
      width: parseInt(tagText(inner, 'Width'), 10) || 0,
      height: parseInt(tagText(inner, 'Height'), 10) || 0,
      fps: parseFloat(tagText(inner, 'FrameRateLimit')) || 0,
      bitrate: parseInt(tagText(inner, 'BitrateLimit'), 10) || 0,
      uri: '',
    };
  }).filter((p) => p.token);

  await Promise.all(list.map(async (p) => {
    try {
      const body = '<trt:GetStreamUri>' +
        '<trt:StreamSetup>' +
        '<tt:Stream>RTP-Unicast</tt:Stream>' +
        '<tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport>' +
        '</trt:StreamSetup>' +
        '<trt:ProfileToken>' + esc(p.token) + '</trt:ProfileToken>' +
        '</trt:GetStreamUri>';
      const r = await soapCall(xaddr, NS.trt + '/GetStreamUri', body, creds, t);
      p.uri = tagText(r, 'Uri');
    } catch (_) {
      p.uri = '';
    }
  }));

  const picked = pickStreams(list);
  out.profiles = list;
  out.main = picked.main;
  out.sub = picked.sub;
  const m = withCredential(picked.main && picked.main.uri, opts.username, opts.password, xaddr);
  const s = withCredential(picked.sub && picked.sub.uri, opts.username, opts.password, xaddr);
  out.mainUrl = m.url;
  out.subUrl = s.url;
  out.hostFixed = !!(m.hostFixed || s.hostFixed);
  return out;
}

/**
 * 轻量探测：某个地址上有没有 ONVIF 服务（不发凭据，只看服务是否存在）。
 * 用途：组播发现没应答、但 554 端口开放的主机，用这个判断它是不是 ONVIF 设备。
 * 判定依据：/onvif/device_service 对空 SOAP 请求会返回 400/401/405/500 带 Fault，
 *          而不是 404 或干脆连不上。
 */
function probeService(xaddr, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(xaddr); } catch (_) { return resolve(false); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return resolve(false);
    const secure = u.protocol === 'https:';
    const agent = secure ? https : http;

    const payload = Buffer.from(envelope('<tds:GetDeviceInformation/>', null), 'utf8');
    const req = agent.request({
      hostname: u.hostname.replace(/^\[/, '').replace(/\]$/, ''),
      port: u.port || (secure ? 443 : 80),
      rejectUnauthorized: false,
      path: (u.pathname || '/') + (u.search || ''),
      method: 'POST',
      headers: {
        'Content-Type': 'application/soap+xml; charset=utf-8',
        SOAPAction: '"' + NS.tds + '/GetDeviceInformation"',
        'Content-Length': payload.length,
        Connection: 'close',
        'User-Agent': 'NVR-Core/0.4',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const t = Buffer.concat(chunks).toString('utf8');
        const code = res.statusCode;
        if (code === 401 || code === 403) return resolve(true);   // 服务在，只是要认证
        if (code === 404) return resolve(false);
        if (code === 200) return resolve(/Envelope|Body|onvif/i.test(t));
        resolve(/Fault|onvif|soap/i.test(t) || code === 400 || code === 405 || code === 500);
      });
    });

    req.setTimeout(Math.min(6000, Math.max(800, timeoutMs || 1500)), () => {
      try { req.destroy(); } catch (_) {}
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.write(payload);
    req.end();
  });
}

/* ============================ 云台（PTZ） ============================ */

/** 轻量读取 profile 列表（只要 token / 名称 / 分辨率，不逐个取流地址） */
async function listProfiles(xaddr, creds, timeoutMs) {
  const px = await soapCall(xaddr, NS.trt + '/GetProfiles', '<trt:GetProfiles/>', creds, timeoutMs || 6000);
  return tagBlocks(px, 'Profiles').map((b) => ({
    token: attr(b.attrs, 'token'),
    name: tagText(b.inner, 'Name'),
    encoding: tagText(b.inner, 'Encoding'),
    width: parseInt(tagText(b.inner, 'Width'), 10) || 0,
    height: parseInt(tagText(b.inner, 'Height'), 10) || 0,
  })).filter((p) => p.token);
}

/**
 * 取设备的 PTZ 服务地址。
 * 绝大多数摄像机是 http://<host>/onvif/ptz_service；不实现 GetCapabilities 的设备
 * 直接按这个约定拼。真的不通时，调用方还可以退回 device_service（少数厂商这么实现）。
 */
async function ptzService(xaddr, creds, timeoutMs) {
  const t = timeoutMs || 6000;
  let url = '';
  try {
    const xml = await soapCall(xaddr, NS.tds + '/GetCapabilities', '<tds:GetCapabilities/>', creds, t);
    const blk = tagBlocks(xml, 'PTZ');
    if (blk.length) url = tagText(blk[0].inner, 'XAddr');
  } catch (_) { /* 设备没实现或没开 PTZ，继续按约定拼 */ }
  if (!url) {
    try { url = new URL('/onvif/ptz_service', xaddr).toString(); } catch (_) { url = ''; }
  }
  return url;
}

function ptzBody(ns, token, cmd, opts) {
  const pre = 'xmlns:tptz="' + ns + '"';
  const tok = '<tptz:ProfileToken>' + esc(token) + '</tptz:ProfileToken>';
  const x = Number(opts.x) || 0;
  const y = Number(opts.y) || 0;
  const z = Number(opts.z) || 0;
  switch (cmd) {
    case 'move':
      return '<tptz:ContinuousMove ' + pre + '>' + tok +
        '<tptz:Velocity><tt:PanTilt x="' + x.toFixed(3) + '" y="' + y.toFixed(3) + '"/>' +
        '<tt:Zoom x="' + z.toFixed(3) + '"/></tptz:Velocity>' +
        '</tptz:ContinuousMove>';
    case 'stop':
      return '<tptz:Stop ' + pre + '>' + tok +
        '<tptz:PanTilt>true</tptz:PanTilt><tptz:Zoom>true</tptz:Zoom></tptz:Stop>';
    case 'home':
      return '<tptz:GotoHomePosition ' + pre + '>' + tok +
        '<tptz:Speed><tt:PanTilt x="0.5" y="0.5"/><tt:Zoom x="0.5"/></tptz:Speed>' +
        '</tptz:GotoHomePosition>';
    case 'preset':
      return '<tptz:GotoPreset ' + pre + '>' + tok +
        '<tptz:PresetToken>' + esc(String(opts.preset || '1')) + '</tptz:PresetToken>' +
        '</tptz:GotoPreset>';
    case 'setpreset':
      return '<tptz:SetPreset ' + pre + '>' + tok +
        '<tptz:PresetToken>' + esc(String(opts.preset || '1')) + '</tptz:PresetToken>' +
        '<tptz:PresetName>' + esc(String(opts.name || ('预置位' + opts.preset))) + '</tptz:PresetName>' +
        '</tptz:SetPreset>';
    default:
      throw new Error('不支持的云台动作：' + cmd);
  }
}

const PTZ_OP = {
  move: 'ContinuousMove',
  stop: 'Stop',
  home: 'GotoHomePosition',
  preset: 'GotoPreset',
  setpreset: 'SetPreset',
};

/**
 * 下发一条云台指令。
 * 先按 PTZ v2.0（ver20）调，设备报错再退到 v1.0（ver10）——
 * 老款海康/大华固件大多只实现 ver10。
 */
async function ptzCommand(serviceUrl, creds, token, cmd, opts) {
  opts = opts || {};
  if (!serviceUrl) throw new Error('该通道没有可用的云台服务地址');
  if (!token) throw new Error('该通道没有可用的媒体配置文件（profile）');
  const op = PTZ_OP[cmd];
  if (!op) throw new Error('不支持的云台动作：' + cmd);

  let lastErr = null;
  for (const ns of [NS.ptz, NS.ptz10]) {
    try {
      const xml = await soapCall(serviceUrl, ns + '/' + op,
        ptzBody(ns, token, cmd, opts), creds, opts.timeoutMs || 6000);
      return xml;
    } catch (e) {
      lastErr = e;
      // 认证失败说明凭据不对，换命名空间也不会好
      if (e.code === 'AUTH') break;
    }
  }
  throw lastErr || new Error('云台指令下发失败');
}

/** 读取预置位列表 */
async function ptzPresets(serviceUrl, creds, token, timeoutMs) {
  if (!serviceUrl || !token) return [];
  const body = '<tptz:GetPresets xmlns:tptz="' + NS.ptz + '">' +
    '<tptz:ProfileToken>' + esc(token) + '</tptz:ProfileToken></tptz:GetPresets>';
  const xml = await soapCall(serviceUrl, NS.ptz + '/GetPresets', body, creds, timeoutMs || 6000);
  return tagBlocks(xml, 'Preset').map((b) => ({
    token: attr(b.attrs, 'token') || attr(b.attrs, 'Token'),
    name: tagText(b.inner, 'Name') || ('预置位 ' + (attr(b.attrs, 'token') || '')),
  })).filter((p) => p.token);
}

/* ======================== 视频编码配置（分辨率/码率/帧率） ======================== */

/**
 * 编码配置必须走设备自己的 Media 服务，它的地址由 GetCapabilities 给，
 * 各厂商不一样（大华是 /onvif/Media，宇视是 /onvif/media），不能硬编码。
 * 同一个通道反复读很常见，这里按设备地址缓存 10 分钟。
 */
const mediaSvcCache = new Map();

async function mediaService(xaddr, creds, timeoutMs) {
  const hit = mediaSvcCache.get(xaddr);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.url;

  let url = '';
  try {
    const xml = await soapCall(xaddr, NS.tds + '/GetCapabilities', '<tds:GetCapabilities/>', creds, timeoutMs || 6000);
    const blk = tagBlocks(xml, 'Media');
    if (blk.length) url = tagText(blk[0].inner, 'XAddr');
  } catch (_) { /* 设备没实现 GetCapabilities，下面按约定地址兜底 */ }

  if (!url) {
    const cands = ['/onvif/media_service', '/onvif/media', '/onvif/Media'];
    for (const p of cands) {
      let c = '';
      try { c = new URL(p, xaddr).toString(); } catch (_) { continue; }
      if (await probeService(c, 2000)) { url = c; break; }
    }
  }
  if (!url) throw new Error('设备没有提供 ONVIF 媒体服务地址（可能不支持编码配置）');

  mediaSvcCache.set(xaddr, { url, at: Date.now() });
  return url;
}

/** 设备返回 H264/H265，展示时统一成 H.264/H.265 */
function prettyEncoding(v) {
  const s = String(v || '').trim();
  if (/^H\.?264$|^AVC$/i.test(s)) return 'H.264';
  if (/^H\.?265$|^HEVC$/i.test(s)) return 'H.265';
  return s;
}

/** ONVIF 规范里 BitrateLimit 单位是 kbps；个别老固件按 bps 返，这里按量级纠正 */
function normalKbps(v) {
  const n = Number(v) || 0;
  if (n <= 0) return 0;
  if (n >= 1000 * 1000) return Math.round(n / 1000);
  return Math.round(n);
}

function parseEncoderConfig(block) {
  const i = block.inner;
  const int = (tag, def) => {
    const v = parseInt(tagText(i, tag), 10);
    return Number.isFinite(v) ? v : def;
  };
  return {
    token: attr(block.attrs, 'token'),
    name: tagText(i, 'Name'),
    encoding: prettyEncoding(tagText(i, 'Encoding')),
    rawEncoding: tagText(i, 'Encoding'),
    width: int('Width', 0),
    height: int('Height', 0),
    fps: int('FrameRateLimit', 0),
    bitrate: normalKbps(tagText(i, 'BitrateLimit')),
    gop: int('GovLength', 0),
    quality: int('Quality', 0),
    profile: tagText(i, 'H264Profile') || tagText(i, 'H265Profile') || '',
    useCount: int('UseCount', 0),
    /** 原始 XML 片段，写入时整块回写用；不对外暴露 */
    _inner: i,
  };
}

/**
 * 读设备的全部编码配置。
 *
 * 读到的是**摄像机自己的编码器设置**，不是 NVR 的显示设置 —— 改它等同于登录
 * 摄像机网页后台去改，只是不用另开一个页面。
 */
async function getEncoderConfigs(mediaUrl, creds, timeoutMs) {
  const xml = await soapCall(mediaUrl, NS.trt + '/GetVideoEncoderConfigurations',
    '<trt:GetVideoEncoderConfigurations/>', creds, timeoutMs || 8000);
  return tagBlocks(xml, 'Configurations').map(parseEncoderConfig).filter((c) => c.token);
}

function rangeOf(inner, tag) {
  const b = tagBlocks(inner, tag)[0];
  if (!b) return null;
  const min = parseInt(tagText(b.inner, 'Min'), 10);
  const max = parseInt(tagText(b.inner, 'Max'), 10);
  return Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null;
}

/**
 * 解析某一编码的可选范围。
 *
 * ⚠️ 真机上同一个编码会**出现两次**：一次在 <tt:H264>，一次在
 * <tt:Extension><tt:H264>（大华系就是这样，而且顶层那块往往**没有**
 * BitrateRange，只有 Extension 里才有）。只看第一块会丢码率范围，
 * 所以这里把同名的块全部合并：分辨率取并集去重，范围类字段取第一个非空的。
 */
function optionBlock(xml, enc) {
  const blocks = tagBlocks(xml, enc);
  if (!blocks.length) return null;

  const res = [];
  let fps = null;
  let bitrate = null;
  let gop = null;
  let quality = null;
  const profiles = [];

  for (const b of blocks) {
    for (const r of tagBlocks(b.inner, 'ResolutionsAvailable')) {
      const w = parseInt(tagText(r.inner, 'Width'), 10) || 0;
      const h = parseInt(tagText(r.inner, 'Height'), 10) || 0;
      if (w > 0 && h > 0) res.push({ width: w, height: h });
    }
    fps = fps || rangeOf(b.inner, 'FrameRateRange');
    bitrate = bitrate || rangeOf(b.inner, 'BitrateRange');
    gop = gop || rangeOf(b.inner, 'GovLengthRange');
    quality = quality || rangeOf(b.inner, 'QualityRange');
    for (const p of tagBlocks(b.inner, 'H264ProfilesSupported')) {
      const v = unesc(p.inner).trim();
      if (v && profiles.indexOf(v) < 0) profiles.push(v);
    }
  }

  const uniq = res
    .filter((r, i, a) => a.findIndex((x) => x.width === r.width && x.height === r.height) === i)
    .sort((a, c) => (c.width * c.height) - (a.width * a.height));

  return {
    encoding: prettyEncoding(enc),
    resolutions: uniq,
    fps,
    bitrate,
    gop,
    quality,
    profiles,
  };
}

/**
 * 读设备「允许我设成什么」。
 *
 * ⚠️ H.264 与 H.265 各有**各自**的分辨率列表，混在一起会给前端出「设备根本不认」
 * 的档位。所以按编码分节返回，前端只显示当前编码这一节。
 */
async function getEncoderOptions(mediaUrl, creds, profileToken, timeoutMs) {
  const body = '<trt:GetVideoEncoderConfigurationOptions>' +
    (profileToken ? '<trt:ProfileToken>' + esc(profileToken) + '</trt:ProfileToken>' : '') +
    '</trt:GetVideoEncoderConfigurationOptions>';
  const xml = await soapCall(mediaUrl, NS.trt + '/GetVideoEncoderConfigurationOptions',
    body, creds, timeoutMs || 8000);

  const out = { byEncoding: {}, quality: rangeOf(xml, 'QualityRange') };
  for (const enc of ['H264', 'H265', 'JPEG', 'MPEG4']) {
    const b = optionBlock(xml, enc);
    if (b && (b.resolutions.length || b.fps || b.bitrate)) out.byEncoding[prettyEncoding(enc)] = b;
  }
  return out;
}

/**
 * 改编码配置。
 *
 * 关键点：ONVIF 的 SetVideoEncoderConfiguration 是**整块覆盖**，只传要改的字段会
 * 把码率/GOP/质量这些没提到的项冲成设备默认值。所以流程必须是
 * 「先读最新配置 → 在原始 XML 上只替换目标标签 → 整块回写」。
 *
 * 另外 Multicast / SessionTimeout 两段回写时要去掉：真机实测（大华系固件）
 * 带上这两段会被拒写，而它们跟画面质量无关。
 */
// forceEncoding: 部分国产固件「配置查询接口陈旧」——实际流已是 H.265，GetVideoEncoderConfigurations
// 却仍报 H.264。此时若目标编码恰好等于陈旧的配置值，逐字段比对会判 noop 而跳过下发，导致
// 「实际 H.265 想改回 H.264 却改不回来」。传 true 时强制写入 Encoding 字段（即使值看起来相同）。
async function setEncoderConfig(mediaUrl, creds, token, patch, timeoutMs, forceEncoding) {
  const list = await getEncoderConfigs(mediaUrl, creds, timeoutMs);
  const cur = list.find((c) => c.token === token);
  if (!cur) throw new Error('设备上没有该编码配置（' + token + '）');

  let inner = String(cur._inner || '');
  const want = [];
  const put = (tag, val) => { if (val !== undefined && val !== null) want.push([tag, String(val)]); };
  // 编码格式（H264/H265/JPEG/MPEG4，设备原始写法）：允许切换，但只对
  // H.264 ↔ H.265 开放（JPEG 是抓拍配置，MPEG4 已淘汰），校验在 API 层做。
  // 改编码后设备的分辨率/码率可选档位会整套变化，配套参数由调用方一起下发。
  if (patch.encoding) put('Encoding', patch.encoding);
  if (Number.isFinite(patch.width) && patch.width > 0) put('Width', patch.width);
  if (Number.isFinite(patch.height) && patch.height > 0) put('Height', patch.height);
  if (Number.isFinite(patch.fps) && patch.fps > 0) put('FrameRateLimit', patch.fps);
  if (Number.isFinite(patch.bitrate) && patch.bitrate > 0) put('BitrateLimit', patch.bitrate);
  if (Number.isFinite(patch.gop) && patch.gop > 0) put('GovLength', patch.gop);
  if (Number.isFinite(patch.quality) && patch.quality > 0) put('Quality', patch.quality);

  const changed = [];
  for (const [tag, val] of want) {
    const re = new RegExp('(<(?:[\\w.-]+:)?' + tag + '>)[\\s\\S]*?(</(?:[\\w.-]+:)?' + tag + '>)');
    if (!re.test(inner)) continue;                 // 设备没这个字段，别凭空加
    const now = tagText(inner, tag);
    // 值没变，不算改动；但编码格式被标记强制写入时例外（配置接口陈旧：报的值与实际流不符）
    if (String(now) === val && !(forceEncoding && tag === 'Encoding')) continue;
    inner = inner.replace(re, (m, a, b) => a + val + b);
    changed.push({ field: tag, from: now, to: val });
  }
  if (!changed.length) return { changed: [], applied: true, noop: true };

  const clean = inner
    .replace(/<(?:\w+:)?Multicast[\s\S]*?<\/(?:\w+:)?Multicast>/g, '')
    .replace(/<(?:\w+:)?SessionTimeout[\s\S]*?<\/(?:\w+:)?SessionTimeout>/g, '');

  const body = '<trt:SetVideoEncoderConfiguration>' +
    '<trt:Configuration token="' + esc(token) + '">' + clean + '</trt:Configuration>' +
    '<trt:ForcePersistence>true</trt:ForcePersistence>' +
    '</trt:SetVideoEncoderConfiguration>';

  await soapCall(mediaUrl, NS.trt + '/SetVideoEncoderConfiguration', body, creds, timeoutMs || 15000);
  return { changed, applied: true, noop: false };
}

/**
 * 建立「编码配置 token → 属于哪个 profile」的映射。
 *
 * 只按分辨率大小猜主/子码流会猜错（有的设备两个配置同分辨率），
 * 而 GetProfiles 里每个 Profile 都明确带了自己的 VideoEncoderConfiguration token，
 * 用它才能准确说出「你现在调的是主码流还是子码流」。
 */
async function profileEncoderMap(mediaUrl, creds, timeoutMs) {
  const map = new Map();
  try {
    const xml = await soapCall(mediaUrl, NS.trt + '/GetProfiles', '<trt:GetProfiles/>', creds, timeoutMs || 6000);
    for (const p of tagBlocks(xml, 'Profiles')) {
      const pToken = attr(p.attrs, 'token');
      const pName = tagText(p.inner, 'Name');
      const inner = tagBlocks(p.inner, 'VideoEncoderConfiguration')[0];
      if (!inner) continue;
      const encToken = attr(inner.attrs, 'token') || tagText(inner.inner, 'Name');
      if (encToken) map.set(encToken, { profileToken: pToken, profileName: pName });
    }
  } catch (_) { /* 拿不到就退化成按分辨率排序，不影响主流程 */ }
  return map;
}

/* ============================ 设备时间（校时） ============================ */

/** 把 Date 拆成 ONVIF 需要的 UTC 年月日时分秒 */
function utcParts(d) {
  return {
    year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
    hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(),
  };
}

/** 时区偏移（分钟，东正）→ POSIX TZ 串，例如东八区 = UTC-8:00（符号是反的，POSIX 约定） */
function posixTz(offsetMin) {
  const sign = offsetMin >= 0 ? '-' : '+';
  const abs = Math.abs(Math.round(offsetMin));
  return 'UTC' + sign + Math.floor(abs / 60) + ':' + String(abs % 60).padStart(2, '0');
}

/**
 * 读设备当前时间。
 *
 * ONVIF 的 GetSystemDateAndTime 返回的是 UTC 与设备时区，两者分开给。
 * 这里一律用 Date.UTC 组装，绝不用本地 Date 构造 —— 否则 NAS 时区和
 * 设备时区不一致时算出来的偏差会差好几个小时（正是要修的那个问题）。
 *
 * @returns {Promise<{date: Date, tz: string, type: string, daylight: boolean}>}
 */
async function getDeviceTime(xaddr, creds, timeoutMs) {
  const xml = await soapCall(xaddr, NS.tds + '/GetSystemDateAndTime',
    '<tds:GetSystemDateAndTime/>', creds, timeoutMs || 6000);
  const block = tagBlocks(xml, 'UTCDateTime')[0];
  const inner = block ? block.inner : xml;
  const num = (tag, def) => {
    const v = parseInt(tagText(inner, tag), 10);
    return Number.isFinite(v) ? v : def;
  };
  const year = num('Year', 0);
  const month = num('Month', 0);
  const day = num('Day', 0);
  if (!year || !month || !day) throw new Error('设备没有返回有效时间（可能不支持 ONVIF 校时）');
  const date = new Date(Date.UTC(year, month - 1, day,
    num('Hour', 0), num('Minute', 0), num('Second', 0)));
  if (!Number.isFinite(date.getTime())) throw new Error('设备返回的时间无法解析');
  return {
    date,
    tz: tagText(xml, 'TZ'),
    type: tagText(xml, 'DateTimeType') || 'Unknown',
    daylight: /true/i.test(tagText(xml, 'DaylightSavings')),
  };
}

/**
 * 写设备时间。
 *
 * 只走 Manual 模式：NTP 模式需要设备能访问到 NTP 服务器，内网里的摄像机
 * 大多连不上外网，切 NTP 反而会让时间更乱。tz 留空时沿用设备当前时区。
 *
 * @param {Date} date 要写入的时刻（绝对时间）
 * @param {string} [tz] POSIX 时区串，例如 CST-8:00
 */
async function setDeviceTime(xaddr, creds, date, tz, timeoutMs) {
  const p = utcParts(date);
  const zone = String(tz || '').trim() || 'UTC-8:00';
  const body =
    '<tds:SetSystemDateAndTime>' +
    '<tds:DateTimeType>Manual</tds:DateTimeType>' +
    '<tds:DaylightSavings>false</tds:DaylightSavings>' +
    '<tds:UTCDateTime>' +
    '<tt:Time><tt:Hour>' + p.hour + '</tt:Hour>' +
    '<tt:Minute>' + p.minute + '</tt:Minute>' +
    '<tt:Second>' + p.second + '</tt:Second></tt:Time>' +
    '<tt:Date><tt:Year>' + p.year + '</tt:Year>' +
    '<tt:Month>' + p.month + '</tt:Month>' +
    '<tt:Day>' + p.day + '</tt:Day></tt:Date>' +
    '</tds:UTCDateTime>' +
    '<tds:TimeZone><tt:TZ>' + esc(zone) + '</tt:TZ></tds:TimeZone>' +
    '</tds:SetSystemDateAndTime>';
  await soapCall(xaddr, NS.tds + '/SetSystemDateAndTime', body, creds, timeoutMs || 8000);
  return { date, tz: zone };
}

/* ============================ 图像设置（Imaging Service） ============================ */

const imagingSvcCache = new Map();

/**
 * 取设备的 Imaging 服务地址（亮度/对比度/曝光/白平衡/红外夜视都归它管）。
 * 优先 GetCapabilities 里的 Imaging 块；没实现的设备按约定路径兜底。
 */
async function imagingService(xaddr, creds, timeoutMs) {
  const hit = imagingSvcCache.get(xaddr);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.url;

  let url = '';
  try {
    const xml = await soapCall(xaddr, NS.tds + '/GetCapabilities', '<tds:GetCapabilities/>', creds, timeoutMs || 6000);
    const blk = tagBlocks(xml, 'Imaging');
    if (blk.length) url = tagText(blk[0].inner, 'XAddr');
  } catch (_) { /* 设备没实现 GetCapabilities，下面按约定地址兜底 */ }

  if (!url) {
    const cands = ['/onvif-imaging', '/onvif/imaging_service', '/onvif/imaging'];
    for (const p of cands) {
      let c = '';
      try { c = new URL(p, xaddr).toString(); } catch (_) { continue; }
      if (await probeService(c, 2000)) { url = c; break; }
    }
  }
  if (!url) throw new Error('设备没有提供 ONVIF 图像服务地址（可能不支持图像设置）');

  imagingSvcCache.set(xaddr, { url, at: Date.now() });
  return url;
}

/**
 * 取图像设置要挂的 VideoSourceConfigurationToken。
 * SetImagingSettings 必须带它（告诉设备改哪一路 sensor 的画面）；
 * 一般每台相机只有一个视频源配置，取第一个即可。
 */
async function videoSourceToken(mediaUrl, creds, timeoutMs) {
  const xml = await soapCall(mediaUrl, NS.trt + '/GetVideoSourceConfigurations',
    '<trt:GetVideoSourceConfigurations/>', creds, timeoutMs || 6000);
  const blk = tagBlocks(xml, 'Configurations')[0];
  const token = blk ? (attr(blk.attrs, 'token') || tagText(blk.inner, 'Name')) : '';
  if (!token) throw new Error('设备没有返回视频源配置（无法定位图像设置的归属）');
  return token;
}

/** 解析 GetImagingSettings 响应；_inner 留着整块回写用（和编码配置同一套路） */
function parseImagingSettings(block) {
  const i = block.inner;
  const num = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
  };
  const sub = (parent) => {
    const b = tagBlocks(i, parent)[0];
    return b ? b.inner : '';
  };
  // 父块里的字段（Exposure/WhiteBalance/WDR/BLC 的 Mode、Level 都重名，必须按父块取）
  const subField = (parent, tag, wantNum) => {
    const inner = sub(parent);
    if (!inner) return null;
    const raw = tagText(inner, tag);
    if (raw === '') return null;
    return wantNum ? num(raw) : String(raw).trim();
  };
  const topField = (tag, wantNum) => {
    const raw = tagText(i, tag);
    if (raw === '') return null;
    return wantNum ? num(raw) : String(raw).trim();
  };
  return {
    brightness: topField('Brightness', true),
    colorSaturation: topField('ColorSaturation', true),
    contrast: topField('Contrast', true),
    sharpness: topField('Sharpness', true),
    irCutFilter: topField('IrCutFilter', false),
    exposureMode: subField('Exposure', 'Mode', false),
    exposureLevel: subField('Exposure', 'Level', true),
    whiteBalanceMode: subField('WhiteBalance', 'Mode', false),
    cbGain: subField('WhiteBalance', 'CbGain', true),
    crGain: subField('WhiteBalance', 'CrGain', true),
    wdrMode: subField('WideDynamicRange', 'Mode', false),
    wdrLevel: subField('WideDynamicRange', 'Level', true),
    blcMode: subField('BacklightCompensation', 'Mode', false),
    blcLevel: subField('BacklightCompensation', 'Level', true),
    /** 原始 XML 片段，写入时整块回写用；不对外暴露 */
    _inner: i,
  };
}

/** 读设备的图像设置（改它等同于登录摄像机网页后台调画面） */
async function getImagingSettings(imagingUrl, vsToken, creds, timeoutMs) {
  const body = '<timg:GetImagingSettings xmlns:timg="' + NS.timg + '">' +
    '<timg:VideoSourceConfigurationToken>' + esc(vsToken) + '</timg:VideoSourceConfigurationToken>' +
    '</timg:GetImagingSettings>';
  const xml = await soapCall(imagingUrl, NS.timg + '/GetImagingSettings', body, creds, timeoutMs || 8000);
  const blk = tagBlocks(xml, 'ImagingSettings')[0];
  if (!blk) throw new Error('设备没有返回图像设置数据');
  return parseImagingSettings(blk);
}

/**
 * 解析 GetOptions 响应：设备支持哪些项、范围多大。
 * ONVIF 里模式列表是「空格分隔的枚举值」（如 <Mode>AUTO MANUAL</Mode>），
 * 数值范围是 <Min>/<Max>。设备不给的字段就不给调（前端也不渲染）。
 */
function parseImagingOptions(xml) {
  const blk = tagBlocks(xml, 'ImagingOptions')[0];
  if (!blk) return null;
  const i = blk.inner;
  const range = (tag) => rangeOf(i, tag);
  const modes = (parent, tag) => {
    const b = tagBlocks(i, parent)[0];
    if (!b) return null;
    const raw = tagText(b.inner, tag || 'Mode');
    if (!raw) return null;
    const list = String(raw).trim().split(/\s+/).filter(Boolean);
    return list.length ? list : null;
  };
  const subRange = (parent, tag) => {
    const b = tagBlocks(i, parent)[0];
    return b ? rangeOf(b.inner, tag || 'Level') : null;
  };
  return {
    brightness: range('Brightness'),
    colorSaturation: range('ColorSaturation'),
    contrast: range('Contrast'),
    sharpness: range('Sharpness'),
    irCutFilterModes: modes('IrCutFilterModes'),
    exposure: {
      modes: modes('Exposure'),
      level: subRange('Exposure', 'Level'),
    },
    whiteBalance: {
      modes: modes('WhiteBalance'),
    },
    wideDynamicRange: {
      modes: modes('WideDynamicRange'),
      level: subRange('WideDynamicRange'),
    },
    backlightCompensation: {
      modes: modes('BacklightCompensation'),
      level: subRange('BacklightCompensation'),
    },
  };
}

/** 读设备图像参数的可选范围（设备不支持时调用方退化成只读展示） */
async function getImagingOptions(imagingUrl, vsToken, creds, timeoutMs) {
  const body = '<timg:GetOptions xmlns:timg="' + NS.timg + '">' +
    '<timg:VideoSourceConfigurationToken>' + esc(vsToken) + '</timg:VideoSourceConfigurationToken>' +
    '</timg:GetOptions>';
  const xml = await soapCall(imagingUrl, NS.timg + '/GetOptions', body, creds, timeoutMs || 8000);
  return parseImagingOptions(xml);
}

/**
 * 在 XML 里改一个字段值，支持限定父块（Exposure 的 Mode、WDR 的 Level 等重名字段）。
 * 与编码配置同一原则：设备没有这个字段就跳过，绝不凭空往设备 XML 里加节点。
 * @returns {boolean} 是否真的改了
 */
function patchField(inner, parentTag, tag, val, changed, label) {
  let scope = inner;
  let wrap = null;
  if (parentTag) {
    const pre = new RegExp('(<(?:[\\w.-]+:)?' + parentTag + '(?:\\s[^>]*)?>)([\\s\\S]*?)(</(?:[\\w.-]+:)?' + parentTag + '>)');
    const m = pre.exec(inner);
    if (!m) return false;   // 设备没这个父块（如不支持宽动态），跳过
    wrap = (newScope) => inner.replace(pre, (mm, a, b, c) => a + newScope + c);
    scope = m[2];
  }
  const re = new RegExp('(<(?:[\\w.-]+:)?' + tag + '>)([\\s\\S]*?)(</(?:[\\w.-]+:)?' + tag + '>)');
  const f = re.exec(scope);
  if (!f) return false;     // 设备没这个字段，别凭空加
  const curVal = String(f[2]).trim();
  if (curVal === String(val)) return false;   // 值没变，不算改动
  const patched = scope.replace(re, (m2, a, b2, c2) => a + esc(String(val)) + c2);
  changed.push({ field: label || tag, from: curVal, to: String(val) });
  return wrap ? wrap(patched) : patched;
}

/**
 * 写设备的图像设置。
 * 做法：读当前 ImagingSettings 原始 XML → 只替换要改的值 → 整块回写。
 * 设备没有的字段（如不支持宽动态）自动跳过，changed 里如实记录。
 */
async function setImagingSettings(imagingUrl, vsToken, creds, patch, timeoutMs) {
  const cur = await getImagingSettings(imagingUrl, vsToken, creds, timeoutMs);
  let inner = String(cur._inner || '');

  const changed = [];
  const simple = [
    ['brightness', 'Brightness', null, '亮度'],
    ['colorSaturation', 'ColorSaturation', null, '饱和度'],
    ['contrast', 'Contrast', null, '对比度'],
    ['sharpness', 'Sharpness', null, '锐度'],
    ['irCutFilter', 'IrCutFilter', null, '红外夜视'],
    ['exposureLevel', 'Level', 'Exposure', '曝光量'],
    ['cbGain', 'CbGain', 'WhiteBalance', '白平衡蓝增益'],
    ['crGain', 'CrGain', 'WhiteBalance', '白平衡红增益'],
    ['wdrLevel', 'Level', 'WideDynamicRange', '宽动态等级'],
    ['blcLevel', 'Level', 'BacklightCompensation', '背光补偿等级'],
  ];
  const modeFields = [
    ['exposureMode', 'Mode', 'Exposure', '曝光模式'],
    ['whiteBalanceMode', 'Mode', 'WhiteBalance', '白平衡模式'],
    ['wdrMode', 'Mode', 'WideDynamicRange', '宽动态'],
    ['blcMode', 'Mode', 'BacklightCompensation', '背光补偿'],
  ];
  const todos = [];
  for (const [key, tag, parent, label] of simple) {
    if (patch[key] === undefined || patch[key] === null || patch[key] === '') continue;
    todos.push({ parent, tag, val: patch[key], label });
  }
  for (const [key, tag, parent, label] of modeFields) {
    if (!patch[key]) continue;
    todos.push({ parent, tag, val: patch[key], label });
  }

  let out = inner;
  for (const t of todos) {
    const next = patchField(out, t.parent, t.tag, t.val, changed, t.label);
    if (next !== false) out = next;
  }
  if (!changed.length) return { changed: [], applied: true, noop: true };

  const body = '<timg:SetImagingSettings xmlns:timg="' + NS.timg + '">' +
    '<timg:VideoSourceConfigurationToken>' + esc(vsToken) + '</timg:VideoSourceConfigurationToken>' +
    '<timg:ImagingSettings>' + out + '</timg:ImagingSettings>' +
    '</timg:SetImagingSettings>';
  await soapCall(imagingUrl, NS.timg + '/SetImagingSettings', body, creds, timeoutMs || 15000);
  return { changed, applied: true, noop: false };
}

/**
 * 重启摄像机（tds:SystemReboot）。
 * 重启期间拉流断、录像断，一般 30~60 秒后自动恢复，调用方要如实告知用户。
 */
async function systemReboot(xaddr, creds, timeoutMs) {
  const xml = await soapCall(xaddr, NS.tds + '/SystemReboot', '<tds:SystemReboot/>', creds, timeoutMs || 15000);
  return { message: tagText(xml, 'Message').trim() };
}

/* ============================ 网络配置（读/改相机 IP） ============================ */

/** 解析 GetNetworkInterfaces 响应：接口 token + IPv4 配置（DHCP / 手动地址 / 前缀长度） */
function parseNetworkInterfaces(xml) {
  const blk = tagBlocks(xml, 'NetworkInterfaces')[0];
  if (!blk) throw new Error('设备没有返回网络接口数据');
  const i = blk.inner;
  const cfgB = tagBlocks(i, 'Config')[0];
  const cfg = cfgB ? cfgB.inner : i;
  const manualB = tagBlocks(cfg, 'Manual')[0];
  const manual = manualB ? manualB.inner : '';
  return {
    token: attr(blk.attrs, 'token'),
    dhcp: /^true$/i.test(tagText(cfg, 'DHCP').trim()),
    ip: tagText(manual, 'Address').trim(),
    prefixLength: parseInt(tagText(manual, 'PrefixLength'), 10) || 24,
  };
}

/**
 * 读相机当前网络配置（接口 token、DHCP、IP、掩码前缀、网关）。
 * 网关读不到（老固件不实现）就留空——不改它就是了，不影响 IP 本身。
 */
async function getNetworkSetup(xaddr, creds, timeoutMs) {
  const xml = await soapCall(xaddr, NS.tds + '/GetNetworkInterfaces',
    '<tds:GetNetworkInterfaces/>', creds, timeoutMs || 8000);
  const net = parseNetworkInterfaces(xml);
  let gateway = '';
  try {
    const gx = await soapCall(xaddr, NS.tds + '/GetNetworkDefaultGateway',
      '<tds:GetNetworkDefaultGateway/>', creds, timeoutMs || 6000);
    const gb = tagBlocks(gx, 'NetworkGateway')[0];
    if (gb) gateway = tagText(gb.inner, 'IPv4Address').trim();
  } catch (_) { /* 网关读不到就留空 */ }
  return Object.assign(net, { gateway });
}

/**
 * 写相机网络配置。
 *
 * IP / 掩码 / DHCP 走 SetNetworkInterfaces（Manual 段必须带上，即使 DHCP 开着——
 * 有些固件对缺 Manual 的请求直接拒收）；网关走 SetNetworkDefaultGateway，
 * 只在给了值且确实变化时才发。
 *
 * ⚠️ 这是高风险操作：写错 IP 相机立即失联。校验（格式、与 NVR 的连通性判断）
 * 在 API 层做，这里只管按 ONVIF 协议写。changed 只记录真正变化的项。
 */
async function setNetworkSetup(xaddr, creds, token, patch, timeoutMs) {
  const cur = await getNetworkSetup(xaddr, creds, timeoutMs);
  const changed = [];
  const wantDhcp = patch.dhcp === undefined ? cur.dhcp : !!patch.dhcp;
  const wantIp = patch.ip || cur.ip;
  const wantPrefix = Number.isFinite(patch.prefixLength) ? patch.prefixLength : cur.prefixLength;
  if (wantDhcp !== cur.dhcp) changed.push({ field: 'DHCP', from: String(cur.dhcp), to: String(wantDhcp) });
  if (wantIp && wantIp !== cur.ip) changed.push({ field: 'IP 地址', from: cur.ip, to: wantIp });
  if (wantPrefix !== cur.prefixLength) changed.push({ field: '子网掩码前缀', from: String(cur.prefixLength), to: String(wantPrefix) });

  const ipChanged = changed.some((c) => c.field === 'IP 地址' || c.field === '子网掩码前缀');
  const dhcpChanged = changed.some((c) => c.field === 'DHCP');

  if (ipChanged || dhcpChanged) {
    const body = '<tds:SetNetworkInterfaces>' +
      '<tds:InterfaceToken>' + esc(token) + '</tds:InterfaceToken>' +
      '<tds:NetworkInterface>' +
      '<tt:IPv4><tt:Enabled>true</tt:Enabled><tt:Config>' +
      '<tt:Manual><tt:Address>' + esc(wantIp) + '</tt:Address>' +
      '<tt:PrefixLength>' + wantPrefix + '</tt:PrefixLength></tt:Manual>' +
      '<tt:DHCP>' + (wantDhcp ? 'true' : 'false') + '</tt:DHCP>' +
      '</tt:Config></tt:IPv4>' +
      '</tds:NetworkInterface></tds:SetNetworkInterfaces>';
    await soapCall(xaddr, NS.tds + '/SetNetworkInterfaces', body, creds, timeoutMs || 15000);
  }

  const gw = String(patch.gateway || '').trim();
  if (gw && gw !== cur.gateway) {
    changed.push({ field: '默认网关', from: cur.gateway || '（空）', to: gw });
    await soapCall(xaddr, NS.tds + '/SetNetworkDefaultGateway',
      '<tds:SetNetworkDefaultGateway><tds:NetworkGateway>' +
      '<tt:IPv4Address>' + esc(gw) + '</tt:IPv4Address>' +
      '</tds:NetworkGateway></tds:SetNetworkDefaultGateway>', creds, timeoutMs || 15000);
  }

  if (!changed.length) return { changed: [], applied: true, noop: true };
  return { changed, applied: true, noop: false };
}

module.exports = {
  discover,
  inspect,
  probeService,
  soapCall,
  localIPv4,
  expandCidr,
  tagText,
  tagBlocks,
  // 校时
  getDeviceTime,
  setDeviceTime,
  posixTz,
  // 云台
  listProfiles,
  ptzService,
  ptzCommand,
  ptzPresets,
  // 视频编码配置
  mediaService,
  getEncoderConfigs,
  getEncoderOptions,
  setEncoderConfig,
  profileEncoderMap,
  // 图像设置与设备维护
  imagingService,
  videoSourceToken,
  getImagingSettings,
  getImagingOptions,
  setImagingSettings,
  systemReboot,
  // 网络配置（读/改相机 IP）
  getNetworkSetup,
  setNetworkSetup,
};
