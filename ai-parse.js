(function () {
  'use strict';

  var AI_LABEL = 'AI解析';
  var AI_FLAG = 'data-aiparse';
  var CHAT_SIGN = '引用';
  var CFG_KEY = 'aiParseCfg';

  var lastTarget = null;
  var lastUid = null;
  var panelEl = null;
  var obs = null;
  var pending = false;

  function loadCfg() {
    try { return JSON.parse(localStorage.getItem(CFG_KEY)) || {}; } catch (e) { return {}; }
  }
  function saveCfg(c) {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(c)); } catch (e) {}
  }

  function chatInputIn(node) {
    if (!node || !node.querySelector) return null;
    var id = node.querySelector('#homeHolderMsgContentInputBox');
    if (id && (id.isContentEditable || typeof id.value === 'string')) return id;
    var tas = node.querySelectorAll('textarea,input[type=text]');
    for (var i = 0; i < tas.length; i++) {
      var ph = (tas[i].placeholder || '').toLowerCase();
      if (ph.indexOf('说点什么') > -1 || ph.indexOf('say') > -1) return tas[i];
    }
    var ce = node.querySelectorAll('[contenteditable=true],[contenteditable=""]');
    for (var j = 0; j < ce.length; j++) {
      var r = ce[j].getBoundingClientRect();
      if (r.width > 80 && r.height > 8) return ce[j];
    }
    return null;
  }

  function findChatInput() {
    var node = lastTarget;
    while (node && node !== document.body && node !== document.documentElement) {
      var hit = chatInputIn(node);
      if (hit) return hit;
      node = node.parentElement;
    }
    var direct = document.getElementById('homeHolderMsgContentInputBox');
    if (direct && (direct.isContentEditable || typeof direct.value === 'string')) return direct;
    var tas = document.querySelectorAll('textarea,input[type=text]');
    for (var i = 0; i < tas.length; i++) {
      var ph = (tas[i].placeholder || '').toLowerCase();
      if (ph.indexOf('说点什么') > -1 || ph.indexOf('say') > -1) return tas[i];
    }
    var ce = document.querySelectorAll('[contenteditable=true],[contenteditable=""]');
    for (var j = 0; j < ce.length; j++) {
      var r = ce[j].getBoundingClientRect();
      if (r.width > 80 && r.height > 8) return ce[j];
    }
    return null;
  }

  function insertText(el, text) {
    if (!el) return false;
    el.focus();
    try {
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
        : (el.tagName === 'INPUT' ? HTMLInputElement.prototype : null);
      if (proto) {
        var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, text);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
        return true;
      }
    } catch (e) {}
    try {
      el.focus();
      document.execCommand('insertText', false, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    } catch (e) {}
    try { el.textContent = text; el.dispatchEvent(new Event('input', { bubbles: true })); return true; } catch (e) {}
    return false;
  }

  function getUsernameByUID(uid) {
    if (!uid) return null;
    try {
      var a = window.Objs && window.Objs.mapHolder && window.Objs.mapHolder.Assets;
      var i = a && a.userlistUid ? a.userlistUid.indexOf(uid) : -1;
      return i > -1 ? a.userlistL[i] : null;
    } catch (e) { return null; }
  }

  function findUid(el) {
    var cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur.getAttribute) {
        var u = cur.getAttribute('uid') || cur.getAttribute('data-uid');
        if (u) return u;
      }
      cur = cur.parentElement;
    }
    try {
      var found = (el && el.querySelector) ? el.querySelector('[uid],[data-uid]') : null;
      if (found) {
        var v = found.getAttribute('uid') || found.getAttribute('data-uid');
        if (v) return v;
      }
    } catch (e) {}
    return null;
  }

  function findMsgEl(el) {
    while (el && el !== document.body && el !== document.documentElement) {
      if (el.classList && (el.classList.contains('msg') || el.classList.contains('roomChatContent') || el.classList.contains('room_chat_content'))) return el;
      el = el.parentElement;
    }
    return null;
  }

  function getSelectedText() {
    var msg = findMsgEl(lastTarget) || lastTarget;
    if (!msg) return '';
    var holder = msg.querySelector('.chatContentHolder') || msg.querySelector('.roomChatContent') || msg;
    var txt = (holder.textContent || '').replace(/\s+/g, ' ').trim();
    var nmText = null;
    var nmEl = msg.querySelector('.followName2, .followName');
    if (nmEl) nmText = (nmEl.textContent || '').replace(/\s+/g, ' ').trim();
    if (!nmText) {
      var uid0 = lastUid || findUid(msg);
      if (uid0) nmText = getUsernameByUID(uid0);
    }
    if (nmText) txt = txt.split(nmText).join('');
    var uid = lastUid || findUid(msg);
    if (uid) txt = txt.split(String(uid)).join('');
    return txt.replace(/^[\s:：\-–—|｜>]+/, '').replace(/[\s:：\-–—|｜>]+$/, '').replace(/\s+/g, ' ').trim();
  }

  function extractContent(data) {
    if (!data) return '';
    if (data.choices && data.choices[0] && data.choices[0].message) return data.choices[0].message.content || '';
    if (typeof data.content === 'string') return data.content;
    if (typeof data.text === 'string') return data.text;
    if (typeof data.output === 'string') return data.output;
    if (typeof data.response === 'string') return data.response;
    if (typeof data === 'string') return data;
    return '';
  }

  function status(msg) {
    if (panelEl) {
      var s = panelEl.querySelector('[data-role=status]');
      if (s) s.textContent = msg;
    }
  }

  function buildUrl(addr) {
    addr = (addr || '').trim();
    if (!addr) return addr;
    if (/chat\/completions/i.test(addr)) return addr;
    return addr.replace(/\/+$/, '') + '/chat/completions';
  }

  function readBody(r) {
    var ct = (r.headers && r.headers.get) ? (r.headers.get('content-type') || '') : '';
    if (ct.indexOf('text/event-stream') > -1) {
      return r.text().then(function (txt) {
        var parts = [], lines = txt.split('\n');
        for (var i = 0; i < lines.length; i++) {
          var ln = lines[i].trim();
          if (ln.indexOf('data:') === 0) {
            var data = ln.slice(5).trim();
            if (data === '[DONE]') continue;
            try {
              var j = JSON.parse(data);
              var dc = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
              if (dc) parts.push(dc);
            } catch (e) {}
          }
        }
        return { choices: [{ message: { content: parts.join('') } }] };
      });
    }
    return r.json();
  }

  function runAI() {
    var cfg = loadCfg();
    if (!cfg.addr || !cfg.model || !cfg.key) {
      status('请先按 Alt+P 填写 API 地址、模型名、Key');
      openPanel();
      return;
    }
    var text = getSelectedText();
    if (!text) { status('未能获取选中的消息文本'); return; }
    status('解析中...');
    var body = { model: cfg.model, stream: false, messages: [] };
    if (cfg.sys) body.messages.push({ role: 'system', content: cfg.sys });
    body.messages.push({ role: 'user', content: text });
    var ctrl = null, timer = null;
    if (typeof AbortController !== 'undefined') {
      ctrl = new AbortController();
      timer = setTimeout(function () { ctrl.abort(); }, 60000);
    }
    fetch(buildUrl(cfg.addr), {
      method: 'POST',
      mode: 'cors',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.key },
      body: JSON.stringify(body),
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      if (!r.ok) {
        return r.text().then(function (body) {
          var detail = '';
          try { var j = JSON.parse(body); if (j && j.error && j.error.message) detail = j.error.message; } catch (e) {}
          if (!detail && body) detail = body.slice(0, 120);
          var hint = '';
          if (r.status === 401 || r.status === 403) hint = '（Key 无效或未填写）';
          else if (r.status === 404) hint = '（接口地址可能缺 /chat/completions 路径，已自动补全；仍失败请填完整端点）';
          else if (r.status === 429) hint = '（请求被限流：请求过于频繁。请稍候再试或减少点击频率；免费额度/模型常见限流）';
          throw new Error('HTTP ' + r.status + ' ' + hint + (detail ? ' | ' + detail : ''));
        });
      }
      return readBody(r);
    }).then(function (d) {
      if (timer) clearTimeout(timer);
      var out = extractContent(d);
      if (!out) { status('AI 返回内容为空'); return; }
      if (insertText(findChatInput(), out)) status('已填入聊天输入框');
      else status('未能填入聊天输入框');
    }).catch(function (e) {
      if (timer) clearTimeout(timer);
      var m = e && e.message ? e.message : String(e);
      if (e && e.name === 'AbortError') {
        status('请求超时（已超过 60 秒）。请检查网络，或换更快的模型（如 deepseek-chat，不要用 reasoner 推理模型）。');
      } else if (m.indexOf('Failed to fetch') > -1 || m.indexOf('NetworkError') > -1 || m.indexOf('CORS') > -1) {
        status('请求被拦截（多为跨域 CORS）。浏览器端需 AI 接口允许跨域，或用支持 CORS 的反代地址。');
      } else {
        status('请求失败：' + m);
      }
    });
  }

  function closeMenu() {
    try {
      var sh = window.Objs && window.Objs.selectHolder;
      if (sh && sh.This && sh.This.stop) {
        sh.This.stop().fadeOut(250, function () { if (sh.selectHolderBox) sh.selectHolderBox.empty(); });
        return;
      }
    } catch (e) {}
    var box = document.getElementById('selectHolderBox');
    if (box) {
      if (box.parentNode) box.parentNode.style.display = 'none';
      box.innerHTML = '';
    }
  }

  function makeIcon() {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    var p1 = document.createElementNS(svg.namespaceURI, 'path');
    p1.setAttribute('d', 'M12 3l1.8 4.6L18.4 9.4 13.8 11.2 12 15.8 10.2 11.2 5.6 9.4 10.2 7.6z');
    var p2 = document.createElementNS(svg.namespaceURI, 'path');
    p2.setAttribute('d', 'M19 14l.9 2.3 2.3.9-2.3.9L19 21l-.9-2.3-2.3-.9 2.3-.9z');
    svg.appendChild(p1);
    svg.appendChild(p2);
    return svg;
  }

  function inject() {
    try {
      var box = document.getElementById('selectHolderBox');
      if (!box) return;
      if (box.textContent.indexOf(CHAT_SIGN) === -1) return;
      if (box.querySelector('[' + AI_FLAG + ']')) return;

      var stale = document.querySelectorAll('[' + AI_FLAG + ']');
      for (var s = 0; s < stale.length; s++) {
        if (stale[s].parentNode) stale[s].parentNode.removeChild(stale[s]);
      }

      var container = document.createElement('div');
      container.setAttribute(AI_FLAG, '1');
      container.style.cssText = 'display:flex;width:100%;height:60px;border-top:1px solid rgba(255,255,255,0.08);overflow:hidden;cursor:pointer;';

      var item = document.createElement('div');
      item.className = 'selectHolderBoxItem selectHolderBoxItemIcon';
      item.style.cssText = 'flex:1;display:flex;align-items:center;justify-content:center;gap:8px;position:relative;padding:0;height:100%;font-size:14px;color:inherit;';

      item.appendChild(makeIcon());
      var span = document.createElement('span');
      span.textContent = AI_LABEL;
      item.appendChild(span);

      var overlay = document.createElement('div');
      overlay.className = 'fullBox whoisTouch3';
      overlay.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;';
      item.appendChild(overlay);

      container.appendChild(item);
      box.appendChild(container);

      function handler(e) {
        if (e) e.stopPropagation();
        closeMenu();
        runAI();
      }
      overlay.addEventListener('click', handler);
      item.addEventListener('click', handler);
    } catch (e) {}
  }

  function scheduleInject() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(function () { requestAnimationFrame(function () { pending = false; inject(); }); });
  }

  function init() {
    var box = document.getElementById('selectHolderBox');
    if (box) {
      obs = new MutationObserver(function () {
        try { inject(); } catch (e) {}
      });
      obs.observe(box, { childList: true });
    }
    document.addEventListener('contextmenu', function (e) {
      lastTarget = e.target;
      lastUid = findUid(e.target) || lastUid;
      scheduleInject();
    }, true);
    scheduleInject();
    buildPanel();
    bindPanelHotkeys();
  }

  function buildPanel() {
    if (panelEl) return;
    var cfg = loadCfg();
    var el = document.createElement('div');
    el.id = 'aiParsePanel';
    el.style.cssText = 'position:fixed;top:18px;left:50%;transform:translateX(-50%);width:340px;max-width:92vw;background:#1f2330;color:#e8e8e8;border:1px solid #3a3f52;border-radius:12px;padding:16px;z-index:2147483647;font-size:13px;line-height:1.6;box-shadow:0 10px 40px rgba(0,0,0,.5);font-family:sans-serif;display:none;';
    el.innerHTML =
      '<div style="font-weight:bold;margin-bottom:8px;">AI解析 设置</div>' +
      '<label style="display:block;margin:6px 0 2px;">API 地址</label>' +
      '<label style="display:block;margin:2px 0 4px;opacity:.75;font-size:12px;">（填 base URL 即可，如 https://api.deepseek.com/v1，会自动补全）</label>' +
      '<input data-role=addr style="width:100%;box-sizing:border-box;padding:6px;border-radius:6px;border:1px solid #3a3f52;background:#151823;color:#e8e8e8;">' +
      '<label style="display:block;margin:6px 0 2px;">模型名</label>' +
      '<input data-role=model style="width:100%;box-sizing:border-box;padding:6px;border-radius:6px;border:1px solid #3a3f52;background:#151823;color:#e8e8e8;">' +
      '<label style="display:block;margin:6px 0 2px;">Key</label>' +
      '<input data-role=key type=password style="width:100%;box-sizing:border-box;padding:6px;border-radius:6px;border:1px solid #3a3f52;background:#151823;color:#e8e8e8;">' +
      '<label style="display:block;margin:6px 0 2px;">系统提示词（system）</label>' +
      '<textarea data-role=sys rows=4 style="width:100%;box-sizing:border-box;padding:6px;border-radius:6px;border:1px solid #3a3f52;background:#151823;color:#e8e8e8;resize:vertical;"></textarea>' +
      '<div style="margin-top:10px;display:flex;gap:8px;">' +
      '<button data-role=save style="flex:1;padding:7px;border:none;border-radius:6px;background:#4f7cff;color:#fff;cursor:pointer;">保存</button>' +
      '<button data-role=close style="padding:7px 12px;border:none;border-radius:6px;background:#3a3f52;color:#e8e8e8;cursor:pointer;">关闭</button>' +
      '</div>' +
      '<div data-role=status style="margin-top:8px;color:#9fd0ff;min-height:16px;white-space:pre-wrap;"></div>' +
      '<div style="margin-top:6px;text-align:right;opacity:.3;font-size:11px;user-select:none;letter-spacing:3px;">風</div>';
    document.body.appendChild(el);
    panelEl = el;

    el.querySelector('[data-role=addr]').value = cfg.addr || '';
    el.querySelector('[data-role=model]').value = cfg.model || '';
    el.querySelector('[data-role=key]').value = cfg.key || '';
    el.querySelector('[data-role=sys]').value = cfg.sys || '';

    el.querySelector('[data-role=save]').addEventListener('click', function () {
      var c = {
        addr: el.querySelector('[data-role=addr]').value.trim(),
        model: el.querySelector('[data-role=model]').value.trim(),
        key: el.querySelector('[data-role=key]').value.trim(),
        sys: el.querySelector('[data-role=sys]').value
      };
      saveCfg(c);
      status('已保存');
    });
    el.querySelector('[data-role=close]').addEventListener('click', function () { togglePanel(); });
  }

  function openPanel() {
    if (!panelEl) buildPanel();
    panelEl.style.display = 'block';
  }
  function togglePanel() {
    if (!panelEl) buildPanel();
    panelEl.style.display = panelEl.style.display === 'block' ? 'none' : 'block';
  }

  function bindPanelHotkeys() {
    document.addEventListener('keydown', function (e) {
      if (e.altKey && (e.key === 'p' || e.key === 'P')) {
        e.preventDefault();
        togglePanel();
      }
    });
    var tsY = null, tsActive = false;
    document.addEventListener('touchstart', function (e) {
      if (e.touches.length === 2) { tsY = e.touches[0].clientY; tsActive = true; }
    }, { passive: true });
    document.addEventListener('touchmove', function (e) {
      if (!tsActive || e.touches.length !== 2 || tsY === null) return;
      if (tsY - e.touches[0].clientY > 80) { tsActive = false; togglePanel(); }
    }, { passive: true });
    document.addEventListener('touchend', function (e) {
      if (e.touches.length < 2) { tsActive = false; tsY = null; }
    }, { passive: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
