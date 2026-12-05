'use strict';

let lastTabId = null;
let guardedTabId = null;
let lastFrameIds = {}; // frameKey -> chrome frameId, from the last snapshot
let leasedUntil = 0;
const LEASE_MS = 15 * 60 * 1000;
const TASK_MAX_MS = 31 * 60 * 1000;
let taskGrants = null;
const SITE_ORIGIN = 'https://student-discount-checkup-wp23guhgn9v.qoder.website';
const UI_STATE_KEY = 'sdcuBrowserUiState';
const UI_AVATAR_MAX = 320000;
let uiState = null;
let uiStateLoaded = false;
let bannerUnavailableTabs = {};
let previewTimers = {};

function cleanIdentity(identity) {
  identity = identity || {};
  var name = String(identity.name || '助手').trim().slice(0, 24) || '助手';
  var avatar = String(identity.avatar || '');
  if (!/^data:image\/(png|jpeg|webp);base64,/i.test(avatar) || avatar.length > UI_AVATAR_MAX) avatar = '';
  return { name: name, avatar: avatar };
}
function uiPublicState() {
  if (!uiState) return null;
  return {
    taskId: uiState.taskId || '',
    status: uiState.status || '',
    name: uiState.name || '助手',
    avatar: uiState.avatar || '',
    title: uiState.title || '',
    url: uiState.url || '',
    tabId: uiState.tabId || null,
    tabIds: Array.isArray(uiState.tabIds) ? uiState.tabIds.slice() : [],
    preview: uiState.preview || '',
    previewAt: uiState.previewAt || 0,
    message: uiState.message || '',
    updatedAt: uiState.updatedAt || 0
  };
}
async function loadUiState() {
  if (uiStateLoaded) return uiState;
  uiStateLoaded = true;
  try {
    var saved = await chrome.storage.session.get(UI_STATE_KEY);
    var value = saved && saved[UI_STATE_KEY];
    if (value && typeof value === 'object' && value.status) uiState = value;
  } catch (e) {}
  return uiState;
}
async function persistUiState() {
  try {
    if (uiState) await chrome.storage.session.set({ [UI_STATE_KEY]: uiState });
    else await chrome.storage.session.remove(UI_STATE_KEY);
  } catch (e) {}
}
async function notifySite(event, data) {
  try {
    var tabs = await chrome.tabs.query({ url: SITE_ORIGIN + '/*' });
    (tabs || []).forEach(function (tab) {
      if (!tab.id) return;
      chrome.tabs.sendMessage(tab.id, { __sdcu: 'ext', type: 'event', event: event, data: data }).catch(function () {});
    });
  } catch (e) {}
}
async function updateActionState() {
  try {
    if (!uiState) {
      await chrome.action.setBadgeText({ text: '' });
      await chrome.action.setTitle({ title: '学生优惠助手 · 浏览器执行桥' });
      return;
    }
    var status = uiState.status;
    if (status === 'working') {
      await chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
      await chrome.action.setBadgeText({ text: '●' });
      await chrome.action.setTitle({ title: uiState.name + '正在操控浏览器' });
    } else if (status === 'completed') {
      await chrome.action.setBadgeBackgroundColor({ color: '#6b7280' });
      await chrome.action.setBadgeText({ text: '✓' });
      await chrome.action.setTitle({ title: uiState.name + '已完成浏览器操作' });
    } else if (status === 'failed') {
      await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
      await chrome.action.setBadgeText({ text: '!' });
      await chrome.action.setTitle({ title: uiState.name + '的浏览器操作未完成' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
      await chrome.action.setTitle({ title: '学生优惠助手 · 浏览器执行桥' });
    }
  } catch (e) {}
}
async function broadcastUiState() {
  await persistUiState();
  await updateActionState();
  await notifySite('browser_state', uiPublicState());
  await refreshTaskBanners();
}
async function setTaskUi(patch) {
  if (!uiState) return;
  Object.assign(uiState, patch || {}, { updatedAt: Date.now() });
  await broadcastUiState();
}

function pageTaskBanner(config) {
  try {
    var old = document.getElementById('__sdcu_task_banner_host');
    if (old) old.remove();
    var collapsed = false;
    try { collapsed = localStorage.getItem('sdcuBannerCollapsed') === '1'; } catch (e) {}
    var host = document.createElement('div');
    host.id = '__sdcu_task_banner_host';
    host.style.all = 'initial';
    host.style.position = 'fixed';
    host.style.inset = '0 0 auto 0';
    host.style.zIndex = '2147483647';
    host.style.pointerEvents = 'none';
    var root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>'
      + ':host{all:initial}.wrap{position:fixed;top:0;left:0;right:0;pointer-events:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}'
      + '.bar{height:44px;box-sizing:border-box;display:flex;align-items:center;gap:10px;padding:0 12px;background:rgba(255,255,255,.98);border-bottom:1px solid #e5e7eb;box-shadow:0 3px 12px rgba(15,23,42,.08);pointer-events:none;color:#111827;font-size:13px}'
      + '.avatar{pointer-events:auto;width:30px;height:30px;border-radius:50%;border:1px solid #e5e7eb;background:#f3f4f6;position:relative;flex:0 0 auto;cursor:pointer;display:flex;align-items:center;justify-content:center;overflow:hidden;font-weight:700;color:#374151}'
      + '.avatar img{width:100%;height:100%;object-fit:cover;display:block}.dot{position:absolute;right:-1px;bottom:-1px;width:9px;height:9px;border-radius:50%;border:2px solid #fff;background:#9ca3af;pointer-events:none}'
      + '.working .dot{background:#16a34a}.failed .dot{background:#dc2626}.text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;pointer-events:none;color:#374151}'
      + 'button{pointer-events:auto;border:0;border-radius:8px;padding:6px 10px;font:inherit;font-size:12px;cursor:pointer}'
      + '.stop{background:#fee2e2;color:#b91c1c;font-weight:700}.close{margin-left:auto;background:transparent;color:#6b7280;font-size:18px;line-height:1;padding:4px 7px}'
      + '.collapsed .bar{width:96px;right:auto;border-radius:0 0 12px 0;padding:0 8px;gap:4px}.collapsed .text,.collapsed .stop{display:none}.collapsed .close{margin-left:0}'
      + '</style><div class="wrap ' + (config.status === 'working' ? 'working' : config.status === 'failed' ? 'failed' : 'done') + (collapsed ? ' collapsed' : '') + '">'
      + '<div class="bar"><div class="avatar" role="button" tabindex="0" aria-label="收起或展开提示">'
      + (config.avatar ? '<img alt="">' : '<span>' + String(config.name || '助手').slice(0, 1) + '</span>')
      + '<i class="dot"></i></div><div class="text"></div>'
      + (config.status === 'working' ? '<button class="stop" type="button">停止</button>' : '<button class="close" type="button" aria-label="关闭提示">×</button>')
      + '</div></div>';
    var img = root.querySelector('.avatar img');
    if (img && config.avatar) img.src = config.avatar;
    var name = String(config.name || '助手');
    root.querySelector('.text').textContent = config.status === 'working'
      ? name + '已开始操控此浏览器'
      : config.status === 'completed' ? name + '已完成浏览器操作' : name + '的浏览器操作未完成';
    var wrap = root.querySelector('.wrap');
    var avatar = root.querySelector('.avatar');
    function toggle(ev) {
      if (ev) { ev.preventDefault(); ev.stopPropagation(); }
      var next = !wrap.classList.contains('collapsed');
      wrap.classList.toggle('collapsed', next);
      try { localStorage.setItem('sdcuBannerCollapsed', next ? '1' : '0'); } catch (e) {}
    }
    avatar.addEventListener('click', toggle);
    avatar.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') toggle(ev); });
    var stop = root.querySelector('.stop');
    if (stop) stop.addEventListener('click', function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      try { chrome.runtime.sendMessage({ __sdcu: 'ext', action: 'ui_stop', args: {} }); } catch (e) {}
    });
    var close = root.querySelector('.close');
    if (close) close.addEventListener('click', function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      try { chrome.runtime.sendMessage({ __sdcu: 'ext', action: 'ui_dismiss', args: {} }); } catch (e) {}
    });
    document.documentElement.appendChild(host);
    return { ok: true };
  } catch (e) {
    return { ok: false, message: e && e.message ? e.message : '页面无法显示控制提示' };
  }
}
async function injectTaskBanner(tab) {
  if (!tab || !tab.id || !uiState || ['working', 'completed', 'failed'].indexOf(uiState.status) < 0) return;
  if (!Array.isArray(uiState.tabIds) || uiState.tabIds.indexOf(tab.id) < 0) return;
  if (!/^https?:\/\//i.test(tab.url || '') || (tab.status && tab.status !== 'complete')) return;
  if (/^https?:\/\/student-discount-checkup-wp23guhgn9v\.qoder\.website\//i.test(tab.url || '')) return;
  try {
    var result = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: pageTaskBanner,
      args: [{ status: uiState.status, name: uiState.name, avatar: uiState.avatar, title: uiState.title }]
    });
    var value = result && result[0] && result[0].result;
    if (value && value.ok === false) {
      if (uiState.status === 'working' && !bannerUnavailableTabs[tab.id]) {
        bannerUnavailableTabs[tab.id] = true;
        await notifySite('banner_unavailable', { tabId: tab.id, message: value.message || '页面上无法显示控制提示' });
      }
    } else if (bannerUnavailableTabs[tab.id]) {
      delete bannerUnavailableTabs[tab.id];
      await notifySite('banner_available', { tabId: tab.id });
    }
  } catch (e) {
    if (uiState.status === 'working' && !bannerUnavailableTabs[tab.id]) {
      bannerUnavailableTabs[tab.id] = true;
      await notifySite('banner_unavailable', { tabId: tab.id, message: '页面上无法显示控制提示' });
    }
  }
}
async function refreshTaskBanners() {
  await loadUiState();
  if (!uiState || !Array.isArray(uiState.tabIds) || !uiState.tabIds.length) return;
  for (var i = 0; i < uiState.tabIds.length; i++) {
    try {
      var tab = await getTab(uiState.tabIds[i]);
      if (tab && !tab.discarded) await injectTaskBanner(tab);
    } catch (e) {}
  }
}
async function removeTaskBanners() {
  if (!uiState || !Array.isArray(uiState.tabIds)) return;
  for (var i = 0; i < uiState.tabIds.length; i++) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: uiState.tabIds[i] },
        func: function () { var el = document.getElementById('__sdcu_task_banner_host'); if (el) el.remove(); }
      });
    } catch (e) {}
  }
}
async function taskTrackTab(tabId, opts) {
  await loadUiState();
  if (!uiState || uiState.status !== 'working' || !tabId) return;
  var tab = null;
  try { tab = await getTab(tabId); } catch (e) { return; }
  if (!tab || /^https?:\/\/student-discount-checkup-wp23guhgn9v\.qoder\.website\//i.test(tab.url || '')) return;
  uiState.tabIds = Array.isArray(uiState.tabIds) ? uiState.tabIds : [];
  if (uiState.tabIds.indexOf(tabId) < 0) uiState.tabIds.push(tabId);
  uiState.tabId = tabId;
  uiState.title = tab.title || uiState.title || '';
  uiState.url = tab.url || uiState.url || '';
  await persistUiState();
  await updateActionState();
  await injectTaskBanner(tab);
  if (opts && opts.notify !== false) await notifySite('browser_state', uiPublicState());
  if (opts && opts.preview) queueTaskPreview(tabId);
}
function queueTaskPreview(tabId) {
  if (!tabId) return;
  if (previewTimers[tabId]) clearTimeout(previewTimers[tabId]);
  previewTimers[tabId] = setTimeout(function () {
    delete previewTimers[tabId];
    captureTaskPreview(tabId).catch(function () {});
  }, 700);
}
async function captureTaskPreview(tabId) {
  await loadUiState();
  if (!uiState || uiState.status !== 'working' || !uiState.tabIds || uiState.tabIds.indexOf(tabId) < 0) return;
  var tab = null;
  try { tab = await getTab(tabId); } catch (e) { return; }
  if (!tab) return;
  var masked = 0, shouldUnmask = false;
  try {
    if (!tab.active) {
      await chrome.tabs.update(tabId, { active: true });
      await sleep(180);
      tab = await getTab(tabId);
    }
    try { await chrome.windows.update(tab.windowId, { focused: true }); } catch (e) {}
    shouldUnmask = true;
    masked = await maskCaptureTab(tabId);
    await sleep(120);
    var image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 55 });
    if (image.length > 260000) image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 35 });
    if (image.length > 260000) return;
    if (uiState && uiState.status === 'working') {
      uiState.preview = image;
      uiState.previewAt = Date.now();
      uiState.title = tab.title || uiState.title || '';
      uiState.url = tab.url || uiState.url || '';
      uiState.tabId = tabId;
      await persistUiState();
      await notifySite('browser_state', uiPublicState());
    }
  } catch (e) {
  } finally {
    if (shouldUnmask) await unmaskCaptureTab(tabId);
  }
}
async function finishTaskUi(status, message) {
  await loadUiState();
  if (!uiState || uiState.status !== 'working') return;
  uiState.status = status === 'completed' ? 'completed' : 'failed';
  uiState.message = String(message || '');
  uiState.updatedAt = Date.now();
  await broadcastUiState();
}
async function stopTaskFromUi() {
  await loadUiState();
  if (!uiState) return { ok: false, message: '当前没有浏览器任务。' };
  var taskId = uiState.taskId;
  var grants = await loadTaskGrants();
  if (taskId && grants[taskId]) { delete grants[taskId]; await saveTaskGrants(); }
  await finishTaskUi('failed', '用户已停止浏览器任务');
  await notifySite('task_stopped', uiPublicState());
  return { ok: true };
}
async function dismissTaskUi() {
  await loadUiState();
  await removeTaskBanners();
  uiState = null;
  await persistUiState();
  await updateActionState();
  await notifySite('task_dismissed', null);
  return { ok: true };
}
async function activateTaskTab(tabId) {
  await loadUiState();
  if (!uiState) return { ok: false, message: '当前没有浏览器任务。' };
  var candidates = tabId ? [Number(tabId)] : [Number(uiState.tabId)].concat(Array.isArray(uiState.tabIds) ? uiState.tabIds : []);
  for (var i = 0; i < candidates.length; i++) {
    if (!candidates[i]) continue;
    try {
      var tab = await getTab(candidates[i]);
      if (tab && tab.id) {
        await focusTab(tab.id);
        return { ok: true, tabId: tab.id };
      }
    } catch (e) {}
  }
  return { ok: false, message: '页面已关闭' };
}
async function syncTaskIdentity(identity) {
  await loadUiState();
  if (!uiState) return { ok: false, message: '当前没有浏览器任务。' };
  var clean = cleanIdentity(identity);
  uiState.name = clean.name;
  uiState.avatar = clean.avatar;
  uiState.updatedAt = Date.now();
  await broadcastUiState();
  return { ok: true };
}

