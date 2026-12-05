(function () {
  'use strict';
  var pending = {};
  var current = null;

  function request(type, payload) {
    if (!window.RemoteSync || !RemoteSync.isReady()) return Promise.reject(new Error('remote_not_ready'));
    var requestId = payload && payload.requestId || 'r-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    var body = Object.assign({}, payload || {}, { requestId: requestId });
    Object.keys(pending).forEach(function (previousId) {
      var previous = pending[previousId];
      clearTimeout(previous.timer);
      delete pending[previousId];
      RemoteSync.send('request_cancel', { requestId: previousId }).catch(function () {});
      previous.reject(new Error('远程确认已被新请求替换'));
    });
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        delete pending[requestId];
        reject(new Error('手机端未在 60 秒内确认'));
      }, 60000);
      pending[requestId] = { resolve: resolve, reject: reject, timer: timer, type: type };
      RemoteSync.send(type, body).catch(function (error) {
        clearTimeout(timer);
        delete pending[requestId];
        reject(error);
      });
    });
  }
  function resolveResponse(type, payload) {
    var requestId = payload && payload.requestId;
    var item = pending[requestId];
    if (!item) return;
    clearTimeout(item.timer);
    delete pending[requestId];
    item.resolve(payload || {});
  }
  function cancelAll() {
    Object.keys(pending).forEach(function (requestId) {
      var item = pending[requestId];
      clearTimeout(item.timer);
      RemoteSync.send('request_cancel', { requestId: requestId }).catch(function () {});
      item.reject(new Error('远程确认已取消'));
      delete pending[requestId];
    });
  }
  function cancelRequest(payload) {
    if (current && current.payload.requestId === payload.requestId) close();
  }
  function detailRows(payload) {
    var details = payload && payload.details || {};
    var rows = [];
    if (details.site) rows.push(['网站', details.site]);
    if (details.title) rows.push(['页面', details.title]);
    if (details.action) rows.push(['做什么', details.action]);
    if (details.scope) rows.push(['任务范围', details.scope]);
    if (details.account) rows.push(['账号', details.account]);
    if (details.amount) rows.push(['金额', details.amount]);
    if (details.payee) rows.push(['收款方', details.payee]);
    if (details.risk) rows.push(['风险', details.risk]);
    if (details.mode) rows.push(['模式', details.mode]);
    if (details.lastResult) rows.push(['上次结果', details.lastResult]);
    if (details.expires) rows.push(['有效期', details.expires]);
    return rows;
  }
  function renderDetails(payload) {
    var box = document.getElementById('remote-sensitive-details');
    box.textContent = '';
    detailRows(payload).forEach(function (row) {
      var line = document.createElement('div');
      line.className = 'remote-detail-row';
      var key = document.createElement('span');
      key.textContent = row[0];
      var value = document.createElement('b');
      value.textContent = row[1];
      line.appendChild(key);
      line.appendChild(value);
      box.appendChild(line);
    });
  }
  function open(type, payload) {
    if (current) close();
    payload = payload || {};
    current = { type: type, payload: payload };
    var secret = type === 'secret_request';
    var meta = type === 'screenshot_confirm'
      ? { title: '确认发送页面截图', desc: '截图会先遮住密码和验证码字段，再加密发到这台手机；10 分钟后自动删除，AI 不读取截图。', confirm: '确认发送截图', action: '发送当前页面截图到手机' }
      : type === 'tab_authorize'
        ? { title: '授权当前标签页', desc: '只授权这一次任务，AI 不会获得其他标签页。任务结束或 15 分钟后自动收回。', confirm: '允许操作这个标签页', action: '临时允许电脑端 AI 操作当前标签页' }
        : secret
          ? { title: '安全填写敏感内容', desc: '你输入的值只在本机和电脑扩展之间加密传递，直接填入目标字段；AI、确认卡、聊天记录和服务器都看不到它。', confirm: '安全发送', action: '填写密码 / 验证码' }
          : { title: '确认电脑操作', desc: '请核对网站、账号和动作；确认后电脑扩展才会执行。', confirm: '确认执行', action: payload.label || '执行按钮' };
    if (payload.task) {
      meta = payload.highRisk
        ? { title: '允许本次高风险浏览器任务', desc: '本次任务将按“完全允许（高风险）”执行。普通操作和任务明确要求的申请提交不再逐项弹窗；付款、凭证、删除、账号安全和内容发送仍会停下。只对当前任务有效，任务结束、停止、撤销、超时或刷新后失效。', confirm: '我了解风险，允许本次任务', action: payload.label || '允许本次浏览器任务' }
        : { title: '允许本次浏览器任务', desc: '允许后，普通打开、读取、滚动、页面内搜索和普通字段填写会连续执行；提交、发送、付款、删除、账号安全等敏感动作仍会单独确认。只对当前任务有效。', confirm: '允许本次任务', action: payload.label || '允许本次浏览器任务' };
    }
    var details = Object.assign({}, payload.details || {});
    if (!details.action) details.action = meta.action;
    if (payload.mode && !details.mode) details.mode = payload.mode === 'full' ? '完全允许（高风险）' : payload.mode === 'step' ? '逐项确认' : '自动审批';
    if (secret && details.lastResult) {
      meta = Object.assign({}, meta, {
        title: '上次登录失败，请选择填写方式',
        desc: '电脑上的密码或验证码可能不正确。你可以重新在手机上安全输入，或点“用电脑浏览器填写”改用电脑密码管理器/手动输入；AI 不会看到具体值，也不会自动重试。'
      });
    }
    document.getElementById('remote-sensitive-title').textContent = meta.title;
    document.getElementById('remote-sensitive-desc').textContent = meta.desc;
    renderDetails(Object.assign({}, payload, { details: details }));
    document.getElementById('remote-sensitive-domain').textContent = payload.domain ? String(payload.domain) : '';
    document.getElementById('remote-sensitive-input-wrap').hidden = !secret;
    document.getElementById('remote-sensitive-manual').hidden = !secret;
    var input = document.getElementById('remote-sensitive-value');
    input.value = '';
    input.type = 'password';
    document.getElementById('remote-sensitive-status').textContent = '';
    document.getElementById('remote-sensitive-confirm').textContent = meta.confirm;
    var modal = document.getElementById('remote-sensitive-modal');
    modal.hidden = false;
    modal.style.display = 'flex';
    document.body.style.overflow = 'hidden';
    setTimeout(function () { (secret ? input : document.getElementById('remote-sensitive-confirm')).focus(); }, 30);
  }
  function close() {
    var modal = document.getElementById('remote-sensitive-modal');
    modal.hidden = true;
    modal.style.display = 'none';
    document.getElementById('remote-sensitive-value').value = '';
    document.body.style.overflow = '';
    current = null;
  }
  function respond(value) {
    if (!current) return;
    var item = current;
    var secret = item.type === 'secret_request';
    var payload = { requestId: item.payload.requestId, approved: value.approved === true };
    if (secret) payload.value = value.value || '';
    if (value.manual === true) payload.manual = true;
    close();
    RemoteSync.send(secret ? 'secret_response' : 'action_response', payload).catch(function () {});
  }
  function manualInput() {
    if (!current || current.type !== 'secret_request') return;
    respond({ approved: false, manual: true, value: '' });
  }
  function cancel(send) {
    if (!current) return;
    if (send === false) { current = null; return; }
    respond({ approved: false, value: '' });
  }
  function confirm() {
    if (!current) return;
    if (current.type === 'secret_request') {
      var value = document.getElementById('remote-sensitive-value').value;
      if (!value) { document.getElementById('remote-sensitive-status').textContent = '请输入需要填写的内容。'; return; }
      respond({ approved: true, value: value });
    } else respond({ approved: true });
  }
  document.addEventListener('keydown', function (event) {
    var modal = document.getElementById('remote-sensitive-modal');
    if (modal.hidden) return;
    if (event.key === 'Escape') { event.preventDefault(); cancel(); return; }
    if (event.key === 'Enter' && document.activeElement && document.activeElement.id === 'remote-sensitive-value') { event.preventDefault(); confirm(); }
    if (event.key === 'Tab') {
      var items = Array.from(modal.querySelectorAll('button,input')).filter(function (node) { return !node.disabled && node.getClientRects().length; });
      if (!items.length) return;
      var first = items[0], last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  });

  window.RemoteSyncSensitive = { request: request, cancelAll: cancelAll };
  window.RemoteSyncUi = {
    showRequest: open,
    resolveResponse: resolveResponse,
    cancelRequest: cancelRequest,
    confirm: confirm,
    manualInput: manualInput,
    cancel: cancel
  };
})();
