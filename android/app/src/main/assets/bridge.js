'use strict';
(() => {
  if (window.__matBridge) return;
  window.__matBridge = true;
  window.__matAndroidInk = true;

  // Ensure html.mat-android is ALWAYS applied even if document_start runs before <html>
  function markAndroidRoot() {
    if (document.documentElement) {
      document.documentElement.classList.add('mat-android');
      return true;
    }
    return false;
  }
  if (!markAndroidRoot()) {
    const rmo = new MutationObserver(() => {
      if (markAndroidRoot()) rmo.disconnect();
    });
    rmo.observe(document, { childList: true, subtree: true });
  }

  // Per-document epoch prevents cross-navigation response ID collisions
  const bridgeEpoch = Math.random().toString(36).slice(2, 10);
  let nextId = 1;
  const inflight = new Map();
  const listeners = [];

  window.__matResolveObj = (id, obj) => {
    const cb = inflight.get(id);
    if (!cb) return;
    inflight.delete(id);
    clearTimeout(cb.ttl);
    cb.resolve(obj);
  };

  window.__matResolve = (id, jsonStr) => {
    const cb = inflight.get(id);
    if (!cb) return;
    inflight.delete(id);
    clearTimeout(cb.ttl);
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

  window.__matDomReady = document.readyState !== 'loading';
  if (!window.__matDomReady) {
    document.addEventListener('DOMContentLoaded', () => {
      window.__matDomReady = true;
    }, { once: true });
  }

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
  function pushState(force = false) {
    if (force) lastStateStr = '';
    if (stateRaf) return;
    stateRaf = requestAnimationFrame(pushStateNow);
  }
  window.__matPushState = pushState;
  window.addEventListener('pageshow', (e) => {
    if (e && e.persisted) {
      activeMqField = null;
      activePlainInput = null;
      notifyNativeMathFocus(false, false, false);
      pushState(true);
    } else {
      pushState(false);
    }
  }, { passive: true });

  // Zero-I/O RAM-only cache lookup (<0.2 ms) for instant shimmer-free SPA updates
  window.__matCacheGetMem = (sources) => {
    if (!window.MatNative || !window.MatNative.cacheGetMem || !sources || !sources.length) return null;
    try {
      return JSON.parse(window.MatNative.cacheGetMem(JSON.stringify(sources)));
    } catch {
      return null;
    }
  };

  // Deduplicated <meta name="viewport"> scaling that waits for <head> so site <meta> cannot shadow it
  let scaleReleaseTimer = 0;
  let pendingScaleArgs = null;
  let lastAppliedScaleKey = '';
  function applyScaleToHead(scalePercent, webViewDpWidth) {
    const head = document.head;
    if (!head) {
      pendingScaleArgs = [scalePercent, webViewDpWidth];
      return;
    }
    pendingScaleArgs = null;
    const pct = Math.max(55, Math.min(140, Math.round(Number(scalePercent) || 95)));
    const s = Math.round(pct) / 100;
    const dpW = Math.max(360, Number(webViewDpWidth) || window.screen.width || 1280);
    const vw = Math.max(640, Math.round(dpW / s));
    const scaleKey = `${pct}:${vw}`;
    const existingMeta = document.querySelector('meta[name="viewport"]');
    if (scaleKey === lastAppliedScaleKey && existingMeta && existingMeta.parentNode === head && !scaleReleaseTimer) {
      return;
    }
    lastAppliedScaleKey = scaleKey;

    const metas = Array.from(document.querySelectorAll('meta[name="viewport"]'));
    let meta = metas.pop() || null;
    for (const dup of metas) {
      try { dup.remove(); } catch {}
    }
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'viewport';
    }
    if (meta.parentNode !== head || meta !== head.lastElementChild) {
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
        window.__matDraw.pushMetrics(true);
      }
    }, 90);
  }

  window.__matSetPageScale = (scalePercent, webViewDpWidth) => {
    if (!document.head) {
      pendingScaleArgs = [scalePercent, webViewDpWidth];
      return;
    }
    applyScaleToHead(scalePercent, webViewDpWidth);
  };
  document.addEventListener('DOMContentLoaded', () => {
    if (pendingScaleArgs) applyScaleToHead(pendingScaleArgs[0], pendingScaleArgs[1]);
  }, { once: true });

  const runtime = {
    sendMessage(msg) {
      // One-shot bootstrap settings (never stale across BFCache or Settings changes)
      if (msg && msg.type === 'settings' && window.__matInitSettings) {
        const s = window.__matInitSettings;
        delete window.__matInitSettings;
        return Promise.resolve(s);
      }
      return new Promise((resolve, reject) => {
        if (!window.MatNative) {
          reject(new Error('MatNative bridge unavailable'));
          return;
        }
        const id = `${bridgeEpoch}:${nextId++}`;
        const ttl = setTimeout(() => {
          if (inflight.delete(id)) {
            reject(new Error('MatNative request timeout'));
          }
        }, 100000);
        inflight.set(id, { resolve, reject, ttl });
        try {
          window.MatNative.postMessage(id, JSON.stringify(msg || {}));
        } catch (e) {
          clearTimeout(ttl);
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
  let togglingIme = false;
  let activeMqField = null;
  let activePlainInput = null;
  let blurNotifyTimer = 0;
  let ancestorVisMo = null;
  let visCheckRaf = 0;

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

  // Intercept programmatic focus() so auto-focused MathQuill fields never flash soft IME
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

  function detachAncestorObserver() {
    if (ancestorVisMo) {
      ancestorVisMo.disconnect();
      ancestorVisMo = null;
    }
    if (visCheckRaf) {
      cancelAnimationFrame(visCheckRaf);
      visCheckRaf = 0;
    }
  }

  function attachAncestorObserver(targetEl) {
    detachAncestorObserver();
    if (!targetEl || !targetEl.isConnected) return;
    ancestorVisMo = new MutationObserver(() => {
      if (visCheckRaf) return;
      visCheckRaf = requestAnimationFrame(() => {
        visCheckRaf = 0;
        const cur = activeMqField || activePlainInput;
        if (cur && (!cur.isConnected || !isElementVisible(cur))) {
          activeMqField = null;
          activePlainInput = null;
          notifyNativeMathFocus(false, false, false);
        }
      });
    });
    // Observe ONLY ancestor chain (no subtree) -> 0 wakeups on .mq-blink or sibling animations!
    for (let el = targetEl; el && el !== document.documentElement; el = el.parentElement) {
      ancestorVisMo.observe(el, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    }
  }

  function notifyNativeMathFocus(focused, isMq, wantSystemIme = false) {
    try {
      if (!focused) detachAncestorObserver();
      if (document.documentElement) {
        document.documentElement.classList.toggle('mat-keypad-open', !!focused);
      }
      if (window.MatNative && window.MatNative.onMathInputFocus) {
        window.MatNative.onMathInputFocus(!!focused, !!isMq, !!wantSystemIme);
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

  // Pre-focus pointer hint ONLY (NEVER hide mathPadContainer on pointerdown — avoids 91-137dp viewport jump!)
  function onPreFocusPointer(e) {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('button, a, [class^="matheditor-toolbar-"], ul[class^="tabs-"]')) {
      try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(false); } catch {}
      return;
    }
    const f = t.closest('.mq-editable-field, .matheditor-wrapper-answer');
    if (f && !isIgnoredInput(f)) {
      const mq = f.classList.contains('mq-editable-field') ? f : f.querySelector('.mq-editable-field');
      const ta = mq && mq.querySelector('.mq-textarea textarea');
      if (mq && (!ta || (!ta.disabled && !ta.readOnly)) && mq.getAttribute('aria-disabled') !== 'true') {
        syncMqInputMode(mq);
        try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(true); } catch {}
        return;
      }
    }
    if (isAnyEditableEl(t) || t.closest('label')) {
      try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(false); } catch {}
    }
  }
  document.addEventListener('pointerdown', onPreFocusPointer, true);

  window.addEventListener('focus', (e) => {
    if (e.target !== window || togglingIme) return;
    clearTimeout(blurNotifyTimer);
    const ae = document.activeElement;
    if (!ae || isIgnoredInput(ae)) return;
    const mq = ae.closest ? ae.closest('.mq-editable-field') : null;
    if (mq && isElementVisible(mq)) {
      activeMqField = mq;
      activePlainInput = null;
      syncMqInputMode(mq);
      attachAncestorObserver(mq);
      notifyNativeMathFocus(true, true, mqUseSystemIme);
    } else if (isQuestionPlainInput(ae) && isElementVisible(ae)) {
      activePlainInput = ae;
      activeMqField = null;
      attachAncestorObserver(ae);
      notifyNativeMathFocus(true, false, true);
    }
  }, false);

  document.addEventListener('focusin', (e) => {
    const t = e.target;
    if (!t) return;
    if (isIgnoredInput(t)) {
      clearTimeout(blurNotifyTimer);
      try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(false); } catch {}
      const wantIme = isAnyEditableEl(t);
      if (activeMqField || activePlainInput || wantIme) {
        activeMqField = null;
        activePlainInput = null;
        notifyNativeMathFocus(false, false, wantIme);
      }
      return;
    }
    const mq = t.closest ? t.closest('.mq-editable-field') : null;
    if (mq) {
      clearTimeout(blurNotifyTimer);
      activeMqField = mq;
      activePlainInput = null;
      syncMqInputMode(mq);
      attachAncestorObserver(mq);
      if (!togglingIme) notifyNativeMathFocus(true, true, mqUseSystemIme);
      ensureTargetVisible(mq);
      return;
    }
    if (isQuestionPlainInput(t)) {
      clearTimeout(blurNotifyTimer);
      activeMqField = null;
      activePlainInput = t;
      try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(false); } catch {}
      attachAncestorObserver(t);
      notifyNativeMathFocus(true, false, true);
      ensureTargetVisible(t);
      return;
    }
    if (isAnyEditableEl(t)) {
      clearTimeout(blurNotifyTimer);
      try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(false); } catch {}
      activeMqField = null;
      activePlainInput = null;
      notifyNativeMathFocus(false, false, true);
    }
  }, true);

  document.addEventListener('focusout', () => {
    if (togglingIme) return;
    clearTimeout(blurNotifyTimer);
    blurNotifyTimer = setTimeout(() => {
      if (togglingIme) return;
      const ae = document.activeElement;
      const hasDocFocus = document.hasFocus();
      const mq = hasDocFocus && ae && ae.closest ? ae.closest('.mq-editable-field') : null;
      if (mq && !isIgnoredInput(mq)) {
        activeMqField = mq;
        return;
      }
      if (hasDocFocus && ae && isQuestionPlainInput(ae)) {
        activePlainInput = ae;
        return;
      }
      activeMqField = null;
      activePlainInput = null;
      notifyNativeMathFocus(false, false, !!(hasDocFocus && ae && isAnyEditableEl(ae)));
    }, 160);
  }, true);

  function isFocusableMqField(el) {
    if (!el || !el.classList || !el.classList.contains('mq-editable-field')) return false;
    if (isIgnoredInput(el) || el.getAttribute('aria-disabled') === 'true' || el.closest('[inert]')) return false;
    const ta = el.querySelector('.mq-textarea textarea');
    if (ta && (ta.disabled || ta.readOnly || ta.tabIndex < 0)) return false;
    return isElementVisible(el);
  }

  function getFocusableFieldsInScope(currentEl) {
    const scope = (currentEl && currentEl.closest && currentEl.closest('.questionWidget, .question, .step')) || document;
    return Array.from(scope.querySelectorAll('.mq-editable-field, input, textarea'))
      .filter((el) => {
        if (isIgnoredInput(el)) return false;
        if (el.getAttribute('aria-disabled') === 'true' || el.closest('[inert]')) return false;
        if (el.classList.contains('mq-editable-field')) {
          if (!isFocusableMqField(el)) return false;
          const innerMqs = el.querySelectorAll('.mq-editable-field');
          for (let i = 0; i < innerMqs.length; i++) {
            if (isFocusableMqField(innerMqs[i])) return false;
          }
          return true;
        }
        if (el.disabled || el.readOnly || el.tabIndex < 0) return false;
        if (!isQuestionPlainInput(el)) return false;
        return isElementVisible(el);
      });
  }

  function isFieldEmpty(el) {
    if (!el) return false;
    if (el.classList.contains('mq-editable-field')) {
      const mf = getMqInstance(el);
      if (mf && typeof mf.latex === 'function') return mf.latex().trim() === '';
      return (el.textContent || '').trim() === '';
    }
    return String(el.value || '').trim() === '';
  }

  function hasEmptyFieldAhead(currentEl) {
    const list = getFocusableFieldsInScope(currentEl);
    let idx = list.indexOf(currentEl);
    if (idx < 0 && currentEl && currentEl.querySelector) {
      const inner = currentEl.querySelector('.mq-editable-field.mq-focused') || currentEl.querySelector('.mq-editable-field');
      if (inner) idx = list.indexOf(inner);
    }
    if (idx < 0) return false;
    for (let i = idx + 1; i < list.length; i++) {
      if (isFieldEmpty(list[i])) return true;
    }
    return false;
  }

  function jumpToNextField(currentEl, wrap = true) {
    const list = getFocusableFieldsInScope(currentEl);
    let idx = list.indexOf(currentEl);
    if (idx < 0 && currentEl && currentEl.querySelector) {
      const inner = currentEl.querySelector('.mq-editable-field.mq-focused') || currentEl.querySelector('.mq-editable-field');
      if (inner) idx = list.indexOf(inner);
    }
    if (idx < 0 || list.length <= 1) return false;
    if (!wrap && idx >= list.length - 1) return false;
    const next = list[(idx + 1) % list.length];
    if (next.classList.contains('mq-editable-field')) {
      syncMqInputMode(next);
      try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(true); } catch {}
      const nmf = getMqInstance(next);
      if (nmf) {
        nmf.focus();
      } else {
        const ta = next.querySelector('.mq-textarea textarea');
        if (!ta) return false;
        ta.focus();
      }
      activeMqField = next;
      activePlainInput = null;
      attachAncestorObserver(next);
      notifyNativeMathFocus(true, true, mqUseSystemIme);
    } else {
      try { window.MatNative && window.MatNative.onMathPreFocus && window.MatNative.onMathPreFocus(false); } catch {}
      next.focus();
      activePlainInput = next;
      activeMqField = null;
      attachAncestorObserver(next);
      notifyNativeMathFocus(true, false, true);
    }
    ensureTargetVisible(next);
    return true;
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
    const cl = btn.classList;
    if (cl.contains('c110') || cl.contains('disabled') || cl.contains('c281') || cl.contains('c287') || cl.contains('processing')) return true;
    if (!cl.contains('enabledButton')) {
      const m = (btn.style.backgroundColor || '').match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
      if (m) {
        const r = +m[1], g = +m[2], b = +m[3];
        if (r > 180 && g > 180 && b > 180 && Math.abs(r - b) < 15) return true;
      }
    }
    return false;
  }

  // Strictly scoped per-question submit button (NEVER auto-click global Quiz Finish #i1071!)
  function findSubmitButton(el) {
    const scope = el && el.closest && el.closest('.questionWidget, .question, .step');
    if (!scope) return { enabled: null, disabled: null };
    const sels = [
      '.questionWidget-submitButton',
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
    if (!el) return false;
    const kd = makeEnterEvent('keydown');
    el.dispatchEvent(kd);
    el.dispatchEvent(makeEnterEvent('keypress'));
    el.dispatchEvent(makeEnterEvent('keyup'));
    return kd.defaultPrevented;
  }

  function handleEnter(el, mf) {
    // Multi-part question: if an empty answer field remains ahead, advance before submitting
    if (hasEmptyFieldAhead(el) && jumpToNextField(el, false)) return;

    const { enabled, disabled } = findSubmitButton(el);
    if (enabled) {
      enabled.click();
      setTimeout(() => {
        // Never clobber a newly auto-focused next question or calculator input!
        if (activeMqField !== el && activePlainInput !== el) return;
        const ae = document.activeElement;
        if (ae && ae !== document.body && !el.contains(ae)) return;
        if (!el.isConnected || !isElementVisible(el) || !enabled.isConnected || !isElementVisible(enabled) || isSubmitBtnDisabled(enabled)) {
          try { if (mf && mf.blur) mf.blur(); } catch {}
          try { if (el.blur) el.blur(); } catch {}
          activeMqField = null;
          activePlainInput = null;
          notifyNativeMathFocus(false, false, false);
        }
      }, 140);
      return;
    }

    // Per-question submit exists but is visibly disabled -> advance (wrapping to any earlier empty blank), never bypass!
    if (disabled) {
      jumpToNextField(el, true);
      return;
    }

    // Multi-part question: move to next field forward without wrapping
    if (jumpToNextField(el, false)) return;

    // On Quiz pages (#buttonBar present, no per-question submit): click Next (2nd button in #buttons) if enabled, NEVER Submit Quiz (3rd button)!
    const bar = document.getElementById('buttonBar');
    if (bar) {
      const nextBtn = bar.querySelector('#buttons > div:nth-child(2)') || document.getElementById('i741');
      if (nextBtn && isElementVisible(nextBtn) && !isSubmitBtnDisabled(nextBtn)) {
        nextBtn.click();
      }
      return;
    }

    if (mf) {
      try { mf.keystroke('Enter'); } catch {}
      return;
    }

    const canceled = dispatchEnter(el);
    if (!canceled && el && el.form) {
      try {
        if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
        else el.form.submit();
      } catch {}
    }
  }

  window.__matMqSetSystemIme = (useSys) => {
    const next = !!useSys;
    if (next === mqUseSystemIme) return true;
    mqUseSystemIme = next;
    syncMqInputMode(document);
    const field = (document.activeElement && document.activeElement.closest && document.activeElement.closest('.mq-editable-field')) || activeMqField;
    if (field && field.isConnected) {
      const ta = field.querySelector('.mq-textarea textarea');
      const mf = getMqInstance(field);
      togglingIme = true;
      try {
        if (ta) {
          if (mqUseSystemIme) {
            ta.setAttribute('inputmode', 'text');
            clearTimeout(blurNotifyTimer);
            try { ta.blur(); } catch {}
            clearTimeout(blurNotifyTimer);
            ta.focus();
          } else {
            ta.setAttribute('inputmode', 'none');
            if (mf) mf.focus();
          }
        } else if (mf) {
          mf.focus();
        }
      } finally {
        togglingIme = false;
      }
      const ae = document.activeElement;
      if (!field.isConnected || !isElementVisible(field) || !ae || !field.contains(ae)) {
        activeMqField = null;
        notifyNativeMathFocus(false, false, false);
      } else {
        ensureTargetVisible(field);
      }
    }
    return true;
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
      notifyNativeMathFocus(false, false, false);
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
          const hadSelection = !!field.querySelector('.mq-selection');
          const prevActive = document.activeElement;
          const curBefore = field.querySelector('.mq-cursor');
          const pBefore = curBefore ? curBefore.parentElement : null;
          const sBefore = curBefore ? curBefore.previousSibling : null;
          mf.keystroke('Tab');
          const curAfter = field.querySelector('.mq-cursor');
          const moved = (document.activeElement !== prevActive)
            || (hadSelection && !!curAfter)
            || !!(curBefore && curAfter && (curAfter.parentElement !== pBefore || curAfter.previousSibling !== sBefore));
          if (!moved) jumpToNextField(field, true);
        } else if (val === 'Enter') {
          handleEnter(field, mf);
        } else {
          mf.keystroke(val);
        }
      } else if (kind === 'cmd') {
        mf.cmd(val);
      } else if (kind === 'fn') {
        mf.write(val + '\\left(\\right)');
        mf.keystroke('Left');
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
        if (val === 'Tab') { jumpToNextField(inp, true); }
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
      } else if (kind === 'fn') {
        insertText(String(val).replace(/^\\/, '') + '(');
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
  // ChildList-only global observer (0 attribute wakeups on .mq-blink / animations!)
  const mqMo = new MutationObserver((muts) => {
    let removed = false;
    for (const m of muts) {
      if (m.removedNodes.length) removed = true;
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.classList?.contains('mq-editable-field')) {
          syncMqInputMode(n);
        } else if (n.classList?.contains('mq-textarea') || n.tagName === 'TEXTAREA') {
          const parentMq = n.closest?.('.mq-editable-field');
          if (parentMq) syncMqInputMode(parentMq);
        } else if (n.firstElementChild && n.querySelector('.mq-editable-field')) {
          syncMqInputMode(n);
        }
      }
    }
    if (removed) {
      if (activeMqField && !activeMqField.isConnected) {
        activeMqField = null;
        notifyNativeMathFocus(false, false, false);
      } else if (activePlainInput && !activePlainInput.isConnected) {
        activePlainInput = null;
        notifyNativeMathFocus(false, false, false);
      }
    }
  });
  const startMqMo = () => {
    if (document.body) mqMo.observe(document.body, { childList: true, subtree: true });
  };
  if (document.body) startMqMo();
  else document.addEventListener('DOMContentLoaded', startMqMo, { once: true });
})();
