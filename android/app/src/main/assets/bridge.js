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

  window.__matResolve = (id, jsonStr) => {
    const cb = inflight.get(id);
    if (!cb) return;
    inflight.delete(id);
    try {
      cb.resolve(JSON.parse(jsonStr));
    } catch (e) {
      cb.reject(e);
    }
    setTimeout(pushState, 30);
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
  setInterval(pushStateNow, 1500);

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
    // 1. Force Chromium's viewport controller to snap immediately to exact target scale
    meta.setAttribute(
      'content',
      `width=${vw}, initial-scale=${sStr}, minimum-scale=${sStr}, maximum-scale=${sStr}, user-scalable=yes`
    );

    // 2. Immediately unlock smooth pinch-to-zoom (0.35x .. 4.0x) on next frames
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
        setTimeout(pushState, 50);
      });
    },
    onMessage: {
      addListener(fn) {
        if (typeof fn === 'function') listeners.push(fn);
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

  function syncMqInputMode(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const tas = scope.querySelectorAll('.mq-editable-field .mq-textarea textarea');
    for (let i = 0; i < tas.length; i++) {
      const ta = tas[i];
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
  }

  function getMqInterface() {
    const MQ = window.MathQuill;
    if (!MQ) return null;
    try { return MQ.getInterface ? MQ.getInterface(2) : MQ; } catch { return MQ; }
  }

  function getMqInstance(field) {
    if (!field || !field.isConnected) return null;
    const MQ = getMqInterface();
    if (!MQ) return null;
    try { return MQ(field) || (MQ.MathField ? MQ.MathField(field) : null); } catch { return null; }
  }

  function notifyNativeMathFocus(focused, isMq) {
    try {
      if (window.MatNative && window.MatNative.onMathInputFocus) {
        window.MatNative.onMathInputFocus(!!focused, !!isMq);
      }
    } catch {}
  }

  function ensureTargetVisible(el) {
    if (!el || !el.getBoundingClientRect) return;
    setTimeout(() => {
      try {
        const r = el.getBoundingClientRect();
        const vh = window.innerHeight || 600;
        if (r.bottom > vh - 18 || r.top < 56) {
          el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }
      } catch {}
    }, 90);
  }

  // Capture pointer/touch BEFORE focus so Android WebView sees inputmode="none" in time
  function onPreFocusPointer(e) {
    const f = e.target && e.target.closest ? e.target.closest('.mq-editable-field') : null;
    if (f && !isIgnoredInput(f)) {
      syncMqInputMode(f);
    }
  }
  document.addEventListener('pointerdown', onPreFocusPointer, true);
  document.addEventListener('touchstart', onPreFocusPointer, { capture: true, passive: true });
  document.addEventListener('mousedown', onPreFocusPointer, true);

  document.addEventListener('focusin', (e) => {
    const t = e.target;
    if (!t || isIgnoredInput(t)) return;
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
      notifyNativeMathFocus(true, false);
      ensureTargetVisible(t);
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

  function jumpToNextField(currentEl) {
    const scope = (currentEl && currentEl.closest && currentEl.closest('.questionWidget, .question, .step')) || document;
    const list = Array.from(scope.querySelectorAll('.mq-editable-field, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea'))
      .filter((el) => {
        if (isIgnoredInput(el)) return false;
        if (el.tagName === 'TEXTAREA' && el.closest('.mq-editable-field')) return false;
        const r = el.getBoundingClientRect();
        return r.width > 4 && r.height > 4 && getComputedStyle(el).visibility !== 'hidden';
      });
    const idx = list.indexOf(currentEl);
    if (idx >= 0 && list.length > 1) {
      const next = list[(idx + 1) % list.length];
      if (next.classList.contains('mq-editable-field')) {
        syncMqInputMode(next);
        const nmf = getMqInstance(next);
        if (nmf) nmf.focus();
        activeMqField = next;
      } else {
        next.focus();
        activePlainInput = next;
      }
      ensureTargetVisible(next);
      return true;
    }
    return false;
  }

  function dispatchEnter(el) {
    if (!el) return;
    const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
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
          const moved = !curBefore || !curAfter || curAfter.parentElement !== pBefore || curAfter.previousSibling !== sBefore;
          if (!moved) jumpToNextField(field);
        } else if (val === 'Enter') {
          const ta = field.querySelector('.mq-textarea textarea');
          dispatchEnter(ta || field);
        } else {
          mf.keystroke(val);
        }
      } else if (kind === 'cmd') {
        mf.cmd(val);
      } else if (kind === 'typed') {
        mf.typedText(val);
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
      const insertText = (txt) => {
        inp.value = inp.value.slice(0, s) + txt + inp.value.slice(e);
        const pos = s + txt.length;
        try { inp.setSelectionRange(pos, pos); } catch {}
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      };
      if (kind === 'key') {
        if (val === 'Tab') { jumpToNextField(inp); }
        else if (val === 'Enter') { dispatchEnter(inp); }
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
          inp.dispatchEvent(new Event('input', { bubbles: true }));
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
        inp.dispatchEvent(new Event('input', { bubbles: true }));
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
        if (n.nodeType === 1 && (n.classList?.contains('mq-editable-field') || n.querySelector?.('.mq-editable-field'))) {
          syncMqInputMode(n);
        }
      }
    }
  });
  const startMqMo = () => {
    if (document.body) mqMo.observe(document.body, { childList: true, subtree: true });
  };
  if (document.body) startMqMo();
  else document.addEventListener('DOMContentLoaded', startMqMo, { once: true });
})();
