'use strict';
(function () {
  function send(action, args) {
    return new Promise(function (resolve) {
      chrome.runtime.sendMessage({ __sdcu: 'ext', action: action, args: args || {} }, function (res) {
        if (chrome.runtime.lastError) { resolve({ ok: false, message: chrome.runtime.lastError.message }); return; }
        resolve(res || { ok: false });
      });
    });
  }
  function label(status) {
    return status === 'working' ? '正在工作' : status === 'completed' ? '已完成' : status === 'failed' ? '未完成' : '当前没有浏览器任务';
  }
  function render(state, tabExists) {
    var app = document.getElementById('app');
    var card = document.getElementById('card');
    app.hidden = false;
    if (!state) {
      document.getElementById('status').textContent = '当前没有浏览器任务';
      document.getElementById('hint').textContent = '网页里发起浏览器任务后，这里会显示状态。';
      return;
    }
    var name = state.name || '助手';
    document.getElementById('name').textContent = name;
    document.getElementById('status').textContent = label(state.status);
    card.hidden = false;
    card.className = 'card ' + (state.status || '');
    var avatar = document.getElementById('avatar');
    var image = avatar.querySelector('img');
    if (image) image.remove();
    var text = document.getElementById('avatarText');
    text.hidden = false;
    text.textContent = name.slice(0, 1);
    if (state.avatar) {
      image = document.createElement('img');
      image.alt = '';
      image.src = state.avatar;
      image.addEventListener('error', function () { image.remove(); text.hidden = false; });
      image.addEventListener('load', function () { text.hidden = true; });
      avatar.insertBefore(image, text);
    }
    document.getElementById('pageTitle').textContent = state.title || '浏览器任务';
    document.getElementById('pageUrl').textContent = state.url || '';
    var open = document.getElementById('open');
    var stop = document.getElementById('stop');
    var dismiss = document.getElementById('dismiss');
    open.hidden = !state.status;
    open.disabled = !tabExists;
    stop.hidden = state.status !== 'working';
    dismiss.hidden = state.status === 'working';
    if (state.message) document.getElementById('hint').textContent = state.message;
  }
  async function init() {
    var result = await send('popup_state');
    if (!result || !result.state) { render(null, false); return; }
    if (result.tabExists) {
      await send('activate_task_tab', { tabId: result.state.tabId });
      window.close();
      return;
    }
    render(result.state, false);
    if (result.state.status === 'working') document.getElementById('hint').textContent = '被控制的标签页已经关闭，任务未完成。';
  }
  document.getElementById('open').addEventListener('click', async function () {
    var result = await send('activate_task_tab');
    if (!result.ok) document.getElementById('hint').textContent = result.message || '页面已关闭';
  });
  document.getElementById('stop').addEventListener('click', async function () {
    await send('ui_stop');
    window.close();
  });
  document.getElementById('dismiss').addEventListener('click', async function () {
    await send('ui_dismiss');
    window.close();
  });
  init();
})();
