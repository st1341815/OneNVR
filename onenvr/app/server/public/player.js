/* ============================================================
   player.js —— 实况播放（HLS / 低延迟）
   走 /hls/<path>/index.m3u8，由服务端反代 MediaMTX，
   前端只依赖 vendor/hls.min.js，无外网请求。
   ============================================================ */
(function () {
  'use strict';

  var pool = [];       // {holder, video, hls, key}
  var LIMIT = 16;      // 同时播放上限，超出的排队复用
  // 声音状态：默认静音。多路同时出声会混成一团，而且浏览器只允许静音时自动播放。
  // 开后只放一路（soundChId 指定的那路，没有就第一路），由工具栏「声音」键控制。
  var soundOn = false;
  var soundChId = null;

  function hlsUrl(ch, stream) {
    var no = String(ch.no || ch.id);
    var name = 'ch' + (no.length < 2 ? '0' + no : no);
    if (stream === 'sub') {
      if (!ch.hasSub) return null;
      name += '_sub';
    }
    return '/hls/' + name + '/index.m3u8';
  }

  var hevc = null;
  /** 浏览器能否解码 H.265/HEVC（MSE 能力检测，结果缓存） */
  function hevcSupported() {
    if (hevc !== null) return hevc;
    try {
      var MS = window.MediaSource || window.WebKitMediaSource;
      hevc = !!(MS && typeof MS.isTypeSupported === 'function' && (
        MS.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"') ||
        MS.isTypeSupported('video/mp4; codecs="hev1.1.6.L93.B0"')
      ));
    } catch (e) { hevc = false; }
    return hevc;
  }

  function msg(holder, title, sub) {
    holder.innerHTML = '<div class="cell-msg"><b>' + title + '</b>' +
      (sub ? '<span>' + sub + '</span>' : '') + '</div>';
  }

  /** 长分片（目标时长 > 4s）角标：实况延迟高时直接点出根因是分片大小 */
  function showLagHint(holder, td) {
    var old = holder.querySelector('.cell-lag');
    if (old) old.remove();
    var d = document.createElement('div');
    d.className = 'cell-lag';
    d.textContent = '分片 ' + td + 's · 实况延迟约 ' + (td * 2) + 's+（摄像机 GOP 过长，查「智能编码」）';
    holder.appendChild(d);
  }

  // urlOverride：H.265 转码后的 HLS 地址（后端 /api/transcode/start 返回）
  function attach(holder, ch, stream, urlOverride) {
    var url = urlOverride || hlsUrl(ch, stream);
    if (!url) { msg(holder, '无此码流', '该通道未配置子码流'); return; }

    var key = ch.id + ':' + stream + ':' + (urlOverride || '');
    // 已在该容器播放同一路 → 不动
    for (var i = 0; i < pool.length; i++) {
      if (pool[i].holder === holder && pool[i].key === key) return;
    }
    detachHolder(holder);

    if (!window.Hls) {
      msg(holder, '播放组件缺失', 'vendor/hls.min.js 未加载');
      return;
    }
    if (!Hls.isSupported()) {
      msg(holder, '浏览器不支持播放', '请使用 Chrome / Edge 等现代浏览器');
      return;
    }

    // 超上限时，淘汰最早的一个
    if (pool.length >= LIMIT) {
      var old = pool.shift();
      if (old) destroy(old);
    }

    msg(holder, '连接中…', '');
    var sp = document.createElement('div');
    sp.className = 'cell-msg';
    sp.innerHTML = '<div class="cell-spin"></div><span>正在连接视频流…</span>';
    holder.innerHTML = '';
    holder.appendChild(sp);

    var video = document.createElement('video');
    // 只有恰好是「当前开着声音的那一路」才取消静音，其余一律静音。
    // 注意仍要写 muted 属性：属性与 .muted 同时存在时以 JS 属性为准，
    // 但保留属性可以让浏览器在自动播放判定阶段就认为这是静音播放。
    video.muted = !(soundOn && soundChId && ch.id === soundChId);
    video.autoplay = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('muted', '');
    holder.appendChild(video);

    // 实况延迟 = 分片时长 × (liveSyncDurationCount + 1) 左右：
    // 分片 2s 时 liveSyncDurationCount=1 → 起步 ~4s（之前 2 → ~6s）；
    // liveMaxLatencyDurationCount=3 把「漂到多远才追帧」的上限从 5 个分片压到 3 个，
    // maxLiveSyncPlaybackRate=1.5 让 hls.js 在落后时 1.5 倍速追上来（而不是干等）。
    // 分片本身由摄像机 GOP 决定：GOP 12s 时 3 个分片就是 36s，所以还有下面的长分片提示。
    var hls = new Hls({
      lowLatencyMode: true,
      liveSyncDurationCount: 1,
      liveMaxLatencyDurationCount: 3,
      maxLiveSyncPlaybackRate: 1.5,
      maxBufferLength: 6,
      maxMaxBufferLength: 12,
      backBufferLength: 10,
      manifestLoadingTimeOut: 12000,
      manifestLoadingMaxRetry: 2,
      fragLoadingMaxRetry: 3,
    });

    var entry = { holder: holder, video: video, hls: hls, key: key, ch: ch, fails: 0 };
    pool.push(entry);

    var gotFrame = false;

    hls.on(Hls.Events.MANIFEST_PARSED, function () {
      var p = video.play();
      if (p && p.catch) p.catch(function () {});
    });

    // 长分片提示：MediaMTX 的 HLS 只能在关键帧处切片（hlsSegmentDuration 是下限），
    // 摄像机 GOP 拉长（如 TP-Link「智能编码」= 12s）→ 分片跟着变 12s → 延迟被放大 3~5 倍。
    // 这时不告诉用户的话，只看画面只会觉得「慢」，看不出是摄像机侧编码设置。
    hls.on(Hls.Events.LEVEL_LOADED, function (evt, data) {
      var td = data && data.details && data.details.targetduration;
      if (!td || td <= 4 || entry.lagTd === td) return;
      entry.lagTd = td;
      showLagHint(holder, td);
    });

    hls.on(Hls.Events.FRAG_BUFFERED, function () {
      if (gotFrame) return;
      gotFrame = true;
      var m = holder.querySelector('.cell-msg');
      if (m) m.remove();
    });

    hls.on(Hls.Events.ERROR, function (evt, data) {
      if (!data || !data.fatal) return;
      entry.fails++;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && entry.fails <= 3) {
        setTimeout(function () { try { hls.startLoad(); } catch (e) {} }, 1200 * entry.fails);
        return;
      }
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR && entry.fails <= 2) {
        try { hls.recoverMediaError(); } catch (e) {}
        return;
      }
      destroy(entry);
      var idx = pool.indexOf(entry);
      if (idx >= 0) pool.splice(idx, 1);
      msg(holder, '无法获取视频流',
        data.details === 'manifestLoadError' || data.details === 'manifestLoadTimeOut'
          ? '设备未推送画面或流媒体服务未就绪'
          : '');
    });

    hls.loadSource(url);
    hls.attachMedia(video);
  }

  function destroy(entry) {
    var lag = entry.holder && entry.holder.querySelector ? entry.holder.querySelector('.cell-lag') : null;
    if (lag) lag.remove();
    try { entry.hls.destroy(); } catch (e) {}
    try {
      entry.video.pause();
      entry.video.removeAttribute('src');
      entry.video.load();
    } catch (e) {}
    if (entry.video.parentNode) entry.video.parentNode.removeChild(entry.video);
  }

  function detachHolder(holder) {
    for (var i = pool.length - 1; i >= 0; i--) {
      if (pool[i].holder === holder) {
        destroy(pool[i]);
        pool.splice(i, 1);
      }
    }
  }

  function entryOf(holder) {
    for (var i = 0; i < pool.length; i++) {
      if (pool[i].holder === holder) return pool[i];
    }
    return null;
  }

  /**
   * 实时播放质量：用累计解码帧数求差算 fps。
   *
   * 为什么看 fps 而不是只看码率：码率只能证明「数据到了」，不证明「画面在动」。
   * 摄像机推流卡死、hls.js 追不上、解码器排队时，字节还在进，帧数却不再增长，
   * 这时 fps 掉到 0、画面冻结 —— 用户报「画面卡住」时这正是要看的那个数。
   */
  function stats(holder) {
    var e = entryOf(holder);
    if (!e || !e.video) return null;
    var v = e.video;
    var q = null;
    try { q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null; } catch (_) {}
    var frames = q ? q.totalVideoFrames : (v.webkitDecodedFrameCount || 0);
    var now = Date.now();
    var fps = null;
    if (!e.statAt) {
      e.statAt = now;
      e.statFrames = frames;
    } else if (now - e.statAt >= 500) {
      fps = (frames - e.statFrames) / ((now - e.statAt) / 1000);
      e.statAt = now;
      e.statFrames = frames;
    }
    return {
      fps: fps,
      dropped: q ? q.droppedVideoFrames : 0,
      width: v.videoWidth || 0,
      height: v.videoHeight || 0,
      paused: v.paused,
    };
  }

  function detachAll() {
    pool.forEach(destroy);
    pool = [];
  }

  /**
   * 实况声音总开关。
   * on=false 时全部静音；on=true 时只让 chId 那一路出声（不传则第一路）。
   * 只放一路是刻意的：十几路同时出声在监控场景里没有意义，只会变成噪音。
   */
  function setSound(on, chId) {
    soundOn = !!on;
    soundChId = chId || null;
    pool.forEach(function (it, i) {
      var allow = soundOn && (soundChId ? it.ch.id === soundChId : i === 0);
      it.video.muted = !allow;
      if (allow) {
        var p = it.video.play();
        if (p && p.catch) p.catch(function () {});
      }
    });
    return soundOn;
  }

  function soundOnNow() { return soundOn; }

  window.NVRPlayer = {
    attach: attach,
    detachAll: detachAll,
    hevcSupported: hevcSupported,
    detachHolder: detachHolder,
    stats: stats,
    setSound: setSound,
    soundOn: soundOnNow,
    count: function () { return pool.length; },
  };
})();
