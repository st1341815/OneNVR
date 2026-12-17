'use strict';

/**
 * 极简 SMTP 客户端（零依赖，纯 net/tls）。
 *
 * 为什么自己写：OneNVR 要求「零 npm 依赖 + 随包分发」，
 * 告警又要支持邮件（很多老项目/内网只开放 SMTP，不开放钉钉/飞书外网）。
 * 只实现告警短文本需要的子集：
 *   - 明文 25 / STARTTLS 587 / 隐式 TLS 465
 *   - EHLO → (STARTTLS) → AUTH LOGIN → MAIL FROM → RCPT TO（可多个）→ DATA → QUIT
 *   - 正文 UTF-8 base64（避免 8bit 传输被网关改写、也免了行长 998 限制）
 *   - 主题 RFC 2047 编码
 * 错误信息里保留服务器原始回复，排障时能直接看出是账号错、被拒收还是端口不通。
 */

const net = require('net');
const tls = require('tls');
const os = require('os');

const DEFAULT_TIMEOUT = 15000;

/** 把 socket 包成「一问一答」的 SMTP 会话 */
function reader(socket) {
  let buf = '';
  let lines = [];
  let waiter = null;
  let dead = null;

  const onData = (d) => {
    buf += d.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      lines.push(line);
      // "250 " 是回复结束行；"250-" 是续行
      if (/^\d{3} /.test(line)) {
        const text = lines.join('\n');
        const code = parseInt(line.slice(0, 3), 10);
        lines = [];
        const w = waiter;
        waiter = null;
        if (w) w.resolve({ code, text });
      }
    }
  };
  const onErr = (e) => {
    dead = e;
    const w = waiter;
    waiter = null;
    if (w) w.reject(e);
  };
  const onClose = () => {
    if (!dead) dead = new Error('SMTP 连接被对端关闭');
    const w = waiter;
    waiter = null;
    if (w) w.reject(dead);
  };

  const attach = (s) => {
    s.on('data', onData);
    s.on('error', onErr);
    s.on('close', onClose);
  };
  const detach = (s) => {
    s.removeListener('data', onData);
    s.removeListener('error', onErr);
    s.removeListener('close', onClose);
  };

  attach(socket);

  return {
    next() {
      if (dead) return Promise.reject(dead);
      return new Promise((resolve, reject) => { waiter = { resolve, reject }; });
    },
    rebind(newSocket, oldSocket) {
      detach(oldSocket);
      lines = [];
      buf = '';
      dead = null;
      attach(newSocket);
    },
    detach(socket_) { detach(socket_); },
  };
}

function once(emitter, okEvent, errEvent, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      emitter.removeListener(okEvent, onOk);
      emitter.removeListener(errEvent, onErr);
      fn(v);
    };
    const onOk = () => finish(resolve);
    const onErr = (e) => finish(reject, e);
    const t = setTimeout(() => finish(reject, new Error((label || '连接') + '超时')), timeoutMs);
    emitter.once(okEvent, onOk);
    emitter.once(errEvent, onErr);
  });
}

function assertCode(reply, expect, what) {
  if (reply.code !== expect) {
    const e = new Error(what + '失败：' + reply.text.slice(0, 300));
    e.smtpCode = reply.code;
    throw e;
  }
}

function encWord(s) {
  return '=?UTF-8?B?' + Buffer.from(String(s || ''), 'utf8').toString('base64') + '?=';
}

