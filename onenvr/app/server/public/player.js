/* ============================================================
   player.js —— 实况播放（WebRTC / HLS 双栈）
   2.1.28 起优先走 WebRTC(WHEP)：握手打本服务 /webrtc/<path>/whep（反代到 MediaMTX），
   媒体走 UDP 直连（MediaMTX 的 ICE 端口），延迟 0.3~1 秒，PTZ 手感才跟得上。
   浏览器解不了该路编码、或 ICE 连不上（跨网段/端口被封）时自动回退 HLS：
   走 /hls/<path>/index.m3u8，前端只依赖 vendor/hls.min.js，无外网请求。

   调试开关（加在地址栏）：
     ?rtc=0  强制只用 HLS（对照延迟用）
     ?rtc=1  外网/域名访问也强制试 WebRTC
   ============================================================ */
(function () {
  'use strict';

  var pool = [];       // {holder, video, hls, pc, key, mode, ...}
  var LIMIT = 16;      // 同时播放上限，超出的排队复用
  // 声音状态：默认静音。多路同时出声会混成一团，而且浏览器只允许静音时自动播放。
  // 开后只放一路（soundChId 指定的那路，没有就第一路），由工具栏「声音」键控制。
  var soundOn = false;
  var soundChId = null;

  function pathName(ch, stream) {
    var no = String(ch.no || ch.id);
    var name = 'ch' + (no.length < 2 ? '0' + no : no);
    if (stream === 'sub') {
      if (!ch.hasSub) return null;
      name += '_sub';
    }
    return name;
  }

  function hlsUrl(ch, stream) {
    var name = pathName(ch, stream);
    return name ? '/hls/' + name + '/index.m3u8' : null;
  }

  function whepUrl(ch, stream) {
    var name = pathName(ch, stream);
    return name ? '/webrtc/' + name + '/whep' : null;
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

  function clearMsg(entry) {
    var m = entry.holder.querySelector('.cell-msg');
    if (m) m.remove();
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

  /* ==================== WebRTC（WHEP） ==================== */

  /**
   * 只在「页面本身就在局域网」时试 WebRTC。
   * ICE 候选是 MediaMTX 按本机网卡生成的局域网 IP（192.168.x.x），
   * 走外网域名/反代访问时浏览器根本连不到那些地址，白等 4 秒超时再回退不划算。
   * 想看外网能不能通就加 ?rtc=1 强试。
   */
  function rtcHostOk() {
    var q = location.search || '';
    if (/[?&]rtc=0(&|$)/.test(q)) return false;
    if (/[?&]rtc=1(&|$)/.test(q)) return true;
    if (window.NVR_WEBRTC === false) return false;   // 服务端关掉了（见 app.js applyLiveStatus）
    var h = String(location.hostname || '');
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true;
    if (/^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
    if (/^(fc|fd|fe80)/i.test(h)) return true;          // IPv6 ULA / link-local
    return false;
  }

  /**
   * 浏览器能不能用 WebRTC 收这一路的编码。
   * H.265 在 WebRTC 里只有 Chrome 136+ / Safari 18+ 且带硬件 HEVC 解码才出现在 SDP 里，
   * 其余浏览器（含 Firefox、旧版 Chrome、没硬解的机器）直接跳过，省掉一次必然失败的握手。
   */
  function rtcCodecOk(codec) {
    try {
      if (!window.RTCPeerConnection || !window.RTCRtpReceiver ||
          typeof window.RTCRtpReceiver.getCapabilities !== 'function') return false;
      var caps = window.RTCRtpReceiver.getCapabilities('video');
      var list = (caps && caps.codecs) || [];
      if (!list.length) return false;
      var s = String(codec || '');
      var want = /h\.?265|hevc/i.test(s) ? /h265|hevc/i
        : (/h\.?264|avc/i.test(s) ? /h264/i : null);
      if (!want) return true;            // 编码未知：试一把，失败还有 HLS 兜底
      return list.some(function (c) { return want.test(String(c.mimeType || '')); });
    } catch (e) { return false; }
  }

  function waitIce(pc, ms) {
    return new Promise(function (resolve) {
      if (pc.iceGatheringState === 'complete') return resolve();
      var done = false;
      var t = setTimeout(function () { if (!done) { done = true; resolve(); } }, ms);
      pc.addEventListener('icegatheringstatechange', function () {
        if (pc.iceGatheringState === 'complete' && !done) { done = true; clearTimeout(t); resolve(); }
      });
    });
  }

  /** 右上角「WebRTC」角标：让用户/排障一眼看出这一格走的是哪条路 */
  function markRtc(entry, on) {
    var old = entry.holder.querySelector('.cell-rtc');
    if (!on) { if (old) old.remove(); return; }
    if (old) return;
    var b = document.createElement('div');
    b.className = 'cell-rtc';
    b.textContent = 'WebRTC';
    entry.holder.appendChild(b);
  }

  function closeRtc(entry) {
    var pc = entry.pc;
    entry.pc = null;
    if (pc) {
      try { pc.ontrack = null; pc.onconnectionstatechange = null; } catch (_) {}
      try { pc.close(); } catch (_) {}
    }
    // 关掉引擎侧的 WHEP 会话：不 DELETE 的话要等引擎自己超时才释放 reader
    if (entry.whep) {
      var loc = entry.whep;
      entry.whep = '';
      try {
        fetch(loc, { method: 'DELETE', credentials: 'same-origin', keepalive: true })
          .catch(function () {});
      } catch (_) {}
    }
    markRtc(entry, false);
    try { entry.video.srcObject = null; } catch (_) {}
  }

  /** WebRTC 任何一步失败 → 无缝退到 HLS（用户只会觉得慢了一点，不会看到报错） */
  function rtcFallback(entry, why) {
    if (entry.dead || entry.mode !== 'rtc') return;
    entry.mode = 'hls';
    clearTimeout(entry.rtcTimer);
    closeRtc(entry);
    entry.rtcWhy = why || '';
    startHls(entry, hlsUrl(entry.ch, entry.stream));
  }

  function startWebrtc(entry, url) {
    var pc;
    try {
      pc = new window.RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
    } catch (e) { rtcFallback(entry, 'no-pc'); return; }
    entry.mode = 'rtc';
    entry.pc = pc;
    entry.rtcTimer = setTimeout(function () { rtcFallback(entry, 'timeout'); }, 4000);

    var ms = new window.MediaStream();
    entry.video.srcObject = ms;

    pc.ontrack = function (e) {
      try { ms.addTrack(e.track); } catch (_) {}
      if (entry.video.srcObject !== ms) entry.video.srcObject = ms;
      clearMsg(entry);
      var p = entry.video.play();
      if (p && p.catch) p.catch(function () {});
    };
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'connected') {
        clearTimeout(entry.rtcTimer);
        markRtc(entry, true);
      } else if (pc.connectionState === 'failed') {
        rtcFallback(entry, 'ice-failed');
      }
    };

    try {
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });
    } catch (e) { rtcFallback(entry, 'no-transceiver'); return; }

    pc.createOffer().then(function (offer) {
      return pc.setLocalDescription(offer);
    }).then(function () {
      // 不走 trickle：局域网主机候选几十毫秒就收集完，凑齐一次发过去最省事
      return waitIce(pc, 1200);
    }).then(function () {
      if (entry.mode !== 'rtc') return null;
      return fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/sdp' },
        body: pc.localDescription.sdp,
      });
    }).then(function (res) {
      if (!res) return null;
      if (!res.ok) {
        return res.text().then(function (t) {
          throw new Error('whep ' + res.status + ' ' + String(t || '').slice(0, 120));
        });
      }
      entry.whep = res.headers.get('location') || '';
      return res.text();
    }).then(function (answer) {
      if (!answer || entry.mode !== 'rtc') return null;
      return pc.setRemoteDescription({ type: 'answer', sdp: answer });
    }).catch(function (e) {
      rtcFallback(entry, (e && e.message) || 'whep-error');
    });
  }

  /* ==================== HLS（兜底） ==================== */

  function startHls(entry, url) {
    var holder = entry.holder;
    var video = entry.video;
    entry.mode = 'hls';
    markRtc(entry, false);
    if (!url) { msg(holder, '无此码流', '该通道未配置子码流'); return; }
    if (!window.Hls) {
      msg(holder, '播放组件缺失', 'vendor/hls.min.js 未加载');
      return;
    }
    if (!window.Hls.isSupported()) {
      msg(holder, '浏览器不支持播放', '请使用 Chrome / Edge 等现代浏览器');
      return;
    }

    // 实况延迟 = 分片时长 × (liveSyncDurationCount + 1) 左右：
    // 分片 2s 时 liveSyncDurationCount=1 → 起步 ~4s（之前 2 → ~6s）；
    // liveMaxLatencyDurationCount=3 把「漂到多远才追帧」的上限从 5 个分片压到 3 个，
    // maxLiveSyncPlaybackRate=1.5 让 hls.js 在落后时 1.5 倍速追上来（而不是干等）。
    // 分片本身由摄像机 GOP 决定：GOP 12s 时 3 个分片就是 36s，所以还有下面的长分片提示。
    var hls = new window.Hls({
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
    entry.hls = hls;

    var gotFrame = false;

    hls.on(window.Hls.Events.MANIFEST_PARSED, function () {
      var p = video.play();
      if (p && p.catch) p.catch(function () {});
    });

    // 长分片提示：MediaMTX 的 HLS 只能在关键帧处切片（hlsSegmentDuration 是下限），
    // 摄像机 GOP 拉长（如 TP-Link「智能编码」= 12s）→ 分片跟着变 12s → 延迟被放大 3~5 倍。
    // 这时不告诉用户的话，只看画面只会觉得「慢」，看不出是摄像机侧编码设置。
    hls.on(window.Hls.Events.LEVEL_LOADED, function (evt, data) {
      var td = data && data.details && data.details.targetduration;
      if (!td || td <= 4 || entry.lagTd === td) return;
      entry.lagTd = td;
      showLagHint(holder, td);
    });

    hls.on(window.Hls.Events.FRAG_BUFFERED, function () {
      if (gotFrame) return;
      gotFrame = true;
      clearMsg(entry);
    });

    hls.on(window.Hls.Events.ERROR, function (evt, data) {
      if (!data || !data.fatal) return;
      entry.fails++;
      if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && entry.fails <= 3) {
        setTimeout(function () { try { hls.startLoad(); } catch (e) {} }, 1200 * entry.fails);
        return;
      }
      if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && entry.fails <= 2) {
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

  /* ==================== 对外的 attach ==================== */

  // urlOverride：H.265 转码后的 HLS 地址（后端 /api/transcode/start 返回）。
  // 转码输出走的是 HLS，这里不套 WebRTC —— 那条路的会话保活靠转码心跳，别混进来。
  function attach(holder, ch, stream, urlOverride) {
    var url = urlOverride || hlsUrl(ch, stream);
    if (!url) { msg(holder, '无此码流', '该通道未配置子码流'); return; }

    var key = ch.id + ':' + stream + ':' + (urlOverride || '');
    // 已在该容器播放同一路 → 不动
    for (var i = 0; i < pool.length; i++) {
      if (pool[i].holder === holder && pool[i].key === key) return;
    }
    detachHolder(holder);

    // 超上限时，淘汰最早的一个
    if (pool.length >= LIMIT) {
      var old = pool.shift();
      if (old) destroy(old);
    }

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

    var entry = {
      holder: holder, video: video, key: key, ch: ch, stream: stream,
      hls: null, pc: null, whep: '', mode: 'hls', fails: 0,
    };
    pool.push(entry);

    var codec = stream === 'sub' ? (ch.subCodec || '') : (ch.codec || '');
    if (!urlOverride && rtcHostOk() && rtcCodecOk(codec)) {
      startWebrtc(entry, whepUrl(ch, stream));
    } else {
      startHls(entry, url);
    }
  }

  function destroy(entry) {
    entry.dead = true;
    clearTimeout(entry.rtcTimer);
    var lag = entry.holder && entry.holder.querySelector ? entry.holder.querySelector('.cell-lag') : null;
    if (lag) lag.remove();
    closeRtc(entry);
    if (entry.hls) { try { entry.hls.destroy(); } catch (e) {} entry.hls = null; }
    try {
      entry.video.pause();
      entry.video.removeAttribute('src');
      entry.video.srcObject = null;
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
      mode: e.mode,                      // 'rtc' | 'hls'，排障用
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
