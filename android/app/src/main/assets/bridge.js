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
})();
