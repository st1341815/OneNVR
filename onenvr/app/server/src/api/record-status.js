'use strict';

/**
 * 录像状态页：把「为什么没在录」一次讲清楚。
 *
 * 借鉴宇视「录像状态」页的「诊断结果」列，但不照搬它的数字码
 * （vodStopReason 0/1/2/255），直接给白话结论 + 下一步怎么做。
 * 数据全部来自现成状态：引擎 paths、录像计划、磁盘策略、录像索引。
 */

const db = require('../db');
const mt = require('../media/mediamtx');
const rtspProxy = require('../media/rtsp-proxy');
const scheduler = require('../scheduler');
const access = require('../util/access');
const { requireAuth } = require('./auth');

const MODE_LABEL = { off: '不录像', timed: '定时录像', motion: '事件录像', both: '定时 + 事件' };
const WEEK_LABEL = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function ymdLocal(d) {
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/**
 * 诊断优先级：越靠前越是「根因」，后面的都是它的表象。
 * 纯函数，单测可以直接喂假状态，不用起引擎。
 */
function diagnose(v) {
  const ch = v.ch, st = v.st || {};
  const level = (lvl, code, text, hint) => ({ level: lvl, code, text, hint });
  const err = String(st.lastError || ch.lastError || '').trim();

  if (!ch.enabled) return level('warn', 'disabled', '通道已停用', '到「通道管理」把这一路启用');
  if (!v.engineRunning) return level('error', 'engine', '录像引擎未运行', '在飞牛「应用中心 → OneNVR」停止后重新启动');
  if (v.disk && v.disk.stopAll) {
    return level('error', 'disk-stop', '空间不足，已按策略停止录像',
      '清理录像盘，或到「存储管理」改成「覆盖最早录像」');
  }
  if (v.disk && !v.disk.available) {
    return level('error', 'disk', '录像目录不可用', '到「存储管理」检查录像目录与硬盘状态');
  }
  if (ch.record_mode === 'off') {
    return level('warn', 'record-off', '这一路的录像已关闭', '到「通道管理」把录像模式改成定时或事件');
  }
  if (v.manual) return level('ok', 'manual', '手动录像中（忽略计划）', '关闭手动录像后恢复按计划执行');
  if (v.mode === 'off') {
    return level('idle', 'plan-off', '当前时段计划为「不录像」',
      '到「录像计划」把这一格刷成定时录像');
  }
  if (!st.ready && !st.standby) {
    return level('error', 'offline', '摄像机不在线，无法录像',
      err ? ('引擎报：' + err) : '检查网线、电源、IP 与摄像机账号密码，可用「离线诊断」排查');
  }
  if (v.stalled) {
    return level('error', 'stalled', '应录但长时间没有新录像文件',
      '检查录像目录写入权限、磁盘剩余空间，必要时重启应用');
  }
  // 【2.1.23】事件时段改为「常开预录」：命中之前那一段也在录（不再丢等关键帧的头），
  // 没命中的空白段由索引扫描判掉；这里只提示「没开移动侦测 = 事件时段什么都不会录」。
  if (v.mode === 'motion' && !ch.motion &&
      (ch.record_mode === 'motion' || ch.record_mode === 'both')) {
    return level('warn', 'motion-off', '事件时段要靠移动侦测，但这一路没开移动侦测',
      '到「配置 → 通道管理」给这一路打开移动侦测，事件时段才会录');
  }
  if (v.desired && !st.recording) {
    return level('error', 'not-recording', '已下发开录，引擎还没确认',
      '每 30 秒自动重试一次；持续出现请重启应用');
  }
  if (st.recording) {
    return level('ok', 'ok', '正常录像中', '');
  }
  if (st.standby) return level('ok', 'standby', '待机（没人看时按需拉流）', '有人预览或到录像时段会自动拉起');
  return level('ok', 'ok', '按计划待命', '');
}

function routes(app, deps) {
  const cfg = deps.cfg;
  const states = deps.states;

  app.get('/api/record/status', (ctx) => {
    requireAuth(ctx);
    const d = db.get();
    const rows = access.filterRows(ctx.user,
      d.all('SELECT id,idx,name,enabled,record_mode,motion FROM channels ORDER BY idx'));
    const engineRunning = mt.isRunning();
    const disk = scheduler.getDiskState();
    const health = scheduler.getHealth();
    const stalled = new Set(health.stalled || []);
    const now = new Date();
    // 显示用：dow=0 是周一，见 scheduler.currentMode 的换算说明
    const weekday = (now.getDay() + 6) % 7;

    const items = rows.map((ch) => {
      const name = mt.pathName(ch, 'main');
      const st = states.map[name] || {};
      const standby = !!(st.standby || rtspProxy.isStandby(name));
      const last = d.get('SELECT end_ts FROM recordings WHERE channel_id=? AND deleted=0 ORDER BY end_ts DESC LIMIT 1', ch.id);
      const mode = scheduler.currentMode(ch.id, now);
      const v = {
        ch, st: Object.assign({}, st, { standby }),
        engineRunning, disk, mode,
        manual: scheduler.isManualOn(name),
        desired: scheduler.getDesired(name),
        motionHold: scheduler.isMotionHold(name),
        stalled: stalled.has(ch.idx),
      };
      return {
        id: ch.id, idx: ch.idx, name: ch.name, enabled: !!ch.enabled,
        recordMode: ch.record_mode || 'off',
        recordModeLabel: MODE_LABEL[ch.record_mode] || ch.record_mode || '—',
        plan: {
          dayLabel: WEEK_LABEL[weekday],
          mode,
          modeLabel: MODE_LABEL[mode] || '不录像',
          hour: now.getHours(),
        },
        online: !!st.ready || standby,
        standby,
        recording: !!st.recording,
        desired: !!v.desired,
        codec: access.codecOf(st.tracks) || '—',
        kbps: Math.round((Number(st.bps) || 0) / 1000),
        lastError: String(st.lastError || ''),
        lastRecordAt: last ? Number(last.end_ts) : 0,
        diagnosis: diagnose(v),
      };
    });

    const problems = items.filter((x) => x.diagnosis.level === 'error' || x.diagnosis.level === 'warn').length;
    return {
      ok: true,
      at: Date.now(),
      engine: { running: engineRunning, available: mt.exists(cfg) },
      disk: { available: disk.available, stopAll: disk.stopAll, avail: disk.avail, usedPercent: Math.round(disk.usedPercent || 0) },
      today: { date: ymdLocal(now) },
      summary: {
        total: items.length,
        recording: items.filter((x) => x.recording).length,
        online: items.filter((x) => x.online).length,
        problems,
      },
      items,
    };
  });
}

module.exports = { routes, diagnose };
