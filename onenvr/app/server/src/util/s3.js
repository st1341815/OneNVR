'use strict';

/**
 * 极简 S3 客户端：只用 Node 内置模块（http/https + crypto）实现 AWS SigV4。
 *
 * 为什么不用 aws-sdk / @aws-sdk/client-s3：
 *   OneNVR 是 fnOS 原生 fpk 包（零 npm 依赖，node >= 22.5 + node:sqlite），
 *   为一个备份上传功能引入整套 SDK（几十 MB）不划算，所以这里自己签。
 *
 * 为什么不用内置 fetch：
 *   fetch 会自己补 Host / Content-Length，而 SigV4 要求签名用的 header 与实际发出
 *   的完全一致；一旦 header 大小写或顺序被改写，签名对不上，报出来还是看不懂的 403。
 *   用 http.request 逐字段控制最省心。
 *
 * 只实现备份需要的动作：PutObject / GetObject / HeadObject / ListObjectsV2 /
 * DeleteObject / HeadBucket。够用就好，不做通用 SDK。
 */

const crypto = require('crypto');
const http = require('http');
const https = require('https');

const SERVICE = 's3';
const ALGO = 'AWS4-HMAC-SHA256';

// HEAD 请求没有响应体，拿不到 S3 的 XML 错误码，只能按状态码给人话
const HINT_BY_STATUS = {
  400: '请求被拒绝（参数或签名格式不对）',
  401: '凭据无效（Access Key / Secret Key 不对）',
  403: '无权访问（检查密钥权限、bucket 名、或签名密钥是否与服务器一致）',
  404: '对象存储地址或 bucket 不存在',
  500: '对象存储内部错误',
  503: '对象存储暂不可用',
};

class S3Error extends Error {
  constructor(message, code, status, op) {
    super(message);
    this.code = code || '';
    this.status = Number(status || 0);
    this.op = op || '';
  }
  toString() {
    const bits = [this.op, this.code, this.status ? ('HTTP ' + this.status) : ''].filter(Boolean);
    return bits.length ? (this.message + '（' + bits.join(' · ') + '）') : this.message;
  }
}

function hmac(key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest();
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** RFC3986 编码：保留 unreserved（A-Za-z0-9-_.~）+ extraSafe，其余转义为大写十六进制。 */
function rfcEncode(s, extraSafe) {
  const safe = '-_.~' + (extraSafe || '');
  let out = '';
  const str = String(s);
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const code = str.charCodeAt(i);
    const unreserved = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) || safe.indexOf(ch) >= 0;
    if (unreserved) { out += ch; continue; }
    for (const b of Buffer.from(ch, 'utf8')) out += '%' + b.toString(16).toUpperCase();
  }
  return out;
}

/** 逐段编码对象路径，保留分隔符 /（key 里的 / 是层级，不能编成 %2F）。 */
function canonicalPath(p) {
  return String(p).split('/').map((seg) => rfcEncode(seg)).join('/');
}

/** 把 S3 的 XML 错误体拆成 [code, message]；不是 XML 就返回空码。 */
function parseError(body, status) {
  let text = '';
  try { text = body.toString('utf8'); } catch (_) { return ['', '']; }
  const m = /<Code>([\s\S]*?)<\/Code>/.exec(text);
  const code = m ? m[1].trim() : '';
  const m2 = /<Message>([\s\S]*?)<\/Message>/.exec(text);
  const msg = m2 ? m2[1].trim() : text.trim().slice(0, 200);
  return [code, msg];
}

class S3Client {
  constructor(opts) {
    const o = opts || {};
    const raw = String(o.endpoint || '').trim();
    if (!raw) throw new S3Error('未填写对象存储地址（endpoint）');
    const withScheme = raw.indexOf('://') < 0 ? ('http://' + raw) : raw;
    let parsed;
    try { parsed = new URL(withScheme); } catch (_) { throw new S3Error('对象存储地址解析失败：' + raw); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new S3Error('对象存储地址只支持 http/https：' + o.endpoint);
    }
    if (!parsed.hostname) throw new S3Error('对象存储地址缺少主机名：' + o.endpoint);
    this.scheme = parsed.protocol === 'https:' ? 'https' : 'http';
    this.host = parsed.hostname;
    this.port = parsed.port ? Number(parsed.port) : (this.scheme === 'https' ? 443 : 80);
    this.basePath = (parsed.pathname || '/').replace(/\/+$/, '');
    this.accessKey = String(o.accessKey || '').trim();
    this.secretKey = String(o.secretKey || '').trim();
    this.region = String(o.region || 'us-east-1').trim() || 'us-east-1';
    this.verifySsl = o.verifySsl !== false;
    this.timeout = Number(o.timeout || 20) * 1000;
    this.pathStyle = o.pathStyle !== false;
    if (!this.accessKey || !this.secretKey) throw new S3Error('缺少 Access Key / Secret Key');
  }

  _signingKey(datestamp) {
    let k = hmac(Buffer.from('AWS4' + this.secretKey, 'utf8'), datestamp);
    k = hmac(k, this.region);
    k = hmac(k, SERVICE);
    return hmac(k, 'aws4_request');
  }