async function loadTaskGrants() {
  if (taskGrants) return taskGrants;
  taskGrants = {};
  try {
    const saved = await chrome.storage.session.get('sdcuTaskGrants');
    if (saved && saved.sdcuTaskGrants && typeof saved.sdcuTaskGrants === 'object') taskGrants = saved.sdcuTaskGrants;
  } catch (e) {}
  return taskGrants;
}
async function saveTaskGrants() {
  try { await chrome.storage.session.set({ sdcuTaskGrants: taskGrants || {} }); } catch (e) {}
}
async function verifyTaskAuth(args, action) {
  const grants = await loadTaskGrants();
  const taskId = String(args.taskId || '');
  const grant = taskId ? grants[taskId] : null;
  if (!grant) return { ok: false, message: '缺少有效的浏览器任务授权，已拒绝执行。请重新发起任务。' };
  if (!Number.isFinite(Number(grant.expiresAt)) || Date.now() > Number(grant.expiresAt)) {
    delete grants[taskId];
    await saveTaskGrants();
    return { ok: false, message: '浏览器任务授权已过期，已拒绝执行。请重新发起任务。' };
  }
  if (['step', 'auto', 'full'].indexOf(grant.mode) < 0) return { ok: false, message: '浏览器任务审批模式无效，已拒绝执行。' };
  const approvalId = String(args.approvalId || '');
  const needsSingleApproval = grant.mode === 'step' || action === 'confirmed_click' || action === 'secure_fill' || action === 'capture';
  if (needsSingleApproval) {
    if (!approvalId) return { ok: false, message: '这个动作缺少一次性批准凭证，已拒绝执行。' };
    grant.used = Array.isArray(grant.used) ? grant.used : [];
    if (grant.used.indexOf(approvalId) >= 0) return { ok: false, message: '这个一次性批准凭证已经使用过，已拒绝重复执行。' };
    grant.used.push(approvalId);
    if (grant.used.length > 120) grant.used = grant.used.slice(-120);
    await saveTaskGrants();
  }
  return { ok: true };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/* ---------- 注入页面执行：只读标签/占位符，不读输入值；密码/文件框只计数 ---------- */
function pageSnapshot() {
  function clearIds(root) {
    try { root.querySelectorAll('[data-sdcu-idx]').forEach((el) => el.removeAttribute('data-sdcu-idx')); } catch (e) {}
    var hosts = [];
    try { hosts = root.querySelectorAll('*'); } catch (e) {}
    for (var i = 0; i < hosts.length; i++) { try { if (hosts[i].shadowRoot) clearIds(hosts[i].shadowRoot); } catch (e) {} }
  }
  clearIds(document);
  var elements = [];
  var sensitive = { password: 0, file: 0 };
  var n = 0;
  var seen = new Set();
  function walk(root) {
    if (!root || seen.has(root) || n >= 70) return;
    seen.add(root);
    var nodes = [];
    try { nodes = root.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"]'); } catch (e) {}
    for (var i = 0; i < nodes.length; i++) {
      if (n >= 70) break;
      var el = nodes[i];
      var rect = el.getBoundingClientRect();
      var style = window.getComputedStyle(el);
      if (rect.width < 2 || rect.height < 2 || style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) < 0.05) continue;
      var tag = el.tagName.toLowerCase();
      var type = String(el.getAttribute('type') || (tag === 'input' ? 'text' : '')).toLowerCase();
      if (type === 'hidden') continue;
      if (type === 'password') sensitive.password++;
      if (type === 'file') { sensitive.file++; continue; }
      if (el.disabled) continue;
      var text = '';
      if (tag === 'button' || tag === 'a' || el.getAttribute('role') === 'button' || el.getAttribute('role') === 'link') text = (el.innerText || el.textContent || '').trim().slice(0, 80);
      var label = el.getAttribute('aria-label') || '';
      if (!label && el.labels && el.labels.length) label = el.labels[0].textContent || '';
      if (!label) label = el.getAttribute('placeholder') || el.getAttribute('title') || '';
      var idx = String(n++);
      el.setAttribute('data-sdcu-idx', idx);
      elements.push({ idx: idx, tag: tag, type: type, text: text, label: String(label).trim().slice(0, 80), placeholder: String(el.getAttribute('placeholder') || '').slice(0, 80), name: String(el.getAttribute('name') || '').slice(0, 60), href: tag === 'a' ? String(el.getAttribute('href') || '').slice(0, 200) : '' });
    }
    var hosts = [];
    try { hosts = root.querySelectorAll('*'); } catch (e) {}
    for (var h = 0; h < hosts.length; h++) { if (n >= 70) break; try { if (hosts[h].shadowRoot) walk(hosts[h].shadowRoot); } catch (e) {} }
  }
  walk(document);
  function redact(s) {
    return String(s || '')
      .replace(/\S+@\S+\.\S+/g, '[email]')
      .replace(/1[3-9]\d{9}/g, '[phone]')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/\n{2,}/g, '\n')
      .trim();
  }
  function visible(el) {
    try {
      if (!el.getClientRects().length) return false;
      var st = window.getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) >= 0.05;
    } catch (e) { return false; }
  }
  function textOf(el) {
    try { return redact(el.innerText || el.textContent || ''); } catch (e) { return ''; }
  }
  function extractMainText() {
    var BAD = /(nav|navbar|menu|sidebar|side-?bar|footer|header|comment|related|recommend|toolbar|breadcrumb|share|advert|banner|login|search|catalog|toc)/i;
    var preferred = document.querySelector('article,main,[role="main"]');
    var roots = document.querySelectorAll('article,main,[role="main"],section,div');
    var limitRoots = Math.min(roots.length, 4000), candidates = [];
    for (var i = 0; i < limitRoots; i++) {
      var el = roots[i];
      var tag = el.tagName.toLowerCase();
      if (tag === 'nav' || tag === 'aside' || tag === 'footer' || tag === 'header' || !visible(el)) continue;
      var text = textOf(el);
      if (text.length < 80) continue;
      var cls = String(el.className || '') + ' ' + String(el.id || '');
      var semantic = tag === 'main' || tag === 'article' || el.getAttribute('role') === 'main';
      if (!semantic && BAD.test(cls)) continue;
      var linkLength = 0;
      try {
        var anchors = el.querySelectorAll('a');
        for (var a = 0; a < anchors.length && a < 300; a++) linkLength += String(anchors[a].innerText || anchors[a].textContent || '').length;
      } catch (e) {}
      var density = Math.min(0.8, linkLength / Math.max(1, text.length));
      var paragraphs = el.querySelectorAll('p').length;
      var score = text.length * (1 - density) + paragraphs * 80;
      candidates.push({ el: el, text: text, score: score });
    }
    candidates.sort(function (x, y) { return y.score - x.score; });
    var root = preferred && textOf(preferred).length >= 80 ? preferred : (candidates[0] ? candidates[0].el : null);
    var bodyText = '';
    if (root && root !== document.body) bodyText = textOf(root);
    if (!bodyText && document.body) {
      var clone = document.body.cloneNode(true);
      try {
        var junk = clone.querySelectorAll('script,style,noscript,template,svg,canvas,iframe,nav,header,footer,aside,button,input,textarea,select,[hidden],[aria-hidden="true"],[role="navigation"],[role="banner"],[role="contentinfo"]');
        for (var j = 0; j < junk.length; j++) if (junk[j].parentNode) junk[j].parentNode.removeChild(junk[j]);
        var blocks = clone.querySelectorAll('p,div,li,h1,h2,h3,h4,h5,h6,tr,section,article,dl,dt,dd');
        for (var b = 0; b < blocks.length; b++) blocks[b].appendChild(document.createTextNode('\n'));
        bodyText = redact(clone.textContent || '');
      } catch (e) { bodyText = ''; }
    }
    if (!bodyText) { try { bodyText = redact(document.body ? document.body.innerText : ''); } catch (e) {} }
    var shadowTexts = [];
    try {
      var scope = root || document;
      var hosts = scope.querySelectorAll('*');
      for (var h = 0; h < hosts.length && h < 120; h++) {
        var sh = hosts[h].shadowRoot;
        if (!sh) continue;
        var st = redact(sh.innerText || sh.textContent || '');
        if (st.length >= 20 && bodyText.indexOf(st.slice(0, 40)) < 0 && shadowTexts.indexOf(st) < 0) shadowTexts.push(st);
      }
    } catch (e) {}
    if (shadowTexts.length) bodyText += '\n' + shadowTexts.join('\n');
    var lines = bodyText.split(/\n+/), out = [], seenLine = {}, total = 0;
    for (var k = 0; k < lines.length; k++) {
      var line = redact(lines[k]);
      if (!line || line.length < 2 || seenLine[line]) continue;
      seenLine[line] = 1;
      out.push(line);
      total += line.length;
      if (total >= 60000) break;
    }
    return out.join('\n').slice(0, 60000);
  }
  var mainText = '';
  try { mainText = extractMainText(); } catch (e) { mainText = ''; }
  var pageText = mainText ? mainText.slice(0, 600) : '';
  if (!pageText) {
    try { pageText = redact(document.body ? document.body.innerText : '').slice(0, 600); } catch (e) { pageText = ''; }
  }
  return {
    url: location.href,
    title: document.title,
    scrollY: Math.round(window.scrollY),
    pageText: pageText,
    mainText: mainText,
    textLength: mainText.length,
    truncated: mainText.length >= 59999,
    sensitive: sensitive,
    elements: elements
  };
}

