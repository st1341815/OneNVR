/* ============================================================
   api.js —— 会话、接口调用、数据加载、启动编排
   ============================================================ */
(function () {
  'use strict';

  var BASE = '';

  function api(method, path, body) {
    var opt = {
      method: method,
      headers: {},
      credentials: 'same-origin',
    };
    if (body !== undefined) {
      opt.headers['Content-Type'] = 'application/json';
      opt.body = JSON.stringify(body);
    }
    return fetch(BASE + path, opt).then(function (res) {
      return res.text().then(function (text) {
        var json = null;
        try { json = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON */ }
        if (!res.ok) {
          var err = new Error((json && json.error) || ('请求失败（' + res.status + '）'));
          err.status = res.status;
          err.code = json && json.code;
          err.fields = json && json.fields;
          // 只有后端明确标记 UNAUTHORIZED 才是「登录会话失效」。
          // 401 也可能来自业务本身：登录密码填错、恢复码填错，以及摄像机
          // ONVIF 拒绝账号密码（添加设备时空密码/错密码）。这些绝不能把用户踢回登录页。
          if (res.status === 401 && err.code === 'UNAUTHORIZED' && path !== '/api/auth/login') {
            NVR.onUnauthorized();
          }
          throw err;
        }
        return json;
      });
    });
  }

  var ROLE_LABEL = { admin: '超级管理员', operator: '操作员', viewer: '普通用户' };

  var NVR = {
    user: null,
    channels: [],
    info: null,
    engine: {},
    api: api,
    onUnauthorized: function () { showLogin(); },

    login: function (username, password) {
      return api('POST', '/api/auth/login', { username: username, password: password })
        .then(function (r) {
          NVR.user = r.user;
          return r;
        });
    },

    logout: function () {
      return api('POST', '/api/auth/logout', {}).catch(function () {}).then(function () {
        NVR.user = null;
        location.reload();
      });
    },

    loadChannels: function () {
      return api('GET', '/api/channels').then(function (r) {
        NVR.channels = (r.items || []).map(mapChannel);
        // 关键：本地渲染用的 CHANNELS 数组只经 __nvrApp.setChannels 同步，
        // 否则改完通道后 refreshChannelViews 会拿旧数据重绘，必须整页刷新才看得到变更。
        if (window.__nvrApp && window.__nvrApp.setChannels) window.__nvrApp.setChannels(NVR.channels);
        return NVR.channels;
      });
    },

    loadInfo: function () {
      return api('GET', '/api/system/info').then(function (r) {
        NVR.info = r;
        return r;
      }).catch(function () { return null; });
    },
  };

  function mapChannel(c) {
    var host = '';
    try { host = new URL(c.mainUrl).hostname; } catch (e) { host = ''; }
    var codec = c.codec || '';
    return {
      id: c.id,
      no: c.idx,
      name: c.name,
      ip: host,
      // 编辑弹窗的「接入协议」下拉读的是小写 protocol，这里必须一并带出；
      // 只给大写的 proto 会让弹窗永远显示 RTSP，且保存时把 ONVIF 覆盖回 RTSP。
      protocol: String(c.protocol || 'rtsp').toLowerCase(),
      proto: String(c.protocol || 'rtsp').toLowerCase() === 'onvif' ? 'ONVIF' : 'RTSP',
      codec: codec,
      subCodec: c.subCodec || '',
      subOnline: !!c.subOnline,
      res: codec || '—',
      kbps: 0,
      online: !!(c.status && c.status.online),
      lastError: (c.status && c.status.lastError) || '',
      mainUrl: c.mainUrl,
      subUrl: c.subUrl,
      hasSub: !!c.subUrl,
      passwordSaved: !!c.passwordSaved,
      recordMode: c.recordMode,
      retentionDays: c.retentionDays,
      enabled: c.enabled,
      // 移动侦测与 ONVIF 地址必须带回来，否则打开「编辑通道」时勾选状态被清空，
      // 保存一次就把移动侦测静默关掉了
      motion: !!c.motion,
      motionSensitivity: c.motionSensitivity || 50,
      petDetect: !!c.petDetect,
      onvifXaddr: c.onvifXaddr || '',
      manufacturer: c.manufacturer,
      model: c.model,
    };
  }

  /* ---------------- 登录界面 ---------------- */
  var layer, form, userEl, passEl, errEl, btnEl;

  function showLogin(msg) {
    layer = layer || document.getElementById('loginLayer');
    form = form || document.getElementById('loginForm');
    userEl = userEl || document.getElementById('loginUser');
    passEl = passEl || document.getElementById('loginPass');
    errEl = errEl || document.getElementById('loginErr');
    btnEl = btnEl || document.getElementById('loginBtn');
    if (!layer) return;

    layer.classList.remove('hide');
    if (msg) errEl.textContent = msg;
    setTimeout(function () { (userEl.value ? passEl : userEl).focus(); }, 60);
  }

  function hideLogin() {
    var l = document.getElementById('loginLayer');
    if (l) l.classList.add('hide');
  }

  function bindLogin() {
    var f = document.getElementById('loginForm');
    if (!f) return;
    f.addEventListener('submit', function (e) {
      e.preventDefault();
      var u = document.getElementById('loginUser').value.trim();
      var p = document.getElementById('loginPass').value;
      var err = document.getElementById('loginErr');
      var btn = document.getElementById('loginBtn');
      if (!u || !p) { err.textContent = '请输入用户名和密码'; return; }
      err.textContent = '';
      btn.disabled = true;
      btn.textContent = '登录中…';
      NVR.login(u, p).then(function () {
        hideLogin();
        startApp();
      }).catch(function (ex) {
        err.textContent = ex.message || '登录失败';
        btn.disabled = false;
        btn.textContent = '登 录';
        document.getElementById('loginPass').select();
      });
    });
  }

  /* ---------------- 顶栏 ---------------- */
  function paintTopbar() {
    var box = document.getElementById('userBox');
    if (box && NVR.user) {
      box.innerHTML = '<b>' + esc(NVR.user.username) + '</b><em>' +
        (ROLE_LABEL[NVR.user.role] || NVR.user.role) + '</em>';
      box.title = '点击退出登录';
      box.style.cursor = 'pointer';
      if (!box.dataset.bound) {
        box.dataset.bound = '1';
        box.addEventListener('click', function () {
          if (confirm('确定退出登录？')) NVR.logout();
        });
      }
    }

    var brand = document.querySelector('.brand-txt i');
    if (brand && NVR.info) {
      brand.textContent = 'OneNVR v' + NVR.info.version + ' · ' + NVR.info.hostname + ' · ' + location.host;
    }
  }

  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function paintEngine() {
    var b = document.getElementById('engineBadge');
    if (!b) return;
    var cap = NVR.info && NVR.info.capabilities;
    if (!cap) { b.textContent = '—'; return; }
    if (!cap.mediamtx.available) {
      b.textContent = '流媒体组件缺失';
      b.dataset.state = 'bad';
      b.title = '未找到 MediaMTX，实况与录像不可用';
    } else if (!cap.mediamtx.running) {
      b.textContent = '流媒体未启动';
      b.dataset.state = 'warn';
    } else {
      var n = NVR.channels.filter(function (c) { return c.online; }).length;
      b.textContent = '运行中 · ' + n + '/' + NVR.channels.length + ' 在线';
      b.dataset.state = 'ok';
    }
  }

  /* ---------------- 状态轮询 ---------------- */
  var pollTimer = null;

  function pollStatus() {
    api('GET', '/api/live/status').then(function (r) {
      NVR.engine = r.engine || {};
      // 引擎重启中（添加通道后必然整体重启）：通道状态是瞬态全离线，冻结不更新，
      // 顶栏徽标此刻会如实显示「流媒体未启动」，恢复后自动接上
      var engineDown = !!(NVR.engine && NVR.engine.running === false);
      var byId = {};
      (r.items || []).forEach(function (it) { byId[it.id] = it; });

      var changed = false;
      var codecChanged = false;
      NVR.channels.forEach(function (c) {
        var it = byId[c.id];
        if (!it || engineDown) return;
        if (c.online !== !!it.online) changed = true;
        c.online = !!it.online;
        c.recording = !!it.recording;
        // 引擎重载/待机空窗期 it.codec 可能是 ''（不是 undefined），别把已知编码抹掉
        if (it.codec && c.codec !== it.codec) {
          c.codec = it.codec;
          c.res = it.codec || '—';
          codecChanged = true;
        }
      });

      // 只更新树的在线点，不重绘视频，避免画面闪烁
      var tree = document.getElementById('liveTree');
      if (tree) {
        Array.prototype.forEach.call(tree.querySelectorAll('.ch-item'), function (el) {
          var id = parseInt(el.dataset.id, 10);
          var c = null;
          for (var i = 0; i < NVR.channels.length; i++) if (NVR.channels[i].id === id) c = NVR.channels[i];
          if (!c) return;
          el.classList.toggle('online', !!c.online);
          el.classList.toggle('offline', !c.online);
        });
        var g = tree.querySelector('.g-count');
        if (g) {
          var on = NVR.channels.filter(function (c) { return c.online; }).length;
          g.textContent = on + '/' + NVR.channels.length;
        }
      }
      if (changed) {
        // 侧栏文案由 app.js 统一维护（要带「预览 N 路」），别在这里覆盖掉
        if (window.__nvrApp && window.__nvrApp.updateLiveMeta) window.__nvrApp.updateLiveMeta();
        else {
          var meta = document.getElementById('liveMeta');
          if (meta) {
            var on2 = NVR.channels.filter(function (c) { return c.online; }).length;
            meta.textContent = on2 + '/' + NVR.channels.length + ' 在线';
          }
        }
      }
      paintEngine();
      if (codecChanged && window.__nvrApp && window.__nvrApp.onCodec) window.__nvrApp.onCodec();
    }).catch(function () {});
  }

  function startPoll() {
    clearInterval(pollTimer);
    pollTimer = setInterval(function () {
      if (!document.hidden) pollStatus();
    }, 5000);
  }

  /* ---------------- 启动 ---------------- */
  var started = false;

  function startApp() {
    if (started) {
      if (window.__nvrApp) window.__nvrApp.refreshChannels();
      return;
    }
    started = true;

    Promise.all([NVR.loadChannels(), NVR.loadInfo()])
      .then(function () {
        if (window.__nvrApp) {
          window.__nvrApp.setChannels(NVR.channels);
          window.__nvrApp.boot();
        }
        paintTopbar();
        paintEngine();
        pollStatus();
        startPoll();
      })
      .catch(function (e) {
        console.error('初始化失败', e);
        var l = document.getElementById('loginLayer');
        if (l) {
          l.classList.remove('hide');
          var err = document.getElementById('loginErr');
          if (err) err.textContent = '初始化失败：' + e.message;
        }
      });
  }

  NVR.startApp = startApp;

  window.NVR = NVR;

  /* ---------------- 引导 ---------------- */
  function boot() {
    bindLogin();
    api('GET', '/api/auth/me').then(function (r) {
      NVR.user = r.user;
      hideLogin();
      startApp();
    }).catch(function () {
      showLogin();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
