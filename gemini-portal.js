'use strict';
// Плавающий портал gemini.google.com прямо внутри MathAcademy.
// Открывается кнопкой «✦ Gemini» слева снизу (рядом с Calc) или клавишей Alt+Shift+G.
// Поддерживает:
//   - нативную крутилку масштаба текста (60%–115%, дефолт 85%, колесо мыши ±5%, клик по % → сброс 100%)
//   - кнопку 📸: снимает последнюю активную задачу ВМЕСТЕ с рукописными записями draw.js и вставляет PNG прямо в диалог Gemini
//   - ленивую загрузку iframe и сохранение чата при сворачивании
(() => {
  if (window.__matGeminiPortalLoaded) return;
  if (!/(^|\.)mathacademy\.com$/.test(location.hostname)) return;
  if (window.top !== window.self) return;
  window.__matGeminiPortalLoaded = true;

  const api = globalThis.browser ?? globalThis.chrome;
  const URL_GEMINI = 'https://gemini.google.com/app';
  const GEMINI_ORIGIN = 'https://gemini.google.com';
  const POS_KEY = 'mat-gem-rect-v1';
  const ZOOM_KEY = 'mat-gem-zoom-v1';
  const STORAGE_ZOOM_KEY = 'matGemZoom';
  const DEFAULT_ZOOM = 85;
  const MIN_ZOOM = 60;
  const MAX_ZOOM = 115;

  const root = document.createElement('div');
  root.id = 'mat-gem-ui';
  root.className = 'notranslate mat-gem-hidden';
  root.setAttribute('data-mat-gem', '1');

  const isDark = () =>
    document.documentElement.classList.contains('mat-dark')
    || document.documentElement.getAttribute('data-mat-winter') === 'dark';

  const syncTheme = () => {
    root.dataset.theme = isDark() ? 'dark' : 'light';
  };
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-mat-winter'],
  });

  // Кнопка-пилюля рядом с Calc
  const toggleBtn = document.createElement('button');
  toggleBtn.id = 'mat-gem-toggle';
  toggleBtn.type = 'button';
  toggleBtn.title = 'Портал Gemini (Alt+Shift+G)';
  toggleBtn.innerHTML =
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2c.5 5.2 4.8 9.5 10 10-5.2.5-9.5 4.8-10 10-.5-5.2-4.8-9.5-10-10 5.2-.5 9.5-4.8 10-10z"/></svg>'
    + '<span>Gemini</span>';

  const CAM_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>';

  // Плавающая панель
  const panel = document.createElement('div');
  panel.id = 'mat-gem-panel';
  panel.innerHTML = `
    <div id="mat-gem-head" title="Перетащить окно">
      <span class="mgem-title"><span class="mgem-dot"></span>Gemini</span>
      <div class="mgem-zoom" title="Масштаб текста Gemini (колёсико ±5%)">
        <input type="range" class="mgem-zoom-range" min="${MIN_ZOOM}" max="${MAX_ZOOM}" step="5" value="${DEFAULT_ZOOM}" aria-label="Масштаб Gemini">
        <button type="button" class="mgem-zoom-val" data-act="zoom-reset" title="Сбросить масштаб на 100%">${DEFAULT_ZOOM}%</button>
      </div>
      <div class="mgem-actions">
        <button type="button" class="mgem-btn mgem-shot" data-act="shot" title="Прикрепить скрин активной задачи + пометки в чат (Shift+клик — весь экран)">${CAM_ICON}</button>
        <button type="button" class="mgem-btn" data-act="size" title="Компактный / Широкий">⤢</button>
        <button type="button" class="mgem-btn" data-act="reload" title="Обновить Gemini">↻</button>
        <button type="button" class="mgem-btn" data-act="tab" title="Открыть в отдельной вкладке">↗</button>
        <button type="button" class="mgem-btn" data-act="close" title="Свернуть (Alt+Shift+G)">✕</button>
      </div>
    </div>
    <div id="mat-gem-body"></div>
    <div class="mgem-resize mgem-resize-tl" data-dir="tl"></div>
    <div class="mgem-resize mgem-resize-br" data-dir="br"></div>
  `;

  const head = panel.querySelector('#mat-gem-head');
  const body = panel.querySelector('#mat-gem-body');
  const zoomWrap = panel.querySelector('.mgem-zoom');
  const zoomRange = panel.querySelector('.mgem-zoom-range');
  const zoomValBtn = panel.querySelector('.mgem-zoom-val');
  const shotBtn = panel.querySelector('.mgem-shot');

  let frame = null;
  let open = false;
  let wide = false;
  let zoomPct = (() => {
    try {
      const saved = parseInt(localStorage.getItem(ZOOM_KEY) || '', 10);
      if (saved >= MIN_ZOOM && saved <= MAX_ZOOM) return saved;
    } catch {}
    return DEFAULT_ZOOM;
  })();

  function postZoomToFrame() {
    if (!frame?.contentWindow) return;
    try {
      frame.contentWindow.postMessage({ type: 'mat-gem-zoom', zoom: zoomPct / 100 }, GEMINI_ORIGIN);
    } catch {}
  }

  let saveZoomTimer = null;
  function setZoom(pct, persist = true) {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(pct / 5) * 5));
    zoomPct = clamped;
    zoomRange.value = String(clamped);
    zoomValBtn.textContent = `${clamped}%`;
    const fillPct = ((clamped - MIN_ZOOM) / (MAX_ZOOM - MIN_ZOOM)) * 100;
    zoomRange.style.setProperty('--mgem-pct', `${fillPct}%`);
    postZoomToFrame();
    if (persist) {
      try { localStorage.setItem(ZOOM_KEY, String(clamped)); } catch {}
      clearTimeout(saveZoomTimer);
      saveZoomTimer = setTimeout(() => {
        try { api?.storage?.local?.set({ [STORAGE_ZOOM_KEY]: clamped / 100 }, () => { void api?.runtime?.lastError; }); } catch {}
      }, 120);
    }
  }
  setZoom(zoomPct, false);

  // Синхронизируем стартовое значение в chrome.storage.local для document_start фрейма
  try {
    api?.storage?.local?.get(STORAGE_ZOOM_KEY, (res) => {
      if (api?.runtime?.lastError) return;
      if (res && typeof res[STORAGE_ZOOM_KEY] === 'number') {
        setZoom(Math.round(res[STORAGE_ZOOM_KEY] * 100), false);
      } else {
        api?.storage?.local?.set({ [STORAGE_ZOOM_KEY]: zoomPct / 100 }, () => { void api?.runtime?.lastError; });
      }
    });
  } catch {}

  zoomRange.addEventListener('pointerdown', (e) => e.stopPropagation());
  zoomRange.addEventListener('input', () => setZoom(parseInt(zoomRange.value, 10), true));
  zoomRange.addEventListener('change', () => {
    setZoom(parseInt(zoomRange.value, 10), true);
    zoomRange.blur();
  });
  zoomRange.addEventListener('pointerup', () => zoomRange.blur());

  zoomWrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const dir = e.deltaY < 0 ? 5 : -5;
    setZoom(zoomPct + dir, true);
  }, { passive: false });

  function clampPanelToViewport() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const curW = parseFloat(panel.style.width) || panel.offsetWidth || 440;
    const curH = parseFloat(panel.style.height) || panel.offsetHeight || 620;
    const w = Math.min(curW, Math.max(280, vw - 24));
    const h = Math.min(curH, Math.max(260, vh - 24));
    if (w !== curW) panel.style.width = `${w}px`;
    if (h !== curH) panel.style.height = `${h}px`;
    if (!panel.style.left || panel.style.left === 'auto') {
      const safeRight = Math.max(12, Math.min(70, vw - w - 12));
      panel.style.right = `${safeRight}px`;
      return;
    }
    const curL = parseFloat(panel.style.left);
    const curT = parseFloat(panel.style.top);
    if (!Number.isFinite(curL) || !Number.isFinite(curT)) return;
    const maxL = Math.max(12, vw - w - 12);
    const maxT = Math.max(12, vh - h - 12);
    panel.style.left = `${Math.max(12, Math.min(maxL, curL))}px`;
    panel.style.top = `${Math.max(12, Math.min(maxT, curT))}px`;
  }

  function loadSavedRect() {
    try {
      const r = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (!r) return;
      const w = (r.w >= 340 && r.w <= window.innerWidth - 20) ? r.w : Math.min(440, window.innerWidth - 24);
      const h = (r.h >= 360 && r.h <= window.innerHeight - 60) ? r.h : Math.min(620, window.innerHeight - 24);
      panel.style.width = `${w}px`;
      panel.style.height = `${h}px`;
      if (typeof r.left === 'number' && typeof r.top === 'number') {
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
        panel.style.left = `${Math.max(12, Math.min(Math.max(12, window.innerWidth - w - 12), r.left))}px`;
        panel.style.top = `${Math.max(12, Math.min(Math.max(12, window.innerHeight - h - 12), r.top))}px`;
      }
    } catch {}
  }

  function saveRect() {
    const r = panel.getBoundingClientRect();
    try {
      localStorage.setItem(POS_KEY, JSON.stringify({
        left: Math.round(r.left),
        top: Math.round(r.top),
        w: Math.round(r.width),
        h: Math.round(r.height),
      }));
    } catch {}
  }

  function ensureFrame() {
    if (frame) return;
    frame = document.createElement('iframe');
    frame.id = 'mat-gem-frame';
    frame.src = URL_GEMINI;
    frame.allow = 'clipboard-read; clipboard-write; microphone';
    frame.addEventListener('load', () => {
      postZoomToFrame();
      setTimeout(postZoomToFrame, 600);
    });
    body.append(frame);
  }

  function setOpen(next) {
    open = !!next;
    if (open) ensureFrame();
    root.classList.toggle('mat-gem-hidden', !open);
    toggleBtn.classList.toggle('active', open);
    if (open) clampPanelToViewport();
  }

  // ===== Захват скриншота последней активной задачи + рукописных записей draw.js =====
  function findActiveTaskCropRect(fullScreen) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (fullScreen) return { x: 0, y: 0, w: vw, h: vh };

    const isVisibleInVP = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 80 || r.height < 40) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
      return r.bottom > 40 && r.top < vh - 20;
    };

    const pickLastVisible = (sel) => {
      const list = [...document.querySelectorAll(sel)].filter(isVisibleInVP);
      return list.length ? list[list.length - 1] : null;
    };

    const target =
      pickLastVisible('#stepsFrame div.step')
      || pickLastVisible('div.step')
      || pickLastVisible('div.questionWidget')
      || pickLastVisible('div.question')
      || document.querySelector('#stepsFrame')
      || document.querySelector('#content');

    if (!target) return { x: 0, y: 0, w: vw, h: vh };

    const tr = target.getBoundingClientRect();
    let left = tr.left;
    let top = Math.max(0, tr.top);
    let right = tr.right;
    let bottom = Math.min(vh, tr.bottom);

    // Расширяем рамку на все видимые рукописные штрихи draw.js рядом с задачей (чтобы не обрезать заметки на полях!)
    const strokes = document.querySelectorAll('#mat-draw-pen-layer path, #mat-draw-hl-layer path');
    for (let i = 0; i < strokes.length; i++) {
      const sr = strokes[i].getBoundingClientRect();
      if (sr.width <= 0 && sr.height <= 0) continue;
      if (sr.bottom < 0 || sr.top > vh || sr.right < 0 || sr.left > vw) continue;
      if (sr.bottom >= top - 160 && sr.top <= bottom + 220) {
        if (sr.left < left) left = sr.left;
        if (sr.right > right) right = sr.right;
        if (sr.top < top) top = sr.top;
        if (sr.bottom > bottom) bottom = sr.bottom;
      }
    }

    const pad = 20;
    const x = Math.max(0, Math.floor(left - pad));
    const y = Math.max(0, Math.floor(top - pad));
    const x2 = Math.min(vw, Math.ceil(right + pad));
    const y2 = Math.min(vh, Math.ceil(bottom + pad));
    const w = x2 - x;
    const h = y2 - y;
    if (w < 120 || h < 80) return { x: 0, y: 0, w: vw, h: vh };
    return { x, y, w, h };
  }

  function sendImageToFrame(buffer, filename) {
    return new Promise((resolve) => {
      if (!frame?.contentWindow) { resolve({ ok: false }); return; }
      const reqId = `shot-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const onMsg = (e) => {
        if (e.origin !== GEMINI_ORIGIN) return;
        if (e.data?.type === 'mat-gem-attach-result' && e.data.reqId === reqId) {
          clearTimeout(timer);
          window.removeEventListener('message', onMsg);
          resolve(e.data);
        }
      };
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMsg);
        resolve({ ok: false, timeout: true });
      }, 2600);
      window.addEventListener('message', onMsg);
      frame.contentWindow.postMessage(
        { type: 'mat-gem-attach-image', reqId, buffer, mime: 'image/png', filename },
        GEMINI_ORIGIN,
        [buffer],
      );
    });
  }

  let shotBusy = false;
  let flashTimer = 0;
  function flashShotState(cls, html, ms = 1300) {
    clearTimeout(flashTimer);
    flashTimer = 0;
    shotBtn.classList.remove('is-busy', 'is-ok', 'is-err');
    if (cls) shotBtn.classList.add(cls);
    shotBtn.innerHTML = html;
    if (ms > 0) {
      flashTimer = setTimeout(() => {
        flashTimer = 0;
        shotBtn.classList.remove('is-busy', 'is-ok', 'is-err');
        shotBtn.innerHTML = CAM_ICON;
      }, ms);
    }
  }

  async function captureAndAttachTask(fullScreen = false) {
    if (shotBusy) return;
    shotBusy = true;
    clearTimeout(flashTimer);
    flashTimer = 0;
    if (!open) setOpen(true);
    ensureFrame();
    shotBtn.classList.remove('is-ok', 'is-err');
    shotBtn.classList.add('is-busy');
    shotBtn.innerHTML = CAM_ICON;

    // Скрываем плавающие виджеты на 1 кадр, ОСТАВЛЯЯ #mat-draw-svg видимым!
    const hideEls = ['#mat-gem-ui', '#mat-draw-ui', '#mat-calc-ui', '#mat-cheat-ui', '#mat-badge']
      .map((s) => document.querySelector(s))
      .filter(Boolean);
    const prevVis = hideEls.map((el) => el.style.visibility);

    let captureRes = null;
    const crop = findActiveTaskCropRect(fullScreen);
    try {
      hideEls.forEach((el) => { el.style.visibility = 'hidden'; });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      captureRes = await new Promise((resolve) => {
        try {
          api.runtime.sendMessage({ type: 'captureTab' }, (res) => {
            if (api.runtime?.lastError) resolve({ ok: false, error: api.runtime.lastError.message });
            else resolve(res || { ok: false, error: 'Пустой ответ captureTab' });
          });
        } catch (err) {
          resolve({ ok: false, error: String(err?.message || err) });
        }
      });
    } catch (err) {
      captureRes = { ok: false, error: String(err?.message || err) };
    } finally {
      hideEls.forEach((el, i) => { el.style.visibility = prevVis[i]; });
    }

    if (!captureRes?.ok || !captureRes.dataUrl) {
      shotBusy = false;
      flashShotState('is-err', '!');
      return;
    }

    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = captureRes.dataUrl;
      });
      const sx = img.naturalWidth / window.innerWidth;
      const sy = img.naturalHeight / window.innerHeight;
      const srcX = Math.max(0, Math.round(crop.x * sx));
      const srcY = Math.max(0, Math.round(crop.y * sy));
      const srcW = Math.min(img.naturalWidth - srcX, Math.round(crop.w * sx));
      const srcH = Math.min(img.naturalHeight - srcY, Math.round(crop.h * sy));

      const maxDim = 2048;
      const scale = Math.min(1, maxDim / Math.max(srcW, srcH, 1));
      const outW = Math.max(1, Math.round(srcW * scale));
      const outH = Math.max(1, Math.round(srcH * scale));

      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      canvas.getContext('2d').drawImage(img, srcX, srcY, srcW, srcH, 0, 0, outW, outH);

      const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      const buffer = await blob.arrayBuffer();
      const attachRes = await sendImageToFrame(buffer, 'mathacademy-task.png');

      if (attachRes?.ok) {
        flashShotState('is-ok', '✓');
      } else {
        // Fallback: кладём PNG в системный буфер обмена для мгновенного ⌘V
        try {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
          flashShotState('is-ok', '⌘V', 1800);
        } catch {
          flashShotState('is-err', '!');
        }
      }
    } catch {
      flashShotState('is-err', '!');
    } finally {
      shotBusy = false;
    }
  }

  toggleBtn.addEventListener('click', () => setOpen(!open));

  panel.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'close') setOpen(false);
    else if (act === 'shot') captureAndAttachTask(e.shiftKey);
    else if (act === 'zoom-reset') setZoom(zoomPct === 100 ? DEFAULT_ZOOM : 100, true);
    else if (act === 'reload') {
      if (frame) frame.src = URL_GEMINI;
    } else if (act === 'tab') {
      window.open(URL_GEMINI, '_blank', 'noopener');
    } else if (act === 'size') {
      wide = !wide;
      panel.style.width = wide ? `${Math.min(580, window.innerWidth - 40)}px` : '440px';
      panel.style.height = wide ? `${Math.min(780, window.innerHeight - 90)}px` : '620px';
      clampPanelToViewport();
      saveRect();
    }
  });

  // Перетаскивание окна за шапку (строго исключаем кнопки и крутилку масштаба!)
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button, input, label, .mgem-zoom')) return;
    e.preventDefault();
    const r = panel.getBoundingClientRect();
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    panel.style.left = `${r.left}px`;
    panel.style.top = `${r.top}px`;
    const sx = e.clientX, sy = e.clientY, sl = r.left, st = r.top;
    panel.classList.add('mgem-dragging');
    const onMove = (ev) => {
      const nl = Math.max(8, Math.min(window.innerWidth - 120, sl + ev.clientX - sx));
      const nt = Math.max(8, Math.min(window.innerHeight - 60, st + ev.clientY - sy));
      panel.style.left = `${nl}px`;
      panel.style.top = `${nt}px`;
    };
    const onUp = () => {
      panel.classList.remove('mgem-dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      saveRect();
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
  });

  // Изменение размера за верхний-левый и нижний-правый уголки
  for (const handle of panel.querySelectorAll('.mgem-resize')) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const dir = handle.dataset.dir;
      const r = panel.getBoundingClientRect();
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      panel.style.left = `${r.left}px`;
      panel.style.top = `${r.top}px`;
      panel.style.width = `${r.width}px`;
      panel.style.height = `${r.height}px`;
      const sx = e.clientX, sy = e.clientY;
      panel.classList.add('mgem-dragging');
      const onMove = (ev) => {
        const dx = ev.clientX - sx, dy = ev.clientY - sy;
        if (dir === 'br') {
          panel.style.width = `${Math.max(340, Math.min(window.innerWidth - r.left - 12, r.width + dx))}px`;
          panel.style.height = `${Math.max(360, Math.min(window.innerHeight - r.top - 12, r.height + dy))}px`;
        } else {
          const nw = Math.max(340, Math.min(r.right - 12, r.width - dx));
          const nh = Math.max(360, Math.min(r.bottom - 12, r.height - dy));
          panel.style.left = `${r.right - nw}px`;
          panel.style.top = `${r.bottom - nh}px`;
          panel.style.width = `${nw}px`;
          panel.style.height = `${nh}px`;
        }
      };
      const onUp = () => {
        panel.classList.remove('mgem-dragging');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('blur', onUp);
        saveRect();
      };
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
    });
  }

  window.addEventListener('resize', clampPanelToViewport, { passive: true });

  // Горячая клавиша Alt+Shift+G
  window.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyG') {
      e.preventDefault();
      setOpen(!open);
    }
  }, true);

  root.append(toggleBtn, panel);
  document.body.append(root);
  loadSavedRect();

  window.__matGemini = {
    isOpen: () => open,
    set: setOpen,
    toggle: () => setOpen(!open),
    setZoom: (pct) => setZoom(pct, true),
    captureTask: (full) => captureAndAttachTask(!!full),
  };
})();