function pageClick(idx, confirmed) {
  var RISKY = /(提交|提交申请|确认提交|完成申请|支付|付款|购买|下单|立即支付|注册账号|创建账号|同意并|开始验证|立即验证|verify now|submit|place order|pay now|purchase|sign up|register|create account|confirm and submit)/i;
  function findEl(idx) {
    function search(root) {
      if (!root) return null;
      var el = null;
      try { el = root.querySelector('[data-sdcu-idx="' + idx + '"]'); } catch (e) {}
      if (el) return el;
      var hosts = [];
      try { hosts = root.querySelectorAll('*'); } catch (e) {}
      for (var i = 0; i < hosts.length; i++) { if (hosts[i].shadowRoot) { var f = search(hosts[i].shadowRoot); if (f) return f; } }
      return null;
    }
    return search(document);
  }
  var el = findEl(idx);
  if (!el) return { ok: false, message: '目标元素不存在，页面可能已经变化。' };
  var hay = [el.innerText, el.textContent, el.getAttribute('aria-label'), el.getAttribute('name')].filter(Boolean).join(' ');
  if (!confirmed && RISKY.test(hay)) return { ok: false, message: '这一步是提交/注册/支付/登录/验证类按钮，需要你手动点。' };
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
  var desc = (el.innerText || el.getAttribute('aria-label') || el.tagName || '').trim().slice(0, 60);
  try {
    var old = el.style.outline;
    el.style.outline = '2px solid rgba(185,154,99,.95)';
    setTimeout(function () { try { el.style.outline = old; } catch (e) {} }, 1800);
  } catch (e) {}
  el.click();
  return { ok: true, message: '已点击「' + desc + '」' };
}

