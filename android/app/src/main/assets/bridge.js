'use strict';
(() => {
  if (window.__matBridge) return;
  window.__matBridge = true;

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
  function pushState() {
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
  window.__matPushState = pushState;
  setInterval(pushState, 700);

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
