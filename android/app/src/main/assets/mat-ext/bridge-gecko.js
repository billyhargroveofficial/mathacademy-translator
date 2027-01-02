'use strict';
(() => {
  if (window.__matBridge) return;
  window.__matBridge = true;
  window.__matAndroidInk = true;
  window.__matLowNet = (() => {
    try {
      const saved = localStorage.getItem('mat-low-net');
      return saved === null ? true : saved === '1';
    } catch {
      return true;
    }
  })();

  const nativeBrowser = globalThis.browser;
  const nativeRuntime = nativeBrowser && nativeBrowser.runtime;
  if (!nativeRuntime || typeof nativeRuntime.connectNative !== 'function') return;

  // Ensure html.mat-android and mat-low-net are ALWAYS applied at document_start
  function markAndroidRoot() {
    if (document.documentElement) {
      document.documentElement.classList.add('mat-android');
      document.documentElement.classList.toggle('mat-low-net', !!window.__matLowNet);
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

  window.__matDomReady = document.readyState !== 'loading';
  if (!window.__matDomReady) {
    document.addEventListener('DOMContentLoaded', () => {
      window.__matDomReady = true;
    }, { once: true });
  }

  const bridgeEpoch = Math.random().toString(36).slice(2, 10);
  let nextRid = 1;
  let pageHidden = false;
  let pageUnloading = false;
  let mqUseSystemIme = (() => {
    try { return localStorage.getItem('mat-sys-ime') === '1'; } catch { return false; }
  })();
  const IS_MA_HOST = /(^|\.)mathacademy\.com$/i.test(location.hostname);

  // Per-document 128-bit nonce handshake with MAIN-world mq-page.js (Contract C6)
  const NONCE_RE = /^[0-9a-f]{32}$/;
  function genNonceHex() {
    const buf = new Uint8Array(16);
    crypto.getRandomValues(buf);
    let hex = '';
    for (let i = 0; i < buf.length; i++) hex += buf[i].toString(16).padStart(2, '0');
    return hex;
  }
  let mqChTok = '';
  if (IS_MA_HOST) {
    try {
      const pageWin = window.wrappedJSObject || window;
      const claimed = pageWin.__matClaimCh;
      if (typeof claimed === 'string' && NONCE_RE.test(claimed)) {
        mqChTok = claimed;
      } else {
        mqChTok = genNonceHex();
        pageWin.__matSeedCh = mqChTok;
      }
    } catch {
      mqChTok = genNonceHex();
    }
  }
  const EVT_MQ_EXEC = mqChTok ? `mat:${mqChTok}:mq-exec` : '';
  const EVT_PREFOCUS = mqChTok ? `mat:${mqChTok}:prefocus` : '';
  const EVT_ROUTE = mqChTok ? `mat:${mqChTok}:route` : '';
  const ATTR_MQ_HANDLED = mqChTok ? `data-mat-mq-${mqChTok}-handled` : '';
  const ATTR_MQ_OK = mqChTok ? `data-mat-mq-${mqChTok}-ok` : '';
  const ATTR_MQ_OUT = mqChTok ? `data-mat-mq-${mqChTok}-out` : '';
  const INK_CACHE_MAX = 40;
  const INK_CACHE_MAX_CHARS = 3000000;
  let inkCacheChars = 0;
  let lastPreFocusVal = null;
  let lastPreFocusAt = 0;
  let activeMqField = null;
  let activePlainInput = null;
  let lastCalcTargetMq = null;
  let lastCalcTargetPlain = null;
  let plainInputDirtyEl = null;
  const inflightRpc = new Map();
  const listeners = [];
  const inkCache = new Map();
  const inkWriteGen = new Map();
  const inkPendingLoads = new Map();
  let pendingXp = null;
  let nativeOutbox = [];
  let inkOutbox = [];
  let bootResolved = false;
  let bootResolveFn = null;
  let lastBootAuto = null;
  let lastBootLang = null;
  const bootPromise = new Promise((r) => { bootResolveFn = r; });

  function inkCacheGet(k) {
    if (!inkCache.has(k)) return undefined;
    const v = inkCache.get(k);
    inkCache.delete(k);
    inkCache.set(k, v);
    return v;
  }

  function trimInkCache(maxEntries = 4, maxChars = 500000) {
    while (inkCache.size > maxEntries || (inkCache.size > 0 && inkCacheChars > maxChars)) {
      const oldestKey = inkCache.keys().next().value;
      const oldestVal = inkCache.get(oldestKey);
      inkCacheChars -= (typeof oldestVal === 'string' ? oldestVal.length : 0);
      inkCache.delete(oldestKey);
    }
    if (inkCache.size === 0) inkCacheChars = 0;
  }

  function inkCacheSet(k, v) {
    if (!k) return;
    const str = String(v == null ? '' : v);
    if (inkCache.has(k)) {
      const old = inkCache.get(k);
      inkCacheChars -= (typeof old === 'string' ? old.length : 0);
      inkCache.delete(k);
    }
    inkCache.set(k, str);
    inkCacheChars += str.length;
    while (inkCache.size > INK_CACHE_MAX || (inkCache.size > 1 && inkCacheChars > INK_CACHE_MAX_CHARS)) {
      const oldestKey = inkCache.keys().next().value;
      const oldestVal = inkCache.get(oldestKey);
      inkCacheChars -= (typeof oldestVal === 'string' ? oldestVal.length : 0);
      inkCache.delete(oldestKey);
    }
  }

  function getActiveQuizQuestionSuffix() {
    try {
      const qs = document.querySelectorAll('#questions > div.question');
      if (qs.length <= 1) return '';
      let visibleCount = 0;
      let visibleQ = null;
      let visibleIdx = -1;
      for (let i = 0; i < qs.length; i++) {
        const q = qs[i];
        if (!q.hidden && q.style.display !== 'none' && getComputedStyle(q).display !== 'none') {
          visibleCount++;
          visibleQ = q;
          visibleIdx = i;
          if (visibleCount > 1) return '';
        }
      }
      if (visibleCount === 1 && visibleQ) {
        return '::q=' + (visibleQ.id ? visibleQ.id : String(visibleIdx));
      }
    } catch {}
    return '';
  }

  function currentInkKey() {
    return location.host + location.pathname + (location.search || '') + getActiveQuizQuestionSuffix();
  }

  // === Persistent Port 1: matNative (boot, RPCs, UI state, MathPad, captureCrop) ===
  let nativePort = null;
  let nativeReconnectAttempts = 0;
  let nativeReconnectTimer = 0;
  let lastNativeOnDemandAt = 0;

  function postNative(obj) {
    if (!obj) return false;
    if (nativePort) {
      try {
        nativePort.postMessage(obj);
        return true;
      } catch (e) {
        if (e && e.name === 'DataCloneError') return false;
      }
    }
    if (obj.kind === 'res' || pageUnloading || (pageHidden && obj.kind === 'rpc')) return false;
    if (obj.kind === 'evt' && obj.name === 'onState') {
      const idx = nativeOutbox.findIndex((it) => it && it.kind === 'evt' && it.name === 'onState');
      if (idx >= 0) {
        nativeOutbox[idx] = obj;
        return false;
      }
    } else if (obj.kind === 'evt' && obj.name === 'savePageInk') {
      const key = obj.data && obj.data.key;
      const idx = nativeOutbox.findIndex((it) => it && it.kind === 'evt' && it.name === 'savePageInk' && it.data && it.data.key === key);
      if (idx >= 0) {
        nativeOutbox[idx] = obj;
        return false;
      }
    }
    if (nativeOutbox.length >= 120) {
      if (obj.kind === 'evt' && obj.name === 'savePageInk') {
        const evictIdx = nativeOutbox.findIndex((it) => !it || it.kind !== 'evt' || it.name !== 'savePageInk');
        if (evictIdx >= 0) {
          nativeOutbox.splice(evictIdx, 1);
          nativeOutbox.push(obj);
        } else {
          nativeOutbox.shift();
          nativeOutbox.push(obj);
        }
      }
      return false;
    }
    nativeOutbox.push(obj);
    return false;
  }

  function flushNativeOutbox() {
    if (!nativePort || !nativeOutbox.length) return;
    const p = nativePort;
    const q = nativeOutbox;
    nativeOutbox = [];
    for (let i = 0; i < q.length; i++) {
      if (nativePort !== p) {
        const rest = q.slice(i).filter((it) => it && it.kind !== 'res');
        nativeOutbox = rest.concat(nativeOutbox);
        break;
      }
      try {
        p.postMessage(q[i]);
      } catch {
        if (nativePort !== p) {
          const rest = q.slice(i).filter((it) => it && it.kind !== 'res');
          nativeOutbox = rest.concat(nativeOutbox);
          break;
        }
        // Port reference is still non-null (e.g. non-cloneable poison item): drop q[i] and continue
      }
    }
  }

  // === Persistent Port 2: matInk (dedicated low-latency 144Hz stylus lane) ===
  let inkPort = null;
  let inkReconnectAttempts = 0;
  let inkReconnectTimer = 0;
  let lastInkOnDemandAt = 0;

  function postInk(obj) {
    if (!obj) return false;
    if (inkPort) {
      try {
        inkPort.postMessage(obj);
        return true;
      } catch (e) {
        if (e && e.name === 'DataCloneError') return false;
      }
    }
    if (obj.op === 'reply') return false;
    if (obj.op === 'viewportMetrics' || obj.op === 'drawState') {
      const idx = inkOutbox.findIndex((it) => it && it.op === obj.op);
      if (idx >= 0) {
        inkOutbox[idx] = obj;
        return false;
      }
    }
    if (inkOutbox.length >= 64) {
      inkOutbox.shift();
    }
    inkOutbox.push(obj);
    return false;
  }

  function flushInkOutbox() {
    if (!inkPort || !inkOutbox.length) return;
    const p = inkPort;
    const q = inkOutbox;
    inkOutbox = [];
    for (let i = 0; i < q.length; i++) {
      if (inkPort !== p) {
        const rest = q.slice(i).filter((it) => it && it.op !== 'reply');
        inkOutbox = rest.concat(inkOutbox);
        break;
      }
      try {
        p.postMessage(q[i]);
      } catch {
        if (inkPort !== p) {
          const rest = q.slice(i).filter((it) => it && it.op !== 'reply');
          inkOutbox = rest.concat(inkOutbox);
          break;
        }
        // Port reference is still non-null (e.g. non-cloneable poison item): drop q[i] and continue
      }
    }
  }

  // === State Push (rAF-coalesced) ===
  let lastStateStr = '';
  let stateRaf = 0;
  function pushStateNow() {
    stateRaf = 0;
    if (!listeners.length) return;
    let reply = null;
    for (const fn of listeners) {
      try { fn({ type: 'state' }, {}, (r) => { reply = r; }); } catch {}
    }
    if (!reply) return;
    const s = JSON.stringify(reply);
    if (s !== lastStateStr) {
      lastStateStr = s;
      postNative({ kind: 'evt', name: 'onState', data: reply });
    }
  }
  function pushState(force = false) {
    if (force) lastStateStr = '';
    if (stateRaf) return;
    stateRaf = requestAnimationFrame(pushStateNow);
  }
  window.__matPushState = pushState;

  function isStructuralQuizProgElem(el) {
    try {
      const qWrap = document.getElementById('questions');
      if (!qWrap || !qWrap.parentElement) return false;
      let sib = qWrap.previousElementSibling;
      while (sib) {
        if (sib.tagName === 'DIV' && sib.children.length >= 3 && sib.contains(el)) {
          const seg = sib.children[1];
          if (seg && seg.tagName === 'DIV' && seg.children.length >= 2) {
            for (let i = 0; i < seg.children.length; i++) {
              const bar = seg.children[i];
              if (bar && bar.tagName === 'DIV' && bar.childElementCount === 0 && (bar.textContent || '').trim() === '') {
                return true;
              }
            }
          }
        }
        sib = sib.previousElementSibling;
      }
    } catch {}
    return false;
  }

  // === Early lightweight hit-test BEFORE draw.js loads ===
  if (!window.__matHitTest) {
    const EARLY_HIT_SEL = 'a[href],button,input,textarea,select,label,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[role="switch"],[role="option"],[role="textbox"],[contenteditable="true"],[contenteditable=""],.mq-editable-field,.mq-textarea,.mq-root-block,.button,.continueButton,.questionWidget-submitButton,.questionWidget-skipButton,.questionWidget-choiceLetterCircle,[id^="stepButton-"],table#buttonBar td#buttons > div,div[data-mat-w="quiz-prog"] > div,table.choicesTable td:first-child > div,table.choicesTable tr,table.questionWidget-choicesTable tr,.selectListFrame,.selectListOptions,.selectListOption,div.selectList > div:first-child,div.mathIcon,[class^="matheditor-toolbar-"],#progressBarPreviousButton,#progressBarNextButton,#exitButton';
    const EARLY_DRAWABLE_SEL = 'mjx-container,.MathJax,.MathJax_SVG,.MathJax_Display,.MathJax_CHTML,.MathJax_Preview,.MJX_Assistive_MathML,svg[aria-labelledby^="MathJax"],svg[data-mat-tex],.katex,.katex-display,math,.graphic,.questionGraphicFrame,.questionGraphic,.exampleGraphic,.lessonGraphic,.explanationGraphic,figure,figcaption,img,canvas,svg,.ltx_figure,.ltx_equation,.ltx_eqn_table,.ltx_Math';
    window.__matHitTest = (u, v) => {
      try {
        if (!document.body) return true;
        const vv = window.visualViewport;
        const vw = vv ? vv.width : (window.innerWidth || 1);
        const vh = vv ? vv.height : (window.innerHeight || 1);
        const ox = vv ? vv.offsetLeft : 0;
        const oy = vv ? vv.offsetTop : 0;
        const lw = document.documentElement.clientWidth || vw;
        const lh = document.documentElement.clientHeight || vh;
        const el = document.elementFromPoint(ox + u * vw, oy + v * vh);
        if (!el || el === document.documentElement || el === document.body) return false;
        const hit = el.closest && el.closest(EARLY_HIT_SEL);
        if (hit) {
          const r = hit.getBoundingClientRect();
          if (r.width * r.height < lw * lh * 0.65) return true;
        }
        if (isStructuralQuizProgElem(el)) return true;
        if (el.closest && el.closest(EARLY_DRAWABLE_SEL)) return false;
        const softHit = el.closest && el.closest('[onclick],[tabindex]:not([tabindex="-1"])');
        if (softHit) {
          const r = softHit.getBoundingClientRect();
          if (r.width * r.height < lw * lh * 0.5) return true;
        }
        const cur = getComputedStyle(el).cursor;
        if (cur === 'pointer') {
          const r = el.getBoundingClientRect();
          return r.width * r.height < lw * lh * 0.5;
        }
        return false;
      } catch {
        return true;
      }
    };
  }

  // === Viewport scaling (<meta name="viewport">) ===
  let scaleReleaseTimer = 0;
  let pendingScaleArgs = null;
  let lastScaleArgs = null;
  let lastAppliedScaleKey = '';
  function applyScaleToHead(scalePercent, webViewDpWidth) {
    const pct = Math.max(55, Math.min(140, Math.round(Number(scalePercent) || 95)));
    const dpW = Math.max(360, Number(webViewDpWidth) || window.screen.width || 1280);
    lastScaleArgs = [pct, dpW];
    const head = document.head;
    if (!head) {
      pendingScaleArgs = [pct, dpW];
      return;
    }
    pendingScaleArgs = null;
    const s = Math.round(pct) / 100;
    const vw = Math.max(480, Math.round(dpW / s));
    const scaleKey = `${pct}:${vw}`;
    const existingMetas = document.querySelectorAll('meta[name="viewport" i]');
    if (
      scaleKey === lastAppliedScaleKey
      && existingMetas.length === 1
      && existingMetas[0].parentNode === head
      && existingMetas[0] === head.lastElementChild
      && (existingMetas[0].getAttribute('content') || '').startsWith(`width=${vw},`)
    ) {
      return;
    }
    lastAppliedScaleKey = scaleKey;

    const metas = Array.from(existingMetas);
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
      if (!meta.isConnected) return;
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
    applyScaleToHead(scalePercent, webViewDpWidth);
  };

  // Apply cached viewport scale synchronously at document_start to eliminate post-FCP reflow
  try {
    const savedScale = Number(localStorage.getItem('mat-scale'));
    const savedDpW = Number(localStorage.getItem('mat-dpw'));
    if (Number.isFinite(savedScale) && savedScale >= 55 && savedScale <= 140) {
      const dpw = (Number.isFinite(savedDpW) && savedDpW >= 360) ? savedDpW : (window.screen.width || 1280);
      applyScaleToHead(savedScale, dpw);
    }
  } catch {}

  // === Per-session text zoom (independent of Gemini portal!) ===
  let lastTextZoomPct = 100;
  let appliedTextZoomPct = 100;
  let pendingTextZoom = false;
  function applyTextZoom(pct) {
    const n = Math.max(70, Math.min(160, Math.round(Number(pct) || 100)));
    lastTextZoomPct = n;
    const targetParent = document.head || document.documentElement;
    if (!targetParent) {
      pendingTextZoom = true;
      return;
    }
    pendingTextZoom = false;
    const existing = document.getElementById('mat-android-text-zoom');
    if (n === 100) {
      if (existing) existing.remove();
      if (appliedTextZoomPct !== 100) {
        appliedTextZoomPct = 100;
        window.__matDraw?.pushMetrics?.(true);
      }
      return;
    }
    if (n === appliedTextZoomPct && existing && existing.isConnected) return;
    let s = existing;
    if (!s) {
      s = document.createElement('style');
      s.id = 'mat-android-text-zoom';
      targetParent.appendChild(s);
    }
    s.textContent = `html { font-size: ${n}% !important; }`;
    appliedTextZoomPct = n;
    window.__matDraw?.pushMetrics?.(true);
  }
  window.__matSetTextZoom = applyTextZoom;

  let hmo = null;
  function flushHeadPending() {
    if (document.head && pendingScaleArgs) applyScaleToHead(pendingScaleArgs[0], pendingScaleArgs[1]);
    if ((document.head || document.documentElement) && pendingTextZoom) applyTextZoom(lastTextZoomPct);
  }
  if (!document.head) {
    hmo = new MutationObserver(() => {
      if (document.head) {
        hmo.disconnect();
        hmo = null;
        flushHeadPending();
      }
    });
    hmo.observe(document, { childList: true, subtree: true });
  }
  document.addEventListener('DOMContentLoaded', () => {
    if (hmo) {
      hmo.disconnect();
      hmo = null;
    }
    flushHeadPending();
    if (document.head && lastScaleArgs) {
      applyScaleToHead(lastScaleArgs[0], lastScaleArgs[1]);
    }
  }, { once: true });

  // === Capture Crop for 1-Tap Gemini Screenshot ===
  const HUD_SELECTORS = '#mat-draw-ui, #mat-calc-ui, #mat-cheat-ui, #mat-badge, #mat-err-pill, [data-mat-toast], #mat-winter-fg, #mat-nav, #mat-nav-btn, #mat-toc-btn, html.mat-toc-open nav.ltx_page_navbar';
  const FIXED_HEADER_SELECTORS = '#wrap > div#header, div#header[data-mat-w="lesson-header"], #topBarContainer, [data-mat-w="topbar-bg"], #wrap > div:first-child:not(#header):not(#stepsFrame):not(#content)';
  let lastRestoredCropGen = 0;
  let activeCropToken = 0;
  let activeCropGen = 0;
  let hudAutoRestoreTimer = 0;
  function restoreCaptureHud(gen = 0) {
    if (gen > 0 && gen < activeCropGen) return;
    if (gen > lastRestoredCropGen) lastRestoredCropGen = gen;
    activeCropToken++;
    clearTimeout(hudAutoRestoreTimer);
    hudAutoRestoreTimer = 0;
    document.querySelectorAll('[data-mat-prev-vis]').forEach((el) => {
      el.style.visibility = el.dataset.matPrevVis;
      delete el.dataset.matPrevVis;
    });
  }
  function prepareCaptureCrop(cid, gen = 0) {
    if (gen > 0 && gen <= lastRestoredCropGen) {
      postNative({ kind: 'res', cid, ok: false, reason: 'canceled' });
      return;
    }
    const token = ++activeCropToken;
    if (gen > activeCropGen) activeCropGen = gen;
    const vv = window.visualViewport;
    const vw = (vv ? vv.width : window.innerWidth) || 1;
    const vh = (vv ? vv.height : window.innerHeight) || 1;
    const ox = vv ? vv.offsetLeft : 0;
    const oy = vv ? vv.offsetTop : 0;
    const vpCenterY = oy + vh * 0.5;
    const overlapsViewportY = (node) => {
      if (!node || !node.getBoundingClientRect) return false;
      const nr = node.getBoundingClientRect();
      return nr.height > 0 && nr.bottom > oy && nr.top < oy + vh;
    };
    const hasUnansweredMc = (el) => {
      const choices = el.querySelectorAll('.questionWidget-choiceLetterCircle, table.choicesTable td:first-child > div');
      if (!choices.length) return false;
      const graded = el.querySelector('.questionWidget-choiceLetterCircle.correct, .questionWidget-choiceLetterCircle.incorrect, [data-mat-w-choice="correct"], [data-mat-w-choice="incorrect"]');
      if (graded) return false;
      const res = el.querySelector('.questionWidget-result');
      if (res && isElementVisible(res) && (res.textContent || '').trim().length > 0) return false;
      return Array.from(choices).some((c) => isElementVisible(c) && overlapsViewportY(c));
    };

    // Score visible candidates: prefer active/unanswered question or step over scrolled-up completed steps
    let best = null;
    const sels = ['#questions div.question', '#stepsFrame div.step', 'div.question', 'div.step', 'div.questionWidget', '#stepsFrame', '#content'];
    const ae = document.activeElement;
    for (const sel of sels) {
      const list = Array.from(document.querySelectorAll(sel));
      let bestScore = -Infinity;
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.05) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 100 || r.height < 40) continue;
        const visTop = Math.max(r.top, oy);
        const visBot = Math.min(r.bottom, oy + vh);
        const visW = Math.min(r.right, ox + vw) - Math.max(r.left, ox);
        const visH = visBot - visTop;
        if (visW < 60 || visH < 40) continue;
        const enoughVisible = visH >= Math.min(160, r.height * 0.5);
        const isFocused = !!(enoughVisible && ae && ae !== document.body && el.contains(ae) && overlapsViewportY(ae));
        const hasActiveInput = enoughVisible && (
          Array.from(el.querySelectorAll('.mq-editable-field')).some((f) => isFocusableMqField(f) && overlapsViewportY(f)) ||
          Array.from(el.querySelectorAll('input, textarea')).some(
            (inp) => !inp.disabled && !inp.readOnly && isQuestionPlainInput(inp) && isElementVisible(inp) && overlapsViewportY(inp)
          ) ||
          hasUnansweredMc(el)
        );
        const hasPendingSubmit = enoughVisible && Array.from(el.querySelectorAll('.questionWidget-submitButton')).some(
          (b) => !b.classList.contains('questionWidget-skipButton') && isElementVisible(b) && !isSubmitBtnDisabled(b) && overlapsViewportY(b)
        );
        const isActive = isFocused || hasActiveInput || hasPendingSubmit;
        const visFrac = Math.min(1, visH / Math.max(1, Math.min(r.height, vh)));
        const centerDist = Math.abs((visTop + visBot) * 0.5 - vpCenterY);
        const score = visH + visFrac * 120 - centerDist * 0.25 + (isFocused ? 300 : 0) + (isActive ? 160 : 0) + Math.min(i * 6, 48);
        if (score >= bestScore) {
          bestScore = score;
          best = el;
        }
      }
      if (best) break;
    }

    if (best) {
      const outer = best.closest && best.closest('div.question, div.step');
      if (outer && outer !== best) {
        const ocs = getComputedStyle(outer);
        if (ocs.display !== 'none' && ocs.visibility !== 'hidden' && parseFloat(ocs.opacity) > 0.05) {
          best = outer;
        }
      }
    }

    let x1 = ox, y1 = oy, x2 = ox + vw, y2 = oy + vh;
    if (best) {
      const r = best.getBoundingClientRect();
      let bx1 = r.left, by1 = r.top, bx2 = r.right, by2 = r.bottom;
      const desc = best.querySelectorAll('mjx-container, .MathJax, .katex, .katex-display, figure, .questionGraphicFrame, svg, img, canvas, table, .mq-editable-field');
      for (let i = 0; i < desc.length; i++) {
        const d = desc[i];
        if (d.closest && d.closest(HUD_SELECTORS)) continue;
        const dcs = getComputedStyle(d);
        if (dcs.display === 'none' || dcs.visibility === 'hidden' || parseFloat(dcs.opacity) <= 0.05) continue;
        const dr = d.getBoundingClientRect();
        if (dr.width <= 1 || dr.height <= 1) continue;
        if (dr.bottom < oy || dr.top > oy + vh || dr.right < ox || dr.left > ox + vw) continue;
        if (dr.left < bx1) bx1 = dr.left;
        if (dr.top < by1) by1 = dr.top;
        if (dr.right > bx2) bx2 = dr.right;
        if (dr.bottom > by2) by2 = dr.bottom;
      }
      x1 = Math.max(ox, bx1 - 18);
      y1 = Math.max(oy, by1 - 16);
      x2 = Math.min(ox + vw, bx2 + 18);
      y2 = Math.min(oy + vh, by2 + 18);

      let inkMaxBottom = oy + vh;
      const blockSibSel = best.matches && best.matches('div.question')
        ? 'div.question'
        : (best.matches && best.matches('div.step') ? 'div.step' : 'div.step, div.question');
      let sib = best.nextElementSibling;
      while (sib) {
        if (sib.matches && sib.matches(blockSibSel)) {
          const scs = getComputedStyle(sib);
          if (scs.display !== 'none' && scs.visibility !== 'hidden' && parseFloat(scs.opacity) > 0.05) {
            const sr = sib.getBoundingClientRect();
            if (sr.height > 8 && sr.top > by1) {
              inkMaxBottom = Math.max(y2, Math.min(inkMaxBottom, sr.top));
              break;
            }
          }
        }
        sib = sib.nextElementSibling;
      }

      const baseTop = y1;
      let inkBottom = y2;
      const visibleStrokeRects = [];
      const paths = document.querySelectorAll('#mat-draw-pen-layer path, #mat-draw-hl-layer path');
      for (let i = 0; i < paths.length; i++) {
        const pr = paths[i].getBoundingClientRect();
        if (pr.width <= 0 && pr.height <= 0) continue;
        if (pr.bottom < oy || pr.top > oy + vh || pr.right < ox || pr.left > ox + vw) continue;
        visibleStrokeRects.push(pr);
      }
      visibleStrokeRects.sort((a, b) => a.top - b.top);
      for (let i = 0; i < visibleStrokeRects.length; i++) {
        const pr = visibleStrokeRects[i];
        if (pr.bottom < baseTop - 160) continue;
        if (pr.top > inkMaxBottom) break;
        if (pr.top > inkBottom + 220) break;
        x1 = Math.max(ox, Math.min(x1, pr.left - 20));
        y1 = Math.max(oy, Math.min(y1, pr.top - 20));
        x2 = Math.min(ox + vw, Math.max(x2, pr.right + 20));
        const clampedBot = Math.min(inkMaxBottom, Math.min(oy + vh, pr.bottom + 20));
        if (clampedBot > y2) y2 = clampedBot;
        if (pr.bottom > inkBottom) inkBottom = Math.min(inkMaxBottom, pr.bottom);
      }
      if (x2 - x1 < 40 || y2 - y1 < 40) {
        x1 = ox; y1 = oy; x2 = ox + vw; y2 = oy + vh;
      }
    }

    const hideEls = new Set(document.querySelectorAll(HUD_SELECTORS));
    document.querySelectorAll(FIXED_HEADER_SELECTORS).forEach((hdr) => {
      const hcs = getComputedStyle(hdr);
      if (hcs.display === 'none' || hcs.visibility === 'hidden') return;
      if (hcs.position === 'fixed' || hcs.position === 'sticky') {
        const hr = hdr.getBoundingClientRect();
        if (hr.height > 0 && y1 < hr.bottom && y2 > hr.top) {
          hideEls.add(hdr);
        }
      }
    });
    hideEls.forEach((el) => {
      if (!('matPrevVis' in el.dataset)) {
        el.dataset.matPrevVis = el.style.visibility || '';
        el.style.visibility = 'hidden';
      }
    });
    clearTimeout(hudAutoRestoreTimer);
    hudAutoRestoreTimer = setTimeout(() => {
      if (token === activeCropToken) restoreCaptureHud(gen);
    }, 8000);

    const nx = Math.max(0, Math.min(0.95, (x1 - ox) / vw));
    const ny = Math.max(0, Math.min(0.95, (y1 - oy) / vh));
    const nw = Math.max(0.05, Math.min(1 - nx, (x2 - x1) / vw));
    const nh = Math.max(0.05, Math.min(1 - ny, (y2 - y1) / vh));

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (token !== activeCropToken || (gen > 0 && gen <= lastRestoredCropGen)) {
          postNative({ kind: 'res', cid, ok: false, reason: 'canceled' });
          return;
        }
        postNative({ kind: 'res', cid, ok: true, x: nx, y: ny, w: nw, h: nh });
      });
    });
  }

  // === XP sync on cheat ready ===
  function syncXpIfReady() {
    if (!pendingXp || !window.__matCheat) return;
    const p = pendingXp;
    pendingXp = null;
    if (p.hasXp && window.__matCheat.syncXpFromNative) {
      window.__matCheat.syncXpFromNative(p.xpCount, p.xpGoal);
    } else if (window.__matCheat.getXp) {
      const x = window.__matCheat.getXp();
      postNative({ kind: 'evt', name: 'onXpChanged', data: { count: x.count, goal: x.goal } });
    }
  }
  window.addEventListener('mat-cheat-ready', syncXpIfReady);

  // === window.MatNative Shim (100% compatible with dark.js, draw.js, cheat.js, calc.js) ===
  window.MatNative = {
    onState(jsonStr) {
      let data = {};
      try { data = JSON.parse(jsonStr); } catch {}
      postNative({ kind: 'evt', name: 'onState', data });
    },
    onDrawState(jsonStr) {
      let data = {};
      try { data = JSON.parse(jsonStr); } catch {}
      postInk({ op: 'drawState', data });
    },
    onViewportMetrics(jsonStr) {
      let data = {};
      try { data = JSON.parse(jsonStr); } catch {}
      postInk({ op: 'viewportMetrics', data });
    },
    onDarkChanged(dark) {
      postNative({ kind: 'evt', name: 'onDarkChanged', data: { dark: !!dark } });
    },
    onXpChanged(count, goal) {
      postNative({ kind: 'evt', name: 'onXpChanged', data: { count: Number(count) || 0, goal: Number(goal) || 0 } });
    },
    copyToClipboard(text) {
      return postNative({ kind: 'evt', name: 'copyToClipboard', data: { text: String(text || '') } });
    },
    onMathPreFocus(mq) {
      postNative({ kind: 'evt', name: 'onMathPreFocus', data: { mq: !!mq } });
    },
    onMathInputFocus(focused, isMq, wantSystemIme) {
      postNative({
        kind: 'evt',
        name: 'onMathInputFocus',
        data: { focused: !!focused, isMq: !!isMq, wantSystemIme: !!wantSystemIme },
      });
    },
    hasPageInkCached(key) {
      return inkCache.has(String(key || ''));
    },
    savePageInk(key, json) {
      const k = String(key || '');
      const v = String(json || '');
      if (k) {
        inkWriteGen.set(k, (inkWriteGen.get(k) || 0) + 1);
        inkCacheSet(k, v);
      }
      if (!nativePort) maybeReconnectNativeOnDemand();
      postNative({ kind: 'evt', name: 'savePageInk', data: { key: k, json: v } });
    },
    loadPageInk(key) {
      const k = String(key || '');
      if (!k) return '';
      if (inkCache.has(k)) return inkCacheGet(k) || '';
      if (inkPendingLoads.has(k)) return inkPendingLoads.get(k);
      const genAtStart = inkWriteGen.get(k) || 0;
      const p = compatRuntime._sendRpc({ type: 'loadPageInk', key: k }, 5000)
        .then((res) => {
          if ((inkWriteGen.get(k) || 0) !== genAtStart) {
            return inkCache.has(k) ? (inkCacheGet(k) ?? null) : null;
          }
          const raw = (res && typeof res.raw === 'string') ? res.raw : '';
          inkCacheSet(k, raw);
          return raw;
        })
        .catch(() => {
          if ((inkWriteGen.get(k) || 0) !== genAtStart && inkCache.has(k)) {
            return inkCacheGet(k) ?? null;
          }
          return null;
        })
        .finally(() => {
          if (inkPendingLoads.get(k) === p) inkPendingLoads.delete(k);
        });
      inkPendingLoads.set(k, p);
      return p;
    },
  };

  // === Compat browser.runtime / chrome.runtime (NO .storage -> content.js uses Kotlin SQLite cache!) ===
  const compatRuntime = {
    id: nativeRuntime.id,
    getURL(p) {
      return nativeRuntime.getURL(p);
    },
    sendMessage(msg) {
      if (msg && msg.type === 'settings') {
        if (window.__matInitSettings) {
          const s = window.__matInitSettings;
          delete window.__matInitSettings;
          return Promise.resolve(s);
        }
        if (!bootResolved) {
          return Promise.race([
            bootPromise.then(() => {
              if (window.__matInitSettings) {
                const s = window.__matInitSettings;
                delete window.__matInitSettings;
                return s;
              }
              return null;
            }),
            new Promise((r) => setTimeout(() => r(null), 1200)),
          ]).then((s) => s || compatRuntime._sendRpc(msg));
        }
      }
      return compatRuntime._sendRpc(msg);
    },
    _sendRpc(msg, timeoutMs) {
      const effectiveTimeout = typeof timeoutMs === 'number'
        ? timeoutMs
        : ((msg && (msg.type === 'translate' || msg.type === 'explain')) ? 108000 : 100000);
      return new Promise((resolve, reject) => {
        if (!nativePort) maybeReconnectNativeOnDemand();
        const rid = `${bridgeEpoch}:${nextRid++}`;
        const ttl = setTimeout(() => {
          if (inflightRpc.delete(rid)) {
            reject(new Error('MatNative request timeout'));
          }
        }, effectiveTimeout);
        inflightRpc.set(rid, { resolve, reject, ttl });
        const payload = { kind: 'rpc', rid, msg: msg || {} };
        const sent = postNative(payload);
        if (!sent && !nativeOutbox.includes(payload)) {
          clearTimeout(ttl);
          inflightRpc.delete(rid);
          reject(new Error('Native port unavailable'));
        }
      });
    },
    onMessage: {
      addListener(fn) {
        if (typeof fn === 'function' && !listeners.includes(fn)) {
          listeners.push(fn);
          pushState();
        }
      },
      removeListener(fn) {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      },
    },
  };

  const compatApi = Object.freeze({ runtime: compatRuntime });
  try { globalThis.browser = compatApi; } catch {}
  try { globalThis.chrome = compatApi; } catch {}

  // === Cache epoch sync & SPA route fan-out ===
  function wipeHotSessionCache() {
    try {
      const rm = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (k && (k.startsWith('mat-hot:') || k.startsWith('mat-hot-g:'))) rm.push(k);
      }
      for (let i = 0; i < rm.length; i++) sessionStorage.removeItem(rm[i]);
    } catch {}
  }

  function syncCacheEpoch(rawEpoch, forwardToListeners) {
    if (rawEpoch == null || !Number.isFinite(Number(rawEpoch))) return false;
    const nextNum = Number(rawEpoch);
    const nextStr = String(nextNum);
    let prevStr = null;
    try { prevStr = localStorage.getItem('mat-cache-epoch'); } catch {}
    if (prevStr === nextStr) return false;
    wipeHotSessionCache();
    try { localStorage.setItem('mat-cache-epoch', nextStr); } catch {}
    if (forwardToListeners) {
      const clearMsg = { type: 'clearCache', cacheEpoch: nextNum };
      for (const fn of listeners) {
        try { fn(clearMsg, {}, () => {}); } catch (e) { console.warn('[MAT bridge]', e); }
      }
    }
    return true;
  }

  const currentHrefNoHash = () => location.href.split('#')[0];
  let lastNotifiedRouteHref = currentHrefNoHash();
  let routeGen = 0;
  function notifyRouteChange() {
    try { window.__matDraw?.checkRoute?.(); } catch {}
    try { window.__matWinter?.checkRoute?.(); } catch {}
    const href = currentHrefNoHash();
    if (href !== lastNotifiedRouteHref) {
      lastNotifiedRouteHref = href;
      lastCalcTargetMq = null;
      lastCalcTargetPlain = null;
      postNative({ kind: 'evt', name: 'onRouteChanged', data: { href, routeGen: ++routeGen } });
      try { window.__matContent?.onRouteChange?.(); } catch {}
    }
  }
  if (EVT_ROUTE) window.addEventListener(EVT_ROUTE, notifyRouteChange, true);
  window.addEventListener('popstate', notifyRouteChange, { passive: true });

  // === Handle Kotlin commands on matNative ===
  function applyBootConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    try {
      if (typeof cfg.theme === 'string') localStorage.setItem('mat-theme', cfg.theme);
      if (typeof cfg.dark === 'boolean') localStorage.setItem('mat-dark', cfg.dark ? '1' : '0');
      if (typeof cfg.auto === 'boolean') localStorage.setItem('mat-auto', cfg.auto ? '1' : '0');
      if (typeof cfg.lang === 'string') localStorage.setItem('mat-lang', cfg.lang);
      if (typeof cfg.lowNet === 'boolean') localStorage.setItem('mat-low-net', cfg.lowNet ? '1' : '0');
      if (typeof cfg.sysIme === 'boolean') {
        localStorage.setItem('mat-sys-ime', cfg.sysIme ? '1' : '0');
        document.documentElement?.setAttribute('data-mat-sys-ime', cfg.sysIme ? '1' : '0');
      }
    } catch {}

    const wasBootResolved = bootResolved;
    syncCacheEpoch(cfg.cacheEpoch, wasBootResolved);
    if (!wasBootResolved) {
      if (typeof cfg.auto === 'boolean') lastBootAuto = cfg.auto;
      if (typeof cfg.lang === 'string' && cfg.lang) lastBootLang = cfg.lang;
      window.__matInitSettings = {
        ok: true,
        targetLang: cfg.lang || 'русский',
        autoTranslate: !!cfg.auto,
        auto: !!cfg.auto,
        lang: cfg.lang || 'русский',
        hasKey: !!cfg.hasKey,
        lowNet: !!cfg.lowNet,
        site: cfg.site || 'mathacademy',
      };
    } else {
      delete window.__matInitSettings;
    }
    window.__matLowNet = !!cfg.lowNet;
    document.documentElement?.classList.toggle('mat-low-net', !!cfg.lowNet);
    if (!wasBootResolved) {
      bootResolved = true;
      bootResolveFn && bootResolveFn();
    } else {
      const lowNetMsg = { type: 'setLowNet', on: !!cfg.lowNet };
      for (const fn of listeners) {
        try { fn(lowNetMsg, {}, () => {}); } catch (e) { console.warn('[MAT bridge]', e); }
      }
      if (typeof cfg.lang === 'string' && cfg.lang && cfg.lang !== lastBootLang) {
        lastBootLang = cfg.lang;
        const langMsg = { type: 'clearCache', targetLang: cfg.lang };
        for (const fn of listeners) {
          try { fn(langMsg, {}, () => {}); } catch (e) { console.warn('[MAT bridge]', e); }
        }
      }
      if (typeof cfg.auto === 'boolean' && cfg.auto !== lastBootAuto) {
        lastBootAuto = cfg.auto;
        const autoMsg = { type: 'setTranslate', on: cfg.auto };
        for (const fn of listeners) {
          try { fn(autoMsg, {}, () => {}); } catch (e) { console.warn('[MAT bridge]', e); }
        }
      }
    }

    if (typeof cfg.theme === 'string' && window.__matDark?.setTheme) {
      window.__matDark.setTheme(cfg.theme);
    } else if (typeof cfg.dark === 'boolean' && window.__matDark?.set) {
      window.__matDark.set(cfg.dark);
    }

    if (cfg.scale) {
      const sc = Math.max(55, Math.min(140, Math.round(Number(cfg.scale) || 95)));
      const dpw = Math.max(360, Math.round(Number(cfg.dpW) || window.screen.width || 1280));
      try {
        localStorage.setItem('mat-scale', String(sc));
        localStorage.setItem('mat-dpw', String(dpw));
      } catch {}
      applyScaleToHead(sc, dpw);
    }
    if (typeof cfg.textZoom === 'number') applyTextZoom(cfg.textZoom);
    if (typeof cfg.sysIme === 'boolean') {
      mqUseSystemIme = cfg.sysIme;
      if (IS_MA_HOST) syncMqInputMode(document);
    }
    if (typeof cfg.inkKey === 'string' && typeof cfg.inkDraft === 'string') {
      const k = cfg.inkKey;
      if (k && !(inkWriteGen.get(k) > 0)) {
        inkCacheSet(k, cfg.inkDraft);
        if (window.__matDraw?.applyDraft) {
          try { window.__matDraw.applyDraft(k, cfg.inkDraft || '[]'); } catch {}
        }
      }
    }
    pendingXp = { hasXp: !!cfg.hasXp, xpCount: Number(cfg.xpCount) || 0, xpGoal: Number(cfg.xpGoal) || 0 };
    syncXpIfReady();
    pushState(true);
  }

  function handleNativeMessage(m) {
    if (!m || typeof m !== 'object') return;
    if (m.kind === 'bootRes') {
      activeCropGen = 0;
      lastRestoredCropGen = 0;
      applyBootConfig(m);
      return;
    }
    if (m.kind === 'rpcRes') {
      const cb = inflightRpc.get(m.rid);
      if (!cb) return;
      inflightRpc.delete(m.rid);
      clearTimeout(cb.ttl);
      if (!m.ok) {
        cb.reject(new Error(m.error || 'Native RPC error'));
        return;
      }
      cb.resolve(m.data);
      return;
    }
    if (m.kind !== 'cmd') return;
    const cmd = m.cmd;
    const cid = m.cid || '';
    if (cmd === 'setTheme') {
      try { localStorage.setItem('mat-theme', String(m.theme || '')); } catch {}
      window.__matDark?.setTheme?.(m.theme);
    } else if (cmd === 'setScale') {
      const sc = Math.max(55, Math.min(140, Math.round(Number(m.scale) || 95)));
      const dpw = Math.max(360, Math.round(Number(m.dpW) || window.screen.width || 1280));
      try {
        localStorage.setItem('mat-scale', String(sc));
        localStorage.setItem('mat-dpw', String(dpw));
      } catch {}
      applyScaleToHead(sc, dpw);
    } else if (cmd === 'setTextZoom') {
      applyTextZoom(m.pct);
    } else if (cmd === 'dispatch') {
      const msg = m.msg || {};
      if (msg.type === 'setTranslate') {
        if (typeof msg.on === 'boolean') lastBootAuto = msg.on;
        try { localStorage.setItem('mat-auto', msg.on ? '1' : '0'); } catch {}
      } else if (msg.type === 'setLowNet') {
        window.__matLowNet = !!msg.on;
        try { localStorage.setItem('mat-low-net', msg.on ? '1' : '0'); } catch {}
        document.documentElement?.classList.toggle('mat-low-net', !!msg.on);
      } else if (msg.type === 'clearCache') {
        wipeHotSessionCache();
        if (typeof msg.targetLang === 'string' && msg.targetLang) lastBootLang = msg.targetLang;
        if (msg.cacheEpoch != null && Number.isFinite(Number(msg.cacheEpoch))) {
          try { localStorage.setItem('mat-cache-epoch', String(Number(msg.cacheEpoch))); } catch {}
        }
      }
      let reply = null;
      for (const fn of listeners) {
        try { fn(msg, {}, (r) => { reply = r; }); } catch (e) { console.warn('[MAT bridge]', e); }
      }
      pushState();
      if (cid) postNative({ kind: 'res', cid, ok: true, data: reply || {} });
    } else if (cmd === 'mathAction') {
      window.__matMqAction?.(m.op, m.value == null ? '' : String(m.value));
    } else if (cmd === 'mathSetSystemIme') {
      window.__matMqSetSystemIme?.(!!m.useSys);
      if (cid) postNative({ kind: 'res', cid, ok: true });
    } else if (cmd === 'mathEnsureVisible') {
      window.__matMqEnsureVisible?.();
    } else if (cmd === 'captureCrop') {
      if (m.op === 'prepare') {
        prepareCaptureCrop(cid, Number(m.gen) || 0);
      } else {
        restoreCaptureHud(Number(m.gen) || 0);
      }
    } else if (cmd === 'checkRoute') {
      notifyRouteChange();
    }
  }

  // === Handle Kotlin commands on dedicated matInk port ===
  function handleInkMessage(m) {
    if (!m || typeof m !== 'object') return;
    const op = m.op;
    if (op === 'hitTest') {
      let hit = false;
      try { hit = !!window.__matHitTest?.(Number(m.u) || 0, Number(m.v) || 0); } catch { hit = true; }
      postInk({ op: 'reply', reqId: m.reqId, hit });
    } else if (op === 'commitNativeStroke') {
      const draw = window.__matDraw;
      if (!draw || typeof draw.commitNativeStroke !== 'function') {
        postInk({ op: 'reply', reqId: m.reqId, ok: false, reason: 'draw_not_ready' });
        return;
      }
      const flat = Array.isArray(m.pts) ? m.pts : [];
      const payload = {
        id: m.id,
        epoch: m.epoch,
        tool: m.tool,
        colorId: m.colorId,
        width: m.width,
        ptsFlat: flat,
      };
      let res;
      try {
        res = draw.commitNativeStroke(payload);
      } catch {
        res = { ok: false, reason: 'exception' };
      }
      if (!res || !res.ok) {
        postInk({
          op: 'reply',
          reqId: m.reqId,
          ok: false,
          reason: (res && res.reason) || 'rejected',
          metrics: (res && res.metrics) || null,
        });
        return;
      }
      const replyObj = {
        op: 'reply',
        reqId: m.reqId,
        ok: true,
        duplicate: !!res.duplicate,
        id: m.id,
      };
      if (m.tool === 'highlighter') {
        // 1 rAF ensures Gecko submits the dry SVG display list to WebRender before Kotlin arms addDrawCallback
        requestAnimationFrame(() => postInk(replyObj));
      } else {
        // Pen waits 2 rAFs before Kotlin synchronizes clear with WebRender presentation (zero pen-lift blink)
        requestAnimationFrame(() => requestAnimationFrame(() => postInk(replyObj)));
      }
    } else if (op === 'beginNativeErase') {
      window.__matDraw?.beginNativeErase?.(m.epoch);
    } else if (op === 'eraseNativeSegments') {
      window.__matDraw?.eraseNativeSegments?.(m.segs || [], Number(m.radiusCss) || 14, m.epoch);
    } else if (op === 'eraseNativeTap') {
      window.__matDraw?.eraseNativeTap?.(m.segs || [], Number(m.radiusCss) || 14, m.epoch);
    } else if (op === 'endNativeErase') {
      window.__matDraw?.endNativeErase?.(m.commit !== false, m.epoch);
    } else if (op === 'setTool') {
      const toolSeq = typeof m.toolSeq === 'number' ? m.toolSeq : undefined;
      window.__matDraw?.setTool?.(m.tool, !!m.notify, toolSeq);
      if (m.toast) window.__matDraw?.showToast?.(String(m.toast));
    } else if (op === 'checkRoute') {
      notifyRouteChange();
    } else if (op === 'syncNative') {
      window.__matDraw?.syncNative?.();
    } else if (op === 'pushMetrics') {
      window.__matDraw?.pushMetrics?.(!!m.immediate);
    } else if (op === 'trimMemory') {
      trimInkCache(4, 500000);
      try { window.__matDraw?.trimMemory?.(); } catch {}
    }
  }

  function scheduleNativeReconnect() {
    if (pageHidden || pageUnloading || nativePort) return;
    if (nativeReconnectAttempts < 5) {
      const delay = [200, 500, 1100, 2000, 3500][nativeReconnectAttempts++] || 2500;
      clearTimeout(nativeReconnectTimer);
      nativeReconnectTimer = setTimeout(() => {
        nativeReconnectTimer = 0;
        connectNativePort();
      }, delay);
    }
  }

  function maybeReconnectNativeOnDemand() {
    if (nativePort || pageHidden || pageUnloading || nativeReconnectTimer) return;
    const now = performance.now();
    if (now - lastNativeOnDemandAt < 1500) return;
    lastNativeOnDemandAt = now;
    connectNativePort();
  }

  function connectNativePort() {
    if (nativePort || pageHidden || pageUnloading) return;
    clearTimeout(nativeReconnectTimer);
    nativeReconnectTimer = 0;
    let p = null;
    try {
      p = nativeRuntime.connectNative('matNative');
      nativePort = p;
      p.onMessage.addListener((m) => {
        nativeReconnectAttempts = 0;
        handleNativeMessage(m);
      });
      p.onDisconnect.addListener(() => {
        if (nativePort === p) nativePort = null;
        for (const [rid, cb] of inflightRpc.entries()) {
          clearTimeout(cb.ttl);
          cb.reject(new Error('Native port disconnected'));
          inflightRpc.delete(rid);
        }
        // Drop already-rejected RPCs and stale command responses from outbox so reconnect doesn't replay dead calls!
        if (nativeOutbox.length) {
          nativeOutbox = nativeOutbox.filter((item) => item && item.kind !== 'rpc' && item.kind !== 'res');
        }
        scheduleNativeReconnect();
      });
      p.postMessage({ kind: 'boot', url: location.href, inkKey: currentInkKey() });
      flushNativeOutbox();
    } catch {
      if (nativePort === p) nativePort = null;
      if (p) { try { p.disconnect(); } catch {} }
      scheduleNativeReconnect();
    }
  }

  function scheduleInkReconnect() {
    if (pageHidden || pageUnloading || inkPort) return;
    if (inkReconnectAttempts < 5) {
      const delay = [150, 400, 900, 1800, 3000][inkReconnectAttempts++] || 2500;
      clearTimeout(inkReconnectTimer);
      inkReconnectTimer = setTimeout(() => {
        inkReconnectTimer = 0;
        connectInkPort();
      }, delay);
    }
  }

  function maybeReconnectInkOnDemand() {
    if (inkPort || pageHidden || pageUnloading || inkReconnectTimer) return;
    const now = performance.now();
    if (now - lastInkOnDemandAt < 1500) return;
    lastInkOnDemandAt = now;
    connectInkPort();
  }

  function connectInkPort() {
    if (inkPort || pageHidden || pageUnloading) return;
    clearTimeout(inkReconnectTimer);
    inkReconnectTimer = 0;
    let p = null;
    try {
      p = nativeRuntime.connectNative('matInk');
      inkPort = p;
      p.onMessage.addListener((m) => {
        inkReconnectAttempts = 0;
        handleInkMessage(m);
      });
      p.onDisconnect.addListener(() => {
        if (inkPort === p) inkPort = null;
        if (inkOutbox.length) {
          inkOutbox = inkOutbox.filter((item) => item && item.op !== 'reply');
        }
        scheduleInkReconnect();
      });
      flushInkOutbox();
      window.__matDraw?.syncNative?.();
    } catch {
      if (inkPort === p) inkPort = null;
      if (p) { try { p.disconnect(); } catch {} }
      scheduleInkReconnect();
    }
  }

  connectNativePort();
  connectInkPort();

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !pageHidden && !pageUnloading) {
      maybeReconnectNativeOnDemand();
      maybeReconnectInkOnDemand();
    }
  }, { passive: true });

  window.addEventListener('pagehide', (e) => {
    restoreCaptureHud();
    pageHidden = true;
    pageUnloading = !(e && e.persisted);
    clearTimeout(nativeReconnectTimer);
    nativeReconnectTimer = 0;
    clearTimeout(inkReconnectTimer);
    inkReconnectTimer = 0;
    // Flush dirty ink draft while ports are still open (bridge-gecko registers at document_start before draw.js)
    try { window.__matDraw?.flushDraft?.(); } catch {}
    for (const [rid, cb] of inflightRpc.entries()) {
      clearTimeout(cb.ttl);
      cb.reject(new Error('Native port disconnected'));
      inflightRpc.delete(rid);
    }
    if (nativeOutbox.length) {
      nativeOutbox = nativeOutbox.filter((item) => item && item.kind !== 'rpc' && item.kind !== 'res');
    }
    if (inkOutbox.length) {
      inkOutbox = inkOutbox.filter((item) => item && item.op !== 'reply');
    }
    inkPendingLoads.clear();
    if (nativePort) {
      const p = nativePort;
      nativePort = null;
      try { p.disconnect(); } catch {}
    }
    if (inkPort) {
      const p = inkPort;
      inkPort = null;
      try { p.disconnect(); } catch {}
    }
  });
  window.addEventListener('pageshow', (e) => {
    pageHidden = false;
    pageUnloading = false;
    nativeReconnectAttempts = 0;
    inkReconnectAttempts = 0;
    lastNativeOnDemandAt = 0;
    lastInkOnDemandAt = 0;
    lastPreFocusVal = null;
    if (!nativePort) connectNativePort();
    if (!inkPort) connectInkPort();
    if (e && e.persisted) {
      restoreCaptureHud();
      activeCropGen = 0;
      lastRestoredCropGen = 0;
      activeMqField = null;
      activePlainInput = null;
      lastCalcTargetMq = null;
      lastCalcTargetPlain = null;
      if (IS_MA_HOST) notifyNativeMathFocus(false, false, false);
      try { window.__matContent?.onRouteChange?.(); } catch {}
      pushState(true);
      window.__matDraw?.syncNative?.();
    } else {
      pushState(false);
    }
  }, { passive: true });

  // === Shared DOM visibility & input predicates (also used by prepareCaptureCrop) ===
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

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none' || parseFloat(cs.opacity) <= 0.05) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 8 && r.height > 8;
  }

  function isFocusableMqField(el) {
    if (!el || !el.classList || !el.classList.contains('mq-editable-field')) return false;
    if (isIgnoredInput(el) || el.getAttribute('aria-disabled') === 'true' || el.closest('[inert]')) return false;
    const ta = el.querySelector('.mq-textarea textarea');
    if (ta && (ta.disabled || ta.readOnly || ta.tabIndex < 0)) return false;
    return isElementVisible(el);
  }

  function isSubmitBtnDisabled(btn) {
    if (!btn) return true;
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.getAttribute('data-mat-w-dis') === '1') return true;
    const cl = btn.classList;
    if (cl.contains('c110') || cl.contains('c281') || cl.contains('c287') || cl.contains('disabled') || cl.contains('processing')) return true;
    try {
      const cur = getComputedStyle(btn).cursor;
      if (cur === 'not-allowed' || (btn.tagName !== 'BUTTON' && btn.tagName !== 'INPUT' && cur === 'default')) return true;
    } catch {}
    if (!cl.contains('enabledButton')) {
      const m = (btn.style.backgroundColor || '').match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
      if (m) {
        const r = +m[1], g = +m[2], b = +m[3];
        if (r > 180 && g > 180 && b > 180 && Math.abs(r - b) < 15) return true;
      }
    }
    return false;
  }

  let syncMqInputMode = () => {};
  let notifyNativeMathFocus = () => {};

  // === Native Android MathQuill Keypad & Tab/Cursor Bridge (MathAcademy-only, via MAIN-world mq-page.js) ===
  if (IS_MA_HOST) {
    let togglingIme = false;
    let blurNotifyTimer = 0;
    let ancestorVisMo = null;
    let visCheckRaf = 0;
    let focusinSeq = 0;
    let lastEnterSubmitAt = 0;

    const FINITE_NUM_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
    const PARTIAL_NUM_RE = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d*)?|\.)?$/;
    const DROPDOWN_PLACEHOLDER_RE = /^(?:select(?:\s+an?\s+(?:option|answer|choice))?(?:\.{0,3}|…)?|choose(?:\s+one)?(?:\.{0,3}|…)?|выб(?:ерите|рать)(?:\s+(?:один|одно|вариант|ответ|значение|опцию|элемент)(?:\s+(?:вариант|ответ))?)?(?:\.{0,3}|…)?|--+|-+|\s*)$/i;
    const QUIZ_SUBMIT_TEXT_RE = /submit|finish|complete|end\s+(?:quiz|test|exam)|отправить|завершить|сдать/i;
    const SKIP_BTN_TEXT_RE = /^(?:skip|i don't know|пропустить|не знаю)(?=$|[\s.,!?:;()\-/])/i;
    const QUIZ_URL_RE = /(?:^|\/)(?:quizzes|exams|diagnostics|tests|assessments)\b/i;
    const MQ_UNDO_MAX = 25;
    const mqUndoStacks = new WeakMap();
    const mqUndoLastPushAt = new WeakMap();
    const plainUndoStacks = new WeakMap();
    const plainUndoLastPushAt = new WeakMap();
    let dispatchingSyntheticEnter = false;

    function isQuizPage() {
      return !!(document.getElementById('buttonBar') || document.getElementById('questions') || QUIZ_URL_RE.test(location.pathname));
    }

    function emitPreFocus(val) {
      if (val && !document.querySelector('.mq-editable-field')) return;
      const now = performance.now();
      if (lastPreFocusVal === val && now - lastPreFocusAt < 180) return;
      lastPreFocusVal = val;
      lastPreFocusAt = now;
      window.MatNative.onMathPreFocus(val);
    }

    function flushPlainInputChange(el) {
      const target = el || plainInputDirtyEl;
      if (!target || target !== plainInputDirtyEl) return;
      plainInputDirtyEl = null;
      if (target.isConnected) {
        try { target.dispatchEvent(new Event('change', { bubbles: true })); } catch {}
      }
    }

    if (EVT_PREFOCUS) {
      window.addEventListener(EVT_PREFOCUS, (e) => {
        emitPreFocus(e.detail === '1');
      }, true);
    }

    function applyTaInputMode(ta) {
      if (!ta) return;
      if (mqUseSystemIme) {
        if (ta.getAttribute('inputmode') === 'none') ta.removeAttribute('inputmode');
      } else {
        if (ta.getAttribute('inputmode') !== 'none') ta.setAttribute('inputmode', 'none');
      }
      if (ta.getAttribute('autocomplete') !== 'off') {
        ta.setAttribute('autocomplete', 'off');
        ta.setAttribute('autocorrect', 'off');
        ta.setAttribute('autocapitalize', 'off');
        ta.setAttribute('spellcheck', 'false');
      }
    }

    syncMqInputMode = (root) => {
      const scope = root && root.querySelectorAll ? root : document;
      const tas = scope.querySelectorAll('.mq-editable-field .mq-textarea textarea');
      for (let i = 0; i < tas.length; i++) {
        applyTaInputMode(tas[i]);
      }
    };

    function makeEnterEvent(type) {
      return new KeyboardEvent(type, {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        charCode: type === 'keypress' ? 13 : 0,
        bubbles: true,
        cancelable: true,
      });
    }

    function dispatchEnter(el) {
      if (!el) return false;
      const kd = makeEnterEvent('keydown');
      dispatchingSyntheticEnter = true;
      try {
        el.dispatchEvent(kd);
        el.dispatchEvent(makeEnterEvent('keypress'));
        el.dispatchEvent(makeEnterEvent('keyup'));
      } finally {
        dispatchingSyntheticEnter = false;
      }
      return kd.defaultPrevented;
    }

    // Zero-Xray synchronous MathQuill bridge via MAIN-world mq-page.js (nonce-scoped DOM custom-event bridge)
    function mqExec(field, op, val = '') {
      if (!field || !field.isConnected) {
        return op === 'in-special'
          ? { ok: false, out: '', handled: false, prevLatex: '', latex: '' }
          : { ok: false, out: '' };
      }
      let handled = false;
      let ok = false;
      let out = '';
      if (EVT_MQ_EXEC) {
        field.removeAttribute(ATTR_MQ_HANDLED);
        field.removeAttribute(ATTR_MQ_OK);
        field.removeAttribute(ATTR_MQ_OUT);
        field.dispatchEvent(new CustomEvent(EVT_MQ_EXEC, {
          bubbles: false,
          detail: JSON.stringify({ op, val }),
        }));
        handled = field.getAttribute(ATTR_MQ_HANDLED) === '1';
        ok = field.getAttribute(ATTR_MQ_OK) === '1';
        out = field.getAttribute(ATTR_MQ_OUT) || '';
        field.removeAttribute(ATTR_MQ_HANDLED);
        field.removeAttribute(ATTR_MQ_OK);
        field.removeAttribute(ATTR_MQ_OUT);
      }
      if (handled) {
        if (op === 'in-special') {
          let isHandled = false;
          let prevLatex = '';
          let latex = '';
          try {
            const parsed = JSON.parse(out || '{}');
            isHandled = !!parsed.handled;
            prevLatex = typeof parsed.prevLatex === 'string' ? parsed.prevLatex : '';
            latex = typeof parsed.latex === 'string' ? parsed.latex : '';
          } catch {
            isHandled = out === '1';
          }
          return { ok, out, handled: isHandled, prevLatex, latex };
        }
        return { ok, out };
      }
      // Safe DOM-only fallback if mq-page.js is unavailable
      const ta = field.querySelector('.mq-textarea textarea');
      if (op === 'focus' && ta) {
        try { ta.focus(); return { ok: true, out: '' }; } catch {}
      } else if (op === 'blur' && ta) {
        try { ta.blur(); return { ok: true, out: '' }; } catch {}
      } else if (op === 'enter' && ta) {
        dispatchEnter(ta);
        return { ok: true, out: '' };
      }
      return op === 'in-special'
        ? { ok: false, out: '', handled: false, prevLatex: '', latex: '' }
        : { ok: false, out: '' };
    }

    function pushMqUndoSnapshot(field, latex) {
      if (!field || typeof latex !== 'string') return;
      let stack = mqUndoStacks.get(field);
      if (!stack) {
        stack = [];
        mqUndoStacks.set(field, stack);
      }
      if (stack.length && stack[stack.length - 1] === latex) return;
      stack.push(latex);
      if (stack.length > MQ_UNDO_MAX) stack.splice(0, stack.length - MQ_UNDO_MAX);
      mqUndoLastPushAt.set(field, performance.now());
    }

    function pushMqUndo(field, force = false) {
      if (!field || !field.isConnected) return;
      const now = performance.now();
      if (!force) {
        const last = mqUndoLastPushAt.get(field) || 0;
        if (now - last < 450) return;
      }
      const r = mqExec(field, 'latex');
      if (r.ok) pushMqUndoSnapshot(field, r.out);
    }

    function isStructuralBackspaceContext(field) {
      const curEl = field && field.querySelector('.mq-cursor, .mq-selection');
      if (!curEl || !curEl.closest) return false;
      if (curEl.classList.contains('mq-selection')) return true;
      if (curEl.previousElementSibling && curEl.previousElementSibling.matches && curEl.previousElementSibling.matches('.mq-fraction, .mq-sqrt, .mq-nthroot, .mq-supsub, .mq-matrix, .mq-non-leaf')) {
        return true;
      }
      return !!curEl.closest('.mq-matrix, .mq-matrix-cases, .mq-empty, .mq-fraction, .mq-sqrt-stem, .mq-sup, .mq-sub, .mq-paren');
    }

    function pushPlainUndo(inp, force = false) {
      if (!inp || !inp.isConnected) return;
      const now = performance.now();
      if (!force) {
        const last = plainUndoLastPushAt.get(inp) || 0;
        if (now - last < 450) return;
      }
      const val = String(inp.value || '');
      let stack = plainUndoStacks.get(inp);
      if (!stack) {
        stack = [];
        plainUndoStacks.set(inp, stack);
      }
      if (stack.length && stack[stack.length - 1] === val) return;
      stack.push(val);
      if (stack.length > MQ_UNDO_MAX) stack.splice(0, stack.length - MQ_UNDO_MAX);
      plainUndoLastPushAt.set(inp, now);
    }

    function performPlainUndo(inp) {
      if (!inp || !inp.isConnected) return false;
      const stack = plainUndoStacks.get(inp);
      const curVal = String(inp.value || '');
      if (stack && stack.length) {
        while (stack.length) {
          const prev = stack.pop();
          if (prev !== curVal) {
            inp.value = prev;
            try { inp.setSelectionRange(prev.length, prev.length); } catch {}
            plainUndoLastPushAt.set(inp, 0);
            plainInputDirtyEl = inp;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            return true;
          }
        }
      }
      let ok = false;
      try { ok = document.execCommand('undo', false); } catch {}
      if (ok) plainInputDirtyEl = inp;
      return ok;
    }

    function performMqUndo(field) {
      if (!field || !field.isConnected) return false;
      const stack = mqUndoStacks.get(field);
      if (!stack || !stack.length) return false;
      const curRes = mqExec(field, 'latex');
      const curLatex = curRes.ok ? curRes.out : null;
      while (stack.length) {
        const prev = stack.pop();
        if (prev !== curLatex) {
          const r = mqExec(field, 'set-latex', prev);
          mqUndoLastPushAt.set(field, 0);
          return r.ok;
        }
      }
      return false;
    }

    function isValidPlainTarget(el) {
      return !!(
        el && el.isConnected && isQuestionPlainInput(el) && isElementVisible(el)
        && !el.disabled && !el.readOnly && el.getAttribute('aria-disabled') !== 'true' && !el.closest('[inert]')
      );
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
          if (activeMqField && !isFocusableMqField(activeMqField)) {
            if (lastCalcTargetMq === activeMqField) lastCalcTargetMq = null;
            activeMqField = null;
            activePlainInput = null;
            notifyNativeMathFocus(false, false, false);
          } else if (activePlainInput && !isValidPlainTarget(activePlainInput)) {
            if (lastCalcTargetPlain === activePlainInput) lastCalcTargetPlain = null;
            activeMqField = null;
            activePlainInput = null;
            notifyNativeMathFocus(false, false, false);
          }
        });
      });
      const attrFilter = ['style', 'class', 'hidden', 'disabled', 'readonly', 'aria-disabled', 'inert'];
      for (let el = targetEl; el && el !== document.documentElement; el = el.parentElement) {
        ancestorVisMo.observe(el, { attributes: true, attributeFilter: attrFilter });
      }
      if (targetEl.classList && targetEl.classList.contains('mq-editable-field')) {
        const ta = targetEl.querySelector('.mq-textarea textarea');
        if (ta) {
          ancestorVisMo.observe(ta, { attributes: true, attributeFilter: ['disabled', 'readonly', 'aria-disabled', 'tabindex'] });
        }
      }
    }

    notifyNativeMathFocus = (focused, isMq, wantSystemIme = false) => {
      try {
        if (!focused) detachAncestorObserver();
        document.documentElement?.classList.toggle('mat-keypad-open', !!focused);
        window.MatNative.onMathInputFocus(!!focused, !!isMq, !!wantSystemIme);
      } catch {}
    };

    let ensureVisTimer = 0;
    let lastEditEnsureAt = 0;
    function ensureTargetVisible(el, delayMs = 110) {
      const target = el || activeMqField || activePlainInput;
      if (!target || !target.isConnected || !target.getBoundingClientRect) return;
      if (ensureVisTimer) {
        clearTimeout(ensureVisTimer);
        ensureVisTimer = 0;
      }
      ensureVisTimer = setTimeout(() => {
        ensureVisTimer = 0;
        try {
          if (!target.isConnected) return;
          const r = target.getBoundingClientRect();
          const vv = window.visualViewport;
          const oy = vv ? vv.offsetTop : 0;
          const vh = (vv ? vv.height : window.innerHeight) || 600;
          const topVis = r.top - oy;
          const botVis = r.bottom - oy;
          if (botVis > vh - 76 || topVis < 64) {
            target.scrollIntoView({ block: 'center', behavior: 'smooth' });
          }
        } catch {}
      }, delayMs);
    }
    function ensureTargetVisibleOnEdit(target) {
      if (!target || !target.isConnected || !target.getBoundingClientRect) return;
      const now = performance.now();
      if (now - lastEditEnsureAt < 300) return;
      try {
        const r = target.getBoundingClientRect();
        const vv = window.visualViewport;
        const oy = vv ? vv.offsetTop : 0;
        const vh = (vv ? vv.height : window.innerHeight) || 600;
        const topVis = r.top - oy;
        const botVis = r.bottom - oy;
        if (botVis > vh - 40 || topVis < 48) {
          lastEditEnsureAt = now;
          ensureTargetVisible(target, 0);
        }
      } catch {}
    }
    window.__matMqEnsureVisible = () => ensureTargetVisible(null, 60);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', () => {
        const target = activeMqField || activePlainInput;
        if (target && target.isConnected) {
          ensureTargetVisible(target, 60);
        }
      }, { passive: true });
    }

    function blurActiveField(el, isMq) {
      if (isMq && el) mqExec(el, 'blur');
      try { el && el.blur && el.blur(); } catch {}
      activeMqField = null;
      activePlainInput = null;
      lastCalcTargetMq = null;
      lastCalcTargetPlain = null;
      notifyNativeMathFocus(false, false, false);
    }

    function onPreFocusPointer(e) {
      const t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('[class^="matheditor-toolbar-"]')) {
        emitPreFocus(true);
        return;
      }
      const blurTrigger = t.closest('select, .selectList, .selectListFrame, table#buttonBar td#buttons > div, div[data-mat-w="quiz-prog"] > div, table.choicesTable, table.questionWidget-choicesTable, div.questionWidget-choiceLetterCircle');
      if ((blurTrigger || isStructuralQuizProgElem(t)) && !t.closest('.mq-editable-field, .matheditor-wrapper-answer')) {
        emitPreFocus(false);
        if (activeMqField || activePlainInput) {
          blurActiveField(activeMqField || activePlainInput, !!activeMqField);
        }
        return;
      }
      if (t.closest('button, a, ul[class^="tabs-"]')) {
        emitPreFocus(false);
        return;
      }
      const f = t.closest('.mq-editable-field, .matheditor-wrapper-answer');
      if (f && !isIgnoredInput(f)) {
        const mq = f.classList.contains('mq-editable-field') ? f : f.querySelector('.mq-editable-field');
        const ta = mq && mq.querySelector('.mq-textarea textarea');
        if (mq && (!ta || (!ta.disabled && !ta.readOnly)) && mq.getAttribute('aria-disabled') !== 'true') {
          syncMqInputMode(mq);
          emitPreFocus(true);
          return;
        }
      }
      if (isAnyEditableEl(t) || t.closest('label')) {
        emitPreFocus(false);
      }
    }
    document.addEventListener('pointerdown', onPreFocusPointer, true);

    window.addEventListener('focus', (e) => {
      if (e.target !== window || togglingIme) return;
      clearTimeout(blurNotifyTimer);
      const ae = document.activeElement;
      if (!ae || isIgnoredInput(ae)) return;
      const mq = ae.closest ? ae.closest('.mq-editable-field') : null;
      if (mq && isFocusableMqField(mq)) {
        activeMqField = mq;
        activePlainInput = null;
        lastCalcTargetMq = mq;
        lastCalcTargetPlain = null;
        syncMqInputMode(mq);
        attachAncestorObserver(mq);
        notifyNativeMathFocus(true, true, mqUseSystemIme);
        ensureTargetVisible(mq);
      } else if (isValidPlainTarget(ae)) {
        activePlainInput = ae;
        activeMqField = null;
        lastCalcTargetPlain = ae;
        lastCalcTargetMq = null;
        attachAncestorObserver(ae);
        notifyNativeMathFocus(true, false, true);
        ensureTargetVisible(ae);
      }
    }, false);

    document.addEventListener('focusin', (e) => {
      const t = e.target;
      if (!t) return;
      if (isIgnoredInput(t)) {
        clearTimeout(blurNotifyTimer);
        emitPreFocus(false);
        const inCalc = !!(t.closest && t.closest('#mat-calc-ui'));
        if (inCalc) {
          if (activeMqField && isFocusableMqField(activeMqField)) {
            lastCalcTargetMq = activeMqField;
            lastCalcTargetPlain = null;
          } else if (isValidPlainTarget(activePlainInput)) {
            lastCalcTargetPlain = activePlainInput;
            lastCalcTargetMq = null;
          }
        } else {
          lastCalcTargetMq = null;
          lastCalcTargetPlain = null;
        }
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
        focusinSeq++;
        activeMqField = mq;
        activePlainInput = null;
        lastCalcTargetMq = mq;
        lastCalcTargetPlain = null;
        syncMqInputMode(mq);
        attachAncestorObserver(mq);
        if (!togglingIme) notifyNativeMathFocus(true, true, mqUseSystemIme);
        ensureTargetVisible(mq);
        return;
      }
      if (isQuestionPlainInput(t)) {
        clearTimeout(blurNotifyTimer);
        focusinSeq++;
        activeMqField = null;
        activePlainInput = t;
        lastCalcTargetPlain = t;
        lastCalcTargetMq = null;
        emitPreFocus(false);
        attachAncestorObserver(t);
        notifyNativeMathFocus(true, false, true);
        ensureTargetVisible(t);
        return;
      }
      if (t.tagName === 'SELECT') {
        clearTimeout(blurNotifyTimer);
        emitPreFocus(false);
        lastCalcTargetMq = null;
        lastCalcTargetPlain = null;
        if (activeMqField || activePlainInput) {
          activeMqField = null;
          activePlainInput = null;
          notifyNativeMathFocus(false, false, false);
        }
        return;
      }
      if (isAnyEditableEl(t)) {
        clearTimeout(blurNotifyTimer);
        emitPreFocus(false);
        activeMqField = null;
        activePlainInput = null;
        lastCalcTargetMq = null;
        lastCalcTargetPlain = null;
        notifyNativeMathFocus(false, false, true);
      }
    }, true);

    document.addEventListener('focusout', (e) => {
      if (plainInputDirtyEl && e.target === plainInputDirtyEl) {
        flushPlainInputChange(plainInputDirtyEl);
      }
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

    document.addEventListener('keydown', (e) => {
      const t = e.target;
      if (!t || t.nodeType !== 1) return;
      const mq = t.closest ? t.closest('.mq-editable-field') : null;
      if (mq && !isIgnoredInput(mq) && isFocusableMqField(mq)) {
        if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && String(e.key || '').toLowerCase() === 'z') {
          e.preventDefault();
          e.stopPropagation();
          performMqUndo(mq);
          return;
        }
        if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.isComposing) {
          if (e.key === 'Enter' && !dispatchingSyntheticEnter) {
            e.preventDefault();
            e.stopPropagation();
            const sp = mqExec(mq, 'in-special');
            if (sp.ok && sp.handled) {
              if (sp.prevLatex !== sp.latex) pushMqUndoSnapshot(mq, sp.prevLatex);
              ensureTargetVisibleOnEdit(mq);
              return;
            }
            handleEnter(mq, true);
            return;
          }
          if (e.key === 'Tab') {
            e.preventDefault();
            e.stopPropagation();
            const r = mqExec(mq, 'tab');
            if (r.ok && r.out !== '1') jumpToNextField(mq, true);
            return;
          }
        }
        if (!e.metaKey && !e.ctrlKey && !e.altKey) {
          if (e.key === 'Backspace' || e.key === 'Delete') {
            pushMqUndo(mq, isStructuralBackspaceContext(mq));
          } else if (e.key && e.key.length === 1) {
            pushMqUndo(mq, false);
          }
        }
        return;
      }
      if (t.tagName === 'INPUT' && isQuestionPlainInput(t)) {
        if (
          !dispatchingSyntheticEnter
          && e.key === 'Enter'
          && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey
          && !e.isComposing
        ) {
          e.preventDefault();
          e.stopPropagation();
          handleEnter(t, false);
          return;
        }
        if (!e.metaKey && !e.ctrlKey && !e.altKey) {
          if (e.key === 'Backspace' || e.key === 'Delete' || (e.key && e.key.length === 1)) {
            pushPlainUndo(t, false);
          }
        }
      }
    }, true);

    function getFocusableFieldsInScope(currentEl) {
      const scope = (currentEl && currentEl.closest && currentEl.closest('.questionWidget, .question, .step'))
        || document.getElementById('questions')
        || document;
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
        const r = mqExec(el, 'latex');
        if (r.ok) return r.out.trim() === '';
        return (el.textContent || '').trim() === '';
      }
      return String(el.value || '').trim() === '';
    }

    function findOtherEmptyField(currentEl) {
      const list = getFocusableFieldsInScope(currentEl);
      let idx = list.indexOf(currentEl);
      if (idx < 0 && currentEl && currentEl.querySelector) {
        const inner = currentEl.querySelector('.mq-editable-field.mq-focused') || currentEl.querySelector('.mq-editable-field');
        if (inner) idx = list.indexOf(inner);
      }
      if (idx < 0 || list.length <= 1) return null;
      for (let i = idx + 1; i < list.length; i++) {
        if (isFieldEmpty(list[i])) return list[i];
      }
      for (let i = 0; i < idx; i++) {
        if (isFieldEmpty(list[i])) return list[i];
      }
      return null;
    }

    function isDropdownUnselected(el) {
      if (!el || !isElementVisible(el) || isIgnoredInput(el)) return false;
      if (el.getAttribute('aria-disabled') === 'true' || el.closest('[inert]')) return false;
      if (el.tagName === 'SELECT') {
        if (el.disabled) return false;
        const val = String(el.value || '').trim();
        if (!val) return true;
        const opt = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
        if (opt && opt.disabled) return true;
        const txt = String((opt && opt.textContent) || '').trim();
        return DROPDOWN_PLACEHOLDER_RE.test(txt);
      }
      if (el.classList && el.classList.contains('selectList')) {
        if (el.classList.contains('disabled')) return false;
        const head = el.querySelector('.selectListFrame') || el.querySelector(':scope > div:not(.selectListOptions)');
        if (!head || !isElementVisible(head)) return false;
        if (head.querySelector('mjx-container, .MathJax, svg, img')) return false;
        const txt = String(head.textContent || '').replace(/[▼▾⌄]/g, '').trim();
        return txt === '' || DROPDOWN_PLACEHOLDER_RE.test(txt);
      }
      return false;
    }

    function findUnselectedDropdown(el) {
      const scope = (el && el.closest && el.closest('.questionWidget, .question, .step'))
        || document.getElementById('questions')
        || document;
      const nodes = scope.querySelectorAll('select, div.selectList');
      for (let i = 0; i < nodes.length; i++) {
        if (isDropdownUnselected(nodes[i])) return nodes[i];
      }
      return null;
    }

    function isChoiceTableAnswered(tbl) {
      if (tbl.querySelector('tr.selected, tr[data-mat-w-row="selected"], tr[aria-selected="true"], .selected, [data-mat-w-choice="selected"], [aria-checked="true"], [aria-selected="true"], input[type="radio"]:checked, input[type="checkbox"]:checked')) {
        return true;
      }
      const rootEl = document.documentElement;
      const isWinterDark = !!(rootEl && rootEl.classList.contains('mat-winter') && rootEl.getAttribute('data-mat-winter') !== 'light');
      const circles = tbl.querySelectorAll('div.questionWidget-choiceLetterCircle, td:first-child > div');
      for (let i = 0; i < circles.length; i++) {
        const c = circles[i];
        if (!isElementVisible(c)) continue;
        try {
          const cs = getComputedStyle(c);
          const bm = (cs.backgroundColor || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/);
          if (bm) {
            const a = bm[4] === undefined ? 1 : parseFloat(bm[4]);
            const r = +bm[1], g = +bm[2], b = +bm[3];
            const cm = (cs.color || '').match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
            const colLuma = cm ? (0.299 * +cm[1] + 0.587 * +cm[2] + 0.114 * +cm[3]) : 0;
            const bgLuma = 0.299 * r + 0.587 * g + 0.114 * b;
            if (isWinterDark) {
              if (a > 0.5 && bgLuma > 200 && colLuma < 80) return true;
            } else {
              if (a > 0.5 && bgLuma < 120 && colLuma > 200) return true;
            }
          }
        } catch {}
      }
      return false;
    }

    function hasUnansweredChoiceGroup(el) {
      const scope = (el && el.closest && el.closest('.questionWidget, .question, .step'))
        || document.getElementById('questions')
        || document;
      const tables = scope.querySelectorAll('table.choicesTable, table.questionWidget-choicesTable');
      for (let i = 0; i < tables.length; i++) {
        const tbl = tables[i];
        if (!isElementVisible(tbl) || isIgnoredInput(tbl)) continue;
        if (!isChoiceTableAnswered(tbl)) return tbl;
      }
      const inputs = Array.from(scope.querySelectorAll('input[type="radio"], input[type="checkbox"]'))
        .filter((inp) => !inp.disabled && isElementVisible(inp) && !isIgnoredInput(inp) && !inp.closest('table.choicesTable, table.questionWidget-choicesTable'));
      if (inputs.length) {
        const radioGroups = new Map();
        const checkGroups = new Map();
        for (let i = 0; i < inputs.length; i++) {
          const inp = inputs[i];
          const map = inp.type === 'radio' ? radioGroups : checkGroups;
          const key = inp.name || (inp.type === 'radio' ? '__radio' : '__checkbox');
          let arr = map.get(key);
          if (!arr) { arr = []; map.set(key, arr); }
          arr.push(inp);
        }
        for (const arr of radioGroups.values()) {
          if (!arr.some((inp) => inp.checked)) return arr[0];
        }
        for (const arr of checkGroups.values()) {
          if (arr.length >= 2 && !arr.some((inp) => inp.checked)) return arr[0];
        }
      }
      return null;
    }

    function focusField(next) {
      if (!next || !next.isConnected) return false;
      const seqBefore = focusinSeq;
      if (next.classList.contains('mq-editable-field')) {
        syncMqInputMode(next);
        emitPreFocus(true);
        if (!mqExec(next, 'focus').ok) {
          const ta = next.querySelector('.mq-textarea textarea');
          if (!ta) return false;
          ta.focus();
        }
        activeMqField = next;
        activePlainInput = null;
        lastCalcTargetMq = next;
        lastCalcTargetPlain = null;
        attachAncestorObserver(next);
        if (focusinSeq === seqBefore) {
          notifyNativeMathFocus(true, true, mqUseSystemIme);
        }
      } else {
        emitPreFocus(false);
        next.focus();
        activePlainInput = next;
        activeMqField = null;
        lastCalcTargetPlain = next;
        lastCalcTargetMq = null;
        attachAncestorObserver(next);
        if (focusinSeq === seqBefore) {
          notifyNativeMathFocus(true, false, true);
        }
      }
      ensureTargetVisible(next);
      return true;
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
      return focusField(list[(idx + 1) % list.length]);
    }

    function findSubmitButton(el) {
      const scope = el && el.closest && el.closest('.questionWidget, .question, .step');
      if (!scope) return { enabled: null, disabled: null };
      const sels = ['.questionWidget-submitButton', 'button[type="submit"]', 'input[type="submit"]'];
      let disabledCandidate = null;
      for (const sel of sels) {
        const nodes = scope.querySelectorAll(sel);
        for (let i = 0; i < nodes.length; i++) {
          const btn = nodes[i];
          if (btn.classList.contains('questionWidget-skipButton')) continue;
          if (SKIP_BTN_TEXT_RE.test(String(btn.textContent || btn.value || '').trim())) continue;
          if (btn.closest && btn.closest('#buttonBar')) continue;
          if (!isElementVisible(btn)) continue;
          if (!isSubmitBtnDisabled(btn)) return { enabled: btn, disabled: null };
          if (!disabledCandidate) disabledCandidate = btn;
        }
      }
      return { enabled: null, disabled: disabledCandidate };
    }

    function isSubmitBusyInDom() {
      const dlg = document.getElementById('processingDialog');
      if (dlg && dlg.isConnected && dlg.style.display !== 'none') {
        try {
          const cs = getComputedStyle(dlg);
          if (cs.display !== 'none' && cs.visibility !== 'hidden') return true;
        } catch {
          return true;
        }
      }
      return !!document.querySelector('.questionWidget-submitButton.processing, table#buttonBar td#buttons > div.processing, button[type="submit"].processing');
    }

    function handleEnter(el, isMq) {
      if (!isMq && el) flushPlainInputChange(el);
      if (isSubmitBusyInDom()) return;

      const emptyOther = findOtherEmptyField(el);
      if (emptyOther && focusField(emptyOther)) return;

      const { enabled, disabled } = findSubmitButton(el);
      if (enabled) {
        const now = performance.now();
        if (now - lastEnterSubmitAt < 350) return;
        lastEnterSubmitAt = now;
        enabled.click();
        const startAt = performance.now();
        let checkTid = 0;
        let obs = null;
        const cleanupObs = () => {
          if (checkTid) { clearInterval(checkTid); checkTid = 0; }
          if (obs) { obs.disconnect(); obs = null; }
        };
        const checkSettled = () => {
          if (activeMqField !== el && activePlainInput !== el) {
            cleanupObs();
            return;
          }
          if (performance.now() - startAt >= 2500) {
            cleanupObs();
            return;
          }
          if (isSubmitBusyInDom()) return;
          const ae = document.activeElement;
          if (ae && ae !== document.body && !el.contains(ae)) {
            cleanupObs();
            return;
          }
          const gradedOrGone = !el.isConnected
            || !isElementVisible(el)
            || !enabled.isConnected
            || !isElementVisible(enabled)
            || (isSubmitBtnDisabled(enabled) && !enabled.classList.contains('processing'));
          if (gradedOrGone) {
            cleanupObs();
            blurActiveField(el, isMq);
          }
        };
        checkTid = setInterval(checkSettled, 120);
        try {
          const obsTarget = (el && el.closest && el.closest('.questionWidget, .question, .step')) || document.body;
          if (obsTarget) {
            obs = new MutationObserver(() => checkSettled());
            obs.observe(obsTarget, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'disabled', 'hidden'] });
          }
        } catch {}
        setTimeout(checkSettled, 140);
        return;
      }

      if (disabled) {
        if (!jumpToNextField(el, true)) {
          const pending = findUnselectedDropdown(el) || hasUnansweredChoiceGroup(el);
          blurActiveField(el, isMq);
          if (pending) {
            try { pending.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch {}
          }
        }
        return;
      }

      if (jumpToNextField(el, false)) return;

      // Timed Quiz #buttonBar: ONLY advance to Next Question (btns[1] when btns.length >= 3);
      // NEVER auto-click Submit Quiz (div:nth-child(3) or a 2-button [Prev, Submit] bar)!
      const bar = document.getElementById('buttonBar');
      if (bar) {
        const pending = findUnselectedDropdown(el) || hasUnansweredChoiceGroup(el);
        if (pending) {
          blurActiveField(el, isMq);
          try { pending.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch {}
          return;
        }
        const btns = Array.from(bar.querySelectorAll('td#buttons > div, #buttons > div'));
        const nextBtn = btns.length >= 3 ? btns[1] : null;
        const nextTxt = (nextBtn && nextBtn.textContent || '').trim();
        const looksLikeSubmit = QUIZ_SUBMIT_TEXT_RE.test(nextTxt);
        if (nextBtn && !looksLikeSubmit && isElementVisible(nextBtn) && !isSubmitBtnDisabled(nextBtn)) {
          const now = performance.now();
          if (now - lastEnterSubmitAt < 350) return;
          lastEnterSubmitAt = now;
          blurActiveField(el, isMq);
          nextBtn.click();
          return;
        }
        // On the last question (Next disabled) or 2-button bar, close MathPad so user taps Submit explicitly
        blurActiveField(el, isMq);
        return;
      }

      if (isMq) {
        mqExec(el, 'enter');
        return;
      }

      const canceled = dispatchEnter(el);
      if (!canceled && el && el.form && !isQuizPage()) {
        try {
          if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
          else el.form.submit();
        } catch {}
      }
    }

    window.__matMqSetSystemIme = (useSys) => {
      const next = !!useSys;
      mqUseSystemIme = next;
      document.documentElement?.setAttribute('data-mat-sys-ime', next ? '1' : '0');
      try { localStorage.setItem('mat-sys-ime', next ? '1' : '0'); } catch {}
      syncMqInputMode(document);
      const field = (document.activeElement && document.activeElement.closest && document.activeElement.closest('.mq-editable-field')) || activeMqField;
      if (field && field.isConnected) {
        const ta = field.querySelector('.mq-textarea textarea');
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
              mqExec(field, 'focus');
            }
          } else {
            mqExec(field, 'focus');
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
        lastPreFocusVal = null;
        flushPlainInputChange(activePlainInput || document.activeElement);
        const field = (document.activeElement && document.activeElement.closest && document.activeElement.closest('.mq-editable-field')) || activeMqField;
        if (field) mqExec(field, 'blur');
        try { document.activeElement && document.activeElement.blur && document.activeElement.blur(); } catch {}
        activeMqField = null;
        activePlainInput = null;
        lastCalcTargetMq = null;
        lastCalcTargetPlain = null;
        notifyNativeMathFocus(false, false, false);
        return;
      }

      const ae = document.activeElement;
      const field = (ae && ae.closest && ae.closest('.mq-editable-field')) || (activeMqField && activeMqField.isConnected ? activeMqField : null);
      if (field) {
        syncMqInputMode(field);
        if (kind === 'undo') {
          performMqUndo(field);
          ensureTargetVisibleOnEdit(field);
          return;
        }
        if (kind === 'key') {
          if (val === 'Tab') {
            const r = mqExec(field, 'tab');
            if (!r.ok) return;
            if (r.out !== '1') jumpToNextField(field, true);
          } else if (val === 'Enter') {
            const sp = mqExec(field, 'in-special');
            if (!sp.ok) return;
            if (sp.handled) {
              if (sp.prevLatex !== sp.latex) pushMqUndoSnapshot(field, sp.prevLatex);
              ensureTargetVisibleOnEdit(field);
              return;
            }
            handleEnter(field, true);
          } else {
            if (val === 'Backspace' || val === 'Del') {
              pushMqUndo(field, isStructuralBackspaceContext(field));
            }
            mqExec(field, 'keystroke', val);
            ensureTargetVisibleOnEdit(field);
          }
        } else if (kind === 'cmd') {
          pushMqUndo(field, true);
          mqExec(field, 'cmd', val);
          ensureTargetVisibleOnEdit(field);
        } else if (kind === 'fn') {
          pushMqUndo(field, true);
          mqExec(field, 'fn', val);
          ensureTargetVisibleOnEdit(field);
        } else if (kind === 'typed') {
          pushMqUndo(field, false);
          mqExec(field, 'typed', val);
          ensureTargetVisibleOnEdit(field);
        } else if (kind === 'write') {
          pushMqUndo(field, true);
          mqExec(field, 'write', val);
          ensureTargetVisibleOnEdit(field);
        } else if (kind === 'clear') {
          pushMqUndo(field, true);
          mqExec(field, 'clear');
          ensureTargetVisibleOnEdit(field);
        }
        return;
      }

      const inp = (ae && isQuestionPlainInput(ae)) ? ae : (activePlainInput && activePlainInput.isConnected ? activePlainInput : null);
      if (inp) {
        inp.focus();
        if (kind === 'undo') {
          performPlainUndo(inp);
          ensureTargetVisibleOnEdit(inp);
          return;
        }
        const isNumberInput = inp.tagName === 'INPUT' && String(inp.type || '').toLowerCase() === 'number';
        const getSel = () => {
          try {
            const st = inp.selectionStart;
            const en = inp.selectionEnd;
            if (typeof st === 'number' && typeof en === 'number') return [st, en];
          } catch {}
          const len = String(inp.value || '').length;
          return [len, len];
        };
        const fireInputEvent = () => {
          plainInputDirtyEl = inp;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const insertText = (txt, forceUndo = false) => {
          pushPlainUndo(inp, forceUndo);
          if (isNumberInput) {
            let ok = false;
            try { ok = document.execCommand('insertText', false, txt); } catch {}
            if (ok) {
              plainInputDirtyEl = inp;
              ensureTargetVisibleOnEdit(inp);
              return;
            }
            const prevVal = String(inp.value || '');
            const [s, e] = getSel();
            const nextVal = prevVal.slice(0, s) + txt + prevVal.slice(e);
            if (!PARTIAL_NUM_RE.test(nextVal)) return;
            inp.value = nextVal;
            if (inp.value === '' && nextVal !== '') {
              inp.value = prevVal;
              return;
            }
            fireInputEvent();
            ensureTargetVisibleOnEdit(inp);
            return;
          }
          const [s, e] = getSel();
          inp.value = inp.value.slice(0, s) + txt + inp.value.slice(e);
          const pos = s + txt.length;
          try { inp.setSelectionRange(pos, pos); } catch {}
          fireInputEvent();
          ensureTargetVisibleOnEdit(inp);
        };
        if (kind === 'key') {
          if (val === 'Tab') { flushPlainInputChange(inp); jumpToNextField(inp, true); }
          else if (val === 'Enter') { handleEnter(inp, false); }
          else if (val === 'Left') {
            if (isNumberInput) {
              try { window.getSelection()?.modify?.('move', 'backward', 'character'); } catch {}
            } else {
              const [s, e] = getSel();
              const p = s === e ? Math.max(0, s - 1) : s;
              try { inp.setSelectionRange(p, p); } catch {}
            }
            ensureTargetVisibleOnEdit(inp);
          }
          else if (val === 'Right') {
            if (isNumberInput) {
              try { window.getSelection()?.modify?.('move', 'forward', 'character'); } catch {}
            } else {
              const [s, e] = getSel();
              const p = s === e ? Math.min(inp.value.length, e + 1) : e;
              try { inp.setSelectionRange(p, p); } catch {}
            }
            ensureTargetVisibleOnEdit(inp);
          }
          else if (val === 'Backspace') {
            pushPlainUndo(inp, false);
            if (isNumberInput) {
              let ok = false;
              try { ok = document.execCommand('delete', false); } catch {}
              if (ok) {
                plainInputDirtyEl = inp;
                ensureTargetVisibleOnEdit(inp);
                return;
              }
              const prevVal = String(inp.value || '');
              const [s, e] = getSel();
              let nextVal = e > s ? (prevVal.slice(0, s) + prevVal.slice(e)) : (s > 0 ? (prevVal.slice(0, s - 1) + prevVal.slice(s)) : prevVal);
              while (nextVal.length > 0 && !PARTIAL_NUM_RE.test(nextVal)) {
                nextVal = nextVal.slice(0, -1);
              }
              inp.value = nextVal;
              if (inp.value === '' && nextVal !== '') {
                let fb = nextVal;
                while (fb.length > 0 && !FINITE_NUM_RE.test(fb)) fb = fb.slice(0, -1);
                inp.value = fb;
              }
              fireInputEvent();
              ensureTargetVisibleOnEdit(inp);
              return;
            }
            const [s, e] = getSel();
            if (e > s) {
              inp.value = inp.value.slice(0, s) + inp.value.slice(e);
              try { inp.setSelectionRange(s, s); } catch {}
            } else if (s > 0) {
              inp.value = inp.value.slice(0, s - 1) + inp.value.slice(s);
              try { inp.setSelectionRange(s - 1, s - 1); } catch {}
            }
            fireInputEvent();
            ensureTargetVisibleOnEdit(inp);
          }
        } else if (kind === 'typed') {
          insertText(val, false);
        } else if (kind === 'write') {
          const plainMap = { '\\pi': 'pi', '\\infty': 'infinity', '\\pm': '+-', '\\theta': 'theta', '\\le': '<=', '\\ge': '>=', '\\ne': '!=', '\\cdot': '*', '\\degree': '°', '^{\\circ}': '°', '\\cap': ' cap ', '\\cup': ' cup ' };
          insertText(plainMap[val] || val, true);
        } else if (kind === 'fn') {
          insertText(String(val).replace(/^\\/, '') + '(', true);
        } else if (kind === 'cmd') {
          const cmdMap = { '\\sqrt': 'sqrt(', '\\nthroot': 'root(', '^': '^', '_': '_', '\\degree': '°' };
          insertText(cmdMap[val] || val, true);
        } else if (kind === 'clear') {
          pushPlainUndo(inp, true);
          inp.value = '';
          try { inp.setSelectionRange(0, 0); } catch {}
          fireInputEvent();
          ensureTargetVisibleOnEdit(inp);
        }
      }
    };

    // === 1-Tap Calculator -> Active Answer Field Insert (Contract C4) ===
    window.__matInsertFromCalc = (latex, plain, decPlain) => {
      const lat = latex == null ? '' : String(latex);
      const pln = plain == null ? lat : String(plain);
      const ae = document.activeElement;
      let mq = (activeMqField && isFocusableMqField(activeMqField)) ? activeMqField : null;
      if (!mq && ae && ae.closest && !isIgnoredInput(ae)) {
        const cand = ae.closest('.mq-editable-field');
        if (cand && isFocusableMqField(cand)) mq = cand;
      }
      if (!mq && lastCalcTargetMq && isFocusableMqField(lastCalcTargetMq)) {
        mq = lastCalcTargetMq;
      }
      if (mq) {
        if (!lat) return false;
        syncMqInputMode(mq);
        emitPreFocus(true);
        pushMqUndo(mq, true);
        const r = mqExec(mq, 'write', lat);
        if (r.ok) {
          activeMqField = mq;
          activePlainInput = null;
          lastCalcTargetMq = mq;
          lastCalcTargetPlain = null;
          attachAncestorObserver(mq);
          ensureTargetVisible(mq);
          return true;
        }
        return false;
      }
      const inp = isValidPlainTarget(activePlainInput)
        ? activePlainInput
        : (ae && isValidPlainTarget(ae) ? ae : (isValidPlainTarget(lastCalcTargetPlain) ? lastCalcTargetPlain : null));
      if (inp) {
        const isNum = inp.tagName === 'INPUT' && String(inp.type || '').toLowerCase() === 'number';
        const trimmedPln = pln.trim();
        let insertStr = pln;
        if (isNum) {
          const decTrimmed = decPlain == null ? '' : String(decPlain).trim();
          const numCandidate = FINITE_NUM_RE.test(trimmedPln)
            ? trimmedPln
            : (FINITE_NUM_RE.test(decTrimmed) ? decTrimmed : '');
          if (!numCandidate) return false;
          insertStr = numCandidate;
        } else if (!pln) {
          return false;
        }
        emitPreFocus(false);
        inp.focus();
        activePlainInput = inp;
        activeMqField = null;
        lastCalcTargetPlain = inp;
        lastCalcTargetMq = null;
        attachAncestorObserver(inp);
        pushPlainUndo(inp, true);
        let ok = false;
        if (isNum) {
          const prevVal = String(inp.value || '');
          try { ok = document.execCommand('insertText', false, insertStr); } catch {}
          if (ok && inp.value === '') {
            inp.value = prevVal;
            ok = false;
          }
        }
        if (ok) {
          plainInputDirtyEl = inp;
        } else {
          const prevVal = String(inp.value || '');
          let s = prevVal.length;
          let e = prevVal.length;
          try {
            if (typeof inp.selectionStart === 'number') s = inp.selectionStart;
            if (typeof inp.selectionEnd === 'number') e = inp.selectionEnd;
          } catch {}
          const nextVal = prevVal.slice(0, s) + insertStr + prevVal.slice(e);
          if (isNum && !FINITE_NUM_RE.test(nextVal)) {
            return false;
          }
          inp.value = nextVal;
          if (isNum && inp.value === '') {
            inp.value = prevVal;
            return false;
          }
          const pos = s + insertStr.length;
          try { inp.setSelectionRange(pos, pos); } catch {}
          plainInputDirtyEl = inp;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        }
        ensureTargetVisible(inp);
        return true;
      }
      return false;
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => syncMqInputMode(document), { once: true });
    } else {
      syncMqInputMode(document);
    }
    const MQ_TIMER_SKIP_SEL = '#buttonBar, #timer, [id*="timer" i], [class*="timer" i]';
    const mqMo = new MutationObserver((muts) => {
      if (window.__matMutating) return;
      let removed = false;
      for (const m of muts) {
        const tgt = m.target;
        if (tgt && tgt.nodeType === 1) {
          const tn = tgt.tagName;
          if (tn && tn.startsWith('MJX-')) continue;
          const id = tgt.id || '';
          if (id.startsWith('mat-')) continue;
          if (tgt.closest && tgt.closest(MQ_TIMER_SKIP_SEL)) continue;
        }
        if (m.removedNodes.length) removed = true;
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          const tn = n.tagName;
          if (tn && (tn.startsWith('MJX-') || tn === 'SVG' || tn === 'PATH')) continue;
          if (n.id && n.id.startsWith('mat-')) continue;
          if (n.classList?.contains('katex')) continue;
          if (n.classList?.contains('mq-editable-field')) {
            syncMqInputMode(n);
          } else if (n.classList?.contains('mq-textarea') || tn === 'TEXTAREA') {
            const parentMq = n.closest?.('.mq-editable-field');
            if (parentMq) syncMqInputMode(parentMq);
          } else if (n.firstElementChild && n.querySelector('.mq-editable-field')) {
            syncMqInputMode(n);
          }
        }
      }
      if (removed) {
        if (lastCalcTargetMq && !lastCalcTargetMq.isConnected) lastCalcTargetMq = null;
        if (lastCalcTargetPlain && !lastCalcTargetPlain.isConnected) lastCalcTargetPlain = null;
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
  }
})();