function pageType(idx, text, secure) {
  var RISKY = /(password|passwd|密码|验证码|otp|captcha|证件|身份证|银行卡|card|支付|安全码|cvv)/i;
  function findEl(idx) {
    function search(root) {
      if (!root) return null;
      var el = null;
      try { el = root.querySelector('[data-sdcu-idx="' + idx + '"]'); } catch (e) {}
      if (el) return el;
      var hosts = [];
      try { hosts = root.querySelectorAll('*'); } catch (e) {}
      for (var i = 0; i < hosts.length; i++) { if (hosts[i].shadowRoot) { var f = search(hosts[i].shadowRoot); if (f) return f; } }
      return null;
    }
    return search(document);
  }
  var el = findEl(idx);
  if (!el) return { ok: false, message: '目标元素不存在，页面可能已经变化。' };
  var type = String(el.getAttribute('type') || '').toLowerCase();
  if (type === 'file') return { ok: false, message: '文件字段不能由模型填写。' };
  var hay = [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('id')].filter(Boolean).join(' ');
  if (!secure && (type === 'password' || RISKY.test(hay))) return { ok: false, message: '这个字段涉及密码/验证码/证件/支付，需要你自己填。' };
  try {
    el.focus();
    if (el.tagName === 'SELECT') {
      var want = String(text).trim();
      var opt = Array.from(el.options).find(function (o) { return o.textContent.trim() === want || o.value === want; });
      if (!opt) return { ok: false, message: '下拉框里没有匹配的选项。' };
      el.value = opt.value;
    } else if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var setter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (setter && setter.set) setter.set.call(el, String(text)); else el.value = String(text);
    } else {
      return { ok: false, message: '这个元素不支持直接填写。' };
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
    if (secure) text = '';
    return { ok: true, message: '已填写「' + (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '字段') + '」' };
  } catch (e) {
    return { ok: false, message: '填写失败：' + (e && e.message ? e.message : '未知错误') };
  }
}

function pageTargetInfo(idx) {
  function search(root) {
    if (!root) return null;
    var el = null;
    try { el = root.querySelector('[data-sdcu-idx="' + idx + '"]'); } catch (e) {}
    if (el) return el;
    var hosts = [];
    try { hosts = root.querySelectorAll('*'); } catch (e) {}
    for (var i = 0; i < hosts.length; i++) { if (hosts[i].shadowRoot) { var f = search(hosts[i].shadowRoot); if (f) return f; } }
    return null;
  }
  function norm(v) { return String(v || '').replace(/\s+/g, ' ').replace(/[：:，,。.!?！？]+/g, '').trim().toLowerCase().slice(0, 160); }
  var el = search(document);
  if (!el) return { ok: false, message: '目标元素不存在，页面可能已经变化。' };
  var labels = [];
  try { if (el.labels) Array.from(el.labels).forEach(function (l) { labels.push(l.innerText || l.textContent || ''); }); } catch (e) {}
  try { var pl = el.closest('label'); if (pl) labels.push(pl.innerText || pl.textContent || ''); } catch (e) {}
  var tag = String(el.tagName || '').toLowerCase();
  var type = String(el.getAttribute('type') || '').toLowerCase();
  var text = [el.innerText, el.textContent, type === 'submit' ? el.value : '', el.getAttribute('aria-label')].filter(Boolean).join(' ');
  return {
    ok: true,
    info: {
      tag: tag,
      type: type,
      name: norm(el.getAttribute('name')),
      autocomplete: norm(el.getAttribute('autocomplete')),
      label: norm(el.getAttribute('aria-label') || el.getAttribute('placeholder') || labels.join(' ')),
      text: norm(text),
      origin: location.origin,
      page: location.origin + location.pathname,
      url: location.href
    }
  };
}

function pageVerifyTarget(idx, expected, expiresAt) {
  if (!expected || !expiresAt || Date.now() > Number(expiresAt)) return { ok: false, message: '这次授权已过期，请重新确认。' };
  function search(root) {
    if (!root) return null;
    var el = null;
    try { el = root.querySelector('[data-sdcu-idx="' + idx + '"]'); } catch (e) {}
    if (el) return el;
    var hosts = [];
    try { hosts = root.querySelectorAll('*'); } catch (e) {}
    for (var i = 0; i < hosts.length; i++) { if (hosts[i].shadowRoot) { var f = search(hosts[i].shadowRoot); if (f) return f; } }
    return null;
  }
  function norm(v) { return String(v || '').replace(/\s+/g, ' ').replace(/[：:，,。.!?！？]+/g, '').trim().toLowerCase().slice(0, 160); }
  var el = search(document);
  if (!el) return { ok: false, message: '目标元素不存在，页面可能已经变化。' };
  var labels = [];
  try { if (el.labels) Array.from(el.labels).forEach(function (l) { labels.push(l.innerText || l.textContent || ''); }); } catch (e) {}
  try { var pl = el.closest('label'); if (pl) labels.push(pl.innerText || pl.textContent || ''); } catch (e) {}
  var tag = String(el.tagName || '').toLowerCase();
  var type = String(el.getAttribute('type') || '').toLowerCase();
  var text = [el.innerText, el.textContent, type === 'submit' ? el.value : '', el.getAttribute('aria-label')].filter(Boolean).join(' ');
  var a = {
    tag: tag,
    type: type,
    name: norm(el.getAttribute('name')),
    autocomplete: norm(el.getAttribute('autocomplete')),
    label: norm(el.getAttribute('aria-label') || el.getAttribute('placeholder') || labels.join(' ')),
    text: norm(text),
    origin: location.origin,
    page: location.origin + location.pathname,
    url: location.href
  };
  var b = expected;
  if (String(a.origin) !== String(b.origin) || String(a.page) !== String(b.page)) return { ok: false, message: '页面地址已经变化，已取消这次操作。' };
  if (String(a.tag) !== String(b.tag)) return { ok: false, message: '目标元素已经变化，已取消这次操作。' };
  if (a.type && b.type && String(a.type) !== String(b.type)) return { ok: false, message: '目标字段类型已经变化，已取消这次操作。' };
  if (a.name && b.name && String(a.name) !== String(b.name)) return { ok: false, message: '目标字段名称已经变化，已取消这次操作。' };
  var checks = 0, hits = 0;
  ['name', 'label', 'text'].forEach(function (key) {
    if (!a[key] || !b[key]) return;
    checks++;
    if (String(a[key]) === String(b[key])) hits++;
  });
  if (!checks) return { ok: false, message: '无法核对目标元素，已取消这次操作。' };
  if (hits < Math.min(2, checks)) return { ok: false, message: '页面上的目标已经变化，已取消这次操作（核对 ' + hits + '/' + checks + '）。' };
  return { ok: true, message: '目标核对通过' };
}

function pageApprovalContext(idx) {
  function search(root) {
    if (!root) return null;
    var el = null;
    try { el = root.querySelector('[data-sdcu-idx="' + idx + '"]'); } catch (e) {}
    if (el) return el;
    var hosts = [];
    try { hosts = root.querySelectorAll('*'); } catch (e) {}
    for (var i = 0; i < hosts.length; i++) { if (hosts[i].shadowRoot) { var f = search(hosts[i].shadowRoot); if (f) return f; } }
    return null;
  }
  var el = search(document);
  var text = '';
  try { text = document.body ? document.body.innerText : ''; } catch (e) {}
  text = String(text || '').slice(0, 12000);
  function pick(re) {
    var m = text.match(re);
    return m ? String(m[1] || '').replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  }
  var amount = pick(/(?:支付金额|应付金额|实付金额|订单金额|合计|金额|应付|实付)\s*[:：]?\s*((?:[¥￥$€]|CNY|RMB|USD)?\s*\d[\d,]*(?:\.\d{1,2})?\s*(?:元|CNY|RMB|USD)?)/i)
    || (text.match(/(?:[¥￥]\s*\d[\d,]*(?:\.\d{1,2})?)/) || [''])[0];
  var payee = pick(/(?:收款方|收款人|商户名称|商户|收款单位|Payee|Merchant)\s*[:：]\s*([^\n，,。;；]{2,60})/i);
  var account = pick(/(?:当前账号|登录账号|账号|账户|用户名|登录名|Account|Email|邮箱)\s*[:：]\s*([^\s\n，,。;；]{3,80})/i)
    || pick(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/);
  var label = '';
  if (el) label = [el.innerText, el.textContent, el.getAttribute('aria-label'), el.getAttribute('placeholder')].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  return {
    ok: true,
    context: {
      site: location.hostname,
      title: document.title,
      url: location.href,
      account: account,
      amount: amount,
      payee: payee,
      label: label
    }
  };
}

function pageMaskSensitive() {
  function norm(v) { return String(v || '').toLowerCase(); }
  var RISKY = /(password|passwd|密码|验证码|otp|captcha|one-time-code|动态码|安全码|短信码)/i;
  function all(root, out) {
    if (!root) return;
    try { root.querySelectorAll('input,textarea').forEach(function (el) { out.push(el); }); } catch (e) {}
    var hosts = [];
    try { hosts = root.querySelectorAll('*'); } catch (e) {}
    for (var i = 0; i < hosts.length; i++) { try { if (hosts[i].shadowRoot) all(hosts[i].shadowRoot, out); } catch (e) {} }
  }
  var fields = [];
  all(document, fields);
  var masked = 0;
  fields.forEach(function (el) {
    var type = norm(el.getAttribute('type'));
    var hay = [el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('autocomplete')].filter(Boolean).join(' ');
    try { if (el.labels) Array.from(el.labels).forEach(function (l) { hay += ' ' + (l.innerText || l.textContent || ''); }); } catch (e) {}
    if (type !== 'password' && !RISKY.test(hay)) return;
    var r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;
    var doc = el.ownerDocument || document;
    var mask = doc.createElement('div');
    mask.setAttribute('data-sdcu-capture-mask', '1');
    mask.style.cssText = 'position:fixed;z-index:2147483647;background:#3b332a;border-radius:4px;pointer-events:none;left:' + Math.max(0, r.left - 2) + 'px;top:' + Math.max(0, r.top - 2) + 'px;width:' + (r.width + 4) + 'px;height:' + (r.height + 4) + 'px;';
    (doc.body || doc.documentElement).appendChild(mask);
    masked++;
  });
  return masked;
}

