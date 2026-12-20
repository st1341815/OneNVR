'use strict';

/**
 * 实况：给前端签发播放地址，并汇总通道在线状态。
 * 2.1.28 起两条路并存：
 *   - WebRTC(WHEP)：延迟 0.3~1 秒，握手走 8080 的 /webrtc/* 反代，媒体走 UDP 8189；
 *   - HLS：兜底。浏览器解不了该路编码（H.265 需要 Chrome 136+ 且带硬件解码）、
 *     或 ICE 连不上（跨网段/端口被封）时前端自动退回来。
 */

const db = require('../db');
const mt = require('../media/mediamtx');
const rtspProxy = require('../media/rtsp-proxy');
const scheduler = require('../scheduler');
const log = require('../util/log');
const { HttpError } = require('../util/http');
const { requireAuth, requireRole } = require('./auth');
const access = require('../util/access');

function routes(app, deps) {
  const cfg = deps.cfg;
  const states = deps.states;

  app.get('/api/live/:id/url', (ctx) => {
    requireAuth(ctx);
    const id = Number(ctx.params.id);
    const ch = db.get().get('SELECT * FROM channels WHERE id=?', id);
    if (!ch) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, ch.idx)) throw new HttpError(403, '无权访问该通道');
    if (!ch.enabled) throw new HttpError(400, '通道已停用');

    const main = mt.pathName(ch, 'main');
    const sub = mt.pathName(ch, 'sub');
    const st = states.map[main] || {};
    const stSub = states.map[sub] || {};
    const standby = !!(st.standby || rtspProxy.isStandby(main));

    return {
      ok: true,
      channel: { id: ch.id, idx: ch.idx, name: ch.name },
      // 实况优先走 WebRTC（WHEP，延迟 0.3~1 秒），浏览器解不了/连不上由前端自动回退 HLS
      webrtc: cfg.mediamtx.webrtc !== false,
      main: {
        path: main,
        hls: '/hls/' + main + '/index.m3u8',
        webrtc: '/webrtc/' + main + '/whep',
        available: !!ch.main_url,
      },
      sub: ch.sub_url ? {
        path: sub,
        hls: '/hls/' + sub + '/index.m3u8',
        webrtc: '/webrtc/' + sub + '/whep',
        available: true,
      } : null,
      status: {
        online: !!st.ready || standby,
        standby: standby,
        ready: !!st.ready,
        tracks: st.tracks || [],
        codec: access.codecOf(st.tracks),
        subCodec: access.codecOf(stSub.tracks),
        subOnline: !!stSub.ready,
        readers: st.readers || 0,
        bytes: st.bytes || 0,
        lastError: st.lastError || '',
        mediamtxRunning: mt.isRunning(),
      },
    };
  });

  // 所有通道的实时状态（前端轮询）
  app.get('/api/live/status', (ctx) => {
    requireAuth(ctx);
    const rows = access.filterRows(ctx.user,
      db.get().all('SELECT id,idx,name,enabled FROM channels ORDER BY idx'));
    return {
      ok: true,
      engine: {
        running: mt.isRunning(), available: mt.exists(cfg),
        // 服务端关掉 WebRTC（NVR_WEBRTC=0）时前端直接走 HLS，别白等 4 秒超时
        webrtc: cfg.mediamtx.webrtc !== false,
      },
      items: rows.map((r) => {
        const main = mt.pathName(r, 'main');
        const st = states.map[main] || {};
        const stSub = states.map[mt.pathName(r, 'sub')] || {};
        // 主动停掉拉流 ≠ 设备离线：区分对待，否则「全部停止」后通道全变红
        const standby = !!(st.standby || rtspProxy.isStandby(main));
        return {
          id: r.id, idx: r.idx, name: r.name, enabled: !!r.enabled,
          online: !!st.ready || standby, standby: standby,
          recording: !!st.recording, readers: st.readers || 0,
          // 实测码率：两次轮询之间的字节差，引擎本身不提供码率字段
          bps: Number(st.bps) || 0, subBps: Number(stSub.bps) || 0,
          lastError: st.lastError || '', codec: access.codecOf(st.tracks),
          subCodec: access.codecOf(stSub.tracks), subOnline: !!stSub.ready,
        };
      }),
      at: Date.now(),
    };
  });
  /**
   * 「全部停止 / 全部播放」同步到后端。
   * 前端的 localStorage 偏好在每次打开页面时会再同步一次，保证刷新后后端
   * 不会偷偷把 ffmpeg 拉起来；点停止时立即释放非录像路，不等空闲超时。
   * 手机端不调这个接口，它的 HLS 请求本身就会按需只拉起正在看的那一路。
   */
  app.post('/api/live/preview', (ctx) => {
    requireAuth(ctx);
    const body = ctx.body || {};
    const playing = body.playing !== false;
    const affected = playing ? rtspProxy.wakeAll() : rtspProxy.stopIdle();
    return {
      ok: true, playing, affected,
      running: rtspProxy.status().filter((s) => s.running).length,
    };
  });

  // 手动录像开关（优先于录像计划，直到用户关闭）
  app.post('/api/live/:id/record', async (ctx) => {
    requireRole(ctx, ['admin', 'operator']);
    const id = Number(ctx.params.id);
    const ch = db.get().get('SELECT * FROM channels WHERE id=?', id);
    if (!ch) throw new HttpError(404, '通道不存在');
    if (!access.canAccess(ctx.user, ch.idx)) throw new HttpError(403, '无权操作该通道');
    const on = ctx.body.on === undefined ? true : !!ctx.body.on;
    const name = mt.pathName(ch, 'main');

    scheduler.setManual(name, on);
    const ok = await mt.setRecord(cfg, name, on);
    log.info('通道 ' + ch.idx + ' ' + (on ? '开始' : '停止') + '手动录像' + (ok ? '' : '（引擎未响应）'));
    return { ok: true, recording: on, applied: ok };
  });
}

module.exports = { routes };
