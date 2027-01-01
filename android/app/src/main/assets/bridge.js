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

  // Early lightweight hit-test at document_start BEFORE draw.js loads so stylus taps on links/buttons NEVER get swallowed!
  if (!window.__matHitTest) {
    const EARLY_HIT_SEL = 'a[href],button,input,textarea,select,label,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[role="switch"],[role="option"],[role="textbox"],[contenteditable="true"],[contenteditable=""],.mq-editable-field,.mq-textarea,.mq-root-block,.button,.continueButton,.questionWidget-submitButton,.questionWidget-skipButton,.questionWidget-choiceLetterCircle,[id^="stepButton-"],[onclick],[tabindex]:not([tabindex="-1"])';
    window.__matHitTest = (u, v) => {
      try {
        const vv = window.visualViewport;
        const vw = vv ? vv.width : (window.innerWidth || 1);
        const vh = vv ? vv.height : (window.innerHeight || 1);
        const ox = vv ? vv.offsetLeft : 0;
        const oy = vv ? vv.offsetTop : 0;
        const el = document.elementFromPoint(ox + u * vw, oy + v * vh);
        if (!el || el === document.documentElement || el === document.body) return false;
        if (el.closest && el.closest(EARLY_HIT_SEL)) return true;
        const cur = getComputedStyle(el).cursor;
        return cur === 'pointer' || cur === 'text';
      } catch {
        return true;
      }
    };
  }

  // Tiered self-bootstrapping suite loader: runs Tier 1 (content + draw) as soon as document.body appears,
  // Tier 1b (colors + winter) in rAF, Tier 2 (cheat + calc) on idle, and KaTeX strictly lazy on cheat expand!
  let suiteBaseUrl = '';
  let katexPromise = null;
  window.__matEnsureKatex = () => {
    if (globalThis.katex) return Promise.resolve(globalThis.katex);
    if (katexPromise) return katexPromise;
    katexPromise = new Promise((resolve, reject) => {
      const head = document.head || document.documentElement;
      if (!head || !suiteBaseUrl) { resolve(null); return; }
      if (!document.getElementById('mat-katex-css')) {
        const l = document.createElement('link');
        l.id = 'mat-katex-css'; l.rel = 'stylesheet'; l.href = suiteBaseUrl + 'mat/katex/katex.min.css';
        head.appendChild(l);
      }
      const ex = document.getElementById('mat-katex-js');
      if (ex && ex.dataset.loaded === '1') { resolve(globalThis.katex || null); return; }
      const s = ex || document.createElement('script');
      if (!ex) {
        s.id = 'mat-katex-js'; s.async = false; s.src = suiteBaseUrl + 'mat/katex/katex.min.js';
        head.appendChild(s);
      }
      s.addEventListener('load', () => { s.dataset.loaded = '1'; resolve(globalThis.katex || null); }, { once: true });
      s.addEventListener('error', (err) => { katexPromise = null; reject(err); }, { once: true });
    });
    return katexPromise;
  };

  let suiteMounted = false;
  window.__matAutoMountSuite = (cfg) => {
    const isMA = /(^|\.)mathacademy\.com$/i.test(location.hostname);
    const isArxiv = /(^|\.)arxiv\.org$/i.test(location.hostname);
    if (location.protocol !== 'https:' || (!isMA && !isArxiv)) return;
    const ver = (cfg && cfg.assetVer) || window.__matAssetVer || 'v16';
    suiteBaseUrl = location.origin + '/__mat_assets__/' + ver + '/';

    function addCss(id, path) {
      if (document.getElementById(id)) return;
      const head = document.head || document.documentElement;
      if (!head) return;
      const l = document.createElement('link');
      l.id = id; l.rel = 'stylesheet'; l.href = suiteBaseUrl + path;
      head.appendChild(l);
    }
    function addJs(id, path, onload) {
      const ex = document.getElementById(id);
      if (ex) { if (onload && ex.dataset.loaded === '1') onload(); return; }
      const head = document.head || document.documentElement;
      if (!head) return;
      const s = document.createElement('script');
      s.id = id; s.async = false; s.src = suiteBaseUrl + path;
      s.onload = () => { s.dataset.loaded = '1'; if (onload) onload(); };
      s.onerror = () => { s.remove(); };
      head.appendChild(s);
    }
    function syncXpAfterTools() {
      if (!isMA || !window.__matCheat) return;
      if (cfg && cfg.hasXp && window.__matCheat.syncXpFromNative) {
        window.__matCheat.syncXpFromNative(cfg.xpCount, cfg.xpGoal);
      } else if (window.__matCheat.getXp && window.MatNative && window.MatNative.onXpChanged) {
        const x = window.__matCheat.getXp();
        window.MatNative.onXpChanged(x.count, x.goal);
      }
    }

    function mountNow() {
      if (suiteMounted || !document.body) return;
      suiteMounted = true;
      if (isMA) {
        // Tier 1: critical translation + stylus overlay (immediately on document.body!)
        addCss('mat-core-css', 'bundle-ma-core.css');
        addJs('mat-core-js', 'bundle-ma-core.js', () => {
          if (window.__matDraw && window.__matDraw.syncNative) window.__matDraw.syncNative();
          if (window.__matPushState) window.__matPushState(true);
        });
        // Tier 1b: colors + winter theme (next frame)
        requestAnimationFrame(() => {
          addJs('mat-theme-js', 'bundle-ma-theme.js');
        });
        // Tier 2: cheat sheet + calc (after short idle; KaTeX stays lazy until cheat sheet expands!)
        const mountTools = () => {
          addCss('mat-tools-css', 'bundle-ma-tools.css');
          addJs('mat-tools-js', 'bundle-ma-tools.js', () => {
            syncXpAfterTools();
          });
        };
        if (typeof requestIdleCallback === 'function') {
          requestIdleCallback(mountTools, { timeout: 600 });
        } else {
          setTimeout(mountTools, 250);
        }
      } else {
        addCss('mat-suite-css', 'bundle-arxiv.css');
        addCss('mat-katex-css', 'mat/katex/katex.min.css');
        addJs('mat-katex-js', 'mat/katex/katex.min.js');
        addJs('mat-arxiv-cats-js', 'mat/arxiv-cats.js');
        addJs('mat-suite-js', 'bundle-arxiv.js', () => {
          if (window.__matDraw && window.__matDraw.syncNative) window.__matDraw.syncNative();
          if (window.__matPushState) window.__matPushState(true);
        });
      }
    }

    if (document.body) {
      mountNow();
    } else {
      const bmo = new MutationObserver(() => {
        if (document.body) {
          bmo.disconnect();
          mountNow();
        }
      });
      bmo.observe(document, { childList: true, subtree: true });
      document.addEventListener('DOMContentLoaded', () => { bmo.disconnect(); mountNow(); }, { once: true });
    }
  };

  // === Safe LTE Network Wrapper (MathAcademy only: auto-retry GET, manual-retry banner + toast for POST) ===
  if (/(^|\.)mathacademy\.com$/i.test(location.hostname)) {
    let netToastEl = null;
    let netToastTimer = 0;
    let retryBannerEl = null;
    function showNetToast(msg, durationMs = 2600) {
      if (!document.body) return;
      if (!netToastEl) {
        netToastEl = document.createElement('div');
        netToastEl.id = 'mat-net-toast';
        netToastEl.className = 'notranslate';
        netToastEl.style.cssText = 'position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:2147483646;padding:8px 14px;border-radius:10px;background:rgba(24,24,27,0.94);color:#f4f4f5;border:1px solid rgba(255,255,255,0.14);font:500 13px/1.3 -apple-system,system-ui,sans-serif;pointer-events:none;box-shadow:0 8px 24px rgba(0,0,0,0.4);transition:opacity .18s;opacity:0;';
        document.body.appendChild(netToastEl);
      }
      netToastEl.textContent = msg;
      netToastEl.style.opacity = '1';
      clearTimeout(netToastTimer);
      netToastTimer = setTimeout(() => { if (netToastEl) netToastEl.style.opacity = '0'; }, durationMs);
    }

    function unblockProcessingDialog() {
      const dlg = document.getElementById('processingDialog');
      if (dlg && dlg.style.display !== 'none') dlg.style.display = 'none';
      document.querySelectorAll('.processing').forEach((el) => el.classList.remove('processing'));
    }

    function showPostRetryBanner(onRetry) {
      if (!document.body) return;
      unblockProcessingDialog();
      if (retryBannerEl) retryBannerEl.remove();
      const box = document.createElement('div');
      box.className = 'notranslate';
      box.style.cssText = 'position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:2147483647;display:flex;align-items:center;gap:10px;padding:10px 14px;border-radius:12px;background:#18181b;color:#f4f4f5;border:1px solid rgba(239,68,68,0.55);font:500 13px/1.3 -apple-system,system-ui,sans-serif;box-shadow:0 12px 32px rgba(0,0,0,0.5);';
      const txt = document.createElement('span');
      txt.textContent = 'Связь оборвалась при отправке';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Повторить отправку';
      btn.style.cssText = 'padding:6px 12px;border-radius:8px;border:0;background:#38bdf8;color:#09090b;font:600 12.5px/1 -apple-system,system-ui,sans-serif;cursor:pointer;';
      const close = document.createElement('button');
      close.type = 'button';
      close.textContent = '✕';
      close.style.cssText = 'padding:4px 6px;border:0;background:transparent;color:#a1a1aa;font-size:14px;cursor:pointer;';
      btn.onclick = () => { box.remove(); retryBannerEl = null; onRetry(); };
      close.onclick = () => { box.remove(); retryBannerEl = null; };
      box.append(txt, btn, close);
      document.body.appendChild(box);
      retryBannerEl = box;
    }

    const origFetch = window.fetch;
    if (typeof origFetch === 'function' && !origFetch.__matWrapped) {
      const wrappedFetch = async function (input, init) {
        const urlStr = typeof input === 'string' ? input : (input && input.url) || '';
        const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        const sameOrigin = !urlStr || urlStr.startsWith('/') || urlStr.startsWith(location.origin);
        if (!sameOrigin || urlStr.includes('/__mat_assets__/')) {
          return origFetch.apply(this, arguments);
        }
        if (method === 'GET' || method === 'HEAD') {
          const delays = [900, 2200];
          for (let attempt = 0; attempt <= delays.length; attempt++) {
            const ac = (!init || !init.signal) ? new AbortController() : null;
            const tid = ac ? setTimeout(() => ac.abort(), 12000) : 0;
            try {
              const reqInit = ac ? Object.assign({}, init || {}, { signal: ac.signal }) : init;
              const resp = await origFetch.call(this, input, reqInit);
              clearTimeout(tid);
              if (attempt < delays.length && (resp.status === 502 || resp.status === 503 || resp.status === 504)) {
                await new Promise((r) => setTimeout(r, delays[attempt]));
                continue;
              }
              return resp;
            } catch (err) {
              clearTimeout(tid);
              if (attempt >= delays.length) throw err;
              await new Promise((r) => setTimeout(r, delays[attempt]));
            }
          }
        }
        // Non-idempotent POST/PUT: NEVER auto-retry; show slow toast >3.5s and manual retry on failure
        const slowTid = setTimeout(() => showNetToast('Отправка… слабая сеть (LTE)', 3500), 3500);
        try {
          const resp = await origFetch.apply(this, arguments);
          clearTimeout(slowTid);
          return resp;
        } catch (err) {
          clearTimeout(slowTid);
          showPostRetryBanner(() => {
            const sub = document.querySelector('.questionWidget-submitButton.enabledButton, button[type="submit"]:not([disabled])');
            if (sub) sub.click();
            else location.reload();
          });
          throw err;
        }
      };
      wrappedFetch.__matWrapped = true;
      window.fetch = wrappedFetch;
    }

    // Lightweight jQuery/XHR wrapper for MathAcademy's legacy $.ajax calls
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    if (origOpen && origSend && !origSend.__matWrapped) {
      XMLHttpRequest.prototype.open = function (method, url) {
        this.__matMethod = String(method || 'GET').toUpperCase();
        this.__matUrl = String(url || '');
        return origOpen.apply(this, arguments);
      };
      const wrappedSend = function () {
        const m = this.__matMethod || 'GET';
        const u = this.__matUrl || '';
        const sameOrigin = !u || u.startsWith('/') || u.startsWith(location.origin);
        if (sameOrigin && m === 'POST' && !u.includes('/api/client-errors')) {
          const slowTid = setTimeout(() => showNetToast('Отправка ответа… слабая сеть', 3500), 3500);
          const clearSlow = () => clearTimeout(slowTid);
          this.addEventListener('load', clearSlow, { once: true });
          this.addEventListener('abort', clearSlow, { once: true });
          this.addEventListener('error', () => {
            clearSlow();
            showPostRetryBanner(() => {
              const sub = document.querySelector('.questionWidget-submitButton.enabledButton, button[type="submit"]:not([disabled])');
              if (sub) sub.click();
            });
          }, { once: true });
          this.addEventListener('timeout', () => {
            clearSlow();
            showPostRetryBanner(() => {
              const sub = document.querySelector('.questionWidget-submitButton.enabledButton, button[type="submit"]:not([disabled])');
              if (sub) sub.click();
            });
          }, { once: true });
        }
        return origSend.apply(this, arguments);
      };
      wrappedSend.__matWrapped = true;
      XMLHttpRequest.prototype.send = wrappedSend;
    }
  }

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
