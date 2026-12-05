(function () {
  'use strict';

  var PAIR_KEY = 'sdcu_remote_pair_v1';
  var PENDING_KEY = 'sdcu_remote_pending_v1';
  var ROLE_KEY = 'sdcu_remote_role_v1';
  var CURSOR_KEY = 'sdcu_remote_cursor_v1';
  var API = '/functions/v1/app/api/remote';
  var state = {
    config: null,
    key: null,
    ready: false,
    initialized: false,
    paused: false,
    cursor: '',
    pending: null,
    role: 'desktop',
    pollTimer: null,
    pairTimer: null,
    heartbeatTimer: null,
    statusTimer: null,
    scanStream: null,
    scanTimer: null,
    suppress: 0,
    seen: {},
    nextMessageId: '',
    live: null,
    promptQueue: [],
    promptTimer: null,
    processingPrompt: false,
    historyReady: false,
    historyWaiters: [],
    historyTimer: null,
    peerOnline: false,
    refreshPromise: null,
    outboundChain: Promise.resolve(),
    ephemeralTimers: [],
    assetPurgeTimer: null
  };

  function el(id) { return document.getElementById(id); }
  function text(id, value) { var node = el(id); if (node) node.textContent = value; }
  function show(id, on) { var node = el(id); if (node) node.hidden = !on; }
  function randomToken(bytesCount) {
    var bytes = crypto.getRandomValues(new Uint8Array(bytesCount || 32));
    var binary = '';
    bytes.forEach(function (value) { binary += String.fromCharCode(value); });
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }
  function manualPairCode() {
    if (!state.pending) return '';
    return state.pending.code + '-' + String(state.pending.secret).match(/.{1,4}/g).join('.');
  }
  function parsePairInput(raw) {
    var value = String(raw || '').trim();
    if (!value) return null;
    if (/^https?:\/\//i.test(value)) {
      try {
        var url = new URL(value);
        value = url.searchParams.get('pair') || (url.hash.indexOf('#pair=') === 0 ? decodeURIComponent(url.hash.slice(6)) : '');
      } catch (e) { return null; }
    }
    if (/^\d{6}-[A-Za-z0-9_.-]{16,}$/.test(value)) {
      var dash = value.indexOf('-');
      return { manual: true, code: value.slice(0, dash), secret: value.slice(dash + 1).replace(/\./g, '') };
    }
    try {
      var payload = decodePayload(value);
      return payload ? { manual: false, payload: payload } : null;
    } catch (e) { return null; }
  }
  function bytesToB64(bytes) {
    var binary = '';
    bytes.forEach(function (value) { binary += String.fromCharCode(value); });
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }
  function b64ToBytes(value) {
    var raw = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
    while (raw.length % 4) raw += '=';
    var binary = atob(raw);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  function encodePayload(value) {
    return bytesToB64(new TextEncoder().encode(JSON.stringify(value)));
  }
  function decodePayload(value) {
    return JSON.parse(new TextDecoder('utf-8').decode(b64ToBytes(value)));
  }
  function hash(value) {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value || ''))).then(function (buffer) {
      return Array.from(new Uint8Array(buffer)).map(function (v) { return v.toString(16).padStart(2, '0'); }).join('');
    });
  }
  function deriveKey(secret, pairId) {
    return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveKey']).then(function (base) {
      return crypto.subtle.deriveKey({
        name: 'PBKDF2',
        salt: new TextEncoder().encode('sdcu-remote:' + pairId),
        iterations: 120000,
        hash: 'SHA-256'
      }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    });
  }
  function encrypt(value) {
    var iv = crypto.getRandomValues(new Uint8Array(12));
    var data = new TextEncoder().encode(JSON.stringify(value));
    return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, state.key, data).then(function (buffer) {
      return bytesToB64(iv) + '.' + bytesToB64(new Uint8Array(buffer));
    });
  }
  function decrypt(value) {
    var parts = String(value || '').split('.');
    if (parts.length !== 2) return Promise.reject(new Error('加密数据格式不正确'));
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(parts[0]) }, state.key, b64ToBytes(parts[1])).then(function (buffer) {
      return JSON.parse(new TextDecoder('utf-8').decode(buffer));
    });
  }
  function rawApi(path, options) {
    options = options || {};
    var headers = {};
    var body = options.body;
    if (options.token) body = Object.assign({}, body || {}, { token: options.token });
    if (body) headers['Content-Type'] = 'application/json';
    return fetch(API + path, {
      method: options.method || 'GET',
      headers: headers,
      credentials: 'same-origin',
      body: body ? JSON.stringify(body) : undefined
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (body) {
        if (!response.ok) {
          var error = new Error((body && body.error) || 'remote_service_error');
          error.status = response.status;
          error.code = body && body.error;
          throw error;
        }
        return body;
      });
    });
  }
  function applySession(result) {
    if (!state.config || !result) return;
    if (result.token) state.config.token = result.token;
    if (result.tokenExpiresAt) state.config.tokenExpiresAt = result.tokenExpiresAt;
    if (result.refreshToken) state.config.refreshToken = result.refreshToken;
    if (result.refreshExpiresAt) state.config.refreshExpiresAt = result.refreshExpiresAt;
    saveConfig();
  }
  function refreshSession() {
    if (state.refreshPromise) return state.refreshPromise;
    if (!state.config || !state.config.refreshToken) return Promise.reject(new Error('refresh_token_missing'));
    var config = state.config;
    state.refreshPromise = rawApi('/session/refresh', {
      method: 'POST',
      body: { pairId: config.pairId, role: config.role, refreshToken: config.refreshToken }
    }).then(function (result) {
      applySession(result);
      return result;
    }).catch(function (error) {
      if (error.status === 401) {
        clearLocalPair();
        setStatus('配对已过期，请重新扫码。');
      }
      throw error;
    }).finally(function () {
      state.refreshPromise = null;
    });
    return state.refreshPromise;
  }
  function sessionApi(path, options) {
    options = options || {};
    if (!state.config) return Promise.reject(new Error('remote_not_ready'));
    var withToken = Object.assign({}, options, { token: state.config.token });
    return rawApi(path, withToken).catch(function (error) {
      if (error.code !== 'device_token_expired' || !state.config || !state.config.refreshToken) throw error;
      return refreshSession().then(function () {
        return rawApi(path, Object.assign({}, options, { token: state.config.token }));
      });
    });
  }
  async function upgradeLegacySession() {
    if (!state.config || state.config.refreshToken) return;
    try {
      var result = await rawApi('/session/bootstrap', {
        method: 'POST',
        body: { role: state.config.role, token: state.config.token }
      });
      applySession(result);
    } catch (e) {
      if (e.status === 401) {
        clearLocalPair();
        setStatus('配对已失效，请重新扫码。');
        throw e;
      }
    }
  }
  function saveConfig() {
    try { localStorage.setItem(PAIR_KEY, JSON.stringify(state.config)); } catch (e) {}
  }
  function loadConfig() {
    try {
      var value = JSON.parse(localStorage.getItem(PAIR_KEY) || 'null');
      if (value && value.pairId && value.token && value.secret && (value.role === 'desktop' || value.role === 'phone')) return value;
    } catch (e) {}
    return null;
  }
  function savePending(value) {
    state.pending = value;
    try {
      if (value) localStorage.setItem(PENDING_KEY, JSON.stringify(value));
      else localStorage.removeItem(PENDING_KEY);
    } catch (e) {}
  }
  function loadPending() {
    try {
      var value = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
      if (value && value.pairId && value.desktopToken && value.secret && value.expiresAt && new Date(value.expiresAt).getTime() > Date.now()) return value;
      localStorage.removeItem(PENDING_KEY);
    } catch (e) {}
    return null;
  }
  function saveCursor() {
    try { localStorage.setItem(CURSOR_KEY, state.config.pairId + '|' + state.cursor); } catch (e) {}
  }
  function loadCursor() {
    try {
      var value = localStorage.getItem(CURSOR_KEY) || '';
      if (value.indexOf(state.config.pairId + '|') === 0) return value.slice(state.config.pairId.length + 1);
    } catch (e) {}
    return '';
  }
  function preferredRole() {
    try {
      var saved = localStorage.getItem(ROLE_KEY);
      if (saved === 'desktop' || saved === 'phone') return saved;
    } catch (e) {}
    return window.matchMedia('(max-width:959px)').matches ? 'phone' : 'desktop';
  }
  function setStatus(value) { text('remote-status', value); }
  function render() {
    var role = state.config ? state.config.role : state.role;
    document.querySelectorAll('[data-remote-role]').forEach(function (button) {
      button.classList.toggle('on', button.getAttribute('data-remote-role') === role);
    });
    show('remote-connected', !!state.config);
    show('remote-tab-lease', !!state.config && role === 'phone');
    show('remote-desktop-setup', !state.config && role === 'desktop');
    show('remote-phone-setup', !state.config && role === 'phone');
    if (state.config) {
      text('remote-peer-name', role === 'desktop' ? (state.config.peerName || '手机') : (state.config.peerName || '电脑'));
      text('remote-peer-status', state.ready ? (state.peerOnline ? '在线 · 正在同步' : '已配对 · 等待对方上线') : '正在连接…');
      setStatus(state.ready ? '配对成功，设备令牌已保存在本机。' : '正在恢复配对连接…');
    } else if (state.pending) {
      setStatus('二维码等待手机扫描，5 分钟内有效。');
    } else {
      setStatus(role === 'desktop' ? '在电脑上生成二维码，手机扫码后自动连接。' : '用手机扫描电脑上的二维码，或粘贴配对码。');
    }
  }
  function setRole(role) {
    if (state.config) { setStatus('请先断开当前配对，再切换设备角色。'); return; }
    state.role = role === 'phone' ? 'phone' : 'desktop';
    try { localStorage.setItem(ROLE_KEY, state.role); } catch (e) {}
    render();
  }
  function drawQr(payload) {
    var canvas = el('remote-qr');
    if (!canvas || typeof qrcode !== 'function') return;
    var qr = qrcode(0, 'M');
    qr.addData(payload);
    qr.make();
    var count = qr.getModuleCount();
    var size = 240;
    var cell = size / count;
    canvas.width = size;
    canvas.height = size;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = '#1d1d1f';
    for (var row = 0; row < count; row++) {
      for (var col = 0; col < count; col++) {
        if (qr.isDark(row, col)) ctx.fillRect(Math.floor(col * cell), Math.floor(row * cell), Math.ceil(cell), Math.ceil(cell));
      }
    }
  }
  function pairPayload() {
    return encodePayload({ v: 1, pairId: state.pending.pairId, code: state.pending.code, secret: state.pending.secret, relay: API });
  }
  function renderPending() {
    if (!state.pending) { show('remote-qr-wrap', false); return; }
    show('remote-qr-wrap', true);
    text('remote-pair-code', state.pending.code);
    text('remote-manual-code', manualPairCode());
    text('remote-pair-expiry', '有效期至 ' + new Date(state.pending.expiresAt).toLocaleTimeString());
    drawQr(pairPayload());
  }
  async function createPair() {
    if (state.config) return;
    if (!crypto.subtle) { setStatus('当前浏览器不支持加密，无法配对。'); return; }
    var createButton = el('remote-create-pair');
    if (createButton) createButton.disabled = true;
    try {
      var secret = randomToken(16);
      var secretHash = await hash(secret);
      var result = await rawApi('/pair', { method: 'POST', body: { secretHash: secretHash, desktopName: '电脑' } });
      savePending({
        pairId: result.pairId,
        code: result.code,
        desktopToken: result.desktopToken,
        desktopRefreshToken: result.desktopRefreshToken,
        tokenExpiresAt: result.tokenExpiresAt,
        refreshExpiresAt: result.refreshExpiresAt,
        secret: secret,
        expiresAt: result.expiresAt
      });
      renderPending();
      render();
      startPendingPoll();
    } catch (error) {
      setStatus(error.status === 404 ? '配对服务尚未上线，请先发布新版。' : '生成二维码失败，请稍后重试。');
    } finally {
      if (createButton) createButton.disabled = false;
    }
  }
  function startPendingPoll() {
    if (state.pairTimer) clearInterval(state.pairTimer);
    var poll = async function () {
      if (!state.pending || state.config) return;
      if (new Date(state.pending.expiresAt).getTime() <= Date.now()) {
        savePending(null);
        if (state.pairTimer) { clearInterval(state.pairTimer); state.pairTimer = null; }
        setStatus('二维码已过期，请重新生成。');
        render();
        return;
      }
      try {
        var result = await rawApi('/pair/status?role=desktop', { method: 'POST', token: state.pending.desktopToken });
        if (result.status === 'paired') {
          state.config = {
            pairId: state.pending.pairId,
            role: 'desktop',
            token: state.pending.desktopToken,
            refreshToken: state.pending.desktopRefreshToken,
            tokenExpiresAt: state.pending.tokenExpiresAt,
            refreshExpiresAt: state.pending.refreshExpiresAt,
            secret: state.pending.secret,
            peerName: result.phoneName
          };
          savePending(null);
          if (state.pairTimer) { clearInterval(state.pairTimer); state.pairTimer = null; }
          saveConfig();
          startSync();
        }
      } catch (error) {
        if (error.status === 401 || error.status === 404 || error.status === 410) {
          savePending(null);
          if (state.pairTimer) { clearInterval(state.pairTimer); state.pairTimer = null; }
          render();
        }
      }
    };
    poll();
    state.pairTimer = setInterval(poll, 2000);
  }
  async function claimPayload(raw) {
    if (state.config) return;
    if (/^\s*\d{6}\s*$/.test(String(raw || ''))) {
      setStatus('6 位只是二维码校验码，不能单独配对。请粘贴电脑上的完整手动配对码，或重新扫码。');
      return;
    }
    var parsed = parsePairInput(raw);
    if (!parsed) { setStatus('配对内容无法识别，请粘贴完整手动配对码或重新扫码。'); return; }
    var value = parsed.payload || null;
    var secret = parsed.manual ? parsed.secret : value.secret;
    if (!parsed.manual && (!value || value.v !== 1 || !/^[0-9a-f-]{36}$/i.test(value.pairId || '') || !/^\d{6}$/.test(value.code || '') || !value.secret)) {
      setStatus('配对码内容不完整，请重新扫描。');
      return;
    }
    var claimButton = el('remote-claim-pair');
    if (claimButton) claimButton.disabled = true;
    try {
      var body = { code: parsed.manual ? parsed.code : value.code, secretHash: await hash(secret), phoneName: '手机' };
      var result;
      if (parsed.manual) result = await rawApi('/pair/claim-code', { method: 'POST', body: body });
      else result = await rawApi('/pair/claim', { method: 'POST', body: Object.assign(body, { pairId: value.pairId }) });
      state.config = {
        pairId: result.pairId,
        role: 'phone',
        token: result.phoneToken,
        refreshToken: result.phoneRefreshToken,
        tokenExpiresAt: result.tokenExpiresAt,
        refreshExpiresAt: result.refreshExpiresAt,
        secret: secret,
        peerName: result.desktopName
      };
      saveConfig();
      var input = el('remote-pair-payload');
      if (input) input.value = '';
      startSync();
    } catch (error) {
      setStatus(error.status === 410 ? '配对码已过期，请在电脑上重新生成。' : error.status === 403 ? '配对码或密钥不匹配。' : error.status === 404 ? '没有找到这组配对码，请在电脑上重新生成。' : '配对失败，请检查网络后重试。');
    } finally {
      if (claimButton) claimButton.disabled = false;
    }
  }
  function claimPasted() {
    var input = el('remote-pair-payload');
    if (input && input.value.trim()) claimPayload(input.value.trim());
  }
  function copyPairManual() {
    if (!state.pending) return;
    var value = manualPairCode();
    function done(ok) {
      setStatus(ok ? '完整手动配对码已复制，发到手机后粘贴即可。' : '复制失败，请手动选中屏幕上的配对码复制。');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(function () { done(true); }, function () { done(false); });
      return;
    }
    try {
      var area = document.createElement('textarea');
      area.value = value;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      var ok = document.execCommand('copy');
      area.remove();
      done(ok);
    } catch (e) { done(false); }
  }
  async function startScan() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { setStatus('当前浏览器不能调用摄像头，请使用手动配对码。'); return; }
    try {
      state.scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      var video = el('remote-scan-video');
      video.srcObject = state.scanStream;
      video.hidden = false;
      await video.play();
      var activeStream = state.scanStream;
      show('remote-scan-qr', false);
      show('remote-scan-stop', true);
      setStatus('正在识别二维码，请把电脑上的二维码放进取景框。');
      var detector = null;
      if (typeof BarcodeDetector !== 'undefined') {
        try { detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch (e) {}
      }
      var fallbackReady = false;
      if (typeof window.qrdEnsureZxing === 'function' && typeof window.qrdEnsureJsQR === 'function'
        && typeof window.qrdZXing === 'function' && typeof window.qrdJsQR === 'function') {
        var libs = await Promise.all([window.qrdEnsureZxing(), window.qrdEnsureJsQR()]).catch(function () { return [false, false]; });
        fallbackReady = !!(libs[0] || libs[1]);
      }
      if (!state.scanStream || state.scanStream !== activeStream) return;
      if (!detector && !fallbackReady) {
        stopScan();
        setStatus('这个浏览器无法识别二维码，请使用电脑上的完整手动配对码。');
        return;
      }
      var canvas = document.createElement('canvas');
      var ctx = canvas.getContext('2d');
      var scanning = false;
      state.scanTimer = setInterval(async function () {
        if (scanning || !video.videoWidth) return;
        scanning = true;
        try {
          var text = '';
          if (detector) {
            try {
              var codes = await detector.detect(video);
              if (codes && codes.length) text = codes[0].rawValue || '';
            } catch (e) {}
          }
          if (!text && fallbackReady) {
            var scale = Math.min(1, 900 / Math.max(video.videoWidth, video.videoHeight));
            canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
            canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            text = window.qrdZXing(canvas, false) || window.qrdJsQR(canvas) || window.qrdZXing(canvas, true);
          }
          if (text) {
            stopScan();
            claimPayload(text);
          }
        } finally { scanning = false; }
      }, 600);
    } catch (e) {
      stopScan();
      setStatus('无法打开摄像头，请检查权限，或使用电脑上的手动配对码。');
    }
  }
  function stopScan() {
    if (state.scanTimer) { clearInterval(state.scanTimer); state.scanTimer = null; }
    if (state.scanStream) {
      state.scanStream.getTracks().forEach(function (track) { try { track.stop(); } catch (e) {} });
      state.scanStream = null;
    }
    var video = el('remote-scan-video');
    if (video) { video.srcObject = null; video.hidden = true; }
    show('remote-scan-qr', true);
    show('remote-scan-stop', false);
  }
  async function startSync() {
    if (!state.config) return;
    state.ready = false;
    state.historyReady = false;
    render();
    try {
      await upgradeLegacySession();
      if (!state.config) return;
      state.key = await deriveKey(state.config.secret, state.config.pairId);
      state.cursor = loadCursor();
      state.ready = true;
      saveCursor();
      render();
      if (state.pollTimer) clearTimeout(state.pollTimer);
      pollEvents();
      heartbeat();
      if (state.heartbeatTimer) clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = setInterval(heartbeat, 15000);
      if (state.statusTimer) clearInterval(state.statusTimer);
      state.statusTimer = setInterval(refreshStatus, 10000);
      if (state.config.role === 'phone') requestHistory().catch(function () {});
    } catch (e) {
      state.ready = false;
      setStatus('无法恢复加密连接，请重新配对。');
      render();
    }
  }
  function enqueueTask(task) {
    var next = state.outboundChain.then(task);
    state.outboundChain = next.catch(function () {});
    return next;
  }
  function sendOnce(type, payload) {
    if (state.paused || !state.ready || !state.config || !state.key) return Promise.reject(new Error('remote_not_ready'));
    return encrypt(payload || {}).then(function (ciphertext) {
      return sessionApi('/events?role=' + state.config.role, {
        method: 'POST',
        body: { direction: state.config.role === 'desktop' ? 'to_phone' : 'to_desktop', type: type, ciphertext: ciphertext }
      });
    });
  }
  function send(type, payload) {
    if (state.paused || !state.ready || !state.config || !state.key) return Promise.reject(new Error('remote_not_ready'));
    return enqueueTask(function () { return sendOnce(type, payload); });
  }
  function scheduleAssetPurge(delay) {
    if (state.assetPurgeTimer) return;
    state.assetPurgeTimer = setTimeout(function () {
      state.assetPurgeTimer = null;
      if (!state.config || !state.ready) return;
      sessionApi('/assets/purge?role=' + state.config.role, { method: 'POST' }).catch(function () {});
    }, Math.max(1000, Number(delay) || 610000));
  }
  async function uploadAsset(dataUrl) {
    var ciphertext = await encrypt(String(dataUrl || ''));
    if (ciphertext.length > 2000000) throw new Error('图片加密后超过中继上限，请压缩后再试');
    var result = await sessionApi('/assets?role=' + state.config.role, {
      method: 'POST',
      body: { ciphertext: ciphertext }
    });
    scheduleAssetPurge(10 * 60 * 1000 + 5000);
    return { assetId: result.assetId, expiresAt: result.expiresAt };
  }
  async function uploadImages(images) {
    var refs = [];
    for (var i = 0; i < (images || []).length; i++) refs.push(await uploadAsset(images[i]));
    return refs;
  }
  async function downloadAsset(assetId) {
    var result = await sessionApi('/assets/download?role=' + state.config.role, {
      method: 'POST',
      body: { assetId: assetId }
    });
    return decrypt(result.ciphertext);
  }
  async function downloadAssets(refs) {
    var out = [];
    for (var i = 0; i < (refs || []).length; i++) {
      try { out.push(await downloadAsset(refs[i].assetId || refs[i])); }
      catch (error) {
        if (error && (error.code === 'asset_expired' || error.code === 'asset_not_found')) out.push('');
        else throw error;
      }
    }
    return out.filter(Boolean);
  }
  function sendScreenshot(image) {
    if (state.paused || !state.ready || !state.config || !state.key) return Promise.reject(new Error('remote_not_ready'));
    return enqueueTask(async function () {
      var asset = await uploadAsset(image);
      return sendOnce('qr_image', { assetId: asset.assetId, expiresAt: asset.expiresAt });
    });
  }
  async function pollEvents() {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    if (state.paused) { state.pollTimer = setTimeout(pollEvents, 1200); return; }
    if (!state.ready || !state.config) return;
    try {
      var result = await sessionApi('/events/read?role=' + state.config.role, { method: 'POST', body: { after: state.cursor } });
      for (var i = 0; i < (result.events || []).length; i++) {
        var event = result.events[i];
        var eventCursor = event.created_at + '|' + event.event_key;
        var payload;
        try { payload = await decrypt(event.ciphertext); } catch (e) {
          state.cursor = eventCursor;
          saveCursor();
          continue;
        }
        try { await handleEvent(event.type, payload, event); } catch (e) { break; }
        state.cursor = eventCursor;
        saveCursor();
      }
      saveCursor();
    } catch (error) {
      if (error.status === 401) {
        clearLocalPair();
        setStatus('配对已失效，请重新扫码。');
        return;
      }
    }
    state.pollTimer = setTimeout(pollEvents, 1200);
  }
  async function heartbeat() {
    if (state.paused || !state.ready || !state.config) return;
    try {
      if (!state.config.refreshToken) await upgradeLegacySession();
      if (!state.config) return;
      await sessionApi('/heartbeat?role=' + state.config.role, { method: 'POST' });
      await refreshStatus();
    } catch (e) {}
  }
  async function refreshStatus() {
    if (!state.ready || !state.config) return;
    try {
      var result = await sessionApi('/pair/status?role=' + state.config.role, { method: 'POST' });
      var peerTime = state.config.role === 'desktop' ? result.lastPhoneAt : result.lastDesktopAt;
      state.peerOnline = !!peerTime && Date.now() - new Date(peerTime).getTime() < 25000;
      render();
    } catch (e) {}
  }
  function suppress(fn) {
    state.suppress++;
    try { return fn(); } finally { state.suppress--; }
  }
  function newMessageId() { return 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }
  function takeMessageId() { var id = state.nextMessageId; state.nextMessageId = ''; return id; }
  function remember(id) {
    if (!id) return false;
    if (state.seen[id]) return false;
    state.seen[id] = true;
    if (Object.keys(state.seen).length > 1000) state.seen = {};
    return true;
  }
  function broadcastMessage(role, bodyText, images, usage, id) {
    if (state.suppress || !state.ready || state.config.role !== 'desktop' || state.seen[id]) return;
    var type = role === 'me' ? 'chat_user' : role === 'tool' ? 'chat_tool' : 'chat_ai';
    if (images && images.length) {
      enqueueTask(async function () {
        var assets = await uploadImages(images);
        return sendOnce(type, { id: id, text: bodyText || '', assets: assets, usage: usage || null });
      }).catch(function () {});
      return;
    }
    send(type, { id: id, text: bodyText || '', usage: usage || null }).catch(function () {});
  }
  function beginStream(node) {
    if (!state.ready || state.config.role !== 'desktop') return '';
    var id = newMessageId();
    node.setAttribute('data-mid', id);
    state.live = { id: id, node: node, text: '', pendingDelta: '', deltaTimer: null };
    return id;
  }
  function flushLiveDelta() {
    if (!state.live || !state.live.pendingDelta) return;
    var id = state.live.id, delta = state.live.pendingDelta;
    state.live.pendingDelta = '';
    if (state.live.deltaTimer) { clearTimeout(state.live.deltaTimer); state.live.deltaTimer = null; }
    send('chat_delta', { id: id, delta: delta }).catch(function () {});
  }
  function broadcastDelta(id, delta) {
    if (!id || !state.ready || state.config.role !== 'desktop') return;
    if (!state.live || state.live.id !== id) state.live = { id: id, node: null, text: '', pendingDelta: '', deltaTimer: null };
    state.live.text += delta;
    state.live.pendingDelta += delta;
    if (!state.live.deltaTimer) {
      state.live.deltaTimer = setTimeout(function () {
        if (!state.live) return;
        state.live.deltaTimer = null;
        flushLiveDelta();
      }, 120);
    }
  }
  function broadcastDone(id, bodyText, usage) {
    if (!id || !state.ready || state.config.role !== 'desktop') return;
    flushLiveDelta();
    send('chat_done', { id: id, text: bodyText || '', usage: usage || null }).catch(function () {});
    state.live = null;
  }
  function cancelStream(id) {
    if (!id || !state.ready || state.config.role !== 'desktop') return;
    if (state.live && state.live.deltaTimer) clearTimeout(state.live.deltaTimer);
    send('chat_cancel', { id: id }).catch(function () {});
    state.live = null;
  }
  function remoteAiMessage(payload) {
    var id = payload && payload.id;
    if (!remember(id)) return null;
    state.nextMessageId = id || '';
    try {
      return suppress(function () {
        var node = addChatMsg('ai', '');
        var bodyText = payload.text || '';
        if (aiBlockedText(bodyText)) bodyText = AI_BLOCK_REPLY;
        chatFormatAi(node, bodyText);
        if (payload.usage) paintStoredUsage(node, payload.usage);
        chatRecord('ai', bodyText, null, payload.usage || null);
        return node;
      });
    } finally { state.nextMessageId = ''; }
  }
  async function remoteAddMessage(role, payload) {
    if (role === 'ai') return remoteAiMessage(payload || {});
    var images = payload.images || [];
    var hadAssets = payload.assets && payload.assets.length;
    if (hadAssets) images = await downloadAssets(payload.assets);
    if (hadAssets && !images.length) payload = Object.assign({}, payload, { text: (payload.text ? payload.text + '\n' : '') + '[远程图片已过期]' });
    var id = payload && payload.id;
    if (!remember(id)) return null;
    state.nextMessageId = id || '';
    try {
      return suppress(function () {
        if (role === 'tool' && typeof payload.text === 'string' && payload.text.indexOf('[[SDCU_BROWSER_CARD]]') === 0) {
          var info = null;
          try { info = JSON.parse(payload.text.slice('[[SDCU_BROWSER_CARD]]'.length)); } catch (e) {}
          if (info && typeof browserRunUiRemoteRender === 'function') return browserRunUiRemoteRender(info, images[0] || '');
        }
        var cls = role === 'user' ? 'me' : 'tool';
        var node = addChatMsg(cls, payload.text || '', images);
        chatRecord(role, payload.text || (images.length ? '[远程图片]' : ''), images);
        return node;
      });
    } finally { state.nextMessageId = ''; }
  }
  function applyLiveDelta(payload) {
    var id = payload && payload.id;
    if (!id) return;
    if (!state.live || state.live.id !== id) {
      var node = document.createElement('div');
      node.className = 'chat-msg ai';
      node.setAttribute('data-mid', id);
      el('aichat-log').appendChild(node);
      state.live = { id: id, node: node, text: '' };
    }
    state.live.text += payload.delta || '';
    chatFormatAi(state.live.node, state.live.text);
    var log = el('aichat-log');
    log.scrollTop = log.scrollHeight;
  }
  function finishLive(payload) {
    var id = payload && payload.id;
    if (state.live && state.live.id === id) {
      state.live.node.remove();
      state.live = null;
    }
    remoteAiMessage(payload || {});
  }
  function persistCurrentThread() {
    if (!chatThread || !chatThread.msgs || !chatThread.msgs.length) return;
    var list = loadChatThreads();
    var id = chatThread.id || ('t' + Date.now());
    chatThread.id = id;
    var old = list.find(function (item) { return item.id === id; }) || null;
    var firstUser = '';
    chatThread.msgs.forEach(function (message) { if (!firstUser && message.r === 'user') firstUser = message.t || ''; });
    var title = (old && old.customTitle && old.title) ? old.title : (firstUser || '新对话').replace(/\s+/g, ' ').slice(0, 26);
    var usage = chatThread.u && chatThread.u.turns ? chatThread.u : usageTotalFromMsgs(chatThread.msgs);
    var entry = { id: id, time: Date.now(), title: title, msgs: chatThread.msgs.slice(-60) };
    if (usage && usage.turns) entry.u = usage;
    if (old && old.pinned) entry.pinned = true;
    if (old && old.customTitle) entry.customTitle = true;
    list = [entry].concat(list.filter(function (item) { return item.id !== id; }));
    saveChatThreads(list);
    renderSideChats();
  }
  async function resolveHistoryMessages(messages) {
    var out = [];
    for (var i = 0; i < (messages || []).length; i++) {
      var message = Object.assign({}, messages[i]);
      if (message.assets && message.assets.length) {
        var images = await downloadAssets(message.assets);
        delete message.assets;
        if (images.length) message.img = images;
        else message.t = (message.t ? message.t + '\n\n' : '') + '[历史图片已过期]';
      }
      out.push(message);
    }
    return out;
  }
  function showEphemeralScreenshot(image) {
    var node = suppress(function () {
      return addChatMsg('me', '电脑端发来一张页面截图，10 分钟后自动删除。', [image]);
    });
    if (!node) return;
    scheduleAssetPurge(10 * 60 * 1000 + 5000);
    var timer = setTimeout(function () {
      try { node.remove(); } catch (e) {}
      var index = state.ephemeralTimers.findIndex(function (item) { return item.timer === timer; });
      if (index >= 0) state.ephemeralTimers.splice(index, 1);
    }, 10 * 60 * 1000);
    state.ephemeralTimers.push({ timer: timer, node: node, removeNode: true });
  }
  function clearEphemeralScreenshots() {
    state.ephemeralTimers.splice(0).forEach(function (item) {
      clearTimeout(item.timer);
      if (item.removeNode) { try { item.node.remove(); } catch (e) {} }
    });
  }
  async function loadHistory(messages) {
    state.nextMessageId = '';
    state.live = null;
    var resolved = await resolveHistoryMessages((messages && messages.messages) || []);
    suppress(function () {
      chatThread = { id: (messages && messages.threadId) || null, msgs: resolved, u: (messages && messages.usage) || { p: 0, c: 0, t: 0, turns: 0 } };
      agentHistory = [];
      el('aichat-log').innerHTML = '';
      chatThread.msgs.forEach(function (message) {
        if (message.r === 'user') { addChatMsg('me', message.t, message.img); }
        else if (message.r === 'tool') { addChatMsg('tool', message.t); }
        else { var node = addChatMsg('ai', ''); chatFormatAi(node, message.t); paintStoredUsage(node, message.u); }
      });
      chatSyncQuick();
      renderUsageStats();
      persistCurrentThread();
    });
    state.historyReady = true;
    settleHistory();
  }
  function settleHistory(error) {
    if (state.historyTimer) { clearTimeout(state.historyTimer); state.historyTimer = null; }
    state.historyWaiters.splice(0).forEach(function (item) {
      if (error) item.reject(error);
      else item.resolve();
    });
  }
  function requestHistory() {
    if (state.historyReady) return Promise.resolve();
    var waiting = new Promise(function (resolve, reject) {
      state.historyWaiters.push({ resolve: resolve, reject: reject });
    });
    if (!state.historyTimer) {
      send('history_request', {}).catch(function (error) {
        settleHistory(error);
      });
      state.historyTimer = setTimeout(function () {
        settleHistory(new Error('电脑端对话尚未同步，图片较多时请稍后再试'));
      }, 120000);
    }
    return waiting;
  }
  function sendHistorySnapshot() {
    if (!state.ready || state.config.role !== 'desktop') return Promise.resolve();
    var source = chatThread.msgs.slice(-60).map(function (message) { return Object.assign({}, message); });
    var threadId = chatThread.id, usage = chatThread.u;
    return enqueueTask(async function () {
      var messages = [];
      for (var i = 0; i < source.length; i++) {
        var message = source[i];
        if (message.img && message.img.length) {
          try {
            var assets = await uploadImages(message.img);
            delete message.img;
            message.assets = assets;
          } catch (e) {
            delete message.img;
            message.t = (message.t ? message.t + '\n\n' : '') + '[历史图片同步失败或已过期]';
          }
        }
        messages.push(message);
      }
      return sendOnce('history_snapshot', { threadId: threadId, messages: messages, usage: usage });
    });
  }
  function enqueuePrompt(payload) {
    state.promptQueue.push(payload);
    processPromptQueue();
  }
  function schedulePrompt(delay) {
    if (state.promptTimer) clearTimeout(state.promptTimer);
    state.promptTimer = setTimeout(processPromptQueue, delay || 500);
  }
  async function processPromptQueue() {
    if (state.promptTimer) { clearTimeout(state.promptTimer); state.promptTimer = null; }
    if (state.processingPrompt || !state.config || state.config.role !== 'desktop' || !state.promptQueue.length) return;
    if (typeof agentBusy !== 'undefined' && (agentBusy || (typeof chatImageJobs !== 'undefined' && chatImageJobs))) {
      schedulePrompt();
      return;
    }
    state.processingPrompt = true;
    var payload = state.promptQueue.shift();
    if (!payload || (!String(payload.text || '').trim() && !(payload.images || []).length)) {
      state.processingPrompt = false;
      processPromptQueue();
      return;
    }
    remember(payload.id);
    state.nextMessageId = payload.id || '';
    el('aichat-in').value = payload.text || '';
    chatPendingImages = (payload.images || []).slice(0, CHAT_IMG_MAX);
    chatRenderAttach();
    aichatAsk();
    state.nextMessageId = '';
    state.processingPrompt = false;
    schedulePrompt();
  }
  function clearQueuedPrompts() {
    state.promptQueue = [];
    if (state.promptTimer) { clearTimeout(state.promptTimer); state.promptTimer = null; }
  }
  function remoteClearChat() {
    clearQueuedPrompts();
    suppress(function () { aichatClearChat(); });
  }
  function remoteNewChat() {
    clearQueuedPrompts();
    suppress(function () { chatNew(); });
  }
  async function handleEvent(type, payload, event) {
    if (type === 'prompt') {
      if (state.config.role === 'desktop') {
        payload = payload || {};
        if (payload.assets && payload.assets.length) payload.images = await downloadAssets(payload.assets);
        enqueuePrompt(payload);
      }
    } else if (type === 'history_request') {
      if (state.config.role === 'desktop') sendHistorySnapshot().catch(function () {});
    } else if (type === 'history_snapshot') {
      if (state.config.role === 'phone') await loadHistory(payload || {});
    } else if (type === 'chat_user') {
      await remoteAddMessage('user', payload || {});
    } else if (type === 'chat_ai') {
      await remoteAddMessage('ai', payload || {});
    } else if (type === 'chat_tool') {
      await remoteAddMessage('tool', payload || {});
    } else if (type === 'chat_delta') {
      if (state.config.role === 'phone') applyLiveDelta(payload || {});
    } else if (type === 'chat_done') {
      if (state.config.role === 'phone') finishLive(payload || {});
    } else if (type === 'chat_cancel') {
      if (state.config.role === 'phone' && state.live && state.live.id === payload.id) { state.live.node.remove(); state.live = null; }
    } else if (type === 'request_cancel') {
      if (state.config.role === 'phone' && window.RemoteSyncUi) window.RemoteSyncUi.cancelRequest(payload || {});
    } else if (type === 'chat_clear') {
      remoteClearChat();
    } else if (type === 'chat_reset') {
      remoteNewChat();
    } else if (type === 'qr_image') {
      if (state.config.role === 'phone' && payload) {
        var screenshot = payload.image || '';
        if (!screenshot && payload.assetId) {
          try { screenshot = await downloadAsset(payload.assetId); }
          catch (error) {
            if (error && (error.code === 'asset_expired' || error.code === 'asset_not_found')) {
              suppress(function () { addChatMsg('tool', '这张远程截图已经过期，已自动清除。'); });
              return;
            }
            throw error;
          }
        }
        if (screenshot) showEphemeralScreenshot(screenshot);
      }
    } else if (type === 'tab_lease_request') {
      if (state.config.role === 'desktop') handleTabLeaseRequest().catch(function () {});
    } else if (type === 'tab_lease_result') {
      if (state.config.role === 'phone') setStatus((payload && payload.message) || '标签页授权已处理。');
    } else if (type === 'secret_request' || type === 'action_confirm' || type === 'screenshot_confirm' || type === 'tab_authorize') {
      if (state.config.role === 'phone' && window.RemoteSyncUi) window.RemoteSyncUi.showRequest(type, payload || {});
    } else if (type === 'secret_response' || type === 'action_response') {
      if (state.config.role === 'desktop' && window.RemoteSyncUi) window.RemoteSyncUi.resolveResponse(type, payload || {});
    }
  }
  function clearLocalPair() {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    if (state.heartbeatTimer) clearInterval(state.heartbeatTimer);
    if (state.statusTimer) clearInterval(state.statusTimer);
    if (state.pairTimer) clearInterval(state.pairTimer);
    stopScan();
    state.config = null;
    state.key = null;
    state.ready = false;
    state.cursor = '';
    state.live = null;
    state.promptQueue = [];
    if (state.promptTimer) { clearTimeout(state.promptTimer); state.promptTimer = null; }
    state.historyReady = false;
    settleHistory(new Error('配对已断开'));
    clearEphemeralScreenshots();
    if (state.assetPurgeTimer) { clearTimeout(state.assetPurgeTimer); state.assetPurgeTimer = null; }
    try { localStorage.removeItem(PAIR_KEY); localStorage.removeItem(CURSOR_KEY); } catch (e) {}
    render();
  }
  async function unpair() {
    if (!state.config) return;
    if (state.paused && state.config.pendingUnpair) { /* retry below */ }
    else state.paused = true;
    state.config.pendingUnpair = true;
    saveConfig();
    setStatus('正在断开配对并撤销中继…');
    try {
      await sessionApi('/unpair?role=' + state.config.role, { method: 'POST' });
      clearLocalPair();
      state.paused = false;
      setStatus('已断开配对，中继已停止。');
    } catch (error) {
      if (error.status === 401) {
        clearLocalPair();
        state.paused = false;
        setStatus('配对已经失效，中继已停止。');
        return;
      }
      state.paused = true;
      setStatus('本机已停止同步，但服务端撤销未确认。请联网后再次点“断开配对”。');
    }
  }
  async function handleTabLeaseRequest() {
    if (state.config.role !== 'desktop') return;
    if (typeof sdcuExtRequest !== 'function') return;
    var result = { ok: false, message: '电脑端浏览器扩展不可用，无法授权标签页。' };
    try {
      var active = await sdcuExtRequest('active_tab', {}, 10000);
      if (!active || !active.ok) throw new Error((active && active.message) || '读取当前标签页失败');
      var approval = await RemoteSyncSensitive.request('tab_authorize', {
        domain: (function () { try { return new URL(active.url).hostname; } catch (e) { return ''; } })(),
        title: active.title,
        details: {
          site: (function () { try { return new URL(active.url).hostname; } catch (e) { return '未知网站'; } })(),
          title: active.title,
          account: '当前已打开的标签页',
          expires: '本次任务结束或 15 分钟'
        }
      });
      if (!approval || !approval.approved) result = { ok: false, message: '手机端没有授权当前标签页。' };
      else {
        var leased = await sdcuExtRequest('lease_active_tab', { tabId: active.tabId }, 10000);
        result = leased && leased.ok ? { ok: true, message: '已临时授权当前标签页：' + (leased.title || leased.url || '') } : { ok: false, message: (leased && leased.message) || '授权标签页失败。' };
      }
    } catch (e) { result = { ok: false, message: e && e.message ? e.message : '授权标签页失败。' }; }
    send('tab_lease_result', result).catch(function () {});
    setStatus(result.message);
  }
  function requestTabLease() {
    if (!state.ready || !state.config || state.config.role !== 'phone') { setStatus('只有已配对的手机可以发起临时标签页授权。'); return; }
    setStatus('正在读取电脑当前标签页…');
    send('tab_lease_request', {}).catch(function () { setStatus('授权请求没有发到电脑，请稍后重试。'); });
  }
  function releaseLease() {
    if (!window.sdcuExtRequest) return;
    window.sdcuExtRequest('release_lease', {}, 3000).catch(function () {});
  }
  function shouldRemotePrompt() {
    return !!(state.ready && state.config && state.config.role === 'phone');
  }
  function sendPrompt(bodyText, images) {
    return requestHistory().then(function () {
      var id = newMessageId();
      remember(id);
      return enqueueTask(async function () {
        var assets = await uploadImages(images || []);
        await sendOnce('prompt', { id: id, text: bodyText || '', assets: assets });
      }).then(function () {
        state.nextMessageId = id;
        suppress(function () { aichatAddMsg('user', bodyText || '', images || []); });
        state.nextMessageId = '';
      });
    });
  }

  window.RemoteSync = {
    init: function () {
      if (state.initialized) return;
      state.initialized = true;
      state.role = preferredRole();
      state.pending = loadPending();
      state.config = loadConfig();
      render();
      renderPending();
      if (state.config && state.config.pendingUnpair) {
        state.paused = true;
        unpair();
      } else if (state.config) startSync();
      else if (state.pending) startPendingPoll();
    },
    setRole: setRole,
    createPair: createPair,
    copyPairManual: copyPairManual,
    startScan: startScan,
    stopScan: stopScan,
    claimPasted: claimPasted,
    unpair: unpair,
    send: send,
    suppress: suppress,
    takeMessageId: takeMessageId,
    broadcastMessage: broadcastMessage,
    beginStream: beginStream,
    broadcastDelta: broadcastDelta,
    broadcastDone: broadcastDone,
    cancelStream: cancelStream,
    shouldRemotePrompt: shouldRemotePrompt,
    requestTabLease: requestTabLease,
    releaseLease: releaseLease,
    sendScreenshot: sendScreenshot,
    syncCurrentThread: sendHistorySnapshot,
    sendPrompt: sendPrompt,
    isReady: function () { return state.ready; },
    isInitialized: function () { return state.initialized; },
    pause: function () { state.paused = true; },
    resume: function () {
      state.paused = false;
      if (state.ready) { pollEvents(); heartbeat(); }
    },
    role: function () { return state.config ? state.config.role : state.role; },
    peerOnline: function () { return state.peerOnline; },
    sendChatClear: function () {
      if (!state.config || state.config.role !== 'desktop') return;
      clearQueuedPrompts();
      send('chat_clear', {}).catch(function () {});
    },
    sendChatReset: function () {
      if (!state.config || state.config.role !== 'desktop') return;
      clearQueuedPrompts();
      send('chat_reset', {}).catch(function () {});
    }
  };
})();
