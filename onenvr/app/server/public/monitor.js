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
    chartMode: (function () { try { return localStorage.getItem('onenvr.chartMode') === 'sum' ? 'sum' : 'channel'; } catch (e) { return 'channel'; } })(),
    ov: null,
    out: null,
    /* 录像覆盖热力图：独立于上方时间范围（7 天 / 30 天，默认 7 天）+ 通道筛选 */
    heatRange: '7d',
    heatChannel: 'all',
    heat: null,
    heatSeq: 0,
    cfg: null,
    notify: null,
    backups: null,
    logs: null,
    logsLines: 200,
    timer: null,
  };

  var RANGE_LABEL = { today: '今天', yesterday: '昨天', '7d': '近 7 天', '30d': '近 30 天' };
  /* 录像覆盖热力图自己的时间范围（默认 7 天，选中态写死在页面上，不读 localStorage） */
  var HEAT_RANGES = [['7d', '近 7 天'], ['30d', '近 30 天']];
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
  /** 标准时间选择控件：<input type="time"> 原生小时/分钟选择，value 恒为 HH:MM；留空 = 不启用
   *  （浏览器自带的清除靠选中按 Delete，另配一个「清空」按钮更直白，存进去是 ''） */
  function fieldTimePicker(id, label, val, hint) {
    var s = String(val == null ? '' : val).trim();
    var v = /^([01]\d|2[0-3]):[0-5]\d/.test(s) ? s.slice(0, 5) : '';
    return '<div class="mon-field"><label for="' + id + '">' + esc(label) + '</label>' +
      '<div class="mon-timepick">' +
      '<input type="time" id="' + id + '" value="' + esc(v) + '" step="60" placeholder="HH:MM" autocomplete="off">' +
      '<button type="button" class="mon-btn" data-timeclear="' + id + '" title="清空为不启用">清空</button>' +
      '</div>' + (hint ? '<span class="hint">' + esc(hint) + '</span>' : '') + '</div>';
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
      '    <h2>录像统计</h2><span class="mon-sub">在线时长 · 断流清单 · 录像覆盖</span>' +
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
      '    <div id="monKpis"><div class="mon-empty">读取中…</div></div>' +
      '    <h3 style="margin:14px 0 8px">通道对比</h3>' +
      '    <div id="monChans"></div>' +
      '  </div>' +
      '  <div class="mon-card">' +
      '    <div class="mon-head" style="margin-bottom:6px">' +
      '      <h3 id="monPctTitle" style="margin:0">在线率</h3>' +
      '      <span class="mon-spacer"></span>' +
      '      <div id="monMode"></div>' +
      '    </div>' +
      '    <div id="monPct"><div class="mon-empty">读取中…</div></div>' +
      '  </div>' +
      '  <div class="mon-card">' +
      '    <div class="mon-head" style="margin-bottom:6px">' +
      '      <h3 style="margin:0">录像覆盖热力图</h3>' +
      '      <span class="mon-sub" id="monHeatMeta"></span>' +
      '      <span class="mon-spacer"></span>' +
      '      <div class="mon-seg" id="monHeatRange">' +
      HEAT_RANGES.map(function (r) {
        return '<button type="button" data-hrange="' + r[0] + '"' + (S.heatRange === r[0] ? ' class="active"' : '') + '>' + r[1] + '</button>';
      }).join('') +
      '      </div>' +
      '    </div>' +
      '    <div class="mon-head" style="margin-bottom:8px">' +
      '      <div class="mon-seg" id="monHeatChan"></div>' +
      '      <span class="mon-spacer"></span>' +
      '      <span class="mon-sub">横轴 0–24 时（每格 1 小时）· 纵轴日期（上旧下新）· 独立于上方时间范围</span>' +
      '    </div>' +
      '    <div id="monHeat"><div class="mon-empty">读取中…</div></div>' +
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

    $('#monRefresh').addEventListener('click', function () { loadOverview(); loadOutages(); loadHeat(); });
    $$('#monHeatRange button').forEach(function (b) {
      b.addEventListener('click', function () {
        if (S.heatRange === b.dataset.hrange) return;
        S.heatRange = b.dataset.hrange;
        $$('#monHeatRange button').forEach(function (x) { x.classList.toggle('active', x === b); });
        // 立即清旧图再请求：迟到的旧范围响应会被 heatSeq 丢弃，不会串数据
        loadHeat();
      });
    });
    $('#monHeatChan').addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('button[data-hchan]');
      if (!b) return;
      S.heatChannel = b.dataset.hchan;
      paintHeat();            // 同一份 heat 数据重绘，坐标轴与格子永远来自同一次响应
    });
    $$('#monRange button').forEach(function (b) {
      b.addEventListener('click', function () {
        S.range = b.dataset.range;
        $$('#monRange button').forEach(function (x) { x.classList.toggle('active', x === b); });
        loadOverview();
      });
    });
    $('#monMode').addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('button[data-mode]');
      if (!b) return;
      chartMode(b.dataset.mode);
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
    loadHeat();
  }

  function loadOverview() {
    api('GET', '/api/monitor/overview?range=' + encodeURIComponent(S.range)).then(function (r) {
      S.ov = r;
      paintOverview();
    }).catch(function (e) {
      var el = $('#monKpis');
      if (el) el.innerHTML = '<div class="mon-empty">读取失败：' + esc(e.message) + '</div>';
    });
  }

  function paintOverview() {
    var ov = S.ov && S.ov.overview;
    if (!ov) return;
    var s = ov.summary || {};
    var meta = $('#monOvMeta');
    if (meta) meta.textContent = (ov.range_label || '') + '：' + String(ov.start_str || '').slice(5, 16) + ' → ' +
      String(ov.end_str || '').slice(5, 16) + '（' + ov.bucket_count + (ov.single_day ? ' 个小时' : ' 天') + ' × ' + (s.channels || 0) + ' 个通道）';

    setHtml('#monKpis', '<div class="mon-kpis">' +
      kpi('在线时长', s.online_str || '—', '每通道') +
      kpi('闲置时长', s.idle_str || '—', '每通道') +
      kpi('在线率', (s.online_pct == null ? '' : s.online_pct.toFixed(1)), '%') +
      kpi('录像文件', s.files || 0, '个') +
      kpi('最长连续', s.longest_str || '—', '') +
      kpi('最长断流', s.longest_gap_str || '无', '') +
      '</div>');

    setHtml('#monChans', chanBars(ov.channels || []));

    var pt = $('#monPctTitle');
    if (pt) pt.textContent = ov.single_day ? '每小时在线率' : '每日在线率';
    setHtml('#monMode', chartChips(ov));
    setHtml('#monPct', '<div class="mon-legend">' +
      '<span><i style="background:var(--ok)"></i>在线</span>' +
      '<span><i style="background:var(--panel-3)"></i>闲置</span></div>' +
      pctChart(ov));
  }

  function setHtml(sel, html) { var el = $(sel); if (el) el.innerHTML = html; }

  function clampPct(x) { return Math.max(0, Math.min(100, Number(x) || 0)); }

  function kpi(label, val, unit) {
    return '<div class="mon-kpi"><b>' + esc(val) + (unit ? ' <em>' + esc(unit) + '</em>' : '') + '</b><span>' + esc(label) + '</span></div>';
  }

  /* 柱状图：每根柱 = 该桶在线率（0–100 竖柱，绿色堆叠）。 */
  function barChart(bars) {
    if (!bars || !bars.length) return '<div class="mon-empty">没有数据</div>';
    var n = bars.length;
    var skip = Math.max(1, Math.ceil(n / 12));
    var cols = '', xl = '';
    bars.forEach(function (b, i) {
      var p = clampPct(b.online_pct);
      var tip = b.label + '：在线率 ' + p.toFixed(1) + '%，' + (b.files || 0) + ' 个文件';
      cols += '<div class="mon-chart-col" title="' + esc(tip) + '"><div class="bar' + ((b.files || 0) ? '' : ' empty') + '">' +
        '<i style="height:' + p.toFixed(1) + '%"></i></div></div>';
      var show = (i % skip === 0) || i === n - 1;
      xl += '<span class="' + (show ? '' : 'blank') + '">' + esc(b.label) + '</span>';
    });
    return '<div class="mon-chart"><div class="mon-chart-cols">' + cols + '</div>' +
      '<div class="mon-chart-x">' + xl + '</div></div>';
  }

  function barsAvg(bars) {
    var on = 0, tot = 0;
    (bars || []).forEach(function (b) { on += b.online_sec || 0; tot += b.bucket_sec || 0; });
    return tot ? 100 * on / tot : null;
  }

  function chartStack(d) { return !d.single_day && ((d.day_labels || []).length > 7); }

  function pctChart(d) {
    var groups = d.bars_by_channel || [];
    if (!groups.length) return barChart(d.bars);
    if (S.chartMode === 'sum') return barChart(d.bars);
    var html = '<div class="mon-chartgrps' + (chartStack(d) ? ' stack' : '') + '">';
    groups.forEach(function (g) {
      var avg = barsAvg(g.bars);
      var sub = avg == null ? '' : '平均 ' + avg.toFixed(1) + '%';
      html += '<div class="mon-chartgrp"><div class="mon-grp-hd">' +
        '<span class="nm" title="' + esc(g.channel || '') + '">' + esc(g.label || g.channel) + '</span>' +
        (sub ? '<span class="v">' + esc(sub) + '</span>' : '') + '</div>' +
        barChart(g.bars) + '</div>';
    });
    return html + '</div>';
  }

  function heatBg(v) {
    if (v === null || v === undefined) return 'transparent';
    if (v <= 0.001) return 'var(--heat-0)';
    if (v < 0.2) return 'var(--heat-1)';
    if (v < 0.4) return 'var(--heat-2)';
    if (v < 0.6) return 'var(--heat-3)';
    if (v < 0.8) return 'var(--heat-4)';
    return 'var(--heat-5)';
  }

  function heatBlock(rows, cols, cells, title, sub, rowH) {
    var h = '';
    if (title) {
      h += '<div class="mon-grp-hd"><span class="nm" title="' + esc(title) + '">' + esc(title) + '</span>' +
        (sub ? '<span class="v">' + esc(sub) + '</span>' : '') + '</div>';
    }
    h += '<div class="mon-heatwrap"><table class="mon-heat-table" style="--heat-h:' + rowH + 'px"><thead><tr><th class="rowh"></th>';
    cols.forEach(function (c) { h += '<th>' + esc(c) + '</th>'; });
    h += '</tr></thead><tbody>';
    rows.forEach(function (r, ri) {
      h += '<tr><th class="rowh">' + esc(r) + '</th>';
      var line = cells[ri] || [];
      cols.forEach(function (c, ci) {
        var v = line[ci];
        var tip = r + ' ' + c + ' 时' + (v == null ? '：未到时段' : '：' + Math.round(v * 100) + '% 在录');
        h += '<td style="background:' + heatBg(v) + '" title="' + esc(tip) + '"></td>';
      });
      h += '</tr>';
    });
    return h + '</tbody></table></div>';
  }

  function cellsAvg(cells) {
    var s = 0, n = 0;
    (cells || []).forEach(function (line) {
      (line || []).forEach(function (v) { if (v != null) { s += v; n++; } });
    });
    return n ? s / n : null;
  }

  /* ---- 录像覆盖热力图 ----
     独立数据源 /api/monitor/heat?range=7d|30d：有自己的「近 7 天 / 近 30 天」切换（默认 7 天）
     和通道筛选，不随概览页的时间范围（今天/昨天/近7天/近30天）变化。
     横轴固定 00..23 时，纵轴 = 窗口内每个自然日（旧→新），每通道一份 cells[日][时]。 */
  function heatRangeLabel(r) {
    var hit = HEAT_RANGES.filter(function (x) { return x[0] === r; })[0];
    return hit ? hit[1] : '';
  }
  function todayKey() {
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function loadHeat() {
    var seq = ++S.heatSeq;
    var host = $('#monHeat');
    // 切换范围立刻清掉旧图：旧范围的日期轴/格子不会留在页面上等新数据
    if (host) host.innerHTML = '<div class="mon-empty">读取中…</div>';
    var meta = $('#monHeatMeta');
    if (meta) meta.textContent = heatRangeLabel(S.heatRange) + ' · 读取中…';
    api('GET', '/api/monitor/heat?range=' + encodeURIComponent(S.heatRange)).then(function (r) {
      if (seq !== S.heatSeq) return;          // 已切到别的范围：丢弃迟到的旧响应
      S.heat = r;
      paintHeat();
    }).catch(function (e) {
      if (seq !== S.heatSeq) return;
      S.heat = null;
      var el = $('#monHeat');
      if (el) el.innerHTML = '<div class="mon-empty">读取失败：' + esc(e.message) + '</div>';
      if (meta) meta.textContent = heatRangeLabel(S.heatRange);
    });
  }

  function heatChannelChips(groups) {
    var host = $('#monHeatChan');
    if (!host) return;
    var list = (groups || []).map(function (g) {
      return { id: String(g.channel), label: g.label || ('通道 ' + g.channel) };
    });
    // 当前选中的通道在新区间里没了（通道被删/停用）就回到「全部通道」
    if (S.heatChannel !== 'all' && !list.some(function (c) { return c.id === S.heatChannel; })) S.heatChannel = 'all';
    host.innerHTML = '<button type="button" data-hchan="all"' + (S.heatChannel === 'all' ? ' class="active"' : '') + '>全部通道</button>' +
      list.map(function (c) {
        return '<button type="button" data-hchan="' + esc(c.id) + '"' +
          (S.heatChannel === c.id ? ' class="active"' : '') + '>' + esc(c.label) + '</button>';
      }).join('');
  }

  function paintHeat() {
    var r = S.heat;
    var host = $('#monHeat');
    if (!host || !r) return;
    var rows = r.rows || [];
    var cols = r.cols || [];
    var meta = $('#monHeatMeta');
    if (meta) {
      meta.textContent = (r.range_label || heatRangeLabel(r.range)) + '：' +
        String(r.start_str || '').slice(5, 16) + ' → ' + String(r.end_str || '').slice(5, 16) +
        '（' + rows.length + ' 天 × 24 小时）';
    }
    heatChannelChips(r.channels || []);
    if (!rows.length || !cols.length) { host.innerHTML = '<div class="mon-empty">没有数据</div>'; return; }
    // 行标签与 cells 同一份 rows 下标；今天打 *（这一行还没到的小时是空值）
    var tk = todayKey();
    var labels = rows.map(function (x) {
      var s = (x && x.label) || String(x || '');
      return x && x.date === tk ? s + '＊' : s;
    });
    var rowH = rows.length <= 8 ? 26 : (rows.length <= 15 ? 22 : 18);
    var groups = (r.channels || []).filter(function (g) {
      return S.heatChannel === 'all' || String(g.channel) === S.heatChannel;
    });
    var h = '<div class="mon-legend">' +
      '<span><i style="background:var(--heat-0)"></i>无录像</span>' +
      '<span><i style="background:var(--heat-2)"></i>一半</span>' +
      '<span><i style="background:var(--heat-5)"></i>整小时</span>' +
      '<span class="mon-sub">＊ 今天（未到时段留白）</span></div>';
    if (!groups.length) { host.innerHTML = h + '<div class="mon-empty">没有启用的通道</div>'; return; }
    // 7 天 / 30 天同一排列：都按通道从上到下（单列铺满），不再并排
    h += '<div class="mon-heatgrps stack">';
    groups.forEach(function (g) {
      var avg = cellsAvg(g.cells);
      var sub = avg == null ? '' : '平均 ' + Math.round(avg * 100) + '%';
      h += '<div class="mon-heatgrp">' +
        heatBlock(labels, cols, g.cells || [], g.label || ('通道 ' + g.channel), sub, rowH) + '</div>';
    });
    host.innerHTML = h + '</div>';
  }

  function chanBars(list) {
    if (!list.length) return '<div class="mon-empty">还没有启用的通道</div>';
    return list.map(function (c) {
      var p = clampPct(c.online_pct);
      var cls = p >= 95 ? '' : (p >= 70 ? ' warn' : ' bad');
      return '<div class="mon-chanbar"><span class="nm" title="' + esc(c.channel || c.name) + '">' +
        esc(c.label || c.name) + '</span>' +
        '<span class="track"><i class="' + cls + '" style="width:' + p.toFixed(1) + '%"></i></span>' +
        '<span class="val">' + p.toFixed(1) + '% · ' + esc(c.online_str || '') + ' · ' + (c.files || 0) + ' 个</span></div>';
    }).join('');
  }

  function chartChips(ov) {
    if (!(ov.bars_by_channel || []).length) return '';
    var on = function (k) { return S.chartMode === k ? ' active' : ''; };
    return '<div class="mon-seg">' +
      '<button type="button" data-mode="channel"' + on('channel') + '>按通道</button>' +
      '<button type="button" data-mode="sum"' + on('sum') + '>汇总</button></div>';
  }

  function chartMode(mode) {
    S.chartMode = mode === 'sum' ? 'sum' : 'channel';
    try { localStorage.setItem('onenvr.chartMode', S.chartMode); } catch (e) {}
    paintOverview();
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
    Promise.all([
      api('GET', '/api/monitor/notify'),
      api('GET', '/api/monitor/config'),
    ]).then(function (res) {
      S.notify = res[0];
      S.cfg = res[1];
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
        fieldTimePicker('nfQuietFrom', '免打扰开始（HH:MM）', n.quietFrom, '留空不启用') +
        fieldTimePicker('nfQuietTo', '免打扰结束（HH:MM）', n.quietTo, '留空不启用') +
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
      dailyCardHtml() +
      '<div class="cfg-foot"><span class="hint" id="nfOut"></span></div>';

    paintDailyCard();

    paintChannelRows();
    // 时间选择框旁「清空」按钮：重置为留空 = 不启用（<input type="time"> 空值合法）
    $$('#panel-alert [data-timeclear]').forEach(function (b) {
      b.addEventListener('click', function () {
        var inp = $('#' + b.dataset.timeclear);
        if (inp) inp.value = '';
      });
    });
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
      saveChannels().then(function () {
        // 「保存并应用」顺带存日报设置；日报不合法不该拦住通道保存
        return saveDaily(true).catch(function (e) { toast('通道已保存，但录像日报未保存：' + e.message, true); });
      }).catch(function (e) { toast('保存失败：' + e.message, true); });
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
      quietFrom: ($('#nfQuietFrom').value || '').trim().slice(0, 5),
      quietTo: ($('#nfQuietTo').value || '').trim().slice(0, 5),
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

  /* ---------- 3.3b 录像日报（告警通知页里的自定义模块；配置存 monitor.cfg.daily） ---------- */
  var DAILY_ITEMS_FALLBACK = [
    ['summary', '总体概览', '通道数、平均在线率、录像文件数、平均在线 / 闲置、最长连续 / 最长断流'],
    ['channels', '各通道明细', '每个通道一行：在线时长、在线率、文件数、最长断流'],
    ['abnormal', '异常通道', '在线率低于 98% 或最长断流超过断流阈值的通道'],
    ['missing', '无录像通道', '昨天一个录像文件都没有的启用通道'],
    ['storage', '存储余量', '录像盘剩余空间 / 按近 7 天用量估算还能录几天'],
  ];
  function dailyMeta() {
    var list = (S.cfg && S.cfg.dailyItems) || [];
    if (list.length) return list;
    return DAILY_ITEMS_FALLBACK.map(function (x) { return { key: x[0], label: x[1], desc: x[2] }; });
  }
  function dailyCfg() {
    var d = ((S.cfg && S.cfg.config) || {}).daily || {};
    return { enabled: d.enabled !== false, time: d.time || '08:00', items: Array.isArray(d.items) ? d.items : [] };
  }
  function dailyCardHtml() {
    var dq = dailyCfg();
    var picked = {};
    (dq.items.length ? dq.items : dailyMeta().map(function (m) { return m.key; })).forEach(function (k) { picked[k] = 1; });
    return card('录像日报',
      '<p class="cf-note-line" style="margin-bottom:8px">每天到点把昨天的录像统计推到通道；由后台巡检触发（约 20 秒内）。' +
      '发出的前提是上面「推送哪些事件」里勾着「录像日报」。</p>' +
      '<div class="mon-form">' +
      fieldToggle('nfDailyOn', '启用录像日报', dq.enabled) +
      '<div class="mon-field"><label for="nfDailyTime">推送时间（每天，HH:MM）</label>' +
      '<div class="mon-timepick"><input type="time" id="nfDailyTime" value="' + esc(dq.time) + '" step="60"></div>' +
      '<span class="hint">到点后的第一轮巡检发出；当天只发一次，发失败下一轮重试</span></div>' +
      '</div>' +
      '<div class="mon-form" style="margin-top:10px"><div class="mon-field"><label>推送内容（可多选，至少一项）</label>' +
      '<div class="mon-actions" id="nfDailyItems" style="margin-top:0">' +
      dailyMeta().map(function (m) {
        return '<label class="mon-sub" title="' + esc(m.desc) + '" style="display:inline-flex;gap:4px;align-items:center;white-space:nowrap">' +
          '<input type="checkbox" data-ditem="' + esc(m.key) + '"' + (picked[m.key] ? ' checked' : '') + '>' + esc(m.label) + '</label>';
      }).join('') +
      '</div></div></div>' +
      '<div class="mon-actions" style="margin-top:10px">' +
      '<button class="mon-btn" id="nfDailyPrev" type="button">预览日报</button>' +
      '<button class="mon-btn" id="nfDailySend" type="button">立即推送昨天的日报</button>' +
      '<button class="mon-btn primary" id="nfDailySave" type="button">保存日报设置</button>' +
      '<span class="hint" id="nfDailyOut"></span>' +
      '</div>' +
      '<pre id="nfDailyPre" class="mon-daily-pre" style="display:none"></pre>');
  }
  function readDaily() {
    var items = $$('#nfDailyItems input[data-ditem]').filter(function (el) { return el.checked; })
      .map(function (el) { return el.dataset.ditem; });
    return {
      enabled: !!($('#nfDailyOn') && $('#nfDailyOn').checked),
      time: (($('#nfDailyTime') && $('#nfDailyTime').value) || '').trim().slice(0, 5),
      items: items,
    };
  }
  function saveDaily(silent) {
    var d = readDaily();
    if (!d.time) return Promise.reject(new Error('请先选好推送时间'));
    if (!d.items.length) return Promise.reject(new Error('推送内容至少选一项'));
    return api('PUT', '/api/monitor/config', { daily: d }).then(function (r) {
      S.cfg = r;
      if (!silent) toast('录像日报设置已保存（' + d.time + ' · ' + d.items.length + ' 项内容）');
      return r;
    });
  }
  function paintDailyCard() {
    var save = $('#nfDailySave');
    if (!save) return;
    save.addEventListener('click', function () {
      saveDaily(false).catch(function (e) {
        if ($('#nfDailyOut')) $('#nfDailyOut').textContent = e.message;
        toast('保存失败：' + e.message, true);
      });
    });
    $('#nfDailyPrev').addEventListener('click', function () {
      var d = readDaily();
      if (!d.items.length) { toast('推送内容至少选一项', true); return; }
      var pre = $('#nfDailyPre');
      pre.style.display = 'block';
      pre.textContent = '读取中…';
      api('POST', '/api/monitor/report/preview', { items: d.items }).then(function (r) {
        pre.textContent = r.title + '\n\n' + r.text;
        $('#nfDailyOut').textContent = '预览 ' + r.date + '（未推送）';
      }).catch(function (e) {
        pre.style.display = 'none';
        toast('预览失败：' + e.message, true);
      });
    });
    $('#nfDailySend').addEventListener('click', function () {
      saveDaily(true).then(function () { return api('POST', '/api/monitor/report', {}); }).then(function (r) {
        var sent = (r.push && r.push.sent) || 0;
        $('#nfDailyOut').textContent = '日报 ' + r.date + '：' + (sent ? '已发出 ' + sent + ' 条' : '未发出（' + ((r.push && r.push.skipped) || '无启用通道') + '）');
        toast(sent ? ('日报已发出 ' + sent + ' 条') : '日报未发出', !sent);
      }).catch(function (e) { toast('推送失败：' + e.message, true); });
    });
  }

  /* ---------- 3.4 配置备份（#panel-backup）：设置 + 对象存储 + 单 JSON + 本机快照 ---------- */
  var REASON_LABEL = { manual: '手动', scheduled: '定时', 'pre-restore': '恢复前自动', imported: '导入' };
  var SOURCE_LABEL = { local: '本机', s3: '对象存储', both: '本机 + 对象存储' };

  function fieldSelect(id, label, val, options) {
    var html = '<div class="mon-field"><label for="' + id + '">' + esc(label) + '</label>' +
      '<select id="' + id + '">';
    options.forEach(function (o) {
      html += '<option value="' + esc(o[0]) + '"' + (String(val) === String(o[0]) ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
    });
    html += '</select></div>';
    return html;
  }
  function fieldPass(id, label, hasSecret) {
    return '<div class="mon-field"><label for="' + id + '">' + esc(label) + '</label>' +
      '<input type="password" id="' + id + '" value="" autocomplete="new-password" placeholder="' +
      (hasSecret ? '已设置（留空则保持不变）' : '未设置') + '"></div>';
  }
  function fieldArea(id, label, val, hint) {
    return '<div class="mon-field" style="grid-column:1/-1"><label for="' + id + '">' + esc(label) + '</label>' +
      '<textarea id="' + id + '" rows="3" spellcheck="false">' + esc(val || '') + '</textarea>' +
      (hint ? '<span class="hint">' + esc(hint) + '</span>' : '') + '</div>';
  }
  function weekdayToggles(cfg) {
    var days = (cfg.backup_weekdays || []).map(Number);
    var names = ['一', '二', '三', '四', '五', '六', '日'];
    var html = '<div class="mon-field"><label>备份星期</label><div class="wd-group">';
    for (var i = 1; i <= 7; i++) {
      html += '<label class="wd-item"><input type="checkbox" class="bkwd" value="' + i + '"' +
        (days.indexOf(i) >= 0 ? ' checked' : '') + '> 周' + names[i - 1] + '</label>';
    }
    html += '</div></div>';
    return html;
  }

  function enterBackupPanel() {
    var host = $('#panel-backup');
    if (!host) return;
    if (!isAdmin()) { host.innerHTML = notice('配置备份', '仅管理员可以查看与操作配置备份'); return; }
    host.innerHTML = cfgHead('配置备份',
        '<button class="tb-btn" id="bkSave" type="button">保存设置</button>' +
        '<button class="tb-btn" id="bkTest" type="button">测试对象存储</button>' +
        '<button class="tb-btn" id="bkImport" type="button">导入备份</button>' +
        '<input type="file" id="fileBkImport" accept=".json,application/json" style="display:none">' +
        '<button class="tb-btn primary" id="bkNow" type="button">立即备份</button>') +
      card('备份设置', '<div id="bkSetForm"><div class="mon-empty">读取中…</div></div>') +
      card('对象存储（S3）', '<div id="bkS3Form"><div class="mon-empty">读取中…</div></div>') +
      card('备份记录 <span class="hint">单 JSON · 本机与对象存储合并</span>',
        '<div id="bkJsonList"><div class="mon-empty">读取中…</div></div>') +
      card('本机快照 <span class="hint">tar.gz · 服务端 backups/，保留最近 20 份</span>',
        '<div id="monBk"><div class="mon-empty">读取中…</div></div>') +
      '<div class="cfg-foot"><span class="hint">单 JSON 备份能一键恢复、搬到另一台、上对象存储；本机 tar.gz 快照只作留档，恢复走「备份记录」里的恢复按钮。</span></div>';

    $('#bkSave').addEventListener('click', saveBackupSettings);
    $('#bkTest').addEventListener('click', testS3);
    $('#bkNow').addEventListener('click', doBackupNow);
    $('#bkImport').addEventListener('click', function () { $('#fileBkImport').click(); });
    $('#fileBkImport').addEventListener('change', doImportBackup);

    loadBackupSettings();
    loadJsonList();
    loadBackups();
  }

  function loadBackupSettings() {
    api('GET', '/api/monitor/backup/settings').then(function (r) {
      paintBackupSettings(r);
    }).catch(function (e) {
      var el = $('#bkSetForm');
      if (el) el.innerHTML = '<div class="mon-empty">读取失败：' + esc(e.message) + '</div>';
    });
  }

  function paintBackupSettings(r) {
    var c = r.config || {};
    var setEl = $('#bkSetForm');
    if (setEl) {
      var next = '<p class="cf-note-line">下次自动备份：' + esc(r.next || '—') + '</p>';
      setEl.innerHTML = next + '<div class="mon-form">' +
        fieldToggle('bkEnabled', '启用每日自动备份', !!c.backup_enabled) +
        fieldSelect('bkTarget', '落点', c.backup_target, [
          ['local', '本机目录'], ['s3', '对象存储'], ['both', '两者都要'],
        ]) +
        fieldTime('bkTime', '备份时间', c.backup_time) +
        weekdayToggles(c) +
        fieldNum('bkKeep', '本机保留份数', c.backup_keep, '超出的自动删最旧', 1, 365) +
        fieldToggle('bkIncCfg', '包含系统配置（通道/用户/计划/设置/nvr.conf）', c.backup_include_config !== false) +
        fieldToggle('bkIncCred', '包含摄像机凭据密钥（跨机 / 重装恢复要用）', c.backup_include_cred !== false) +
        fieldArea('bkExtra', '额外文件（每行一个绝对路径）', (c.backup_extra_files || []).join('\n'),
          '单个不超过 2 MB，读不到会自动跳过') +
        '</div>';
    }
    var s3El = $('#bkS3Form');
    if (s3El) {
      var onlyLocal = String(c.backup_target || 'local') === 'local';
      s3El.innerHTML =
        (onlyLocal ? '<p class="cf-note-line">当前落点是「本机目录」，以下参数在切换到对象存储后才生效。</p>' : '') +
        '<p class="cf-note-line">对象存储里的备份含告警推送凭据（webhook / 加签密钥 / SMTP）' +
        (c.backup_include_cred !== false ? ' 与摄像机凭据密钥' : '') +
        '；这些是敏感信息，请先确认桶的访问权限。</p>' +
        '<div class="mon-form">' +
        fieldText('s3Endpoint', '服务地址', c.s3_endpoint, '如 https://s3.example.com') +
        fieldText('s3Region', '区域', c.s3_region || 'us-east-1') +
        fieldText('s3Bucket', 'Bucket', c.s3_bucket) +
        fieldText('s3Prefix', '前缀（可选）', c.s3_prefix, '如 onenvr/') +
        fieldText('s3AccessKey', 'Access Key', c.s3_access_key) +
        fieldPass('s3SecretKey', 'Secret Key', r.hasSecret) +
        fieldToggle('s3PathStyle', '路径风格访问（Path-Style）', c.s3_path_style !== false) +
        fieldToggle('s3VerifySsl', '校验 SSL 证书', c.s3_verify_ssl !== false) +
        fieldNum('s3Keep', '对象存储保留份数', c.s3_keep, '', 1, 365) +
        '</div>';
    }
  }

  function collectBackupSettings() {
    var b = {};
    var en = $('#bkEnabled'); if (en) b.backup_enabled = !!en.checked;
    var tgt = $('#bkTarget'); if (tgt) b.backup_target = tgt.value;
    var tm = $('#bkTime'); if (tm) b.backup_time = tm.value.trim();
    var wd = $$('.bkwd').filter(function (x) { return x.checked; }).map(function (x) { return parseInt(x.value, 10); });
    b.backup_weekdays = wd;
    var keep = $('#bkKeep'); if (keep) b.backup_keep = parseInt(keep.value, 10) || 0;
    var incCfg = $('#bkIncCfg'); if (incCfg) b.backup_include_config = !!incCfg.checked;
    var incCred = $('#bkIncCred'); if (incCred) b.backup_include_cred = !!incCred.checked;
    var extra = $('#bkExtra'); if (extra) b.backup_extra_files = extra.value.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);

    var ep = $('#s3Endpoint'); if (ep) b.s3_endpoint = ep.value.trim();
    var rg = $('#s3Region'); if (rg) b.s3_region = rg.value.trim();
    var bk = $('#s3Bucket'); if (bk) b.s3_bucket = bk.value.trim();
    var px = $('#s3Prefix'); if (px) b.s3_prefix = px.value.trim();
    var ak = $('#s3AccessKey'); if (ak) b.s3_access_key = ak.value.trim();
    var sk = $('#s3SecretKey');
    if (sk && sk.value.trim()) b.s3_secret_key = sk.value.trim();  // 留空 = 不覆盖
    var ps = $('#s3PathStyle'); if (ps) b.s3_path_style = !!ps.checked;
    var vs = $('#s3VerifySsl'); if (vs) b.s3_verify_ssl = !!vs.checked;
    var skp = $('#s3Keep'); if (skp) b.s3_keep = parseInt(skp.value, 10) || 0;
    return b;
  }

  function saveBackupSettings() {
    var b = collectBackupSettings();
    if (!b.backup_weekdays.length) { toast('至少勾选一个备份星期', true); return; }
    if (b.backup_time && !/^\d{1,2}:\d{2}$/.test(b.backup_time)) { toast('备份时间格式应为 HH:MM', true); return; }
    api('PUT', '/api/monitor/backup/settings', b).then(function (r) {
      toast('设置已保存');
      paintBackupSettings(r);
      loadJsonList();
    }).catch(function (e) { toast(e.message, true); });
  }

  function testS3() {
    saveBackupSettingsSilently(function () {
      api('POST', '/api/monitor/backup/s3-test', {}).then(function (r) {
        toast(r.ok ? (r.message || '连接正常') : r.error, !r.ok);
      }).catch(function (e) { toast(e.message, true); });
    });
  }
  function saveBackupSettingsSilently(done) {
    var b = collectBackupSettings();
    api('PUT', '/api/monitor/backup/settings', b).then(function (r) {
      paintBackupSettings(r);
      if (done) done();
    }).catch(function (e) { toast(e.message, true); });
  }

  function doBackupNow() {
    var btn = $('#bkNow');
    if (btn) btn.disabled = true;
    api('POST', '/api/monitor/backup/now', {}).then(function (r) {
      if (r.ok) {
        toast('已生成备份：' + r.file);
        if (r.warnings && r.warnings.length) toast('部分内容跳过：' + r.warnings.join('；'), true);
      } else {
        toast(r.error, true);
      }
      loadJsonList();
      if (btn) btn.disabled = false;
    }).catch(function (e) { toast(e.message, true); if (btn) btn.disabled = false; });
  }

  function doImportBackup(e) {
    var f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function () {
      var content = String(reader.result);
      var name = f.name;
      if (!confirm('导入 ' + name + '？会写入备份目录（不覆盖现有配置）。')) return;
      api('POST', '/api/monitor/backup/import', { name: name, content: content }).then(function (r) {
        if (r.ok) { toast('已导入：' + r.file); loadJsonList(); }
        else toast(r.error, true);
      }).catch(function (er) { toast(er.message, true); });
    };
    reader.readAsText(f);
  }

  function loadJsonList() {
    api('GET', '/api/monitor/backup/list?limit=100').then(function (r) {
      paintJsonList(r.items || []);
    }).catch(function (e) {
      var el = $('#bkJsonList');
      if (el) el.innerHTML = '<div class="mon-empty">读取失败：' + esc(e.message) + '</div>';
    });
  }

  function paintJsonList(items) {
    var el = $('#bkJsonList');
    if (!el) return;
    if (!items.length) {
      el.innerHTML = '<div class="mon-empty">还没有单 JSON 备份，点「立即备份」生成一份，或「导入备份」搬一份过来</div>';
      return;
    }
    var html = '<div class="mon-scroll"><table class="mon-table"><thead><tr>' +
      '<th>文件</th><th>来源</th><th>原因</th><th class="num">大小</th><th>时间</th><th class="num">操作</th>' +
      '</tr></thead><tbody>';
    items.forEach(function (it) {
      html += '<tr><td>' + esc(it.file) + '</td>' +
        '<td>' + esc(SOURCE_LABEL[it.source] || it.source) + '</td>' +
        '<td>' + esc(REASON_LABEL[it.reason] || it.reason || '—') + '</td>' +
        '<td class="num">' + Math.max(1, Math.round(it.size / 1024)) + ' KB</td>' +
        '<td>' + esc(it.time_str || '—') + '</td><td class="num">' +
        '<a class="mon-btn" href="/api/monitor/backup/export/' + encodeURIComponent(it.file) + '" download>导出</a> ' +
        '<button class="mon-btn" data-jrestore="' + esc(it.file) + '" type="button">恢复</button> ' +
        '<button class="mon-btn danger" data-jdel="' + esc(it.file) + '" type="button">删除</button></td></tr>';
    });
    html += '</tbody></table></div>';
    el.innerHTML = html;
    $$('#bkJsonList [data-jdel]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (!confirm('删除备份 ' + b.dataset.jdel + '？本机与对象存储上的同名文件都会被删。')) return;
        api('DELETE', '/api/monitor/backup/' + encodeURIComponent(b.dataset.jdel)).then(function (r) {
          toast(r.ok ? '已删除' : r.error, !r.ok);
          loadJsonList();
        }).catch(function (e) { toast(e.message, true); });
      });
    });
    $$('#bkJsonList [data-jrestore]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (!confirm('用 ' + b.dataset.jrestore + ' 恢复配置？\n当前配置会整体覆盖（备份设置除外），写入后立即生效。')) return;
        api('POST', '/api/monitor/backup/restore', { name: b.dataset.jrestore }).then(function (r) {
          if (!r.ok) { toast(r.error, true); return; }
          var m = '已恢复（建议重启应用）';
          if (r.cred_key_restored) m += '；摄像机凭据密钥已随备份写回';
          if (r.warnings && r.warnings.length) m += '；' + r.warnings[0];
          toast(m);
        }).catch(function (e) { toast(e.message, true); });
      });
    });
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
