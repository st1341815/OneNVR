'use strict';

/**
 * H.265 转码接口：状态查询、按需启动、停止。
 *
 * 全部走「内部 RTSP / 本地录像文件」，前端永远拿不到、也传不来摄像机密码。
 * 转码结果只用于看，录像文件保持原始编码不动。
 */

const fs = require('fs');
const db = require('../db');
const mt = require('../media/mediamtx');
const tc = require('../media/transcode');
const { HttpError } = require('../util/http');
const { requireAuth, requireRole } = require('./auth');
const access = require('../util/access');
const reclayout = require('../util/reclayout');

function audit(ctx, action, detail) {
  try {
    db.get().run('INSERT INTO audit (ts,user_id,username,action,target,detail,ip) VALUES (?,?,?,?,?,?,?)',
      Date.now(), ctx.user ? ctx.user.id : null, ctx.user ? ctx.user.username : '',
      action, 'transcode', String(detail || ''), ctx.ip || '');
  } catch (_) {}
}

function routes(app, deps) {
  const cfg = deps.cfg;

  /** 组件状态与当前转码列表（前端用于显示「转码中 / 已达上限」） */
  app.get('/api/transcode/status', (ctx) => {
    requireAuth(ctx);
    return tc.status(cfg);
  });

  /** 启动一路转码；重复点击同一路会复用，拖动回放进度会重启该路 */
  app.post('/api/transcode/start', async (ctx) => {
    requireAuth(ctx);
    const body = ctx.body || {};
    const kind = body.kind === 'playback' ? 'playback' : 'live';
    const id = Number(body.channelId);
    const ch = db.get().get('SELECT * FROM channels WHERE id=?', id);
    if (!ch) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, ch.idx)) throw new HttpError(403, '无权访问该通道');
    if (!ch.enabled) throw new HttpError(400, '通道已停用');
    if (!mt.isRunning()) {
      throw new HttpError(503, '流媒体引擎未运行，请在应用中心停止后重新启动本应用');
    }

    // 双码流策略：主码流 H.265 原样存盘；转码输入默认优先子码流（低分辨率、
    // 解码缩放开销小），只有没配子码流或用户指定 main 时才转主码流。
    const pref = String(body.source || '').toLowerCase();
    const srcCfg = ['auto', 'sub', 'main'].includes(pref)
      ? Object.assign({}, cfg, {
        transcode: Object.assign({}, cfg.transcode, { source: pref }),
      })
      : cfg;
    let stream;
    let input;
    let outPath;
    let file = '';
    let seek = 0;

    if (kind === 'live') {
      stream = tc.chooseSource(srcCfg, ch);
      const src = stream === 'sub' ? ch.sub_url : ch.main_url;
      if (!src) throw new HttpError(400, stream === 'sub'
        ? '该通道未配置子码流，请先在通道管理里填写'
        : '该通道未配置主码流地址');
      // 从引擎内部拉流：ffmpeg 不需要再连一次摄像机，命令行里也没有账号密码
      input = 'rtsp://127.0.0.1:' + cfg.mediamtx.rtspPort + '/' + mt.pathName(ch, stream);
      outPath = mt.transcodeName(ch, stream);
    } else {
      stream = 'main';
      // 回放：直接读录像分段文件，用 -ss 做定位
      const raw = String(body.file || '');
      if (!raw) throw new HttpError(400, '缺少录像文件名');
      // 兼容「[YYYY-MM-DD/]文件名.mp4」（v1.0.7 起按天分目录，见 util/reclayout.js）
      // 与旧的扁平文件名；非法路径（.. 穿越等）一律拒绝
      file = reclayout.normRel(raw);
      const abs = reclayout.absOf(cfg, mt.pathName(ch, 'main'), raw);
      if (!file || !abs) throw new HttpError(400, '录像文件名不合法');
      let st;
      try { st = fs.statSync(abs); } catch (_) { throw new HttpError(404, '录像文件不存在'); }
      if (!st.isFile() || st.size < 1024) throw new HttpError(404, '录像文件不存在或已损坏');
      const n = Number(body.seek);
      seek = Number.isFinite(n) && n > 0 ? Math.min(86400, Math.round(n)) : 0;
      input = abs;
      outPath = mt.playbackName(ch);
    }

    const r = await tc.start(cfg, {
      kind, idx: ch.idx, stream, input, outPath, file, seek,
      viewerId: body.viewerId,
    });
    if (!r.ok) {
      throw new HttpError(r.reason === 'busy' ? 429 : 503, r.message || '转码启动失败');
    }

    audit(ctx, r.reused ? 'transcode-reuse' : 'transcode-start',
      'ch' + ch.idx + ' ' + kind + '/' + stream + (file ? ' ' + file : ''));
    return Object.assign({}, r, {
      channel: { id: ch.id, idx: ch.idx, name: ch.name },
      kind, stream,
      // 告知前端这是兼容播放，不是原始画质
      note: kind === 'live' && stream === 'sub'
        ? '已用子码流（低分辨率）作为转码输入，CPU 占用更低；主码流 H.265 原样存盘'
        : '正在转码为 H.264 兼容画面，按「转码设置」中的分辨率 / 帧率 / 码率输出',
    });
  });

  /**
   * 播放会话心跳：页面每 3 秒一次。超过「空闲回收」秒数没心跳就回收 ffmpeg。
   * 会话已被回收时返回 ok:false，前端据此提示重新点「转码播放」。
   */
  app.post('/api/transcode/heartbeat', (ctx) => {
    requireAuth(ctx);
    const body = ctx.body || {};
    const key = String(body.key || '');
    if (!key) throw new HttpError(400, '缺少转码标识');
    const s = tc.status(cfg).running.find((x) => x.key === key);
    if (s && !access.canAccess(ctx.user, s.idx)) throw new HttpError(403, '无权访问该通道');
    const r = tc.heartbeat(key, body.viewerId, cfg);
    return Object.assign({ ok: r.ok, reason: r.ok ? null : 'not-found' }, r);
  });

  /** 停止一路；管理员可用 all=true 清空全部 */
  app.post('/api/transcode/stop', (ctx) => {
    requireAuth(ctx);
    const body = ctx.body || {};
    if (body.all === true) {
      requireRole(ctx, ['admin', 'operator']);
      const st = tc.status(cfg);
      tc.stopAll();
      audit(ctx, 'transcode-stop-all', '共 ' + st.count + ' 路');
      return { ok: true, stopped: st.count };
    }
    const key = String(body.key || '');
    if (!key) throw new HttpError(400, '缺少转码标识');
    const s = tc.status(cfg).running.find((x) => x.key === key);
    if (s && !access.canAccess(ctx.user, s.idx)) throw new HttpError(403, '无权停止该通道的转码');

    // 只带 viewerId 表示「这个播放窗口关了」；多人看同一路时不会掐掉别人画面
    if (body.viewerId) {
      const r = tc.leave(key, body.viewerId);
      if (r.stopped) audit(ctx, 'transcode-stop', key + '（最后一个观看者离开）');
      return { ok: true, stopped: r.stopped, viewers: r.viewers };
    }

    const ok = tc.stop(key, 'user');
    if (ok) audit(ctx, 'transcode-stop', key);
    return { ok: true, stopped: ok ? 1 : 0 };
  });
}

module.exports = { routes };