  _authHeaders(method, path, query, body, extraHeaders) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const datestamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body || Buffer.alloc(0));

    const headers = {
      host: (this.port === 80 || this.port === 443) ? this.host : (this.host + ':' + this.port),
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    for (const k of Object.keys(extraHeaders || {})) {
      const v = extraHeaders[k];
      if (v == null) continue;
      headers[k.toLowerCase()] = String(v);
    }

    const signedNames = Object.keys(headers).sort();
    const canonicalHeaders = signedNames.map((k) => k + ':' + String(headers[k]).trim() + '\n').join('');
    const signedHeaders = signedNames.join(';');

    const qItems = Object.keys(query || {}).sort()
      .map((k) => rfcEncode(k) + '=' + rfcEncode(String(query[k])));
    const canonicalQuery = qItems.join('&');

    const fullPath = canonicalPath(this.basePath + path);
    const canonicalRequest = [method, fullPath, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = datestamp + '/' + this.region + '/' + SERVICE + '/aws4_request';
    const stringToSign = [ALGO, amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const signature = crypto.createHmac('sha256', this._signingKey(datestamp))
      .update(stringToSign, 'utf8').digest('hex');

    const out = Object.assign({}, headers);
    out.Authorization = ALGO + ' Credential=' + this.accessKey + '/' + scope +
      ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;
    delete out.host;
    return out;
  }

  _request(method, path, query, body, extraHeaders, op) {
    const headers = this._authHeaders(method, path, query || {}, body, extraHeaders || {});
    const qs = Object.keys(query || {}).sort()
      .map((k) => rfcEncode(k) + '=' + rfcEncode(String(query[k]))).join('&');
    let target = canonicalPath(this.basePath + path);
    if (qs) target += '?' + qs;
    const buf = body ? (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')) : null;
    if (buf) headers['Content-Length'] = String(buf.length);

    return new Promise((resolve, reject) => {
      const isHttps = this.scheme === 'https';
      const mod = isHttps ? https : http;
      const reqOpts = {
        method, host: this.host, port: this.port, path: target, headers, timeout: this.timeout,
      };
      if (isHttps && !this.verifySsl) reqOpts.rejectUnauthorized = false;

      const req = mod.request(reqOpts, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const data = Buffer.concat(chunks);
          const lowerHeaders = {};
          for (const k of Object.keys(res.headers)) lowerHeaders[k.toLowerCase()] = res.headers[k];
          if (res.statusCode >= 400) {
            const [code, msg] = parseError(data, res.statusCode);
            reject(new S3Error(msg || HINT_BY_STATUS[res.statusCode] || ('HTTP ' + res.statusCode),
              code, res.statusCode, op));
            return;
          }
          resolve({ status: res.statusCode, data, headers: lowerHeaders });
        });
      });
      req.on('timeout', () => { req.destroy(new S3Error('连接对象存储超时', '', 0, op)); });
      req.on('error', (e) => { reject(e instanceof S3Error ? e : new S3Error('连不上对象存储：' + e.message, '', 0, op)); });
      if (buf) req.write(buf);
      req.end();
    });
  }

  async headBucket(bucket) {
    await this._request('HEAD', '/' + bucket, null, null, null, 'HeadBucket');
    return true;
  }

  async putObject(bucket, key, body, contentType) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    await this._request('PUT', '/' + bucket + '/' + key, null, buf,
      { 'content-type': contentType || 'application/json' }, 'PutObject');
    return true;
  }

  async getObject(bucket, key) {
    const r = await this._request('GET', '/' + bucket + '/' + key, null, null, null, 'GetObject');
    return r.data;
  }

  async headObject(bucket, key) {
    const r = await this._request('HEAD', '/' + bucket + '/' + key, null, null, null, 'HeadObject');
    const h = r.headers;
    return {
      size: Number(h['content-length'] || 0),
      etag: String(h.etag || '').replace(/^"|"$/g, ''),
      lastModified: h['last-modified'] || '',
      contentType: h['content-type'] || '',
    };
  }

  async deleteObject(bucket, key) {
    await this._request('DELETE', '/' + bucket + '/' + key, null, null, null, 'DeleteObject');
    return true;
  }

  async listObjects(bucket, prefix, maxKeys, contToken) {
    const query = { 'list-type': '2', 'max-keys': String(Number(maxKeys || 1000)) };
    if (prefix) query.prefix = prefix;
    if (contToken) query['continuation-token'] = contToken;
    const r = await this._request('GET', '/' + bucket, query, null, null, 'ListObjectsV2');
    let text = '';
    try { text = r.data.toString('utf8'); } catch (_) { throw new S3Error('返回的不是合法 XML', '', 0, 'ListObjectsV2'); }
    const rows = [];
    let token = '';
    let truncated = false;
    const contRe = /<Contents>([\s\S]*?)<\/Contents>/g;
    let m;
    while ((m = contRe.exec(text)) !== null) {
      const seg = m[1];
      const row = {};
      const g = (name) => {
        const r2 = new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>').exec(seg);
        return r2 ? r2[1] : '';
      };
      row.key = g('Key');
      row.size = Number(g('Size') || 0);
      row.lastModified = g('LastModified');
      row.etag = g('ETag').replace(/^"|"$/g, '');
      if (row.key) rows.push(row);
    }
    const tok = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(text);
    if (tok) token = tok[1];
    const trunc = /<IsTruncated>([\s\S]*?)<\/IsTruncated>/.exec(text);
    if (trunc) truncated = trunc[1].trim().toLowerCase() === 'true';
    return { rows, token: truncated ? token : '' };
  }

  async listAll(bucket, prefix, limit) {
    const lim = Number(limit || 1000);
    const out = [];
    let token = '';
    let guard = 0;
    while (true) {
      const page = await this.listObjects(bucket, prefix, Math.min(1000, lim), token);
      out.push(...page.rows);
      guard += 1;
      if (!page.token || out.length >= lim || guard >= 20) break;
      token = page.token;
    }
    return out.slice(0, lim);
  }
}

module.exports = { S3Client, S3Error, SERVICE, ALGO };
