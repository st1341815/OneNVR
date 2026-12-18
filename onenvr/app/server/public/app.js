(function () {
  'use strict';

  /* ==================== 工具 ==================== */
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var pad2 = function (n) { return n < 10 ? '0' + n : '' + n; };
  var clamp = function (v, a, b) { return v < a ? a : (v > b ? b : v); };

  /* ==================== 数据（由后端注入） ==================== */
  // 通道由登录后注入；用户列表由用户管理页直读 /api/users
  var CHANNELS = [];

  // 用户列表由「用户管理」页直接读取 /api/users，不在启动时注入静态数组
  var USERS = [];

  /**
   * 实况播放状态 = `state.playing`：已开启预览的通道 id 数组，数组顺序决定宫格位置。
   *
   * 【为什么默认不播】以前进实况页就把所有通道一起开播，多路 hls.js + H.265 子码流
   * 转码直接把 CPU 打满；「全部停止」还只是内存变量，刷新又全开。
   * 现在默认空数组 —— 一帧都不拉，左侧点哪个通道才开哪一路。
   * 有意不写 localStorage：刷新/重开页面必须回到「全部未开启」。
   */
  function isPlaying(id) {
    return state.playing.indexOf(id) >= 0;
  }

  function playingCount() {
    return state.playing.length;
  }

  var state = {
    page: 'live',
    layout: 2,
    focusId: null,
    // 已开启预览的通道（按点击顺序占格）；默认空 → 进页面不拉任何流
    playing: [],
    stream: 'main',
    manualRec: false,
    pbCh: 1,
    pbChs: [],
    pbMin: 632,
    pbPlaying: false,
    // 回放声音：默认开。点播放键那一下就是用户手势，足以让浏览器放行带声音的播放。
    // 记住用户上次的选择（关掉的人下次不该被突然出声吓一跳）。
    pbSound: (function () {
      try { return localStorage.getItem('nvr.pbSound') !== '0'; } catch (e) { return true; }
    })(),
    speed: 1,
    step: 5,              // 回放跳转粒度（秒），对应工具条中间那个下拉
    pbDate: new Date(),
    recordType: 'all',
    segments: [],
    brush: 'timed',
    schedule: emptySchedule(),
    timer: null
  };

  /* -------------------- 回放倍速（可人工调整） --------------------
   * 这里的倍速是浏览器端 `video.playbackRate`，不是服务端变速：
   *   - 它只把播放时钟调快，浏览器仍要按序解码原始主码流里的每一帧
   *     （H.264 的 P/B 帧互相引用，没法只解关键帧），倍速 N 的解码量就是
   *     N 倍；主码流又是原样存盘的高分辨率流，8×/16× 很容易超出本机解码能力，
   *     Chrome 会 stall：currentTime 停住却不抛 error、不触发 ended。
   *   - 录像取流走 MediaMTX playback `/get`，它是「按请求即时拼装的 fMP4 流」，
   *     官方明确不支持 HTTP Range；高倍速下浏览器一旦想重建缓冲就会卡住。
   * 结论：8×/16× 卡住与编码格式（H.264）无关，是「解码吞吐 + 不可 seek 的流」，
   * 客户端优化到头也只能缓解。2026-11-11 按用户拍板的方案③，直接把上限收到
   * 4×（下拉只留 1/2/4 三档），从源头去掉跑不动的两档。想恢复高倍速：把
   * PB_SPEED_MAX 调大并同步 index.html 的 #selSpeed 选项即可，但请先确认本机
   * 解码能力。下面几个数改完刷新页面即生效，不自动替用户降速。 */
  var PB_SPEED_MAX = 4;           // 倍速上限；下拉/注入值超出都夹到这里
  var PB_SPEED_WARN = 4;          // 从该倍速起提示「依赖本机解码能力」
  var PB_STALL_SEC = 3;           // currentTime 连续多少秒不动算卡住
  var PB_STALL_COOLDOWN = 20000;  // 卡住提示节流（ms），避免刷屏

  // 旧页面缓存 / 手工注入的高倍速值也收敛到合法档位
  state.speed = clamp(state.speed || 1, 1, PB_SPEED_MAX);

  // 7 行：0..6 = 周一…周日（后端 schedules.dow=0..6）
  function emptySchedule() {
    var rows = [];
    for (var d = 0; d < 7; d++) rows.push(new Array(24).fill('off'));
    return rows;
  }

  /* ==================== 画面状态与编码兼容 ==================== */
  // 本页已启动的转码会话：live[channelId:stream] = {key,hls,outPath,viewerId}
  // 每个播放窗口持有一个 viewerId，每 3 秒心跳；最后一个观看者离开即回收 ffmpeg，
  // 页面崩溃则由后端「空闲 10 秒」兜底回收。
  var TC = { live: {}, pb: null, hls: null, pbTimer: null, beat: {} };
  var HEARTBEAT_MS = 3000;

  function newViewerId() {
    return 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  /** 心跳保活：会话已被回收时回调一次，让页面提示重新点转码 */
  function startHeartbeat(key, viewerId, onGone) {
    stopHeartbeat(key);
    var warned = false;
    var timer = setInterval(function () {
      NVR.api('POST', '/api/transcode/heartbeat', { key: key, viewerId: viewerId })
        .then(function (r) {
          if (r && r.ok === false && !warned) { warned = true; if (onGone) onGone(); }
        }).catch(function () {});
    }, HEARTBEAT_MS);
    TC.beat[key] = { viewerId: viewerId, timer: timer };
  }

  function stopHeartbeat(key) {
    var b = TC.beat[key];
    if (!b) return;
    clearInterval(b.timer);
    delete TC.beat[key];
  }

  /** 观看者离开：keepalive 请求在页面关闭时也尽量发出去 */
  function leaveViewer(key, viewerId) {
    stopHeartbeat(key);
    if (!key || !viewerId) return;
    try {
      fetch('/api/transcode/stop', {
        method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: key, viewerId: viewerId }),
      }).catch(function () {});
    } catch (e) {}
  }

  function leaveAllTranscodes() {
    Object.keys(TC.live).forEach(function (k) {
      var s = TC.live[k];
      if (s && s.key && s.viewerId) leaveViewer(s.key, s.viewerId);
    });
    if (TC.pb && TC.pb.key && TC.pb.viewerId) leaveViewer(TC.pb.key, TC.pb.viewerId);
  }

  // 不再用 SVG 生成「假监控画面」：没有真实视频时必须一眼能看出来
  // 只拦「主码流已知为 H.265 且浏览器不支持 HEVC」的情况。
  // 用户主动切到子码流时允许试播：后端只识别主码流编码，不能替用户断定子码流可播。
  function hevcBlocked(ch, stream) {
    if (!ch || ch.codec !== 'H.265' || stream === 'sub') return false;
    if (!window.NVRPlayer || !NVRPlayer.hevcSupported) return false;
    return !NVRPlayer.hevcSupported();
  }

  function codecTip(ch) {
    var hasSub = !!(ch && (ch.subUrl || ch.hasSub));
    var subH264 = !!(ch && ch.subCodec && ch.subCodec !== 'H.265');
    var head = '主码流是 H.265（原样存盘取证），当前浏览器解不了。';
    if (hasSub) {
      return head + (subH264
        ? '子码流已是 H.264，优先点「试播子码流」直接看，零转码、不占 CPU；'
        : '优先点「试播子码流」；若仍无画面再点「一键转码播放」，转码会自动以低分辨率子码流为输入，') +
        '避免硬转 4K 主码流。转码输出 720P / 25 帧 / 2~3M，无人观看 10 秒自动停止。';
    }
    return head + '建议在通道里补一条 H.264 子码流用于预览；也可以点「一键转码播放」由本机临时转成 H.264。' +
      '转码输出 720P / 25 帧 / 2~3M，无人观看 10 秒自动停止。';
  }

  function codecMsgHtml(ch) {
    var hasSub = !!(ch && (ch.subUrl || ch.hasSub));
    var subH264 = !!(ch && ch.subCodec && ch.subCodec !== 'H.265');
    var subLabel = hasSub
      ? (subH264 ? '试播子码流（H.264，零转码）' : '试播子码流（推荐）')
      : '去填写子码流';
    return '<div class="cell-msg bad"><b>H.265 主码流不兼容预览</b><span>' + esc(codecTip(ch)) + '</span>' +
      '<div class="cell-acts">' +
      '<button type="button" class="tb-btn primary" data-hevc="sub">' + subLabel + '</button>' +
      '<button type="button" class="tb-btn" data-hevc="transcode">一键转码播放（子码流兜底）</button>' +
      '<button type="button" class="tb-btn" data-hevc="help">怎么改成 H.264</button>' +
      '</div></div>';
  }

  /** 启动某一路的兼容转码；成功后把转码后的 HLS 交给播放器并接管会话心跳 */
  function startLiveTranscode(ch, stream, holder) {
    var k = ch.id + ':' + stream;
    if (TC.live[k] && TC.live[k].starting) return;
    var viewerId = newViewerId();
    TC.live[k] = { starting: true, viewerId: viewerId };
    if (holder) {
      holder.innerHTML = '<div class="cell-msg"><b>正在启动转码…</b>' +
        '<span>优先取子码流做输入，首次启动约需数秒，NAS CPU 会有短暂占用</span></div>';
    }
    NVR.api('POST', '/api/transcode/start', {
      channelId: ch.id, stream: stream, kind: 'live', viewerId: viewerId
    }).then(function (r) {
      var vid = r.viewerId || viewerId;
      TC.live[k] = {
        starting: false, key: r.key, hls: r.hls, outPath: r.outPath,
        viewerId: vid, sourceStream: r.stream
      };
      startHeartbeat(r.key, vid, function () {
        toast('转码会话已超时回收，请重新点「一键转码播放」');
        delete TC.live[k];
        renderLive();
      });
      if (holder && window.NVRPlayer) NVRPlayer.attach(holder, ch, stream, r.hls);
      toast('转码已启动（' + (r.stream === 'sub' ? '子码流输入' : '主码流输入') + '），画面稍等几秒');
    }).catch(function (e) {
      delete TC.live[k];
      toast('转码启动失败：' + e.message);
      renderLive();
    });
  }

  function stopLiveTranscode(k) {
    var s = TC.live[k];
    if (!s) return;
    delete TC.live[k];
    if (s.key) leaveViewer(s.key, s.viewerId);
    // 只重画这一格，别让其它正在播的画面跟着 detach 重连
    var id = parseInt(String(k).split(':')[0], 10);
    if (id) updateLiveCell(id);
    toast('已停止转码');
  }

  // 不自动切流（会盖掉兼容提示）：由用户点按钮明确选择下一步
  function hevcAction(kind, ch, holder, stream) {
    if (kind === 'transcode') { startLiveTranscode(ch, stream || 'main', holder); return; }
    if (kind === 'help') { hevcHelpModal(); return; }
    if (kind !== 'sub') return;
    if (!(ch && (ch.subUrl || ch.hasSub))) {
      openChannelModal(ch);
      toast('请在「子码流」填入摄像机的小码流地址，保存后即可试播');
      return;
    }
    state.stream = 'sub';
    var sel = $('#selStream');
    if (sel) sel.value = '子码流';
    renderLive();
    toast('已切到子码流试播；若仍无画面，请把摄像机码流改为 H.264');
  }

  function hevcHelpModal() {
    var body = '<div class="modal-note" style="line-height:1.9">' +
      '<b>为什么看不到画面：</b>摄像机主码流用了 H.265/HEVC，当前浏览器没有对应解码能力。' +
      '主码流仍按原始编码存盘，回放取证不受影响。<br><br>' +
      '<b>推荐配置（双码流）：</b>主码流 H.265 高分辨率用于录像，子码流 H.264 低分辨率用于预览与转码输入。<br><br>' +
      '<b>按优先级试这三步：</b><br>' +
      '1. 点「试播子码流」——子码流是 H.264 时零转码、不占 CPU，这是首选兜底。<br>' +
      '2. 点「一键转码播放」——本应用内置的转码器按 720P / 25 帧 / 2~3M 输出 H.264；' +
      '默认优先取子码流做输入，避免硬转 4K 主码流。按播放会话拉起，无人观看 10 秒自动停止。<br>' +
      '3. 登录摄像机网页 →「视频 / 编码设置」把<b>主码流</b>编码由 H.265 改为 H.264 → ' +
      '保存并重启摄像机 → 回到本页刷新。这是最省服务器性能的做法。<br><br>' +
      '<b>注意：</b>编码设置在摄像机侧，本应用不能替摄像机修改；改编码不影响已录制的历史文件。' +
      '多路同时转码会明显占用 NAS CPU，可在「配置 → 转码设置」调整输出规格、并发路数与 CPU 线程预算' +
      '（默认 x264 线程不超过物理核 50%，可在飞牛 SSH 用 htop 观察 ffmpeg 进程）。' +
      '</div>';
    openModal('H.265 画面兼容指引', body,
      '<button class="tb-btn primary" data-close>知道了</button>');
  }

  function chById(id) {
    for (var i = 0; i < CHANNELS.length; i++) if (CHANNELS[i].id === id) return CHANNELS[i];
    return null;
  }

  /* ==================== 时间格式 ==================== */
  function nowStr() {
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
      pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function dateStr(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function minToStr(m) {
    var t = clamp(Math.floor(m), 0, 1439);
    return pad2(Math.floor(t / 60)) + ':' + pad2(t % 60);
  }
  function minToFullStr(m) {
    var _mm = Math.floor(m), _ss = Math.floor((m - _mm) * 60);
    return dateStr(state.pbDate) + ' ' + minToStr(m) + ':' + pad2(_ss);
  }

  /** 码率显示：不到 1 Kbps 就是「没数据」，不要显示成 0 Kbps 让人误以为在流动 */
  function fmtBps(bps) {
    var n = Number(bps) || 0;
    if (n < 1000) return '— bps';
    if (n >= 1000000) return (n / 1000000).toFixed(1) + ' Mbps';
    return Math.round(n / 1000) + ' Kbps';
  }

  /* ==================== 顶栏时钟 ==================== */
  function tickClock() {
    var d = new Date();
    $('#clock').textContent = pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
    var t = nowStr();
    $$('#liveGrid .osd-time').forEach(function (el) { el.textContent = t; });
  }

  /* ==================== 页签 ==================== */
  function switchPage(name) {
    state.page = name;
    $$('#tabs .tab').forEach(function (b) {
      b.classList.toggle('active', b.dataset.page === name);
    });
    $$('.page').forEach(function (p) {
      p.classList.toggle('active', p.id === 'page-' + name);
    });
    if (name === 'live') maybeDefaultSingle();
    if (name === 'playback') renderPlayback();
    if (name === 'events') {
      fillEvChannels();
      loadEvents();
    }
    // 概况 / 日志两个页签的内容由 monitor.js 渲染（2.1 起取代原「监控」页）
    if (name === 'overview' && window.MON) window.MON.enterOverview();
    if (name === 'logs' && window.MON) window.MON.enterLogs();
  }

  /* ==================== 通道树 ==================== */
  function treeHTML(showRec) {
    var online = CHANNELS.filter(function (c) { return c.online; }).length;
    var html = '';
    html += '<div class="tree-group" data-group="1">';
    html += '<span class="caret">&#9660;</span>';
    html += '<span class="g-ico">&#9635;</span>';
    html += '<span>本机设备</span>';
    html += '<span class="g-count">' + online + '/' + CHANNELS.length + '</span>';
    html += '</div>';
    html += '<div class="tree-items" data-items="1">';
    CHANNELS.forEach(function (c) {
      var cls = 'ch-item' + (c.online ? ' online' : ' offline') + (c.id === state.focusId ? ' active' : '');
      // 侧边列表内就能直接开/关这一路：▶ 未开 → 点一下开启；✕ 已开 → 点一下关闭。
      // 比「去画面右上角找 X」直观，也解决了「从列表看不出哪路开着」的问题。
      var toggleTitle = showRec ? '选择 / 取消回放该通道' : '开启 / 关闭这一路预览';
      html += '<div class="' + cls + '" data-id="' + c.id + '">';
      html += '<span class="ch-ico"></span>';
      html += '<span class="ch-name">' + c.name + '</span>';
      if (showRec) html += '<span class="ch-rec"></span>';
      html += '<span class="ch-no">' + pad2(c.no || c.id) + '</span>';
      html += '<button type="button" class="ch-toggle" data-tree-toggle="' + c.id +
        '" title="' + toggleTitle + '"><span class="t-play">&#9654;</span><span class="t-stop">&#10005;</span></button>';
      html += '</div>';
    });
    html += '</div>';
    return html;
  }

  function bindTree(root, onClick) {
    $$('.tree-group', root).forEach(function (g) {
      g.addEventListener('click', function () {
        var items = $('[data-items="' + g.dataset.group + '"]', root);
        g.classList.toggle('collapsed');
        if (items) items.classList.toggle('hidden');
      });
    });
    $$('.ch-item', root).forEach(function (it) {
      it.addEventListener('click', function () {
        $$('.ch-item', root).forEach(function (x) { x.classList.remove('active'); });
        it.classList.add('active');
        revealInRow(it);
        var id = parseInt(it.dataset.id, 10);
        state.focusId = id;
        onClick(id);
      });
      // 行内开关：直接开 / 关这一路预览，不依赖画面右上角的 X
      var tg = $('.ch-toggle', it);
      if (tg) tg.addEventListener('click', function (e) {
        e.stopPropagation();
        var id = parseInt(tg.dataset.treeToggle, 10);
        if (isPlaying(id)) closePreview(id); else openPreview(id);
      });
    });
  }

  /* ==================== 实况 ==================== */
  function gridIcon(n) {
    var S = 16, gap = n > 1 ? 1.6 : 0, cell = (S - gap * (n - 1)) / n;
    var out = '';
    for (var y = 0; y < n; y++) {
      for (var x = 0; x < n; x++) {
        out += '<rect x="' + (x * (cell + gap)).toFixed(2) + '" y="' + (y * (cell + gap)).toFixed(2) +
          '" width="' + cell.toFixed(2) + '" height="' + cell.toFixed(2) + '" rx="1" fill="currentColor"/>';
      }
    }
    return '<svg width="16" height="16" viewBox="0 0 16 16">' + out + '</svg>';
  }

  function renderLayoutBtns() {
    var host = $('#layoutBtns');
    var conf = [[1, '单画面'], [2, '四画面'], [3, '九画面'], [4, '十六画面']];
    host.innerHTML = conf.map(function (c) {
      return '<button class="layout' + (state.layout === c[0] ? ' active' : '') +
        '" data-n="' + c[0] + '" title="' + c[1] + '">' + gridIcon(c[0]) + '</button>';
    }).join('');
    $$('.layout', host).forEach(function (b) {
      b.addEventListener('click', function () {
        var n = parseInt(b.dataset.n, 10);
        if (!n) return;
        liveLayoutTouched = true;   // 本次会话内用户自己选过布局，进页不再强制单画面
        state.layout = n;
        renderLayoutBtns();
        renderLive();
      });
    });
  }

  function cellHTML(chId) {
    if (!chId) {
      // 空槽：默认进页面就是满屏空槽，点了左侧通道才把通道填进来
      return '<div class="cell empty" data-id="0"><div class="cell-hint">' +
        '<b>空画面</b><i>点击左侧通道开启预览</i></div></div>';
    }
    var ch = chById(chId);
    if (!ch) {
      return '<div class="cell empty" data-id="0"><div class="cell-hint">' +
        '<b>通道已失效</b><i>点击左侧通道重新选择</i></div></div>';
    }
    var sel = ch.id === state.focusId ? ' selected' : '';
    var html = '<div class="cell' + sel + '" data-id="' + ch.id + '">';
    // 视频挂载点：真实流由 NVRPlayer 塞进这里
    html += '<div class="cell-media"></div>';
    if (!ch.online) {
      html += '<div class="offline-mask"><div><div class="big">连接中断</div>';
      html += '<div class="sm">' + (ch.ip || '—') + '</div></div></div>';
      html += '<div class="osd"><span class="osd-name">' + ch.name + '</span></div>';
    } else {
      html += '<div class="osd">';
      html += '<span class="osd-name">' + ch.name + '</span>';
      html += '<span class="osd-time">' + nowStr() + '</span>';
      // 脚注三格：分辨率 / 实时码率 / 实时帧率。码率来自后端按两次轮询字节差算的
      // 实测值，帧率来自浏览器解码帧差；两者都为 0 才是真的「没数据」。
      html += '<span class="osd-foot" data-foot>' +
        '<span class="of-res"><i class="dot"></i>' + esc(resLabel(ch, null)) + '</span>' +
        '<span class="of-bps">' + fmtBps(isPlaying(ch.id) ? ch.bps : ch.kbps * 1000) + '</span>' +
        '<span class="of-fps">— fps</span>' +
        '</span>';
      html += '</div>';
    }
    var tk = ch.id + ':' + (state.stream || 'main');
    if (TC.live[tk] && TC.live[tk].hls) {
      html += '<button type="button" class="tc-badge" data-tc-stop="' + tk +
        '" title="转码会占用 CPU，不看时建议点这里停止">H.264 转码中 · 点击停止</button>';
    }
    // 每格独立的开/关入口：全屏或手机窄屏下工具栏可能被隐藏，
    // 必须保证画面本身能单独开、单独关，不依赖左侧树或刷新页面。
    var on = isPlaying(ch.id);
    html += '<button type="button" class="cell-close' + (on ? '' : ' play') +
      '" data-cell-' + (on ? 'close' : 'play') + '="' + ch.id + '" title="' +
      (on ? '关闭这一路画面（不停止录像）' : '开启这一路预览') + '" aria-label="' +
      (on ? '关闭这一路画面' : '开启这一路预览') + '">' +
      (on ? '✕' : '▶') + '</button>';
    html += '</div>';
    return html;
  }

  /** 初始化一个画面格子：播放/占位/按钮事件。renderLive 与局部刷新共用 */
  function initLiveCell(cell) {
    var grid = $('#liveGrid');
    var id = parseInt(cell.dataset.id, 10);
    if (!id) return;                 // 空槽：不绑播放器
    var ch = chById(id);
    var holder = $('.cell-media', cell);
    var stream = state.stream || 'main';
    var on = isPlaying(id);

    if (holder && ch && !on) {
      // 默认/关闭态：一个字节都不拉，录像与设备连接不受影响
      if (window.NVRPlayer) NVRPlayer.detachHolder(holder);
      holder.innerHTML = '<div class="cell-msg"><b>未开启预览</b>' +
        '<span>点击左侧通道，或右上角 ▶ 开启这一路</span></div>';
    } else if (holder && ch && !ch.online) {
      // 直接显示 MediaMTX 拉流失败的真实原因（states 轮询写入 CHANNELS[i].lastError）
      var why = ch.lastError ? ('拉流失败：' + ch.lastError) : '设备未连接或流媒体未就绪（暂无详细错误）';
      holder.innerHTML = '<div class="cell-msg"><b>无信号</b><span>' + esc(why) + '</span></div>';
    } else if (holder && ch && window.NVRPlayer) {
      var blocked = hevcBlocked(ch, stream);
      var tcSess = TC.live[ch.id + ':' + stream];
      if (blocked && tcSess && tcSess.hls) {
        // 已在转码：切宫格/布局后接着播同一个转码流，不重启进程
        NVRPlayer.attach(holder, ch, stream, tcSess.hls);
      } else if (blocked) {
        holder.innerHTML = codecMsgHtml(ch);
        $$('[data-hevc]', holder).forEach(function (b) {
          b.addEventListener('click', function (ev) {
            ev.stopPropagation();
            hevcAction(b.dataset.hevc, ch, holder, stream);
          });
        });
      } else NVRPlayer.attach(holder, ch, stream);
    }

    $$('[data-tc-stop]', cell).forEach(function (b) {
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        stopLiveTranscode(b.dataset.tcStop);
      });
    });
    $$('[data-cell-play]', cell).forEach(function (b) {
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        openPreview(parseInt(b.dataset.cellPlay, 10));
      });
    });
    $$('[data-cell-close]', cell).forEach(function (b) {
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        closePreview(parseInt(b.dataset.cellClose, 10));
      });
    });

    cell.addEventListener('click', function () {
      state.focusId = id;
      $$('.cell', grid).forEach(function (c) { c.classList.remove('selected'); });
      cell.classList.add('selected');
      $$('#liveTree .ch-item').forEach(function (x) {
        x.classList.toggle('active', parseInt(x.dataset.id, 10) === id);
      });
      // 声音跟着选中的画面走：开着声音时点哪一路，声音就换到哪一路
      if (window.NVRPlayer && NVRPlayer.soundOn()) NVRPlayer.setSound(true, id);
    });
    cell.addEventListener('dblclick', function () {
      state.focusId = id;
      if (window.NVRPlayer && NVRPlayer.soundOn()) NVRPlayer.setSound(true, id);
      // 双击单画面放大：把它排到第一位，layout=1 时显示的就是这一路
      var at = state.playing.indexOf(id);
      if (at > 0) { state.playing.splice(at, 1); state.playing.unshift(id); }
      else if (at < 0) { state.playing.unshift(id); }
      liveLayoutTouched = true;
      state.layout = 1;
      renderLayoutBtns();
      renderLive();
    });
  }

  function updateLiveMeta() {
    var online = CHANNELS.filter(function (c) { return c.online; }).length;
    var standby = CHANNELS.filter(function (c) { return c.standby; }).length;
    var meta = $('#liveMeta');
    if (meta) {
      meta.textContent = online + '/' + CHANNELS.length + ' 在线 · 预览 ' + playingCount() + ' 路' +
        (standby ? ' · ' + standby + ' 路待机' : '');
    }
  }

  /** 只重画一个格子（关闭/恢复、在线状态变化），不惊动其它正在播放的画面 */
  function updateLiveCell(id) {
    var cell = $('#liveGrid .cell[data-id="' + id + '"]');
    if (!cell) return;
    var holder = $('.cell-media', cell);
    if (holder && window.NVRPlayer) NVRPlayer.detachHolder(holder);
    var tmp = document.createElement('div');
    tmp.innerHTML = cellHTML(id);
    var fresh = tmp.firstElementChild;
    if (!fresh || !cell.parentNode) return;
    cell.parentNode.replaceChild(fresh, cell);
    initLiveCell(fresh);
  }

  /**
   * 宫格按 `state.playing` 的顺序填槽，没开启的通道就是空槽。
   * 逐格 diff 复用：只重建「通道 id 变了」的格子，点一路不会让其它路 detach 重连黑屏。
   */
  function renderLive() {
    var grid = $('#liveGrid');
    var n = state.layout * state.layout;
    grid.className = 'grid layout-' + n;

    var kids = function () { return Array.prototype.slice.call(grid.children); };

    for (var i = 0; i < n; i++) {
      var wantId = state.playing[i] || 0;
      var old = kids()[i];
      var curId = old ? parseInt(old.dataset.id || 0, 10) : 0;
      if (old && curId === wantId) {
        old.classList.toggle('selected', !!wantId && wantId === state.focusId);
        continue;
      }
      var tmp = document.createElement('div');
      tmp.innerHTML = cellHTML(wantId || null);
      var fresh = tmp.firstElementChild;
      if (!fresh) continue;
      if (old) {
        var h = $('.cell-media', old);
        if (h && window.NVRPlayer) NVRPlayer.detachHolder(h);
        grid.replaceChild(fresh, old);
      } else {
        grid.appendChild(fresh);
      }
      initLiveCell(fresh);
    }

    // 布局变小 / 关闭通道后多出来的格子要真删掉，否则 hls 仍会继续拉分片
    var extra = kids();
    for (var k = extra.length - 1; k >= n; k--) {
      var h2 = $('.cell-media', extra[k]);
      if (h2 && window.NVRPlayer) NVRPlayer.detachHolder(h2);
      grid.removeChild(extra[k]);
    }
    updateLiveMeta();
  }

  /* ---------- 按通道开/关预览 ---------- */

  /** 布局能装下当前预览路数即可，装不下就自动扩大宫格（最多十六画面） */
  function fitLayout() {
    var before = state.layout;
    while (state.playing.length > state.layout * state.layout && state.layout < 4) state.layout++;
    if (state.layout !== before) renderLayoutBtns();
  }

  /** 开启某一路预览（已在播则只聚焦） */
  function openPreview(id) {
    var ch = chById(id);
    if (!ch) return;
    state.focusId = id;
    var at = state.playing.indexOf(id);
    if (at < 0) state.playing.push(id);
    if (state.layout === 1) {
      // 单画面：把它挪到首位就等于「选中即显示」，既不扩宫格、也不关掉其它路
      var i = state.playing.indexOf(id);
      if (i > 0) { state.playing.splice(i, 1); state.playing.unshift(id); }
    } else {
      fitLayout();
    }
    renderLive();
    markTreePlaying();
  }

  /** 关闭某一路预览：释放播放器与该路转码会话，设备与录像都不受影响 */
  function closePreview(id) {
    var at = state.playing.indexOf(id);
    if (at < 0) return;
    state.playing.splice(at, 1);
    releaseLiveChannel(id);
    if (state.focusId === id) state.focusId = state.playing[0] || null;
    renderLive();
    markTreePlaying();
  }

  /** 释放一路的播放器与转码观看会话（不影响后端录像） */
  function releaseLiveChannel(id) {
    if (window.NVRPlayer) {
      var cell = $('#liveGrid .cell[data-id="' + id + '"]');
      var holder = cell ? $('.cell-media', cell) : null;
      if (holder) NVRPlayer.detachHolder(holder);
    }
    Object.keys(TC.live).forEach(function (k) {
      if (k.indexOf(id + ':') !== 0) return;
      var s = TC.live[k];
      if (s && s.key && s.viewerId) leaveViewer(s.key, s.viewerId);
      delete TC.live[k];
    });
  }

  function stopAllPreview() {
    state.playing.forEach(releaseLiveChannel);
    state.playing = [];
    state.focusId = null;
    renderLive();
    markTreePlaying();
  }

  /** 左侧树里给正在预览的通道加个标记，一眼看出哪几路在拉流；同时同步焦点高亮 */
  function markTreePlaying() {
    $$('#liveTree .ch-item').forEach(function (it) {
      var id = parseInt(it.dataset.id, 10);
      it.classList.toggle('playing', isPlaying(id));
      it.classList.toggle('active', id === state.focusId);
    });
  }

  /* ---------- 通道在线状态：轮询 + 局部刷新 ---------- */
  var statusInflight = false;
  var statusBurstUntil = 0;

  /**
   * 以前轮询只改 CHANNELS 里的数据、不重绘视图，导致「新增通道一直显示离线，
   * 必须刷新整页才变在线」。现在检测到状态变化时只重画受影响的格子/树/表格，
   * 不重建整个播放器池，避免每次状态抖动都让画面黑一下。
   */
  function applyLiveStatus(r) {
    var changed = [];
    // 引擎重启中（添加/编辑通道后 MediaMTX v1.21.3 无热 reload，必然整体重启进程），
    // live/status 会把所有通道报成离线 —— 这是几秒的瞬态。冻结前端状态等引擎恢复，
    // 别把本来好好的通道闪成「离线」；顶栏徽标此时会如实显示「流媒体未启动」。
    var engineDown = !!(r && r.engine && r.engine.running === false);
    ((r && r.items) || []).forEach(function (it) {
      if (engineDown) return;
      for (var i = 0; i < CHANNELS.length; i++) {
        var c = CHANNELS[i];
        if (c.id !== it.id) continue;
        var before = [c.online, c.subOnline, c.codec || '', c.lastError || ''].join('|');
        c.online = !!it.online;
        c.codec = it.codec || c.codec;
        // 回填编码时同步表格编码列（renderChannels 读的是 res，不是 codec），
        // 否则引擎恢复后在线回来了、编码列却永远停在「—」
        if (c.codec && c.res !== c.codec) c.res = c.codec;
        c.subCodec = it.subCodec || '';
        c.subOnline = !!it.subOnline;
        c.standby = !!it.standby;   // 主动停流（设备在线、只是没人看），不是离线
        c.lastError = it.lastError || '';
        // 实时码率每 3 秒就变，绝不能进下面的变化判定，否则每轮都要重建播放器
        c.bps = Number(it.bps) || 0;
        c.subBps = Number(it.subBps) || 0;
        var after = [c.online, c.subOnline, c.codec || '', c.lastError || ''].join('|');
        if (before !== after) changed.push(c.id);
        break;
      }
    });
    updateLiveMeta();
    paintCellStats();      // 码率一到就画，不等 1 秒定时器（后台标签页会被节流）
    if (!changed.length) return;

    var tree = $('#liveTree');
    if (tree) {
      tree.innerHTML = treeHTML(false);
      bindTree(tree, function (id) { openPreview(id); });
      markTreePlaying();
    }
    renderChannels();
    changed.forEach(function (id) { updateLiveCell(id); });
  }

  function syncLiveStatus() {
    if (statusInflight) return;
    statusInflight = true;
    return NVR.api('GET', '/api/live/status').then(applyLiveStatus)
      .catch(function () {})
      .then(function () { statusInflight = false; });
  }

  /** 新增/保存通道后引擎要几秒才把流拉起来，短时间内高频同步，无需刷新页面 */
  function burstStatusSync(ms) {
    statusBurstUntil = Date.now() + (ms || 30000);
    syncLiveStatus();
  }

  /**
   * 分辨率文字。通道的 ch.res 实际是「1920x1080 H.264」这种编码描述，
   * 第一列只该给分辨率，编码归码流设置管，别在同一个格子里重复两遍。
   * 优先用视频的真实解码尺寸，没解出来再从通道描述里抠。
   */
  function resLabel(ch, st) {
    if (st && st.width && st.height) return st.width + '×' + st.height;
    var m = /(\d{3,5})\s*[x×]\s*(\d{3,5})/.exec((ch && ch.res) || '');
    if (m) return m[1] + '×' + m[2];
    return (ch && ch.res) || '—';
  }

  var cellStatTimer = null;

  /**
   * 每秒刷新一次每格的码率 / 帧率，只改文字、绝不重建格子。
   *
   * 用户报「画面卡住」时，这两列能直接分出两种完全不同的故障：
   * 码率 0 → 数据根本没到（设备/链路问题）；码率有值但 fps 掉到 0 → 数据到了画面没动（解码/推流问题）。
   * 以前这两种情况都只表现为「黑屏」，只能去后端翻日志。
   */
  function paintCellStats() {
    if (state.page !== 'live') return;
    var grid = $('#liveGrid');
    if (!grid) return;
    $$('.cell[data-id]', grid).forEach(function (cell) {
        var id = parseInt(cell.dataset.id, 10);
        if (!id || !isPlaying(id)) return;
        var ch = chById(id);
        var foot = $('.osd-foot', cell);
        if (!ch || !foot) return;
        var holder = $('.cell-media', cell);
        var st = (holder && window.NVRPlayer && window.NVRPlayer.stats)
          ? window.NVRPlayer.stats(holder) : null;
        var resEl = $('.of-res', foot);
        var bpsEl = $('.of-bps', foot);
        var fpsEl = $('.of-fps', foot);
        if (resEl) resEl.innerHTML = '<i class="dot"></i>' + esc(resLabel(ch, st));
        if (bpsEl) bpsEl.textContent = fmtBps(ch.bps);
        if (fpsEl) {
          if (!st || st.fps === null) {
            fpsEl.textContent = '— fps';
          } else {
            var fps = Math.round(st.fps * 10) / 10;
            fpsEl.textContent = fps + ' fps';
            fpsEl.classList.toggle('warn', fps < 1);
            cell.classList.toggle('stalled', fps < 1);
          }
        }
    });
  }

  function startCellStats() {
    if (cellStatTimer) return;
    cellStatTimer = setInterval(paintCellStats, 1000);
  }

  /* ==================== 云台（PTZ） ==================== */
  function openPtzModal() {
    var ch = chById(state.focusId);
    if (!ch) { toast('请先在左侧选择一个通道'); return; }

    var body = '<div class="ptz-wrap">' +
      '<div class="ptz-pad" id="ptzPad">' +
      '<button data-dir="upleft" title="左上">&#8601;</button>' +
      '<button data-dir="up" title="上">&#8593;</button>' +
      '<button data-dir="upright" title="右上">&#8600;</button>' +
      '<button data-dir="left" title="左">&#8592;</button>' +
      '<button class="ptz-center" data-dir="stop" title="停止">停止</button>' +
      '<button data-dir="right" title="右">&#8594;</button>' +
      '<button data-dir="downleft" title="左下">&#8602;</button>' +
      '<button data-dir="down" title="下">&#8595;</button>' +
      '<button data-dir="downright" title="右下">&#8603;</button>' +
      '</div>' +
      '<div class="ptz-side">' +
      '<div class="ptz-zoom">' +
      '<button data-dir="zoomin">放大 +</button>' +
      '<button data-dir="zoomout">缩小 −</button>' +
      '</div>' +
      '<div class="ptz-row"><span>速度</span><input type="range" id="ptzSpeed" min="10" max="100" value="60">' +
      '<b id="ptzSpeedVal" style="width:44px;text-align:right">60%</b></div>' +
      '<div class="ptz-row ptz-row-presets"><span style="flex:none">预置位' +
      '<b class="ptz-count" id="ptzCount"></b></span>' +
      '<div class="ptz-presets" id="ptzPresets">读取中…</div>' +
      '<button class="ptz-savebtn" id="ptzSaveBtn" title="把当前镜头角度存到某个预置位">存点</button>' +
      '</div>' +
      '<div class="ptz-tip">按住方向键移动，松开即停。云台走 ONVIF 协议，' +
      '若提示不支持，请确认该通道是用 ONVIF 添加的、且在通道编辑里填了正确的 ONVIF 端口与账号密码。</div>' +
      '<div class="ptz-err" id="ptzErr"></div>' +
      '</div></div>';

    openModal('云台控制 · ' + esc(ch.name), body, '<button class="tb-btn" data-close>关闭</button>');

    var pad = $('#ptzPad');
    var errEl = $('#ptzErr');
    var speedEl = $('#ptzSpeed');
    var stopTimer = null;
    var unusable = false;
    var saveMode = false;   // 「存点」模式：这时点预置位槽位是保存当前位置，不是跳转

    speedEl.addEventListener('input', function () {
      $('#ptzSpeedVal').textContent = this.value + '%';
    });

    function setSaveMode(on) {
      saveMode = !!on;
      var b = $('#ptzSaveBtn');
      if (b) {
        b.classList.toggle('on', saveMode);
        b.textContent = saveMode ? '取消' : '存点';
      }
      var box = $('#ptzPresets');
      if (box) box.classList.toggle('saving', saveMode);
      errEl.textContent = saveMode ? '存点模式：点一个槽位，把镜头当前角度存进去' : '';
    }

    function send(act) {
      if (unusable) return;
      return NVR.api('POST', '/api/channels/' + ch.id + '/ptz', {
        action: act,
        speed: parseInt(speedEl.value, 10) / 100,
      }).catch(function (e) {
        errEl.textContent = e.message || '云台指令未执行';
      });
    }

    function stopNow() {
      clearTimeout(stopTimer);
      clearTimeout(safety);
      send('stop');
    }

    // 兜底：万一收不到 pointerup（切窗口、拔鼠标），8 秒后自动停，别让云台一直转
    var safety = null;

    $$('#ptzPad [data-dir], .ptz-zoom [data-dir]').forEach(function (b) {
      var dir = b.dataset.dir;
      if (dir === 'stop') {
        b.addEventListener('click', stopNow);
        return;
      }
      b.addEventListener('pointerdown', function (e) {
        e.preventDefault();
        errEl.textContent = '';
        send(dir);
        clearTimeout(safety);
        safety = setTimeout(stopNow, 8000);
      });
      // 松开后稍等一下再停：快速点一下也能挪一小步，长按则连续移动
      var end = function () { clearTimeout(stopTimer); stopTimer = setTimeout(stopNow, 130); };
      b.addEventListener('pointerup', end);
      b.addEventListener('pointerleave', end);
      b.addEventListener('pointercancel', end);
    });

    // 关闭弹窗时若还按着方向键，必须补一条 stop，否则云台会一直转
    $('#modalClose').addEventListener('click', stopNow, { once: true });

    function renderPresets(list) {
      var box = $('#ptzPresets');
      if (!box) return;
      var arr = list || [];
      // 归位放最前，固定不动；设备返回的槽位跟在后面
      var html = '<button data-preset="home" class="ptz-home" title="回到设备默认位置">归位</button>';
      html += arr.map(function (p) {
        var t = String(p.token);
        var name = String(p.name || '');
        // 名称缺失或等于序号 → 设备上没配置过的槽位，弱化显示，
        // 否则一屏全是没有意义的数字（这批相机一次返回 127 个）
        var auto = !name || name === t;
        return '<button data-preset="' + esc(t) + '"' + (auto ? ' class="auto"' : '') +
          ' title="预置位 ' + esc(t) + (auto ? '（设备未命名）' : '：' + esc(name)) + '">' +
          esc(auto ? t : name) + '</button>';
      }).join('');
      box.innerHTML = html;
      var cnt = $('#ptzCount');
      if (cnt) cnt.textContent = arr.length ? '共 ' + arr.length + ' 个' : '无';
      $$('button', box).forEach(function (b) {
        b.addEventListener('click', function () {
          var v = b.dataset.preset;
          errEl.textContent = '';

          // 存点模式：把镜头当前角度写进这个槽位（后端一直支持 setpreset，之前前端没接）
          if (saveMode && v !== 'home') {
            var nm = '';
            try {
              nm = window.prompt('把当前镜头角度存到预置位 ' + v + '，给它起个名字：', '预置位 ' + v) || '';
            } catch (_) { nm = ''; }
            if (!nm) { setSaveMode(false); return; }
            NVR.api('POST', '/api/channels/' + ch.id + '/ptz', {
              action: 'setpreset', preset: v, name: nm,
            }).then(function () {
              setSaveMode(false);
              errEl.textContent = '已保存：预置位 ' + v + ' · ' + nm;
              return NVR.api('GET', '/api/channels/' + ch.id + '/ptz');
            }).then(function (r2) {
              if (r2 && r2.available) renderPresets(r2.presets || []);
            }).catch(function (e) { errEl.textContent = e.message || '保存预置位失败'; });
            return;
          }

          NVR.api('POST', '/api/channels/' + ch.id + '/ptz', {
            action: v === 'home' ? 'home' : 'preset',
            preset: v,
            speed: parseInt(speedEl.value, 10) / 100,
          }).catch(function (e) { errEl.textContent = e.message || '切换预置位失败'; });
        });
      });
    }

    var saveBtnEl = $('#ptzSaveBtn');
    if (saveBtnEl) saveBtnEl.addEventListener('click', function () { setSaveMode(!saveMode); });

    renderPresets([]);
    $('#ptzPresets').textContent = '读取中…';
    NVR.api('GET', '/api/channels/' + ch.id + '/ptz').then(function (r) {
      if (!r.available) {
        unusable = true;
        $('#ptzPresets').textContent = '—';
        var c0 = $('#ptzCount'); if (c0) c0.textContent = '';
        if (saveBtnEl) saveBtnEl.disabled = true;
        errEl.textContent = '该通道云台不可用：' + (r.reason || '设备不支持或未配置 ONVIF');
        $$('#ptzPad [data-dir], .ptz-zoom [data-dir]').forEach(function (b) { b.disabled = true; });
        return;
      }
      renderPresets(r.presets || []);
    }).catch(function (e) {
      unusable = true;
      $('#ptzPresets').textContent = '—';
      var c1 = $('#ptzCount'); if (c1) c1.textContent = '';
      errEl.textContent = '读取云台能力失败：' + (e.message || '未知错误');
    });
  }

  /** 把「是否播放」同步给后端，让它立即停/起 ffmpeg（localStorage 只管前端渲染） */
  function syncPreviewBackend(playing) {
    NVR.api('POST', '/api/live/preview', { playing: !!playing }).catch(function () {});
  }

  function initLive() {
    // 每次进实况页都从「一路都不开」开始；顺手让后端把上次残留的按需拉流停掉
    state.playing = [];
    state.focusId = null;
    syncPreviewBackend(false);
    $('#liveTree').innerHTML = treeHTML(false);
    bindTree($('#liveTree'), function (id) {
      // 点左侧通道 = 选中并开启这一路（已开启则只聚焦，不会把它关掉）
      openPreview(id);
    });
    renderLayoutBtns();
    renderLive();
    startCellStats();

    $('#btnPlayAll').addEventListener('click', function () {
      var ids = CHANNELS.filter(function (c) { return c.online; })
        .map(function (c) { return c.id; }).slice(0, 16);
      if (!ids.length) { toast('当前没有在线通道，请先在「配置」里检查设备连接'); return; }
      state.playing = ids;
      if (!state.focusId) state.focusId = ids[0];
      fitLayout();
      renderLive();
      markTreePlaying();
      toast('已开启 ' + ids.length + ' 路预览');
    });
    $('#btnStopAll').addEventListener('click', function () {
      var n = state.playing.length;
      // 连转码观看会话一起释放，否则后端 ffmpeg 会继续跑到空闲超时
      Object.keys(TC.live).forEach(function (k) {
        var s = TC.live[k];
        if (s && s.key && s.viewerId) leaveViewer(s.key, s.viewerId);
      });
      TC.live = {};
      stopAllPreview();
      // 先销毁播放器，稍后再叫后端停流：避免 detach 时最后几个 HLS 分片请求
      // 又把刚停掉的 ffmpeg 按需拉起来。
      setTimeout(function () { syncPreviewBackend(false); }, 600);
      toast(n ? ('已关闭全部预览（' + n + ' 路，后端拉流已释放）') : '当前没有预览在播放');
    });

    var selStream = $('#selStream');
    if (selStream) {
      selStream.addEventListener('change', function () {
        state.stream = selStream.value === '子码流' ? 'sub' : 'main';
        renderLive();
      });
    }
    $('#btnSnapshot').addEventListener('click', function () {
      var ch = chById(state.focusId);
      if (!ch) { toast('请先选择通道'); return; }
      var cell = $('#liveGrid .cell[data-id="' + ch.id + '"]');
      var v = cell ? cell.querySelector('video') : null;
      if (!v || !v.videoWidth) { toast('当前画面尚未就绪，无法抓图'); return; }
      var c = document.createElement('canvas');
      c.width = v.videoWidth;
      c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      c.toBlob(function (blob) {
        if (!blob) { toast('抓图失败'); return; }
        var a = document.createElement('a');
        var url = URL.createObjectURL(blob);
        a.href = url;
        a.download = '通道' + pad2(ch.no || ch.id) + '_' + nowStr().replace(/[: ]/g, '-') + '.jpg';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
        toast('已保存抓图：' + ch.name);
      }, 'image/jpeg', 0.92);
    });
    $('#btnManualRec').addEventListener('click', function () {
      var btn = this;
      var ch = chById(state.focusId);
      if (!ch) { toast('请先选择通道'); return; }
      var next = !state.manualRec;
      NVR.api('POST', '/api/live/' + ch.id + '/record', { on: next }).then(function (r) {
        state.manualRec = next;
        btn.classList.toggle('on', next);
        toast(next ? ('已开始手动录像：' + ch.name) : '已停止手动录像');
        if (next && r && r.applied === false) toast('已记录意图，引擎未响应（可能未连接设备）');
      }).catch(function (e) {
        toast('操作失败：' + e.message);
      });
    });
    $('#btnPtz').addEventListener('click', openPtzModal);

    $('#btnSound').addEventListener('click', function () {
      // 声音按需开：默认全静音，点开只放一路（选中那路，没选就给第一路）。
      // 这一下点击同时充当浏览器要求的「用户手势」，解除静音才不会被自动播放策略拦。
      var on = !NVRPlayer.soundOn();
      NVRPlayer.setSound(on, state.focusId);
      this.classList.toggle('active', on);
      this.setAttribute('aria-pressed', on ? 'true' : 'false');
      this.title = on ? '关闭声音' : '开启声音（多画面时只放选中那一路）';
      if (on && !NVRPlayer.count()) toast('当前没有正在播放的画面，先点通道开启预览');
    });
    $('#btnFullscreen').addEventListener('click', function () {
      // 以前只把画面 grid 全屏，工具栏会一起消失，导致「全部停止 / 退出全屏」
      // 都点不到，画面关不掉。现在整个舞台（画面 + 工具栏）一起进全屏。
      var el = document.querySelector('#page-live .stage') || $('#liveGrid');
      if (!document.fullscreenElement) {
        if (el && el.requestFullscreen) {
          var p = el.requestFullscreen();
          if (p && p.catch) p.catch(function () { toast('浏览器拒绝了全屏请求'); });
        }
      } else if (document.exitFullscreen) {
        document.exitFullscreen();
      }
    });
    document.addEventListener('fullscreenchange', function () {
      var b = $('#btnFullscreen');
      if (b) b.textContent = document.fullscreenElement ? '退出全屏' : '全屏';
    });
    $('#btnExpandAll').addEventListener('click', function () {
      $$('#liveTree .tree-group').forEach(function (g) { g.classList.remove('collapsed'); });
      $$('#liveTree .tree-items').forEach(function (i) { i.classList.remove('hidden'); });
    });
    $('#btnCollapseAll').addEventListener('click', function () {
      $$('#liveTree .tree-group').forEach(function (g) { g.classList.add('collapsed'); });
      $$('#liveTree .tree-items').forEach(function (i) { i.classList.add('hidden'); });
    });
  }

  /* ==================== 回放 ==================== */
  var pbCache = {};
  var pbSegs = {};        // channelId -> 当天的分段（多通道同屏时每路各一份）
  var pbPlay = {};        // channelId -> { el, seg } 附加通道的播放器

  /**
   * 当前选中的回放通道（最多 4 路，第一个是主通道）。
   * 【0.3.26】默认空数组 —— 进回放页不再自动选中第一路、也不再自动拉流，
   * 用户点左侧哪一路才打开哪一路（与实况「默认不播」保持一致）。
   */
  function pbChs() {
    var arr = (state.pbChs || []).filter(function (id) { return !!chById(id); });
    return arr.slice(0, 4);
  }

  function segsOf(chId) {
    return pbSegs[chId] || [];
  }

  /** 从服务端加载某通道某天的录像段 */
  function loadSegments(chId, date, cb) {
    var key = chId + '|' + date;
    var hit = pbCache[key];
    if (hit && Date.now() - hit.at < 15000) {
      pbSegs[chId] = hit.items;
      if (chId === state.pbCh) state.segments = hit.items;
      if (cb) cb();
      return;
    }
    var dayStart = new Date(date + 'T00:00:00').getTime();
    pbSegs[chId] = [];
    if (chId === state.pbCh) state.segments = [];
    NVR.api('GET', '/api/playback/segments?channel=' + chId + '&date=' + date)
      .then(function (r) {
        var items = (r.items || []).map(function (s) {
          // 保留小数：短片段（几秒）在分钟粒度下取整会变成 0 长度
          var a = Math.max(0, (s.start - dayStart) / 60000);
          var b = Math.min(1440, (s.end - dayStart) / 60000);
          return {
            start: a, end: b,
            type: s.type === 'motion' ? 'motion' : 'timed',
            ts: s.start, raw: s.raw || '', file: s.file, name: s.name, duration: s.duration,
          };
        }).filter(function (s) { return s.end > s.start + 0.0002; });
        pbCache[key] = { at: Date.now(), items: items };
        pbSegs[chId] = items;
        if (chId === state.pbCh) state.segments = items;
        if (cb) cb();
      })
      .catch(function () {
        pbSegs[chId] = [];
        if (chId === state.pbCh) state.segments = [];
        if (cb) cb();
      });
  }

  /** 并行加载所有已选通道，全部就绪后再画时间轴 */
  function loadAllSegments(cb) {
    var ids = pbChs();
    var left = ids.length;
    if (!left) { if (cb) cb(); return; }
    ids.forEach(function (id) {
      loadSegments(id, dateStr(state.pbDate), function () {
        if (--left === 0 && cb) cb();
      });
    });
  }

  function segmentsOf() {
    return state.segments || [];
  }

  /** 时间轴上要显示的片段（按「类型」筛选） */
  function visibleSegs(list) {
    return (list || []).filter(function (s) {
      if (state.recordType === 'timed') return s.type === 'timed';
      if (state.recordType === 'motion') return s.type === 'motion';
      return true;
    });
  }

  /* ---------- 时间轴窗口（缩放） ----------
   * 24 小时全展开时 1 像素约 2 分钟，十几秒的短段连点都点不中；
   * 滚轮缩放后窗口内 1 像素可以细到几秒，配合「上一段 / 下一段」才真正好用。
   */
  var TL_MIN_SPAN = 4;               // 最小窗口：4 分钟
  var TL = { from: 0, to: 1440, busy: false };

  function tlSpan() { return TL.to - TL.from; }
  function tlFull() { return tlSpan() >= 1439.99; }
  function tlPct(m) { return (m - TL.from) / tlSpan() * 100; }
  function tlMinAt(pct) { return TL.from + pct * tlSpan(); }

  /** 设定窗口：跨度夹在 4 分钟 ~ 24 小时，并整体推回 0~1440 之内 */
  function tlSet(from, to) {
    var span = clamp(to - from, TL_MIN_SPAN, 1440);
    TL.from = clamp(from, 0, 1440 - span);
    TL.to = TL.from + span;
  }

  function tlReset() {
    TL.from = 0;
    TL.to = 1440;
    renderTimeline();
  }

  /** 以窗口内的相对位置为锚点缩放（ratio < 1 为放大） */
  function tlZoom(anchorPct, ratio) {
    var span = tlSpan();
    var next = clamp(span * ratio, TL_MIN_SPAN, 1440);
    if (Math.abs(next - span) < 0.001) return;
    var anchor = tlMinAt(anchorPct);
    tlSet(anchor - anchorPct * next, anchor - anchorPct * next + next);
    renderTimeline();
  }

  /** 播放头跑出窗口时把窗口跟着推过去，否则「画面在放、游标却看不见」 */
  function tlPanTo(m) {
    if (tlFull()) return false;
    if (m >= TL.from && m <= TL.to) return false;
    var span = tlSpan();
    tlSet(m - span / 2, m + span / 2);
    return true;
  }

  /**
   * 刻度粒度：全天保持「每小时一格」（和以前一样，用户已经习惯），
   * 放大后按窗口缩到 12~14 格，既不糊成一片也不至于只剩两三个刻度。
   */
  function tlTickStep() {
    var span = tlSpan();
    if (span >= 720) return 60;
    var cands = [1, 2, 5, 10, 15, 30, 60];
    for (var i = 0; i < cands.length; i++) {
      if (span / cands[i] <= 14) return cands[i];
    }
    return 60;
  }

  function tlHoursHTML() {
    var step = tlTickStep();
    var out = '';
    for (var m = Math.ceil(TL.from / step) * step; m <= TL.to + 1e-6; m += step) {
      var pct = tlPct(m);
      if (pct < -0.01 || pct > 100.01) continue;
      var label = (step >= 60 || m >= 1440)
        ? (m >= 1440 ? '24' : pad2(Math.floor(m / 60) % 24))
        : minToStr(m);
      out += '<span style="left:' + pct.toFixed(3) + '%">' + label + '</span>';
    }
    return out;
  }

  /* ---------- 时间轴上的事件标记 ---------- */
  var PB_EV = { key: '', at: 0, items: [] };

  function evMarksHTML(chId) {
    var out = '';
    for (var i = 0; i < PB_EV.items.length; i++) {
      var e = PB_EV.items[i];
      if (e.channelId !== chId) continue;
      if (e.min < TL.from || e.min > TL.to) continue;
      out += '<i class="tl-ev ' + e.type + '" style="left:' + tlPct(e.min).toFixed(3) +
        '%" data-ev-min="' + e.min.toFixed(3) + '" title="' + esc(e.title) + '"></i>';
    }
    return out;
  }

  /**
   * 按「当天 + 已选通道」取一天的事件，画成时间轴上的小三角。
   * 取不到就静默 —— 少一层标记不能影响回放本身。
   */
  function loadPbEvents() {
    var ids = pbChs();
    var key = dateStr(state.pbDate) + '|' + ids.join(',');
    if (!ids.length) {
      PB_EV = { key: key, at: Date.now(), items: [] };
      return;
    }
    if (PB_EV.key === key && Date.now() - PB_EV.at < 60000) return;

    var dayStart = new Date(dateStr(state.pbDate) + 'T00:00:00').getTime();
    NVR.api('GET', '/api/events?from=' + dayStart + '&to=' + (dayStart + 86399000) + '&limit=300')
      .then(function (r) {
        var items = [];
        (r.items || []).forEach(function (e) {
          if (ids.indexOf(e.channelId) < 0) return;
          var d = new Date(e.ts);
          items.push({
            channelId: e.channelId,
            type: e.type,
            min: clamp((e.ts - dayStart) / 60000, 0, 1440),
            title: pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ' ' +
              (e.label || evTypeLabel(e.type)) + (e.detail ? ' · ' + e.detail : ''),
          });
        });
        PB_EV = { key: key, at: Date.now(), items: items };
        renderTimeline();
      })
      .catch(function () {
        PB_EV = { key: key, at: Date.now(), items: [] };
      });
  }

  function renderTimeline() {
    $('#tlHours').innerHTML = tlHoursHTML();
    var range = $('#tlRange');
    if (range) {
      range.textContent = tlFull()
        ? '00:00 – 24:00'
        : (minToStr(TL.from) + ' – ' + (TL.to >= 1440 ? '24:00' : minToStr(Math.round(TL.to))));
    }

    var ids = pbChs();
    var host = $('#tlTracks');
    if (!ids.length) {
      host.className = 'tl-tracks';
      host.innerHTML = '<div class="tl-track" style="--tl-cells:24">' +
        '<div class="tl-empty">请选择左侧通道</div></div>';
      updateCursor();
      return;
    }

    var cells = clamp(Math.round(tlSpan() / tlTickStep()), 2, 48);
    host.className = 'tl-tracks' + (ids.length > 1 ? ' multi' : '');
    host.innerHTML = ids.map(function (id) {
      var ch = chById(id);
      var segs = visibleSegs(segsOf(id));
      var inner = '';
      segs.forEach(function (s) {
        if (s.end <= TL.from || s.start >= TL.to) return;   // 整段都在窗口外，不画
        var a = Math.max(s.start, TL.from);
        var b = Math.min(s.end, TL.to);
        var left = tlPct(a);
        var w = tlPct(b) - left;
        inner += '<div class="seg ' + s.type + '" title="' +
          minToStr(a) + ' - ' + minToStr(b) +
          '" style="left:' + left.toFixed(4) + '%;width:' + Math.max(w, 0.05).toFixed(4) + '%"></div>';
      });
      inner += evMarksHTML(id);
      if (!inner) {
        inner = '<div class="tl-empty">' +
          (segs.length ? '当前时间范围内没有录像' : '当日暂无录像') + '</div>';
      }
      var label = ch ? (pad2(ch.no || ch.id) + ' ' + esc(ch.name)) : '';
      return '<div class="tl-track' + (id === state.pbCh && ids.length > 1 ? ' active' : '') +
        '" data-ch="' + id + '" style="--tl-cells:' + cells + '" title="' + label + '">' +
        inner + '</div>';
    }).join('');

    updateCursor();
  }

  function updateCursor() {
    var cur = $('#tlCursor');
    if (cur) {
      // 缩放态下播放头跑出窗口时自动滚过去（只滚一次，避免和 renderTimeline 递归）
      if (!TL.busy && tlPanTo(state.pbMin)) {
        TL.busy = true;
        renderTimeline();
        TL.busy = false;
      }
      var out = state.pbMin < TL.from - 0.001 || state.pbMin > TL.to + 0.001;
      cur.style.display = out ? 'none' : '';
      cur.style.left = tlPct(state.pbMin).toFixed(4) + '%';
    }
    // 秒必须从 state.pbMin 的小数部分推导（录像时间内），不能取真实墙钟秒——
    // 倍速播放时 state.pbMin 按倍速推进，墙钟秒仍是 1x，会造成「分秒撕裂」，
    // 画面叠加时间与视频内 OSD / 时间轴游标速度对不上。
    var _mm = Math.floor(state.pbMin);
    var _ss = Math.floor((state.pbMin - _mm) * 60);
    var _hm = minToStr(state.pbMin) + ':' + pad2(_ss);
    $('#pbTime').textContent = _hm;
    $('#pbOsdTime').textContent = dateStr(state.pbDate) + ' ' + _hm;
    // 播放头顶部气泡：全展开时 1 分钟不到半个像素，只有数字能证明「确实动了一格」
    var bubble = $('#tlCurT');
    if (bubble) bubble.textContent = _hm;
  }

  function seekFromEvent(e) {
    var body = $('#tlBody');
    var rect = body.getBoundingClientRect();
    var x = (e.touches ? e.touches[0].clientX : e.clientX) - rect.left;
    var pct = clamp(x / rect.width, 0, 1);
    state.pbMin = clamp(tlMinAt(pct), 0, 1439.98);
    updateCursor();
    playAt(state.pbMin, state.pbPlaying);
  }

  /** 精确跳到某个时刻（分钟，可带小数）：先让窗口包含它，再按原播放状态播放
   *  opt.reload=true 时强制按落点重新取流（步进键用，见 stepBy） */
  function seekExact(min, opt) {
    state.pbMin = clamp(min, 0, 1439.98);
    if (tlPanTo(state.pbMin)) renderTimeline();
    updateCursor();
    playAt(state.pbMin, state.pbPlaying, !!(opt && opt.reload));
  }

  /* ---------- 按段跳转 ----------
   * 宇视回放条的两个核心按钮：在「有录像的区段」之间跳，自动跨过断档。
   * 我们的时间轴全展开时断档只有几像素，靠拖动根本落不进去。
   */
  function navSegs() {
    return visibleSegs(segsOf(state.pbCh));
  }

  function navIndexAt(min) {
    var list = navSegs();
    for (var i = 0; i < list.length; i++) {
      if (min >= list[i].start && min < list[i].end) return i;
    }
    return -1;
  }

  function gotoPrevSeg() {
    if (!pbChs().length) { toast('请先点左侧通道选择要看哪一路'); return; }
    var list = navSegs();
    if (!list.length) { toast('当日没有录像'); return; }
    var i = navIndexAt(state.pbMin);
    var target = null;
    if (i >= 0) {
      // 已经播到本段中段时先回本段开头，再按一次才去上一段
      target = (state.pbMin - list[i].start > 5 / 60) ? list[i] : (list[i - 1] || null);
    } else {
      for (var k = list.length - 1; k >= 0; k--) {
        if (list[k].end <= state.pbMin + 0.0001) { target = list[k]; break; }
      }
    }
    if (!target) { toast('已经是第一段'); return; }
    seekExact(target.start + 0.01);
    toast('上一段 · ' + minToStr(target.start));
  }

  function gotoNextSeg() {
    if (!pbChs().length) { toast('请先点左侧通道选择要看哪一路'); return; }
    var list = navSegs();
    if (!list.length) { toast('当日没有录像'); return; }
    var i = navIndexAt(state.pbMin);
    var target = null;
    if (i >= 0) {
      target = list[i + 1] || null;
    } else {
      for (var k = 0; k < list.length; k++) {
        if (list[k].start >= state.pbMin) { target = list[k]; break; }
      }
    }
    if (!target) {
      // 最后一段：停到本段末尾，别让画面继续滚进空档
      if (i >= 0) seekExact(Math.max(list[i].start, list[i].end - 0.02));
      toast('已经是最后一段');
      return;
    }
    seekExact(target.start + 0.01);
    toast('下一段 · ' + minToStr(target.start));
  }

  /**
   * 跳转落在断档时，按「方向」找该吸附的录像段。
   * 前进只看目标之后的段、后退只看目标之前的段，绝不会把「前进」吸回上一段末尾。
   * 原来的 nearestSegIn() 只比 |段起点 - 目标|，长片段刚过段尾时会被判成离得很远，
   * 按 › 反而倒退，看起来就像按钮坏了。
   */
  function stepSnapSeg(chId, min, dirSec) {
    var segs = visibleSegs(segsOf(chId));
    var pick = null, best = Infinity;
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i];
      var d;
      if (dirSec > 0) {
        if (s.end <= min) continue;           // 整段都在目标之前
        d = Math.max(0, s.start - min);       // 优先紧贴目标的段开头
      } else {
        if (s.start >= min) continue;         // 整段都在目标之后
        d = Math.max(0, min - s.end);         // 优先紧贴目标的段末尾
      }
      if (d < best) { best = d; pick = s; }
    }
    return pick;
  }

  /** 按粒度前后跳（对应工具条中间的 5 秒 / 1 分钟 …） */
  function stepBy(sec) {
    if (!pbChs().length) {
      // 0.3.26 起回放页默认不选通道（不拉流）。这时按 ‹ › 只有一闪而过的 toast，
      // 画面一片空白，用户会以为按钮坏了：把原因常驻到画面中央（选通道后自动被覆盖）。
      var hint = $('#pbEmpty');
      if (hint) {
        hint.style.display = 'grid';
        hint.textContent = '请先在左侧选择一路通道，再使用前后跳转';
      }
      toast('请先选择左侧通道，再使用前后跳转');
      return;
    }
    var target = clamp(state.pbMin + sec / 60, 0, 1439.98);
    var crossed = false;
    if (!findSegIn(state.pbCh, target)) {
      // 落在断档：吸附到前进/后退方向上最近的录像段，跨过空档但不反向跳
      var near = stepSnapSeg(state.pbCh, target, sec);
      if (!near) {
        // 以前会把游标丢进空档：时间数字变了、画面却纹丝不动，最像「用不了」。
        // 现在停在当前画面并明确说明原因。
        toast((sec > 0 ? '后面' : '前面') + '已没有录像，停在当前画面');
        return;
      }
      target = sec > 0 ? near.start + 0.01 : near.end - 0.02;
      crossed = true;
    }
    // 步进一律强制重新取流：5 秒正好等于 playAt 的微跳阈值，不能走缓冲内 seek
    seekExact(target, { reload: true });
    // 明确回执：H.265 转码回放每次跳转都要重启推流，几秒后才出画面，
    // 有了这条提示就知道这一下已经生效，不必反复点。
    var _mm = Math.floor(target);
    var _ss = pad2(Math.floor((target - _mm) * 60));
    toast((sec > 0 ? '前进 ' : '后退 ') + Math.abs(sec) + ' 秒' +
      (crossed ? ' · 已跨过无录像时段' : '') + ' → ' + minToStr(target) + ':' + _ss);
  }

  /** 逐帧前进：只对浏览器直接解码的 H.264 片段有效，转码流每次 seek 都要重启 ffmpeg */
  function stepFrame() {
    var v = pbVideoEl();
    if (!v || !pbChs().length) { toast('请先点左侧通道选择要看哪一路'); return; }
    if (TC.pb) { toast('转码播放不支持逐帧，H.264 录像才能逐帧'); return; }
    if (!pbSeg) { toast('当前没有正在播放的片段'); return; }
    if (state.pbPlaying) {
      state.pbPlaying = false;
      syncPlayButton(false);
    }
    try { v.pause(); } catch (e) {}
    // 这类网络摄像机默认 25fps；逐帧只用来找关键动作，不必精确到 40ms
    v.currentTime = Math.max(0, v.currentTime + 1 / 25);
    state.pbMin = pbSeg.start + pbFrom + v.currentTime / 60;
    updateCursor();
  }

  /**
   * 重画网格：第一路用主画面（支持 H.265 转码），其余每路一个独立 video。
   * 只选一路时跟以前完全一样，不会因为「支持多路」而改变单路体验。
   */
  function renderExtras() {
    var ids = pbChs();
    state.pbCh = ids[0] || 0;
    var surface = $('#pbSurface');
    var box = $('#pbExtras');
    var extras = ids.slice(1);

    surface.classList.toggle('multi', extras.length > 0);
    surface.classList.toggle('n2', extras.length === 1);

    // 清掉已经不存在的播放器，避免切通道后留下野 video 继续吃带宽
    Object.keys(pbPlay).forEach(function (id) {
      if (extras.indexOf(parseInt(id, 10)) < 0) {
        try { pbPlay[id].el.pause(); } catch (e) {}
        try { pbPlay[id].el.removeAttribute('src'); } catch (e) {}
        delete pbPlay[id];
      }
    });

    box.innerHTML = extras.map(function (id) {
      var ch = chById(id);
      return '<div class="pb-cell" data-ch="' + id + '">' +
        '<video playsinline preload="auto" muted></video>' +
        '<div class="cell-empty">正在定位…</div>' +
        '<div class="cell-name">' + esc(pad2(ch.no || ch.id) + ' · ' + ch.name) + '</div>' +
        '</div>';
    }).join('');

    // 3 路时第四格空着会像「画面没出来」，补一个占位提示；2 路走单行布局（n2），不补
    if (ids.length === 3) {
      box.insertAdjacentHTML('beforeend',
        '<div class="pb-cell blank"><div class="cell-empty">空位 · 还可再加一路</div></div>');
    }

    extras.forEach(function (id) {
      var cell = box.querySelector('.pb-cell[data-ch="' + id + '"]');
      if (!cell) return;
      var el = cell.querySelector('video');
      pbPlay[id] = { el: el, seg: null, cell: cell };
      el.addEventListener('ended', function () {
        var p = pbPlay[id];
        if (!p || !p.seg) return;
        var next = nextSegIn(id, p.seg);
        if (next && state.pbPlaying) playExtra(id, next.start, true);
      });
      el.addEventListener('error', function () {
        var p = pbPlay[id];
        if (p && p.cell) p.cell.querySelector('.cell-empty').textContent = '该片段无法读取';
      });
    });
  }

  function markPbTree() {
    var ids = pbChs();
    $$('#pbTree .ch-item').forEach(function (it) {
      var ord = ids.indexOf(parseInt(it.dataset.id, 10));
      it.classList.toggle('active', ord >= 0);
      // 顺序号 = 时间轴轨道顺序（第 1 个选中就是第 1 条轨道），多路同屏时靠它对齐
      if (ord >= 0) it.dataset.ord = String(ord + 1);
      else delete it.dataset.ord;
    });
  }

  /* ---------- 回放页标题行 / 当日概览 ---------- */

  /** 定位当前在看哪一路、什么编码。多路同屏时只报数量，不假装有单一主码流 */
  function renderPbHead() {
    var nameEl = $('#pbHeadName');
    if (!nameEl) return;
    var ids = pbChs();
    var ch = chById(state.pbCh);
    var noEl = $('#pbHeadNo');
    var codecEl = $('#pbHeadCodec');
    if (!ch) {
      nameEl.textContent = ids.length ? '多路同屏' : '未选择通道';
      if (noEl) noEl.textContent = '';
      if (codecEl) codecEl.textContent = '—';
      return;
    }
    nameEl.textContent = ch.name + (ids.length > 1 ? '（共 ' + ids.length + ' 路）' : '');
    if (noEl) noEl.textContent = 'CH' + pad2(ch.no || ch.id);
    if (codecEl) codecEl.textContent = (ch.codec || 'H.264') + ' 主码流';
  }

  /** 画面右下角技术读数：只有真实拿到视频尺寸才显示，不编造码率 */
  function updatePbSpec() {
    var el = $('#pbSpec');
    if (!el) return;
    var v = $('#pbVideo');
    if (!v || !v.videoWidth || !pbChs().length) {
      el.classList.remove('on');
      el.textContent = '';
      return;
    }
    var ch = chById(state.pbCh);
    var parts = [v.videoWidth + '×' + v.videoHeight];
    if (ch && ch.codec) parts.push(ch.codec);
    parts.push('主码流');
    el.textContent = parts.join('  ·  ');
    el.classList.add('on');
  }

  /** 桌面控制条与手机周日期条各有一个原生 date 输入，统一同步值（同一 state.pbDate） */
  function setPbDateInputs() {
    var v = dateStr(state.pbDate);
    ['#pbDate', '#pbDateDesktop'].forEach(function (s) {
      var el = $(s);
      if (el && el.value !== v) el.value = v;
    });
  }

  function renderPlayback() {
    var ids = pbChs();
    setPbDateInputs();
    renderWeekStrip();
    refreshCalendar();          // 月历按「通道 + 月份」缓存，同月不重复请求
    if (!ids.length) state.pbPlaying = false;
    stopPb();
    stopPbTranscode(true);   // 切换通道 / 日期时先回收上一路转码
    renderExtras();
    markPbTree();
    renderPbHead();
    syncPlayButton(state.pbPlaying);

    var ch = chById(state.pbCh);
    var tipEl = $('#pbCodecTip');
    if (tipEl) {
      if (hevcBlocked(ch)) {
        tipEl.hidden = false;
        renderPbTcTip();
      } else {
        tipEl.hidden = true;
      }
    }
    if (!ids.length) {
      // 未选通道：不加载任何录像、不启动任何播放器，时间轴也置空
      $('#pbEmpty').style.display = 'grid';
      $('#pbEmpty').textContent = '点左侧通道查看该路的回放';
      $('#pbBadge').style.display = 'none';
      $('#pbOsdName').textContent = '';
      setPbDateInputs();
      var m0 = $('#pbMeta');
      if (m0) m0.textContent = '未选择通道';
      // 游标停在「现在」，OSD 时间不会是上次留下的旧时刻
      if (dateStr(state.pbDate) === dateStr(new Date())) {
        var dn = new Date();
        state.pbMin = Math.min(1439.9, dn.getHours() * 60 + dn.getMinutes() + dn.getSeconds() / 60);
      }
      state.segments = [];
      renderTimeline();
      return;
    }

    $('#pbEmpty').style.display = 'none';
    $('#pbOsdName').textContent = ch ? ch.name : '';
    setPbDateInputs();

    renderTimeline();
    loadPbEvents();          // 时间轴上的事件标记（异步，取到后自己重画）
    loadAllSegments(function () {
      renderTimeline();
      var n = ids.reduce(function (sum, id) { return sum + segsOf(id).length; }, 0);
      var meta = $('#pbMeta');
      if (meta) meta.textContent = ids.length > 1
        ? (ids.length + ' 路 · ' + n + ' 个片段')
        : (n ? (n + ' 个录像片段') : '当日无录像');

      // 落在空档时吸附到离目标时刻最近的片段。
      // 以前是一律回到当天第一段：从 16:23 的事件跳过来会退到 13:00，离得越远越莫名其妙。
      if (!findSeg(state.pbMin)) {
        var near = nearestSegIn(state.pbCh, state.pbMin, 1440);
        if (near) {
          state.pbMin = near.start;
          updateCursor();
        }
      }
      // 用户主动点开的通道直接播；没有片段时 playAt 会给出「该时刻没有录像」提示
      playAt(state.pbMin, state.pbPlaying);
    });
  }

  /* ---------- 回放播放器 ---------- */
  var pbSeg = null;      // 当前正在播放的片段
  var pbFrom = 0;        // 当前流从分段内的第几分钟开始（服务端精确落点，0 = 段头）。
                         // 【0.3.42】引擎流官方不支持 Range（不可 seek），起播前靠前端
                         // currentTime 跳落点会被浏览器钳回 0 → 总是从段头播
                         // （选 1:34 落在 1:05）。改为把落点交给引擎 /get 的 start 参数，
                         // 由服务端精确拼流；此后流的时间轴 0 = 落点，位置数学都要算上 pbFrom。

  var PB_ICON_PLAY = '<svg width="14" height="14" viewBox="0 0 14 14"><path d="M3 2 L12 7 L3 12 Z" fill="currentColor"/></svg>';
  var PB_ICON_PAUSE = '<svg width="14" height="14" viewBox="0 0 14 14"><rect x="2" y="2" width="3.2" height="10" fill="currentColor"/><rect x="8.8" y="2" width="3.2" height="10" fill="currentColor"/></svg>';

  /** 播放/暂停按钮与角标一律由 state.pbPlaying 驱动，避免三处各写一遍图标 */
  function syncPlayButton(on) {
    var b = $('#btnPlay');
    if (b) {
      b.classList.toggle('on', !!on);
      b.innerHTML = on ? PB_ICON_PAUSE : PB_ICON_PLAY;
    }
    var badge = $('#pbBadge');
    if (badge) {
      var has = pbChs().length > 0;
      badge.style.display = has ? 'block' : 'none';
      badge.textContent = on ? '回放中' : '已暂停';
    }
    // 标题行状态徽标：画面里不再压红角标，状态搬到标题行，不挡画面
    var hs = $('#pbHeadState');
    if (hs) {
      var hasCh = pbChs().length > 0;
      hs.textContent = !hasCh ? '未开始' : (on ? '回放中' : '已暂停');
      hs.classList.toggle('on', hasCh && !!on);
    }
  }

  function pbVideoEl() { return $('#pbVideo'); }

  function findSegIn(chId, min) {
    var segs = segsOf(chId);
    for (var i = 0; i < segs.length; i++) {
      if (min >= segs[i].start && min < segs[i].end) return segs[i];
    }
    return null;
  }

  function findSeg(min) {
    return findSegIn(state.pbCh, min);
  }

  /**
   * 时间轴是 24 小时轴，1336px 宽时 1 像素约等于 1 分钟，
   * 点选根本没法正好落进 60 秒的分段里。落在空档时吸附到最近的录像段，
   * 比直接甩一句「该时刻没有录像」有用得多。
   */
  function nearestSegIn(chId, min, gapMin) {
    var segs = visibleSegs(segsOf(chId));
    var near = null, best = Infinity;
    for (var i = 0; i < segs.length; i++) {
      var d = Math.abs(segs[i].start - min);
      if (d < best) { best = d; near = segs[i]; }
    }
    return near && best <= (gapMin || 10) ? near : null;
  }

  function nextSegIn(chId, seg) {
    var segs = segsOf(chId);
    for (var i = 0; i < segs.length; i++) {
      if (segs[i].start === seg.start) return segs[i + 1] || null;
    }
    return null;
  }

  function segUrl(ch, seg, fromMin) {
    var q = '/api/playback/file?channel=' + ch.id;
    if (fromMin != null && fromMin > seg.start + 0.05) {
      // 服务端精确落点：把用户选的时刻直接交给引擎 /get（start 支持段内任意时刻，
      // 引擎只扫分片头跳过去，快且 CPU 便宜），duration 只取落点到段尾。
      // 引擎流不支持 Range，前端 seek 补不了落点，这是唯一可靠的定位方式。
      q += '&start=' + encodeURIComponent(new Date(seg.ts + (fromMin - seg.start) * 60000).toISOString());
      q += '&duration=' + Math.max(1, Math.round((seg.end - fromMin) * 60));
      q += '&t=' + Math.round((fromMin - seg.start) * 60);
    } else if (seg.raw) {
      q += '&start=' + encodeURIComponent(seg.raw);
      q += '&t=0';
    } else if (seg.ts) {
      q += '&ts=' + seg.ts;
      q += '&t=0';
    }
    if (seg.file) q += '&file=' + encodeURIComponent(seg.file);
    return q;
  }

  function stopPb(showHint) {
    var v = pbVideoEl();
    pbSeg = null;
    pbFrom = 0;
    if (v) {
      try { v.pause(); } catch (e) {}
      v.removeAttribute('src');
      try { v.load(); } catch (e) {}
      v.style.display = 'none';
    }
    var empty = $('#pbEmpty');
    if (empty && showHint) {
      empty.style.display = 'grid';
      empty.textContent = showHint;
    }
  }

  /* ---------- H.265 录像段的兼容回放 ---------- */
  function renderPbTcTip() {
    var el = $('#pbCodecTip');
    if (!el) return;
    if (TC.pb) {
      el.innerHTML = '<span>正在转码播放（H.264 兼容画面，实时速度；倍速与拖动会重新定位）。' +
        '转码只在观看时运行，播完本段自动续播下一段。</span>' +
        '<button type="button" class="tb-btn" data-pb-tc="stop">停止转码</button>';
    } else {
      el.innerHTML = '<span>' + esc(codecTip(chById(state.pbCh))) + '</span>' +
        '<button type="button" class="tb-btn primary" data-pb-tc="start">转码播放本段</button>' +
        '<button type="button" class="tb-btn" data-pb-tc="help">兼容指引</button>';
    }
  }

  function bindPbCodecTip() {
    var el = $('#pbCodecTip');
    if (!el || el.dataset.bound) return;
    el.dataset.bound = '1';
    el.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-pb-tc]') : null;
      if (!b) return;
      var kind = b.dataset.pbTc;
      if (kind === 'help') { hevcHelpModal(); return; }
      if (kind === 'stop') { stopPbTranscode(); return; }
      if (kind !== 'start') return;
      var seg = findSeg(state.pbMin) || (state.segments || [])[0];
      if (!seg) { toast('当前日期没有可播放的录像片段'); return; }
      startPbTranscode(seg, state.pbMin);
    });
  }

  function startPbTranscode(seg, atMin) {
    var ch = chById(state.pbCh);
    if (!ch || !seg) return;
    if (!seg.file && !seg.name) { toast('该片段没有本地录像文件，无法转码'); return; }
    var from = typeof atMin === 'number' ? atMin : state.pbMin;
    var seek = Math.max(0, Math.round((from - seg.start) * 60));
    var file = seg.file || seg.name;

    var viewerId = newViewerId();
    NVR.api('POST', '/api/transcode/start', {
      channelId: ch.id, kind: 'playback', stream: 'main', file: file, seek: seek,
      viewerId: viewerId
    }).then(function (r) {
      if (TC.hls) { try { TC.hls.destroy(); } catch (e) {} TC.hls = null; }
      clearInterval(TC.pbTimer);
      var vid = r.viewerId || viewerId;
      TC.pb = { key: r.key, hls: r.hls, seg: seg, seek: seek, file: file, viewerId: vid };
      startHeartbeat(r.key, vid, function () {
        toast('回放转码会话已超时回收，请重新点「转码播放本段」');
        stopPbTranscode(true);
      });

      var v = pbVideoEl();
      if (v) {
        try { v.pause(); } catch (e) {}
        v.removeAttribute('src');
        v.style.display = 'none';
      }
      var empty = $('#pbEmpty');
      if (empty) empty.style.display = 'none';
      var tv = $('#pbTcVideo');
      if (tv) tv.style.display = 'block';

      if (window.Hls && Hls.isSupported() && tv) {
        var h = new Hls({
          lowLatencyMode: true, liveSyncDurationCount: 2,
          maxBufferLength: 6, manifestLoadingTimeOut: 12000,
        });
        h.on(Hls.Events.MANIFEST_PARSED, function () {
          // 转码流同样是 AAC 音轨，跟着回放声音状态走
          tv.muted = !state.pbSound;
          var p = tv.play();
          if (p && p.catch) p.catch(function () { pbPlayBlocked(tv); });
        });
        h.on(Hls.Events.ERROR, function (evt, d) {
          if (d && d.fatal) toast('转码画面中断，可点「转码播放本段」重试');
        });
        h.loadSource(r.hls);
        h.attachMedia(tv);
        TC.hls = h;
      } else {
        toast('浏览器不支持 HLS 播放，请使用 Chrome / Edge');
      }
      renderPbTcTip();
      startPbTcTimer(seg, from);
    }).catch(function (e) {
      toast('转码启动失败：' + e.message);
    });
  }

  function startPbTcTimer(seg, from) {
    clearInterval(TC.pbTimer);
    var wall = Date.now();
    TC.pbTimer = setInterval(function () {
      if (!TC.pb) return;
      // HLS 是实时流，游标按真实时间推进；转码模式下倍速不生效
      var m = from + (Date.now() - wall) / 60000;
      if (m >= seg.end) {
        var next = nextSegOf(seg);
        if (next) {
          state.pbMin = next.start;
          updateCursor();
          startPbTranscode(next, next.start);
        } else {
          stopPbTranscode();
        }
        return;
      }
      state.pbMin = m;
      updateCursor();
    }, 1000);
  }

  function stopPbTranscode(silent) {
    var had = !!TC.pb;
    clearInterval(TC.pbTimer);
    TC.pbTimer = null;
    if (TC.hls) { try { TC.hls.destroy(); } catch (e) {} TC.hls = null; }
    var tv = $('#pbTcVideo');
    if (tv) {
      try { tv.pause(); } catch (e) {}
      tv.removeAttribute('src');
      try { tv.load(); } catch (e) {}
      tv.style.display = 'none';
    }
    if (had && TC.pb && TC.pb.key) {
      leaveViewer(TC.pb.key, TC.pb.viewerId);
    }
    TC.pb = null;
    if (!silent) renderPbTcTip();
  }

  function nextSegOf(seg) {
    return nextSegIn(state.pbCh, seg);
  }

  /** 附加通道播放：只做「定位到同一时刻」，编解码交给浏览器 */
  function playExtra(id, min, autoplay) {
    var p = pbPlay[id];
    var ch = chById(id);
    if (!p || !ch) return;
    var seg = findSegIn(id, min);
    if (!seg) {
      var near = nearestSegIn(id, min, 10);
      if (near) { seg = near; min = near.start; }
    }
    var empty = p.cell && p.cell.querySelector('.cell-empty');

    if (!seg) {
      if (p.seg) {
        try { p.el.pause(); } catch (e) {}
        p.el.removeAttribute('src');
        try { p.el.load(); } catch (e) {}
        p.seg = null;
      }
      if (empty) { empty.style.display = 'grid'; empty.textContent = '该时刻没有录像'; }
      return;
    }
    if (empty) empty.style.display = 'none';

    var sameStream = p.seg && p.seg.start === seg.start && p.seg.ts === seg.ts;
    var curMin = sameStream ? seg.start + (p.from || 0) + p.el.currentTime / 60 : -1;
    if (sameStream && min - curMin <= 5 / 60) {
      // 同段回退/小步：缓冲内直接 seek
      var off = Math.max(0, (min - seg.start - (p.from || 0)) * 60);
      if (Math.abs(p.el.currentTime - off) > 1.5) p.el.currentTime = off;
    } else {
      // 新段/向前大步：服务端精确落点
      p.seg = seg;
      p.from = Math.max(0, min - seg.start);
      p.el.src = segUrl(ch, seg, min);
    }
    p.el.playbackRate = state.speed || 1;
    if (autoplay) { var pr = p.el.play(); if (pr && pr.catch) pr.catch(function () {}); }
    else { try { p.el.pause(); } catch (e) {} }
  }

  /** 多路同屏时校正漂移，避免几分钟后几路画面差出十几秒 */
  function syncExtras() {
    if (!state.pbPlaying) return;
    pbChs().slice(1).forEach(function (id) {
      var p = pbPlay[id];
      if (!p || !p.seg || p.el.readyState < 2) return;
      var want = Math.max(0, (state.pbMin - p.seg.start - (p.from || 0)) * 60);
      if (Math.abs(p.el.currentTime - want) > 2.5) {
        try { p.el.currentTime = want; } catch (e) {}
      }
    });
  }

  /* ---------- 回放声音 ----------
   * 录像自 0.3.49 起音轨统一转成 AAC，浏览器能直接解，"恒静音"的前提已不存在。
   * 默认开声：点播放键本身就是用户手势，浏览器会放行。
   * 若脚本自己续播导致被拦，退回静音并说清楚，不让人对着哑巴播放器猜。 */
  function setPbMuteUI(on) {
    var b = $('#pbMute');
    if (b) {
      b.classList.toggle('on', !!on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.title = on ? '声音：开启（点击静音）' : '声音：关闭（点击开启）';
    }
    var t = $('#pbMuteTxt');
    if (t) t.textContent = on ? '有声' : '静音';
  }

  function savePbSound() {
    try { localStorage.setItem('nvr.pbSound', state.pbSound ? '1' : '0'); } catch (e) {}
  }

  function pbPlayBlocked(v) {
    if (!state.pbSound) return;
    state.pbSound = false;
    savePbSound();
    setPbMuteUI(false);
    if (v) {
      v.muted = true;
      var p = v.play();
      if (p && p.catch) p.catch(function () {});
    }
    toast('浏览器拦截了有声播放，已先静音；点标题栏的音箱图标可重新开启');
  }

  function playAt(min, autoplay, forceReload) {
    var v = pbVideoEl();
    var ch = chById(state.pbCh);
    var empty = $('#pbEmpty');
    if (!v || !ch) return;
    // 每次落点都按当前声音状态对齐，避免"开了声音但换段后又哑了"
    v.muted = !state.pbSound;

    var seg = findSeg(min);
    if (!seg) {
      var near = nearestSegIn(state.pbCh, min, 10);
      if (near) {
        seg = near;
        min = near.start;
        state.pbMin = near.start;
        updateCursor();
      }
    }
    if (!seg) {
      stopPb((state.segments || []).length ? '该时刻没有录像' : '当日暂无录像');
    } else if (TC.pb) {
      // 转码模式下拖动时间轴 / 切换片段：重新推流并带上新的定位
      startPbTranscode(seg, min);
    } else if (!forceReload && pbSeg && pbSeg.ts === seg.ts && pbSeg.start === seg.start &&
               Math.abs(min - (pbSeg.start + pbFrom + v.currentTime / 60)) <= 5 / 60) {
      // 同一段内的微跳（|前后差| ≤5 秒）：缓冲里已有数据，直接 seek 秒到，不用重新取流。
      // 【0.3.74】‹ › 步进传 forceReload=true 跳过本分支：5 秒粒度正好等于这里的阈值，
      // 走缓冲 seek 时转码 fMP4 流跳不到未缓冲区域，画面纹丝不动（其他粒度都 >5 秒，
      // 本来就走下面重新取流，所以用户看到「只有 5 秒不行」）。步进一律服务端精确落点。
      // 【0.3.64】这里原来是单向 `min - 当前 <= 5秒`，没有下界 —— 回退任意大步
      // （负数）都会误入本分支，对引擎拼的 fMP4 流做往回 seek。该流不支持回退到
      // 未缓冲区域，浏览器会把 currentTime 钳到别处 → 表现为「点一个时间段选不中、
      // 画面跳到别的时间点」。改成 Math.abs 双向限制：只有真正的小步才走缓冲 seek，
      // 回退大步 / 前进大步都走下面的服务端精确落点重新取流。
      var off = Math.max(0, (min - pbSeg.start - pbFrom) * 60);
      if (Math.abs(v.currentTime - off) > 1.5) v.currentTime = Math.max(0, off);
      if (autoplay) { var p = v.play(); if (p && p.catch) p.catch(function () { pbPlayBlocked(v); }); }
    } else {
      // 新分段 / 向前大步跳：让引擎从落点精确开始推流（时间轴 0 = 落点，无需前端 seek）
      pbSeg = seg;
      pbFrom = Math.max(0, min - seg.start);
      if (empty) empty.style.display = 'none';
      v.style.display = 'block';
      v.src = segUrl(ch, seg, min);
      v.playbackRate = state.speed || 1;
      if (autoplay) { var p2 = v.play(); if (p2 && p2.catch) p2.catch(function () { pbPlayBlocked(v); }); }
    }

    // 附加通道跟着主通道走
    pbChs().slice(1).forEach(function (id) { playExtra(id, min, autoplay); });
  }

  function bindPbVideo() {
    var v = pbVideoEl();
    if (!v) return;

    /* 高倍速解码跟不上时，浏览器既不抛 error 也不触发 ended，只是让
       currentTime 停住 —— 旧版本没有任何反馈，看起来就是「播放器死了」。
       这里独立盯着播放位置：连续 PB_STALL_SEC 秒不动就说明原因，只提示、
       不自动降速，降不降由人决定。 */
    var lastPos = -1, lastMoveAt = Date.now(), lastWarnAt = 0;
    setInterval(function () {
      // 转码模式由 hls.js 自己报错；没在播 / 没选段都不算停滞
      if (!state.pbPlaying || !pbSeg || TC.pb || v.paused) { lastMoveAt = Date.now(); return; }
      var pos = v.currentTime;
      if (pos !== lastPos) { lastPos = pos; lastMoveAt = Date.now(); return; }
      if (Date.now() - lastMoveAt < PB_STALL_SEC * 1000) return;
      if (Date.now() - lastWarnAt < PB_STALL_COOLDOWN) return;
      lastWarnAt = Date.now();
      toast(state.speed >= PB_SPEED_WARN
        ? '倍速 ' + state.speed + '× 画面停滞：本机解码跟不上原始码流，建议降到 2×'
        : '回放取流停滞：正在等待 NAS 返回录像，可稍后重试');
    }, 1000);

    v.addEventListener('timeupdate', function () {
      if (!pbSeg) return;
      lastPos = v.currentTime;
      lastMoveAt = Date.now();
      state.pbMin = pbSeg.start + pbFrom + v.currentTime / 60;
      updateCursor();
      syncExtras();
    });

    v.addEventListener('ended', function () {
      if (!pbSeg) return;
      var next = nextSegOf(pbSeg);
      if (next && state.pbPlaying) {
        playAt(next.start, true);
      } else {
        state.pbPlaying = false;
        syncPlayButton(false);
      }
    });

    v.addEventListener('error', function () {
      if (!pbSeg) return;
      var empty = $('#pbEmpty');
      if (empty) {
        empty.style.display = 'grid';
        empty.textContent = '该片段无法读取（文件可能已被清理）';
      }
      v.style.display = 'none';
    });
  }

  function dtLocal(ts) {
    var d = new Date(ts);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  /**
   * 按时间裁剪下载。
   * 后端会用 ffmpeg 无重编码切开（跨段自动拼接），前端这里只负责收集起止时间。
   */
  function openClipModal() {
    var ch = chById(state.pbCh);
    if (!ch) { toast('请先选择回放通道'); return; }
    var ids = pbChs();
    if (ids.length > 1) toast('裁剪按主通道「' + (ch.name || '') + '」导出，可先在左侧只选一路');

    var segs = segsOf(ch.id);
    if (!segs.length) { toast('当日没有可导出的录像'); return; }

    var dayStart = new Date(dateStr(state.pbDate) + 'T00:00:00').getTime();
    var first = segs[0];
    var last = segs[segs.length - 1];
    var cur = findSeg(state.pbMin) || first;
    var at = dayStart + Math.round(Math.max(cur.start, Math.min(state.pbMin, cur.end)) * 60000);
    // 默认 5 分钟，但不超出当前片段
    var maxMin = Math.max(1, Math.round(cur.end - cur.start));
    var defMin = Math.min(5, maxMin);

    var body = '<div class="form-grid">' +
      '<label>通道</label><div>' + esc(pad2(ch.no || ch.id) + ' · ' + ch.name) + '</div>' +
      '<label>开始时间</label><div><input type="datetime-local" id="clipStart" step="1" value="' +
        dtLocal(at) + '"></div>' +
      '<label>时长</label><div><input type="number" id="clipLen" min="1" max="60" value="' +
        defMin + '" style="width:90px"> 分钟</div>' +
      '</div>' +
      '<div class="modal-note">当日可导出范围：' +
        minToStr(Math.floor(first.start)) + ' 至 ' + minToStr(Math.ceil(last.end)) +
        '。跨段会自动拼接，产物为标准 mp4，画质无损。</div>' +
      '<div class="modal-note" id="clipErr" style="color:#f08a8d"></div>';

    openModal('裁剪下载', body,
      '<button class="tb-btn" data-close>取消</button>' +
      '<button class="tb-btn primary" id="clipGo">开始下载</button>');

    $('#clipGo').addEventListener('click', function () {
      var s = $('#clipStart').value;
      var mins = parseFloat($('#clipLen').value);
      var err = $('#clipErr');
      err.textContent = '';
      if (!s) { err.textContent = '请选择开始时间'; return; }
      if (!Number.isFinite(mins) || mins <= 0) { err.textContent = '时长需大于 0'; return; }
      if (mins > 60) { err.textContent = '单次最多导出 60 分钟，请分次导出'; return; }
      var t = new Date(s).getTime();
      if (!Number.isFinite(t)) { err.textContent = '时间格式不正确'; return; }
      if (t < dayStart || t > dayStart + 86400000) {
        err.textContent = '开始时间需在 ' + dateStr(state.pbDate) + ' 当天';
        return;
      }

      var btn = this;
      btn.disabled = true;
      btn.textContent = '生成中…';
      var url = '/api/playback/clip?channel=' + ch.id + '&start=' + t +
        '&duration=' + Math.round(mins * 60);
      // 后端 ffmpeg 剪切要跑几秒，期间无数据流：卡片先显示「生成中」，
      // 服务器开始出流后自动转成百分比进度，完成后浏览器保存
      var name = '通道' + pad2(ch.no || ch.id) + '_' + dateStr(state.pbDate) + '_' +
        minToStr(Math.floor((t - dayStart) / 60000)).replace(':', '') + '.mp4';
      var dl = startDownload(url, name, '服务器生成中，文件较大时要等几秒…');
      dl.done.then(function () {
        btn.disabled = false;
        btn.textContent = '开始下载';
      });
    });
  }

  /**
   * 回放树：默认不选中任何通道。
   *   单击某路      → 只回放这一路（自动替换当前选择），再点它一次 = 关闭回到「未选择」
   *   Ctrl/⌘+单击  → 追加 / 移除同屏（最多 4 路），保留多路对比能力
   * 第一个选中的是主通道，转码与时间轴以它为准。
   */
  function bindPbTree(root) {
    $$('.tree-group', root).forEach(function (g) {
      g.addEventListener('click', function () {
        var items = $('[data-items="' + g.dataset.group + '"]', root);
        g.classList.toggle('collapsed');
        if (items) items.classList.toggle('hidden');
      });
    });
    $$('.ch-item', root).forEach(function (it) {
      it.addEventListener('click', function (e) {
        var id = parseInt(it.dataset.id, 10);
        var ids = pbChs().slice();
        var at = ids.indexOf(id);
        var multi = e.ctrlKey || e.metaKey || e.shiftKey || e.altKey;
        if (multi) {
          if (at >= 0) ids.splice(at, 1);
          else {
            if (ids.length >= 4) { toast('最多同时回放 4 路'); return; }
            ids.push(id);
          }
        } else {
          // 只选中它；它本来就是唯一选中项时，这一下就是「关掉」
          ids = (at >= 0 && ids.length === 1) ? [] : [id];
        }
        var wasEmpty = pbChs().length === 0;
        state.pbChs = ids;
        state.pbCh = ids[0] || 0;
        state.pbPlaying = ids.length > 0;
        // 刚打开第一路时，游标落在「现在」而不是上次留下的旧时刻
        if (wasEmpty && ids.length && dateStr(state.pbDate) === dateStr(new Date())) {
          var d0 = new Date();
          state.pbMin = Math.min(1439.9, d0.getHours() * 60 + d0.getMinutes() + d0.getSeconds() / 60);
          updateCursor();
        }
        revealInRow(it);
        renderPlayback();
      });
      // 行内开关：直接把这一路加入 / 移出回放选择（点一下即可开/关，不必再进画面找按钮）
      var tg = $('.ch-toggle', it);
      if (tg) tg.addEventListener('click', function (e) {
        e.stopPropagation();
        var id = parseInt(tg.dataset.treeToggle, 10);
        var ids = pbChs().slice();
        var at = ids.indexOf(id);
        if (at >= 0) ids.splice(at, 1);
        else {
          if (ids.length >= 4) { toast('最多同时回放 4 路'); return; }
          ids.push(id);
        }
        var wasEmpty = ids.length === 1 && at < 0;
        state.pbChs = ids;
        state.pbCh = ids[0] || 0;
        state.pbPlaying = ids.length > 0;
        if (wasEmpty && dateStr(state.pbDate) === dateStr(new Date())) {
          var d0 = new Date();
          state.pbMin = Math.min(1439.9, d0.getHours() * 60 + d0.getMinutes() + d0.getSeconds() / 60);
          updateCursor();
        }
        revealInRow(it);
        renderPlayback();
        markPbTree();
      });
    });
  }

  function initPlayback() {
    // 【0.3.26】进回放页默认没有任何通道：不选、不拉流、时间轴置空
    state.pbChs = [];
    state.pbCh = 0;
    state.pbPlaying = false;
    $('#pbTree').innerHTML = treeHTML(true);
    markPbTree();
    bindPbTree($('#pbTree'));

    /* 全屏：以前回放页只有 F 键能触发（且没有任何提示），等于藏起来了。
     * 现在补上标题行右侧的按钮 + 双击画面两种入口；全屏目标是整个 .stage，
     * 控制条与时间轴一起进去 —— 只放画面的话全屏后就拖不了时间轴、也点不到退出。
     */
    var pbStage = document.querySelector('#page-playback .stage');
    function pbToggleFs() {
      if (!document.fullscreenElement) {
        var el = pbStage || $('#pbSurface');
        if (el && el.requestFullscreen) {
          var p = el.requestFullscreen();
          if (p && p.catch) p.catch(function () { toast('浏览器拒绝了全屏请求'); });
        }
      } else if (document.exitFullscreen) {
        document.exitFullscreen();
      }
    }
    var pbFsBtn = $('#pbFs');
    if (pbFsBtn) pbFsBtn.addEventListener('click', pbToggleFs);
    var pbViewerEl = document.querySelector('#page-playback .pb-viewer');
    if (pbViewerEl) {
      pbViewerEl.addEventListener('dblclick', function (e) {
        // 双击落在按钮/下拉/输入框上时不抢事件
        if (e.target && e.target.closest && e.target.closest('button,select,input,a,label')) return;
        pbToggleFs();
      });
    }
    document.addEventListener('fullscreenchange', function () {
      var b = $('#pbFs');
      if (!b) return;
      var on = !!document.fullscreenElement;
      b.classList.toggle('on', on);
      b.title = on ? '退出全屏（Esc）' : '全屏（F 或双击画面）';
      b.setAttribute('aria-label', on ? '退出全屏' : '全屏');
    });

    // 通道多起来靠搜索，不靠肉眼滚列表；无结果时直接在列表里说清楚
    var pbSearchEl = $('#pbSearch');
    if (pbSearchEl) {
      pbSearchEl.addEventListener('input', function () {
        var q = this.value.trim().toLowerCase();
        var host = $('#pbTree');
        var shown = 0;
        $$('#pbTree .ch-item').forEach(function (it) {
          var nm = it.querySelector('.ch-name');
          var no = it.querySelector('.ch-no');
          var hit = !q
            || (nm && nm.textContent.toLowerCase().indexOf(q) >= 0)
            || (no && no.textContent.indexOf(q) >= 0);
          it.style.display = hit ? '' : 'none';
          if (hit) shown++;
        });
        var tip = host.querySelector('.pb-search-none');
        if (q && !shown) {
          if (!tip) {
            tip = document.createElement('div');
            tip.className = 'pb-search-none';
            tip.style.cssText = 'padding:12px 14px;font-size:12px;color:#5c6b7d';
            host.appendChild(tip);
          }
          tip.textContent = '没有匹配「' + q + '」的通道';
        } else if (tip) {
          tip.parentNode.removeChild(tip);
        }
      });
    }

    // 分辨率只有真正解出第一帧才知道，取到才显示读数，没有就不显示
    ['#pbVideo', '#pbTcVideo'].forEach(function (sel) {
      var v = $(sel);
      if (!v) return;
      v.addEventListener('loadedmetadata', updatePbSpec);
      v.addEventListener('playing', updatePbSpec);
    });

    // 多路同屏时的漂移校正（主画面 timeupdate 里也会做一次，这里兜住「视频卡住」的情况）
    setInterval(syncExtras, 3000);

    // Pointer Events 同时覆盖鼠标 / 触摸 / 触控笔；setPointerCapture 保证拖出容器仍可定位。
    // 容器 touch-action:pan-y（见 mobile-portrait.css），纵向滚页交给浏览器，横向拖动定位归我们。
    $('#tlBody').addEventListener('pointerdown', function (e) {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      var body = this;
      try { if (body.setPointerCapture) body.setPointerCapture(e.pointerId); } catch (err) {}
      seekFromEvent(e);
      var move = function (ev) { seekFromEvent(ev); };
      var up = function () {
        body.removeEventListener('pointermove', move);
        body.removeEventListener('pointerup', up);
        body.removeEventListener('pointercancel', up);
      };
      body.addEventListener('pointermove', move);
      body.addEventListener('pointerup', up);
      body.addEventListener('pointercancel', up);
    });

    // 事件标记：点一下精确跳到事发时刻。必须拦掉 pointerdown，否则会被当成「空白区拖动定位」，
    // 全天尺度下 7 像素的标记会偏出十几分钟。
    $('#tlTracks').addEventListener('pointerdown', function (e) {
      var mark = e.target && e.target.closest ? e.target.closest('.tl-ev') : null;
      if (!mark) return;
      e.preventDefault();
      e.stopPropagation();
      if (!state.pbPlaying) {
        state.pbPlaying = true;
        syncPlayButton(true);
      }
      seekExact(parseFloat(mark.dataset.evMin));
    });

    // 滚轮缩放：以鼠标位置为锚点，缩放后指针下还是同一个时刻，不会「一滚就跑到别处」
    $('#timeline').addEventListener('wheel', function (e) {
      if (!pbChs().length) return;
      e.preventDefault();
      var rect = $('#tlBody').getBoundingClientRect();
      var pct = clamp((e.clientX - rect.left) / rect.width, 0, 1);
      tlZoom(pct, e.deltaY > 0 ? 2 : 0.5);
    }, { passive: false });

    $('#tlIn').addEventListener('click', function () { tlZoom(0.5, 0.5); });
    $('#tlOut').addEventListener('click', function () { tlZoom(0.5, 2); });
    $('#tlReset').addEventListener('click', function () {
      if (tlFull()) { toast('已经是全天视图'); return; }
      tlReset();
      toast('已切回全天视图');
    });

    $('#btnPrevSeg').addEventListener('click', gotoPrevSeg);
    $('#btnNextSeg').addEventListener('click', gotoNextSeg);
    $('#btnStepBack').addEventListener('click', function () { stepBy(-state.step); });
    $('#btnStepFwd').addEventListener('click', function () { stepBy(state.step); });
    $('#btnFrame').addEventListener('click', stepFrame);
    $('#selStep').addEventListener('change', function () {
      state.step = parseInt(this.value, 10) || 5;
    });
    state.step = parseInt($('#selStep').value, 10) || 5;

    $('#btnPlay').addEventListener('click', function () {
      if (!pbChs().length) { toast('请先点左侧通道选择要看哪一路'); return; }
      state.pbPlaying = !state.pbPlaying;
      syncPlayButton(state.pbPlaying);

      var v = pbVideoEl();
      if (state.pbPlaying) {
        // 这一下点击就是用户手势：先按偏好解除静音再播，浏览器才会放行声音
        if (v) v.muted = !state.pbSound;
        playAt(state.pbMin, true);
      } else {
        if (v) { try { v.pause(); } catch (e) {} }
        pbChs().slice(1).forEach(function (id) {
          var p = pbPlay[id];
          if (p) { try { p.el.pause(); } catch (e) {} }
        });
      }
    });

    // 标题栏的音箱键：切换回放声音。默认就有声，这个键是给人「临时静音」用的，
    // 也照顾那些一进来就嫌吵的人 —— 选择会被记住。
    (function () {
      var b = $('#pbMute');
      if (!b) return;
      setPbMuteUI(state.pbSound);
      b.addEventListener('click', function () {
        state.pbSound = !state.pbSound;
        savePbSound();
        setPbMuteUI(state.pbSound);
        var v = pbVideoEl();
        if (v) {
          v.muted = !state.pbSound;
          if (state.pbSound) {
            var p = v.play();
            if (p && p.catch) p.catch(function () {});
          }
        }
        // 多路同屏只让主画面出声：几路同时响会互相盖住，听不出是哪一路
        pbChs().slice(1).forEach(function (id) {
          var x = pbPlay[id];
          if (x) { try { x.el.muted = true; } catch (e) {} }
        });
      });
    })();

    $('#selSpeed').addEventListener('change', function () {
      state.speed = clamp(parseInt(this.value, 10) || 1, 1, PB_SPEED_MAX);
      this.value = String(state.speed);
      var v = pbVideoEl();
      if (v) {
        v.playbackRate = state.speed;
        // 高倍速 stall 过一次后浏览器可能留在 paused：切回低倍速要主动恢复，
        // 否则「已经不卡了却还是不动」，只能重新点播放键才活过来。
        if (state.pbPlaying && !TC.pb && v.paused) {
          var pr = v.play(); if (pr && pr.catch) pr.catch(function () {});
        }
      }
      pbChs().slice(1).forEach(function (id) {
        var p = pbPlay[id];
        if (p) { try { p.el.playbackRate = state.speed; } catch (e) {} }
      });
      // 转码模式是实时 HLS，倍速恒 1×，别给假回执
      if (TC.pb) { toast('转码播放为实时流，倍速不生效（恒 1×）'); return; }
      toast(state.speed >= PB_SPEED_WARN
        ? '倍速 ' + state.speed + '×：原始码流按 ' + state.speed + ' 倍速解码，卡住请降到 2×'
        : '倍速 ' + state.speed + '×');
    });

    $('#selRecordType').addEventListener('change', function () {
      state.recordType = this.value;
      renderTimeline();
    });

    $('#btnPrevDay').addEventListener('click', function () {
      state.pbDate = new Date(state.pbDate.getTime() - 86400000);
      renderPlayback();
      toast('切换到 ' + dateStr(state.pbDate));
    });
    $('#btnNextDay').addEventListener('click', function () {
      state.pbDate = new Date(state.pbDate.getTime() + 86400000);
      renderPlayback();
      toast('切换到 ' + dateStr(state.pbDate));
    });
    ['#pbDateDesktop', '#pbDate'].forEach(function (sel) {
      var input = $(sel);
      if (input) input.addEventListener('change', function () {
        if (!this.value) return;
        var p = this.value.split('-');
        state.pbDate = new Date(parseInt(p[0], 10), parseInt(p[1], 10) - 1, parseInt(p[2], 10));
        renderPlayback();
      });
    });
    $('#btnBackup').addEventListener('click', function () {
      var ch = chById(state.pbCh);
      var seg = findSeg(state.pbMin);
      if (!ch || !seg) { toast('该时刻没有录像片段'); return; }
      startDownload(segUrl(ch, seg) + '&download=1',
        '通道' + pad2(ch.no || ch.id) + '_' + (seg.name || seg.file || 'clip') + '.mp4',
        '正在下载录像…');
    });

    $('#btnClip').addEventListener('click', openClipModal);

    bindPbVideo();
  }

  /* ==================== 事件中心 ==================== */
  var EV = { at: 0, loading: false, items: [], total: 0, seenTs: 0, newCount: 0, bubble: null };

  /** 事件查询串：轮询只取 1 条用于判断有没有新事件，不重绘整表 */
  function evQuery(limit) {
    var hours = parseInt($('#evRange').value, 10) || 24;
    var q = '?from=' + (Date.now() - hours * 3600000) + '&to=' + Date.now() + '&limit=' + limit;
    var type = $('#evType').value;
    var ch = $('#evChannel').value;
    if (type) q += '&type=' + encodeURIComponent(type);
    if (ch) q += '&channel=' + encodeURIComponent(ch);
    return q;
  }

  function evTypeLabel(t) {
    return ({ motion: '移动侦测', offline: '通道离线', online: '通道恢复', stall: '录像停滞', disk: '存储告警', 'ip-follow': 'IP 自动跟随', archive: '归档告警' })[t] || t;
  }

  function fillEvChannels() {
    var sel = $('#evChannel');
    if (!sel) return;
    var cur = sel.value;
    sel.innerHTML = '<option value="">全部通道</option>' + CHANNELS.map(function (c) {
      return '<option value="' + c.id + '">' + esc(pad2(c.no || c.id) + ' · ' + c.name) + '</option>';
    }).join('');
    if (cur) sel.value = cur;
  }

  function renderEvSummary(s) {
    var c = (s && s.counts) || {};
    var cards = [
      { k: 'motion', t: '移动侦测' },
      { k: 'offline', t: '通道离线' },
      { k: 'online', t: '通道恢复' },
      { k: 'stall', t: '录像停滞' },
      { k: 'disk', t: '存储告警' },
      { k: 'ip-follow', t: 'IP 自动跟随' },
      { k: 'archive', t: '归档告警' },
    ];
    $('#evSummary').innerHTML = cards.map(function (x) {
      return '<div class="ev-card ' + x.k + '"><b>' + (c[x.k] || 0) + '</b><span>' +
        x.t + '（近 ' + ((s && s.hours) || 24) + ' 小时）</span></div>';
    }).join('');
  }

  function renderEvents(list) {
    var tb = $('#evBody');
    if (!tb) return;
    if (!list.length) {
      tb.innerHTML = '<tr class="ev-empty-row"><td colspan="5">当前条件下没有事件。' +
        '若希望有移动侦测事件，请在「配置 → 通道管理」里为通道开启移动侦测。</td></tr>';
      return;
    }
    tb.innerHTML = list.map(function (e) {
      var d = new Date(e.ts);
      var ch = e.channelName
        ? (pad2(e.channelIdx || 0) + ' ' + esc(e.channelName))
        : '<span style="color:var(--txt-3)">系统</span>';
      var canJump = !!e.channelId;
      return '<tr>' +
        // 日期与时刻拆成两个 span：手机上折成两行，列宽能压掉一半
        '<td class="ev-row-time"><span class="d">' + dateStr(d) + '</span> ' +
          '<span class="t">' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + '</span></td>' +
        '<td><span class="ev-type ' + e.type + '">' + esc(e.label || evTypeLabel(e.type)) + '</span></td>' +
        '<td>' + ch + '</td>' +
        '<td class="ev-row-detail">' + esc(e.detail || '') + '</td>' +
        '<td>' + (canJump
          ? '<span class="row-act"><button data-jump="' + e.ts + '" data-ch="' + e.channelId + '">看回放</button></span>'
          : '<span style="color:var(--txt-3)">—</span>') + '</td>' +
        '</tr>';
    }).join('');

    $$('[data-jump]', tb).forEach(function (b) {
      b.addEventListener('click', function () {
        jumpToEvent(parseInt(b.dataset.jump, 10), parseInt(b.dataset.ch, 10));
      });
    });
  }

  /** 从事件跳到回放：定位到当时那一刻 */
  function jumpToEvent(ts, channelId) {
    var d = new Date(ts);
    if (chById(channelId)) {
      state.pbCh = channelId;
      state.pbChs = [channelId];
    }
    state.pbDate = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    state.pbPlaying = true;   // 从事件点进来就是要看那一刻，直接播
    var dayStart = state.pbDate.getTime();
    state.pbMin = clamp((ts - dayStart) / 60000, 0, 1439.9);
    switchPage('playback');
    toast('已定位到 ' + dateStr(state.pbDate) + ' ' + minToStr(Math.floor(state.pbMin)));
  }

  function loadEvents() {
    if (EV.loading) return;
    EV.loading = true;
    var hours = parseInt($('#evRange').value, 10) || 24;
    var q = evQuery(200);

    Promise.all([
      NVR.api('GET', '/api/events' + q),
      NVR.api('GET', '/api/events/summary?hours=' + hours).catch(function () { return null; }),
    ]).then(function (res) {
      var r = res[0] || {};
      EV.items = r.items || [];
      EV.at = Date.now();
      EV.total = typeof r.total === 'number' ? r.total : EV.items.length;
      EV.seenTs = EV.items.length ? (new Date(EV.items[0].ts).getTime() || 0) : 0;
      EV.newCount = 0;
      if (EV.bubble) EV.bubble.hidden = true;
      renderEvents(EV.items);
      renderEvSummary(res[1] || { hours: hours, counts: {} });
      var meta = $('#evMeta');
      if (meta) meta.textContent = r.total > EV.items.length
        ? (EV.items.length + ' / ' + r.total + ' 条')
        : (EV.items.length + ' 条');
    }).catch(function (e) {
      renderEvents([]);
      toast('读取事件失败：' + (e.message || '未知错误'));
    }).then(function () {
      EV.loading = false;
    });
  }

  function initEvents() {
    fillEvChannels();
    ['#evType', '#evChannel', '#evRange'].forEach(function (s) {
      var el = $(s);
      if (el) el.addEventListener('change', loadEvents);
    });
    $('#btnEvRefresh').addEventListener('click', loadEvents);
    $('#btnEvClear').addEventListener('click', function () {
      confirmModal('清空事件记录',
        '将删除全部事件记录（不影响录像文件）。清空后列表会变空，此操作不可撤销。',
        function () {
          NVR.api('DELETE', '/api/events').then(function (r) {
            toast('已清空 ' + (r.deleted || 0) + ' 条事件');
            loadEvents();
          }).catch(function (e) {
            toast('清空失败：' + (e.message || '仅管理员可操作'));
          });
        });
    });
    // 顶部「有新事件」气泡：轻查询只取 1 条，不再整表重绘；用户点了才 loadEvents()
    var stage = document.querySelector('.ev-stage');
    if (stage) {
      var bubble = document.createElement('button');
      bubble.type = 'button';
      bubble.className = 'ev-new-bubble';
      bubble.hidden = true;
      bubble.addEventListener('click', function () { loadEvents(); });
      stage.appendChild(bubble);
      EV.bubble = bubble;
    }
    setInterval(function () {
      if (state.page !== 'events' || document.hidden || EV.loading || !EV.at) return;
      if (Date.now() - EV.at < 15000) return;
      NVR.api('GET', '/api/events' + evQuery(1)).then(function (r) {
        var total = typeof r.total === 'number' ? r.total : null;
        var items = r.items || [];
        var newest = items.length ? (new Date(items[0].ts).getTime() || 0) : 0;
        var hasNew = total !== null ? total > EV.total : (EV.seenTs > 0 && newest > EV.seenTs);
        if (!hasNew || !EV.bubble) return;
        EV.newCount = total !== null ? Math.max(1, total - EV.total) : 1;
        EV.bubble.textContent = '有 ' + EV.newCount + ' 条新事件，点击刷新';
        EV.bubble.hidden = false;
      }).catch(function () {});
    }, 5000);
  }

  /* ==================== 配置：通道 ==================== */
  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // 不支持 navigator.clipboard 时的回退（如 http 页面 / 旧内核）
  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); document.body.removeChild(ta);
    } catch (_) {}
  }

  var RECORD_LABEL = { off: '不录像', timed: '定时', motion: '事件', both: '定时+事件' };

  function nextFreeNo() {
    var used = {};
    CHANNELS.forEach(function (c) { used[c.no] = 1; });
    var i = 1;
    while (used[i]) i++;
    return i;
  }

  /** 通道数据变化后，刷新实况树/宫格与配置页表格 */
  function refreshChannelViews() {
    // 通道被删掉后，预览集合里不能留幽灵 id，否则宫格里会出现「通道已失效」
    if (state.playing.length) {
      state.playing = state.playing.filter(function (id) { return !!chById(id); });
    }
    if (state.focusId && !chById(state.focusId)) {
      state.focusId = state.playing[0] || null;
    }
    var tree = $('#liveTree');
    if (tree) {
      tree.innerHTML = treeHTML(false);
      revealInRow($('#liveTree .ch-item.active'));
      bindTree(tree, function (id) { openPreview(id); });
      markTreePlaying();
    }
    // 回放树与事件页的通道下拉也要跟着变，否则删掉通道后还能选到它
    var ptree = $('#pbTree');
    if (ptree) {
      var keep = pbChs().filter(function (id) { return !!chById(id); });
      ptree.innerHTML = treeHTML(true);
      bindPbTree(ptree);
      // 不再默认选中第一路：删通道后剩下的选择保持原样，没有选择就继续空着
      state.pbChs = keep.slice(0, 4);
      state.pbCh = state.pbChs[0] || 0;
      markPbTree();
    }
    fillEvChannels();
    syncSchChannelOptions();
    renderLive();
    markTreePlaying();
    renderChannels();
  }

  function renderChannels() {
    var tb = $('#chTable tbody');
    if (!tb) return;
    if (!CHANNELS.length) {
      tb.innerHTML = '<tr class="empty-row"><td colspan="8">尚未添加通道，点击右上角「+ 添加通道」开始接入摄像机</td></tr>';
      return;
    }
    tb.innerHTML = CHANNELS.map(function (c) {
      var why = c.lastError || '设备未响应（可在「编辑」弹窗里点「离线诊断」查看原因）';
      var st = c.online
        ? '<span class="st on"><i></i>在线</span>'
        : '<span class="st off" title="' + esc(why) + '"><i></i>离线</span>';
      var rec = c.enabled ? (RECORD_LABEL[c.recordMode] || c.recordMode) : '已停用';
      return '<tr>' +
        '<td class="no">' + pad2(c.no || c.id) + '</td>' +
        '<td>' + esc(c.name) + '</td>' +
        '<td class="no">' + esc(c.ip || '—') + '</td>' +
        '<td><span class="tag blue">' + esc(String(c.proto || 'rtsp').toUpperCase()) + '</span></td>' +
        '<td class="no">' + esc(c.res || '—') + '</td>' +
        '<td class="no">' + esc(rec) + '</td>' +
        '<td>' + st + '</td>' +
        '<td><span class="row-act">' +
        '<button data-edit="' + c.id + '">编辑</button>' +
        '<button data-enc="' + c.id + '">编码</button>' +
        '<button data-img="' + c.id + '">画质</button>' +
        '<button data-net="' + c.id + '">网络</button>' +
        '<button data-sync="' + c.id + '">校时</button>' +
        '<button class="del" data-del="' + c.id + '">删除</button>' +
        '</span></td>' +
        '</tr>';
    }).join('');

    $$('[data-edit]', tb).forEach(function (el) {
      el.addEventListener('click', function () {
        openChannelModal(chById(parseInt(el.dataset.edit, 10)));
      });
    });
    $$('[data-enc]', tb).forEach(function (el) {
      el.addEventListener('click', function () {
        openEncoderModal(chById(parseInt(el.dataset.enc, 10)));
      });
    });
    $$('[data-img]', tb).forEach(function (el) {
      el.addEventListener('click', function () {
        openImagingModal(chById(parseInt(el.dataset.img, 10)));
      });
    });
    $$('[data-net]', tb).forEach(function (el) {
      el.addEventListener('click', function () {
        openNetworkModal(chById(parseInt(el.dataset.net, 10)));
      });
    });
    $$('[data-sync]', tb).forEach(function (el) {
      el.addEventListener('click', function () {
        openTimeModal(chById(parseInt(el.dataset.sync, 10)));
      });
    });
    $$('[data-del]', tb).forEach(function (el) {
      el.addEventListener('click', function () {
        var ch = chById(parseInt(el.dataset.del, 10));
        if (!ch) return;
        confirmModal('删除通道',
          '确定删除通道「' + esc(ch.name) + '」？删除后该通道停止录像与预览，已有录像文件保留在磁盘。',
          function () {
            NVR.api('DELETE', '/api/channels/' + ch.id)
              .then(function () { return NVR.loadChannels(); })
              .then(function () { refreshChannelViews(); toast('已删除通道「' + ch.name + '」'); })
              .catch(function (e) { toast('删除失败：' + e.message); });
          });
      });
    });
  }

  /* ==================== 设备校时 ==================== */

  /**
   * 摄像机时间跑偏的三个连带后果：录像文件名时间戳错位、ONVIF 认证被判过期、
   * 画面 OSD 与服务器差几分钟。所以入口放在通道列表的「校时」上，
   * 先展示三方时间（摄像机 / 服务器 / 相差），用户确认后才写。
   */
  function fmtHms(iso) {
    var d = new Date(iso);
    if (!d || isNaN(d.getTime())) return '—';
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function skewDesc(sec) {
    if (sec === null || sec === undefined) return '未知';
    var a = Math.abs(Math.round(sec));
    if (a <= 2) return '基本一致';
    var body = a >= 3600
      ? (Math.floor(a / 3600) + ' 小时 ' + Math.floor((a % 3600) / 60) + ' 分')
      : (a >= 60 ? (Math.floor(a / 60) + ' 分 ' + (a % 60) + ' 秒') : (a + ' 秒'));
    return (sec > 0 ? '摄像机快 ' : '摄像机慢 ') + body;
  }

  function openTimeModal(ch) {
    if (!ch) return;
    var body = '<div class="ts-wrap">' +
      '<div class="ts-row"><span>摄像机</span><b id="tsDev">读取中…</b></div>' +
      '<div class="ts-row"><span>本机服务器</span><b id="tsSrv">读取中…</b></div>' +
      '<div class="ts-row"><span>相差</span><b id="tsSkew">—</b></div>' +
      '</div>' +
      '<p class="ts-note" id="tsNote">正在读取设备时间…</p>';
    openModal('校准时间 · ' + esc(ch.name), body,
      '<button class="tb-btn" data-close>关闭</button>' +
      '<button class="tb-btn primary" id="tsApply">立即校准</button>');

    var devEl = $('#tsDev'), srvEl = $('#tsSrv'), skewEl = $('#tsSkew');
    var noteEl = $('#tsNote'), btn = $('#tsApply');

    function load() {
      devEl.textContent = '读取中…';
      srvEl.textContent = '读取中…';
      skewEl.textContent = '—';
      skewEl.className = '';
      NVR.api('GET', '/api/channels/' + ch.id + '/time').then(function (r) {
        devEl.textContent = fmtHms(r.device);
        srvEl.textContent = fmtHms(r.server);
        skewEl.textContent = skewDesc(r.skewSec);
        skewEl.className = Math.abs(r.skewSec) > 60 ? 'warn' : (Math.abs(r.skewSec) <= 2 ? 'ok' : '');
        noteEl.textContent = (r.tz ? '设备时区 ' + r.tz + ' · ' : '') +
          '校准会把摄像机时间写成与本机一致。若该设备只接受 NTP，会提示失败。';
        if (Math.abs(r.skewSec) <= 2) {
          btn.textContent = '时间已一致';
          btn.disabled = true;
        } else {
          btn.textContent = '立即校准';
          btn.disabled = false;
        }
      }).catch(function (e) {
        devEl.textContent = '读取失败';
        srvEl.textContent = '—';
        skewEl.textContent = e.message || '设备无响应';
        skewEl.className = 'warn';
        noteEl.textContent = '读不到设备时间：可能是该通道没有 ONVIF 地址、账号密码不对，或设备不支持 ONVIF 校时。';
        btn.textContent = '重试';
        btn.disabled = false;
      });
    }

    btn.addEventListener('click', function () {
      if (btn.disabled) return;
      btn.disabled = true;
      btn.textContent = '正在校准…';
      NVR.api('POST', '/api/channels/' + ch.id + '/time', { mode: 'server' }).then(function (r) {
        if (r.applied) {
          skewEl.textContent = '已校准';
          skewEl.className = 'ok';
          devEl.textContent = fmtHms(new Date().toISOString());
          noteEl.textContent = '摄像机时间已与本机一致（回读偏差 ' +
            (r.afterSkewSec === null ? '未知' : r.afterSkewSec + ' 秒') + '）。';
          btn.textContent = '已完成';
          toast('已校准：' + skewDesc(r.beforeSkewSec) + ' → 一致');
        } else {
          skewEl.textContent = '未生效';
          skewEl.className = 'warn';
          noteEl.textContent = r.message || '设备收下指令但没有生效。';
          btn.textContent = '重试';
          btn.disabled = false;
          toast(r.message || '设备未接受校时');
        }
      }).catch(function (e) {
        btn.textContent = '重试';
        btn.disabled = false;
        noteEl.textContent = '校时失败：' + (e.message || '设备无响应');
        toast('校时失败：' + (e.message || '设备无响应'));
      });
    });

    load();
  }

  /* ============ 摄像机图像设置（分辨率 / 码率 / 帧率 / I 帧间隔） ============ */

  /**
   * 这里是**改摄像机自己的编码器**，不是改 NVR 的显示效果。
   *
   * 三个必须遵守的点：
   *  1. 可选分辨率由设备决定（`GetVideoEncoderConfigurationOptions` 读回来），
   *     绝不能写死一个下拉框 —— 这台只有 1440P/1296P/1080P/360P，没有 720P。
   *  2. H.264 与 H.265 各有自己的档位表，只能用当前编码那一节。
   *  3. 改分辨率会让摄像机重启编码器，这一路必然断几秒，必须提前讲清楚。
   */
  function openEncoderModal(ch) {
    if (!ch) return;
    var st = { items: [], options: null, pick: null, encoding: '', wantEnc: '' };

    var body = '<div id="encBody"><p class="ts-note">正在读取摄像机编码配置…</p></div>' +
      '<div class="enc-warn" id="encWarn" hidden></div>';
    openModal('编码配置 · ' + esc(ch.name), body,
      '<button class="tb-btn" data-close>关闭</button>' +
      '<button class="tb-btn primary" id="encApply" disabled>应用</button>');

    var wrap = $('#encBody');
    var warn = $('#encWarn');
    var btn = $('#encApply');

    function setWarn(text, kind) {
      if (!text) { warn.hidden = true; warn.textContent = ''; return; }
      warn.hidden = false;
      warn.textContent = text;
      warn.className = 'enc-warn' + (kind === 'ok' ? ' ok' : '');
    }

    function optBlock() {
      if (!st.options) return null;
      var by = st.options.byEncoding || {};
      var b = by[st.wantEnc || st.encoding];
      // 能力表只报一种编码时（赛达只报 H.264），按实际流编码 H.265 查不到档位——
      // 退回任意一组，总比让分辨率/帧率变成纯只读强（档位仅供参考，以写入回读为准）。
      if (!b) { var ks = Object.keys(by); if (ks.length) b = by[ks[0]]; }
      return b || null;
    }

    function clampN(v, r, def) {
      if (!r || !Number.isFinite(r.min) || !Number.isFinite(r.max)) return v || def || 0;
      if (!Number.isFinite(v)) return def || r.min;
      return Math.min(r.max, Math.max(r.min, v));
    }

    function row(label, inner, hint) {
      return '<div class="enc-row"><span>' + label + '</span>' +
        '<b>' + inner + (hint ? '<em>' + hint + '</em>' : '') + '</b></div>';
    }

    function render() {
      var cur = st.pick;
      if (!cur) return;
      var ob = optBlock();
      var switching = !!(st.wantEnc && cur.encoding && st.wantEnc !== cur.encoding);
      var html = '';

      // 有多组编码配置时（主码流 / 子码流），先选要调哪一组，再看它的当前值
      var mains = st.items.filter(function (i) { return i.role !== 'other' || st.items.length === 1; });
      if (mains.length > 1) {
        html += '<p class="enc-sec">要调整的码流</p>';
        html += '<div class="enc-row"><span>码流</span><div class="enc-ctl">' +
          '<select id="encTok">' + mains.map(function (i) {
            var label = (i.role === 'main' ? '主码流' : i.role === 'sub' ? '子码流' : '其它') +
              '（' + i.width + '×' + i.height + '）';
            return '<option value="' + i.token + '"' + (i.token === cur.token ? ' selected' : '') + '>' + label + '</option>';
          }).join('') + '</select></div></div>';
      }

      // ---- 当前值（只读）----
      html += '<p class="enc-sec">当前设置</p>';
      html += row('分辨率', esc(cur.width + ' × ' + cur.height));
      html += row('编码', esc(cur.encoding || '—'));
      html += row('帧率', esc(cur.fps ? cur.fps + ' fps' : '—'));
      html += row('码率', esc(cur.bitrate ? cur.bitrate + ' kbps' : '—'));
      if (cur.gop) html += row('I 帧间隔', esc(cur.gop + ' 帧'));

      // ---- 可改项 ----
      html += '<p class="enc-sec">修改为</p>';

      // 编码格式切换：始终提供 H.264 / H.265 两个选项。
      // 原因：多数国产相机的 ONVIF「能力查询」只报当前这一种编码，但写入其实两种都收
      // （实测赛达 ipc_4m707f2 报 H.264，下发 H.265 却真实生效）。若按能力查询隐藏下拉，
      // 用户就永远没有切换入口。是否真能切交给设备：写入后回读+实际流核对，失败如实提示。
      // JPEG 是抓拍档，切 H.264/H.265 无意义，不显示。
      var isJpegCfg = /JPEG/i.test(cur.encoding || '');
      if (!isJpegCfg) {
        var encKeys = ['H.264', 'H.265'];
        var encSel = st.wantEnc || cur.encoding;
        html += '<div class="enc-row"><span>编码格式</span><div class="enc-ctl">' +
          '<select id="encEnc">' + encKeys.map(function (k) {
            return '<option value="' + esc(k) + '"' + (k === encSel ? ' selected' : '') + '>' + esc(k) + '</option>';
          }).join('') + '</select><em>切换后新录像按新编码存储；若设备实际不支持，写入后会提示未生效</em></div></div>';
      }

      if (ob && ob.resolutions && ob.resolutions.length) {
        var hasCur = ob.resolutions.some(function (r) { return r.width === cur.width && r.height === cur.height; });
        var list = ob.resolutions.slice();
        var defRes = cur.width + 'x' + cur.height;
        if (switching) {
          // 换编码后旧分辨率未必还在新档位表里：默认选最大的那档
          list.sort(function (a, b) { return (b.width * b.height) - (a.width * a.height); });
          defRes = list[0].width + 'x' + list[0].height;
        } else if (!hasCur) {
          list.unshift({ width: cur.width, height: cur.height });
        }
        html += '<div class="enc-row"><span>分辨率</span><div class="enc-ctl">' +
          '<select id="encRes">' + list.map(function (r) {
            var sel = ((r.width + 'x' + r.height) === defRes) ? ' selected' : '';
            return '<option value="' + r.width + 'x' + r.height + '"' + sel + '>' +
              r.width + ' × ' + r.height + '</option>';
          }).join('') + '</select></div></div>';
      } else {
        html += row('分辨率', esc(cur.width + ' × ' + cur.height), '设备未提供可选档位');
      }

      if (ob && ob.fps && ob.fps.max > 0) {
        var fpsList = [];
        for (var f = ob.fps.min; f <= ob.fps.max; f++) fpsList.push(f);
        var fpsDef = switching ? clampN(cur.fps, ob.fps, ob.fps.min) : cur.fps;
        if (fpsList.indexOf(fpsDef) < 0 && fpsDef) fpsList.push(fpsDef);
        fpsList.sort(function (a, b) { return a - b; });
        html += '<div class="enc-row"><span>帧率</span><div class="enc-ctl">' +
          '<select id="encFps">' + fpsList.map(function (v) {
            return '<option value="' + v + '"' + (v === fpsDef ? ' selected' : '') + '>' + v + ' fps</option>';
          }).join('') + '</select></div></div>';
      }

      if (ob && ob.bitrate) {
        var brDef = switching ? clampN(cur.bitrate, ob.bitrate, ob.bitrate.min) : cur.bitrate;
        html += '<div class="enc-row"><span>码率</span><div class="enc-ctl">' +
          '<input id="encBr" type="number" value="' + brDef + '" min="' + ob.bitrate.min +
          '" max="' + ob.bitrate.max + '" step="64"><b style="font-size:12px;color:var(--txt-3)">kbps</b>' +
          '</div></div>';
      }

      if (ob && ob.gop && cur.gop) {
        var gopDef = switching ? clampN(cur.gop, ob.gop, cur.gop) : cur.gop;
        html += '<div class="enc-row"><span>I 帧间隔</span><div class="enc-ctl">' +
          '<input id="encGop" type="number" value="' + gopDef + '" min="' + ob.gop.min +
          '" max="' + ob.gop.max + '" step="1"><b style="font-size:12px;color:var(--txt-3)">帧</b>' +
          '</div></div>';
      }

      wrap.innerHTML = html;

      var resEl = $('#encRes'), tokEl = $('#encTok'), encEl = $('#encEnc');
      if (resEl) {
        resEl.addEventListener('change', function () { btn.disabled = false; });
      }
      if (encEl) {
        encEl.addEventListener('change', function () {
          st.wantEnc = encEl.value;
          render();   // 换编码后档位表整套变化，重新按新编码渲染默认值
        });
      }
      if (tokEl) {
        tokEl.addEventListener('change', function () {
          var t = tokEl.value;
          st.pick = st.items.filter(function (i) { return i.token === t; })[0] || st.pick;
          st.encoding = st.pick.encoding;
          st.wantEnc = st.pick.encoding;   // 换码流后编码选择重置回该码流当前值
          render();
        });
      }

      var isJpeg = /JPEG/i.test(cur.encoding || '');
      if (switching) {
        setWarn('切换编码格式：会重启编码器（画面中断约 3–10 秒），此后新录像按 ' +
          st.wantEnc + ' 存储，已有录像保持原编码。解不了 ' + st.wantEnc +
          ' 的旧手机会自动走兼容通道（降子码流或转码）。' +
          '分辨率/帧率/码率已按新编码的可用档位填好默认值，可再调整。', '');
      } else if (isJpeg) {
        setWarn('这是抓拍/图片用的配置，改它不会影响实时画面。', '');
      } else {
        setWarn('修改后会生效在摄像机本身（等同于登录摄像机后台改）。改分辨率或帧率会让编码器重启，' +
          '这一路画面中断约 3–10 秒后自动恢复，录像会有几秒缺口。', '');
      }
    }

    NVR.api('GET', '/api/channels/' + ch.id + '/encoder').then(function (r) {
      st.items = r.items || [];
      st.options = r.options || null;
      st.pick = st.items.filter(function (i) { return i.token === r.pickedToken; })[0] || st.items[0];
      // 当前编码以实际流为准：部分固件配置接口陈旧（实际 H.265、接口报 H.264），
      // 若显示旧值，用户选 H.264 会被前端判定「没变」而不下发 encoding → 改不回来。
      // 直接覆盖主码流项的 encoding，让下拉默认选中、码流切换复位、payload 比对全部读到真实值。
      st.liveCodec = r.liveCodec || '';
      if (st.liveCodec && st.pick && st.pick.role === 'main') st.pick.encoding = st.liveCodec;
      st.encoding = (st.pick && st.pick.encoding) || '';
      if (!st.pick) {
        wrap.innerHTML = '<p class="ts-note">设备没有返回任何编码配置，可能不支持 ONVIF 编码设置。</p>';
        return;
      }
      render();
      btn.disabled = false;
    }).catch(function (e) {
      wrap.innerHTML = '<p class="ts-note">读取失败：' + esc(e.message || '设备无响应') + '</p>';
      setWarn('读不到编码配置：可能是该通道没有 ONVIF 地址、账号密码不对，或设备不支持 ONVIF 编码设置。', '');
    });

    btn.addEventListener('click', function () {
      if (btn.disabled || !st.pick) return;
      var resEl = $('#encRes'), fpsEl = $('#encFps'), brEl = $('#encBr'), gopEl = $('#encGop');
      var payload = { token: st.pick.token };
      if (st.wantEnc && st.wantEnc !== st.pick.encoding) {
        payload.encoding = st.wantEnc;   // 展示名（H.264/H.265），后端映射成设备原始名
      }
      if (resEl) {
        var parts = String(resEl.value).split('x');
        payload.width = parseInt(parts[0], 10);
        payload.height = parseInt(parts[1], 10);
      }
      if (fpsEl) payload.fps = parseInt(fpsEl.value, 10);
      if (brEl && brEl.value !== '') payload.bitrate = parseInt(brEl.value, 10);
      if (gopEl && gopEl.value !== '') payload.gop = parseInt(gopEl.value, 10);

      btn.disabled = true;
      btn.textContent = '正在写入…';
      setWarn('正在把新配置写给摄像机，请稍候（约 2–5 秒）…', '');

      NVR.api('PUT', '/api/channels/' + ch.id + '/encoder', payload).then(function (r) {
        btn.textContent = '应用';
        btn.disabled = false;
        // 先按回读结果重绘（render 会重置提示条），再写结果提示，
        // 否则「已生效」会被 render 里的常规提醒冲掉。
        if (r.after) {
          st.pick = r.after;
          // 复位用实际流编码（后端 PUT 已返回 liveCodec）：配置回读在部分固件上陈旧，
          // 用它复位会把刚切好的 H.264 界面又显示成 H.264 旧值，制造「没切成」的错觉。
          if (r.liveCodec) st.pick.encoding = r.liveCodec;
          st.wantEnc = st.pick.encoding;   // 已按实际生效值复位，提示条回到常规态
          // 同步回列表项：否则「主码流（1920×1080）」这种标签会一直显示旧尺寸
          for (var i = 0; i < st.items.length; i++) {
            if (st.items[i].token === r.after.token) {
              st.items[i].width = r.after.width;
              st.items[i].height = r.after.height;
              st.items[i].fps = r.after.fps;
              st.items[i].bitrate = r.after.bitrate;
              st.items[i].gop = r.after.gop;
              st.items[i].encoding = r.liveCodec || r.after.encoding;
              st.items[i].rawEncoding = r.after.rawEncoding;
            }
          }
        }
        render();

        if (r.noop) {
          setWarn('配置本来就是这些值，没有变化。', 'ok');
          return;
        }
        if (r.applied) {
          var a = r.after || {};
          // 编码以实际流为准：部分相机配置接口陈旧（回读仍报旧值），但流已切到新编码
          var shownEnc = r.liveCodec ? (r.liveCodec + ' · ')
            : (a.encoding ? a.encoding + ' · ' : '');
          setWarn('已生效：现在是 ' + shownEnc +
            a.width + '×' + a.height + ' · ' + a.fps + 'fps · ' +
            a.bitrate + 'kbps。这一路画面会在几秒内自动恢复。', 'ok');
          toast('编码配置已生效');
          if (window.NVR && NVR.loadChannels) NVR.loadChannels().then(refreshChannelViews).catch(function () {});
        } else {
          setWarn(r.message || '设备收下指令但没有生效，可能只允许在摄像机自己的网页里修改。', '');
        }
      }).catch(function (e) {
        btn.textContent = '应用';
        btn.disabled = false;
        setWarn('写入失败：' + (e.message || '设备无响应'), '');
        toast('编码配置失败');
      });
    });
  }

  /* ============ 摄像机画质调整（亮度/对比度/饱和度/锐度/曝光/白平衡/宽动态/红外夜视） ============ */

  /**
   * 这里改的是**摄像机自己的 ISP 画面参数**，与「编码配置」（分辨率/码率/帧率）分开：
   *  1. 可调范围由设备回报（GetOptions），设备不支持的项直接不渲染，绝不写死；
   *  2. 图像调整即时生效且不断流（不像改分辨率会重启编码器）；
   *  3. 底部附「重启摄像机」，因为重启也是这个层级的设备维护操作，不必单开页面。
   */
  function openImagingModal(ch) {
    if (!ch) return;
    var st = { settings: null, options: null };

    var body = '<div id="imgBody"><p class="ts-note">正在读取摄像机画质设置…</p></div>' +
      '<div class="enc-warn" id="imgWarn" hidden></div>';
    openModal('画质调整 · ' + esc(ch.name), body,
      '<button class="tb-btn" id="imgReboot">重启摄像机</button>' +
      '<button class="tb-btn" data-close>关闭</button>' +
      '<button class="tb-btn primary" id="imgApply" disabled>应用</button>');

    var wrap = $('#imgBody');
    var warn = $('#imgWarn');
    var btn = $('#imgApply');

    function setWarn(text, kind) {
      if (!text) { warn.hidden = true; warn.textContent = ''; return; }
      warn.hidden = false;
      warn.textContent = text;
      warn.className = 'enc-warn' + (kind === 'ok' ? ' ok' : '');
    }

    function row(label, inner, hint) {
      return '<div class="enc-row"><span>' + label + '</span>' +
        '<b>' + inner + (hint ? '<em>' + hint + '</em>' : '') + '</b></div>';
    }

    // 数值项：设备给了范围就做 min/max，没给就用无范围输入框
    function numRow(id, label, cur, range, unit) {
      if (cur === null || cur === undefined) return '';
      var attrs = '';
      if (range && Number.isFinite(range.min) && Number.isFinite(range.max)) {
        attrs = ' min="' + range.min + '" max="' + range.max + '"';
      }
      return '<div class="enc-row"><span>' + label + '</span><div class="enc-ctl">' +
        '<input id="' + id + '" type="number" value="' + cur + '"' + attrs + ' step="1">' +
        (unit ? '<b style="font-size:12px;color:var(--txt-3)">' + unit + '</b>' : '') +
        '</div></div>';
    }

    // 模式项：设备给了支持列表就按列表出下拉，当前值不在列表里时补进去兜底
    function modeRow(id, label, cur, devModes, labels) {
      if (cur === null || cur === undefined) return '';
      var list = (devModes && devModes.length ? devModes.slice() : []);
      if (list.indexOf(cur) < 0) list.unshift(cur);
      return '<div class="enc-row"><span>' + label + '</span><div class="enc-ctl">' +
        '<select id="' + id + '">' + list.map(function (m) {
          var name = (labels && labels[m]) || m;
          return '<option value="' + esc(m) + '"' + (m === cur ? ' selected' : '') + '>' + esc(name) + '</option>';
        }).join('') + '</select></div></div>';
    }

    function render() {
      var s = st.settings;
      var o = st.options || {};
      if (!s) return;
      var html = '';

      // ---- 画面基础 ----
      var basic = numRow('imgBright', '亮度', s.brightness, o.brightness) +
        numRow('imgSat', '饱和度', s.colorSaturation, o.colorSaturation) +
        numRow('imgContrast', '对比度', s.contrast, o.contrast) +
        numRow('imgSharp', '锐度', s.sharpness, o.sharpness);
      if (basic) {
        html += '<p class="enc-sec">画面基础</p>' + basic;
      } else {
        html += '<p class="ts-note">设备没有回报可调的画质数值项。</p>';
      }

      // ---- 红外夜视 ----
      var ircut = modeRow('imgIrCut', '红外夜视', s.irCutFilter, o.irCutFilterModes, {
        AUTO: '自动（按昼夜切换）', ON: '强制开启（白天/彩色）', OFF: '强制关闭（夜间/红外）'
      });
      if (ircut) html += '<p class="enc-sec">红外夜视</p>' + ircut;

      // ---- 曝光与白平衡 ----
      var exp = modeRow('imgExpMode', '曝光模式', s.exposureMode, o.exposure && o.exposure.modes, {
        AUTO: '自动', MANUAL: '手动'
      }) + numRow('imgExpLevel', '曝光量', s.exposureLevel, o.exposure && o.exposure.level);
      if (exp) {
        html += '<p class="enc-sec">曝光与白平衡</p>' + exp +
          '<p class="ts-note" style="margin:4px 0 0">曝光量仅在手动曝光模式下有效。</p>';
      }
      var wb = modeRow('imgWbMode', '白平衡模式', s.whiteBalanceMode, o.whiteBalance && o.whiteBalance.modes, {
        AUTO: '自动', MANUAL: '手动'
      });
      if (wb) html += wb;

      // ---- 宽动态 / 背光补偿 ----
      var extra = modeRow('imgWdrMode', '宽动态', s.wdrMode, o.wideDynamicRange && o.wideDynamicRange.modes, {
        OFF: '关闭', ON: '开启'
      }) + numRow('imgWdrLevel', '宽动态等级', s.wdrLevel, o.wideDynamicRange && o.wideDynamicRange.level) +
        modeRow('imgBlcMode', '背光补偿', s.blcMode, o.backlightCompensation && o.backlightCompensation.modes, {
          OFF: '关闭', ON: '开启'
        }) + numRow('imgBlcLevel', '背光补偿等级', s.blcLevel, o.backlightCompensation && o.backlightCompensation.level);
      if (extra) html += '<p class="enc-sec">逆光场景</p>' + extra;

      wrap.innerHTML = html;
      $$('#imgBody input, #imgBody select').forEach(function (el) {
        el.addEventListener('change', function () { btn.disabled = false; });
      });
      setWarn('画质修改立即生效在摄像机本身，画面即时变化，不会中断录像。', '');
    }

    NVR.api('GET', '/api/channels/' + ch.id + '/imaging').then(function (r) {
      st.settings = r.settings || null;
      st.options = r.options || null;
      if (!st.settings) {
        wrap.innerHTML = '<p class="ts-note">设备没有返回画质数据，可能不支持 ONVIF 图像设置。</p>';
        return;
      }
      render();
      btn.disabled = true;   // 没改动前不允许提交
    }).catch(function (e) {
      wrap.innerHTML = '<p class="ts-note">读取失败：' + esc(e.message || '设备无响应') + '</p>';
      var im = String(e.message || '');
      setWarn(/固件问题|不支持画质调整/.test(im)
        ? '这台摄像机的固件不支持读取/调整画质（ONVIF 图像服务故障），画质功能对它不可用；实况和录像不受影响。'
        : '读不到画质设置：请确认该通道已填 ONVIF 地址、账号密码正确，或设备是否支持 ONVIF 图像设置。', '');
    });

    btn.addEventListener('click', function () {
      if (btn.disabled || !st.settings) return;
      var payload = {};
      var numIds = ['imgBright', 'imgSat', 'imgContrast', 'imgSharp', 'imgExpLevel', 'imgWdrLevel', 'imgBlcLevel'];
      var keyOf = { imgBright: 'brightness', imgSat: 'colorSaturation', imgContrast: 'contrast',
        imgSharp: 'sharpness', imgExpLevel: 'exposureLevel', imgWdrLevel: 'wdrLevel', imgBlcLevel: 'blcLevel' };
      numIds.forEach(function (id) {
        var el = $('#' + id);
        if (el && el.value !== '') payload[keyOf[id]] = parseFloat(el.value);
      });
      var modeIds = { imgIrCut: 'irCutFilter', imgExpMode: 'exposureMode', imgWbMode: 'whiteBalanceMode',
        imgWdrMode: 'wdrMode', imgBlcMode: 'blcMode' };
      Object.keys(modeIds).forEach(function (id) {
        var el = $('#' + id);
        if (el && el.value) payload[modeIds[id]] = el.value;
      });

      btn.disabled = true;
      btn.textContent = '正在写入…';
      setWarn('正在把新画质写给摄像机，请稍候（约 2–5 秒）…', '');

      NVR.api('PUT', '/api/channels/' + ch.id + '/imaging', payload).then(function (r) {
        btn.textContent = '应用';
        btn.disabled = true;   // 提交后回到「无改动」态，重新改动才亮起
        if (r.after) st.settings = r.after;
        render();

        if (r.noop) {
          setWarn('配置本来就是这些值，没有变化。', 'ok');
          return;
        }
        if (r.applied) {
          setWarn('已生效，画面即时更新。', 'ok');
          toast('画质调整已生效');
          if (window.NVR && NVR.loadChannels) NVR.loadChannels().then(refreshChannelViews).catch(function () {});
        } else {
          setWarn(r.message || '设备收下指令但没有生效，可能只允许在摄像机自己的网页里修改。', '');
        }
      }).catch(function (e) {
        btn.textContent = '应用';
        btn.disabled = false;
        setWarn('写入失败：' + (e.message || '设备无响应'), '');
        toast('画质调整失败');
      });
    });

    $('#imgReboot').addEventListener('click', function () {
      confirmModal('重启摄像机',
        '确定重启通道「' + esc(ch.name) + '」的摄像机？重启期间画面中断、录像缺口，一般 30–60 秒自动恢复。',
        function () {
          toast('正在下发重启指令…');
          NVR.api('POST', '/api/channels/' + ch.id + '/reboot', {}).then(function () {
            toast('重启指令已下发，设备约 30–60 秒后恢复');
          }).catch(function (e) {
            toast('重启失败：' + (e.message || '设备无响应'));
          });
        });
    });
  }

  /* ============ 摄像机网络配置（读/改 IP / 掩码 / 网关 / DHCP） ============ */

  /**
   * 改相机 IP 是全系统风险最高的操作：写错一个数字相机立即失联，只能去现场恢复。
   * 所以除了常规二次确认，还有两层保护：
   *  1. 地址格式前后端双重校验；
   *  2. 后端在 IP 修改成功后自动把通道的 RTSP 拉/子码流地址改成新 IP（原地址
   *     确实指向旧 IP 时），用户不用再手动改通道，改完就能继续看画面。
   */
  function openNetworkModal(ch) {
    if (!ch) return;
    var st = { network: null, rtspHost: '', rtspMatches: false, dhcpMode: false };

    var body = '<div id="netBody"><p class="ts-note">正在读取摄像机网络配置…</p></div>' +
      '<div class="enc-warn" id="netWarn" hidden></div>';
    openModal('网络设置 · ' + esc(ch.name), body,
      '<button class="tb-btn" data-close>关闭</button>' +
      '<button class="tb-btn primary" id="netApply" disabled>应用</button>');

    var wrap = $('#netBody');
    var warn = $('#netWarn');
    var btn = $('#netApply');

    function setWarn(text, kind) {
      if (!text) { warn.hidden = true; warn.textContent = ''; return; }
      warn.hidden = false;
      warn.textContent = text;
      warn.className = 'enc-warn' + (kind === 'ok' ? ' ok' : '');
    }

    function row(label, inner, hint) {
      return '<div class="enc-row"><span>' + label + '</span>' +
        '<b>' + inner + (hint ? '<em>' + hint + '</em>' : '') + '</b></div>';
    }

    function render() {
      var n = st.network;
      if (!n) return;
      var html = '';

      html += '<p class="enc-sec">当前网络</p>';
      html += row('DHCP', esc(n.dhcp ? '开启（自动获取）' : '关闭（静态地址）'));
      html += row('IP 地址', esc(n.ip || '—'),
        st.dhcpMode && n.ip ? '（DHCP 自动获取，取自拉流地址）' : '');
      html += row('子网掩码前缀', esc(n.prefixLength ? '/' + n.prefixLength : '—'));
      html += row('默认网关', esc(n.gateway || '—'));
      html += row('通道拉流地址指向', esc(st.rtspHost || '—'),
        st.dhcpMode ? '（DHCP 自动获取，无需比对）'
          : (st.rtspMatches ? '与相机 IP 一致' : '与相机 IP 不一致（改 IP 后不会自动改地址）'));

      html += '<p class="enc-sec">修改为</p>';
      html += '<div class="enc-row"><span>DHCP</span><div class="enc-ctl">' +
        '<select id="netDhcp">' +
        '<option value="0"' + (!n.dhcp ? ' selected' : '') + '>关闭（静态地址）</option>' +
        '<option value="1"' + (n.dhcp ? ' selected' : '') + '>开启（自动获取）</option>' +
        '</select></div></div>';
      html += '<div class="enc-row"><span>IP 地址</span><div class="enc-ctl">' +
        '<input id="netIp" type="text" value="' + esc(n.ip || '') + '" placeholder="192.168.1.203">' +
        '</div></div>';
      html += '<div class="enc-row"><span>子网掩码前缀</span><div class="enc-ctl">' +
        '<input id="netPrefix" type="number" value="' + (n.prefixLength || 24) + '" min="1" max="32" step="1">' +
        '<b style="font-size:12px;color:var(--txt-3)">/ 前缀</b></div></div>';
      html += '<div class="enc-row"><span>默认网关</span><div class="enc-ctl">' +
        '<input id="netGw" type="text" value="' + esc(n.gateway || '') + '" placeholder="192.168.1.1">' +
        '</div></div>';

      wrap.innerHTML = html;
      $$('#netBody input, #netBody select').forEach(function (el) {
        el.addEventListener('change', function () { btn.disabled = false; });
      });
      setWarn('⚠️ 高风险操作：IP 写错一个数字，相机立即失联，只能到现场恢复。' +
        '应用后相机网络栈重启，画面中断约 10–30 秒；若拉流地址指向相机旧 IP，' +
        'NVR 会自动把它改成新 IP。建议先确认目标 IP 没有被别的设备占用。', '');
    }

    NVR.api('GET', '/api/channels/' + ch.id + '/network').then(function (r) {
      st.network = r.network || null;
      st.rtspHost = r.rtspHost || '';
      st.rtspMatches = !!r.rtspMatches;
      st.dhcpMode = !!r.dhcpMode;
      if (!st.network) {
        wrap.innerHTML = '<p class="ts-note">设备没有返回网络配置。</p>';
        return;
      }
      render();
    }).catch(function (e) {
      wrap.innerHTML = '<p class="ts-note">读取失败：' + esc(e.message || '设备无响应') + '</p>';
      setWarn('读不到网络配置：可能是该通道没有 ONVIF 地址、账号密码不对，或设备不支持。', '');
    });

    btn.addEventListener('click', function () {
      if (btn.disabled || !st.network) return;
      var ipEl = $('#netIp'), pfEl = $('#netPrefix'), gwEl = $('#netGw'), dhcpEl = $('#netDhcp');
      var wantDhcp = dhcpEl ? dhcpEl.value === '1' : st.network.dhcp;
      var newIp = ipEl ? ipEl.value.trim() : '';
      if (!wantDhcp && !/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(newIp)) {
        setWarn('IP 地址格式不正确，请检查（例：192.168.1.203）。', '');
        return;
      }

      confirmModal('修改相机网络',
        '确定修改「' + esc(ch.name) + '」的网络配置？' +
        (newIp && st.network.ip && newIp !== st.network.ip
          ? '\n\nIP 将从 ' + st.network.ip + ' 改为 ' + newIp + '，改错相机将失联。' : '') +
        '\n\n应用后相机网络重启，画面中断约 10–30 秒。',
        function () {
          var payload = { dhcp: wantDhcp };
          if (newIp) payload.ip = newIp;
          if (pfEl && pfEl.value !== '') payload.prefixLength = parseInt(pfEl.value, 10);
          if (gwEl && gwEl.value.trim()) payload.gateway = gwEl.value.trim();

          btn.disabled = true;
          btn.textContent = '正在写入…';
          setWarn('正在写入相机网络配置，写完相机会重启网络栈（约 2–8 秒）…', '');

          NVR.api('PUT', '/api/channels/' + ch.id + '/network', payload).then(function (r) {
            btn.textContent = '应用';
            btn.disabled = false;
            if (r.after) st.network = r.after;
            render();
            if (r.rtspUpdated) {
              toast('通道拉流地址已自动改为新 IP');
              if (window.NVR && NVR.loadChannels) NVR.loadChannels().then(refreshChannelViews).catch(function () {});
            }
            if (r.noop) {
              setWarn('配置本来就是这些值，没有变化。', 'ok');
              return;
            }
            setWarn((r.applied ? '已生效' : (r.message || '已下发，但回读值与目标不一致')) +
              (r.rtspUpdated ? '；通道拉流地址已自动改为新 IP。' : '') +
              '画面约 10–30 秒后恢复，之后可在「编辑」弹窗里点「离线诊断」确认连通。', r.applied ? 'ok' : '');
          }).catch(function (e) {
            btn.textContent = '应用';
            btn.disabled = false;
            setWarn('写入失败：' + (e.message || '设备无响应'), '');
            toast('网络配置失败');
          });
        });
    });
  }

  /* ==================== 手动添加 / 编辑通道 ==================== */
  // 各厂商常见 RTSP 路径模板：只是默认值，用户可随时改选或手写完整地址
  var VENDOR_PATHS = {
    hikvision: { main: '/Streaming/Channels/101', sub: '/Streaming/Channels/102', label: '海康威视 / 萤石' },
    dahua: { main: '/cam/realmonitor?channel=1&subtype=0', sub: '/cam/realmonitor?channel=1&subtype=1', label: '大华 / 乐橙' },
    uniview: { main: '/media/video1', sub: '/media/video2', label: '宇视' },
    tplink: { main: '/stream1', sub: '/stream2', label: 'TP-LINK / 水星' },
    reolink: { main: '/h264Preview_01_main', sub: '/h264Preview_01_sub', label: 'Reolink' },
    custom: { main: '/', sub: '', label: '自定义（自己填路径）' }
  };

  function parseRtsp(url) {
    var out = { host: '', port: '554', user: '', pass: '', path: '/', masked: false };
    try {
      var u = new URL(String(url || ''));
      out.host = u.hostname || '';
      out.port = u.port || '554';
      try { out.user = decodeURIComponent(u.username || ''); } catch (_) { out.user = u.username || ''; }
      // 后端只返回掩码地址（admin:***@host/...）：密码不回显，留空表示沿用已存凭据
      var raw = u.password || '';
      if (raw === '***' || raw === '%2A%2A%2A') { out.masked = true; out.pass = ''; }
      else { try { out.pass = decodeURIComponent(raw); } catch (_) { out.pass = raw; } }
      out.path = (u.pathname || '/') + (u.search || '');
    } catch (_) {}
    return out;
  }

  function vendorOf(path) {
    var keys = Object.keys(VENDOR_PATHS);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k !== 'custom' && VENDOR_PATHS[k].main === path) return k;
    }
    return 'custom';
  }

  function hostOk(h) {
    var s = String(h || '');
    // IPv6 必须写成 [2408:xxxx::1]；不带方括号的「IP:端口」仍然拒绝
    if (/^\[[0-9A-Fa-f:.]+\]$/.test(s)) return s.indexOf(':') > 0;
    return /^[A-Za-z0-9._-]+$/.test(s) && !/^\./.test(s) && !/\.$/.test(s);
  }

  function openChannelModal(ch) {
    var isNew = !ch;
    var set = (SYS.settings && SYS.settings.settings) || {};
    // 新增通道默认先看画面、不立刻写盘；可在「网络配置 → 设备发现与添加」改回「添加即录像」
    var defaultMode = set.defaultRecord ? 'timed' : 'off';
    var c = ch || {
      name: '', no: nextFreeNo(), mainUrl: '', subUrl: '',
      recordMode: defaultMode, retentionDays: 30, enabled: true, protocol: 'onvif'
    };
    // 已有通道：从保存的 ONVIF 服务地址解析出真实端口（很多相机是 8000，不是默认 80），免得手动改
    var savedOnvifPort = 80;
    if (c.onvifXaddr) {
      var pm = String(c.onvifXaddr).match(/:\/\/[^:/]+:(\d+)/);
      if (pm) savedOnvifPort = parseInt(pm[1], 10) || 80;
    }
    var fromUrl = parseRtsp(c.mainUrl);
    // 扫描结果点「手动」时把已发现的设备地址、端口与已填账号密码带进表单
    if (c.host) fromUrl.host = c.host;
    if (c.port) fromUrl.port = String(c.port);
    if (c.user !== undefined) fromUrl.user = c.user;
    if (c.pass !== undefined && !fromUrl.masked) fromUrl.pass = c.pass;
    var vendor = c.mainUrl ? vendorOf(fromUrl.path) : 'hikvision';
    // 已有地址（编辑通道、扫描结果点「手动」）视为用户给定，不被模板自动覆盖
    var urlEdited = !!c.mainUrl;
    // 后端只给掩码时，密码框留空；提交掩码地址由后端用库里的密文还原真实密码
    var savedCred = !!(fromUrl.masked || c.passwordSaved);
    var devInfo = { manufacturer: c.manufacturer || '', model: c.model || '', serial: c.deviceUid || '' };

    var vendorOpts = Object.keys(VENDOR_PATHS).map(function (k) {
      return '<option value="' + k + '"' + (k === vendor ? ' selected' : '') + '>' +
        esc(VENDOR_PATHS[k].label) + '</option>';
    }).join('');
    var modes = ['off', 'timed', 'motion', 'both'].map(function (m) {
      return '<option value="' + m + '"' + (c.recordMode === m ? ' selected' : '') + '>' +
        RECORD_LABEL[m] + '</option>';
    }).join('');

    // 普通用户只需要「名称 / IP / 账号密码」四项；端口、码流地址、录像参数收进「更多设置」
    var body = '' +
      '<div class="frm ch-form">' +

      '<label>名称 <em>*</em></label><div><input type="text" id="mName" value="' + esc(c.name) +
        '" placeholder="例如：大门口" maxlength="40"></div>' +

      '<label>IP 地址 <em>*</em></label><div><input type="text" id="mHost" spellcheck="false" value="' +
        esc(fromUrl.host) + '" placeholder="摄像机 IP，例如 192.168.1.64"></div>' +

      '<label>用户名</label><div><input type="text" id="mUser" autocomplete="username" spellcheck="false" value="' +
        esc(fromUrl.user || (isNew ? 'admin' : '')) + '" placeholder="多数摄像机是 admin"></div>' +

      '<label>密码</label><div><input type="password" id="mPass" autocomplete="new-password" value="' +
        esc(fromUrl.pass) + '" placeholder="' +
        (savedCred ? '已保存，留空表示不修改' : '摄像机登录密码') + '"></div>' +

      '<p class="m-tip">填 IP 和密码就能接入，其余保持默认。密码加密保存在本机，页面只显示掩码。</p>' +

      '<div class="test-out" id="mOut"></div>' +
      '</div>' +

      /* ---------- 更多设置（新建与编辑都默认收起，点标题才展开） ---------- */
      '<div class="adv">' +
      '<button type="button" class="adv-tgl" id="mAdvTgl" aria-expanded="false">' +
        '更多设置<span class="adv-sub">端口 · 码流地址 · 录像</span><i class="adv-ar">▼</i>' +
        '</button>' +
      '<div class="adv-body frm ch-form' + (isNew ? ' new-mode' : '') + '" id="mAdvBody" hidden>' +

      '<label>通道号</label><div class="test-line"><input type="number" id="mNo" min="1" max="64" value="' +
        (c.no || '') + '" style="width:90px;flex:none"><span class="tip" style="margin-left:0">留空自动分配</span></div>' +

      '<label>接入协议</label><div><select id="mProto">' +
        '<option value="rtsp"' + (c.protocol === 'onvif' ? '' : ' selected') + '>RTSP（手动填地址）</option>' +
        '<option value="onvif"' + (c.protocol === 'onvif' ? ' selected' : '') + '>ONVIF（自动读取地址）</option>' +
        '</select></div>' +

      '<label>设备端口</label><div class="port-row">' +
        '<span class="pf" id="mOnvifPortWrap"><span class="pf-label">ONVIF</span>' +
        '<input type="number" id="mOnvifPort" min="1" max="65535" value="' + savedOnvifPort + '"></span>' +
        '<span class="pf"><span class="pf-label">RTSP</span>' +
        '<input type="number" id="mRtspPort" min="1" max="65535" value="' +
        esc(fromUrl.port) + '"></span>' +
        '<span class="tip">一般不用改</span>' +
        '</div>' +

      '<label>厂商模板</label><div class="tpl-row"><select id="mVendor">' + vendorOpts + '</select>' +
        '<button class="tb-btn" type="button" id="mGen">重新生成</button>' +
        '<button class="tb-btn" type="button" id="mRead">ONVIF 读取</button>' +
        '</div>' +

      '<div class="sec"><span class="sec-t">码流地址</span>' +
      '<span class="sec-n">按上面的信息自动生成，一般不用动</span></div>' +

      '<label>主码流 <em>*</em></label><div class="test-line">' +
        '<input type="text" id="mMain" spellcheck="false" value="' + esc(c.mainUrl) +
        '" placeholder="填写 IP 后自动生成"><button class="tb-btn js-probe" type="button">测试</button></div>' +

      '<label>子码流</label><div><input type="text" id="mSub" spellcheck="false" value="' +
        esc(c.subUrl) + '" placeholder="可留空，只影响预览清晰度"></div>' +

      '<div class="sec rec-only"><span class="sec-t">录像</span></div>' +

      '<label class="rec-only">录像</label><div class="rec-row rec-only">' +
        '<label class="chk"><input type="checkbox" id="mEnabled"' +
        (c.enabled === false ? '' : ' checked') + '> 启用</label>' +
        '<span class="sens"><span class="tip">模式</span>' +
        '<select id="mRec">' + modes + '</select></span>' +
        '<span class="sens"><span class="tip">保留</span>' +
        '<input type="number" id="mDays" min="1" max="365" style="width:68px;flex:none" value="' +
        (c.retentionDays || 30) + '">' +
        '<span class="tip">天</span></span>' +
        '</div>' +

      '<label class="rec-only">移动侦测</label><div class="mv-line rec-only">' +
        '<label class="chk"><input type="checkbox" id="mMotion"' +
        (c.motion ? ' checked' : '') + '> 画面有变化时告警</label>' +
        '<span class="sens">' +
        '<span class="tip">灵敏度</span>' +
        '<input type="number" id="mMotionSens" min="1" max="100" style="width:64px;flex:none" value="' +
        (c.motionSensitivity || 50) + '">' +
        '<span class="tip">1-100</span></span>' +
        '</div>' +

      '</div></div>';

    openModal(isNew ? '添加摄像机' : '编辑摄像机 ' + pad2(c.no || c.id), body,
      '<button class="tb-btn" data-close>取消</button>' +
      '<button class="tb-btn js-probe" type="button">测试连接</button>' +
      '<button class="tb-btn" type="button" id="mDiag"' + (isNew ? ' style="display:none"' : '') + '>离线诊断</button>' +
      '<button class="tb-btn primary" id="mSave" type="button">保存</button>');
    $('#modal').classList.add('wide');

    /* 更多设置展开/收起：默认收起，普通用户看到的就是上面四项 */
    (function () {
      var tgl = $('#mAdvTgl');
      var box = $('#mAdvBody');
      function setOpen(open) {
        box.hidden = !open;
        tgl.setAttribute('aria-expanded', open ? 'true' : 'false');
      }
      setOpen(false);
      tgl.addEventListener('click', function () { setOpen(box.hidden); });
    })();

    var lastProbe = null;

    function outMsg(text, kind) {
      var el = $('#mOut');
      el.className = 'test-out show' + (kind ? ' ' + kind : '');
      el.textContent = text;
    }
    function markBad(sel, bad) {
      var el = $(sel);
      if (el) el.classList.toggle('bad', !!bad);
    }
    function clearBad() {
      $$('.ch-form input').forEach(function (i) { i.classList.remove('bad'); });
    }
    function buildUrl(which) {
      var h = $('#mHost').value.trim();
      if (!hostOk(h)) return '';
      var p = parseInt($('#mRtspPort').value, 10);
      if (!p || p < 1 || p > 65535) p = 554;
      var u = $('#mUser').value.trim();
      var pw = $('#mPass').value;
      if (!pw && savedCred) pw = '***';
      var auth = u ? encodeURIComponent(u) +
        (pw ? ':' + (pw === '***' ? '***' : encodeURIComponent(pw)) : '') + '@' : '';
      var tpl = VENDOR_PATHS[$('#mVendor').value] || VENDOR_PATHS.custom;
      var path = which === 'main' ? tpl.main : tpl.sub;
      if (!path) return '';
      if (path.charAt(0) !== '/') path = '/' + path;
      return 'rtsp://' + auth + h + ':' + p + path;
    }
    function autoFill(force) {
      if (!force && urlEdited) return;
      var m = buildUrl('main');
      var s = buildUrl('sub');
      if (m) $('#mMain').value = m;
      if (s) $('#mSub').value = s;
      else if (force) $('#mSub').value = '';
    }
    // 设备信息变化时只替换 authority（账号密码 / 主机 / 端口），用户手填的路径原样保留
    function syncAuthority() {
      var h = $('#mHost').value.trim();
      if (!hostOk(h)) return;
      var p = parseInt($('#mRtspPort').value, 10);
      if (!p || p < 1 || p > 65535) p = 554;
      var u = $('#mUser').value.trim();
      var pw = $('#mPass').value;
      if (!pw && savedCred) pw = '***';
      var auth = u ? encodeURIComponent(u) +
        (pw ? ':' + (pw === '***' ? '***' : encodeURIComponent(pw)) : '') + '@' : '';
      ['#mMain', '#mSub'].forEach(function (sel) {
        var el = $(sel);
        var cur = el.value.trim();
        if (!/^rtsps?:\/\//i.test(cur)) return;
        var scheme = /^rtsps:\/\//i.test(cur) ? 'rtsps' : 'rtsp';
        var tail = cur.replace(/^rtsps?:\/\/[^/]*/i, '');
        el.value = scheme + '://' + auth + h + ':' + p + tail;
      });
    }
    function onDeviceChange() {
      if (urlEdited) syncAuthority();
      else autoFill(false);
    }
    function syncProto() {
      var onvif = $('#mProto').value === 'onvif';
      $('#mOnvifPortWrap').style.display = onvif ? 'flex' : 'none';
      // RTSP 模式下这个按钮点了也没用，直接藏起来，别留个灰按钮让人猜
      $('#mRead').style.display = onvif ? '' : 'none';
      $('#mRead').disabled = !onvif;
      $('#mRead').title = onvif ? '通过 ONVIF 读取设备真实码流地址' : '接入协议选 ONVIF 后才能读取';
    }

    ['#mHost', '#mRtspPort', '#mUser', '#mPass'].forEach(function (sel) {
      $(sel).addEventListener('input', onDeviceChange);
    });
    $('#mVendor').addEventListener('change', function () {
      autoFill(true); urlEdited = false;
      outMsg('已按「' + VENDOR_PATHS[$('#mVendor').value].label + '」模板生成地址，请点「测试连接」确认', '');
    });
    $('#mProto').addEventListener('change', syncProto);
    ['#mMain', '#mSub'].forEach(function (sel) {
      $(sel).addEventListener('input', function () { urlEdited = true; });
    });
    $('#mGen').addEventListener('click', function () {
      if (!hostOk($('#mHost').value.trim())) {
        markBad('#mHost', true); outMsg('请先填写正确的设备地址', 'bad'); return;
      }
      autoFill(true); urlEdited = false;
      outMsg('已按「' + VENDOR_PATHS[$('#mVendor').value].label + '」模板重新生成，请点「测试连接」确认', '');
      toast('码流地址已重新生成');
    });
    syncProto();
    // 新建时按设备信息自动生成一次码流地址（扫描结果点「手动」也会带上 IP、账号密码）
    if (isNew && !urlEdited) autoFill(false);
    $('#mDiag').addEventListener('click', function () {
      var btn = this;
      btn.disabled = true;
      outMsg('正在诊断通道「' + c.name + '」…', '');
      NVR.api('POST', '/api/channels/' + c.id + '/diagnose', {}).then(function (r) {
        var d = r.result || {};
        var headline = d.authFailed ? '设备拒绝账号密码（401）'
          : (d.reason || (d.online ? '设备可连通' : '设备未正常出流'));
        outMsg(headline + (r.hint ? '。建议：' + r.hint : ''),
          (d.online && !d.authFailed && !/描述失败/.test(d.reason || '')) ? 'ok' : 'bad');
      }).catch(function (e) {
        outMsg('诊断失败：' + (e.message || '未知错误'), 'bad');
      }).then(function () { btn.disabled = false; });
    });

    // 真实连通性测试（不需要先保存）
    function doProbe(btn) {
      clearBad();
      var url = $('#mMain').value.trim();
      if (!url) { markBad('#mMain', true); outMsg('请先填写主码流地址', 'bad'); return; }
      var pp = parseRtsp(url);
      if (!pp.host) {
        markBad('#mMain', true);
        outMsg('主码流地址缺少设备 IP（@ 后面必须写主机），请检查或点「按模板重新生成」', 'bad');
        return;
      }
      $$('.js-probe').forEach(function (b) { b.disabled = true; });
      var old = btn ? btn.textContent : '';
      if (btn) btn.textContent = '测试中…';
      outMsg('正在连接设备…', '');
      // 编辑态掩码地址由后端按 channelId 补回已存密码，真实密码不回传浏览器
      NVR.api('POST', '/api/channels/probe', {
        url: url, channelId: isNew ? undefined : c.id,
        timeoutMs: set.probeTimeoutMs || 5000
      }).then(function (r) {
        var d = r.result || {};
        var ok = !!d.online && !d.authFailed;
        lastProbe = { url: url, ok: ok };
        var parts = [ok ? '连接成功' : '连接失败'];
        if (d.reason) parts.push(d.reason);
        if (d.codec) parts.push('编码 ' + d.codec + (d.width ? ' ' + d.width + '×' + d.height : ''));
        if (d.elapsed !== undefined) parts.push('耗时 ' + d.elapsed + 'ms');
        outMsg(parts.join(' · '), ok ? 'ok' : 'bad');
      }).catch(function (e) {
        outMsg('测试失败：' + (e.message || '未知错误'), 'bad');
      }).then(function () {
        $$('.js-probe').forEach(function (b) { b.disabled = false; });
        if (btn) btn.textContent = old;
      });
    }
    $$('.js-probe').forEach(function (b) {
      b.addEventListener('click', function () { doProbe(b); });
    });

    // ONVIF：自动探测服务端口 + 向设备查询真实码流地址，避免手工猜端口和路径
    $('#mRead').addEventListener('click', function () {
      var btn = this;
      clearBad();
      var h = $('#mHost').value.trim();
      if (!hostOk(h)) { markBad('#mHost', true); outMsg('请先填写设备地址', 'bad'); return; }
      // 候选端口：当前填写的排最前，再依次试常见 ONVIF 端口；去重
      var cur = parseInt($('#mOnvifPort').value, 10) || 80;
      var ports = [cur, 80, 8000, 8080, 8899, 1000].filter(function (p, i, a) {
        return a.indexOf(p) === i;
      });
      btn.disabled = true; btn.textContent = '探测中…';
      outMsg('正在自动探测 ' + h + ' 的 ONVIF 端口（' + ports.join(' / ') + '），请稍候…', '');
      var idx = 0, authFail = false;
      function attempt() {
        if (idx >= ports.length) {
          btn.disabled = false; btn.textContent = 'ONVIF 读取'; syncProto();
          outMsg(authFail
            ? '设备拒绝了账号密码：请填写正确的摄像机账号与密码'
            : '没找到可用的 ONVIF 端口：请确认设备已开启 ONVIF，或手动填写端口', 'bad');
          return;
        }
        var port = ports[idx++];
        btn.textContent = '探测端口 ' + port + '…';
        NVR.api('POST', '/api/channels/onvif/inspect', {
          xaddr: 'http://' + h + ':' + port + '/onvif/device_service',
          username: $('#mUser').value.trim(),
          password: $('#mPass').value,
          channelId: isNew ? undefined : c.id
        }).then(function (r) {
          var info = r.result || {};
          if (!info.mainUrl) throw new Error('设备没有返回可用的码流地址');
          // 探测成功：把真实端口回填，以后不再手填
          $('#mOnvifPort').value = port;
          $('#mMain').value = info.mainUrl;
          $('#mSub').value = info.subUrl || '';
          urlEdited = true;
          var dev = info.device || {};
          devInfo.manufacturer = dev.manufacturer || '';
          devInfo.model = dev.model || '';
          devInfo.serial = dev.serial || '';
          if (!$('#mName').value.trim() && dev.model) $('#mName').value = dev.model;
          btn.disabled = false; btn.textContent = 'ONVIF 读取'; syncProto();
          outMsg('已自动识别端口 ' + port + ' 并读取真实码流地址' +
            (dev.model ? '（' + dev.model + '）' : '') + '，请点「测试连接」确认', 'ok');
          toast('已识别端口 ' + port + ' 并读取码流地址');
        }).catch(function (e) {
          // 设备回了认证失败 = 端口是对的、只是密码错，再试别的端口没意义，直接停
          if (e.code === 'DEVICE_AUTH_FAILED') { authFail = true; idx = ports.length; }
          attempt();
        });
      }
      attempt();
    });

    $('#mSave').addEventListener('click', function () {
      var btn = this;
      clearBad();
      var name = $('#mName').value.trim();
      var host = $('#mHost').value.trim();
      var main = $('#mMain').value.trim();
      var sub = $('#mSub').value.trim();
      var mp = parseRtsp(main);
      if (!name) { markBad('#mName', true); outMsg('请填写通道名称', 'bad'); return; }
      if (!hostOk(host)) { markBad('#mHost', true); outMsg('请填写正确的设备地址（IP 或域名）', 'bad'); return; }
      if (!main) { markBad('#mMain', true); outMsg('请填写主码流地址', 'bad'); return; }
      if (!/^rtsps?:\/\//i.test(main)) { markBad('#mMain', true); outMsg('主码流地址需以 rtsp:// 开头', 'bad'); return; }
      if (!mp.host) { markBad('#mMain', true); outMsg('主码流地址缺少设备 IP（@ 后面必须写主机）', 'bad'); return; }
      if (sub && !/^rtsps?:\/\//i.test(sub)) { markBad('#mSub', true); outMsg('子码流地址需以 rtsp:// 开头', 'bad'); return; }

      // 保存前把关：三档可在「网络配置 → 设备发现与添加」里调整
      var requireMode = set.probeRequire || 'warn';
      if (requireMode !== 'off' && !(lastProbe && lastProbe.ok && lastProbe.url === main)) {
        var warn = '当前码流地址还没有测试连接成功。';
        if (requireMode === 'required') {
          outMsg(warn + '请先点「测试连接」，确认设备可连通后再保存。', 'bad');
          return;
        }
        confirmModal('保存通道「' + name + '」',
          '通道「' + esc(name) + '」的码流地址尚未测试连接成功。继续保存后该路可能一直离线、没有画面；' +
          '保存后仍可在通道管理里修改或删除，但本次未验证的保存无法自动撤销。仍要保存吗？', doSave);
        return;
      }
      doSave();

      function doSave() {
      var payload = {
        name: name,
        mainUrl: main,
        subUrl: sub,
        protocol: $('#mProto').value,
        manufacturer: devInfo.manufacturer,
        model: devInfo.model,
        deviceUid: devInfo.serial || '',
        recordMode: $('#mRec').value,
        retentionDays: parseInt($('#mDays').value, 10) || 30,
        enabled: $('#mEnabled').checked,
        motion: $('#mMotion').checked,
        motionSensitivity: parseInt($('#mMotionSens').value, 10) || 50
      };
      // ONVIF 设备服务地址一并存下：云台控制和后续二次读取都靠它
      if ($('#mProto').value === 'onvif') {
        var oh = $('#mHost').value.trim();
        var op = parseInt($('#mOnvifPort').value, 10) || 80;
        if (oh) payload.onvifXaddr = 'http://' + oh + ':' + op + '/onvif/device_service';
      }
      var no = parseInt($('#mNo').value, 10);
      if (no) payload.idx = no;

      btn.disabled = true; btn.textContent = '保存中…';
      var p = isNew
        ? NVR.api('POST', '/api/channels', payload)
        : NVR.api('PUT', '/api/channels/' + c.id, payload);

      p.then(function () { return NVR.loadChannels(); }).then(function () {
        closeModal();
        refreshChannelViews();
        // 引擎刚重建配置时通道状态还是离线，短时高频同步让它自己转为在线
        burstStatusSync();
        toast(isNew ? '已添加通道「' + name + '」' : '已保存通道「' + name + '」');
      }).catch(function (e) {
        btn.disabled = false; btn.textContent = '保存';
        var msg = e.message || '保存失败';
        if (e.fields) {
          msg = Object.keys(e.fields).map(function (k) { return e.fields[k]; }).join('；');
          if (e.fields.mainUrl) markBad('#mMain', true);
          if (e.fields.name) markBad('#mName', true);
          if (e.fields.idx) markBad('#mNo', true);
        }
        outMsg(msg, 'bad');
      });
      }
    });
  }

  /* ---------- 添加网络摄像机（ONVIF 发现） ---------- */
  function openOnvifScan() {
    var body = '' +
      '<div class="form-grid scan-form">' +
      '<label>用户名</label>' +
      '<input type="text" id="scanUser" value="admin" autocomplete="username" spellcheck="false">' +
      '<label>密码</label>' +
      '<input type="password" id="scanPass" placeholder="摄像机管理员密码" autocomplete="current-password">' +
      '<label>网段</label>' +
      '<input type="text" id="scanCidr" placeholder="留空自动扫描，也可以填多个网段" spellcheck="false">' +
      '</div>' +
      '<p class="scan-tip">自动搜索局域网内支持 ONVIF 的摄像机（海康、大华、宇视、TP-LINK 等），需摄像机已开启 ONVIF。</p>' +
      '<div class="scan-bar"><i id="scanBar"></i></div>' +
      '<p class="scan-status" id="scanStatus">填写摄像机账号密码，然后点「开始扫描」</p>' +
      '<div class="scan-list" id="scanList"></div>' +
      /* 连通性自检属于排障工具，默认收起，不占普通用户的版面 */
      '<details class="scan-adv">' +
      '<summary>扫描不到？检查飞牛能否连通摄像机</summary>' +
      '<p class="scan-tip">填一台摄像机的 IP 与端口（默认 554）点「测试连通」，可区分是网络不通还是 ONVIF 没开。' +
      '显示「不可达」表示飞牛到这个地址三层不通（不同网段或被隔离）。</p>' +
      '<div class="form-grid scan-form">' +
      '<label>摄像机 IP</label>' +
      '<input type="text" id="netIp" placeholder="例如 192.168.0.20" spellcheck="false">' +
      '<label>端口</label>' +
      '<input type="number" id="netPort" value="554" min="1" max="65535">' +
      '</div>' +
      '<button class="tb-btn" id="netTest" style="margin:8px 0 2px">测试连通</button>' +
      '<p class="scan-status" id="netStatus">填写摄像机 IP 后点「测试连通」</p>' +
      '</details>';

    openModal('扫描局域网摄像机', body,
      '<button class="tb-btn" data-close>关闭</button>' +
      '<button class="tb-btn" id="scanBatch">批量添加选中</button>' +
      '<button class="tb-btn primary" id="scanStart">开始扫描</button>');

    var barEl = $('#scanBar');
    var statusEl = $('#scanStatus');
    var listEl = $('#scanList');
    var startBtn = $('#scanStart');
    var timer = null;
    var lastItems = [];

    function setBar(p) { if (barEl) barEl.style.width = Math.min(100, p) + '%'; }
    function setStatus(t) { if (statusEl) statusEl.textContent = t; }
    function creds() {
      return { user: ($('#scanUser').value || '').trim(), pass: $('#scanPass').value || '' };
    }

    // 与 __nvrApp.setChannels 同逻辑，供本弹窗内部使用
    function applyList(list) {
      CHANNELS = list || [];
      if (!CHANNELS.length) { state.focusId = null; state.pbCh = 0; return; }
      // 实况默认不预览，focusId 不在这里硬指定（点左侧通道时才定）
      if (!chById(state.pbCh)) state.pbCh = CHANNELS[0].id;
    }

    function reload() {
      return NVR.loadChannels().then(function (list) {
        applyList(list);
        refreshChannelViews();
      });
    }

    function addDevice(d, btn, items) {
      if (!d.onvif) {
        var c0 = creds();
        var set0 = (SYS.settings && SYS.settings.settings) || {};
        closeModal();
        openChannelModal({
          name: '', no: nextFreeNo(),
          // 带入扫描弹窗里已填的账号密码与设备地址，不再留一个必然不对的 rtsp://ip:554/
          host: d.ip, port: d.port || 554, user: c0.user || 'admin', pass: c0.pass,
          mainUrl: '', subUrl: '',
          protocol: 'rtsp',
          recordMode: set0.defaultRecord ? 'timed' : 'off',
          retentionDays: 30, enabled: true,
        });
        toast('该设备未开启 ONVIF：已带入设备地址与账号密码，请核对厂商模板生成的码流路径');
        return;
      }

      var c = creds();
      btn.disabled = true;
      btn.textContent = '读取中…';
      setStatus('正在从 ' + d.ip + ' 读取码流配置…');

      NVR.api('POST', '/api/channels/onvif/inspect', {
        xaddr: d.xaddr, username: c.user, password: c.pass,
      }).then(function (r) {
        var info = r.result || {};
        if (!info.mainUrl) throw new Error('设备没有可用的视频通道（请在摄像机里先配置编码器）');
        var dev = info.device || {};
        var name = d.name || dev.model || ('通道 ' + d.ip);
        return NVR.api('POST', '/api/channels', {
          name: name,
          mainUrl: info.mainUrl,
          subUrl: info.subUrl || '',
          protocol: 'onvif',
          // 一并存下发现到的 ONVIF 地址：编辑弹窗据此自动带出端口，云台/画质也靠它
          onvifXaddr: d.xaddr || '',
          manufacturer: dev.manufacturer || '',
          model: dev.model || '',
          deviceUid: dev.serial || '',
          recordMode: 'timed',
          retentionDays: 30,
        }).then(function () { return name; });
      }).then(function (name) {
        btn.textContent = '已添加';
        setStatus('已添加「' + name + '」，可继续添加其他设备');
        toast('已添加通道：' + name);
        return reload().then(function () { burstStatusSync(); });
      }).catch(function (e) {
        btn.disabled = false;
        btn.textContent = '添加';
        setStatus('添加失败：' + (e.message || '未知错误') +
          (e.code === 'DEVICE_AUTH_FAILED'
            ? '（请在上方填写正确的摄像机账号密码）' : ''));
      });
    }

    function renderItems(items) {
      lastItems = items || [];
      if (!lastItems.length) {
        listEl.innerHTML = '<div class="scan-empty">没有发现设备</div>';
        return;
      }
      listEl.innerHTML = lastItems.map(function (d, i) {
        var title = d.onvif
          ? (d.hardware || 'ONVIF 摄像机')
          : 'RTSP 设备（ONVIF 未响应）';
        var label = d.name ? esc(d.name) + ' · ' : '';
        var tag = d.onvif
          ? '<span class="tag blue">ONVIF</span>'
          : '<span class="tag">RTSP</span>';
        return '<div class="scan-row">' +
          '<div class="scan-main"><b>' + label + esc(title) + '</b>' +
          '<em>' + esc(d.ip) + (d.port && !d.onvif ? ':' + d.port : '') +
          (d.codec ? ' · ' + esc(d.codec) : '') + '</em></div>' +
          tag +
          '<input type="checkbox" class="scan-pick" data-i="' + i + '"' +
          (d.onvif ? '' : ' disabled title="未响应 ONVIF，请点「手动」添加"') + '>' +
          '<span class="tb-spacer"></span>' +
          '<button class="mini-btn scan-add" data-i="' + i + '" style="flex:0 0 72px">' +
          (d.onvif ? '添加' : '手动') + '</button>' +
          '</div>';
      }).join('');

      $$('.scan-add', listEl).forEach(function (b) {
        b.addEventListener('click', function () {
          addDevice(items[parseInt(b.dataset.i, 10)], b, items);
        });
      });
    }

    function run() {
      var cidr = ($('#scanCidr').value || '').trim();
      startBtn.disabled = true;
      startBtn.textContent = '扫描中…';
      listEl.innerHTML = '';
      setBar(0);
      setStatus('正在搜索局域网内的摄像机（约 5 秒）…');

      var p = 0;
      clearInterval(timer);
      timer = setInterval(function () {
        p = Math.min(92, p + 5);
        setBar(p);
      }, 200);

      NVR.api('POST', '/api/channels/discover', { cidr: cidr }).then(function (r) {
        clearInterval(timer);
        setBar(100);
        var items = r.items || [];
        renderItems(items);
        if (!items.length) {
          var diag = '';
          if (r && r.selfIps && r.selfIps.length) {
            diag += '飞牛本机 IP：' + r.selfIps.join('、') + '。';
          }
          if (r && r.scanned && r.scanned.length) {
            diag += '本次扫描了网段：' + r.scanned.join('、') + '。';
          }
          setStatus('没有发现设备。' + (diag ? diag : '') +
            '若摄像机在别的网段（例如 192.168.0.0/24），请在上方「网段」框里填写该网段再扫；' +
            '若填了仍无结果，说明飞牛到该网段三层不通（跨路由器/不同网段），需把飞牛和摄像机接到同一台路由器下。' +
            '也可以直接点「+ 添加通道」手动填写 RTSP 地址。');
        } else {
          var ov = items.filter(function (x) { return x.onvif; }).length;
          if (ov) {
            setStatus('发现 ' + items.length + ' 台设备，其中 ' + ov +
              ' 台支持 ONVIF，点「添加」自动读取主/子码流');
          } else {
            setStatus('发现 ' + items.length +
              ' 台设备，均未响应 ONVIF，可点「手动」补全 RTSP 地址后保存');
          }
        }
      }).catch(function (e) {
        clearInterval(timer);
        setBar(0);
        setStatus('扫描失败：' + (e.message || '未知错误'));
      }).then(function () {
        startBtn.disabled = false;
        startBtn.textContent = '重新扫描';
      });
    }

    function batchAdd() {
      var picks = $$('.scan-pick:checked', listEl).map(function (b) {
        return lastItems[parseInt(b.dataset.i, 10)];
      }).filter(function (d) { return d && d.onvif; });
      if (!picks.length) {
        setStatus('请先勾选支持 ONVIF 的设备；未响应 ONVIF 的设备只能点「手动」添加');
        return;
      }
      var c = creds();
      if (!c.user) { setStatus('请先填写摄像机用户名'); return; }
      var batchBtn = $('#scanBatch');
      batchBtn.disabled = true;
      setStatus('正在读取 ' + picks.length + ' 台设备的码流地址…');

      Promise.all(picks.map(function (d) {
        return NVR.api('POST', '/api/channels/onvif/inspect', {
          xaddr: d.xaddr, username: c.user, password: c.pass
        }).then(function (r) {
          var info = r.result || {};
          if (!info.mainUrl) throw new Error('没有可用的视频通道');
          var dev = info.device || {};
          var set = (SYS.settings && SYS.settings.settings) || {};
          return {
            name: d.name || dev.model || ('通道 ' + d.ip),
            mainUrl: info.mainUrl, subUrl: info.subUrl || '',
            protocol: 'onvif', manufacturer: dev.manufacturer || '', model: dev.model || '',
            deviceUid: dev.serial || '',
            recordMode: set.defaultRecord ? 'timed' : 'off', retentionDays: 30,
            onvifXaddr: d.xaddr || '',
            hostFixed: !!info.hostFixed
          };
        }).catch(function (e) {
          return { __error: d.ip + '：' + (e.message || '读取失败') };
        });
      })).then(function (rows) {
        var ok = rows.filter(function (r) { return !r.__error; });
        var bad = rows.filter(function (r) { return !!r.__error; });
        if (!ok.length) {
          setStatus('批量添加失败：' + bad.map(function (r) { return r.__error; }).join('；'));
          return null;
        }
        var items = ok.map(function (r) {
          return {
            name: r.name, mainUrl: r.mainUrl, subUrl: r.subUrl, protocol: r.protocol,
            manufacturer: r.manufacturer, model: r.model,
            deviceUid: r.deviceUid || '',
            recordMode: r.recordMode, retentionDays: r.retentionDays,
            onvifXaddr: r.onvifXaddr || ''
          };
        });
        return NVR.api('POST', '/api/channels/batch', { items: items }).then(function (r) {
          var msg = '已批量添加 ' + (r.added || []).length + ' 路';
          if ((r.failed || []).length) {
            msg += '，' + r.failed.length + ' 路被跳过（' +
              r.failed.map(function (f) { return f.error; }).join('；') + '）';
          }
          if (bad.length) msg += '；' + bad.length + ' 台设备读取失败';
          if (ok.some(function (x) { return x.hostFixed; })) {
            msg += '。部分设备返回的码流地址不可达，已自动改成实际设备地址';
          }
          setStatus(msg);
          toast(msg);
          return reload().then(function () {
            burstStatusSync();
            renderItems(lastItems);
          });
        });
      }).catch(function (e) {
        setStatus('批量添加失败：' + (e.message || '未知错误'));
      }).then(function () { batchBtn.disabled = false; });
    }

    $('#scanBatch').addEventListener('click', batchAdd);
    startBtn.addEventListener('click', run);

    // 飞牛连通性自检：对一台摄像机的 IP:端口做 TCP 探测，直接看飞牛能否碰到它
    var netBtn = $('#netTest');
    if (netBtn) {
      netBtn.addEventListener('click', function () {
        var ip = ($('#netIp').value || '').trim();
        var port = parseInt($('#netPort').value, 10) || 554;
        var ns = $('#netStatus');
        if (!ip) { if (ns) ns.textContent = '请先填写要测试的摄像机 IP'; return; }
        netBtn.disabled = true;
        netBtn.textContent = '测试中…';
        if (ns) ns.textContent = '正在测试 ' + ip + ':' + port + ' …';
        NVR.api('POST', '/api/system/netcheck', { ip: ip, port: port }).then(function (r) {
          if (ns) ns.textContent = (r && r.message) ? r.message : (r && r.reachable ? '可达' : '不可达');
        }).catch(function (e) {
          if (ns) ns.textContent = '测试失败：' + (e.message || '未知错误');
        }).then(function () {
          netBtn.textContent = '测试连通';
          netBtn.disabled = false;
        });
      });
    }

    setTimeout(run, 200);
  }

  /* ==================== 配置：录像计划（按通道真实读写） ==================== */
  var DAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  var SCH = { channelId: 0, loaded: false, dirty: false };

  function markScheduleDirty() {
    SCH.dirty = true;
    var el = $('#schDirty');
    if (el) el.textContent = '有未保存的修改';
    var st = $('#schState');
    if (st) st.textContent = '未保存';
  }

  function renderSchedule() {
    var head = '<span></span>';
    for (var h = 0; h < 24; h++) head += '<span>' + pad2(h) + '</span>';
    $('#schHours').innerHTML = head;

    var html = '';
    for (var d = 0; d < 7; d++) {
      html += '<div class="sch-day">' + DAY_NAMES[d] + '</div>';
      for (var hh = 0; hh < 24; hh++) {
        var v = state.schedule[d][hh];
        html += '<div class="sch-cell' + (v === 'off' ? '' : ' ' + v) + '" data-d="' + d + '" data-h="' + hh + '"></div>';
      }
    }
    $('#schGrid').innerHTML = html;

    $$('#schGrid .sch-cell').forEach(function (cell) {
      // Pointer Events 统一鼠标 / 触摸；格子容器 touch-action:none 让横向涂画不被页面滚动抢走。
      // setPointerCapture 后手指移出格子仍持续收到事件，命中格子靠 elementFromPoint。
      cell.addEventListener('pointerdown', function (e) {
        if (e.button !== undefined && e.button !== 0) return;
        e.preventDefault();
        try { if (cell.setPointerCapture) cell.setPointerCapture(e.pointerId); } catch (err) {}
        paint(cell);
        var move = function (ev) {
          var el = document.elementFromPoint(ev.clientX, ev.clientY);
          if (el && el.classList.contains('sch-cell')) paint(el);
        };
        var up = function () {
          cell.removeEventListener('pointermove', move);
          cell.removeEventListener('pointerup', up);
          cell.removeEventListener('pointercancel', up);
        };
        cell.addEventListener('pointermove', move);
        cell.addEventListener('pointerup', up);
        cell.addEventListener('pointercancel', up);
      });
    });
  }

  function paint(cell) {
    if (!SCH.loaded || !SCH.channelId) { toast('请先选择通道并等待计划载入'); return; }
    var d = parseInt(cell.dataset.d, 10);
    var h = parseInt(cell.dataset.h, 10);
    state.schedule[d][h] = state.brush;
    cell.className = 'sch-cell' + (state.brush === 'off' ? '' : ' ' + state.brush);
    markScheduleDirty();
  }

  /* 重建「通道」下拉。activeId 必须显式传入当前要选中的通道：
     innerHTML 重建会让浏览器只认 option 上的 selected 属性，不传就等于
     把下拉弹回 SCH.channelId（上一次载入的那一路）——这正是 2.1.1「通道切不动」的原因。 */
  function renderSchChannelOptions(activeId) {
    var sel = $('#selSchChannel');
    if (!sel) return;
    var want = parseInt(activeId, 10) || SCH.channelId || 0;
    sel.innerHTML = CHANNELS.length
      ? CHANNELS.map(function (c) {
          return '<option value="' + c.id + '"' + (c.id === want ? ' selected' : '') + '>' +
            esc(pad2(c.no || c.id) + ' · ' + c.name) + '</option>';
        }).join('')
      : '<option value="">暂无通道</option>';
  }

  /** 通道增删改后同步录像计划页的「通道」下拉：选中的通道还在就保留，被删了就回落到第一路 */
  function syncSchChannelOptions() {
    var sel = $('#selSchChannel');
    if (!sel) return;
    var cur = SCH.channelId || parseInt(sel.value, 10) || 0;
    var alive = false;
    CHANNELS.forEach(function (c) { if (c.id === cur) alive = true; });
    if (alive) { renderSchChannelOptions(cur); return; }
    var first = CHANNELS.length ? CHANNELS[0].id : 0;
    renderSchChannelOptions(first);
    if (!SCH.channelId) return;   // 还没载入过任何一路，等用户进页面时自然会载入
    if (SCH.dirty) return;        // 有未保存的修改时不悄悄丢掉，交给用户自己切
    SCH.dirty = false;
    loadSchedulePage(first);
  }

  /** 载入录像计划。wantId 省略 = 沿用下拉当前值（无选项时回落到上次载入的通道） */
  function loadSchedulePage(wantId) {
    var sel = $('#selSchChannel');
    // 顺序不能反：先把「用户选的 / 显式指定的」读出来，再重建 option，重建后 sel.value 才是准的
    var id = parseInt(wantId, 10) || parseInt(sel && sel.value, 10) || SCH.channelId || 0;
    renderSchChannelOptions(id);
    id = parseInt(sel && sel.value, 10);
    var st = $('#schState');
    if (!id) {
      SCH.channelId = 0; SCH.loaded = false; SCH.dirty = false;
      state.schedule = emptySchedule();
      $('#schDirty').textContent = '';
      renderSchedule();
      if (st) st.textContent = '请先在「通道管理」添加通道';
      return Promise.resolve();
    }
    SCH.channelId = id;
    if (st) st.textContent = '读取中…';
    return NVR.api('GET', '/api/channels/' + id + '/schedule').then(function (r) {
      // 三种状态都可配置：timed（全天录）/ motion（移动侦测触发）/ off
      state.schedule = (r.grid || []).map(function (row) {
        return row.map(function (m) {
          return (m === 'timed' || m === 'motion') ? m : 'off';
        });
      });
      // 只保留周一～周日 7 行，缺的补空、多的丢掉
      while (state.schedule.length < 7) {
        state.schedule.push((state.schedule[0] || new Array(24).fill('off')).slice());
      }
      if (state.schedule.length > 7) state.schedule.length = 7;
      SCH.loaded = true; SCH.dirty = false;
      var ch = r.channel || {};
      if (st) st.textContent = '通道 ' + pad2(ch.idx || 0) + ' · ' + (ch.name || '') + ' 已载入';
      $('#schDirty').textContent = '';
      renderSchedule();
    }).catch(function (e) {
      SCH.loaded = false; SCH.dirty = false;
      state.schedule = emptySchedule();
      renderSchedule();
      if (st) st.textContent = '读取失败：' + (e.message || '未知错误');
      toast('读取录像计划失败：' + (e.message || '未知错误'));
    });
  }

  function saveSchedule() {
    if (!SCH.loaded || !SCH.channelId) { toast('请先选择通道并等待计划载入'); return; }
    var btn = $('#btnSchSave');
    btn.disabled = true; btn.textContent = '保存中…';
    NVR.api('PUT', '/api/channels/' + SCH.channelId + '/schedule', { grid: state.schedule })
      .then(function () {
        SCH.dirty = false;
        $('#schDirty').textContent = '';
        $('#schState').textContent = '已保存并立即生效';
        toast('录像计划已保存并生效');
      })
      .catch(function (e) { toast('保存失败：' + (e.message || '未知错误')); })
      .then(function () { btn.disabled = false; btn.textContent = '保存计划'; });
  }

  /* ==================== 配置：录像状态 ==================== */
  /* 借鉴宇视「录像状态」页的「诊断结果」列，但用白话 + 处置建议，不摆数字码。 */
  var RS = { timer: null, loading: false };

  function rsAgo(ts) {
    if (!ts) return '暂无录像';
    var diff = Date.now() - ts;
    if (diff < 0) return '刚刚';
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
    var d = new Date(ts);
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function renderRecordStatus(r) {
    var sum = r.summary || {};
    var disk = r.disk || {};
    var s = '<div class="rs-card"><b>' + (sum.recording || 0) + '</b><span>正在录像</span></div>' +
      '<div class="rs-card"><b>' + (sum.online || 0) + '/' + (sum.total || 0) + '</b><span>通道在线</span></div>' +
      '<div class="rs-card' + (sum.problems ? ' bad' : '') + '"><b>' + (sum.problems || 0) + '</b><span>需要处理</span></div>' +
      '<div class="rs-card"><b>' + (r.engine && r.engine.running ? '正常' : '未运行') + '</b><span>录像引擎</span></div>' +
      '<div class="rs-note">按周一～周日的录像计划执行' +
        (disk.stopAll ? ' · <b class="rs-bad">空间不足已停录</b>' : '') +
      '</div>';
    $('#rsSummary').innerHTML = s;

    var rows = r.items || [];
    if (!rows.length) {
      $('#rsBody').innerHTML = '<tr><td colspan="8" class="rs-none">还没有添加摄像机，到「通道管理」接入后这里会显示录像状态。</td></tr>';
    } else {
      $('#rsBody').innerHTML = rows.map(function (it) {
        var dg = it.diagnosis || {};
        var stateTxt = it.recording ? '录制中' : (it.standby ? '待机' : '未录');
        var stateCls = it.recording ? 'on' : (dg.level === 'error' ? 'err' : 'idle');
        return '<tr>' +
          '<td><b>' + esc(pad2(it.idx) + ' · ' + it.name) + '</b><div class="rs-sub">' +
            (it.enabled ? '' : '已停用 · ') + (it.online ? '在线' : '离线') + '</div></td>' +
          '<td>' + esc(it.recordModeLabel || '—') + '</td>' +
          '<td>' + esc(it.plan.dayLabel + ' ' + pad2(it.plan.hour) + ':00') +
            '<div class="rs-sub">' + esc(it.plan.modeLabel) + '</div></td>' +
          '<td><span class="rs-state ' + stateCls + '">' + stateTxt + '</span></td>' +
          '<td class="rs-dg"><span class="rs-d ' + esc(dg.level || 'ok') + '">' + esc(dg.text || '—') + '</span>' +
            (dg.hint ? '<div class="rs-hint">' + esc(dg.hint) + '</div>' : '') +
            // 手机上「编码/码率」「最近录像」列会隐藏，异常行把最近录像时间补到诊断第二行
            (dg.level && dg.level !== 'ok'
              ? '<div class="rs-last-mobile">最近录像：' + esc(rsAgo(it.lastRecordAt)) + '</div>' : '') + '</td>' +
          '<td>' + esc(it.codec || '—') + '<div class="rs-sub">' +
            (it.kbps ? it.kbps + ' kbps' : '—') + '</div></td>' +
          '<td>' + esc(rsAgo(it.lastRecordAt)) + '</td>' +
          '<td><button class="lnk-btn rs-go" data-rs-plan="' + it.id + '">计划</button>' +
            '<button class="lnk-btn rs-go" data-rs-live="' + it.id + '">实况</button></td>' +
        '</tr>';
      }).join('');
    }
    $$('#rsBody [data-rs-plan]').forEach(function (b) {
      b.addEventListener('click', function () {
        activateConfigPanel('schedule');
        // 显式带上通道 id：下拉里刚写入的 value 会被 renderSchChannelOptions 的重建覆盖掉
        loadSchedulePage(parseInt(b.dataset.rsPlan, 10) || 0);
      });
    });
    $$('#rsBody [data-rs-live]').forEach(function (b) {
      b.addEventListener('click', function () {
        switchPage('live');
        var item = document.querySelector('#liveTree .ch-item[data-id="' + b.dataset.rsLive + '"]');
        if (item) item.click();
      });
    });
    $('#rsAt').textContent = '更新于 ' + new Date(r.at || Date.now()).toLocaleTimeString('zh-CN', { hour12: false });
  }

  function loadRecordStatusPage() {
    if (RS.loading) return Promise.resolve();
    RS.loading = true;
    return NVR.api('GET', '/api/record/status').then(function (r) {
      renderRecordStatus(r);
    }).catch(function (e) {
      $('#rsSummary').innerHTML = '';
      $('#rsBody').innerHTML = '<tr><td colspan="8" class="rs-none">读取失败：' + esc(e.message || '未知错误') + '</td></tr>';
    }).then(function () { RS.loading = false; });
  }

  function setRsAuto(on) {
    if (RS.timer) { clearInterval(RS.timer); RS.timer = null; }
    if (on) RS.timer = setInterval(function () {
      if (state.page === 'config' && $('#panel-recordstatus').classList.contains('active') && !RS.loading) {
        loadRecordStatusPage();
      }
    }, 15000);
  }

  /* ==================== 回放：月历（有录像的日期高亮） ==================== */
  var CAL = { key: '', days: {}, loading: false };
  var CAL_WEEK = ['日', '一', '二', '三', '四', '五', '六'];
  // 折叠状态本地记住：刷新/切页回来保持用户上次的选择（默认展开）
  var CAL_FOLD_KEY = 'nvr.pbCalFold';
  function calFoldOpen() {
    try { return localStorage.getItem(CAL_FOLD_KEY) !== '0'; } catch (e) { return true; }
  }
  function applyCalFold() {
    var fold = $('#calFold');
    if (fold) fold.setAttribute('aria-expanded', calFoldOpen() ? 'true' : 'false');
  }
  function toggleCalFold() {
    var open = !calFoldOpen();
    try { localStorage.setItem(CAL_FOLD_KEY, open ? '1' : '0'); } catch (e) {}
    applyCalFold();
  }
  // 折叠头上的「当前日期」：收起后仍能一眼看到在看哪天，不用展开
  function paintCalFoldCur() {
    var el = $('#calFoldCur');
    if (!el) return;
    var d = state.pbDate;
    el.textContent = (d.getMonth() + 1) + '月' + pad2(d.getDate()) + '日';
  }

  function calKey(chId) {
    return chId + '|' + dateStr(state.pbDate).slice(0, 7);
  }

  function renderCalendar() {
    // 0.3.68：折叠头是静态 DOM，只重写日历体，避免把标题行和绑定一起冲掉
    var box = $('#calBody');
    if (!box) return;
    paintCalFoldCur();
    var y = state.pbDate.getFullYear(), m = state.pbDate.getMonth();
    var first = new Date(y, m, 1).getDay();
    var days = new Date(y, m + 1, 0).getDate();
    var today = dateStr(new Date()), sel = dateStr(state.pbDate);
    var html = '<div class="cal-head">' +
      '<button class="cal-nav" data-cal-move="-1" title="上个月">&#8249;</button>' +
      '<b>' + y + ' 年 ' + (m + 1) + ' 月</b>' +
      '<button class="cal-nav" data-cal-move="1" title="下个月">&#8250;</button>' +
      '</div><div class="cal-grid">' + CAL_WEEK.map(function (w) {
        return '<span class="cal-wk">' + w + '</span>';
      }).join('');
    for (var i = 0; i < first; i++) html += '<span class="cal-empty"></span>';
    for (var d = 1; d <= days; d++) {
      var ds = y + '-' + pad2(m + 1) + '-' + pad2(d);
      var cls = 'cal-day';
      if (CAL.days[ds]) cls += ' has-rec';
      if (ds === today) cls += ' today';
      if (ds === sel) cls += ' sel';
      html += '<button class="' + cls + '" data-cal-date="' + ds + '"' +
        ' title="' + (CAL.days[ds] ? CAL.days[ds] + ' 段录像' : '无录像') + '">' + d + '</button>';
    }
    html += '</div><div class="cal-foot"><i class="cal-dot"></i> 有录像的日期</div>';
    box.innerHTML = html;

    $$('#pbCal [data-cal-date]').forEach(function (b) {
      b.addEventListener('click', function () {
        var p = b.dataset.calDate.split('-');
        state.pbDate = new Date(+p[0], +p[1] - 1, +p[2]);
        renderPlayback();
        toast('切换到 ' + b.dataset.calDate);
      });
    });
    $$('#pbCal [data-cal-move]').forEach(function (b) {
      b.addEventListener('click', function () {
        var delta = Number(b.dataset.calMove);
        state.pbDate = new Date(y, m + delta, 1);
        renderPlayback();   // 月份变了，renderPlayback 里的 refreshCalendar 会自己重新拉数据
      });
    });
  }

  function refreshCalendar(force) {
    var ids = pbChs();
    var chId = ids.length ? ids[0] : state.pbCh;
    var key = calKey(chId);
    renderCalendar();
    if (!force && key === CAL.key) return;
    if (CAL.loading) return;
    CAL.key = key;
    // 还没选通道时 channel=0 在后端只会回 404，没必要先发一次再吞掉错误
    if (!chId) { CAL.days = {}; CAL.loading = false; renderCalendar(); return; }
    CAL.loading = true;
    var month = dateStr(state.pbDate).slice(0, 7);
    NVR.api('GET', '/api/playback/calendar?channel=' + encodeURIComponent(chId) + '&month=' + month)
      .then(function (r) {
        CAL.days = {};
        (r.days || []).forEach(function (d) { CAL.days[d.date] = d.segments; });
        if (calKey(chId) === key) renderCalendar();
      }).catch(function () {
        if (calKey(chId) === key) { CAL.days = {}; renderCalendar(); }
      }).then(function () { CAL.loading = false; });
  }

  /* ==================== 配置：存储 / 网络（真实飞牛系统数据） ==================== */
  var SYS = { storage: null, settings: null, network: null, host: null };

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    var u = ['KB', 'MB', 'GB', 'TB', 'PB'], i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + ' ' + u[i];
  }

  function kv(label, value, cls) {
    return '<div class="kv"><span>' + esc(label) + '</span><b class="' + (cls || '') + '">' + value + '</b></div>';
  }

  function loadStoragePage() {
    $('#storageHost').textContent = '读取中…';
    return Promise.all([
      NVR.api('GET', '/api/system/storage'),
      NVR.api('GET', '/api/system/settings'),
      NVR.api('GET', '/api/system/host'),
      NVR.api('GET', '/api/system/archive').catch(function () { return null; }),
    ]).then(function (r) {
      SYS.storage = r[0]; SYS.settings = r[1]; SYS.host = r[2]; SYS.archive = r[3];
      renderStorage();
    }).catch(function (e) {
      $('#stAvail').textContent = '读取失败';
      $('#stTotal').textContent = '';
      $('#stEstimate').className = 'st-est muted';
      $('#stEstimate').textContent = e.message;
      toast('读取存储信息失败：' + e.message);
    });
  }

  function renderStorage() {
    var s = SYS.storage, set = SYS.settings, host = SYS.host;
    if (!s || !set || !host) return;
    var cfg = set.settings, opt = set.options || {};

    $('#storageHost').textContent = (host.platform.onFnos ? '飞牛 NAS' : '本机') + ' · ' + host.platform.hostname;

    var alert = $('#storageAlert');
    var ds = s.diskState || {};
    if (ds.alert) {
      alert.hidden = false; alert.className = 'sys-alert warn'; alert.textContent = ds.alert;
    } else if (!host.platform.onFnos) {
      alert.hidden = false; alert.className = 'sys-alert info';
      alert.textContent = '当前运行在本机开发环境，容量取自本机磁盘；安装到飞牛后会显示真实存储空间与已授权共享目录。';
    } else { alert.hidden = true; }

    /* 首屏：只看录像目录所在的一块盘 */
    var vols = s.volumes || [];
    var vol = vols.filter(function (v) { return v.isVideoVolume; })[0] || vols[0] || null;
    var pct = Number(vol ? vol.usedPercent : (s.disk ? s.disk.usedPercent : 0)) || 0;
    var avail = vol ? vol.avail : (s.disk ? s.disk.avail : 0);
    var total = vol ? vol.total : (s.disk ? s.disk.total : 0);
    $('#stVolLabel').textContent = '录像盘' + (vol && vol.mount ? ' · ' + vol.mount : '');
    $('#stAvail').textContent = total ? (fmtBytes(avail) + ' 可用') : '—';
    $('#stTotal').textContent = total ? ('共 ' + fmtBytes(total) + ' · 已用 ' + pct.toFixed(1) + '%') : '';
    $('#stBarWrap').className = 'bar' + (pct >= 85 ? ' warn' : '');
    $('#stBar').style.width = Math.min(100, pct).toFixed(1) + '%';
    $('#stVideoPath').textContent = '录像目录：' + s.videoDir;

    // 录像目录候选（飞牛已授权 + 可写校验）
    var sel = $('#stVideoDir');
    var list = set.videoDirs || [];
    if (!list.some(function (x) { return x.path === s.videoDir; })) {
      list = list.concat([{ path: s.videoDir, label: s.videoDir, writable: true, source: '当前生效' }]);
    }
    sel.innerHTML = list.map(function (x) {
      return '<option value="' + esc(x.path) + '">' + esc(x.label) +
        (x.needCreate ? '（需先在飞牛创建）' : (x.writable ? '' : '（不可写）')) + '</option>';
    }).join('') + '<option value="__custom__">自定义路径…</option>';
    sel.value = s.videoDir;
    $('#stVideoDirCustom').value = '';
    $('#stVideoDirCustom').hidden = true;

    $('#stRetention').value = cfg.retentionDays;
    $$('input[name="stFull"]').forEach(function (r) { r.checked = (r.value === cfg.diskFullPolicy); });
    $('#stStorageMaxGB').value = cfg.storageMaxGB || 0;
    var quota = $('#stQuotaUsed');
    var maxGB = Number(cfg.storageMaxGB) || 0;
    if (maxGB > 0 && ds) {
      var usedGB = (ds.nvrBytes || 0) / 1073741824;
      var pctQ = Math.min(100, (usedGB / maxGB) * 100);
      quota.className = 'st-quota' + (usedGB >= maxGB ? ' warn' : '');
      quota.textContent = '当前 NVR 已用 ' + usedGB.toFixed(2) + ' GB / 上限 ' + maxGB + ' GB（' + pctQ.toFixed(1) + '%）';
    } else {
      quota.className = 'st-quota muted';
      quota.textContent = '未限制：NVR 沿用整盘 85% 循环覆盖策略';
    }
    $('#stSegment').innerHTML = (opt.segments || [1, 2, 5, 10, 15, 30, 60]).map(function (n) {
      return '<option value="' + n + '"' + (Number(n) === cfg.segmentMinutes ? ' selected' : '') + '>' + n + ' 分钟</option>';
    }).join('');
    var tzNames = { auto: '跟随飞牛系统时区', 'Asia/Shanghai': '中国标准时间 (UTC+8)', UTC: 'UTC',
      'Asia/Hong_Kong': '中国香港时间', 'Asia/Taipei': '中国台北时间' };
    $('#stTimezone').innerHTML = (opt.timezones || Object.keys(tzNames)).map(function (t) {
      return '<option value="' + esc(t) + '"' + (t === cfg.timezone ? ' selected' : '') + '>' + esc(tzNames[t] || t) + '</option>';
    }).join('');

    var est = s.estimate;
    var estEl = $('#stEstimate');
    estEl.className = 'st-est' + (est ? '' : ' muted');
    estEl.textContent = est
      ? (est.basis === 'history'
        ? '按最近 7 天录像量估算，剩余空间还能录约 ' + Math.max(1, est.days) + ' 天'
        : '暂无录像，按 ' + s.channelCount + ' 路 × 4 Mbps 估算，还能录约 ' + Math.max(1, est.days) + ' 天')
      : '添加通道并开始录像后自动估算可录天数';

    renderArchive(SYS.archive);
  }

  /* ---------------- 存储管理 · 录像归档 ---------------- */

  function renderArchive(ar) {
    if (!ar || !ar.config) {
      var el = $('#arStats');
      if (el) { el.className = 'st-quota muted'; el.textContent = '归档设置读取不可用（旧版后端？）'; }
      return;
    }
    var cfg = ar.config;
    $$('input[name="arMode"]').forEach(function (r) { r.checked = (r.value === cfg.mode); });
    var sel = $('#arFsDir');
    var list = (ar.videoDirs || []).map(function (x) { return x.path; });
    if (cfg.fsDir && list.indexOf(cfg.fsDir) < 0) list.unshift(cfg.fsDir);
    sel.innerHTML = '<option value="">（未选择，手动填下方路径）</option>' + list.map(function (p) {
      return '<option value="' + esc(p) + '">' + esc(p) + '</option>';
    }).join('') + '<option value="__custom__">自定义路径…</option>';
    var custom = $('#arFsDirCustom');
    if (cfg.fsDir && list.indexOf(cfg.fsDir) >= 0) {
      sel.value = cfg.fsDir; custom.hidden = true; custom.value = '';
    } else if (cfg.fsDir) {
      sel.value = '__custom__'; custom.hidden = false; custom.value = cfg.fsDir;
    } else {
      sel.value = ''; custom.hidden = true; custom.value = '';
    }
    $('#arHotMaxGB').value = cfg.hotMaxGB;
    $('#arKeepDays').value = cfg.keepDays;
    $('#arClipMaxMin').value = cfg.clipMaxMin;
    renderArchiveStats(ar.stats, cfg);
  }

  function renderArchiveStats(st, cfg) {
    var el = $('#arStats');
    if (!el) return;
    if (!st) { el.className = 'st-quota muted'; el.textContent = '归档状态读取失败'; return; }
    var gb = function (b) { return (Number(b || 0) / 1073741824).toFixed(2) + ' GB'; };
    var parts = [];
    parts.push('归档 ' + ((st.archived && st.archived.files) || 0) + ' 段 / ' + gb(st.archived && st.archived.bytes));
    parts.push('待归档 ' + ((st.pending && st.pending.files) || 0) + ' 段 / ' + gb(st.pending && st.pending.bytes));
    if (st.failed && st.failed.files) parts.push('失败重试 ' + st.failed.files + ' 段');
    if (st.missing && st.missing.files) parts.push('未归档缺失 ' + st.missing.files + ' 段');
    parts.push('本地 ' + gb(st.local && st.local.bytes) + '（上限 ' + (cfg && cfg.hotMaxGB > 0 ? cfg.hotMaxGB + ' GB' : '不限') + '）');
    if (st.lastOkAt) parts.push('上次成功 ' + new Date(st.lastOkAt).toLocaleString());
    if (st.lastError) parts.push('最近错误：' + st.lastError);
    var bad = (st.missing && st.missing.files) || (Number(st.consecutiveFail) || 0) >= 3;
    el.className = 'st-quota' + (bad ? ' warn' : (st.enabled ? '' : ' muted'));
    el.textContent = parts.join(' · ');
  }

  function archiveDirValue() {
    var v = $('#arFsDir').value;
    return v === '__custom__' ? $('#arFsDirCustom').value.trim() : v;
  }

  function saveArchive() {
    var mode = ($$('input[name="arMode"]').filter(function (r) { return r.checked; })[0] || {}).value || 'off';
    var btn = $('#btnArchiveSave');
    btn.disabled = true; btn.textContent = '保存中…';
    NVR.api('PUT', '/api/system/archive', {
      mode: mode, fsDir: archiveDirValue(),
      hotMaxGB: $('#arHotMaxGB').value, keepDays: $('#arKeepDays').value,
      clipMaxMin: $('#arClipMaxMin').value,
    }).then(function (r) {
      SYS.archive = r; renderArchive(r);
      toast(mode === 'fs' ? '归档已启用：封口的分段将自动拷贝到归档目录' : '归档已关闭（本地录像不受影响）');
    }).catch(function (e) {
      toast('保存归档设置失败：' + e.message);
    }).then(function () {
      btn.disabled = false; btn.textContent = '保存归档设置';
    });
  }

  function testArchive() {
    var dir = archiveDirValue();
    if (!dir) { toast('请先选择或填写归档目录'); return; }
    var btn = $('#btnArchiveTest');
    btn.disabled = true; btn.textContent = '测试中…';
    NVR.api('POST', '/api/system/archive/test', { fsDir: dir }).then(function (r) {
      toast(r.ok ? (r.message || '测试写入成功') : ('测试写入失败：' + (r.error || '未知原因')));
    }).catch(function (e) {
      toast('测试写入失败：' + e.message);
    }).then(function () {
      btn.disabled = false; btn.textContent = '测试写入';
    });
  }

  function runArchive() {
    var btn = $('#btnArchiveRun');
    btn.disabled = true; btn.textContent = '归档中…';
    NVR.api('POST', '/api/system/archive/run', {}).then(function (r) {
      toast(r.message || '已执行');
      return loadStoragePage();
    }).catch(function (e) {
      toast('立即归档失败：' + e.message);
    }).then(function () {
      btn.disabled = false; btn.textContent = '立即归档';
    });
  }

  function backfillArchive() {
    NVR.api('POST', '/api/system/archive/backfill', {}).then(function (r) {
      toast(r.message || '已加入队列');
      return loadStoragePage();
    }).catch(function (e) {
      toast('存量回填失败：' + e.message);
    });
  }

  function saveStorage() {
    var sel = $('#stVideoDir');
    var dir = sel.value === '__custom__' ? $('#stVideoDirCustom').value.trim() : sel.value;
    if (!dir) { toast('请选择或填写录像目录'); return; }
    var policy = ($$('input[name="stFull"]').filter(function (r) { return r.checked; })[0] || {}).value || 'overwrite';
    var btn = $('#btnStorageSave');
    btn.disabled = true; btn.textContent = '保存中…';
    NVR.api('PUT', '/api/system/settings', {
      VIDEO_DIR: dir,
      RETENTION_DAYS: $('#stRetention').value,
      DISK_FULL_POLICY: policy,
      STORAGE_MAX_GB: $('#stStorageMaxGB').value,
      SEGMENT_MINUTES: $('#stSegment').value,
      TIMEZONE: $('#stTimezone').value,
    }).then(function (r) {
      toast(r.message || '已保存');
      return loadStoragePage();
    }).catch(function (e) {
      toast('保存失败：' + e.message);
    }).then(function () {
      btn.disabled = false; btn.textContent = '保存并应用';
    });
  }

  function loadNetworkPage() {
    $('#networkHost').textContent = '读取中…';
    return Promise.all([
      NVR.api('GET', '/api/system/network'),
      NVR.api('GET', '/api/system/settings'),
      NVR.api('GET', '/api/system/host'),
    ]).then(function (r) {
      SYS.network = r[0]; SYS.settings = r[1]; SYS.host = r[2];
      renderNetwork();
    }).catch(function (e) {
      toast('读取网络信息失败：' + e.message);
    });
  }

  function renderNetwork() {
    var n = SYS.network, set = SYS.settings, host = SYS.host;
    if (!n || !set || !host) return;
    var cfg = set.settings;

    $('#networkHost').textContent = (host.platform.onFnos ? '飞牛 NAS' : '本机') + ' · ' + esc(n.hostname);

    $('#netAltPort').value = cfg.altPort;
    $('#netRtspPort').value = cfg.rtspPort;
    $('#netHlsPort').value = cfg.hlsPort;
    $('#netApiPort').value = cfg.apiPort;
    $('#netRtspProxy').checked = cfg.rtspProxy !== false;
    var idle = $('#netRtspProxyIdle');
    if (idle) idle.value = cfg.rtspProxyIdle || 20;
    var pbi = $('#netPlaybackIndex');
    if (pbi) pbi.checked = cfg.playbackIndex !== false;
    var ast = $('#netAutoSyncTime');
    if (ast) ast.checked = cfg.autoSyncTime === true;
    var asth = $('#netAutoSyncThreshold');
    if (asth) asth.value = cfg.autoSyncTimeThreshold || 60;
    var asti = $('#netAutoSyncInterval');
    if (asti) asti.value = cfg.autoSyncTimeInterval || 6;
    $('#netHttps').checked = !!cfg.httpsEnabled;
    $('#netHttpsPort').value = cfg.httpsPort || 8443;
    $('#netHttpMode').value = cfg.httpMode === 'redirect' ? 'redirect' : 'both';
    var tls = n.tls || {};
    var hs = $('#netHttpsState');
    if (tls.enabled) {
      hs.textContent = '当前已启用 · 端口 ' + tls.port +
        (tls.selfSigned ? ' · 自签名证书（浏览器首次访问点「继续」即可）' : ' · 正式证书');
    } else if (cfg.httpsEnabled) {
      hs.textContent = '已开启但未生效：可能端口被占用或证书生成失败，重启应用后查看日志';
    } else {
      hs.textContent = '当前未启用';
    }
    $('#netOnvif').checked = cfg.onvifDiscover;
    if ($('#netIpFollow')) $('#netIpFollow').checked = cfg.ipFollow !== false;
    $('#netScanSubnets').value = cfg.scanSubnets || '';
    $('#netScanPorts').value = cfg.scanPorts || '554';
    $('#netScanMaxHosts').value = cfg.scanMaxHosts || 512;
    $('#netProbeTimeout').value = cfg.probeTimeoutMs || 5000;
    $('#netDefaultRecord').checked = !!cfg.defaultRecord;
    $('#netProbeRequire').value = cfg.probeRequire || 'warn';

    $('#netAccessCard').innerHTML = renderAccessCard(n);
    $('#netConfigFile').textContent = '配置真源：' + cfg.file;
  }

  // 普通用户最关心的「从哪里打开系统」：主地址大字号置顶、一键复制，术语全去掉
  function renderAccessCard(n) {
    var urls = n.urls || [];
    if (!urls.length) {
      return '<div class="scan-empty">没有可用的访问地址，请检查飞牛网络连接</div>';
    }
    var primary = urls.filter(function (u) { return u.family === 'IPv4'; })[0] || urls[0];
    var engine = n.service.mediamtx.running;
    var head = '<div class="access-engine">' +
      '<span class="status ' + (engine ? 'online' : 'disabled') + '">' +
      (engine ? '视频服务正常' : '视频服务未启动') + '</span>' +
      (engine ? '' : '<span class="tip q-tip">稍等或重启应用即可，不影响下面的访问地址</span>') + '</div>';
    var hero = '<div class="access-hero">' +
      '<span class="access-tag">主地址</span>' +
      '<a href="' + esc(primary.url) + '" target="_blank" rel="noopener" class="access-url">' + esc(primary.url) + '</a>' +
      '<button class="tb-btn access-copy" type="button" data-url="' + esc(primary.url) + '">复制</button>' +
      '</div>';
    var secure = '';
    var hl = n.httpsUrls || [];
    if (hl.length) {
      secure = '<div class="access-secure">' +
        '<span class="access-tag sub">加密</span>' +
        '<a href="' + esc(hl[0].url) + '" target="_blank" rel="noopener" class="access-url">' + esc(hl[0].url) + '</a>' +
        '<button class="tb-btn access-copy" type="button" data-url="' + esc(hl[0].url) + '">复制</button>' +
        '<span class="tip" id="netCertNote">' + (n.tls && n.tls.selfSigned ? '自签名证书，首次打开点「继续」' : '正式证书') + '</span>' +
        '</div>';
    }
    return head + hero + secure;
  }

  function saveNetwork() {
    if ($('#netHttpMode').value === 'redirect') {
      confirmModal('切换为仅 HTTPS 入口',
        '「明文 HTTP 入口」切换为“只跳转”后，http:// 只返回 301，页面必须走 https://。' +
        '请先确认浏览器能打开 https://<本机地址>:8443 并接受证书（自签证书会提示不信任），否则飞牛应用中心的「打开」可能进不去。' +
        '若误设进不去：在应用设置里关闭 HTTPS 后重启，明文入口会自动恢复。此配置更改不可撤销，只能再次手动改回。确定继续？', doSaveNetwork);
      return;
    }
    doSaveNetwork();
  }

  function doSaveNetwork() {
    var btn = $('#btnNetworkSave');

    btn.disabled = true; btn.textContent = '保存中…';
    NVR.api('PUT', '/api/system/settings', {
      ALT_PORT: $('#netAltPort').value,
      HTTPS_ENABLED: $('#netHttps').checked ? '1' : '0',
      HTTPS_PORT: $('#netHttpsPort').value,
      HTTP_MODE: $('#netHttpMode').value,
      RTSP_PORT: $('#netRtspPort').value,
      HLS_PORT: $('#netHlsPort').value,
      API_PORT: $('#netApiPort').value,
      RTSP_PROXY: $('#netRtspProxy').checked ? '1' : '0',
      RTSP_PROXY_IDLE: ($('#netRtspProxyIdle') && $('#netRtspProxyIdle').value) || '20',
      PLAYBACK_INDEX: ($('#netPlaybackIndex') && $('#netPlaybackIndex').checked) ? '1' : '0',
      ONVIF_DISCOVER: $('#netOnvif').checked ? '1' : '0',
      IP_FOLLOW: ($('#netIpFollow') && $('#netIpFollow').checked) ? '1' : '0',
      SCAN_SUBNETS: $('#netScanSubnets').value,
      SCAN_PORTS: $('#netScanPorts').value,
      SCAN_MAX_HOSTS: $('#netScanMaxHosts').value,
      PROBE_TIMEOUT_MS: $('#netProbeTimeout').value,
      DEFAULT_RECORD: $('#netDefaultRecord').checked ? '1' : '0',
      PROBE_REQUIRE: $('#netProbeRequire').value,
      AUTO_SYNC_TIME: $('#netAutoSyncTime').checked ? '1' : '0',
      AUTO_SYNC_TIME_THRESHOLD: ($('#netAutoSyncThreshold') && $('#netAutoSyncThreshold').value) || '60',
      AUTO_SYNC_TIME_INTERVAL: ($('#netAutoSyncInterval') && $('#netAutoSyncInterval').value) || '6',
    }).then(function (r) {
      toast(r.message || '已保存');
      return loadNetworkPage();
    }).catch(function (e) {
      toast('保存失败：' + e.message);
    }).then(function () {
      btn.disabled = false; btn.textContent = '保存';
    });
  }

  /* ==================== 配置：转码设置（真实组件状态 + 可调整参数） ==================== */
  function loadTranscodePage() {
    return Promise.all([
      NVR.api('GET', '/api/transcode/status'),
      NVR.api('GET', '/api/system/settings'),
    ]).then(function (r) {
      SYS.tc = r[0]; SYS.settings = r[1];
      renderTranscode();
    }).catch(function (e) {
      $('#tcState').innerHTML = '<div class="scan-empty">读取失败：' + esc(e.message) + '</div>';
      toast('读取转码状态失败：' + e.message);
    });
  }

  // 与后端 PRESETS 一致：点预设只填数值，真正生效以保存后的具体数值为准
  var TC_PRESETS = {
    low: { scale: 360, fps: 15, bitrate: 800, maxrate: 1000 },
    standard: { scale: 720, fps: 25, bitrate: 2500, maxrate: 3000 },
    high: { scale: 1080, fps: 25, bitrate: 4500, maxrate: 5500 }
  };

  function renderTranscode() {
    var t = SYS.tc, set = SYS.settings;
    if (!t || !set) return;
    var cfg = set.settings;
    var badge = $('#tcComponent');
    badge.textContent = t.available ? '转码组件已内置' : '转码组件不可用';
    badge.className = 'host-badge' + (t.available ? '' : ' warn');

    var out = t.output || {};
    var b = t.cpu || {};
    var srcTxt = { auto: '自动（子码流优先）', sub: '只用子码流', main: '只用主码流' }[t.source] || t.source;
    var ac = t.accel || {};
    var acTxt = ac.mode === 'off'
      ? '已关闭（CPU 软编）'
      : ac.ok
        ? '已启用 GPU 编码（VAAPI · ' + esc(ac.device || '') + '）'
        : '未启用（' + esc(ac.reason || '不可用') + '，走 CPU 软编）';
    $('#tcState').innerHTML =
      kv('转码组件', t.available ? '已内置，可用' : '不可用（' + esc(t.reason || '未知') + '）') +
      kv('硬件加速', acTxt) +
      kv('流媒体引擎', t.engineRunning ? '运行中' : '未运行（停止 → 启动后生效）') +
      kv('正在转码', t.count + ' / ' + t.effectiveMaxSessions + ' 路');

    $('#tcAdvOut').textContent = '当前输出：' + (out.scale ? out.scale + 'P' : '原始分辨率') +
      ' / ' + out.fps + ' 帧 / ' + (out.bitrate / 1000).toFixed(1) + '~' +
      (out.maxrate / 1000).toFixed(1) + 'M；输入：' + srcTxt;

    var rows = t.running || [];
    $('#tcRunningWrap').hidden = !rows.length;
    $('#tcRunningBody').innerHTML = rows.length ? rows.map(function (s) {
      return '<tr><td>通道 ' + pad2(s.idx) + '</td>' +
        '<td>' + (s.kind === 'playback' ? '回放兼容' : '实况预览') + '</td>' +
        '<td>' + (s.stream === 'sub' ? '子码流' : '主码流') + '</td>' +
        '<td>' + (s.accel === 'vaapi' ? 'GPU' : 'CPU') + '</td>' +
        '<td>' + (s.viewers || 0) + ' 个</td>' +
        '<td>' + (s.readers >= 0 ? s.readers + ' 人' : '—') + '</td>' +
        '<td>' + Math.max(0, Math.round((Date.now() - s.startedAt) / 1000)) + ' 秒</td>' +
        '<td><button class="tb-btn" data-tc-key="' + esc(s.key) + '">停止</button></td></tr>';
    }).join('') : '';
    $('#btnTcStopAll').disabled = !rows.length;

    $('#tcMax').value = cfg.transcodeMax;
    $('#tcQuality').value = cfg.transcodeQuality;
    $('#tcIdle').value = cfg.transcodeIdle;
    $('#tcGrace').value = cfg.transcodeGrace;
    $('#tcScale').value = cfg.transcodeScale;
    $('#tcFps').value = cfg.transcodeFps;
    $('#tcBitrate').value = cfg.transcodeBitrate;
    $('#tcMaxrate').value = cfg.transcodeMaxrate;
    $('#tcCpuPercent').value = cfg.transcodeCpuPercent;
    $('#tcSource').value = cfg.transcodeSource;
    $('#tcAccel').value = cfg.transcodeAccel || 'auto';

    // 画面档位高亮：与当前保存的 quality 对应
    $$('[data-tc-preset]').forEach(function (b) {
      b.classList.toggle('active', b.dataset.tcPreset === cfg.transcodeQuality);
    });
  }

  function saveTranscode() {
    var btn = $('#btnTcSave');
    btn.disabled = true; btn.textContent = '保存中…';
    NVR.api('PUT', '/api/system/settings', {
      TRANSCODE_MAX: $('#tcMax').value,
      TRANSCODE_QUALITY: $('#tcQuality').value,
      TRANSCODE_IDLE: $('#tcIdle').value,
      TRANSCODE_GRACE: $('#tcGrace').value,
      TRANSCODE_SCALE: $('#tcScale').value,
      TRANSCODE_FPS: $('#tcFps').value,
      TRANSCODE_BITRATE: $('#tcBitrate').value,
      TRANSCODE_MAXRATE: $('#tcMaxrate').value,
      TRANSCODE_CPU_PERCENT: $('#tcCpuPercent').value,
      TRANSCODE_SOURCE: $('#tcSource').value,
      TRANSCODE_ACCEL: $('#tcAccel').value
    }).then(function () {
      toast('已保存并即时生效（正在转码的路次不重启）');
      return loadTranscodePage();
    }).catch(function (e) {
      toast('保存失败：' + e.message);
    }).then(function () {
      btn.disabled = false; btn.textContent = '保存并应用';
    });
  }

  /* ==================== 配置：系统信息（真实内核 / 宿主状态） ==================== */
  function fmtUptime(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    var d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
    return (d ? d + ' 天 ' : '') + h + ' 小时 ' + m + ' 分';
  }

  function loadSystemPage() {
    $('#sysHost').textContent = '读取中…';
    $('#sysVer').textContent = 'v—';
    return Promise.all([
      NVR.api('GET', '/api/system/info'),
      NVR.api('GET', '/api/system/host'),
      NVR.api('GET', '/api/live/status').catch(function () { return null; }),
    ]).then(function (r) {
      SYS.sysInfo = r[0]; SYS.host = r[1];
      renderSystemInfo(r[2]);
    }).catch(function (e) {
      $('#sysInfo').innerHTML = '<div><span>读取失败</span><b>' + esc(e.message) + '</b></div>';
      toast('读取系统信息失败：' + e.message);
    });
  }

  function infoCard(label, value) {
    return '<div><span>' + esc(label) + '</span><b>' + esc(value) + '</b></div>';
  }

  function renderSystemInfo(live) {
    var i = SYS.sysInfo, host = SYS.host;
    if (!i || !host) return;
    var chAll = (NVR.channels || []).length;
    var online = live && live.items ? live.items.filter(function (x) { return x.online; }).length
      : (NVR.channels || []).filter(function (c) { return c.online; }).length;
    var cap = i.capabilities || {};
    $('#sysHost').textContent = (host.platform.onFnos ? '飞牛 NAS' : '本机') + ' · ' + i.hostname;
    $('#sysVer').textContent = 'v' + i.version;
    $('#sysVer').title = 'OneNVR 版本 v' + i.version;
    $('#sysInfo').innerHTML =
      infoCard('主机名', i.hostname) +
      infoCard('操作系统', host.platform.osName + ' · ' + i.platform) +
      infoCard('软件版本', 'v' + i.version + '（自研内核）') +
      infoCard('Node 运行时', i.node) +
      infoCard('处理器', (i.cpu && i.cpu.model ? i.cpu.model : '—') + ' · ' + (i.cpu ? i.cpu.cores : 0) + ' 核') +
      infoCard('内存占用', (i.memory ? i.memory.usedPercent : 0) + '% · ' + fmtBytes(i.memory ? i.memory.used : 0)) +
      infoCard('已运行', fmtUptime(i.serverUptime)) +
      infoCard('已接入通道', chAll + ' 路（' + online + ' 在线）') +
      infoCard('录像引擎', (cap.mediamtx && cap.mediamtx.running) ? 'MediaMTX 运行中' : 'MediaMTX 未启动') +
      infoCard('录像状态', (function () {
        var r = i.recording;
        if (!r || !Array.isArray(r.stalled)) return '—';
        if (!r.stalled.length) return '正常';
        return r.stalled.length + ' 路可能停滞（' + r.stalled.map(function (n) { return 'ch' + pad2(n); }).join('、') + '）';
      })()) +
      infoCard('系统时区', host.platform.timezone || i.timezone || '—');

    var p = host.paths || {};
    $('#sysPaths').innerHTML =
      kv('程序目录', esc(p.appDest || '—')) +
      kv('应用数据目录', esc(p.pkgVar || i.paths.dataDir)) +
      kv('配置目录', esc(p.pkgEtc || '—')) +
      kv('录像目录', esc(p.videoDir || i.paths.videoDir)) +
      kv('配置真源', esc(host.settingsFile)) +
      kv('已授权共享目录', esc((p.sharePaths || []).join('、') || '未声明'));
  }

  function exportConfig() {
    NVR.api('GET', '/api/system/backup').then(function (b) {
      var blob = new Blob([JSON.stringify(b, null, 2)], { type: 'application/json;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'nvr-config-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.json';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      toast('已导出配置（通道、用户、设置、nvr.conf）');
    }).catch(function (e) { toast('导出失败：' + e.message); });
  }

  function restoreConfig(file) {
    var reader = new FileReader();
    reader.onload = function () {
      var obj;
      try { obj = JSON.parse(String(reader.result)); } catch (e) { toast('文件不是合法 JSON'); return; }
      confirmModal('导入配置文件',
        '导入会覆盖当前全部配置（通道、用户、系统设置与 nvr.conf），写入后立即生效。' +
        '原有配置不可撤销地丢失，除非事先另行备份。确定继续导入？', function () { doRestoreConfig(obj); });
      return;
    };
    function doRestoreConfig(obj) {
      NVR.api('POST', '/api/system/restore', obj).then(function (r) {
        openModal('配置已恢复',
          '<p style="font-size:13px;color:#c2cfdd;line-height:1.9">' + esc(r.message || '配置已恢复，请重启应用。') + '</p>',
          '<button class="tb-btn primary" data-close data-restart>知道了，刷新页面</button>');
        var btn = document.querySelector('[data-restart]');
        if (btn) btn.addEventListener('click', function () { location.reload(); });
      }).catch(function (e) { toast('恢复失败：' + e.message); });
    };
    reader.readAsText(file);
  }

  /* ==================== 配置：用户管理（真实 /api/users） ==================== */
  var USER_ROLE = { admin: '超级管理员', operator: '操作员', viewer: '普通用户' };

  function userById(id) {
    for (var i = 0; i < USERS.length; i++) if (USERS[i].id === id) return USERS[i];
    return null;
  }

  function loadUsersPage() {
    var tb = $('#userBody');
    if (tb) tb.innerHTML = '<tr><td colspan="5" class="muted">读取中…</td></tr>';
    loadRecoveryPanel();
    return NVR.api('GET', '/api/users').then(function (r) {
      USERS = r.items || [];
      renderUsers();
    }).catch(function (e) {
      var msg = e.status === 403 ? '仅管理员可以查看与管理用户' : ('读取失败：' + (e.message || '未知错误'));
      if (tb) tb.innerHTML = '<tr><td colspan="5" class="muted">' + esc(msg) + '</td></tr>';
      toast(msg);
    });
  }

  function renderUsers() {
    var tb = $('#userBody');
    var me = (window.NVR && NVR.user) || {};
    tb.innerHTML = USERS.map(function (u) {
      var isMe = u.id === me.id;
      var scope = u.channelScope ? ('通道 ' + esc(String(u.channelScope))) : '全部通道';
      return '<tr>' +
        '<td>' + esc(u.username) + (isMe ? ' <span class="tag blue">当前登录</span>' : '') + '</td>' +
        '<td><span class="tag ' + (u.role === 'admin' ? 'blue' : 'grey') + '">' +
          (USER_ROLE[u.role] || esc(u.role)) + '</span></td>' +
        '<td>' + scope + '</td>' +
        '<td><span class="status ' + (u.enabled ? 'online' : 'disabled') + '">' +
          (u.enabled ? '启用' : '停用') + '</span></td>' +
        '<td>' +
          '<span class="act" data-ua="pwd" data-id="' + u.id + '">改密码</span>' +
          '<span class="act" data-ua="edit" data-id="' + u.id + '">编辑</span>' +
          (isMe ? '' : '<span class="act" data-ua="toggle" data-id="' + u.id + '">' + (u.enabled ? '停用' : '启用') + '</span>') +
          (isMe ? '' : '<span class="act del" data-ua="del" data-id="' + u.id + '">删除</span>') +
        '</td>' +
        '</tr>';
    }).join('') || '<tr><td colspan="5" class="muted">暂无用户</td></tr>';

    $$('#userBody [data-ua]').forEach(function (el) {
      el.addEventListener('click', function () {
        var u = userById(parseInt(el.dataset.id, 10));
        if (!u) return;
        var act = el.dataset.ua;
        if (act === 'pwd') userPasswordModal(u);
        else if (act === 'edit') userEditModal(u);
        else if (act === 'toggle') userToggle(u);
        else if (act === 'del') userDelete(u);
      });
    });
  }

  function userPasswordModal(u) {
    var body = '<div class="form-grid">' +
      '<label>用户名</label><div><input type="text" value="' + esc(u.username) + '" disabled></div>' +
      '<label>新密码</label><div><input type="password" id="pw1" placeholder="至少 8 位"></div>' +
      '<label>确认密码</label><div><input type="password" id="pw2"></div>' +
      '</div><div class="modal-note">密码以 scrypt 哈希存入本机数据库；修改后已签发的登录令牌在过期前仍有效。</div>';
    openModal('修改密码 · ' + u.username, body,
      '<button class="tb-btn" data-close>取消</button><button class="tb-btn primary" id="pwSave">保存</button>');
    $('#pwSave').addEventListener('click', function () {
      var a = $('#pw1').value, b = $('#pw2').value;
      if (a.length < 8) { toast('密码长度不足 8 位'); return; }
      if (a !== b) { toast('两次输入的密码不一致'); return; }
      var btn = this; btn.disabled = true;
      NVR.api('PUT', '/api/users/' + u.id, { password: a }).then(function () {
        closeModal();
        toast('已修改「' + u.username + '」的密码');
      }).catch(function (e) {
        btn.disabled = false;
        toast('修改失败：' + (e.message || '未知错误'));
      });
    });
  }

  function userEditModal(u) {
    var roles = ['admin', 'operator', 'viewer'].map(function (r) {
      return '<option value="' + r + '"' + (u.role === r ? ' selected' : '') + '>' + USER_ROLE[r] + '</option>';
    }).join('');
    var body = '<div class="form-grid">' +
      '<label>用户名</label><div><input type="text" value="' + esc(u.username) + '" disabled></div>' +
      '<label>角色</label><div><select id="ueRole">' + roles + '</select></div>' +
      '<label>权限范围</label><div><input type="text" id="ueScope" spellcheck="false" value="' +
        esc(String(u.channelScope || '')) + '" placeholder="留空 = 全部通道，例如 1,2,3"></div>' +
      '</div><div class="modal-note">权限范围按通道号过滤实况与回放；管理员不受限制。</div>';
    openModal('编辑用户 · ' + u.username, body,
      '<button class="tb-btn" data-close>取消</button><button class="tb-btn primary" id="ueSave">保存</button>');
    $('#ueSave').addEventListener('click', function () {
      var btn = this; btn.disabled = true;
      NVR.api('PUT', '/api/users/' + u.id, {
        role: $('#ueRole').value,
        channelScope: $('#ueScope').value.trim()
      }).then(function () {
        closeModal(); toast('已保存用户「' + u.username + '」');
        return loadUsersPage();
      }).catch(function (e) {
        btn.disabled = false;
        toast('保存失败：' + (e.message || '未知错误'));
      });
    });
  }

  function userToggle(u) {
    NVR.api('PUT', '/api/users/' + u.id, { enabled: !u.enabled }).then(function () {
      toast('已' + (u.enabled ? '停用' : '启用') + '用户「' + u.username + '」');
      return loadUsersPage();
    }).catch(function (e) { toast('操作失败：' + (e.message || '未知错误')); });
  }

  function userDelete(u) {
    confirmModal('删除用户', '确定删除用户「' + esc(u.username) + '」？该操作不可撤销。', function () {
      NVR.api('DELETE', '/api/users/' + u.id).then(function () {
        toast('已删除用户「' + u.username + '」');
        return loadUsersPage();
      }).catch(function (e) { toast('删除失败：' + (e.message || '未知错误')); });
    });
  }

  function openAddUserModal() {
    var body = '<div class="form-grid">' +
      '<label>用户名 <em>*</em></label><div><input type="text" id="nuName" spellcheck="false" placeholder="3-32 位字母、数字、_ . -"></div>' +
      '<label>初始密码 <em>*</em></label><div><input type="password" id="nuPass" placeholder="至少 8 位"></div>' +
      '<label>角色</label><div><select id="nuRole">' +
        '<option value="admin">超级管理员</option>' +
        '<option value="operator" selected>操作员</option>' +
        '<option value="viewer">普通用户</option></select></div>' +
      '<label>权限范围</label><div><input type="text" id="nuScope" spellcheck="false" placeholder="留空 = 全部通道，例如 1,2,3"></div>' +
      '</div><div class="modal-note">操作员可管理通道与录像计划，普通用户仅能查看与回放；密码至少 8 位。</div>';
    openModal('新增用户', body,
      '<button class="tb-btn" data-close>取消</button><button class="tb-btn primary" id="nuSave">保存</button>');
    $('#nuSave').addEventListener('click', function () {
      var name = $('#nuName').value.trim();
      var pw = $('#nuPass').value;
      if (!name) { toast('请填写用户名'); return; }
      if (pw.length < 8) { toast('初始密码至少 8 位'); return; }
      var btn = this; btn.disabled = true; btn.textContent = '创建中…';
      NVR.api('POST', '/api/users', {
        username: name, password: pw,
        role: $('#nuRole').value,
        channelScope: $('#nuScope').value.trim()
      }).then(function () {
        closeModal(); toast('已创建用户「' + name + '」');
        return loadUsersPage();
      }).catch(function (e) {
        btn.disabled = false; btn.textContent = '保存';
        toast('创建失败：' + (e.message || '未知错误'));
      });
    });
  }

  /* ==================== 弹窗 / 提示 ==================== */
  function openModal(title, body, foot) {
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = body;
    $('#modalFoot').innerHTML = foot || '';
    applyInputModes($('#modalBody'));
    $('#modal').classList.add('show');
    $$('[data-close]').forEach(function (b) { b.onclick = closeModal; });
  }
  function closeModal() { $('#modal').classList.remove('show', 'wide'); }

  /**
   * 危险操作统一确认。已有弹窗（如编辑摄像机）打开时改用独立确认层，
   * 取消后原表单与事件绑定原样保留，不会被 openModal 冲掉。
   */
  function confirmModal(title, text, onOk) {
    var base = $('#modal');
    var nested = base.classList.contains('show');
    var host, titleEl, bodyEl;
    if (nested) {
      host = document.createElement('div');
      host.className = 'modal confirm-layer show';
      host.innerHTML = '<div class="modal-box">' +
        '<div class="modal-head"><h3></h3>' +
        '<button class="modal-x" data-cfm-cancel aria-label="关闭确认">&#10005;</button></div>' +
        '<div class="modal-body"><p style="font-size:13px;color:#c2cfdd;line-height:1.9"></p></div>' +
        '<div class="modal-foot"><button class="tb-btn" data-cfm-cancel>取消</button>' +
        '<button class="tb-btn danger" data-cfm-ok>确定</button></div></div>';
      document.body.appendChild(host);
      titleEl = host.querySelector('h3');
      bodyEl = host.querySelector('.modal-body p');
    } else {
      host = base;
      openModal(title, '<p style="font-size:13px;color:#c2cfdd;line-height:1.9">' + text + '</p>',
        '<button class="tb-btn" data-close>取消</button><button class="tb-btn danger" id="cfmOk">确定</button>');
      titleEl = $('#modalTitle');
      bodyEl = $('#modalBody p');
    }
    if (titleEl) titleEl.textContent = title;
    if (bodyEl) bodyEl.textContent = text;
    var ok = nested ? host.querySelector('[data-cfm-ok]') : $('#cfmOk');
    // 危险操作不默认聚焦确定键：键盘用户必须主动 Tab 到「确定」，避免误按 Enter
    if (ok && ok.blur) ok.blur();
    function closeConfirm() {
      if (nested) {
        host.classList.remove('show');
        host.remove();
      } else {
        closeModal();
      }
    }
    if (nested) {
      host.__closeConfirm = closeConfirm;
      host.addEventListener('click', function (e) {
        if (e.target === host) closeConfirm();
      });
      $$('[data-cfm-cancel]', host).forEach(function (b) { b.addEventListener('click', closeConfirm); });
    }
    if (ok) ok.addEventListener('click', function () { closeConfirm(); onOk(); });
  }

  var toastTimer = null;
  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2200);
  }

  /* ==================== 带进度的文件下载 ==================== */
  /**
   * 用 XHR 拉取文件、右下角卡片展示进度（百分比 / 已收大小 / 速度），
   * 完成后触发浏览器保存。替代裸 <a download>——那种方式大文件只有
   * 浏览器角落一闪而过的下载条，用户不知道在不在动、要等多久。
   *
   * 裁剪下载在服务器 ffmpeg 剪切期间没有数据流，卡片先显示 pendingText
   * （进度条走动画），首个进度事件到达后自动转成真实百分比。
   * 返回 { card, done }：card 是卡片节点（测试用），done 在结束（成功/失败/取消）后 settle。
   */
  var dlSeq = 0;
  function startDownload(url, fallbackName, pendingText) {
    var stack = $('#dlStack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'dlStack';
      document.body.appendChild(stack);
    }
    var card = document.createElement('div');
    card.className = 'dl-card';
    card.innerHTML =
      '<div class="dl-head"><span class="dl-name"></span>' +
      '<button class="dl-x" type="button" title="取消下载" aria-label="取消下载">✕</button></div>' +
      '<div class="dl-bar ind"><i></i></div>' +
      '<div class="dl-sub"></div>';
    stack.appendChild(card);
    var nameEl = card.querySelector('.dl-name');
    var barEl = card.querySelector('.dl-bar');
    var fillEl = card.querySelector('.dl-bar i');
    var subEl = card.querySelector('.dl-sub');
    nameEl.textContent = fallbackName || '下载中…';
    subEl.textContent = pendingText || '准备中…';

    var settle;
    var done = new Promise(function (res) { settle = res; });
    function mb(n) { return (n / 1048576).toFixed(1); }

    var xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'blob';
    var t0 = Date.now();
    var gotData = false;

    xhr.onprogress = function (e) {
      if (!gotData) { gotData = true; barEl.classList.remove('ind'); }
      var dt = (Date.now() - t0) / 1000;
      var speed = dt > 0.3 ? e.loaded / dt : 0;
      var sp = speed > 0 ? ' · ' + mb(speed) + ' MB/s' : '';
      if (e.lengthComputable && e.total > 0) {
        fillEl.style.width = Math.min(100, (e.loaded / e.total) * 100) + '%';
        subEl.textContent = mb(e.loaded) + ' MB / ' + mb(e.total) + ' MB' + sp;
      } else {
        subEl.textContent = '已接收 ' + mb(e.loaded) + ' MB' + sp;
      }
    };
    xhr.onload = function () {
      barEl.classList.remove('ind');
      if (xhr.status < 200 || xhr.status >= 300) {
        var msg = '下载失败（HTTP ' + xhr.status + '）';
        subEl.textContent = msg;
        subEl.classList.add('err');
        barEl.classList.add('err');
        fillEl.style.width = '100%';
        toast(msg);
        setTimeout(function () { card.remove(); }, 4000);
        settle(false);
        return;
      }
      var blob = xhr.response;
      // 优先用服务器 Content-Disposition 里的文件名（裁剪下载的名字是后端生成的）
      var cd = xhr.getResponseHeader('Content-Disposition') || '';
      var m = cd.match(/filename="?([^";]+)"?/i);
      var name = m ? decodeURIComponent(m[1]) : (fallbackName || 'download.mp4');
      nameEl.textContent = name;
      var u = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = u;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(function () {
        document.body.removeChild(a);
        URL.revokeObjectURL(u);
      }, 4000);
      subEl.textContent = '已完成 · ' + mb(blob.size) + ' MB';
      subEl.classList.add('ok');
      barEl.classList.add('done');
      fillEl.style.width = '100%';
      setTimeout(function () { card.remove(); }, 3200);
      settle(true);
    };
    xhr.onerror = function () {
      barEl.classList.remove('ind');
      subEl.textContent = '下载失败：网络错误';
      subEl.classList.add('err');
      barEl.classList.add('err');
      fillEl.style.width = '100%';
      toast('下载失败：网络错误');
      setTimeout(function () { card.remove(); }, 4000);
      settle(false);
    };
    xhr.onabort = function () { card.remove(); toast('已取消下载'); settle(false); };
    card.querySelector('.dl-x').addEventListener('click', function () {
      try { xhr.abort(); } catch (e) { card.remove(); }
    });

    xhr.send();
    return { card: card, done: done };
  }

  /* ==================== 配置页初始化 ==================== */
  /** 横向滚动条（手机端菜单/通道条）把当前项滚进可见区，避免选中项躲在屏幕外 */
  function revealInRow(el) {
    if (!el || !el.parentElement) return;
    var sc = el.parentElement;
    if (sc.scrollWidth <= sc.clientWidth) return; // 桌面端不是横向滚动容器，直接跳过
    var sr = sc.getBoundingClientRect(), er = el.getBoundingClientRect();
    if (er.left < sr.left + 4) sc.scrollLeft -= (sr.left + 4 - er.left);
    else if (er.right > sr.right - 4) sc.scrollLeft += (er.right - sr.right + 4);
  }

  /* ==================== 说明文字的问号图标：悬停提示 ====================
     解释性小字带 .q-tip 的，被 CSS 收成圆形「?」图标（文字仍在 DOM，仅 font-size:0）。
     这里用事件委托把它的 textContent 显示到浮层。挂在 document 上，面板动态切换
     后新插入的说明也能命中，无需逐个绑定。浮层 append 到 body + fixed 定位，
     不受 .cfg-stage overflow 裁切；靠边时自动翻转，避免超出视口。 */
  // 触摸判据现取，不与 CSS 的 @media (hover:none) 打架；hybrid 设备接鼠标后实时变 hover:hover
  function noHover() { return !!(window.matchMedia && window.matchMedia('(hover:none)').matches); }
  // 必须与 help-tip.css 的问号规则选择器逐字一致：只圈定显式标了 .q-tip 的元素。
  var HELP_Q_SEL = '#page-playback .q-tip, #page-config .q-tip';
  var helpTipEl = null, helpTipTarget = null, helpTipHideTimer = null;
  function ensureHelpTip() {
    if (helpTipEl) return helpTipEl;
    helpTipEl = document.createElement('div');
    helpTipEl.id = 'helpTip';
    helpTipEl.setAttribute('role', 'tooltip');
    document.body.appendChild(helpTipEl);
    // 浮层可 hover：移入清掉延迟隐藏，移出再收起，保证命令文本可选中复制
    helpTipEl.addEventListener('mouseenter', function () {
      if (helpTipHideTimer) { clearTimeout(helpTipHideTimer); helpTipHideTimer = null; }
    });
    helpTipEl.addEventListener('mouseleave', function () { hideHelpTip(); });
    return helpTipEl;
  }
  function positionHelpTip(anchor) {
    var tip = ensureHelpTip();
    var r = anchor.getBoundingClientRect();
    var w = tip.offsetWidth, h = tip.offsetHeight;
    var gap = 10, pad = 8;
    // 优先放右侧，右侧不够放左侧；垂直居中于图标，再夹到视口内
    var left = r.right + gap;
    if (left + w > window.innerWidth - pad) left = r.left - w - gap;
    if (left < pad) left = Math.min(Math.max(pad, r.left), window.innerWidth - w - pad);
    var top = r.top + r.height / 2 - h / 2;
    top = Math.min(Math.max(pad, top), window.innerHeight - h - pad);
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
    // 浮层落在问号右侧时尖角朝左，翻转到左侧时尖角朝右
    tip.dataset.side = (left >= r.right) ? 'right' : 'left';
  }
  function showHelpTip(anchor) {
    if (helpTipHideTimer) { clearTimeout(helpTipHideTimer); helpTipHideTimer = null; }
    var txt = (anchor.textContent || '').replace(/\s+/g, ' ').trim();
    if (!txt) return;
    // 从一个问号直接移到另一个问号：先摘掉旧锚点的 aria 关联
    if (helpTipTarget && helpTipTarget !== anchor && helpTipTarget.removeAttribute) {
      helpTipTarget.removeAttribute('aria-describedby');
    }
    var tip = ensureHelpTip();
    tip.textContent = txt;
    tip.style.display = 'block';
    anchor.setAttribute('aria-describedby', 'helpTip');
    helpTipTarget = anchor;
    positionHelpTip(anchor);
  }
  /** immediate 或桌面端即时隐藏；仅触摸端走 120ms 延迟，留出把手指移到浮层上的时间 */
  function hideHelpTip(immediate) {
    var prev = helpTipTarget;
    helpTipTarget = null;
    if (prev && prev.removeAttribute) prev.removeAttribute('aria-describedby');
    if (helpTipHideTimer) { clearTimeout(helpTipHideTimer); helpTipHideTimer = null; }
    if (!helpTipEl || helpTipEl.style.display !== 'block') return;
    if (immediate || !noHover()) {
      helpTipEl.style.display = 'none';
    } else {
      helpTipHideTimer = setTimeout(function () {
        helpTipHideTimer = null;
        if (helpTipEl) helpTipEl.style.display = 'none';
      }, 120);
    }
  }
  function initHelpTip() {
    // 触摸端会合成 mouseover/mouseout/mousemove，必须在入口拦掉，
    // 否则它们抢在 click toggle 前先显示、click 紧接收起 —— 用户看到「闪一下就没」
    document.addEventListener('mouseover', function (e) {
      if (noHover()) return;
      var el = e.target.closest ? e.target.closest(HELP_Q_SEL) : null;
      if (el) showHelpTip(el);
    });
    document.addEventListener('mousemove', function (e) {
      if (noHover()) return;
      if (helpTipTarget && e.target.closest && e.target.closest(HELP_Q_SEL) === helpTipTarget) {
        positionHelpTip(helpTipTarget);
      }
    });
    document.addEventListener('mouseout', function (e) {
      if (noHover()) return;
      if (helpTipTarget && e.target.closest && e.target.closest(HELP_Q_SEL) === helpTipTarget) hideHelpTip();
    });
    // 点按 toggle 仅触摸端启用；桌面端点击只负责「点外部收起」，显示交给 hover
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('#helpTip')) return; // 浮层里的文本要能选中复制
      var el = t.closest(HELP_Q_SEL);
      if (el) {
        if (!noHover()) return; // 桌面：点问号不处理，hover 已负责显示
        if (helpTipTarget === el) hideHelpTip();
        else showHelpTip(el);
        e.stopPropagation();
        return;
      }
      if (helpTipTarget) hideHelpTip(); // 点外部：桌面与触摸共用
    });
    // 键盘 Tab 用 :focus-visible 分流：触摸点击带 tabindex 的元素会先 focusin，
    // 不拦会在 click toggle 前先显示造成闪烁；蓝牙键盘用户仍然可达
    document.addEventListener('focusin', function (e) {
      var el = e.target.closest ? e.target.closest(HELP_Q_SEL) : null;
      if (el && el.matches(':focus-visible')) showHelpTip(el);
    });
    // focusout 无条件隐藏，与 click-outside 互补双保险。
    // 触屏+蓝牙键盘下 Tab 离开必须能收起，否则浮层挂死。
    document.addEventListener('focusout', hideHelpTip);
    // Enter/Space 显式切换：Tab 聚焦时 focusin 已显示，再按一次可收起；
    // Space 阻止默认滚动，避免读说明时页面跟着下滑。
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
      var el = e.target.closest ? e.target.closest(HELP_Q_SEL) : null;
      if (!el) return;
      e.preventDefault();
      if (helpTipTarget === el && helpTipEl && helpTipEl.style.display === 'block') hideHelpTip(true);
      else showHelpTip(el);
    });
    // 滚动/切模式时收起，事件对象作实参 → 立即隐藏，触摸端也不走延迟
    document.addEventListener('scroll', hideHelpTip, true);
    window.addEventListener('scroll', hideHelpTip);
    window.addEventListener('resize', hideHelpTip);

    // 给问号图标补 tabindex 让键盘可聚焦；面板是整体重绘的，用观察器给新节点兜底
    function markOne(el) {
      if (el.matches && el.matches(HELP_Q_SEL) && !el.hasAttribute('tabindex')) {
        el.setAttribute('tabindex', '0');
        el.setAttribute('role', 'button');
        el.setAttribute('aria-label', '查看说明');
        el.title = ''; // 清掉可能存在的原生 title，避免与浮层重复弹出
      }
    }
    function markFocusable(root) {
      if (root.nodeType === 1) markOne(root);
      var nodes = root.querySelectorAll ? root.querySelectorAll(HELP_Q_SEL) : [];
      for (var i = 0; i < nodes.length; i++) markOne(nodes[i]);
    }
    // 两个页面都可能有问号：配置页的 .q-tip 与回放页的 .q-tip。
    // 分根 observe 而非 document —— 弹窗节点挂在 body 下，不能纳入，守住范围边界。
    [ $('#page-config'), $('#page-playback') ].forEach(function (root) {
      if (!root) return;
      markFocusable(root);
      if (window.MutationObserver) {
        new MutationObserver(function (muts) {
          for (var m = 0; m < muts.length; m++) {
            for (var n = 0; n < muts[m].addedNodes.length; n++) {
              var node = muts[m].addedNodes[n];
              if (node.nodeType === 1) markFocusable(node);
            }
          }
        }).observe(root, { childList: true, subtree: true });
      }
    });
  }

  /** 从别处（如诊断结果里的链接）跳到某个配置面板，复用菜单点击逻辑 */
  function activateConfigPanel(name) {
    var li = $('#cfgTree li[data-panel="' + name + '"]');
    if (li) li.click();
  }

  function initConfig() {
    $$('#cfgTree li').forEach(function (li) {
      li.addEventListener('click', function () {
        hideHelpTip(true); // 面板整体重绘前先收起，避免浮层指向已移除的锚点
        $$('#cfgTree li').forEach(function (x) { x.classList.remove('active'); });
        li.classList.add('active');
        revealInRow(li);
        $$('.cfg-panel').forEach(function (p) {
          p.classList.toggle('active', p.id === 'panel-' + li.dataset.panel);
        });
        // 三个系统页按需读宿主机真实状态，避免每次进配置页都扫盘
        if (li.dataset.panel === 'storage') loadStoragePage();
        if (li.dataset.panel === 'network') loadNetworkPage();
        if (li.dataset.panel === 'transcode') loadTranscodePage();
        if (li.dataset.panel === 'system') loadSystemPage();
        if (li.dataset.panel === 'schedule') loadSchedulePage();
        if (li.dataset.panel === 'recordstatus') loadRecordStatusPage();
        if (li.dataset.panel === 'users') loadUsersPage();
        // 告警通知 / 录像巡检 / 源端巡检 / 配置备份：面板内容由 monitor.js 渲染（未知面板名会被忽略）
        if (window.MON) window.MON.enterPanel(li.dataset.panel);
      });
    });

    renderChannels();
    renderSchedule();
    loadUsersPage();

    $('#btnRsRefresh').addEventListener('click', loadRecordStatusPage);
    $('#rsAuto').addEventListener('change', function () { setRsAuto(this.checked); });
    setRsAuto($('#rsAuto').checked);

    $('#btnStorageRefresh').addEventListener('click', loadStoragePage);
    $('#btnNetworkRefresh').addEventListener('click', loadNetworkPage);
    $('#btnSysRefresh').addEventListener('click', loadSystemPage);
    $('#btnStorageSave').addEventListener('click', saveStorage);
    $('#btnArchiveSave').addEventListener('click', saveArchive);
    $('#btnArchiveTest').addEventListener('click', testArchive);
    $('#btnArchiveRun').addEventListener('click', runArchive);
    $('#btnArchiveBackfill').addEventListener('click', backfillArchive);
    $('#arFsDir').addEventListener('change', function () {
      var c = $('#arFsDirCustom');
      c.hidden = this.value !== '__custom__';
      if (!c.hidden) c.focus();
    });
    $('#btnNetworkSave').addEventListener('click', saveNetwork);

    // 访问地址一键复制（事件委托，重渲染后依然生效）
    document.addEventListener('click', function (e) {
      var btn = e.target.closest && e.target.closest('.access-copy');
      if (!btn) return;
      var url = btn.getAttribute('data-url') || '';
      var done = function () { var t = btn.textContent; btn.textContent = '已复制'; setTimeout(function () { btn.textContent = t; }, 1200); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(done, function () { fallbackCopy(url); done(); });
      } else { fallbackCopy(url); done(); }
    });

    $('#btnTcRefresh').addEventListener('click', loadTranscodePage);
    $('#btnTcSave').addEventListener('click', saveTranscode);

    // 画面档位：点选只填数值并记录档位，保存后才生效；手改任一数值就标回「自定义」
    $$('[data-tc-preset]').forEach(function (b) {
      b.addEventListener('click', function () {
        var p = TC_PRESETS[b.dataset.tcPreset];
        if (!p) return;
        $('#tcScale').value = p.scale;
        $('#tcFps').value = p.fps;
        $('#tcBitrate').value = p.bitrate;
        $('#tcMaxrate').value = p.maxrate;
        $('#tcQuality').value = b.dataset.tcPreset;
        $$('[data-tc-preset]').forEach(function (x) { x.classList.remove('active'); });
        b.classList.add('active');
        toast('已选择「' + b.querySelector('.tc-q-name').textContent.trim() + '」，点「保存并应用」生效');
      });
    });
    ['tcScale', 'tcFps', 'tcBitrate', 'tcMaxrate'].forEach(function (id) {
      var el = $('#' + id);
      if (el) el.addEventListener('input', function () {
        $('#tcQuality').value = 'custom';
        $$('[data-tc-preset]').forEach(function (x) { x.classList.remove('active'); });
      });
    });

    $('#btnTcStopAll').addEventListener('click', function () {
      NVR.api('POST', '/api/transcode/stop', { all: true }).then(function (r) {
        Object.keys(TC.beat).forEach(stopHeartbeat);
        TC.live = {};
        stopPbTranscode(true);
        if (window.NVRPlayer) NVRPlayer.detachAll();
        renderLive();
        toast('已停止 ' + r.stopped + ' 路转码');
        return loadTranscodePage();
      }).catch(function (e) { toast('停止失败：' + e.message); });
    });
    $('#tcRunningBody').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-tc-key]') : null;
      if (!b) return;
      NVR.api('POST', '/api/transcode/stop', { key: b.dataset.tcKey }).then(function () {
        toast('已停止该路转码');
        return loadTranscodePage();
      }).catch(function (e) { toast('停止失败：' + e.message); });
    });
    bindPbCodecTip();
    $('#stVideoDir').addEventListener('change', function () {
      var custom = this.value === '__custom__';
      $('#stVideoDirCustom').hidden = !custom;
      if (custom) $('#stVideoDirCustom').focus();
    });

    $('#btnAddCh').addEventListener('click', function () { openChannelModal(null); });
    $('#btnOnvif').addEventListener('click', openOnvifScan);

    $$('.brush').forEach(function (b) {
      b.addEventListener('click', function () {
        $$('.brush').forEach(function (x) { x.classList.remove('active'); });
        b.classList.add('active');
        state.brush = b.dataset.brush;
      });
    });

    function scheduleEdit(fn, msg) {
      if (!SCH.loaded || !SCH.channelId) { toast('请先选择通道并等待计划载入'); return; }
      fn();
      renderSchedule();
      markScheduleDirty();
      toast(msg + '，请点「保存计划」生效');
    }
    $('#btnSchAllDay').addEventListener('click', function () {
      scheduleEdit(function () {
        for (var d = 0; d < 7; d++) for (var h = 0; h < 24; h++) state.schedule[d][h] = 'timed';
      }, '已把全部时段设为定时录像');
    });
    $('#btnSchCopy').addEventListener('click', function () {
      scheduleEdit(function () {
        var src = state.schedule[0].slice();
        for (var d = 1; d < 7; d++) state.schedule[d] = src.slice();
      }, '已把周一复制到周二至周日');
    });
    $('#btnSchClear').addEventListener('click', function () {
      scheduleEdit(function () { state.schedule = emptySchedule(); }, '已清空全部时段');
    });
    $('#btnSchSave').addEventListener('click', saveSchedule);
    $('#btnSchReload').addEventListener('click', function () {
      loadSchedulePage();
      toast('已放弃未保存的修改');
    });
    $('#selSchChannel').addEventListener('change', function () {
      var next = parseInt(this.value, 10) || 0;
      if (!next || next === SCH.channelId) return;
      if (SCH.dirty) {
        // 先退回原通道：确认框点「取消」时下拉与已载入的计划保持一致，
        // 点「确定」时按 next 去载入（原来是先回退又用下拉值重载，等于永远回不到用户选的那一路）
        this.value = String(SCH.channelId);
        confirmModal('切换录像计划通道',
          '当前通道的录像计划有未保存修改。切换后这些修改会被丢弃且不可撤销。确定切换到所选通道？',
          function () {
            SCH.dirty = false;
            $('#schDirty').textContent = '';
            loadSchedulePage(next);
          });
        return;
      }
      SCH.dirty = false;
      loadSchedulePage(next);
    });

    $('#btnAddUser').addEventListener('click', openAddUserModal);

    $('#btnRestart').addEventListener('click', function () {
      openModal('如何重启应用',
        '<p style="font-size:13px;color:#c2cfdd;line-height:1.9">本应用不会重启 NAS 设备，' +
        '重启请到飞牛「应用中心 → OneNVR」，先点「停止」再点「启动」。<br>' +
        '存储管理和网络配置里的端口、时区改动，会在重启后由启动脚本重新注入并完全生效。</p>',
        '<button class="tb-btn primary" data-close>知道了</button>');
    });
  }

  /* ==================== 快捷键 ====================
   * 看录像本质上是反复的「停一下、退一点、往前、切分屏」，全靠鼠标太慢。
   * 原则：只认单键（带 Ctrl/⌘/Alt 的一律放给浏览器）、输入框里一律不抢、
   * 弹窗打开时不响应，避免把表单里的空格和方向键吃掉。
   */
  function typingTarget(el) {
    if (!el) return false;
    var tag = (el.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || el.isContentEditable === true;
  }

  function toggleFullscreen() {
    var el = document.querySelector('#page-' + state.page + ' .stage') || $('#liveGrid');
    if (!document.fullscreenElement) {
      if (el && el.requestFullscreen) {
        var p = el.requestFullscreen();
        if (p && p.catch) p.catch(function () { toast('浏览器拒绝了全屏请求'); });
      }
    } else if (document.exitFullscreen) {
      document.exitFullscreen();
    }
  }

  var LAYOUT_BY_KEY = { '1': 1, '4': 2, '9': 3, '0': 4 };
  var LAYOUT_NAME = ['单画面', '四画面', '九画面', '十六画面'];

  function handleShortcut(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (typingTarget(e.target)) return;
    if ($('#modal').classList.contains('show')) return;

    var k = e.key;
    var live = state.page === 'live';
    var pb = state.page === 'playback';

    if (k === ' ' || k === 'Spacebar') {
      if (!pb) return;
      e.preventDefault();
      var b = $('#btnPlay');
      if (b) b.click();
      return;
    }
    if (k === 'ArrowLeft' || k === 'ArrowRight') {
      if (!pb) return;
      e.preventDefault();
      // Shift 固定 1 分钟，用于「大概退一点」；否则按工具条选定的粒度
      stepBy((k === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 60 : state.step));
      return;
    }
    if (k === '[') { if (pb) { e.preventDefault(); gotoPrevSeg(); } return; }
    if (k === ']') { if (pb) { e.preventDefault(); gotoNextSeg(); } return; }
    if (k === '.') { if (pb) { e.preventDefault(); stepFrame(); } return; }
    if (k === '+' || k === '=') { if (pb) { e.preventDefault(); tlZoom(0.5, 0.5); } return; }
    if (k === '-' || k === '_') { if (pb) { e.preventDefault(); tlZoom(0.5, 2); } return; }
    if (k === '0') {
      // 回放页 = 回全天视图；实况页交给下面的 0 → 十六画面
      if (pb) { e.preventDefault(); tlReset(); return; }
    }

    if (k === 'f' || k === 'F') { e.preventDefault(); toggleFullscreen(); return; }
    if (k === 'p' || k === 'P') {
      if (live) { e.preventDefault(); $('#btnSnapshot').click(); }
      return;
    }
    if (live && LAYOUT_BY_KEY[k]) {
      e.preventDefault();
      liveLayoutTouched = true;
      state.layout = LAYOUT_BY_KEY[k];
      renderLayoutBtns();
      renderLive();
      toast(LAYOUT_NAME[state.layout - 1]);
    }
  }

  /* ==================== 手机竖屏增强（桌面端有守卫，行为不变） ==================== */
  var liveLayoutTouched = false;              // 本次会话用户是否手动选过实况布局
  var COLS_KEY = 'nvr.cols.wide';
  var WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];

  function isPortraitPhone() {
    return !!(window.matchMedia && window.matchMedia('(max-width:430px) and (orientation:portrait)').matches);
  }

  /** ≤430 竖屏首次进实况默认单画面；用户本次会话手动切过就不再重置 */
  function maybeDefaultSingle() {
    if (!isPortraitPhone() || liveLayoutTouched || state.layout === 1) return;
    state.layout = 1;
    renderLayoutBtns();
    renderLive();
  }

  /** 数字键盘：带小数 step 的字段用 decimal，其余 numeric */
  function applyInputModes(root) {
    var scope = root || document;
    var inputs = scope.querySelectorAll ? scope.querySelectorAll('input[type=number],input[type=tel]') : [];
    Array.prototype.forEach.call(inputs, function (el) {
      if (el.type === 'tel') { el.setAttribute('inputmode', 'tel'); return; }
      var step = el.getAttribute('step') || '1';
      el.setAttribute('inputmode', /[.]/.test(step) ? 'decimal' : 'numeric');
    });
  }

  function colsWideSaved() {
    try { return localStorage.getItem(COLS_KEY) === '1'; } catch (e) { return false; }
  }

  function applyWideCols() {
    var wide = colsWideSaved();
    ['#chTable', '.rs-tbl'].forEach(function (s) {
      var t = $(s);
      if (t) t.classList.toggle('wide-cols', wide);
    });
    ['#chToggleCols', '#rsToggleCols'].forEach(function (s) {
      var b = $(s);
      if (!b) return;
      b.textContent = wide ? '精简列' : '显示全部列';
      b.setAttribute('aria-pressed', wide ? 'true' : 'false');
    });
  }

  /** 回放周日期条：以周一为首，7 格常驻；日期数据仍来自同一个 state.pbDate / CAL.days */
  function renderWeekStrip() {
    var host = $('#pbwDays');
    if (!host) return;
    var d0 = new Date(state.pbDate.getFullYear(), state.pbDate.getMonth(), state.pbDate.getDate());
    d0.setDate(d0.getDate() - (d0.getDay() + 6) % 7);
    var sel = dateStr(state.pbDate), today = dateStr(new Date());
    var html = '';
    for (var i = 0; i < 7; i++) {
      var d = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + i);
      var ds = dateStr(d);
      var cls = 'pbw-day' + (ds === sel ? ' sel' : '') + (ds === today ? ' today' : '');
      var rec = !!(CAL && CAL.days && CAL.days[ds]);
      html += '<button type="button" class="' + cls + '" data-week-date="' + ds + '"' +
        ' aria-label="' + ds + ' 周' + WEEK_CN[d.getDay()] + (rec ? '，有录像' : '') + '"' +
        ' aria-pressed="' + (ds === sel ? 'true' : 'false') + '">' +
        '<span>' + WEEK_CN[d.getDay()] + '</span><b>' + d.getDate() + '</b>' +
        (rec ? '<i class="pbw-dot"></i>' : '') + '</button>';
    }
    host.innerHTML = html;
    var cur = $('#pbwCur');
    if (cur) cur.textContent = (state.pbDate.getMonth() + 1) + '月' + state.pbDate.getDate() +
      '日 · 周' + WEEK_CN[state.pbDate.getDay()];
  }

  function gotoPbDay(d) {
    state.pbDate = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    renderPlayback();
  }

  /** 月历抽屉：只切 class，绝不调用 renderPlayback / 拉流 / 重载画面 */
  function setCalDrawer(open, focusBack) {
    var drawer = $('#calBody');
    if (!drawer || !isPortraitPhone()) return;
    document.body.classList.toggle('cal-drawer-open', !!open);
    var mask = $('#calMask');
    if (mask) mask.hidden = !open;
    var btn = $('#calFoldMobile');
    if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      drawer.scrollTop = 0;
      var first = drawer.querySelector('button');
      if (first) first.focus();
    } else if (focusBack && btn) {
      btn.focus();
    }
  }

  function initMobileEnhancements() {
    applyInputModes(document);
    applyWideCols();
    maybeDefaultSingle();

    // Q2：列开关只在 ≤430 竖屏生效；桌面端按钮隐藏、表格天然全列
    ['#chToggleCols', '#rsToggleCols'].forEach(function (s) {
      var b = $(s);
      if (!b) return;
      b.addEventListener('click', function () {
        if (!isPortraitPhone()) return;
        var wide = !colsWideSaved();
        try { localStorage.setItem(COLS_KEY, wide ? '1' : '0'); } catch (e) {}
        applyWideCols();
      });
    });

    // 周日期条：事件委托，renderWeekStrip 重绘后依然有效
    var days = $('#pbwDays');
    if (days) days.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-week-date]') : null;
      if (!b) return;
      var p = b.dataset.weekDate.split('-');
      var ds = b.dataset.weekDate;
      var hasRec = !!(CAL && CAL.days && CAL.days[ds]);
      gotoPbDay(new Date(+p[0], +p[1] - 1, +p[2]));
      toast(hasRec ? '切换到 ' + ds : '当日无录像');
    });
    var shiftWeek = function (delta) {
      var d = new Date(state.pbDate.getTime() + delta * 7 * 86400000);
      gotoPbDay(d);
      toast(delta < 0 ? '已切换到上一周' : '已切换到下一周');
    };
    var prev = $('#pbwPrev'), next = $('#pbwNext');
    if (prev) prev.addEventListener('click', function () { shiftWeek(-1); });
    if (next) next.addEventListener('click', function () { shiftWeek(1); });

    // 月历抽屉：入口按钮 / 遮罩 / × / Esc / 下滑 >80px；CAL_FOLD_KEY 仍由原 #calFold 管理
    var calBtn = $('#calFoldMobile');
    if (calBtn) calBtn.addEventListener('click', function () {
      setCalDrawer(!document.body.classList.contains('cal-drawer-open'));
    });
    var mask = $('#calMask');
    if (mask) mask.addEventListener('click', function () { setCalDrawer(false, true); });
    var drawerX = $('#calDrawerX');
    if (drawerX) drawerX.addEventListener('click', function () { setCalDrawer(false, true); });
    var calBody = $('#calBody');
    if (calBody) {
      var startY = null;
      calBody.addEventListener('pointerdown', function (e) { startY = e.clientY; });
      calBody.addEventListener('pointerup', function (e) {
        if (startY !== null && e.clientY - startY > 80) setCalDrawer(false, true);
        startY = null;
      });
      calBody.addEventListener('pointercancel', function () { startY = null; });
    }
    document.addEventListener('keydown', function (e) {
      if (!document.body.classList.contains('cal-drawer-open')) return;
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        setCalDrawer(false, true);
        return;
      }
      if (e.key !== 'Tab' || !calBody) return;
      var btns = $$('button', calBody);
      if (!btns.length) return;
      var first = btns[0], last = btns[btns.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }, true);

    // 软键盘弹出/收起时把正在输入的字段滚进可视区，避免被吸底动作条盖住
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', function () {
        var el = document.activeElement;
        if (!el || !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) return;
        try { el.scrollIntoView({ block: 'center' }); } catch (e) { el.scrollIntoView(); }
      });
    }
  }

  /* ==================== 启动 ==================== */
  function boot() {
    $$('#tabs .tab').forEach(function (b) {
      b.addEventListener('click', function () { switchPage(b.dataset.page); });
    });
    $('#modalClose').addEventListener('click', closeModal);
    $('#modal').addEventListener('click', function (e) {
      // 嵌套确认层打开时，点原弹窗遮罩不应把底层表单一起关掉
      if (e.target === this && !$('.confirm-layer.show')) closeModal();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        hideHelpTip();
        var layer = $('.confirm-layer.show');
        if (layer && layer.__closeConfirm) layer.__closeConfirm();
        else closeModal();
        return;
      }
      handleShortcut(e);
    });

    initLive();
    initPlayback();
    initEvents();
    initConfig();
    initHelpTip();
    initMobileEnhancements();

    // 回放月历折叠：标题行整行可点，状态本地记住；默认展开
    var calFold = $('#calFold');
    if (calFold) calFold.addEventListener('click', toggleCalFold);
    applyCalFold();
    paintCalFoldCur();

    // 支持 #live / #playback / #events / #config[:panel] / #overview / #logs 直接进入对应页。
    // 2.1 起「监控」页签拆掉了：旧链接 #monitor[:子页] 在这里一次性重定向，老书签不失效。
    var h = (location.hash || '').replace('#', '');
    var parts = h.split(':');
    var LEGACY_HASH = {
      'monitor': ['overview', ''],              // #monitor → 概况
      'monitor:overview': ['overview', ''],
      'monitor:logs': ['logs', ''],
      'monitor:config': ['config', 'monitor'],  // 巡检/日报配置 → 配置 · 录像巡检
      'monitor:backup': ['config', 'backup'],   // 配置备份 → 配置 · 配置备份
    };
    var legacy = LEGACY_HASH[parts[0] + (parts[1] ? ':' + parts[1] : '')];
    if (legacy) parts = [legacy[0], legacy[1]];
    if (parts[0] === 'live' || parts[0] === 'playback' || parts[0] === 'events' ||
        parts[0] === 'config' || parts[0] === 'overview' || parts[0] === 'logs') {
      switchPage(parts[0]);
    }
    if (parts[0] === 'config' && parts[1]) activateConfigPanel(parts[1]);

    tickClock();
    setInterval(tickClock, 1000);

    // 关页面/切走时释放本页的转码观看会话，不必等 10 秒空闲兜底
    window.addEventListener('pagehide', leaveAllTranscodes);

    // 常规同步主/子码流的实时编码与在线状态（双码流兜底判断依赖它）。
    // 状态变化时会自动局部重绘，新增通道不用再刷新整页就能看到「在线」。
    setInterval(function () {
      if (!document.hidden) syncLiveStatus();
    }, 2000);
    // 新增/保存通道后的 30 秒高频期，让引擎刚拉起流时尽快反映到界面
    setInterval(function () {
      if (Date.now() < statusBurstUntil && !document.hidden) syncLiveStatus();
    }, 1300);

    // 浏览器不支持 HEVC 时主动告知一次，避免 H.265 摄像机被误认为「没接上」
    if (window.NVRPlayer && NVRPlayer.hevcSupported && !NVRPlayer.hevcSupported()) {
      setTimeout(function () {
        toast('当前浏览器不支持 H.265；H.265 摄像机请改为 H.264 或换用支持 HEVC 的浏览器');
      }, 1200);
    }

    // 注意：回放游标由视频自身的 timeupdate 驱动，这里不要再按定时器推进，
    // 否则两次 timeupdate 之间游标会先跳出去再弹回来（画面没动、游标在抖）。
  }

  /* ==================== 离线恢复码（登录页自助找回 + 管理员维护） ==================== */
  function bindRecovery() {
    var f = $('#recoverForm'), lf = $('#loginForm');
    if (!f || !lf) return;

    function show(which) {
      lf.hidden = which !== 'login';
      f.hidden = which !== 'recover';
      $('#loginErr').textContent = '';
      $('#rcErr').textContent = '';
    }
    show('login');

    $('#lgForgot').addEventListener('click', function () {
      show('recover');
      setTimeout(function () { $('#rcCode').focus(); }, 50);
    });
    $('#rcBack').addEventListener('click', function () {
      show('login');
      setTimeout(function () { $('#loginUser').focus(); }, 50);
    });

    f.addEventListener('submit', function (e) {
      e.preventDefault();
      var code = $('#rcCode').value.trim();
      var p1 = $('#rcNew').value, p2 = $('#rcNew2').value;
      var err = $('#rcErr'), btn = $('#rcBtn');
      err.textContent = '';
      if (!code) { err.textContent = '请输入离线恢复码'; return; }
      if (p1.length < 8 || !/[a-zA-Z]/.test(p1) || !/[0-9]/.test(p1)) {
        err.textContent = '新密码至少 8 位，且需同时包含字母和数字'; return;
      }
      if (p1 !== p2) { err.textContent = '两次输入的密码不一致'; return; }
      btn.disabled = true; btn.textContent = '重置中…';
      NVR.api('POST', '/api/auth/recover', { code: code, newPassword: p1 }).then(function (r) {
        $('#rcCode').value = ''; $('#rcNew').value = ''; $('#rcNew2').value = '';
        show('login');
        $('#loginUser').value = r.username || 'admin';
        $('#loginPass').value = '';
        $('#loginHint').textContent = '密码已重置，请用新密码登录';
        setTimeout(function () { $('#loginPass').focus(); }, 50);
        toast('管理员密码已重置');
      }).catch(function (ex) {
        err.textContent = ex.message || '重置失败，请检查恢复码';
      }).then(function () {
        btn.disabled = false; btn.textContent = '重置密码';
      });
    });
  }

  function loadRecoveryPanel() {
    var box = $('#recoveryState');
    if (!box) return;
    box.innerHTML = kv('状态', '读取中…');
    NVR.api('GET', '/api/auth/recovery').then(function (r) {
      box.innerHTML =
        kv('状态', r.configured ? '已生成，可用于找回' : '尚未生成') +
        kv('生成时间', r.createdAt ? new Date(r.createdAt).toLocaleString('zh-CN') : '—');
    }).catch(function (e) {
      box.innerHTML = kv('读取失败', esc(e.message || '仅管理员可查看'));
    });
  }

  function showRecoveryCode(code, regenerated) {
    var body = '<div class="modal-note">' +
      (regenerated ? '旧恢复码已立即失效。' : '') + '请立即抄写并妥善保管，不要截图外传。' +
      '</div><div class="recovery-code" id="rvCode">' + esc(code) + '</div>' +
      '<div class="modal-note">忘记密码时，在登录页点「忘记密码？使用恢复码找回」，输入此码即可重置管理员密码。</div>';
    openModal('离线恢复码', body,
      '<button class="tb-btn" id="rvCopy">复制</button><button class="tb-btn primary" data-close>我已保存</button>');
    $('#rvCopy').addEventListener('click', function () {
      var t = $('#rvCode').textContent;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(t).then(function () { toast('已复制'); })
          .catch(function () { toast('复制失败，请手动选中'); });
      } else {
        toast('浏览器不支持自动复制，请手动选中');
      }
    });
  }

  function recoveryPasswordModal(title, action, onDone) {
    var body = '<div class="form-grid">' +
      '<label>当前登录密码</label><div><input type="password" id="rvPass" placeholder="二次验证，确认为本人操作"></div>' +
      '</div><div class="modal-note">' + esc(title) + '需二次验证本人身份。恢复码只在这里显示，请立即抄写保存。</div>';
    openModal(title, body,
      '<button class="tb-btn" data-close>取消</button><button class="tb-btn primary" id="rvOk">确认</button>');
    $('#rvOk').addEventListener('click', function () {
      var btn = this, p = $('#rvPass').value;
      if (!p) { toast('请输入当前登录密码'); return; }
      btn.disabled = true;
      NVR.api('POST', action, { password: p }).then(function (r) {
        showRecoveryCode(r.code, action.indexOf('regenerate') >= 0);
        if (onDone) onDone();
      }).catch(function (e) {
        btn.disabled = false;
        toast('失败：' + (e.message || '未知错误'));
      });
    });
  }

  // 登录层在脚本加载时就在 DOM 里，未登录状态也必须能绑定
  bindRecovery();
  if ($('#btnRecoveryView')) $('#btnRecoveryView').addEventListener('click', function () {
    recoveryPasswordModal('查看离线恢复码', '/api/auth/recovery/reveal');
  });
  if ($('#btnRecoveryRegen')) $('#btnRecoveryRegen').addEventListener('click', function () {
    recoveryPasswordModal('重新生成离线恢复码', '/api/auth/recovery/regenerate', loadRecoveryPanel);
  });

  /* ---- 本地明文凭据文件：状态提示 + 二次验证后清除 ---- */
  function loadPlainFilesNote() {
    var el = $('#plainFilesNote');
    if (!el) return;
    NVR.api('GET', '/api/auth/plain-files').then(function (r) {
      var present = (r.files || []).filter(function (f) { return f.exists; });
      if (!present.length) {
        el.textContent = '本地明文凭据文件：已清除（登录不受影响）。';
        return;
      }
      el.textContent = '本地仍有明文文件：' + present.map(function (f) { return f.name; }).join('、') +
        '。抄写保存后可清除，清除不影响登录与找回。';
    }).catch(function () {
      el.textContent = '';
    });
  }
  if ($('#btnClearPlain')) $('#btnClearPlain').addEventListener('click', function () {
    var body = '<div class="modal-note">将删除本机的「初始管理员密码.txt」和「恢复码.txt」明文副本。' +
      '数据库里的凭据保留，登录和找回不受影响；需要时可在「查看恢复码」时重新生成文件。</div>' +
      '<div class="form-grid"><label>当前登录密码</label><div><input type="password" id="clrPass" ' +
      'placeholder="二次验证，确认为本人操作"></div></div>';
    openModal('清除本地明文文件', body,
      '<button class="tb-btn" data-close>取消</button><button class="tb-btn danger" id="clrOk">确认清除</button>');
    $('#clrOk').addEventListener('click', function () {
      var btn = this, p = $('#clrPass').value;
      if (!p) { toast('请输入当前登录密码'); return; }
      btn.disabled = true;
      NVR.api('POST', '/api/auth/plain-files/clear', { password: p }).then(function (r) {
        var n = (r.removed || []).length;
        toast(n ? ('已清除 ' + n + ' 个明文文件') : '没有需要清除的明文文件');
        closeModal();
        loadPlainFilesNote();
      }).catch(function (e) {
        btn.disabled = false;
        toast('失败：' + (e.message || '未知错误'));
      });
    });
  });
  loadPlainFilesNote();

  /* ==================== 实况叠加信息开关（NVR 自己盖在视频上的名称/时间） ==================== */
  // 摄像机 OSD（名称+时间）是烧进视频帧的，NVR 无法直接去除；这里只控制 NVR 自己叠加的那层。
  // 默认：通道名隐藏（避免和摄像机 OSD 名称叠成「两个名称」）、时间显示（固定右上角，保留一个时间戳）。
  function applyLiveOsd() {
    // 注意：挂到 #page-live 而不是 #liveGrid —— renderLive 会整体重写 grid 的
    // className（'grid layout-N'），挂在 grid 上的开关 class 会被抹掉。
    var host = $('#page-live'); if (!host) return;
    var nameOn = localStorage.getItem('nvrOsdName') === '1';   // 默认隐藏
    var timeOn = localStorage.getItem('nvrOsdTime') !== '0';   // 默认显示
    host.classList.toggle('osd-hide-name', !nameOn);
    host.classList.toggle('osd-hide-time', !timeOn);
    $$('#osdToggles .tb-btn').forEach(function (b) {
      var on = b.dataset.osd === 'name' ? nameOn : timeOn;
      b.classList.toggle('active', on);
    });
  }
  $$('#osdToggles .tb-btn').forEach(function (b) {
    b.addEventListener('click', function () {
      var isName = b.dataset.osd === 'name';
      var key = isName ? 'nvrOsdName' : 'nvrOsdTime';
      var on = isName
        ? localStorage.getItem('nvrOsdName') === '1'
        : localStorage.getItem('nvrOsdTime') !== '0';
      localStorage.setItem(key, on ? '0' : '1');
      applyLiveOsd();
    });
  });
  applyLiveOsd();

  /* ==================== 对外接口（由 api.js 驱动启动） ==================== */
  window.__nvrApp = {
    boot: boot,
    setChannels: function (list) {
      // 运行时状态字段做「保守合并」：添加/编辑通道后 loadChannels 会整体覆盖，
      // 但此刻后端可能正在重建引擎配置（探测空窗），返回的 status.online=false、
      // codec 为空 —— 直接覆盖会把本来好好的通道抹成「离线」、编码列清空。
      // 在线/编码的真值来源是 live/status 轮询（保存后还有 30 秒 burst），
      // 所以这里只信新数据里的配置字段：新值空/假且旧值有效时沿用旧值，等轮询纠正。
      var RUNTIME_KEEP = ['online', 'subOnline', 'codec', 'subCodec', 'standby',
        'lastError', 'recording', 'bps', 'subBps', 'res'];
      var old = {};
      (CHANNELS || []).forEach(function (c) { old[c.id] = c; });
      CHANNELS = (list || []).map(function (c) {
        var o = old[c.id];
        if (!o) return c;
        RUNTIME_KEEP.forEach(function (k) {
          var nv = c[k], ov = o[k];
          var nvEmpty = (nv === undefined || nv === null || nv === '' || nv === false);
          var ovValid = (ov !== undefined && ov !== null && ov !== '');
          if (nvEmpty && ovValid) c[k] = ov;
        });
        if ((!c.res || c.res === '—') && c.codec) c.res = c.codec;
        return c;
      });
      if (!CHANNELS.length) { state.focusId = null; state.pbCh = 0; state.pbChs = []; return; }
      // 实况默认没有任何预览：focusId 保持 null，等用户点左侧通道再定，
      // 免得「云台 / 抓图」默认作用到某一路他没在看画面上。
      // 回放默认也不选中任何一路，等用户点左侧通道再加载
      var keep = (state.pbChs || []).filter(function (id) { return !!chById(id); });
      state.pbChs = keep.slice(0, 4);
      state.pbCh = state.pbChs[0] || 0;
    },
    getUser: function () { return NVR.user; },
    // 配置备份面板由 monitor.js 渲染，导出/导入这两个动作仍复用配置页这套实现
    exportConfig: exportConfig,
    restoreConfig: restoreConfig,
    onCodec: function () { if (state.page === 'live') renderLive(); },
    refreshChannels: refreshChannelViews,
    syncStatus: syncLiveStatus,
    switchPage: switchPage,
    toast: toast,
    updateLiveMeta: updateLiveMeta,
    state: state,
  };
})();
