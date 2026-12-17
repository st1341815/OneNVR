'use strict';

/**
 * 健康决策（纯函数，便于单测）。
 *
 * 输入当前真实状态，输出对外健康结论 { status, ok, http }：
 *   - engineRunning: 引擎是否真实在跑（mediamtx.isRunning() 且 API 可达）
 *   - channels:      已启用通道数
 *   - streams:       实际在流的通道数（至少主/子一路 ready 或 standby）
 *   - uptime:        进程已运行秒数
 *   - lastStreamAt:  最近一次有流的时间戳（ms）
 *   - statesFresh:   最近一次轮询状态是否新鲜（<8s）
 *
 * 设计要点：
 *   - 启动后 60s 宽限期内引擎未起来算 "starting"，不算故障，
 *     避免 fnOS 在开机阶段误把应用判死而反复重启。
 *   - 引擎彻底没起来（宽限期后）→ engine-down：ok:false + HTTP 503，
 *     让 fnOS 的 status 探活据此把应用判停、进而重启。
 *   - 引擎在跑但所有通道长期无流 → degraded：仍 ok:true（相机离线/掉电是设备侧问题，
 *     不是应用故障），仅作提示，不触发重启，避免无谓打断录像。
 *   - 引擎卡死（标记为运行但 API 不可达）由看门狗负责重建，这里只如实反映。
 */
function healthDecision(s) {
  const uptime = s.uptime || 0;
  const channels = s.channels || 0;
  const streams = s.streams || 0;
  const fresh = s.statesFresh !== false;
  const noStreamFor = Date.now() - (s.lastStreamAt || 0);

  if (!s.engineRunning) {
    if (uptime < 60) return { status: 'starting', ok: true, http: 200 };
    return { status: 'engine-down', ok: false, http: 503 };
  }
  if (channels > 0 && fresh && streams === 0 && noStreamFor > 90000) {
    return { status: 'degraded', ok: true, http: 200 };
  }
  return { status: 'ok', ok: true, http: 200 };
}

module.exports = { healthDecision };