function pageUnmaskSensitive() {
  var removed = 0;
  try { document.querySelectorAll('[data-sdcu-capture-mask]').forEach(function (el) { el.remove(); removed++; }); } catch (e) {}
  var hosts = [];
  try { hosts = document.querySelectorAll('*'); } catch (e) {}
  for (var i = 0; i < hosts.length; i++) {
    try { if (hosts[i].shadowRoot) hosts[i].shadowRoot.querySelectorAll('[data-sdcu-capture-mask]').forEach(function (el) { el.remove(); removed++; }); } catch (e) {}
  }
  return removed;
}

function pageFocusTarget(idx) {
  function search(root) {
    if (!root) return null;
    var el = null;
    try { el = root.querySelector('[data-sdcu-idx="' + idx + '"]'); } catch (e) {}
    if (el) return el;
    var hosts = [];
    try { hosts = root.querySelectorAll('*'); } catch (e) {}
    for (var i = 0; i < hosts.length; i++) { if (hosts[i].shadowRoot) { var f = search(hosts[i].shadowRoot); if (f) return f; } }
    return null;
  }
  var el = search(document);
  if (!el) return { ok: false, message: '目标元素不存在，页面可能已经变化。' };
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); if (typeof el.focus === 'function') el.focus(); } catch (e) {}
  return { ok: true, message: '已定位到目标字段，请你在电脑上手动输入。' };
}

function pageScroll(dir) {
  var y = window.scrollY + (dir === 'up' ? -520 : 520);
  window.scrollTo({ top: y, behavior: 'smooth' });
  return { ok: true, message: dir === 'up' ? '向上滚动' : '向下滚动' };
}

function pageFingerprint() {
  var t = '';
  try { t = document.body ? document.body.innerText : ''; } catch (e) {}
  var count = 0;
  try { count = document.querySelectorAll('a,button,input,textarea,select').length; } catch (e) {}
  return location.href + '|' + document.title + '|' + t.length + '|' + count;
}

/* ---------- 后台工具 ---------- */
async function getTab(tabId) { return chrome.tabs.get(tabId); }
async function waitComplete(tabId, timeout) {
  var end = Date.now() + (timeout || 15000);
  while (Date.now() < end) {
    var tab = null;
    try { tab = await getTab(tabId); } catch (e) { return null; }
    if (tab && tab.status === 'complete') return tab;
    await sleep(350);
  }
  try { return await getTab(tabId); } catch (e) { return null; }
}
async function saveWorkingTab(id, lease) {
  lastTabId = id;
  guardedTabId = id;
  leasedUntil = Number(lease) || 0;
  try { await chrome.storage.session.set({ sdcuWorkingTab: { id: id, leasedUntil: leasedUntil } }); } catch (e) {}
  try { await taskTrackTab(id, { preview: true }); } catch (e) {}
}
async function loadWorkingTab() {
  if (lastTabId) return lastTabId;
  try {
    var s = await chrome.storage.session.get('sdcuWorkingTab');
    var saved = s && s.sdcuWorkingTab;
    if (typeof saved === 'number') { lastTabId = saved; leasedUntil = 0; }
    else if (saved && saved.id) { lastTabId = saved.id; leasedUntil = Number(saved.leasedUntil) || 0; }
  } catch (e) {}
  if (lastTabId) {
    if (leasedUntil && Date.now() > leasedUntil) { await clearWorkingTab(); return null; }
    guardedTabId = lastTabId;
  }
  return lastTabId;
}
async function clearWorkingTab() {
  lastTabId = null;
  guardedTabId = null;
  leasedUntil = 0;
  try { await chrome.storage.session.remove('sdcuWorkingTab'); } catch (e) {}
  try { await chrome.storage.local.remove('sdcuWorkingTab'); } catch (e) {}
}
async function currentWorkingTab() {
  await loadWorkingTab();
  if (!lastTabId) return null;
  try {
    var t = await getTab(lastTabId);
    if (t && !t.discarded) return lastTabId;
  } catch (e) {}
  await clearWorkingTab();
  return null;
}
async function runInFrame(tabId, frameId, func, args) {
  var target = { tabId: tabId };
  if (frameId !== null && frameId !== undefined) target.frameIds = [frameId];
  var results = await chrome.scripting.executeScript({ target: target, func: func, args: args || [] });
  return results && results[0] && results[0].result;
}
async function maskCaptureTab(tabId) {
  var results = await chrome.scripting.executeScript({ target: { tabId: tabId, allFrames: true }, func: pageMaskSensitive });
  return (results || []).reduce(function (sum, item) { return sum + (Number(item && item.result) || 0); }, 0);
}
async function unmaskCaptureTab(tabId) {
  try { await chrome.scripting.executeScript({ target: { tabId: tabId, allFrames: true }, func: pageUnmaskSensitive }); } catch (e) {}
}
function pageContentSignal() {
  var text = '';
  try { text = document.body ? (document.body.innerText || document.body.textContent || '') : ''; } catch (e) { text = ''; }
  return {
    ready: document.readyState,
    length: String(text || '').replace(/\s+/g, '').length,
    title: document.title || '',
    sample: String(text || '').slice(0, 80) + '|' + String(text || '').slice(-80)
  };
}
async function waitForStableContent(tabId, timeout) {
  var deadline = Date.now() + (timeout || 4500);
  var last = '', stable = 0;
  while (Date.now() < deadline) {
    var results = null;
    try {
      results = await chrome.scripting.executeScript({ target: { tabId: tabId, allFrames: true }, func: pageContentSignal });
    } catch (e) {
      break;
    }
    var signals = (results || []).map(function (item) { return item && item.result; }).filter(Boolean);
    var ready = signals.length > 0 && signals.every(function (s) { return s.ready === 'complete'; });
    var length = signals.reduce(function (sum, s) { return sum + (Number(s.length) || 0); }, 0);
    var signature = signals.map(function (s) { return s.ready + ':' + s.length + ':' + s.title + ':' + s.sample; }).join('|');
    if (ready && length >= 80 && signature === last) stable++;
    else stable = 0;
    last = signature;
    if (stable >= 2) break;
    await sleep(350);
  }
}
async function snapshotTab(tabId) {
  await waitForStableContent(tabId, 5000);
  var results = null;
  try {
    results = await chrome.scripting.executeScript({ target: { tabId: tabId, allFrames: true }, func: pageSnapshot });
  } catch (e) {
    results = await chrome.scripting.executeScript({ target: { tabId: tabId }, func: pageSnapshot });
  }
  var frames = [], elements = [], sensitive = { password: 0, file: 0 }, top = null, frameIds = {}, frameTexts = [];
  (results || []).forEach(function (r, i) {
    var res = r && r.result;
    if (!res) return;
    var key = 'f' + i;
    frameIds[key] = r.frameId;
    if (r.frameId === 0 || !top) top = res;
    if (res.mainText && res.mainText.length >= 40) frameTexts.push(res.mainText);
    frames.push({ key: key, url: res.url, title: res.title, elements: (res.elements || []).length });
    sensitive.password += (res.sensitive && res.sensitive.password) || 0;
    sensitive.file += (res.sensitive && res.sensitive.file) || 0;
    (res.elements || []).forEach(function (e) {
      if (elements.length >= 70) return;
      elements.push({ idx: key + '-' + e.idx, frameKey: key, localIdx: e.idx, tag: e.tag, type: e.type, text: e.text, label: e.label, placeholder: e.placeholder, name: e.name, href: e.href });
    });
  });
  frameTexts.sort(function (a, b) { return b.length - a.length; });
  lastFrameIds = frameIds;
  var bestText = frameTexts[0] || (top ? top.mainText : '');
  return {
    url: top ? top.url : '', title: top ? top.title : '', scrollY: top ? top.scrollY : 0,
    pageText: top ? top.pageText : '', mainText: bestText, textLength: bestText.length,
    truncated: bestText.length >= 59999, sensitive: sensitive, frames: frames, elements: elements
  };
}
function resolveIdx(idx) {
  var s = String(idx || '');
  var m = s.match(/^(f\d+)-(\d+)$/);
  if (m) return { frameKey: m[1], localIdx: m[2] };
  return { frameKey: 'f0', localIdx: s };
}
async function fingerprint(tabId, frameId) {
  try { return await runInFrame(tabId, frameId, pageFingerprint, []); } catch (e) {}
  try { return await runInFrame(tabId, 0, pageFingerprint, []); } catch (e) { return null; }
}
async function waitForChange(tabId, before, frameId, timeout) {
  if (!before) return { changed: false };
  var end = Date.now() + (timeout || 3500);
  while (Date.now() < end) {
    var tab = null;
    try { tab = await getTab(tabId); } catch (e) { return { changed: true, closed: true }; }
    if (tab && tab.status === 'complete') {
      var now = await fingerprint(tabId, frameId);
      if (now && now !== before) return { changed: true };
    }
    await sleep(300);
  }
  return { changed: false };
}
async function freshTabAfter(windowId, beforeIds) {
  try {
    var tabs = await chrome.tabs.query({ windowId: windowId });
    return tabs.find(function (t) { return t.id && !beforeIds.has(t.id) && t.active; }) || null;
  } catch (e) { return null; }
}
async function focusTab(tabId) {
  if (!tabId) return;
  try {
    var t = await getTab(tabId);
    await chrome.tabs.update(tabId, { active: true });
    if (t && t.windowId != null) {
      try { await chrome.windows.update(t.windowId, { focused: true }); } catch (e) {}
    }
  } catch (e) {}
}

