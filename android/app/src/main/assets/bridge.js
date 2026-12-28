'use strict';
(() => {
  if (window.__matBridge) return;
  window.__matBridge = true;
  window.__matAndroidInk = true;
  if (document.documentElement) {
    document.documentElement.classList.add('mat-android');
  }

  let nextId = 1;
  const inflight = new Map();
  const listeners = [];

  window.__matResolveObj = (id, obj) => {
    const cb = inflight.get(id);
    if (!cb) return;
    inflight.delete(id);
    cb.resolve(obj);
  };

  window.__matResolve = (id, jsonStr) => {
    const cb = inflight.get(id);
    if (!cb) return;
    inflight.delete(id);
    try {
      cb.resolve(JSON.parse(jsonStr));
    } catch (e) {
      cb.reject(e);
    }
  };

  window.__matDispatch = (jsonStr) => {
    let msg;
    try { msg = JSON.parse(jsonStr); } catch { return '{}'; }
    let reply = null;
    for (const fn of listeners) {
      try {
        fn(msg, {}, (r) => { reply = r; });
      } catch (e) {
        console.warn('[MAT bridge]', e);
      }
    }
    pushState();
    return JSON.stringify(reply || {});
  };

  let lastStateStr = '';
  let stateRaf = 0;
  function pushStateNow() {
    stateRaf = 0;
    if (!window.MatNative || !listeners.length) return;
    let reply = null;
    for (const fn of listeners) {
      try { fn({ type: 'state' }, {}, (r) => { reply = r; }); } catch {}
    }
    if (!reply) return;
    const s = JSON.stringify(reply);
    if (s !== lastStateStr) {
      lastStateStr = s;
      try { window.MatNative.onState(s); } catch {}
    }
  }
  function pushState() {
    if (stateRaf) return;
    stateRaf = requestAnimationFrame(pushStateNow);
  }
  window.__matPushState = pushState;
  window.addEventListener('pageshow', pushState, { passive: true });

  // Zero-I/O RAM-only cache lookup (<0.2 ms) for instant shimmer-free SPA updates
  window.__matCacheGetMem = (sources) => {
    if (!window.MatNative || !window.MatNative.cacheGetMem || !sources || !sources.length) return null;
    try {
      return JSON.parse(window.MatNative.cacheGetMem(JSON.stringify(sources)));
    } catch {
      return null;
    }
  };

  let scaleReleaseTimer = 0;
  window.__matSetPageScale = (scalePercent, webViewDpWidth) => {
    const pct = Math.max(55, Math.min(140, Math.round(Number(scalePercent) || 95)));
    const s = Math.round(pct) / 100;
    const dpW = Math.max(360, Number(webViewDpWidth) || window.screen.width || 1280);
    const vw = Math.max(640, Math.round(dpW / s));
    const head = document.head || document.documentElement;
    if (!head) return;

    let meta = document.querySelector('meta[name="viewport"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'viewport';
      head.appendChild(meta);
    }

    const sStr = s.toFixed(2);
    meta.setAttribute(
      'content',
      `width=${vw}, initial-scale=${sStr}, minimum-scale=${sStr}, maximum-scale=${sStr}, user-scalable=yes`
    );

    if (scaleReleaseTimer) clearTimeout(scaleReleaseTimer);
    scaleReleaseTimer = setTimeout(() => {
      scaleReleaseTimer = 0;
      meta.setAttribute(
        'content',
        `width=${vw}, initial-scale=${sStr}, minimum-scale=0.35, maximum-scale=4.0, user-scalable=yes`
      );
      if (window.__matDraw && window.__matDraw.pushMetrics) {
        window.__matDraw.pushMetrics();
      }
    }, 90);
  };

  const runtime = {
    sendMessage(msg) {
      if (msg && msg.type === 'settings' && window.__matInitSettings) {
        return Promise.resolve(window.__matInitSettings);
      }
      return new Promise((resolve, reject) => {
        if (!window.MatNative) {
          reject(new Error('MatNative bridge unavailable'));
          return;
        }
        const id = nextId++;
        inflight.set(id, { resolve, reject });
        try {
          window.MatNative.postMessage(id, JSON.stringify(msg || {}));
        } catch (e) {
          inflight.delete(id);
          reject(e);
        }
      });
    },
    onMessage: {
      addListener(fn) {
        if (typeof fn === 'function') {
          listeners.push(fn);
          pushState();
        }
      },
    },
  };

  globalThis.browser = globalThis.browser || {};
  globalThis.browser.runtime = runtime;
  globalThis.chrome = globalThis.chrome || {};
  globalThis.chrome.runtime = runtime;

  // === Native Android MathQuill Keypad & Tab/Cursor Bridge ===
  let mqUseSystemIme = false;
  let activeMqField = null;
  let activePlainInput = null;
  let blurNotifyTimer = 0;

  function isIgnoredInput(el) {
    if (!el || !el.closest) return true;
    return !!el.closest('#mat-calc-ui, #mat-cheat-ui, #mat-gem-ui, #mat-badge, #flagContentDialog');
  }

  function isAnyEditableEl(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest && el.closest('.mq-editable-field')) return true;
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return !/^(hidden|checkbox|radio|button|submit|reset|file|range|color)$/.test(t);
    }
    return !!(el.isContentEditable || (el.closest && el.closest('[contenteditable="true"], [contenteditable=""]')));
  }

  function isQuestionPlainInput(el) {
    if (!el || isIgnoredInput(el)) return false;
    if (el.closest('.mq-editable-field')) return false;
    const tag = el.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      if (/^(hidden|checkbox|radio|button|submit|reset|file|range|color|password|email)$/.test(t)) return false;
    }
    return !!el.closest('.questionWidget, .question, .step, #questions');
  }

  function applyTaInputMode(ta) {
    if (!ta) return;
    if (mqUseSystemIme) {
      if (ta.getAttribute('inputmode') === 'none') ta.removeAttribute('inputmode');
    } else {
      if (ta.getAttribute('inputmode') !== 'none') ta.setAttribute('inputmode', 'none');
    }
    ta.setAttribute('autocomplete', 'off');
    ta.setAttribute('autocorrect', 'off');
    ta.setAttribute('autocapitalize', 'off');
    ta.setAttribute('spellcheck', 'false');
  }

  function syncMqInputMode(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const tas = scope.querySelectorAll('.mq-editable-field .mq-textarea textarea');
    for (let i = 0; i < tas.length; i++) {
      applyTaInputMode(tas[i]);
    }
  }

  // Intercept programmatic focus() (MathAcademy auto-focusing new question boxes before MutationObserver runs)
  try {
    const origFocus = HTMLElement.prototype.focus;
    if (origFocus && !origFocus.__matWrapped) {
      const wrappedFocus = function (...args) {
        try {
          if (this && this.tagName === 'TEXTAREA' && this.closest && this.closest('.mq-editable-field') && !isIgnoredInput(this)) {
            applyTaInputMode(this);
            if (window.MatNative && window.MatNative.onMathPreFocus) {
              window.MatNative.onMathPreFocus(true);
            }
          } else if (this && isAnyEditableEl(this) && !(this.closest && this.closest('.mq-editable-field'))) {
            if (window.MatNative && window.MatNative.onMathPreFocus) {
              window.MatNative.onMathPreFocus(false);
            }
          }
        } catch {}
        return origFocus.apply(this, args);
      };
      wrappedFocus.__matWrapped = true;
      HTMLElement.prototype.focus = wrappedFocus;
    }
  } catch {}

  function getMqInterface() {
    const MQ = window.MathQuill || window.MQ;
    if (!MQ) return null;
    try { return MQ.getInterface ? MQ.getInterface(2) : MQ; } catch { return MQ; }
  }

  function getMqInstance(field) {
    if (!field || !field.isConnected) return null;
    const MQ = getMqInterface();
    if (!MQ) return null;
    try {
      const existing = typeof MQ === 'function' ? MQ(field) : null;
      if (existing) return existing;
      return MQ.MathField ? MQ.MathField(field) : null;
    } catch {
      return null;
    }
  }

  function notifyNativeMathFocus(focused, isMq) {
    try {
      if (document.documentElement) {
        document.documentElement.classList.toggle('mat-keypad-open', !!focused);
      }
      if (window.MatNative && window.MatNative.onMathInputFocus) {
        window.MatNative.onMathInputFocus(!!focused, !!isMq);
      }
    } catch {}
  }

  function ensureTargetVisible(el) {
    const target = el || activeMqField || activePlainInput;
    if (!target || !target.isConnected || !target.getBoundingClientRect) return;
    setTimeout(() => {
      try {
        if (!target.isConnected) return;
        const r = target.getBoundingClientRect();
        const vh = window.innerHeight || 600;
        if (r.bottom > vh - 68 || r.top < 56) {
          target.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }
      } catch {}
    }, 110);
  }
  window.__matMqEnsureVisible = () => ensureTargetVisible();

  function onPreFocusPointer(e) {
    const t = e.target;
    if (!t || !t.closest) return;
    const f = t.closest('.mq-editable-field');
    if (f && !isIgnoredInput(f)) {
      syncMqInputMode(f);
      try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(true); } catch {}
      return;
    }
    if (isAnyEditableEl(t)) {
      try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(false); } catch {}
      if (isIgnoredInput(t) && (activeMqField || activePlainInput)) {
        clearTimeout(blurNotifyTimer);
        activeMqField = null;
        activePlainInput = null;
        notifyNativeMathFocus(false, false);
      }
    }
  }
  document.addEventListener('pointerdown', onPreFocusPointer, true);
  document.addEventListener('touchstart', onPreFocusPointer, { capture: true, passive: true });
  document.addEventListener('mousedown', onPreFocusPointer, true);

  document.addEventListener('focusin', (e) => {
    const t = e.target;
    if (!t) return;
    if (isIgnoredInput(t)) {
      clearTimeout(blurNotifyTimer);
      try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(false); } catch {}
      if (activeMqField || activePlainInput) {
        activeMqField = null;
        activePlainInput = null;
        notifyNativeMathFocus(false, false);
      }
      return;
    }
    const mq = t.closest ? t.closest('.mq-editable-field') : null;
    if (mq) {
      clearTimeout(blurNotifyTimer);
      activeMqField = mq;
      activePlainInput = null;
      syncMqInputMode(mq);
      notifyNativeMathFocus(true, true);
      ensureTargetVisible(mq);
      return;
    }
    if (isQuestionPlainInput(t)) {
      clearTimeout(blurNotifyTimer);
      activeMqField = null;
      activePlainInput = t;
      try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(false); } catch {}
      notifyNativeMathFocus(true, false);
      ensureTargetVisible(t);
      return;
    }
    if (isAnyEditableEl(t)) {
      clearTimeout(blurNotifyTimer);
      try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(false); } catch {}
      if (activeMqField || activePlainInput) {
        activeMqField = null;
        activePlainInput = null;
        notifyNativeMathFocus(false, false);
      }
    }
  }, true);

  document.addEventListener('focusout', () => {
    clearTimeout(blurNotifyTimer);
    blurNotifyTimer = setTimeout(() => {
      const ae = document.activeElement;
      const mq = ae && ae.closest ? ae.closest('.mq-editable-field') : null;
      if (mq && !isIgnoredInput(mq)) {
        activeMqField = mq;
        return;
      }
      if (ae && isQuestionPlainInput(ae)) {
        activePlainInput = ae;
        return;
      }
      activeMqField = null;
      activePlainInput = null;
      notifyNativeMathFocus(false, false);
    }, 160);
  }, true);

  function getFocusableFieldsInScope(currentEl) {
    const scope = (currentEl && currentEl.closest && currentEl.closest('.questionWidget, .question, .step')) || document;
    return Array.from(scope.querySelectorAll('.mq-editable-field, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea'))
      .filter((el) => {
        if (isIgnoredInput(el)) return false;
        if (el.tagName === 'TEXTAREA' && el.closest('.mq-editable-field')) return false;
        if (el.classList.contains('mq-editable-field') && el.querySelector('.mq-editable-field')) return false;
        const r = el.getBoundingClientRect();
        return r.width > 4 && r.height > 4 && getComputedStyle(el).visibility !== 'hidden';
      });
  }

  function jumpToNextField(currentEl) {
    const list = getFocusableFieldsInScope(currentEl);
    const idx = list.indexOf(currentEl);
    if (idx >= 0 && list.length > 1) {
      const next = list[(idx + 1) % list.length];
      if (next.classList.contains('mq-editable-field')) {
        syncMqInputMode(next);
        try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(true); } catch {}
        const nmf = getMqInstance(next);
        if (nmf) nmf.focus();
        activeMqField = next;
        activePlainInput = null;
      } else {
        try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(false); } catch {}
        next.focus();
        activePlainInput = next;
        activeMqField = null;
      }
      ensureTargetVisible(next);
      return true;
    }
    return false;
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none' || parseFloat(cs.opacity) <= 0.05) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 8 && r.height > 8;
  }

  function isSubmitBtnDisabled(btn) {
    if (!btn) return true;
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return true;
    if (btn.getAttribute('data-mat-w-dis') === '1') return true;
    const cl = btn.classList;
    if (cl.contains('c110') || cl.contains('disabled') || cl.contains('c281') || cl.contains('processing')) return true;
    if (!cl.contains('enabledButton')) {
      const m = (btn.style.backgroundColor || '').match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
      if (m) {
        const r = +m[1], g = +m[2], b = +m[3];
        if (r > 180 && g > 180 && b > 180 && Math.abs(r - b) < 15) return true;
      }
    }
    return false;
  }

  function findSubmitButton(el) {
    const scope = (el && el.closest && el.closest('.questionWidget, .question, .step')) || document;
    const sels = [
      '.questionWidget-submitButton',
      '#i1071.enabledButton',
      '.enabledButton',
      'button[type="submit"]',
      'input[type="submit"]'
    ];
    let disabledCandidate = null;
    for (const sel of sels) {
      const nodes = scope.querySelectorAll(sel);
      for (let i = 0; i < nodes.length; i++) {
        const btn = nodes[i];
        if (!isElementVisible(btn)) continue;
        if (!isSubmitBtnDisabled(btn)) return { enabled: btn, disabled: null };
        if (!disabledCandidate) disabledCandidate = btn;
      }
    }
    if (scope !== document) {
      const globalBtn = document.querySelector('#i1071.enabledButton');
      if (globalBtn && isElementVisible(globalBtn) && !isSubmitBtnDisabled(globalBtn)) {
        return { enabled: globalBtn, disabled: null };
      }
    }
    return { enabled: null, disabled: disabledCandidate };
  }

  function makeEnterEvent(type) {
    const ev = new KeyboardEvent(type, {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      charCode: type === 'keypress' ? 13 : 0,
      bubbles: true,
      cancelable: true
    });
    try {
      if (ev.keyCode !== 13) Object.defineProperty(ev, 'keyCode', { get: () => 13 });
      if (ev.which !== 13) Object.defineProperty(ev, 'which', { get: () => 13 });
    } catch {}
    return ev;
  }

  function dispatchEnter(el) {
    if (!el) return;
    el.dispatchEvent(makeEnterEvent('keydown'));
    el.dispatchEvent(makeEnterEvent('keypress'));
    el.dispatchEvent(makeEnterEvent('keyup'));
    try {
      const $ = window.jQuery || window.$;
      if ($ && typeof $.Event === 'function') {
        $(el).trigger($.Event('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 }));
      }
    } catch {}
  }

  function handleEnter(el, mf) {
    const { enabled, disabled } = findSubmitButton(el);
    if (enabled) {
      enabled.click();
      setTimeout(() => {
        if (!el.isConnected || !isElementVisible(el) || isSubmitBtnDisabled(enabled)) {
          try { if (mf && mf.blur) mf.blur(); } catch {}
          try { document.activeElement && document.activeElement.blur && document.activeElement.blur(); } catch {}
          activeMqField = null;
          activePlainInput = null;
          notifyNativeMathFocus(false, false);
        }
      }, 140);
      return;
    }

    if (disabled && getFocusableFieldsInScope(el).length > 1) {
      if (jumpToNextField(el)) return;
    }

    if (mf) {
      try { mf.keystroke('Enter'); } catch {}
      const ta = el.querySelector('.mq-textarea textarea');
      if (el.isConnected && isElementVisible(el)) {
        dispatchEnter(ta || el);
      }
      return;
    }

    dispatchEnter(el);
    if (el && el.form) {
      try {
        if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
        else el.form.submit();
      } catch {}
    }
  }

  window.__matMqSetSystemIme = (useSys) => {
    mqUseSystemIme = !!useSys;
    syncMqInputMode(document);
    const field = (document.activeElement && document.activeElement.closest && document.activeElement.closest('.mq-editable-field')) || activeMqField;
    if (field && field.isConnected) {
      const ta = field.querySelector('.mq-textarea textarea');
      const mf = getMqInstance(field);
      if (ta) {
        if (mqUseSystemIme) {
          ta.removeAttribute('inputmode');
          ta.focus();
        } else {
          ta.setAttribute('inputmode', 'none');
          if (mf) mf.focus();
        }
      } else if (mf) {
        mf.focus();
      }
      ensureTargetVisible(field);
    }
  };

  window.__matMqAction = (kind, val) => {
    if (kind === 'blur') {
      const field = (document.activeElement && document.activeElement.closest && document.activeElement.closest('.mq-editable-field')) || activeMqField;
      if (field) {
        const mf = getMqInstance(field);
        if (mf && mf.blur) mf.blur();
      }
      try { document.activeElement && document.activeElement.blur && document.activeElement.blur(); } catch {}
      activeMqField = null;
      activePlainInput = null;
      notifyNativeMathFocus(false, false);
      return;
    }

    const ae = document.activeElement;
    const field = (ae && ae.closest && ae.closest('.mq-editable-field')) || (activeMqField && activeMqField.isConnected ? activeMqField : null);
    if (field) {
      syncMqInputMode(field);
      const mf = getMqInstance(field);
      if (!mf) return;
      mf.focus();
      if (kind === 'key') {
        if (val === 'Tab') {
          const curBefore = field.querySelector('.mq-cursor');
          const pBefore = curBefore ? curBefore.parentElement : null;
          const sBefore = curBefore ? curBefore.previousSibling : null;
          mf.keystroke('Tab');
          const curAfter = field.querySelector('.mq-cursor');
          const moved = !!(curBefore && curAfter && (curAfter.parentElement !== pBefore || curAfter.previousSibling !== sBefore));
          if (!moved) jumpToNextField(field);
        } else if (val === 'Enter') {
          handleEnter(field, mf);
        } else {
          mf.keystroke(val);
        }
      } else if (kind === 'cmd') {
        mf.cmd(val);
      } else if (kind === 'typed') {
        for (const ch of String(val)) mf.typedText(ch);
      } else if (kind === 'write') {
        mf.write(val);
      } else if (kind === 'clear') {
        mf.latex('');
      }
      return;
    }

    const inp = (ae && isQuestionPlainInput(ae)) ? ae : (activePlainInput && activePlainInput.isConnected ? activePlainInput : null);
    if (inp) {
      inp.focus();
      const s = inp.selectionStart ?? inp.value.length;
      const e = inp.selectionEnd ?? inp.value.length;
      const fireInputEvents = () => {
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const insertText = (txt) => {
        inp.value = inp.value.slice(0, s) + txt + inp.value.slice(e);
        const pos = s + txt.length;
        try { inp.setSelectionRange(pos, pos); } catch {}
        fireInputEvents();
      };
      if (kind === 'key') {
        if (val === 'Tab') { jumpToNextField(inp); }
        else if (val === 'Enter') { handleEnter(inp, null); }
        else if (val === 'Left') { const p = Math.max(0, s - 1); try { inp.setSelectionRange(p, p); } catch {} }
        else if (val === 'Right') { const p = Math.min(inp.value.length, e + 1); try { inp.setSelectionRange(p, p); } catch {} }
        else if (val === 'Backspace') {
          if (e > s) {
            inp.value = inp.value.slice(0, s) + inp.value.slice(e);
            try { inp.setSelectionRange(s, s); } catch {}
          } else if (s > 0) {
            inp.value = inp.value.slice(0, s - 1) + inp.value.slice(s);
            try { inp.setSelectionRange(s - 1, s - 1); } catch {}
          }
          fireInputEvents();
        }
      } else if (kind === 'typed') {
        insertText(val);
      } else if (kind === 'write') {
        const plainMap = { '\\pi': 'pi', '\\infty': 'infinity', '\\pm': '+-', '\\theta': 'theta', '\\le': '<=', '\\ge': '>=', '\\ne': '!=', '\\cdot': '*' };
        insertText(plainMap[val] || val);
      } else if (kind === 'cmd') {
        const cmdMap = { '\\sqrt': 'sqrt(', '^': '^', '_': '_' };
        insertText(cmdMap[val] || val);
      } else if (kind === 'clear') {
        inp.value = '';
        fireInputEvents();
      }
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => syncMqInputMode(document), { once: true });
  } else {
    syncMqInputMode(document);
  }
  const mqMo = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.classList?.contains('mq-editable-field')) {
          syncMqInputMode(n);
        } else if (n.firstElementChild && n.querySelector('.mq-editable-field')) {
          syncMqInputMode(n);
        }
      }
    }
    if (activeMqField && (!activeMqField.isConnected || !isElementVisible(activeMqField))) {
      activeMqField = null;
      notifyNativeMathFocus(false, false);
    } else if (activePlainInput && (!activePlainInput.isConnected || !isElementVisible(activePlainInput))) {
      activePlainInput = null;
      notifyNativeMathFocus(false, false);
    }
  });
  const startMqMo = () => {
    if (document.body) mqMo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
  };
  if (document.body) startMqMo();
  else document.addEventListener('DOMContentLoaded', startMqMo, { once: true });
})();
