'use strict';

const $ = function (id) { return document.getElementById(id); };

function readForm() {
  return {
    name: $('p-name').value.trim(),
    school: $('p-school').value.trim(),
    email: $('p-email').value.trim()
  };
}

function setStatus(text) {
  $('status').textContent = text;
}

function saveProfile(silent) {
  const profile = readForm();
  return chrome.storage.local.set({ sdcuProfile: profile }).then(function () {
    if (!silent) setStatus('已保存到这台电脑的浏览器本地。');
  }).catch(function () {
    if (!silent) setStatus('保存失败：浏览器拒绝了本地存储。');
  });
}

document.addEventListener('DOMContentLoaded', function () {
  chrome.storage.local.get('sdcuProfile').then(function (data) {
    const p = data && data.sdcuProfile;
    if (!p) return;
    $('p-name').value = p.name || '';
    $('p-school').value = p.school || '';
    $('p-email').value = p.email || '';
  }).catch(function () {});

  $('save').addEventListener('click', function () { saveProfile(false); });
  $('fill').addEventListener('click', function () {
    const profile = readForm();
    if (!profile.name && !profile.school && !profile.email) {
      setStatus('先填姓名、学校或邮箱，再点填入。');
      return;
    }
    saveProfile(true);
    chrome.tabs.query({ active: true, currentWindow: true }).then(function (tabs) {
      const tab = tabs && tabs[0];
      if (!tab || !/^https?:/i.test(tab.url || '')) {
        setStatus('当前页面不允许填写（只支持普通 http/https 网页）。');
        return;
      }
      return chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: fillActivePage,
        args: [profile]
      }).then(function (results) {
        const r = results && results[0] && results[0].result;
        setStatus(r && r.message ? r.message : '已尝试填写，请检查页面。');
      });
    }).catch(function (e) {
      setStatus('无法访问当前页面：' + (e && e.message ? e.message : '权限不足') + '。请确认页面是普通网页，并在扩展管理里允许当前站点。');
    });
  });
});

/* 注入到当前标签页执行：只填空白文本框，绝不点提交 */
function fillActivePage(profile) {
  const fields = {
    name: profile.name,
    school: profile.school,
    email: profile.email
  };
  const patterns = {
    name: /(姓名|真实姓名|名字|full[\s_-]?name|your[\s_-]?name|^name$)/i,
    school: /(学校|院校|高校|大学|school|university|college|institution)/i,
    email: /(邮箱|电子邮箱|e-?mail)/i
  };
  const blockedTypes = { hidden: 1, password: 1, file: 1, checkbox: 1, radio: 1, submit: 1, button: 1, image: 1, color: 1, range: 1, date: 1, 'datetime-local': 1, month: 1, week: 1, time: 1, number: 1, reset: 1, search: 0 };
  const inputs = Array.prototype.slice.call(document.querySelectorAll('input, textarea')).filter(function (el) {
    if (el.disabled || el.readOnly) return false;
    const type = String(el.getAttribute('type') || 'text').toLowerCase();
    if (blockedTypes[type]) return false;
    if (el.value && String(el.value).trim()) return false;
    return true;
  });
  function haystack(el) {
    return [
      el.name, el.id, el.placeholder,
      el.getAttribute('aria-label'), el.getAttribute('autocomplete'),
      el.getAttribute('data-testid'), el.getAttribute('data-field')
    ].filter(Boolean).join(' ');
  }
  function labelText(el) {
    if (el.id) {
      try {
        const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (l) return l.textContent || '';
      } catch (e) {}
    }
    const p = el.closest ? el.closest('label') : null;
    return p ? (p.textContent || '') : '';
  }
  function setNativeValue(el, value) {
    try {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (setter && setter.set) setter.set.call(el, value);
      else el.value = value;
    } catch (e) { el.value = value; }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }
  let filled = 0;
  const done = {};
  Object.keys(fields).forEach(function (key) {
    const value = fields[key];
    if (!value) return;
    const el = inputs.find(function (x) {
      if (x.dataset && x.dataset.sdcuFilled === '1') return false;
      return patterns[key].test(haystack(x) + ' ' + labelText(x));
    });
    if (!el) return;
    setNativeValue(el, value);
    if (el.dataset) el.dataset.sdcuFilled = '1';
    try {
      const old = el.style.outline;
      el.style.outline = '2px solid rgba(185,154,99,.85)';
      setTimeout(function () { el.style.outline = old; }, 1800);
    } catch (e) {}
    filled++;
    done[key] = true;
  });
  if (!filled) return { message: '没找到空白的姓名/学校/邮箱输入框，请手动填写；扩展不会点提交。' };
  const names = { name: '姓名', school: '学校', email: '邮箱' };
  return { message: '已填 ' + filled + ' 项（' + Object.keys(done).map(function (k) { return names[k]; }).join('、') + '）。请自己检查后再提交；扩展不会点提交，也不会绕过验证。' };
}