/* ---------- 公网地址校验：页面和扩展都不能主动访问本机、内网或云元数据 ---------- */
function blockedIpv4Host(host) {
  var p = host.split('.').map(Number);
  if (p.length !== 4 || p.some(function (n) { return !Number.isInteger(n) || n < 0 || n > 255; })) return false;
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 192 && p[1] === 0 && p[2] === 0) return true;
  if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
  return p[0] >= 224;
}
function blockedIpv6Host(host) {
  var h = host.toLowerCase();
  if (h === '::' || h === '::1' || h.indexOf('%') !== -1) return true;
  if (h.indexOf('::ffff:') === 0) {
    var tail = h.slice(7);
    if (tail.indexOf('.') !== -1) return blockedIpv4Host(tail);
    var parts = tail.split(':');
    if (parts.length === 2) return blockedIpv4Host([parseInt(parts[0], 16) >> 8, parseInt(parts[0], 16) & 255, parseInt(parts[1], 16) >> 8, parseInt(parts[1], 16) & 255].join('.'));
  }
  var first = h.split(':')[0];
  return !!first && (/^f[cd]/.test(first) || /^fe[89ab]/.test(first) || /^ff/.test(first));
}
function blockedPublicHost(host) {
  var h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost' || h === 'localhost.localdomain' || h === 'metadata' || h === 'instance-data') return true;
  if (h === 'metadata.google.internal' || /\.(localhost|local|internal|lan|home\.arpa)$/.test(h)) return true;
  return h.indexOf(':') !== -1 ? blockedIpv6Host(h) : blockedIpv4Host(h);
}
function validatePublicHttpUrl(value) {
  var u;
  try { u = new URL(String(value || '').trim()); } catch (e) { return { ok: false, message: '网址格式不正确。' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, message: '只允许 http/https 网址。' };
  if (u.username || u.password) return { ok: false, message: '网址里不能包含账号或密码。' };
  if (blockedPublicHost(u.hostname)) return { ok: false, message: '不允许访问本机、内网、链路本地或云元数据地址。' };
  return { ok: true, url: u.href };
}
function validateApiProxyUrl(value) {
  var u;
  try { u = new URL(String(value || '').trim()); } catch (e) { return { ok: false, message: '接口地址格式不正确。' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, message: '接口地址只允许 HTTPS；本地 localhost / 127.0.0.1 可用 HTTP。' };
  if (u.username || u.password) return { ok: false, message: '接口地址里不能包含账号或密码。' };
  if (u.hash) return { ok: false, message: '接口地址不能包含片段。' };
  var host = String(u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  var local = host === 'localhost' || host === '127.0.0.1';
  if (!local && blockedPublicHost(host)) return { ok: false, message: '不允许访问本机、内网、链路本地或云元数据地址。' };
  if (u.protocol !== 'https:' && !local) return { ok: false, message: 'API 地址必须使用 HTTPS；只有 localhost / 127.0.0.1 可用 HTTP。' };
  return { ok: true, url: u.href };
}
function unsafeSnapshotUrl(snapshot) {
  var url = snapshot && snapshot.url;
  if (!url || !/^https?:\/\//i.test(url)) return false;
  return !validatePublicHttpUrl(url).ok;
}
async function guardSnapshotTab(tabId, snapshot) {
  if (!unsafeSnapshotUrl(snapshot)) return null;
  try { await chrome.tabs.remove(tabId); } catch (e) {}
  await clearWorkingTab();
  return { ok: false, message: '页面跳转到了本机、内网或云元数据地址，已关闭该标签并停止操作。' };
}

/* ---------- API 转发：仅转发用户网页里配置的 AI 接口，不保存请求内容 ---------- */
var proxyControllers = new Map();
async function apiProxy(args) {
  var checked = validateApiProxyUrl(args.url);
  if (!checked.ok) return { ok: false, message: checked.message };
  var url = checked.url;
  var method = String(args.method || 'POST').toUpperCase();
  if (method !== 'GET' && method !== 'POST') return { ok: false, message: '扩展只转发 GET / POST 请求。' };
  var allowed = { authorization: 1, 'content-type': 1, accept: 1, 'x-api-key': 1, 'api-key': 1, 'x-goog-api-key': 1 };
  var sensitive = { authorization: 1, 'x-api-key': 1, 'api-key': 1, 'x-goog-api-key': 1 };
  var headers = {};
  var source = args.headers && typeof args.headers === 'object' ? args.headers : {};
  Object.keys(source).forEach(function (k) {
    var low = k.toLowerCase();
    if (allowed[low] && typeof source[k] === 'string') headers[k] = source[k];
  });
  var body = method === 'POST' ? String(args.body || '') : undefined;
  if (body && body.length > 8 * 1024 * 1024) return { ok: false, message: '请求体超过 8 MB，扩展不转发。' };
  var controller = new AbortController();
  var requestId = String(args.requestId || '');
  if (requestId) proxyControllers.set(requestId, controller);
  var timer = setTimeout(function () { controller.abort(); }, 110000);
  try {
    for (var redirects = 0; redirects < 6; redirects++) {
      var response = await fetch(url, { method: method, headers: headers, body: body, credentials: 'omit', redirect: 'manual', signal: controller.signal });
      if ([301, 302, 303, 307, 308].indexOf(response.status) < 0) {
        var text = await response.text();
        return { ok: true, status: response.status, statusText: response.statusText, contentType: response.headers.get('content-type') || '', body: text };
      }
      var location = response.headers.get('location');
      if (!location) return { ok: false, message: '接口返回重定向但没有目标地址，已停止转发。' };
      var next;
      try { next = new URL(location, url); } catch (e) { return { ok: false, message: '接口重定向地址无效，已停止转发。' }; }
      var nextChecked = validateApiProxyUrl(next.href);
      if (!nextChecked.ok) return { ok: false, message: '接口重定向到不安全地址，已停止转发：' + nextChecked.message };
      if (next.origin !== new URL(url).origin) {
        Object.keys(headers).forEach(function (k) { if (sensitive[k.toLowerCase()]) delete headers[k]; });
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
      url = nextChecked.url;
    }
    return { ok: false, message: '接口重定向次数过多，已停止转发。' };
  } catch (e) {
    var cancelled = requestId && !proxyControllers.has(requestId);
    return { ok: false, message: e && e.name === 'AbortError' ? (cancelled ? '接口请求已取消。' : '接口请求超时（110 秒）。') : '扩展转发失败：' + (e && e.message ? e.message : '网络错误') };
  } finally {
    clearTimeout(timer);
    if (requestId) proxyControllers.delete(requestId);
  }
}

async function handle(msg) {
  var action = msg.action;
  var args = msg.args || {};
  if (action === 'apiProxyCancel') {
    var ctl = proxyControllers.get(String(args.requestId || ''));
    if (ctl) ctl.abort();
    proxyControllers.delete(String(args.requestId || ''));
    return { ok: true };
  }
  if (action === 'apiProxy') return apiProxy(args);
  await loadUiState();
  if (action === 'ui_stop') return stopTaskFromUi();
  if (action === 'ui_dismiss') return dismissTaskUi();
  if (action === 'activate_task_tab') return activateTaskTab(args.tabId);
  if (action === 'sync_identity') return syncTaskIdentity(args.identity);
  if (action === 'popup_state') {
    var popup = uiPublicState();
    var popupTab = null;
    if (uiState && uiState.tabId) { try { popupTab = await getTab(uiState.tabId); } catch (e) {} }
    return { ok: true, state: popup, tabExists: !!(popupTab && popupTab.id) };
  }
  if (action === 'status') {
    var tabIdNow = await currentWorkingTab();
    var tabNow = null;
    if (tabIdNow) { try { tabNow = await getTab(tabIdNow); } catch (e) {} }
    return {
      ok: true,
      available: true,
      workingTabId: tabIdNow || null,
      workingTab: tabNow ? { title: tabNow.title || '', url: tabNow.url || '' } : null,
      leasedUntil: leasedUntil || 0,
      ui: uiPublicState()
    };
  }
  if (action === 'begin_task') {
    var taskId = String(args.taskId || '');
    var mode = String(args.mode || '');
    var expiresAt = Number(args.expiresAt) || 0;
    if (!taskId || ['step', 'auto', 'full'].indexOf(mode) < 0 || !Number.isFinite(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + TASK_MAX_MS) {
      return { ok: false, message: '浏览器任务授权参数无效。' };
    }
    var grants = await loadTaskGrants();
    grants[taskId] = { mode: mode, expiresAt: expiresAt, used: [], createdAt: Date.now() };
    Object.keys(grants).forEach(function (id) { if (Date.now() > Number(grants[id].expiresAt || 0)) delete grants[id]; });
    await saveTaskGrants();
    var identity = cleanIdentity(args.identity);
    uiState = {
      taskId: taskId, status: 'working', name: identity.name, avatar: identity.avatar,
      title: '', url: '', tabId: null, tabIds: [], preview: '', message: '', updatedAt: Date.now()
    };
    await broadcastUiState();
    return { ok: true, taskId: taskId, mode: mode, expiresAt: expiresAt };
  }
  if (action === 'end_task' || action === 'revoke_task') {
    var endId = String(args.taskId || '');
    var stored = await loadTaskGrants();
    if (endId && stored[endId]) { delete stored[endId]; await saveTaskGrants(); }
    if (uiState && uiState.taskId === endId) {
      var endStatus = args.status === 'completed' || args.reason === 'completed' ? 'completed' : 'failed';
      await finishTaskUi(endStatus, args.message || (endStatus === 'completed' ? '已完成浏览器操作' : '浏览器任务未完成'));
    }
    return { ok: true, taskId: endId };
  }
  if (action === 'active_tab') {
    var activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
    var activeTab = activeTabs && activeTabs[0];
    if (!activeTab || !activeTab.id) return { ok: false, message: '没有可授权的当前标签页。' };
    if (!activeTab.url || !/^https?:\/\//i.test(activeTab.url) || !validatePublicHttpUrl(activeTab.url).ok) return { ok: false, message: '当前标签页不是允许操作的公网 http/https 页面。' };
    if (/^https:\/\/student-discount-checkup-wp23guhgn9v\.qoder\.website\//i.test(activeTab.url)) return { ok: false, message: '当前是助手网站本身，请切换到要操作的网页后再授权。' };
    return { ok: true, tabId: activeTab.id, title: activeTab.title || '', url: activeTab.url };
  }
  if (action === 'lease_active_tab') {
    var leaseTab = null;
    try { leaseTab = await getTab(Number(args.tabId)); } catch (e) {}
    if (!leaseTab || !leaseTab.id) return { ok: false, message: '要授权的标签页已经关闭。' };
    if (!leaseTab.active) return { ok: false, message: '要授权的标签页已不在前台，请重新授权。' };
    if (!leaseTab.url || !/^https?:\/\//i.test(leaseTab.url) || !validatePublicHttpUrl(leaseTab.url).ok) return { ok: false, message: '这个标签页不是允许操作的公网页面。' };
    if (/^https:\/\/student-discount-checkup-wp23guhgn9v\.qoder\.website\//i.test(leaseTab.url)) return { ok: false, message: '不能授权助手网站本身。' };
    await saveWorkingTab(leaseTab.id, Date.now() + LEASE_MS);
    return { ok: true, tabId: leaseTab.id, title: leaseTab.title || '', url: leaseTab.url, leasedUntil: leasedUntil };
  }
  if (action === 'release_lease') {
    var releasedLease = !!leasedUntil;
    if (releasedLease) await clearWorkingTab();
    return { ok: true, released: releasedLease };
  }
  var taskRequired = ['open', 'navigate', 'snapshot', 'scroll', 'click', 'confirmed_click', 'type', 'secure_fill', 'capture'];
  if (taskRequired.indexOf(action) >= 0) {
    var taskAuth = await verifyTaskAuth(args, action);
    if (!taskAuth.ok) return taskAuth;
  }
  if (action === 'open') {
    var checkedOpen = validatePublicHttpUrl(args.url);
    if (!checkedOpen.ok) return { ok: false, message: checkedOpen.message };
    var url = checkedOpen.url;
    var tab = await chrome.tabs.create({ url: 'about:blank', active: true });
    await saveWorkingTab(tab.id);
    await chrome.tabs.update(tab.id, { url: url });
    lastFrameIds = {};
    await sleep(700);
    await waitComplete(tab.id, 15000);
    await sleep(400);
    var snapOpen = await snapshotTab(tab.id);
    var blockedOpen = await guardSnapshotTab(tab.id, snapOpen);
    if (blockedOpen) return blockedOpen;
    await taskTrackTab(tab.id, { preview: true });
    return { ok: true, message: '已打开 ' + url, tabId: tab.id, snapshot: snapOpen };
  }
  var tabId = await currentWorkingTab();
  if (!tabId) return { ok: false, message: '没有可操作的标签页。请先 open 一个申请页。' };
  var working = null;
  try { working = await getTab(tabId); } catch (e) { await clearWorkingTab(); return { ok: false, message: '正在操作的标签页已关闭。请重新 open 申请页。' }; }
  if (working && working.url && (!/^https?:\/\//i.test(working.url) || !validatePublicHttpUrl(working.url).ok)) {
    await clearWorkingTab();
    return { ok: false, message: '当前标签页不是允许操作的公网 http/https 页面，已停止操作。' };
  }
  if (action === 'snapshot') {
    var snap = await snapshotTab(tabId);
    var blockedSnap = await guardSnapshotTab(tabId, snap);
    if (blockedSnap) return blockedSnap;
    return { ok: true, tabId: tabId, snapshot: snap };
  }
  if (action === 'navigate') {
    var checkedNav = validatePublicHttpUrl(args.url);
    if (!checkedNav.ok) return { ok: false, message: checkedNav.message };
    var nurl = checkedNav.url;
    var beforeNav = await fingerprint(tabId, 0);
    await chrome.tabs.update(tabId, { url: nurl });
    lastFrameIds = {};
    await sleep(700);
    await waitComplete(tabId, 15000);
    await waitForChange(tabId, beforeNav, 0, 4000);
    var snapNav = await snapshotTab(tabId);
    var blockedNav = await guardSnapshotTab(tabId, snapNav);
    if (blockedNav) return blockedNav;
    await taskTrackTab(tabId, { preview: true });
    return { ok: true, message: '已打开 ' + nurl, tabId: tabId, snapshot: snapNav };
  }
  var parsed = resolveIdx(args.idx);
  var frameId = lastFrameIds[parsed.frameKey] != null ? lastFrameIds[parsed.frameKey] : 0;
  if (action === 'focus_target') {
    var focusedTarget = await runInFrame(tabId, frameId, pageFocusTarget, [parsed.localIdx]);
    return focusedTarget || { ok: false, message: '无法定位目标字段。' };
  }
  if (action === 'scroll') {
    var rScroll = await runInFrame(tabId, 0, pageScroll, [args.direction === 'up' ? 'up' : 'down']);
    await sleep(400);
    var snapScroll = await snapshotTab(tabId);
    await taskTrackTab(tabId, { preview: true });
    return { ok: !!(rScroll && rScroll.ok), message: (rScroll && rScroll.message) || '', tabId: tabId, snapshot: snapScroll };
  }
  if (action === 'fingerprint') {
    var fp = await runInFrame(tabId, frameId, pageTargetInfo, [parsed.localIdx]);
    return fp && fp.ok ? { ok: true, fingerprint: fp.info, tabId: tabId } : (fp || { ok: false, message: '无法读取目标元素。' });
  }
  if (action === 'approval_context') {
    var ctx = await runInFrame(tabId, frameId, pageApprovalContext, [parsed.localIdx]);
    return ctx || { ok: true, context: { site: '', title: '', url: '', account: '', amount: '', payee: '', label: '' } };
  }
  if (action === 'capture') {
    if (args.approved !== true) return { ok: false, message: '发送截图到手机前需要手机确认。' };
    var maskedCount = 0;
    var shouldUnmask = false;
    try {
      await chrome.tabs.update(tabId, { active: true });
      try { await chrome.windows.update(working.windowId, { focused: true }); } catch (e) {}
      await sleep(200);
      var activeTab = await getTab(tabId);
      if (!activeTab || !activeTab.active) return { ok: false, message: '无法把正在操作的标签页切到前台。' };
      shouldUnmask = true;
      maskedCount = await maskCaptureTab(tabId);
      await sleep(120);
      var image = await chrome.tabs.captureVisibleTab(working.windowId, { format: 'jpeg', quality: 88 });
      if (image.length > 1400000) image = await chrome.tabs.captureVisibleTab(working.windowId, { format: 'jpeg', quality: 60 });
      if (image.length > 1400000) image = await chrome.tabs.captureVisibleTab(working.windowId, { format: 'jpeg', quality: 40 });
      if (image.length > 1400000) return { ok: false, message: '页面截图过大，无法加密发送；请缩小窗口后重试。' };
      return { ok: true, image: image, maskedFields: maskedCount, tabId: tabId };
    } catch (e) {
      return { ok: false, message: '无法截取当前页面，请确认扩展具有当前标签页权限。' };
    } finally {
      if (shouldUnmask) await unmaskCaptureTab(tabId);
    }
  }
  if (action === 'click' || action === 'confirmed_click') {
    var confirmedClick = action === 'confirmed_click';
    if (confirmedClick) {
      var clickCheck = await runInFrame(tabId, frameId, pageVerifyTarget, [parsed.localIdx, args.expected || null, args.expiresAt || 0]);
      if (!clickCheck || !clickCheck.ok) return { ok: false, message: (clickCheck && clickCheck.message) || '目标核对失败，已取消点击。' };
    }
    var before = await fingerprint(tabId, frameId);
    var windowId = working.windowId;
    var beforeIds = new Set();
    try { (await chrome.tabs.query({ windowId: windowId })).forEach(function (t) { if (t.id) beforeIds.add(t.id); }); } catch (e) {}
    var rClick = await runInFrame(tabId, frameId, pageClick, [parsed.localIdx, confirmedClick]);
    await sleep(700);
    await waitComplete(tabId, 12000);
    var newTab = await freshTabAfter(windowId, beforeIds);
    if (!newTab) { await sleep(800); newTab = await freshTabAfter(windowId, beforeIds); }
    if (newTab) {
      await saveWorkingTab(newTab.id);
      lastFrameIds = {};
      await sleep(500);
      await waitComplete(newTab.id, 15000);
      var snapNew = await snapshotTab(newTab.id);
      var blockedNew = await guardSnapshotTab(newTab.id, snapNew);
      if (blockedNew) return blockedNew;
      await taskTrackTab(newTab.id, { preview: true });
      return { ok: !!(rClick && rClick.ok), message: ((rClick && rClick.message) || '已点击') + '；点击打开了新标签，已切换到新标签。', tabId: newTab.id, snapshot: snapNew, changed: true };
    }
    var changed = await waitForChange(tabId, before, frameId, 3500);
    var snapClick = await snapshotTab(tabId);
    var blockedClick = await guardSnapshotTab(tabId, snapClick);
    if (blockedClick) return blockedClick;
    var msgClick = (rClick && rClick.message) || '';
    if (!changed.changed) msgClick += '（页面暂时没有明显变化；可能已生效但未刷新，或需要等待下一步。）';
    await taskTrackTab(tabId, { preview: true });
    return { ok: !!(rClick && rClick.ok), message: msgClick, tabId: tabId, snapshot: snapClick, changed: changed.changed };
  }
  if (action === 'type' || action === 'secure_fill') {
    var secureFill = action === 'secure_fill';
    if (secureFill) {
      var fillCheck = await runInFrame(tabId, frameId, pageVerifyTarget, [parsed.localIdx, args.expected || null, args.expiresAt || 0]);
      if (!fillCheck || !fillCheck.ok) return { ok: false, message: (fillCheck && fillCheck.message) || '目标核对失败，已取消填写。' };
    }
    var rType = await runInFrame(tabId, frameId, pageType, [parsed.localIdx, String(args.text || ''), secureFill]);
    await sleep(350);
    var snapType = await snapshotTab(tabId);
    await taskTrackTab(tabId, { preview: true });
    return { ok: !!(rType && rType.ok), message: (rType && rType.message) || '', tabId: tabId, snapshot: snapType };
  }
  return { ok: false, message: '不支持的动作：' + action };
}

chrome.tabs.onCreated.addListener(function (tab) {
  if (tab && tab.openerTabId === lastTabId) guardedTabId = tab.id;
});
chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
  if (!changeInfo || changeInfo.status !== 'complete' || !uiState || !Array.isArray(uiState.tabIds)) return;
  if (uiState.tabIds.indexOf(tabId) < 0) return;
  if (tabId === uiState.tabId || tabId === lastTabId) {
    uiState.title = tab.title || uiState.title || '';
    uiState.url = tab.url || uiState.url || '';
    persistUiState().catch(function () {});
  }
  injectTaskBanner(tab).catch(function () {});
  if (uiState.status === 'working' && tabId === lastTabId) queueTaskPreview(tabId);
});
chrome.webRequest.onBeforeRequest.addListener(function (details) {
  if (!guardedTabId || details.tabId !== guardedTabId) return;
  var checked = validatePublicHttpUrl(details.url);
  if (!checked.ok) return { cancel: true };
}, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame', 'sub_frame'] });
chrome.tabs.onRemoved.addListener(function (id) {
  (async function () {
    await loadUiState();
    if (!uiState || !Array.isArray(uiState.tabIds) || uiState.tabIds.indexOf(id) < 0) {
      if (id === lastTabId) await clearWorkingTab();
      return;
    }
    uiState.tabIds = uiState.tabIds.filter(function (tabId) { return tabId !== id; });
    delete bannerUnavailableTabs[id];
    if (uiState.status !== 'working') {
      var endedNext = null;
      for (var e = 0; e < uiState.tabIds.length; e++) {
        try {
          var endedTab = await getTab(uiState.tabIds[e]);
          if (endedTab && !endedTab.discarded) { endedNext = endedTab; break; }
        } catch (err) {}
      }
      if (endedNext) {
        uiState.tabId = endedNext.id;
        uiState.title = endedNext.title || uiState.title;
        uiState.url = endedNext.url || uiState.url;
      } else if (id === uiState.tabId || id === lastTabId) {
        uiState.tabId = null;
      }
      if (id === lastTabId) {
        lastTabId = endedNext ? endedNext.id : null;
        guardedTabId = lastTabId;
        leasedUntil = 0;
        if (!lastTabId) { try { await chrome.storage.session.remove('sdcuWorkingTab'); } catch (err) {} }
        else { try { await chrome.storage.session.set({ sdcuWorkingTab: { id: lastTabId, leasedUntil: 0 } }); } catch (err) {} }
      }
      await persistUiState();
      await updateActionState();
      await notifySite('browser_state', uiPublicState());
      return;
    }
    if (id !== lastTabId && id !== uiState.tabId) {
      await persistUiState();
      return;
    }
    var next = null;
    for (var i = 0; i < uiState.tabIds.length; i++) {
      try {
        var candidate = await getTab(uiState.tabIds[i]);
        if (candidate && !candidate.discarded) { next = candidate; break; }
      } catch (e) {}
    }
    if (next) {
      lastTabId = next.id;
      guardedTabId = next.id;
      uiState.tabId = next.id;
      uiState.title = next.title || '';
      uiState.url = next.url || '';
      uiState.message = '原页面已关闭，已切换到本次任务仍在控制的其他标签。';
      await persistUiState();
      await notifySite('browser_state', uiPublicState());
      await injectTaskBanner(next);
      return;
    }
    lastTabId = null;
    guardedTabId = null;
    leasedUntil = 0;
    try { await chrome.storage.session.remove('sdcuWorkingTab'); } catch (e) {}
    uiState.tabId = null;
    uiState.status = 'failed';
    uiState.message = '被控制的页面已关闭，任务未完成。';
    uiState.updatedAt = Date.now();
    await broadcastUiState();
    await notifySite('task_tab_closed', uiPublicState());
  })().catch(function () {});
});
chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || msg.__sdcu !== 'ext') return;
  var action = String(msg.action || '');
  var uiActions = ['popup_state', 'ui_stop', 'ui_dismiss', 'activate_task_tab', 'sync_identity'];
  if (uiActions.indexOf(action) < 0) {
    var senderOrigin = '';
    try { senderOrigin = new URL(sender && sender.url || '').origin; } catch (e) {}
    if (senderOrigin !== SITE_ORIGIN) return;
  }
  if (msg.action === 'focus_site') {
    (async function () {
      if (sender && sender.tab && sender.tab.id) await focusTab(sender.tab.id);
      sendResponse({ ok: true });
    })();
    return true;
  }
  if (msg.action === 'focus_working') {
    (async function () {
      var id = await currentWorkingTab();
      if (id) await focusTab(id);
      sendResponse({ ok: true });
    })();
    return true;
  }
  handle(msg).then(sendResponse).catch(function (e) {
    sendResponse({ ok: false, message: (e && e.message) ? e.message : '扩展执行失败' });
  });
  return true;
});
loadUiState().then(function () {
  updateActionState();
  refreshTaskBanners();
}).catch(function () {});
chrome.runtime.onStartup.addListener(function () {
  loadUiState().then(function () { updateActionState(); refreshTaskBanners(); }).catch(function () {});
});
chrome.runtime.onInstalled.addListener(function () {
  loadUiState().then(function () { updateActionState(); refreshTaskBanners(); }).catch(function () {});
});