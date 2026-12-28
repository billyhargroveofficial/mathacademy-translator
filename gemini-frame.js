'use strict';
// Скрипт внутри встроенного iframe gemini.google.com (ТОЛЬКО когда открыт внутри MathAcademy!).
// Обычные вкладки gemini.google.com вообще не затрагиваются.
// 1. Нативный Retina-масштаб текста/UI через CSS zoom + Chrome 128+ фиксы CDK Overlay и 100dvh.
// 2. Приём PNG-скриншота активной задачи (включая рукописные записи draw.js) и вставка прямо в диалог Gemini.
(() => {
  if (window.top === window.self) return;
  const anc = document.ancestorOrigins?.[0] || '';
  if (anc && !/^https:\/\/([^.]+\.)?mathacademy\.com$/i.test(anc)) return;
  if (window.__matGeminiFrameLoaded) return;
  window.__matGeminiFrameLoaded = true;

  const api = globalThis.browser ?? globalThis.chrome;
  const STORAGE_KEY = 'matGemZoom';
  const DEFAULT_ZOOM = 0.85;

  const style = document.createElement('style');
  style.id = 'mat-gem-zoom-style';
  style.textContent = `
    html {
      zoom: var(--mat-gem-zoom, ${DEFAULT_ZOOM}) !important;
    }
    .cdk-overlay-container {
      zoom: calc(1 / var(--mat-gem-zoom, ${DEFAULT_ZOOM})) !important;
    }
  `;
  (document.head || document.documentElement).appendChild(style);

  function applyZoom(val) {
    const num = Number(val);
    const z = Number.isFinite(num) ? Math.min(1.2, Math.max(0.55, num)) : DEFAULT_ZOOM;
    document.documentElement.style.setProperty('--mat-gem-zoom', String(z));
  }

  applyZoom(DEFAULT_ZOOM);
  try {
    api?.storage?.local?.get(STORAGE_KEY, (res) => {
      if (api?.runtime?.lastError) return;
      if (res && res[STORAGE_KEY] != null) applyZoom(res[STORAGE_KEY]);
    });
    api?.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'local' && changes[STORAGE_KEY]) applyZoom(changes[STORAGE_KEY].newValue);
    });
  } catch {}

  function findEditor() {
    return (
      document.querySelector('rich-textarea .ql-editor[contenteditable="true"]')
      || document.querySelector('div.ql-editor[contenteditable="true"]')
      || document.querySelector('rich-textarea [contenteditable="true"]')
      || document.querySelector('[role="textbox"][contenteditable="true"]')
      || document.querySelector('[contenteditable="true"]')
    );
  }

  function countPreviews() {
    return document.querySelectorAll(
      'uploader-file-preview, [data-test-id*="file-preview"], .file-preview, img[src^="blob:"], img[src^="data:image/"]'
    ).length;
  }

  async function waitForPreview(before, tries = 3, stepMs = 220) {
    for (let i = 0; i < tries; i++) {
      await new Promise((r) => setTimeout(r, stepMs));
      if (countPreviews() > before) return true;
    }
    return false;
  }

  async function attachImage(buffer, mime, filename) {
    const blob = new Blob([buffer], { type: mime || 'image/png' });
    const name = filename || 'mathacademy-task.png';
    const makeDt = () => {
      const dt = new DataTransfer();
      dt.items.add(new File([blob], name, { type: blob.type }));
      return dt;
    };

    const before = countPreviews();
    const editor = findEditor();

    // 1. Primary: нативный ClipboardEvent('paste') на редактор Gemini
    if (editor) {
      try {
        editor.focus();
        const pasteEvt = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: makeDt(),
        });
        editor.dispatchEvent(pasteEvt);
        if (await waitForPreview(before, 3, 220)) return { ok: true, method: 'paste' };
      } catch {}
    }

    // 2. Fallback 1: DragEvent('drop') на область ввода
    const dropTarget = document.querySelector('input-area-v2, .input-area-container, rich-textarea') || editor || document.body;
    if (dropTarget) {
      const dt = makeDt();
      let attached = false;
      try {
        for (const type of ['dragenter', 'dragover', 'drop']) {
          const ev = new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
          });
          dropTarget.dispatchEvent(ev);
        }
        if (await waitForPreview(before, 3, 220)) {
          attached = true;
          return { ok: true, method: 'drop' };
        }
      } catch {} finally {
        if (!attached) {
          try {
            dropTarget.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer: dt }));
          } catch {}
        }
      }
    }

    // 3. Fallback 2: скрытый input[type="file"]
    const fileInput = document.querySelector('input[type="file"]');
    if (fileInput) {
      try {
        fileInput.files = makeDt().files;
        fileInput.dispatchEvent(new Event('input', { bubbles: true }));
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        if (await waitForPreview(before, 3, 220)) return { ok: true, method: 'file-input' };
      } catch {}
    }

    return { ok: false, method: editor ? 'paste-unverified' : 'no-editor' };
  }

  window.addEventListener('message', async (e) => {
    if (!/^https:\/\/([^.]+\.)?mathacademy\.com$/i.test(e.origin)) return;
    const data = e.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'mat-gem-zoom') {
      applyZoom(data.zoom);
    } else if (data.type === 'mat-gem-attach-image' && data.buffer) {
      const res = await attachImage(data.buffer, data.mime, data.filename);
      try {
        window.parent.postMessage({ type: 'mat-gem-attach-result', reqId: data.reqId, ...res }, e.origin);
      } catch {}
    }
  });
})();
