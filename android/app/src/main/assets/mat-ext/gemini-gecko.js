'use strict';
(() => {
  if (window.__matGeminiGecko) return;
  window.__matGeminiGecko = true;

  const nativeRuntime = globalThis.browser && globalThis.browser.runtime;
  if (!nativeRuntime || typeof nativeRuntime.connectNative !== 'function') return;

  const LS_ZOOM_KEY = 'mat-gem-zoom';
  const LS_DPW_KEY = 'mat-gem-dpw';

  function readCachedScale() {
    let pct = 85;
    let dpW = 420;
    try {
      const z = Number(localStorage.getItem(LS_ZOOM_KEY));
      if (Number.isFinite(z) && z >= 60 && z <= 115) pct = Math.round(z);
      const w = Number(localStorage.getItem(LS_DPW_KEY));
      if (Number.isFinite(w) && w >= 260 && w <= 4096) dpW = Math.round(w);
    } catch {}
    return [pct, dpW];
  }

  function cacheScale(pct, dpW) {
    try {
      localStorage.setItem(LS_ZOOM_KEY, String(pct));
      localStorage.setItem(LS_DPW_KEY, String(dpW));
    } catch {}
  }

  const [initZoomPct, initDpW] = readCachedScale();

  let port = null;
  let lastZoomPct = initZoomPct;
  let lastDpW = initDpW;
  let attachGen = 0;
  let activeDropEl = null;
  let activeWaitAbort = null;
  let pageHidden = false;
  let pageUnloading = false;
  let reconnectAttempts = 0;
  let reconnectTimer = 0;
  let scaleReleaseTimer = 0;
  let pendingScaleArgs = [lastZoomPct, lastDpW];
  let lastAppliedScaleKey = '';
  let headObserver = null;

  // Viewport-based scaling on Gecko 141 avoids CSS html{zoom} 100dvh/100vw shell clipping!
  function applyViewportZoom(pct, dpW) {
    const n = Math.min(115, Math.max(60, Math.round(Number(pct) || 85)));
    const wDp = Math.max(260, Number(dpW) || lastDpW || window.innerWidth || 420);
    lastZoomPct = n;
    lastDpW = wDp;
    const head = document.head;
    if (!head) {
      pendingScaleArgs = [n, wDp];
      return;
    }
    pendingScaleArgs = null;
    // Remove any legacy CSS zoom style
    const oldStyle = document.getElementById('mat-gem-android-zoom');
    if (oldStyle) oldStyle.remove();

    let expectedPrefix;
    let key;
    let lockedContent;
    let releasedContent;
    if (n === 100) {
      expectedPrefix = 'width=device-width, initial-scale=1.00';
      key = '100:device-width';
      lockedContent = `${expectedPrefix}, minimum-scale=1.00, maximum-scale=1.00, user-scalable=no`;
      releasedContent = `${expectedPrefix}, minimum-scale=0.5, maximum-scale=2.5, user-scalable=yes`;
    } else {
      const s = n / 100;
      const sStr = s.toFixed(2);
      const vw = Math.max(240, Math.round(wDp / s));
      expectedPrefix = `width=${vw}, initial-scale=${sStr}`;
      key = `${n}:${vw}`;
      lockedContent = `${expectedPrefix}, minimum-scale=${sStr}, maximum-scale=${sStr}, user-scalable=no`;
      releasedContent = `${expectedPrefix}, minimum-scale=0.5, maximum-scale=2.5, user-scalable=yes`;
    }

    const existingMetas = document.querySelectorAll('meta[name="viewport" i]');
    if (
      key === lastAppliedScaleKey &&
      existingMetas.length === 1 &&
      existingMetas[0].parentNode === head &&
      existingMetas[0] === head.lastElementChild &&
      (existingMetas[0].getAttribute('content') || '').startsWith(expectedPrefix)
    ) {
      return;
    }
    lastAppliedScaleKey = key;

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
    meta.setAttribute('content', lockedContent);
    if (scaleReleaseTimer) clearTimeout(scaleReleaseTimer);
    scaleReleaseTimer = setTimeout(() => {
      scaleReleaseTimer = 0;
      if (!meta.isConnected) return;
      meta.setAttribute('content', releasedContent);
    }, 90);
  }

  function ensureHeadObserver() {
    if (document.head) {
      if (pendingScaleArgs) applyViewportZoom(pendingScaleArgs[0], pendingScaleArgs[1]);
      return;
    }
    headObserver = new MutationObserver(() => {
      if (document.head) {
        if (headObserver) {
          headObserver.disconnect();
          headObserver = null;
        }
        if (pendingScaleArgs) applyViewportZoom(pendingScaleArgs[0], pendingScaleArgs[1]);
      }
    });
    headObserver.observe(document, { childList: true, subtree: true });
  }
  ensureHeadObserver();
  document.addEventListener('DOMContentLoaded', () => {
    if (headObserver) {
      headObserver.disconnect();
      headObserver = null;
    }
    if (pendingScaleArgs) applyViewportZoom(pendingScaleArgs[0], pendingScaleArgs[1]);
    else applyViewportZoom(lastZoomPct, lastDpW);
  });

  const pageWin = window.wrappedJSObject || window;

  function makePageFile(b64, mime, fileName) {
    const bin = atob(b64);
    const len = bin.length;
    const localU8 = new Uint8Array(len);
    for (let i = 0; i < len; i++) localU8[i] = bin.charCodeAt(i);
    if (typeof cloneInto === 'function') {
      const pageU8 = cloneInto(localU8, pageWin);
      const parts = new pageWin.Array();
      parts.push(pageU8);
      const opts = cloneInto({ type: mime }, pageWin);
      return new pageWin.File(parts, fileName, opts);
    }
    const u8 = new pageWin.Uint8Array(len);
    for (let i = 0; i < len; i++) u8[i] = localU8[i];
    const opts = new pageWin.Object();
    opts.type = mime;
    const parts = new pageWin.Array();
    parts.push(u8);
    return new pageWin.File(parts, fileName, opts);
  }

  function makePageDT(pageFile) {
    const dt = new pageWin.DataTransfer();
    dt.items.add(pageFile);
    return dt;
  }

  function makeEventInit(key, val) {
    const init = new pageWin.Object();
    init.bubbles = true;
    init.cancelable = true;
    init.composed = true;
    if (key) init[key] = val;
    return init;
  }

  function getComposerRoot() {
    const area = document.querySelector('input-area-v2, .input-area-container, rich-textarea, fieldset');
    if (!area) return null;
    const wrap = area.closest('.input-area-wrapper, .input-container, input-container, form') || area.parentElement || area;
    if (!wrap || wrap === document.body || wrap === document.documentElement) return area;
    return wrap;
  }

  function snapshotComposerPreviews() {
    const nodes = new Set();
    const srcs = new Set();
    const collect = (container, sels) => {
      if (!container) return;
      for (const s of sels) {
        let list;
        try { list = container.querySelectorAll(s); } catch { continue; }
        for (let i = 0; i < list.length; i++) {
          const el = list[i];
          nodes.add(el);
          if (el.tagName === 'IMG' && el.src) srcs.add(el.src);
        }
      }
    };

    const docSels = [
      'uploader-file-preview',
      'file-preview',
      'file-preview-chip',
      '.file-preview-container img',
      '.uploader-file-preview-container img',
      '[data-test-id*="file-preview" i]',
      '[data-test-id*="image-preview" i]',
      '[data-test-id*="cancel-upload" i]',
      'uploader-file-preview mat-progress-spinner',
      'uploader-file-preview [role="progressbar"]',
      'file-preview mat-progress-spinner',
      'file-preview [role="progressbar"]',
      '.file-preview-container mat-progress-spinner',
      '.file-preview-container [role="progressbar"]',
      '.uploader-file-preview-container mat-progress-spinner',
      '.uploader-file-preview-container [role="progressbar"]',
    ];
    collect(document, docSels);

    const root = getComposerRoot();
    if (root && root !== document.body && root !== document.documentElement) {
      const rootSels = [
        'img[src^="blob:"]',
        'img[src^="data:image/"]',
        'mat-progress-spinner',
        '[role="progressbar"]',
      ];
      collect(root, rootSels);
      try {
        const btns = root.querySelectorAll('button[aria-label]');
        for (let i = 0; i < btns.length; i++) {
          const btn = btns[i];
          const lbl = btn.getAttribute('aria-label') || '';
          if (/remove|удалить/i.test(lbl)) nodes.add(btn);
        }
      } catch {}
    }

    return { nodes, srcs };
  }

  function hasNewPreview(beforeSnap) {
    const now = snapshotComposerPreviews();
    for (const n of now.nodes) {
      if (!beforeSnap.nodes.has(n)) return true;
    }
    for (const s of now.srcs) {
      if (!beforeSnap.srcs.has(s)) return true;
    }
    return false;
  }

  function findEditor() {
    const sels = [
      'rich-textarea .ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      '[role="textbox"][contenteditable="true"]',
      '[contenteditable="true"]',
    ];
    for (const s of sels) {
      const el = document.querySelector(s);
      if (el) return el;
    }
    return null;
  }

  function findDropZone() {
    const sels = [
      'input-area-v2',
      '.input-area-container',
      'rich-textarea',
      '[role="textbox"][contenteditable="true"]',
    ];
    for (const s of sels) {
      const el = document.querySelector(s);
      if (el) return el;
    }
    return document.body;
  }

  function clearDropHighlight() {
    if (!activeDropEl) return;
    try {
      const raw = activeDropEl.wrappedJSObject || activeDropEl;
      raw.dispatchEvent(new pageWin.DragEvent('dragleave', makeEventInit()));
    } catch {}
    activeDropEl = null;
  }

  function abortActiveWait() {
    if (activeWaitAbort) {
      const fn = activeWaitAbort;
      activeWaitAbort = null;
      fn();
    }
  }

  function findImageFileInputs() {
    return Array.from(document.querySelectorAll('input[type="file"]')).filter((inp) => {
      if (inp.disabled) return false;
      const acc = (inp.accept || '').toLowerCase();
      if (
        acc &&
        !acc.includes('image') &&
        !acc.includes('*') &&
        !acc.includes('.webp') &&
        !acc.includes('.jpg') &&
        !acc.includes('.jpeg') &&
        !acc.includes('.png')
      ) {
        return false;
      }
      return true;
    });
  }

  function hasComposerMounted() {
    return !!(findEditor() || findImageFileInputs().length > 0);
  }

  function waitForComposer(maxWaitMs, gen) {
    if (gen !== attachGen) return Promise.resolve(false);
    if (hasComposerMounted()) return Promise.resolve(true);
    if (maxWaitMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const target = document.documentElement || document;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(tid);
        mo.disconnect();
        if (activeWaitAbort === cancelFn) activeWaitAbort = null;
        resolve(ok);
      };
      const cancelFn = () => finish(false);
      activeWaitAbort = cancelFn;
      const mo = new MutationObserver(() => {
        if (gen !== attachGen) { finish(false); return; }
        if (hasComposerMounted()) finish(true);
      });
      if (target) {
        mo.observe(target, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['contenteditable', 'disabled', 'role', 'accept'],
        });
      }
      const tid = setTimeout(() => {
        finish(gen === attachGen && hasComposerMounted());
      }, maxWaitMs);
    });
  }

  function waitPreviewMounted(beforeSnap, timeoutMs, gen) {
    if (gen !== attachGen) return Promise.resolve(false);
    if (hasNewPreview(beforeSnap)) return Promise.resolve(true);
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const root = document.body || document.documentElement;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(tid);
        mo.disconnect();
        if (activeWaitAbort === cancelFn) activeWaitAbort = null;
        resolve(ok);
      };
      const cancelFn = () => finish(false);
      activeWaitAbort = cancelFn;
      const mo = new MutationObserver(() => {
        if (gen !== attachGen) { finish(false); return; }
        if (hasNewPreview(beforeSnap)) finish(true);
      });
      if (root) {
        mo.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['src', 'class', 'aria-label', 'data-test-id', 'role'],
        });
      }
      const tid = setTimeout(() => {
        finish(gen === attachGen && hasNewPreview(beforeSnap));
      }, timeoutMs);
    });
  }

  function nextFrame() {
    return new Promise((r) => requestAnimationFrame(() => r()));
  }

  async function runAttach(reqId, b64, mime, fileName) {
    abortActiveWait();
    const gen = ++attachGen;
    clearDropHighlight();

    let pageFile;
    try {
      pageFile = makePageFile(b64, mime || 'image/webp', fileName || 'mathacademy-task.webp');
    } catch {
      try { port && port.postMessage({ type: 'attachResult', reqId, ok: false, method: 'decode-error' }); } catch {}
      return;
    }

    const deadline = performance.now() + 20000;
    const remainingMs = () => Math.max(0, Math.round(deadline - performance.now()));

    const composerWait = Math.min(14000, remainingMs());
    if (composerWait > 0) {
      await waitForComposer(composerWait, gen);
      if (gen !== attachGen) return;
    }

    const beforeSnap = snapshotComposerPreviews();

    // Stage 1: ClipboardEvent('paste') on unwrapped Quill editor
    let pasteDispatched = false;
    try {
      const ed = findEditor();
      if (ed && remainingMs() > 0) {
        const rawEd = ed.wrappedJSObject || ed;
        rawEd.focus();
        const dt = makePageDT(pageFile);
        const ev = new pageWin.ClipboardEvent('paste', makeEventInit('clipboardData', dt));
        rawEd.dispatchEvent(ev);
        pasteDispatched = true;
        const waitMs = Math.min(2400, remainingMs());
        if (await waitPreviewMounted(beforeSnap, waitMs, gen)) {
          try { port && port.postMessage({ type: 'attachResult', reqId, ok: true, method: 'paste' }); } catch {}
          return;
        }
        if (gen !== attachGen) return;
      }
    } catch {}

    if (pasteDispatched && remainingMs() > 0) {
      if (await waitPreviewMounted(beforeSnap, Math.min(250, remainingMs()), gen)) {
        try { port && port.postMessage({ type: 'attachResult', reqId, ok: true, method: 'paste' }); } catch {}
        return;
      }
      if (gen !== attachGen) return;
    }

    if (hasNewPreview(beforeSnap)) {
      try { port && port.postMessage({ type: 'attachResult', reqId, ok: true, method: 'paste' }); } catch {}
      return;
    }

    // Stage 2: DragEvent (dragenter/dragover -> next rAF -> drop) on input area
    try {
      const dz = findDropZone();
      if (dz && remainingMs() > 0) {
        activeDropEl = dz;
        const rawDz = dz.wrappedJSObject || dz;
        const dt1 = makePageDT(pageFile);
        rawDz.dispatchEvent(new pageWin.DragEvent('dragenter', makeEventInit('dataTransfer', dt1)));
        rawDz.dispatchEvent(new pageWin.DragEvent('dragover', makeEventInit('dataTransfer', dt1)));
        await nextFrame();
        if (gen !== attachGen) { clearDropHighlight(); return; }
        if (hasNewPreview(beforeSnap)) {
          clearDropHighlight();
          try { port && port.postMessage({ type: 'attachResult', reqId, ok: true, method: 'paste' }); } catch {}
          return;
        }
        const dt2 = makePageDT(pageFile);
        rawDz.dispatchEvent(new pageWin.DragEvent('drop', makeEventInit('dataTransfer', dt2)));
        const waitMs = Math.min(1500, remainingMs());
        if (await waitPreviewMounted(beforeSnap, waitMs, gen)) {
          activeDropEl = null;
          try { port && port.postMessage({ type: 'attachResult', reqId, ok: true, method: 'drop' }); } catch {}
          return;
        }
        clearDropHighlight();
        if (gen !== attachGen) return;
      }
    } catch {
      clearDropHighlight();
    }

    if (hasNewPreview(beforeSnap)) {
      try { port && port.postMessage({ type: 'attachResult', reqId, ok: true, method: 'drop' }); } catch {}
      return;
    }

    // Stage 3: hidden <input type="file"> (per-input try/catch, skip disabled/non-image inputs, cap at 3)
    const inputs = findImageFileInputs().slice(0, 3);

    for (let idx = 0; idx < inputs.length; idx++) {
      if (gen !== attachGen) return;
      const rem = remainingMs();
      if (rem <= 0) break;
      const inp = inputs[idx];
      try {
        const rawInp = inp.wrappedJSObject || inp;
        const dt = makePageDT(pageFile);
        rawInp.files = dt.files;
        rawInp.dispatchEvent(new pageWin.Event('input', makeEventInit()));
        rawInp.dispatchEvent(new pageWin.Event('change', makeEventInit()));
        const perInputWait = Math.min(1100, rem, Math.max(300, Math.floor(rem / (inputs.length - idx))));
        if (await waitPreviewMounted(beforeSnap, perInputWait, gen)) {
          try { port && port.postMessage({ type: 'attachResult', reqId, ok: true, method: 'file-input' }); } catch {}
          return;
        }
      } catch {}
    }

    if (gen === attachGen) {
      const ok = hasNewPreview(beforeSnap);
      try { port && port.postMessage({ type: 'attachResult', reqId, ok, method: ok ? 'file-input' : 'exhausted' }); } catch {}
    }
  }

  const RECONNECT_DELAYS = [250, 600, 1400, 2500, 4000, 5000, 5000, 5000, 5000, 5000];
  function scheduleReconnect() {
    if (pageHidden || pageUnloading || port || reconnectAttempts >= 10) return;
    const d = RECONNECT_DELAYS[reconnectAttempts++] || 5000;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = 0;
      connect();
    }, d);
  }

  function connect() {
    if (port || pageHidden || pageUnloading) return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = 0;
    }
    try {
      const p = nativeRuntime.connectNative('matGemini');
      port = p;
      p.onMessage.addListener((m) => {
        // Reset backoff ONLY after Kotlin actually delivers a message (prevents infinite 200ms loop!)
        reconnectAttempts = 0;
        if (!m || typeof m !== 'object') return;
        if (m.type === 'setZoom') {
          applyViewportZoom(m.pct, m.dpW);
          cacheScale(lastZoomPct, Math.round(lastDpW));
        } else if (m.type === 'attachImage') {
          runAttach(m.reqId, m.b64, m.mime, m.fileName);
        } else if (m.type === 'cancelAttach') {
          attachGen++;
          abortActiveWait();
          clearDropHighlight();
        }
      });
      p.onDisconnect.addListener(() => {
        if (port === p) {
          port = null;
          attachGen++;
          abortActiveWait();
          clearDropHighlight();
        }
        scheduleReconnect();
      });
    } catch {
      port = null;
      scheduleReconnect();
    }
  }

  connect();
  window.addEventListener('pagehide', (e) => {
    pageHidden = true;
    pageUnloading = !(e && e.persisted);
    clearTimeout(reconnectTimer);
    reconnectTimer = 0;
    attachGen++;
    abortActiveWait();
    clearDropHighlight();
    if (port) {
      const p = port;
      port = null;
      try { p.disconnect(); } catch {}
    }
  });
  window.addEventListener('pageshow', () => {
    pageHidden = false;
    pageUnloading = false;
    reconnectAttempts = 0;
    if (!port) connect();
  }, { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !port && !pageHidden && !pageUnloading) {
      reconnectAttempts = 0;
      connect();
    }
  }, { passive: true });
  window.addEventListener('online', () => {
    if (!port && !pageHidden && !pageUnloading) {
      reconnectAttempts = 0;
      connect();
    }
  }, { passive: true });
  window.addEventListener('focus', () => {
    if (!port && !pageHidden && !pageUnloading) {
      reconnectAttempts = 0;
      connect();
    }
  }, { passive: true });
})();
