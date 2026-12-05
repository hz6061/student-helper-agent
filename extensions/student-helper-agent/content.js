'use strict';
/* 学生优惠助手站点 ↔ 扩展桥：只在这个站点和扩展之间转发消息，不读取页面内容 */
(function () {
  function post(type, data) {
    var msg = { __sdcu: 'ext', type: type };
    if (data) { for (var k in data) { if (Object.prototype.hasOwnProperty.call(data, k)) msg[k] = data[k]; } }
    window.postMessage(msg, '*');
  }
  function hello() { post('hello', { version: '0.4.1' }); }
  hello();
  /* 页面可能比内容脚本晚执行；连续广播一段时间，避免第一次握手错过 */
  var helloN = 0;
  var helloTimer = setInterval(function () {
    hello();
    helloN++;
    if (helloN >= 20) clearInterval(helloTimer);
  }, 500);
  window.addEventListener('message', function (ev) {
    if (ev.source !== window || ev.origin !== location.origin) return;
    var d = ev.data;
    if (!d || d.__sdcu !== 'ext') return;
    if (d.type === 'ping') { hello(); return; }
    if (d.type !== 'req') return;
    chrome.runtime.sendMessage({ __sdcu: 'ext', action: d.action, args: d.args }, function (res) {
      if (chrome.runtime.lastError) {
        post('res', { id: d.id, error: chrome.runtime.lastError.message || '扩展后台不可用' });
        return;
      }
      post('res', { id: d.id, result: res });
    });
  });
  chrome.runtime.onMessage.addListener(function (msg) {
    if (!msg || msg.__sdcu !== 'ext' || msg.type !== 'event') return;
    post('event', { event: msg.event, data: msg.data });
  });
})();