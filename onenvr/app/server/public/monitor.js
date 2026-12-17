/* ============================================================
   monitor.js —— OneNVR 监控能力（2.1 起不再有独立「监控」页签）

   · 顶栏「概况」→ #page-overview（在线时长 / 断流清单 / 覆盖率）
   · 顶栏「日志」→ #page-logs（运行日志倒序 + 导出）
   · 「配置」页四个面板（侧栏「监控与备份」组 + 「告警通知」）：
       录像巡检 #panel-monitor · 源端巡检 #panel-upstream
       告警通知 #panel-alert  · 配置备份 #panel-backup

   路由全在 app.js：switchPage() 调 enterOverview()/enterLogs()，
   配置页侧栏点击调 enterPanel(name)。这里不监听 #tabs，也不认 hash。
   ============================================================ */
(function () {
  'use strict';

  var S = {
    range: 'today',
    outFilter: 'all',         // all / le10 / b10_30 / b30_60 / gt60
    ov: null,
    out: null,
    cfg: null,
    notify: null,
    backups: null,
    logs: null,
    logsLines: 200,
    timer: null,
  };

  var RANGE_LABEL = { today: '今天', yesterday: '昨天', '7d': '近 7 天', '30d': '近 30 天' };
  var BUCKET_LABEL = { all: '全部', le10: '≤10 分钟', b10_30: '10–30 分钟', b30_60: '30 分钟–1 小时', gt60: '> 1 小时' };
  var KIND_LABEL = { auto: '自动识别', dingtalk: '钉钉机器人', wecom: '企业微信机器人', feishu: '飞书机器人', generic: '通用 Webhook', email: '电子邮件 SMTP' };
  var EVENTS = [
    ['outage', '录像断流'], ['report', '录像日报'], ['upstream', '源端巡检'],
    ['motion', '移动侦测'], ['offline', '通道离线'], ['online', '通道恢复'],
    ['stall', '录像停滞'], ['disk', '存储告警'], ['ip-follow', 'IP 自动跟随'],
  ];

  /* ---------------- 小工具 ---------------- */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtTime(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    return (d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function fmtDur(ms) {
    ms = Math.max(0, Number(ms) || 0);
    var m = Math.floor(ms / 60000), h = Math.floor(m / 60);
    if (h > 0) return h + ' 小时 ' + (m % 60) + ' 分';
    if (m > 0) return m + ' 分';
    return Math.round(ms / 1000) + ' 秒';
  }
  function pct(x) { return (Number(x || 0) * 100).toFixed(x >= 0.995 || x === 0 ? 0 : 1) + '%'; }
  function role() {
    var u = (window.NVR && window.NVR.user) || {};
    return u.role || '';
  }
  function isAdmin() { return role() === 'admin'; }
  function isStaff() { var r = role(); return r === 'admin' || r === 'operator'; }
  function toast(msg, err) {
    var el = $('#monToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'monToast';
      el.className = 'mon-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = 'mon-toast' + (err ? ' err' : '');
    el.style.display = 'block';
    clearTimeout(el.__t);
    el.__t = setTimeout(function () { el.style.display = 'none'; }, err ? 4200 : 2400);
  }
  function api(method, path, body) {
    var opt = { method: method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    return fetch(path, opt).then(function (res) {
      return res.text().then(function (t) {
        var j = null;
        try { j = t ? JSON.parse(t) : null; } catch (e) { /* 非 JSON */ }
        if (!res.ok) {
          var e = new Error((j && j.error) || ('请求失败（' + res.status + '）'));
          e.status = res.status;
          e.fields = j && j.fields;
          if (res.status === 401 && j && j.code === 'UNAUTHORIZED') location.reload();
          throw e;
        }
        return j;
      });
    });
  }
  /** 表单字段（沿用监控页原有写法，配置面板里同样适用） */
  function fieldToggle(id, label, val) {
    return '<div class="mon-field inline"><input type="checkbox" id="' + id + '"' + (val ? ' checked' : '') + '>' +
      '<label for="' + id + '">' + esc(label) + '</label></div>';
  }
  function fieldNum(id, label, val, hint, min, max) {
    return '<div class="mon-field"><label for="' + id + '">' + esc(label) + '</label>' +
      '<input type="number" id="' + id + '" value="' + esc(val == null ? '' : val) + '"' +
      (min != null ? ' min="' + min + '"' : '') + (max != null ? ' max="' + max + '"' : '') + '>' +
      (hint ? '<span class="hint">' + esc(hint) + '</span>' : '') + '</div>';
  }
  function fieldText(id, label, val, hint) {
    return '<div class="mon-field"><label for="' + id + '">' + esc(label) + '</label>' +
      '<input type="text" id="' + id + '" value="' + esc(val || '') + '" spellcheck="false" autocomplete="off">' +
      (hint ? '<span class="hint">' + esc(hint) + '</span>' : '') + '</div>';
  }
  function fieldTime(id, label, val) {
    return '<div class="mon-field"><label for="' + id + '">' + esc(label) + '</label>' +
      '<input type="text" id="' + id + '" value="' + esc(val || '08:00') + '" placeholder="08:00" spellcheck="false"></div>';
  }

  /* ---------------- 配置面板的公共骨架 ---------------- */
  function cfgHead(title, actions) {
    return '<div class="cfg-head"><div class="cf-hd"><h2>' + esc(title) + '</h2></div>' +
      '<div class="cfg-actions">' + (actions || '') + '</div></div>';
  }
  function card(title, bodyHtml, extra) {
    return '<div class="cf-card"><div class="cf-card-h"><h3>' + title + '</h3>' +
      '<span class="sp"></span>' + (extra || '') + '</div>' +
      '<div class="cf-card-b pad">' + bodyHtml + '</div></div>';
  }
  /** 无权限 / 读取失败时的整面板提示 */
  function notice(title, msg) {
    return cfgHead(title) + '<div class="cf-card"><div class="cf-card-b pad">' +
      '<p class="cf-note-line">' + esc(msg) + '</p></div></div>';
  }
  function loading(title) {
    return cfgHead(title) + '<div class="cf-card"><div class="cf-card-b pad">' +
      '<div class="mon-empty">读取中…</div></div></div>';
  }

  /* ============================================================
     一、概况页（#page-overview）—— 原「监控 → 概览」
     ============================================================ */
  function paintOverviewPage() {
    var host = $('#page-overview');
    if (!host) return;
    host.innerHTML = '' +
      '<div class="mon-wrap">' +
      '  <div class="mon-head">' +
      '    <h2>录像概况</h2><span class="mon-sub">在线时长 · 断流清单 · 录像覆盖</span>' +
      '    <span class="mon-spacer"></span>' +
      '    <button class="mon-btn" id="monRefresh" type="button">刷新</button>' +
      '  </div>' +
      '  <div class="mon-card">' +
      '    <div class="mon-head" style="margin-bottom:10px">' +
      '      <div class="mon-seg" id="monRange">' +
      ['today', 'yesterday', '7d', '30d'].map(function (r) {
        return '<button type="button" class="' + (S.range === r ? 'active' : '') + '" data-range="' + r + '">' + RANGE_LABEL[r] + '</button>';
      }).join('') +
      '      </div><span class="mon-spacer"></span>' +
      '      <span class="mon-sub" id="monOvMeta"></span>' +
      '    </div>' +
      '    <div id="monOv"><div class="mon-empty">读取中…</div></div>' +
      '  </div>' +
      '  <div class="mon-card">' +
      '    <h3>断流清单 <span class="mon-sub">最近 48 小时 · 点档位筛选</span></h3>' +
      '    <div class="mon-seg" id="monOutFilter" style="margin-bottom:8px">' +
      ['all', 'le10', 'b10_30', 'b30_60', 'gt60'].map(function (b) {
        return '<button type="button" class="' + (S.outFilter === b ? 'active' : '') + '" data-bucket="' + b + '">' + BUCKET_LABEL[b] + '</button>';
      }).join('') +
      '    </div>' +
      '    <div id="monOut"><div class="mon-empty">读取中…</div></div>' +
      '  </div>' +
      '</div>';

    $('#monRefresh').addEventListener('click', function () { loadOverview(); loadOutages(); });
    $$('#monRange button').forEach(function (b) {
      b.addEventListener('click', function () {
        S.range = b.dataset.range;
        $$('#monRange button').forEach(function (x) { x.classList.toggle('active', x === b); });
        loadOverview();
      });
    });
    $$('#monOutFilter button').forEach(function (b) {
      b.addEventListener('click', function () {
        S.outFilter = b.dataset.bucket;
        $$('#monOutFilter button').forEach(function (x) { x.classList.toggle('active', x === b); });
        paintOutages();
      });
    });
    loadOverview();
    loadOutages();
  }

  function loadOverview() {
    api('GET', '/api/monitor/overview?range=' + encodeURIComponent(S.range)).then(function (r) {
      S.ov = r;
      paintOverview();
    }).catch(function (e) {
      var el = $('#monOv');
      if (el) el.innerHTML = '<div class="mon-empty">读取失败：' + esc(e.message) + '</div>';
    });
  }

  function paintOverview() {
    var ov = S.ov && S.ov.overview;
    if (!ov) return;
    var k = ov.kpi;
    var meta = $('#monOvMeta');
    if (meta) meta.textContent = '范围 ' + fmtTime(ov.from) + ' → ' + fmtTime(ov.to) + ' · ' + (ov.channels || []).length + ' 路通道';
    var html = '';
    html += '<div class="mon-kpis">' +
      kpi('在线时长（均）', fmtDur(k.onlineMs)) +
      kpi('闲置时长（均）', fmtDur(k.idleMs)) +
      kpi('在线率', pct(k.rate)) +
      kpi('录像文件', String(k.files)) +
      kpi('最长连续', fmtDur(k.longestRunMs)) +
      kpi('最长断流', fmtDur(k.longestGapMs)) +
      '</div>';

    // 通道对比
    if ((ov.channels || []).length) {
      html += '<h3 style="margin-top:14px">通道对比</h3><div class="mon-scroll"><table class="mon-table"><thead><tr>' +
        '<th>通道</th><th class="num">在线率</th><th class="num">在线时长</th><th class="num">录像文件</th>' +
        '<th class="num">最长连续</th><th class="num">最长断流</th><th class="num">最近一段</th></tr></thead><tbody>';
      ov.channels.forEach(function (c) {
        html += '<tr><td>' + esc(c.idx + ' · ' + c.name) + '</td>' +
          '<td class="num">' + pct(c.rate) + '</td>' +
          '<td class="num">' + fmtDur(c.onlineMs) + '</td>' +
          '<td class="num">' + c.files + '</td>' +
          '<td class="num">' + fmtDur(c.longestRunMs) + '</td>' +
          '<td class="num">' + fmtDur(c.longestGapMs) + '</td>' +
          '<td class="num">' + (c.lastTs ? fmtTime(c.lastTs) : '—') + '</td></tr>';
      });
      html += '</tbody></table></div>';
    } else {
      html += '<div class="mon-empty">还没有启用的通道</div>';
    }

    // 每日在线率
    if ((ov.daily || []).length) {
      html += '<h3 style="margin-top:14px">每日在线率</h3><div class="mon-bars">';
      ov.daily.forEach(function (d) {
        var p = Math.max(0, Math.min(1, Number(d.rate) || 0));
        html += '<div class="mon-bar-row"><div class="mon-bar-lab"><span>' + esc(d.date) + '</span>' +
          '<b>' + pct(p) + ' · ' + fmtDur(d.onlineMs) + '</b></div>' +
          '<div class="mon-bar-track"><div class="mon-bar"><i style="height:' + Math.round(p * 100) + '%"></i></div></div></div>';
      });
      html += '</div>';
    }

    // 覆盖热力图
    if ((ov.heatmap || []).length) {
      var hours = [];
      for (var h = 0; h < 24; h++) hours.push('<span>' + h + '</span>');
      html += '<h3 style="margin-top:14px">覆盖热力图 <span class="mon-sub">每格 = 该小时有录像的时间占比</span></h3>' +
        '<div class="mon-heat"><div class="mon-heat-hours">' + hours.join('') + '</div>';
      ov.heatmap.forEach(function (row) {
        html += '<div class="mon-heat-row"><div class="mon-heat-name" title="' + esc(row.name) + '">' + esc(row.idx + ' ' + row.name) + '</div><div class="mon-heat-cells">';
        (row.cells || []).forEach(function (c) {
          var r = Math.max(0, Math.min(1, Number(c.ratio) || 0));
          var bg = r <= 0 ? 'var(--panel-3)' : 'rgba(37,181,106,' + (0.18 + 0.78 * r).toFixed(2) + ')';
          html += '<div class="mon-heat-cell" title="' + pad2(c.hour) + ' 时 · ' + pct(r) + '" style="background:' + bg + '"></div>';
        });
        html += '</div></div>';
      });
      html += '</div>';
    }
    var host = $('#monOv');
    if (host) host.innerHTML = html;
  }

  function kpi(label, val) {
    return '<div class="mon-kpi"><b>' + esc(val) + '</b><span>' + esc(label) + '</span></div>';
  }

  function loadOutages() {
    api('GET', '/api/monitor/outages').then(function (r) {
      S.out = r;
      paintOutages();
    }).catch(function (e) {
      var el = $('#monOut');
      if (el) el.innerHTML = '<div class="mon-empty">读取失败：' + esc(e.message) + '</div>';
    });
  }

  function paintOutages() {
    var o = S.out;
    if (!o) return;
    var items = (o.items || []).filter(function (it) { return S.outFilter === 'all' || it.bucket === S.outFilter; });
    // 折叠：一次最多铺 50 行，其余折叠（同 erm v1.2.3 的取舍）
    var limit = 50;
    var html = '';
    var cnt = o.counts || {};
    html += '<div class="mon-sub" style="margin-bottom:6px">' +
      '共 ' + (cnt.all || 0) + ' 段（≤10 分 ' + (cnt.le10 || 0) + ' · 10–30 分 ' + (cnt.b10_30 || 0) +
      ' · 30–60 分 ' + (cnt.b30_60 || 0) + ' · &gt;1 小时 ' + (cnt.gt60 || 0) + '）' +
      ((o.missing && o.missing.length) ? ' · 从未录像：' + esc(o.missing.map(function (m) { return m.idx + ' ' + m.name; }).join('、')) : '') +
      '</div>';
    if (!items.length) {
      html += '<div class="mon-empty">该范围内没有断流记录</div>';
      $('#monOut').innerHTML = html;
      return;
    }
    html += '<div id="monOutList">';
    items.slice(0, limit).forEach(function (it) {
      html += '<div class="mon-out-item">' +
        '<span class="who">' + esc(it.idx + ' · ' + it.name) + '</span>' +
        '<span class="when">' + esc(it.fromText) + ' → ' + (it.ongoing ? '至今' : esc(it.toText)) + '</span>' +
        '<span class="dur mon-badge ' + esc(it.bucket) + (it.ongoing ? ' ongoing' : '') + '">' + esc(it.durationText) + (it.ongoing ? ' · 进行中' : '') + '</span>' +
        '</div>';
    });
    html += '</div>';
    if (items.length > limit) {
      html += '<div class="mon-actions"><button class="mon-btn" id="monOutMore" type="button">展开剩余 ' + (items.length - limit) + ' 段</button></div>';
    }
    $('#monOut').innerHTML = html;
    var more = $('#monOutMore');
    if (more) {
      more.addEventListener('click', function () {
        items.slice(limit).forEach(function (it) {
          $('#monOutList').insertAdjacentHTML('beforeend',
            '<div class="mon-out-item"><span class="who">' + esc(it.idx + ' · ' + it.name) + '</span>' +
            '<span class="when">' + esc(it.fromText) + ' → ' + (it.ongoing ? '至今' : esc(it.toText)) + '</span>' +
            '<span class="dur mon-badge ' + esc(it.bucket) + (it.ongoing ? ' ongoing' : '') + '">' + esc(it.durationText) + (it.ongoing ? ' · 进行中' : '') + '</span></div>');
        });
        more.remove();
      });
    }
  }

  /* ============================================================
     二、日志页（#page-logs）—— 原「监控 → 日志」+ 原系统信息页的「导出日志」
     ============================================================ */
  function paintLogsPage() {
    var host = $('#page-logs');
    if (!host) return;
    if (!isAdmin()) {
      host.innerHTML = '<div class="mon-wrap"><div class="mon-card"><h3>运行日志</h3>' +
        '<div class="mon-empty">仅管理员可以查看运行日志</div></div></div>';
      return;
    }
    host.innerHTML = '' +
      '<div class="mon-wrap">' +
      '  <div class="mon-head">' +
      '    <h2>运行日志</h2><span class="mon-sub">时间倒序（最新在最上）· 按记录块整块取，不吐半截异常栈</span>' +
      '    <span class="mon-spacer"></span>' +
      '    <button class="mon-btn" id="monLogRefresh" type="button">刷新</button>' +
      '    <button class="mon-btn" id="monLogExport" type="button">导出 .log</button>' +
      '  </div>' +
      '  <div class="mon-card">' +
      '    <div class="mon-head" style="margin-bottom:8px"><div class="mon-seg" id="monLogLines">' +
      [200, 500, 1000, 2000].map(function (n) {
        return '<button type="button" class="' + (S.logsLines === n ? 'active' : '') + '" data-lines="' + n + '">' + n + ' 行</button>';
      }).join('') +
      '</div><span class="mon-spacer"></span><span class="mon-sub" id="monLogMeta"></span></div>' +
      '    <pre class="mon-pre" id="monLogPre">读取中…</pre>' +
      '  </div>' +
      '</div>';

    $$('#monLogLines button').forEach(function (b) {
      b.addEventListener('click', function () {
        S.logsLines = Number(b.dataset.lines);
        $$('#monLogLines button').forEach(function (x) { x.classList.toggle('active', x === b); });
        loadLogs();
      });
    });
    $('#monLogRefresh').addEventListener('click', loadLogs);
    $('#monLogExport').addEventListener('click', exportLogs);
    loadLogs();
  }

  function loadLogs() {
    var pre = $('#monLogPre');
    if (!pre) return;
    api('GET', '/api/monitor/logs?lines=' + S.logsLines).then(function (r) {
      S.logs = r;
      var meta = $('#monLogMeta');
      if (meta) meta.textContent = '返回 ' + (r.lines || []).length + ' 行 / 全文件 ' + (r.total || 0) + ' 行';
      pre.textContent = (r.lines && r.lines.length) ? r.lines.join('\n') : '（暂无日志）';
      pre.scrollTop = 0;
    }).catch(function (e) { pre.textContent = '读取失败：' + e.message; });
  }

  /** 导出当前行数档位下的日志（原「配置 → 系统信息 → 导出日志」搬到这里） */
  function exportLogs() {
    var lines = (S.logs && S.logs.lines) || [];
    if (!lines.length) { toast('没有可导出的日志，先刷新一下', true); return; }
    var blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'onenvr-' + new Date().toISOString().slice(0, 10) + '.log';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    toast('已导出 ' + lines.length + ' 行日志');
  }

  /* ============================================================
     三、配置面板
     ============================================================ */

  /* ---------- 3.1 录像巡检（#panel-monitor） ---------- */
  function loadCfg() {
    return api('GET', '/api/monitor/config').then(function (c) { S.cfg = c; return c; });
  }

  function enterMonitorPanel() {
    var host = $('#panel-monitor');
    if (!host) return;
    if (!isStaff()) { host.innerHTML = notice('录像巡检', '仅管理员与操作员可以查看巡检配置'); return; }
    host.innerHTML = loading('录像巡检');
    loadCfg().then(paintMonitorPanel)
      .catch(function (e) { host.innerHTML = notice('录像巡检', '读取失败：' + e.message); });
  }

  function paintMonitorPanel() {
    var host = $('#panel-monitor');
    if (!host) return;
    var c = S.cfg || {};
    var d = c.config || {};
    var dq = d.daily || {};
    host.innerHTML = cfgHead('录像巡检',
        '<button class="tb-btn" id="monScanNow" type="button">立即巡检</button>' +
        '<button class="tb-btn" id="monReportNow" type="button">立即推送日报</button>' +
        '<button class="tb-btn primary" id="monSaveCfg" type="button">保存</button>') +
      card('断流巡检与每日日报',
        '<div class="mon-form">' +
        fieldToggle('monEnabled', '启用断流巡检', d.enabled) +
        fieldNum('monThreshold', '断流阈值（分钟）', d.thresholdMin, '超过这么久没有新录像就告警', 1, 1440) +
        fieldNum('monScanSec', '巡检间隔（秒）', d.scanIntervalSec, '最小 15 秒', 15, 3600) +
        fieldNum('monRepeat', '同通道重推间隔（分钟）', d.alertRepeatMin, '0 = 只提醒一次', 0, 1440) +
        fieldNum('monFloor', '断流清单最小间隔（分钟）', d.outageFloorMin, '档案统计里低于此值的缝隙不算', 1, 60) +
        fieldToggle('monMotionSkip', '事件录像（motion）模式不判断流', d.motionSkip) +
        fieldToggle('monDailyOn', '启用每日日报', dq.enabled) +
        fieldTime('monDailyTime', '日报推送时间（HH:MM）', dq.time) +
        '</div>') +
      '<div class="cfg-foot"><span class="hint" id="monCfgOut"></span></div>';

    $('#monSaveCfg').addEventListener('click', function () {
      var patch = {
        enabled: $('#monEnabled').checked,
        thresholdMin: Number($('#monThreshold').value),
        scanIntervalSec: Number($('#monScanSec').value),
        alertRepeatMin: Number($('#monRepeat').value),
        outageFloorMin: $('#monFloor').value === '' ? undefined : Number($('#monFloor').value),
        motionSkip: $('#monMotionSkip').checked,
        daily: { enabled: $('#monDailyOn').checked, time: $('#monDailyTime').value.trim() },
      };
      api('PUT', '/api/monitor/config', patch).then(function (r) {
        S.cfg = r;
        toast('巡检配置已保存');
        $('#monCfgOut').textContent = '已保存：阈值 ' + r.config.thresholdMin + ' 分钟 · 巡检每 ' + r.config.scanIntervalSec +
          ' 秒 · 日报 ' + (r.config.daily.enabled ? r.config.daily.time : '关闭');
      }).catch(function (e) { toast('保存失败：' + e.message, true); });
    });

    $('#monScanNow').addEventListener('click', function () {
      api('POST', '/api/monitor/scan', {}).then(function (r) {
        if (!r.items.length) { $('#monCfgOut').textContent = '巡检完成：当前没有通道断流'; return; }
        $('#monCfgOut').textContent = '巡检完成，断流通道：' + r.items.map(function (it) {
          return 'ch' + pad2(it.idx) + ' ' + it.name + '（' + fmtDur(it.gapMs) + '）';
        }).join('；');
      }).catch(function (e) { toast(e.message, true); });
    });

    $('#monReportNow').addEventListener('click', function () {
      api('POST', '/api/monitor/report', {}).then(function (r) {
        $('#monCfgOut').textContent = '日报 ' + r.date + '：' + (r.push && r.push.sent ? '已发出 ' + r.push.sent + ' 条' : '未发出（' + ((r.push && r.push.skipped) || '无启用通道') + '）');
      }).catch(function (e) { toast('发送失败：' + e.message, true); });
    });
  }

  /* ---------- 3.2 源端巡检（#panel-upstream） ---------- */
  function enterUpstreamPanel() {
    var host = $('#panel-upstream');
    if (!host) return;
    if (!isStaff()) { host.innerHTML = notice('源端巡检', '仅管理员与操作员可以查看源端巡检'); return; }
    host.innerHTML = loading('源端巡检');
    loadCfg().then(paintUpstreamPanel)
      .catch(function (e) { host.innerHTML = notice('源端巡检', '读取失败：' + e.message); });
  }

  function paintUpstreamPanel() {
    var host = $('#panel-upstream');
    if (!host) return;
    var up = ((S.cfg && S.cfg.config) || {}).upstream || {};
    host.innerHTML = cfgHead('源端巡检',
        '<button class="tb-btn" id="upCheckNow" type="button">立即巡检源端</button>' +
        '<button class="tb-btn primary" id="upSave" type="button">保存</button>') +
      card('源端 /health 巡检',
        '<p class="cf-note-line" style="margin-bottom:8px">地址留空 = 巡检 OneNVR 自己；填 EasyNVR 地址 = 巡检外部源端 /health。</p>' +
        '<div class="mon-form">' +
        fieldToggle('upEnabled', '启用源端巡检', up.enabled) +
        fieldText('upUrl', '源端地址（可留空）', up.url || '', '例：http://192.168.1.10:8080 或 https://nvr.example.com:8443（只取源站 + /health）') +
        fieldNum('upInterval', '巡检间隔（秒）', up.intervalSec, '最小 60 秒', 60, 86400) +
        fieldNum('upWarnDays', '授权临期预警（天）', up.expireWarnDays, 'deadline 距今不足这么久就提醒', 0, 365) +
        fieldNum('upRepeatH', '同等级重推（小时）', up.repeatHours, '0 = 同等级只提醒一次；临期固定每天一次', 0, 720) +
        '</div>') +
      '<div class="cfg-foot"><span class="hint" id="monUpOut"></span></div>';

    $('#upSave').addEventListener('click', function () {
      var patch = {
        upstream: {
          enabled: $('#upEnabled').checked,
          url: $('#upUrl').value.trim(),
          intervalSec: Number($('#upInterval').value),
          expireWarnDays: Number($('#upWarnDays').value),
          repeatHours: Number($('#upRepeatH').value),
        },
      };
      api('PUT', '/api/monitor/config', patch).then(function (r) {
        S.cfg = r;
        toast('源端巡检配置已保存');
        var u = r.config.upstream;
        $('#monUpOut').textContent = '已保存：' + (u.enabled ? '已启用' : '已关闭') +
          ' · 每 ' + u.intervalSec + ' 秒 · 目标 ' + (u.url || 'OneNVR 自己');
      }).catch(function (e) { toast('保存失败：' + e.message, true); });
    });

    $('#upCheckNow').addEventListener('click', function () {
      api('POST', '/api/monitor/upstream/check', {}).then(function (r) {
        $('#monUpOut').textContent = '巡检结果：' + r.label + '（' + r.level + '）· ' + (r.mode === 'self' ? '巡检自己' : r.url) + (r.detail ? ' · ' + r.detail : '');
      }).catch(function (e) { toast(e.message, true); });
    });
  }

  /* ---------- 3.3 告警通知（#panel-alert）：多通道推送 ---------- */
  function enterAlertPanel() {
    var host = $('#panel-alert');
    if (!host) return;
    if (!isAdmin()) { host.innerHTML = notice('告警通知', '仅管理员可以查看与修改推送通道'); return; }
    host.innerHTML = loading('告警通知');
    api('GET', '/api/monitor/notify').then(function (n) {
      S.notify = n;
      paintAlertPanel();
    }).catch(function (e) {
      host.innerHTML = notice('告警通知', '读取失败：' + e.message);
    });
  }

  function paintAlertPanel() {
    var host = $('#panel-alert');
    if (!host) return;
    var n = S.notify || {};
    host.innerHTML = cfgHead('告警通知',
        '<button class="tb-btn" id="nfAdd" type="button">＋ 添加通道</button>' +
        '<button class="tb-btn" id="nfTest" type="button">发测试消息</button>' +
        '<button class="tb-btn primary" id="nfSave" type="button">保存并应用</button>') +
      card('推送总开关与限流',
        '<div class="mon-form">' +
        fieldToggle('nfEnabled', '启用告警推送', n.enabled) +
        fieldNum('nfMinInt', '全局限流（秒）', n.minIntervalSec, '同一事件的最小间隔', 0, 3600) +
        fieldText('nfQuietFrom', '免打扰开始（HH:MM）', n.quietFrom || '', '留空不启用') +
        fieldText('nfQuietTo', '免打扰结束（HH:MM）', n.quietTo || '', '留空不启用') +
        '</div>' +
        '<div class="mon-form" style="margin-top:10px"><div class="mon-field"><label>推送哪些事件</label>' +
        '<div class="mon-actions" id="nfEvents" style="margin-top:0">' +
        EVENTS.map(function (ev) {
          return '<label class="mon-sub" style="display:inline-flex;gap:4px;align-items:center;white-space:nowrap"><input type="checkbox" data-ev="' + ev[0] + '"' +
            ((n.events || {})[ev[0]] !== false ? ' checked' : '') + '>' + ev[1] + '</label>';
        }).join('') +
        '</div></div></div>') +
      '<div class="mon-sub" style="margin:14px 0 6px">推送通道 <span class="mon-sub">钉钉（含加签）/ 飞书 / 企业微信 / 邮件 SMTP / 通用 Webhook，可多条并存</span></div>' +
      '<div id="nfChList"></div>' +
      '<div class="cfg-foot"><span class="hint" id="nfOut"></span></div>';

    paintChannelRows();
    $('#nfAdd').addEventListener('click', function () {
      readChannelRows();
      nfRows.push({
        id: '', name: '', kind: 'dingtalk', url: '', enabled: true, secretSet: false, secret: '',
        email: { host: '', port: 465, secure: true, user: '', pass: '', from: '', to: '', passSet: false },
      });
      paintChannelRowsFromRows();
    });
    $('#nfSave').addEventListener('click', function () {
      readChannelRows();
      saveChannels().catch(function (e) { toast('保存失败：' + e.message, true); });
    });
    $('#nfTest').addEventListener('click', function () {
      readChannelRows();
      saveChannels().then(function () { return api('POST', '/api/monitor/notify/test', {}); })
        .then(function (r) { toast('测试消息已发出（' + (r.sent || 0) + ' 条）'); })
        .catch(function (e) { toast('测试失败：' + e.message, true); });
    });
  }

  var nfRows = [];

  function paintChannelRows() {
    var host = $('#nfChList');
    if (!host) return;
    nfRows = ((S.notify && S.notify.channels) || []).map(function (c) {
      return {
        id: c.id || '', name: c.name || '', kind: c.kind || 'auto', url: c.url || '', enabled: c.enabled !== false,
        secretSet: !!c.secretSet, secret: '',
        email: c.email ? Object.assign({}, c.email, { pass: '' }) : { host: '', port: 465, secure: true, user: '', pass: '', from: '', to: '', passSet: false },
      };
    });
    if (!nfRows.length) {
      host.innerHTML = '<div class="mon-card"><div class="mon-empty">还没有推送通道，点「添加通道」建一条</div></div>';
      return;
    }
    var html = '';
    nfRows.forEach(function (r, i) {
      html += '<div class="mon-card" data-nfi="' + i + '" style="margin-bottom:8px;padding:12px 14px">' +
        '<div class="mon-form">' +
        '<div class="mon-field"><label>类型</label><select data-f="kind">' +
        Object.keys(KIND_LABEL).map(function (k) {
          return '<option value="' + k + '"' + (r.kind === k ? ' selected' : '') + '>' + KIND_LABEL[k] + '</option>';
        }).join('') + '</select></div>' +
        '<div class="mon-field"><label>名称（备注）</label><input type="text" data-f="name" value="' + esc(r.name) + '"></div>' +
        '<div class="mon-field inline"><input type="checkbox" data-f="enabled"' + (r.enabled ? ' checked' : '') + '><label>启用</label></div>' +
        '</div>' +
        '<div class="mon-form" data-zone="web" style="margin-top:8px">' +
        '<div class="mon-field" style="grid-column:1/-1"><label>Webhook 地址</label><input type="text" data-f="url" value="' + esc(r.url) + '" spellcheck="false" autocomplete="off" placeholder="https://..."></div>' +
        '<div class="mon-field"><label>钉钉加签密钥' + (r.secretSet ? '（已设置，留空不变）' : '（可选）') + '</label><input type="password" data-f="secret" value="" autocomplete="new-password" placeholder="' + (r.secretSet ? '已设置' : 'SEC...') + '"></div>' +
        '</div>' +
        '<div class="mon-form" data-zone="email" style="margin-top:8px">' +
        '<div class="mon-field"><label>SMTP 主机</label><input type="text" data-f="ehost" value="' + esc(r.email.host || '') + '"></div>' +
        '<div class="mon-field"><label>端口</label><input type="number" data-f="eport" value="' + esc(r.email.port || 465) + '"></div>' +
        '<div class="mon-field inline"><input type="checkbox" data-f="esecure"' + (r.email.secure !== false ? ' checked' : '') + '><label>SSL/TLS（465）</label></div>' +
        '<div class="mon-field"><label>用户名</label><input type="text" data-f="euser" value="' + esc(r.email.user || '') + '"></div>' +
        '<div class="mon-field"><label>密码/授权码' + (r.email.passSet ? '（已设置，留空不变）' : '') + '</label><input type="password" data-f="epass" value="" autocomplete="new-password"></div>' +
        '<div class="mon-field"><label>发件人</label><input type="text" data-f="efrom" value="' + esc(r.email.from || '') + '"></div>' +
        '<div class="mon-field"><label>收件人（逗号分隔）</label><input type="text" data-f="eto" value="' + esc(r.email.to || '') + '"></div>' +
        '</div>' +
        '<div class="mon-actions"><button class="mon-btn" data-act="test" type="button">测这条</button>' +
        '<button class="mon-btn danger" data-act="del" type="button">删除</button></div>' +
        '</div>';
    });
    host.innerHTML = html;
    function syncZones() {
      nfRows.forEach(function (r, i) {
        var c = host.querySelector('[data-nfi="' + i + '"]');
        if (!c) return;
        var isMail = r.kind === 'email';
        c.querySelector('[data-zone="web"]').style.display = isMail ? 'none' : '';
        c.querySelector('[data-zone="email"]').style.display = isMail ? '' : 'none';
      });
    }
    host.querySelectorAll('[data-nfi]').forEach(function (c) {
      var i = Number(c.dataset.nfi);
      c.querySelector('[data-f="kind"]').addEventListener('change', function (e) {
        nfRows[i].kind = e.target.value;
        syncZones();
      });
      c.querySelector('[data-act="del"]').addEventListener('click', function () {
        readChannelRows();
        nfRows.splice(i, 1);
        paintChannelRowsFromRows();
      });
      c.querySelector('[data-act="test"]').addEventListener('click', function () {
        readChannelRows();
        saveChannels().then(function () { return api('POST', '/api/monitor/notify/test', { id: nfRows[i] && nfRows[i].id }); })
          .then(function (r) { toast('测试消息已发出（' + (r.sent || 0) + ' 条）'); })
          .catch(function (e) { toast('测试失败：' + e.message, true); });
      });
    });
    syncZones();
  }

  function paintChannelRowsFromRows() {
    S.notify = Object.assign({}, S.notify, { channels: nfRows.map(function (r) {
      return Object.assign({}, r, { secretSet: r.secretSet || !!r.secret, email: Object.assign({}, r.email, { passSet: r.email.passSet || !!r.email.pass }) });
    }) });
    // 保留后台返回的 id 供测试/更新
    nfRows.forEach(function (r, i) { S.notify.channels[i].id = r.id; });
    paintChannelRows();
  }

  function readChannelRows() {
    var host = $('#nfChList');
    if (!host) return;
    host.querySelectorAll('[data-nfi]').forEach(function (c) {
      var i = Number(c.dataset.nfi), r = nfRows[i];
      if (!r) return;
      function v(f) { var el = c.querySelector('[data-f="' + f + '"]'); return el ? el.value : ''; }
      function ck(f) { var el = c.querySelector('[data-f="' + f + '"]'); return !!(el && el.checked); }
      r.kind = v('kind') || r.kind;
      r.name = v('name').trim();
      r.url = v('url').trim();
      r.enabled = ck('enabled');
      var sec = v('secret').trim();
      if (sec) r.secret = sec;
      r.email = {
        host: v('ehost').trim(), port: Number(v('eport')) || 465, secure: ck('esecure'),
        user: v('euser').trim(), pass: v('epass') || (r.email && r.email.pass) || '',
        from: v('efrom').trim(), to: v('eto').trim(), passSet: r.email && r.email.passSet,
      };
    });
  }

  function saveChannels() {
    var payload = {
      enabled: $('#nfEnabled').checked,
      minIntervalSec: Number($('#nfMinInt').value) || 0,
      quietFrom: $('#nfQuietFrom').value.trim(),
      quietTo: $('#nfQuietTo').value.trim(),
      events: {},
      channels: nfRows.map(function (r) {
        var ch = { id: r.id, name: r.name, kind: r.kind, enabled: r.enabled };
        if (r.kind === 'email') {
          ch.email = { host: r.email.host, port: r.email.port, secure: r.email.secure, user: r.email.user, from: r.email.from, to: r.email.to };
          if (r.email.pass) ch.email.pass = r.email.pass;
        } else {
          ch.url = r.url;
          if (r.secret) ch.secret = r.secret;
        }
        return ch;
      }),
    };
    $$('#nfEvents input[data-ev]').forEach(function (el) { payload.events[el.dataset.ev] = el.checked; });
    return api('PUT', '/api/monitor/notify', payload).then(function (r) {
      S.notify = r;
      toast('推送设置已保存（' + (r.channels || []).length + ' 条通道）');
      paintChannelRows();
    });
  }

  /* ---------- 3.4 配置备份（#panel-backup）：本机快照 + JSON 导出/导入 ---------- */
  function enterBackupPanel() {
    var host = $('#panel-backup');
    if (!host) return;
    if (!isAdmin()) { host.innerHTML = notice('配置备份', '仅管理员可以查看与操作配置备份'); return; }
    host.innerHTML = cfgHead('配置备份',
        '<button class="tb-btn" id="btnConfigBackup" type="button">导出配置（JSON）</button>' +
        '<button class="tb-btn" id="btnConfigRestore" type="button">导入配置（JSON）</button>' +
        '<input type="file" id="fileConfigRestore" accept=".json,application/json" style="display:none">' +
        '<button class="tb-btn primary" id="monBkNew" type="button">立即备份</button>') +
      card('本机快照 <span class="hint">tar.gz · 落在服务端 backups/，保留最近 20 份</span>',
        '<div id="monBk"><div class="mon-empty">读取中…</div></div>') +
      card('导出 / 导入 <span class="hint">JSON · 可一键恢复，也能搬到另一台</span>',
        '<p class="cf-note-line">导出打包 nvr.conf 与通道、用户、录像计划、设置四张表（摄像机密码为密文，密钥不随包导出）。' +
        '导入会<b>整体覆盖</b>当前配置并立即生效，端口 / 时区类改动需重启应用才完全生效。</p>') +
      '<div class="cfg-foot"><span class="hint">两件事不一样：本机快照留档用（不含录像与运行数据，恢复请走「导入配置」或手工回填 settings.json）；JSON 导出件才是能一键导入的那份。</span></div>';

    $('#monBkNew').addEventListener('click', function () {
      api('POST', '/api/monitor/backups', {}).then(function (r) {
        toast('已生成备份：' + r.item.name);
        loadBackups();
      }).catch(function (e) { toast(e.message, true); });
    });
    $('#btnConfigBackup').addEventListener('click', function () {
      if (window.__nvrApp && window.__nvrApp.exportConfig) window.__nvrApp.exportConfig();
    });
    $('#btnConfigRestore').addEventListener('click', function () { $('#fileConfigRestore').click(); });
    $('#fileConfigRestore').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (f && window.__nvrApp && window.__nvrApp.restoreConfig) window.__nvrApp.restoreConfig(f);
      e.target.value = '';
    });
    loadBackups();
  }

  function loadBackups() {
    api('GET', '/api/monitor/backups').then(function (r) {
      S.backups = r;
      paintBackups();
    }).catch(function (e) {
      var el = $('#monBk');
      if (el) el.innerHTML = '<div class="mon-empty">读取失败：' + esc(e.message) + '</div>';
    });
  }

  function paintBackups() {
    var el = $('#monBk');
    if (!el) return;
    var items = (S.backups && S.backups.items) || [];
    if (!items.length) {
      el.innerHTML = '<div class="mon-empty">还没有备份，点「立即备份」生成一份</div>';
      return;
    }
    var html = '<div class="mon-scroll"><table class="mon-table"><thead><tr><th>文件</th><th class="num">大小</th><th>时间</th><th class="num">操作</th></tr></thead><tbody>';
    items.forEach(function (it) {
      html += '<tr><td>' + esc(it.name) + '</td><td class="num">' + Math.max(1, Math.round(it.size / 1024)) + ' KB</td>' +
        '<td>' + fmtTime(it.mtime) + '</td><td class="num">' +
        '<a class="mon-btn" href="/api/monitor/backups/' + encodeURIComponent(it.name) + '" download>下载</a> ' +
        '<button class="mon-btn danger" data-bkdel="' + esc(it.name) + '" type="button">删除</button></td></tr>';
    });
    html += '</tbody></table></div>';
    el.innerHTML = html;
    $$('[data-bkdel]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (!confirm('删除备份 ' + b.dataset.bkdel + '？')) return;
        api('DELETE', '/api/monitor/backups/' + encodeURIComponent(b.dataset.bkdel)).then(function () {
          toast('已删除'); loadBackups();
        }).catch(function (e) { toast(e.message, true); });
      });
    });
  }

  /* ============================================================
     四、生命周期：由 app.js 的 switchPage / 配置页侧栏调用
     ============================================================ */
  function enterOverview() { paintOverviewPage(); }
  function enterLogs() { paintLogsPage(); }

  function enterPanel(name) {
    if (name === 'monitor') enterMonitorPanel();
    else if (name === 'upstream') enterUpstreamPanel();
    else if (name === 'alert') enterAlertPanel();
    else if (name === 'backup') enterBackupPanel();
    // 其它面板归 app.js 自己管，这里直接忽略
  }

  /** 15 秒定时刷新：只在「概况」「日志」两页生效；配置面板不自动刷，避免冲掉正在输入的值 */
  function refresh(force) {
    var ov = $('#page-overview');
    var lg = $('#page-logs');
    if (force !== true && document.hidden) return;
    if (ov && ov.classList.contains('active')) { loadOverview(); loadOutages(); return; }
    if (lg && lg.classList.contains('active') && isAdmin()) loadLogs();
  }

  function init() {
    if (!$('#page-overview') && !$('#panel-monitor')) return;
    S.timer = setInterval(function () { refresh(false); }, 15000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.MON = {
    enterOverview: enterOverview,
    enterLogs: enterLogs,
    enterPanel: enterPanel,
    refresh: refresh,
    state: S,
  };
})();