/** 组装 MIME 文本（纯文本 + base64 正文） */
function buildMessage(opts) {
  const from = opts.from;
  const to = Array.isArray(opts.to) ? opts.to : String(opts.to || '').split(',');
  const rcpts = to.map((s) => String(s).trim()).filter(Boolean);
  const subject = encWord(opts.subject || '(无主题)');
  const raw = String(opts.text || '').replace(/\r?\n/g, '\r\n');
  const b64 = Buffer.from(raw, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
  const headers = [
    'From: ' + from,
    'To: ' + rcpts.join(', '),
    'Subject: ' + subject,
    'Date: ' + new Date(opts.date || Date.now()).toUTCString(),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    'Message-ID: <' + Date.now() + '.' + Math.random().toString(36).slice(2) + '@onenvr>',
  ];
  return { rcpts, data: headers.join('\r\n') + '\r\n\r\n' + b64 };
}

/** 发送邮件。@returns {Promise<{ok:true, to:string[]}>} */
async function send(opts) {
  const o = opts || {};
  const host = String(o.host || '').trim();
  const port = Number(o.port) || (o.secure ? 465 : 25);
  const timeoutMs = Number(o.timeoutMs) || DEFAULT_TIMEOUT;
  if (!host) throw new Error('SMTP 服务器地址为空');
  if (!o.from) throw new Error('发件人地址为空');
  const msg = buildMessage(o);
  if (!msg.rcpts.length) throw new Error('收件人地址为空');

  const implicitTls = !!o.secure;
  let socket;
  if (implicitTls) {
    socket = tls.connect({
      host, port, servername: host,
      rejectUnauthorized: o.rejectUnauthorized !== false,
    });
    await once(socket, 'secureConnect', 'error', timeoutMs, 'TLS 握手');
  } else {
    socket = net.connect({ host, port });
    await once(socket, 'connect', 'error', timeoutMs, '连接 SMTP');
  }
  socket.setTimeout(timeoutMs * 3, () => socket.destroy(new Error('SMTP 会话超时')));
  let rd = reader(socket);

  const cmd = async (text, expect, what) => {
    socket.write(text + '\r\n');
    const r = await rd.next();
    if (expect !== undefined) assertCode(r, expect, what || text.split(' ')[0]);
    return r;
  };

  try {
    assertCode(await rd.next(), 220, 'SMTP 欢迎语');
    const helo = o.helo || (os.hostname() || 'localhost').replace(/[^A-Za-z0-9.-]/g, '');
    let caps = await cmd('EHLO ' + helo, 250, 'EHLO');

    if (!implicitTls && /STARTTLS/i.test(caps.text) && o.starttls !== false) {
      await cmd('STARTTLS', 220, 'STARTTLS');
      rd.detach(socket);
      const old = socket;
      socket = tls.connect({
        socket: old, servername: host,
        rejectUnauthorized: o.rejectUnauthorized !== false,
      });
      await once(socket, 'secureConnect', 'error', timeoutMs, 'STARTTLS 握手');
      socket.setTimeout(timeoutMs * 3, () => socket.destroy(new Error('SMTP 会话超时')));
      rd = reader(socket);
      caps = await cmd('EHLO ' + helo, 250, 'EHLO(TLS)');
    }

    if (o.user) {
      await cmd('AUTH LOGIN', 334, 'AUTH LOGIN');
      await cmd(Buffer.from(String(o.user), 'utf8').toString('base64'), 334, '用户名');
      await cmd(Buffer.from(String(o.pass || ''), 'utf8').toString('base64'), 235, '密码');
    }

    await cmd('MAIL FROM:<' + String(o.from).replace(/^.*<|>.*$/g, '') + '>', 250, 'MAIL FROM');
    for (const rcpt of msg.rcpts) {
      const r = await cmd('RCPT TO:<' + rcpt.replace(/^.*<|>.*$/g, '') + '>');
      if (r.code !== 250 && r.code !== 251) assertCode(r, 250, 'RCPT TO ' + rcpt);
    }
    await cmd('DATA', 354, 'DATA');
    // 正文是 base64，不含以 '.' 开头的行；仍按 RFC 5321 做点填充，防万一
    const stuffed = msg.data.split('\r\n').map((l) => (l.startsWith('.') ? '.' + l : l)).join('\r\n');
    socket.write(stuffed + '\r\n.\r\n');
    const done = await rd.next();
    assertCode(done, 250, '投递');
    try { socket.write('QUIT\r\n'); } catch (_) {}
    return { ok: true, to: msg.rcpts };
  } finally {
    try { socket.end(); } catch (_) {}
    setTimeout(() => { try { socket.destroy(); } catch (_) {} }, 200).unref();
  }
}

module.exports = { send, buildMessage, encWord };
