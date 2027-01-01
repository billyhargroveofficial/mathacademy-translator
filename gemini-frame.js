'use strict';
// Скрипт внутри встроенного iframe gemini.google.com (ТОЛЬКО когда открыт внутри MathAcademy!).
// Обычные вкладки gemini.google.com вообще не затрагиваются.
// 1. Нативный Retina-масштаб текста/UI через CSS zoom + Chrome 128+ / Firefox 128+ фиксы CDK Overlay и 100dvh.
// 2. Приём скриншота активной задачи (через tab-scoped релей background.js, без window.postMessage) и вставка в диалог Gemini.
(() => {
  if (window.top === window.self || window.parent !== window.top) return;
  if (window.__matGeminiFrameLoaded) return;
  window.__matGeminiFrameLoaded = true;

  const api = globalThis.browser ?? globalThis.chrome;
  const MA_ORIGIN_RE = /^https:\/\/([^.]+\.)?mathacademy\.com$/i;
  const STORAGE_KEY = 'matGemZoom';
  const DEFAULT_ZOOM = 0.85;
  const ALLOWED_MIMES = new Set(['image/webp', 'image/png', 'image/jpeg']);
  const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
  const ATTACH_DEADLINE_MS = 11000;

  let verifiedMaParent = false;
  let aborted = false;
  let styleEl = null;
  let zoomStorageBound = false;
  let currentZoom = DEFAULT_ZOOM;
  let attachGen = 0;
  let activeDropEl = null;
  let activeWaitAbort = null;

  // Синхронная проверка предка (location.ancestorOrigins — Chrome/Vivaldi, document.referrer — фолбэк) для 0-FOUC зума
  let syncHintMaParent = false;
  try {
    const ancList = location.ancestorOrigins;
    if (ancList && ancList.length > 0) {
      const topAnc = ancList[ancList.length - 1];
      if (MA_ORIGIN_RE.test(ancList[0]) && MA_ORIGIN_RE.test(topAnc)) syncHintMaParent = true;
    } else if (document.referrer) {
      const refOrigin = new URL(document.referrer).origin;
      if (MA_ORIGIN_RE.test(refOrigin)) syncHintMaParent = true;
    }
  } catch {}

  function ensureZoomStyle() {
    if (aborted) return;
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'mat-gem-zoom-style';
      styleEl.textContent = `
        html {
          zoom: var(--mat-gem-zoom, ${DEFAULT_ZOOM}) !important;
          height: calc(100vh / var(--mat-gem-zoom, ${DEFAULT_ZOOM})) !important;
          height: calc(100dvh / var(--mat-gem-zoom, ${DEFAULT_ZOOM})) !important;
          overscroll-behavior: contain;
        }
        body, chat-app, #app-root {
          height: 100% !important;
          min-height: 100% !important;
          overscroll-behavior: contain;
        }
        .cdk-overlay-container {
          zoom: calc(1 / var(--mat-gem-zoom, ${DEFAULT_ZOOM})) !important;
        }
      `;
    }
    const host = document.head || document.documentElement;
    if (host && styleEl.parentNode !== host) {
      host.appendChild(styleEl);
    }
  }

  function removeZoomStyle() {
    if (styleEl && styleEl.parentNode) {
      styleEl.remove();
    }
    styleEl = null;
    try {
      document.documentElement.style.removeProperty('--mat-gem-zoom');
    } catch {}
  }

  function applyZoom(val) {
    if (aborted) return;
    const num = Number(val);
    const z = Number.isFinite(num) ? Math.min(1.2, Math.max(0.55, num)) : DEFAULT_ZOOM;
    currentZoom = z;
    document.documentElement.style.setProperty('--mat-gem-zoom', String(z));
  }

  function bindZoomStorage() {
    if (zoomStorageBound || aborted) return;
    zoomStorageBound = true;
    try {
      Promise.resolve(api?.storage?.local?.get(STORAGE_KEY)).then((res) => {
        if (!aborted && res && res[STORAGE_KEY] != null) applyZoom(res[STORAGE_KEY]);
      }).catch(() => {});
      api?.storage?.onChanged?.addListener((changes, area) => {
        if (!aborted && area === 'local' && changes[STORAGE_KEY]) applyZoom(changes[STORAGE_KEY].newValue);
      });
    } catch {}
  }

  if (syncHintMaParent) {
    ensureZoomStyle();
    applyZoom(DEFAULT_ZOOM);
    bindZoomStorage();
  }

  function notifyReady() {
    if (!verifiedMaParent || aborted) return;
    try {
      Promise.resolve(api?.runtime?.sendMessage?.({ type: 'gemFrameReady' })).catch(() => {});
    } catch {}
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

  async function verifyBoot() {
    let res = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await Promise.resolve(api?.runtime?.sendMessage?.({ type: 'gemFrameBoot' }));
        if (res && typeof res === 'object' && 'isMaParent' in res) break;
      } catch {}
      if (attempt < 2) await sleep(250 * (attempt + 1));
    }
    if (!res?.isMaParent) {
      aborted = true;
      verifiedMaParent = false;
      removeZoomStyle();
      return false;
    }
    verifiedMaParent = true;
    ensureZoomStyle();
    applyZoom(currentZoom);
    bindZoomStorage();
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        ensureZoomStyle();
        notifyReady();
      }, { once: true });
    } else {
      ensureZoomStyle();
      notifyReady();
    }
    window.addEventListener('load', () => {
      ensureZoomStyle();
      notifyReady();
    }, { once: true });
    return true;
  }

  const bootPromise = verifyBoot();

  // Firefox Xray-совместимое создание File / DataTransfer / Event в page-мире (на Chrome pageWin === window)
  const pageWin = window.wrappedJSObject || window;

  function decodeDataUrl(dataUrl, expectedMime) {
    if (typeof dataUrl !== 'string') return null;
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return null;
    const head = dataUrl.slice(0, comma);
    const m = /^data:([^;]+);base64$/i.exec(head);
    if (!m) return null;
    const mime = (expectedMime && ALLOWED_MIMES.has(expectedMime)) ? expectedMime : m[1].toLowerCase();
    if (!ALLOWED_MIMES.has(mime)) return null;
    const b64 = dataUrl.slice(comma + 1);
    const bin = atob(b64);
    const len = bin.length;
    if (len <= 0 || len > MAX_IMAGE_BYTES) return null;
    const u8 = new Uint8Array(len);
    for (let i = 0; i < len; i++) u8[i] = bin.charCodeAt(i);
    return { u8, mime };
  }

  function makePageFile(localU8, mime, fileName) {
    if (typeof cloneInto === 'function' && window.wrappedJSObject) {
      const pageU8 = cloneInto(localU8, pageWin);
      const parts = new pageWin.Array();
      parts.push(pageU8);
      const opts = cloneInto({ type: mime }, pageWin);
      return new pageWin.File(parts, fileName, opts);
    }
    if (window.wrappedJSObject) {
      const u8 = new pageWin.Uint8Array(localU8.length);
      for (let i = 0; i < localU8.length; i++) u8[i] = localU8[i];
      const parts = new pageWin.Array();
      parts.push(u8);
      const opts = new pageWin.Object();
      opts.type = mime;
      return new pageWin.File(parts, fileName, opts);
    }
    return new File([localU8], fileName, { type: mime });
  }

  function makePageDT(pageFile) {
    const dt = new pageWin.DataTransfer();
    dt.items.add(pageFile);
    return dt;
  }

  function makeEventInit(key, val) {
    if (window.wrappedJSObject) {
      const init = new pageWin.Object();
      init.bubbles = true;
      init.cancelable = true;
      init.composed = true;
      if (key) init[key] = val;
      return init;
    }
    const init = { bubbles: true, cancelable: true, composed: true };
    if (key) init[key] = val;
    return init;
  }

  function findEditor() {
    return (
      document.querySelector('rich-textarea .ql-editor[contenteditable="true"]')
      || document.querySelector('div.ql-editor[contenteditable="true"]')
      || document.querySelector('rich-textarea [contenteditable="true"]')
      || document.querySelector('[role="textbox"][contenteditable="true"]')
      || document.querySelector('[contenteditable="true"]')
    );
  }

  function findImageFileInputs() {
    const out = [];
    for (const inp of document.querySelectorAll('input[type="file"]')) {
      if (inp.disabled) continue;
      const acc = (inp.getAttribute('accept') || '').toLowerCase().trim();
      if (acc && !/(?:image\/|\*\/\*|\.(?:png|webp|jpe?g)\b)/.test(acc)) continue;
      out.push(inp);
      if (out.length >= 3) break;
    }
    return out;
  }

  function hasComposerReady() {
    return !!(findEditor() || findImageFileInputs().length > 0);
  }

  function getComposerRoot() {
    const area = document.querySelector('input-area-v2, .input-area-container, fieldset, rich-textarea');
    if (!area) return null;
    const wrap = area.closest('.input-area-wrapper, form');
    if (wrap && wrap !== document.body && wrap !== document.documentElement) return wrap;
    if (area.parentElement && area.parentElement !== document.body && area.parentElement !== document.documentElement) {
      return area.parentElement;
    }
    return area;
  }

  function snapshotComposerPreviews() {
    const nodes = new Set();
    const srcs = new Set();
    const explicitSels = [
      'uploader-file-preview',
      'file-preview',
      'file-preview-chip',
      '.file-preview-container img',
      '.uploader-file-preview-container img',
      '[data-test-id*="file-preview" i]',
      '[data-test-id*="image-preview" i]',
      '[data-test-id*="cancel-upload" i]',
    ];
    for (const s of explicitSels) {
      let list;
      try { list = document.querySelectorAll(s); } catch { continue; }
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        nodes.add(el);
        if (el.tagName === 'IMG' && el.src) srcs.add(el.src);
      }
    }
    const scope = getComposerRoot();
    if (scope) {
      const scopedSels = [
        'img[src^="blob:"]',
        'img[src^="data:image/"]',
        '[role="progressbar"]',
        'mat-progress-spinner',
      ];
      for (const s of scopedSels) {
        let list;
        try { list = scope.querySelectorAll(s); } catch { continue; }
        for (let i = 0; i < list.length; i++) {
          const el = list[i];
          nodes.add(el);
          if (el.tagName === 'IMG' && el.src) srcs.add(el.src);
        }
      }
      const labelBtns = scope.querySelectorAll('button[aria-label]');
      for (let i = 0; i < labelBtns.length; i++) {
        if (/remove|удалить/i.test(labelBtns[i].getAttribute('aria-label') || '')) {
          nodes.add(labelBtns[i]);
        }
      }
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

  function waitForComposer(maxWaitMs, gen) {
    if (gen !== attachGen) return Promise.resolve(false);
    if (hasComposerReady()) return Promise.resolve(true);
    if (maxWaitMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      let obs = null;
      let poll = 0;
      let timer = 0;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        try { obs?.disconnect(); } catch {}
        if (activeWaitAbort === cancelFn) activeWaitAbort = null;
        resolve(ok);
      };
      const cancelFn = () => finish(false);
      activeWaitAbort = cancelFn;
      const check = () => {
        if (gen !== attachGen) { finish(false); return; }
        if (hasComposerReady()) finish(true);
      };
      try {
        obs = new MutationObserver(check);
        obs.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['contenteditable', 'disabled', 'role'],
        });
      } catch {}
      poll = setInterval(check, 200);
      timer = setTimeout(() => finish(gen === attachGen && hasComposerReady()), maxWaitMs);
    });
  }

  function waitForPreview(beforeSnap, timeoutMs, gen) {
    if (gen !== attachGen) return Promise.resolve(false);
    if (hasNewPreview(beforeSnap)) return Promise.resolve(true);
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      let obs = null;
      let poll = 0;
      let timer = 0;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        try { obs?.disconnect(); } catch {}
        if (activeWaitAbort === cancelFn) activeWaitAbort = null;
        resolve(ok);
      };
      const cancelFn = () => finish(false);
      activeWaitAbort = cancelFn;
      const check = () => {
        if (gen !== attachGen) { finish(false); return; }
        if (hasNewPreview(beforeSnap)) finish(true);
      };
      try {
        const target = document.body || document.documentElement;
        if (target) {
          obs = new MutationObserver(check);
          obs.observe(target, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['src', 'class', 'aria-label', 'data-test-id', 'role'],
          });
        }
      } catch {}
      poll = setInterval(check, 150);
      timer = setTimeout(() => finish(gen === attachGen && hasNewPreview(beforeSnap)), timeoutMs);
    });
  }

  async function blobToPng(blob) {
    if (blob.type === 'image/png') return blob;
    if (typeof createImageBitmap === 'function') {
      const bmp = await createImageBitmap(blob);
      try {
        const canvas = document.createElement('canvas');
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bmp, 0, 0);
        const png = await new Promise((r) => canvas.toBlob(r, 'image/png'));
        if (png) return png;
      } finally {
        try { bmp.close(); } catch {}
      }
    }
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = objUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || 1;
      canvas.height = img.naturalHeight || 1;
      canvas.getContext('2d').drawImage(img, 0, 0);
      const png = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      if (!png) throw new Error('png-encode-failed');
      return png;
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  }

  async function attachImage(dataUrl, rawMime, rawFilename) {
    abortActiveWait();
    const gen = ++attachGen;
    clearDropHighlight();

    const decoded = decodeDataUrl(dataUrl, rawMime);
    if (!decoded) {
      return { ok: false, error: 'invalid-image' };
    }
    const { u8, mime } = decoded;
    const defaultName = mime === 'image/png'
      ? 'mathacademy-task.png'
      : mime === 'image/jpeg'
        ? 'mathacademy-task.jpg'
        : 'mathacademy-task.webp';
    const fileName = (typeof rawFilename === 'string' && rawFilename.trim()) ? rawFilename.trim() : defaultName;

    let pageFile;
    try {
      pageFile = makePageFile(u8, mime, fileName);
    } catch {
      return { ok: false, error: 'file-create-failed' };
    }

    const deadline = performance.now() + ATTACH_DEADLINE_MS;
    const remainingMs = () => Math.max(0, Math.round(deadline - performance.now()));

    const composerWait = Math.min(6000, remainingMs());
    if (composerWait > 0) {
      await waitForComposer(composerWait, gen);
      if (gen !== attachGen) return { ok: false, cancelled: true };
    }

    const beforeSnap = snapshotComposerPreviews();
    const editor = findEditor();

    // 1. Primary: нативный ClipboardEvent('paste') на редактор Gemini
    if (editor && remainingMs() > 0) {
      try {
        const rawEd = editor.wrappedJSObject || editor;
        rawEd.focus();
        const pasteEvt = new pageWin.ClipboardEvent('paste', makeEventInit('clipboardData', makePageDT(pageFile)));
        rawEd.dispatchEvent(pasteEvt);
        const waitMs = Math.min(2200, remainingMs());
        if (await waitForPreview(beforeSnap, waitMs, gen)) return { ok: true, method: 'paste' };
        if (gen !== attachGen) return { ok: false, cancelled: true };
        if (remainingMs() > 0 && await waitForPreview(beforeSnap, Math.min(200, remainingMs()), gen)) {
          return { ok: true, method: 'paste' };
        }
        if (gen !== attachGen) return { ok: false, cancelled: true };
      } catch {}
    }

    if (hasNewPreview(beforeSnap)) return { ok: true, method: 'paste' };

    // 2. Fallback 1: DragEvent('drop') на область ввода (с nextFrame перед drop)
    const dropTarget = document.querySelector('input-area-v2, .input-area-container, rich-textarea') || editor || document.body;
    if (dropTarget && remainingMs() > 0) {
      activeDropEl = dropTarget;
      const rawDz = dropTarget.wrappedJSObject || dropTarget;
      let attached = false;
      try {
        const dt1 = makePageDT(pageFile);
        for (const type of ['dragenter', 'dragover']) {
          rawDz.dispatchEvent(new pageWin.DragEvent(type, makeEventInit('dataTransfer', dt1)));
        }
        await nextFrame();
        if (gen !== attachGen) { clearDropHighlight(); return { ok: false, cancelled: true }; }
        if (hasNewPreview(beforeSnap)) {
          clearDropHighlight();
          return { ok: true, method: 'paste' };
        }
        const dt2 = makePageDT(pageFile);
        rawDz.dispatchEvent(new pageWin.DragEvent('drop', makeEventInit('dataTransfer', dt2)));
        if (await waitForPreview(beforeSnap, Math.min(1200, remainingMs()), gen)) {
          attached = true;
          activeDropEl = null;
          return { ok: true, method: 'drop' };
        }
      } catch {} finally {
        if (!attached) clearDropHighlight();
      }
      if (gen !== attachGen) return { ok: false, cancelled: true };
    }

    if (hasNewPreview(beforeSnap)) return { ok: true, method: 'drop' };

    // 3. Fallback 2: отфильтрованные input[type="file"] (до 3 активных для изображений)
    const inputs = findImageFileInputs();
    for (let idx = 0; idx < inputs.length; idx++) {
      if (gen !== attachGen) return { ok: false, cancelled: true };
      const rem = remainingMs();
      if (rem <= 0) break;
      const fileInput = inputs[idx];
      try {
        const rawInp = fileInput.wrappedJSObject || fileInput;
        rawInp.files = makePageDT(pageFile).files;
        rawInp.dispatchEvent(new pageWin.Event('input', makeEventInit()));
        rawInp.dispatchEvent(new pageWin.Event('change', makeEventInit()));
        const perInputWait = Math.min(1100, rem, Math.max(300, Math.floor(rem / (inputs.length - idx))));
        if (await waitForPreview(beforeSnap, perInputWait, gen)) return { ok: true, method: 'file-input' };
      } catch {}
    }

    if (gen !== attachGen) return { ok: false, cancelled: true };
    if (hasNewPreview(beforeSnap)) return { ok: true, method: 'file-input' };

    // 4. Fallback 3: запись PNG в системный буфер обмена из сфокусированного iframe (WebP -> PNG)
    try {
      if (navigator.clipboard?.write && typeof ClipboardItem === 'function') {
        const blob = new Blob([u8], { type: mime });
        const pngBlob = await blobToPng(blob);
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
        return { ok: false, copiedToClipboard: true, method: 'clipboard' };
      }
    } catch {}

    return { ok: false, method: editor ? 'paste-unverified' : 'no-editor' };
  }

  // Пересылаем Alt+Shift+G в родительский портал через background.js
  window.addEventListener('keydown', (e) => {
    if (!verifiedMaParent || aborted) return;
    if (e.altKey && e.shiftKey && e.code === 'KeyG') {
      if (e.repeat) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      try {
        Promise.resolve(api?.runtime?.sendMessage?.({ type: 'gemFrameToggle' })).catch(() => {});
      } catch {}
    }
  }, true);

  // RPC от background.js (tab-scoped relay — без window.postMessage)
  api?.runtime?.onMessage?.addListener((msg, _sender, sendResponse) => {
    if (aborted || msg?.type !== 'matGemFrameRpc') return;
    const exec = async () => {
      if (!verifiedMaParent) {
        const ok = await bootPromise;
        if (!ok || aborted) return null;
      }
      if (msg.cmd === 'ping') {
        notifyReady();
        return { ok: true };
      }
      if (msg.cmd === 'zoom') {
        applyZoom(msg.zoom);
        return { ok: true };
      }
      if (msg.cmd === 'attach' && msg.dataUrl) {
        return attachImage(msg.dataUrl, msg.mime, msg.filename);
      }
      return { ok: false, error: 'unknown-cmd' };
    };
    exec()
      .then((res) => sendResponse(res || { ok: false, error: 'aborted' }))
      .catch(() => sendResponse({ ok: false, error: 'rpc-failed' }));
    return true;
  });
})();
