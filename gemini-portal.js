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
  const POS_KEY = 'mat-gem-rect-v1';
  const ZOOM_KEY = 'mat-gem-zoom-v1';
  const STORAGE_ZOOM_KEY = 'matGemZoom';
  const DEFAULT_ZOOM = 85;
  const MIN_ZOOM = 60;
  const MAX_ZOOM = 115;
  const SHOT_TITLE_DEFAULT = 'Прикрепить скрин активной задачи + пометки в чат (Shift+клик — весь экран)';
  const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
  const IS_TOUCH_UA = /Android|Mobile/i.test(navigator.userAgent || '');
  const PASTE_HINT = IS_TOUCH_UA ? 'Скоп.' : (IS_MAC ? '⌘V' : 'Ctrl+V');

  const root = document.createElement('div');
  root.id = 'mat-gem-ui';
  root.className = 'notranslate mat-gem-hidden';
  root.setAttribute('data-mat-gem', '1');

  const isDark = () =>
    document.documentElement.classList.contains('mat-dark')
    || document.documentElement.getAttribute('data-mat-winter') === 'dark'
    || document.documentElement.getAttribute('data-darkreader-scheme') === 'dark';

  const syncTheme = () => {
    root.dataset.theme = isDark() ? 'dark' : 'light';
    syncTogglePosition();
  };
  const syncTogglePosition = () => {
    const calcBtn = document.getElementById('mat-calc-toggle');
    if (calcBtn && toggleBtn.isConnected) {
      const r = calcBtn.getBoundingClientRect();
      if (r.width > 0 && r.right > 0) {
        toggleBtn.style.left = `${Math.round(r.right + 8)}px`;
        return;
      }
    }
    toggleBtn.style.left = '';
  };

  window.__matBumpWidget = window.__matBumpWidget || ((activeEl) => {
    for (const id of ['mat-calc-ui', 'mat-gem-ui']) {
      const n = document.getElementById(id);
      if (n) n.style.zIndex = (n === activeEl) ? '2147483643' : '2147483642';
    }
  });

  // Кнопка-пилюля рядом с Calc
  const toggleBtn = document.createElement('button');
  toggleBtn.id = 'mat-gem-toggle';
  toggleBtn.type = 'button';
  toggleBtn.title = 'Портал Gemini (Alt+Shift+G)';
  toggleBtn.innerHTML =
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2c.5 5.2 4.8 9.5 10 10-5.2.5-9.5 4.8-10 10-.5-5.2-4.8-9.5-10-10 5.2-.5 9.5-4.8 10-10z"/></svg>'
    + '<span>Gemini</span>';

  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-mat-winter', 'data-darkreader-scheme'],
  });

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
    <div id="mat-gem-body">
      <div id="mat-gem-auth-bar" hidden>
        <span class="mgem-auth-text">Если вход в Google заблокирован:</span>
        <button type="button" class="mgem-auth-btn mgem-auth-primary" data-act="auth-tab">Войти в Google (новая вкладка)</button>
        <button type="button" class="mgem-auth-btn" data-act="reload">Обновить</button>
        <button type="button" class="mgem-auth-x" data-act="auth-dismiss" title="Скрыть">✕</button>
      </div>
    </div>
    <div class="mgem-resize mgem-resize-tl" data-dir="tl"></div>
    <div class="mgem-resize mgem-resize-br" data-dir="br"></div>
  `;

  const head = panel.querySelector('#mat-gem-head');
  const body = panel.querySelector('#mat-gem-body');
  const authBar = panel.querySelector('#mat-gem-auth-bar');
  const zoomWrap = panel.querySelector('.mgem-zoom');
  const zoomRange = panel.querySelector('.mgem-zoom-range');
  const zoomValBtn = panel.querySelector('.mgem-zoom-val');
  const shotBtn = panel.querySelector('.mgem-shot');
  const sizeBtn = panel.querySelector('button[data-act="size"]');

  let frame = null;
  let frameReady = false;
  let authHintTimer = 0;
  let authHintDismissed = false;
  const readyWaiters = new Set();
  let open = false;
  let wide = false;
  let activeDragPointerId = null;
  let cancelActiveDrag = null;
  let preferredW = 440;
  let preferredH = 620;
  let hasCustomPos = false;
  let savedLeft = null;
  let savedTop = null;
  let baselineInnerH = window.innerHeight || 600;
  let lastOrientPortrait = (window.innerHeight || 600) >= (window.innerWidth || 800);
  let zoomPct = (() => {
    try {
      const saved = parseInt(localStorage.getItem(ZOOM_KEY) || '', 10);
      if (saved >= MIN_ZOOM && saved <= MAX_ZOOM) return saved;
    } catch {}
    return DEFAULT_ZOOM;
  })();

  function syncSizeBtn() {
    if (!sizeBtn) return;
    sizeBtn.textContent = wide ? '⤡' : '⤢';
    sizeBtn.title = wide ? 'Компактный размер' : 'Широкий / высокий размер';
  }

  function showAuthBar(show) {
    if (!authBar) return;
    authBar.hidden = !show;
  }

  function armAuthHintTimer() {
    clearTimeout(authHintTimer);
    authHintTimer = 0;
    if (frameReady || authHintDismissed) return;
    authHintTimer = setTimeout(() => {
      authHintTimer = 0;
      if (!frameReady && !authHintDismissed && open) showAuthBar(true);
    }, 7000);
  }

  function getViewportBox() {
    const vv = window.visualViewport;
    if (vv && vv.width > 0 && vv.height > 0 && (vv.scale || 1) <= 1.05) {
      return {
        left: vv.offsetLeft || 0,
        top: vv.offsetTop || 0,
        width: vv.width,
        height: vv.height,
        scale: vv.scale || 1,
      };
    }
    return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight, scale: vv?.scale || 1 };
  }

  function isKeyboardOpen(vp) {
    const curH = window.innerHeight || vp.height;
    const curW = window.innerWidth || vp.width;
    const portrait = curH >= curW;
    if (portrait !== lastOrientPortrait) {
      lastOrientPortrait = portrait;
      baselineInnerH = curH;
    } else if (curH > baselineInnerH) {
      baselineInnerH = curH;
    }
    if ((vp.scale || 1) > 1.05) return false;
    return (curH - vp.height > 80) || (baselineInnerH - vp.height > 140);
  }

  function getCaptureViewport() {
    const vv = window.visualViewport;
    if (vv && vv.width > 0 && vv.height > 0 && (vv.scale || 1) > 1.01) {
      return {
        left: vv.offsetLeft || 0,
        top: vv.offsetTop || 0,
        width: vv.width,
        height: vv.height,
        captureW: vv.width,
        captureH: vv.height,
      };
    }
    const clientW = document.documentElement.clientWidth || window.innerWidth;
    const clientH = document.documentElement.clientHeight || window.innerHeight;
    return {
      left: 0,
      top: 0,
      width: clientW,
      height: clientH,
      captureW: window.innerWidth || clientW,
      captureH: window.innerHeight || clientH,
    };
  }

  function postZoomToFrame() {
    if (!frame) return;
    try {
      Promise.resolve(api?.runtime?.sendMessage?.({
        type: 'gemPortalCmd',
        cmd: 'zoom',
        zoom: zoomPct / 100,
      })).catch(() => {});
    } catch {}
  }

  function postPingToFrame() {
    if (!frame) return;
    try {
      Promise.resolve(api?.runtime?.sendMessage?.({
        type: 'gemPortalCmd',
        cmd: 'ping',
      })).then((res) => {
        if (res?.ok) resolveFrameReady();
      }).catch(() => {});
    } catch {}
  }

  function resolveFrameReady() {
    frameReady = true;
    clearTimeout(authHintTimer);
    authHintTimer = 0;
    showAuthBar(false);
    postZoomToFrame();
    for (const fn of readyWaiters) fn(true);
    readyWaiters.clear();
  }

  api?.runtime?.onMessage?.addListener((msg) => {
    if (msg?.type !== 'matGemPortalEvt') return;
    if (msg.evt === 'ready') resolveFrameReady();
    else if (msg.evt === 'toggle') setOpen(!open);
  });

  function waitForFrameReady(timeoutMs = 5000) {
    if (frameReady) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(pinger);
        readyWaiters.delete(done);
        resolve(ok);
      };
      const ping = () => postPingToFrame();
      readyWaiters.add(done);
      ping();
      const pinger = setInterval(ping, 350);
      const timer = setTimeout(() => done(frameReady), timeoutMs);
    });
  }

  let saveZoomTimer = null;
  let userAdjustedZoom = false;
  let lastPersistedZoom = null;
  function setZoom(pct, persist = true) {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(pct / 5) * 5));
    zoomPct = clamped;
    zoomRange.value = String(clamped);
    zoomValBtn.textContent = `${clamped}%`;
    const fillPct = ((clamped - MIN_ZOOM) / (MAX_ZOOM - MIN_ZOOM)) * 100;
    zoomRange.style.setProperty('--mgem-pct', `${fillPct}%`);
    try { localStorage.setItem(ZOOM_KEY, String(clamped)); } catch {}
    postZoomToFrame();
    if (persist) {
      userAdjustedZoom = true;
      clearTimeout(saveZoomTimer);
      saveZoomTimer = setTimeout(() => {
        saveZoomTimer = null;
        lastPersistedZoom = clamped;
        try { Promise.resolve(api?.storage?.local?.set({ [STORAGE_ZOOM_KEY]: clamped / 100 })).catch(() => {}); } catch {}
      }, 120);
    }
  }
  setZoom(zoomPct, false);

  // Синхронизируем стартовое значение в storage.local и между открытыми вкладками
  try {
    Promise.resolve(api?.storage?.local?.get(STORAGE_ZOOM_KEY)).then((res) => {
      if (userAdjustedZoom) return;
      if (res && typeof res[STORAGE_ZOOM_KEY] === 'number') {
        const storedPct = Math.round(res[STORAGE_ZOOM_KEY] * 100);
        lastPersistedZoom = storedPct;
        setZoom(storedPct, false);
      } else {
        lastPersistedZoom = zoomPct;
        Promise.resolve(api?.storage?.local?.set({ [STORAGE_ZOOM_KEY]: zoomPct / 100 })).catch(() => {});
      }
    }).catch(() => {});
    api?.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'local' && changes[STORAGE_ZOOM_KEY] && typeof changes[STORAGE_ZOOM_KEY].newValue === 'number') {
        const nextPct = Math.round(changes[STORAGE_ZOOM_KEY].newValue * 100);
        if (saveZoomTimer !== null || nextPct === lastPersistedZoom) return;
        clearTimeout(saveZoomTimer);
        saveZoomTimer = null;
        lastPersistedZoom = nextPct;
        if (nextPct !== zoomPct) setZoom(nextPct, false);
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
    const vp = getViewportBox();
    const isNarrow = vp.width <= 540;
    const inset = isNarrow ? 8 : 12;
    const bottomGap = isNarrow ? 56 : 58;
    const keyboardOpen = isKeyboardOpen(vp);
    const minL = vp.left + inset;
    const minT = vp.top + inset;
    const maxW = Math.max(240, vp.width - inset * 2);
    const maxH = Math.max(200, vp.height - (keyboardOpen ? inset * 2 : inset + bottomGap));
    const targetW = isNarrow ? maxW : Math.min(preferredW, maxW);
    const targetH = Math.min(preferredH, maxH);
    panel.style.minHeight = keyboardOpen ? '180px' : '';
    panel.style.width = `${Math.round(targetW)}px`;
    panel.style.height = `${Math.round(targetH)}px`;

    if (isNarrow) {
      panel.style.left = `${Math.round(minL)}px`;
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      if (keyboardOpen) {
        panel.style.top = `${Math.round(minT)}px`;
      } else if (hasCustomPos && Number.isFinite(savedTop)) {
        const maxT = Math.max(minT, vp.top + vp.height - targetH - inset);
        panel.style.top = `${Math.round(Math.max(minT, Math.min(maxT, savedTop)))}px`;
      } else {
        panel.style.top = `${Math.round(Math.max(minT, vp.top + vp.height - targetH - bottomGap))}px`;
      }
      return;
    }

    if (!hasCustomPos) {
      panel.style.left = `${Math.round(Math.max(minL, vp.left + vp.width - targetW - Math.min(70, Math.max(inset, vp.width - targetW - inset))))}px`;
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      panel.style.top = keyboardOpen
        ? `${Math.round(minT)}px`
        : `${Math.round(Math.max(minT, vp.top + vp.height - targetH - bottomGap))}px`;
      return;
    }

    const curL = Number.isFinite(savedLeft) ? savedLeft : parseFloat(panel.style.left);
    const curT = Number.isFinite(savedTop) ? savedTop : parseFloat(panel.style.top);
    if (!Number.isFinite(curL) || !Number.isFinite(curT)) return;
    const maxL = Math.max(minL, vp.left + vp.width - targetW - inset);
    const maxT = Math.max(minT, vp.top + vp.height - targetH - inset);
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    panel.style.left = `${Math.round(Math.max(minL, Math.min(maxL, curL)))}px`;
    panel.style.top = `${Math.round(Math.max(minT, Math.min(maxT, curT)))}px`;
  }

  function loadSavedRect() {
    try {
      const r = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (!r) {
        wide = preferredW >= 520;
        syncSizeBtn();
        return;
      }
      if (typeof r.w === 'number' && r.w >= 260 && r.w <= 1200) preferredW = r.w;
      if (typeof r.h === 'number' && r.h >= 240 && r.h <= 1200) preferredH = r.h;
      if (typeof r.left === 'number' && typeof r.top === 'number') {
        hasCustomPos = true;
        savedLeft = r.left;
        savedTop = r.top;
      }
      wide = preferredW >= 520;
      syncSizeBtn();
      clampPanelToViewport();
    } catch {}
  }

  function saveRect() {
    const r = panel.getBoundingClientRect();
    const vp = getViewportBox();
    const keyboardOpen = isKeyboardOpen(vp);
    const w = Math.round(r.width);
    const h = Math.round(r.height);
    if (vp.width > 540) {
      preferredW = Math.max(260, w);
      if (!keyboardOpen) preferredH = Math.max(240, h);
      hasCustomPos = true;
      savedLeft = Math.round(r.left);
      savedTop = Math.round(r.top);
      wide = preferredW >= 520;
      syncSizeBtn();
    } else if (!keyboardOpen) {
      preferredH = Math.max(240, h);
      hasCustomPos = true;
      savedTop = Math.round(r.top);
    }
    try {
      localStorage.setItem(POS_KEY, JSON.stringify({
        left: Number.isFinite(savedLeft) ? savedLeft : Math.round(r.left),
        top: Number.isFinite(savedTop) ? savedTop : Math.round(r.top),
        w: preferredW,
        h: preferredH,
      }));
    } catch {}
  }

  function ensureFrame() {
    if (frame) return;
    frameReady = false;
    authHintDismissed = false;
    showAuthBar(false);
    frame = document.createElement('iframe');
    frame.id = 'mat-gem-frame';
    frame.src = URL_GEMINI;
    frame.allow = 'clipboard-write';
    frame.addEventListener('load', () => {
      frameReady = false;
      postPingToFrame();
      postZoomToFrame();
      setTimeout(postZoomToFrame, 600);
      armAuthHintTimer();
    });
    body.append(frame);
  }

  function setOpen(next) {
    open = !!next;
    if (!open && cancelActiveDrag) cancelActiveDrag();
    if (open) {
      ensureFrame();
      window.__matBumpWidget(root);
    }
    root.classList.toggle('mat-gem-hidden', !open);
    toggleBtn.classList.toggle('active', open);
    if (open) {
      clampPanelToViewport();
      if (!frameReady) armAuthHintTimer();
    }
  }

  // ===== Захват скриншота последней активной задачи + рукописных записей draw.js =====
  function findActiveTaskCropRect(fullScreen, vp = getCaptureViewport()) {
    const vpLeft = vp.left;
    const vpTop = vp.top;
    const vpRight = vp.left + vp.width;
    const vpBottom = vp.top + vp.height;
    if (fullScreen) return { x: vpLeft, y: vpTop, w: vp.width, h: vp.height };

    // Выбираем активную задачу/вопрос: #questions div.question и div.question идут ПЕРЕД div.questionWidget!
    const isVis = (node) => {
      if (!node || !node.isConnected) return false;
      const s = getComputedStyle(node);
      if (s.display === 'none' || s.visibility === 'hidden' || s.pointerEvents === 'none' || parseFloat(s.opacity || '1') <= 0.05) return false;
      const nr = node.getBoundingClientRect();
      return nr.width > 8 && nr.height > 8;
    };
    const isSubmitDis = (btn) => {
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.getAttribute('data-mat-w-dis') === '1') return true;
      const cl = btn.classList;
      if (cl.contains('c110') || cl.contains('disabled') || cl.contains('c281') || cl.contains('c287') || cl.contains('processing')) return true;
      if (btn.tagName !== 'BUTTON' && btn.tagName !== 'INPUT' && getComputedStyle(btn).cursor === 'default') return true;
      if (!cl.contains('enabledButton')) {
        const m = (btn.style.backgroundColor || '').match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
        if (m && +m[1] > 180 && +m[2] > 180 && +m[3] > 180 && Math.abs(+m[1] - +m[3]) < 15) return true;
      }
      return false;
    };
    const isActiveMq = (m) => {
      if (m.getAttribute('aria-disabled') === 'true' || m.closest('[inert]')) return false;
      const ta = m.querySelector('.mq-textarea textarea');
      if (ta && (ta.disabled || ta.readOnly || ta.tabIndex < 0)) return false;
      return isVis(m);
    };
    const isActiveInp = (inp) => {
      if (inp.disabled || inp.readOnly || inp.getAttribute('aria-disabled') === 'true' || inp.closest('[inert]')) return false;
      if (inp.closest('.mq-editable-field')) return false;
      const t = (inp.type || 'text').toLowerCase();
      if (inp.tagName === 'INPUT' && /^(hidden|checkbox|radio|button|submit|reset|file|range|color|password|email)$/.test(t)) return false;
      return isVis(inp);
    };
    const hasUnansweredMc = (el) => {
      const choices = el.querySelectorAll('.questionWidget-choiceLetterCircle, table.choicesTable td:first-child > div');
      if (!choices.length) return false;
      const graded = el.querySelector('.questionWidget-choiceLetterCircle.correct, .questionWidget-choiceLetterCircle.incorrect, [data-mat-w-choice="correct"], [data-mat-w-choice="incorrect"]');
      if (graded) return false;
      const res = el.querySelector('.questionWidget-result');
      if (res && isVis(res) && (res.textContent || '').trim().length > 0) return false;
      return Array.from(choices).some(isVis);
    };
    let target = null;
    const sels = ['#questions div.question', '#stepsFrame div.step', 'div.question', 'div.step', 'div.questionWidget', '#stepsFrame', '#content'];
    const vpCenterY = vpTop + vp.height * 0.5;
    const activeEl = document.activeElement;
    for (const sel of sels) {
      const list = Array.from(document.querySelectorAll(sel));
      let bestScore = -Infinity;
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        const r = el.getBoundingClientRect();
        if (r.width < 80 || r.height < 40) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.05) continue;
        const visW = Math.min(r.right, vpRight) - Math.max(r.left, vpLeft);
        const visH = Math.min(r.bottom, vpBottom) - Math.max(r.top, vpTop);
        if (visW < 60 || visH < 40) continue;
        const isFocused = !!(activeEl && activeEl !== document.body && el.contains(activeEl));
        const hasActiveInput =
          Array.from(el.querySelectorAll('.questionWidget-submitButton')).some(
            (b) => !b.classList.contains('questionWidget-skipButton') && isVis(b) && !isSubmitDis(b)
          ) ||
          Array.from(el.querySelectorAll('.mq-editable-field')).some(isActiveMq) ||
          Array.from(el.querySelectorAll('input, textarea')).some(isActiveInp) ||
          hasUnansweredMc(el);
        const visFrac = visH / Math.max(1, Math.min(r.height, vp.height));
        const centerDist = Math.abs(((Math.max(r.top, vpTop) + Math.min(r.bottom, vpBottom)) * 0.5) - vpCenterY);
        const enoughVisible = visH >= Math.min(160, r.height * 0.5);
        const score = visH
          + (isFocused && enoughVisible ? 300 : 0)
          + (hasActiveInput && enoughVisible ? 400 : 0)
          + (i === list.length - 1 && visH >= Math.min(180, r.height * 0.6) ? 180 : 0)
          + visFrac * 120
          - centerDist * 0.25;
        if (score > bestScore) {
          bestScore = score;
          target = el;
        }
      }
      if (target) break;
    }

    if (!target) return { x: vpLeft, y: vpTop, w: vp.width, h: vp.height };
    target = target.closest('div.question, div.step') || target;

    const tr = target.getBoundingClientRect();
    let left = Math.max(vpLeft, tr.left);
    let top = Math.max(vpTop, tr.top);
    let right = Math.min(vpRight, tr.right);
    let bottom = Math.min(vpBottom, tr.bottom);

    // Расширяем на переполняющие формулы/матрицы/графики/таблицы внутри задачи
    const desc = target.querySelectorAll('mjx-container, .MathJax, .katex, .katex-display, figure, .questionGraphicFrame, svg, img, canvas, table, .mq-editable-field');
    for (let i = 0; i < desc.length; i++) {
      const dcs = getComputedStyle(desc[i]);
      if (dcs.display === 'none' || dcs.visibility === 'hidden' || parseFloat(dcs.opacity || '1') <= 0.05) continue;
      const dr = desc[i].getBoundingClientRect();
      if (dr.width <= 0 || dr.height <= 0) continue;
      if (dr.bottom < vpTop || dr.top > vpBottom || dr.right < vpLeft || dr.left > vpRight) continue;
      const cl = Math.max(vpLeft, dr.left);
      const ct = Math.max(vpTop, dr.top);
      const cr = Math.min(vpRight, dr.right);
      const cb = Math.min(vpBottom, dr.bottom);
      if (cl < left) left = cl;
      if (ct < top) top = ct;
      if (cr > right) right = cr;
      if (cb > bottom) bottom = cb;
    }

    // Расширяем рамку на видимые рукописные штрихи draw.js рядом с задачей (узкий верхний порог, без захвата соседнего шага)
    const baseTop = top;
    const baseBottom = bottom;
    let nextSiblingTop = vpBottom;
    for (let sib = target.nextElementSibling; sib; sib = sib.nextElementSibling) {
      if (!sib.matches?.('div.step, div.question')) continue;
      const scs = getComputedStyle(sib);
      if (scs.display === 'none' || scs.visibility === 'hidden') continue;
      const srect = sib.getBoundingClientRect();
      if (srect.height > 20 && srect.top > baseBottom - 4) {
        nextSiblingTop = Math.min(nextSiblingTop, srect.top);
        break;
      }
    }
    const strokes = document.querySelectorAll('#mat-draw-pen-layer path, #mat-draw-hl-layer path');
    for (let i = 0; i < strokes.length; i++) {
      const sr = strokes[i].getBoundingClientRect();
      if (sr.width <= 0 && sr.height <= 0) continue;
      if (sr.bottom < vpTop || sr.top > vpBottom || sr.right < vpLeft || sr.left > vpRight) continue;
      if (sr.bottom >= baseTop - 48 && sr.top <= Math.min(nextSiblingTop - 8, baseBottom + 220)) {
        if (sr.top < baseTop - 80) continue;
        if (sr.left < left) left = sr.left;
        if (sr.right > right) right = sr.right;
        if (sr.top < top) top = sr.top;
        if (sr.bottom > bottom) bottom = sr.bottom;
      }
    }

    const pad = 20;
    const x = Math.max(vpLeft, Math.floor(left - pad));
    const y = Math.max(vpTop, Math.floor(top - pad));
    const x2 = Math.min(vpRight, Math.ceil(right + pad));
    const y2 = Math.min(vpBottom, Math.ceil(bottom + pad));
    const w = x2 - x;
    const h = y2 - y;
    if (w < 120 || h < 80) return { x: vpLeft, y: vpTop, w: vp.width, h: vp.height };
    return { x, y, w, h };
  }

  async function sendImageToFrame(dataUrl, filename, mime = 'image/webp') {
    if (!frame || !dataUrl) return { ok: false };
    const reqId = `shot-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    let timer = 0;
    try {
      return await Promise.race([
        Promise.resolve(api.runtime.sendMessage({
          type: 'gemPortalCmd',
          cmd: 'attach',
          reqId,
          dataUrl,
          mime,
          filename,
        })).then((r) => (r && typeof r === 'object' ? r : { ok: false })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ ok: false, timeout: true }), 12500);
        }),
      ]);
    } catch {
      return { ok: false };
    } finally {
      clearTimeout(timer);
    }
  }

  let shotBusy = false;
  let flashTimer = 0;
  function flashShotState(cls, html, ms = 1300, titleMsg = '') {
    clearTimeout(flashTimer);
    flashTimer = 0;
    shotBtn.classList.remove('is-busy', 'is-ok', 'is-err');
    if (cls) shotBtn.classList.add(cls);
    shotBtn.innerHTML = html;
    if (titleMsg) shotBtn.title = titleMsg;
    if (ms > 0) {
      flashTimer = setTimeout(() => {
        flashTimer = 0;
        shotBtn.classList.remove('is-busy', 'is-ok', 'is-err');
        shotBtn.innerHTML = CAM_ICON;
        shotBtn.title = SHOT_TITLE_DEFAULT;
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

    // Скрываем плавающие виджеты, тосты, фиксированные шапки и снег на 1 кадр, ОСТАВЛЯЯ #mat-draw-svg видимым!
    const vp = getCaptureViewport();
    const crop = findActiveTaskCropRect(fullScreen, vp);
    const hideSet = new Set();
    for (const sel of ['#mat-gem-ui', '#mat-draw-ui', '#mat-calc-ui', '#mat-cheat-ui', '#mat-badge', '#mat-err-pill', '[data-mat-toast]', '#mat-winter-fg', '#mat-nav', '#mat-nav-btn', '#mat-toc-btn']) {
      for (const el of document.querySelectorAll(sel)) hideSet.add(el);
    }
    if (!fullScreen) {
      const hdrSel = '#wrap > div#header, div#header[data-mat-w="lesson-header"], #topBarContainer, [data-mat-w="topbar-bg"], #wrap > div:first-child:not(#header):not(#stepsFrame):not(#content), body > div:first-of-type:empty';
      for (const hdr of document.querySelectorAll(hdrSel)) {
        if (hdr.id?.startsWith('mat-') || hdr.hasAttribute('data-mat-draw') || hdr.hasAttribute('data-mat-gem') || hdr.hasAttribute('data-mat-calc') || hdr.hasAttribute('data-mat-cheat')) continue;
        const pos = getComputedStyle(hdr).position;
        if (pos === 'fixed' || pos === 'sticky') {
          const hr = hdr.getBoundingClientRect();
          if (hr.height > 0 && crop.y < hr.bottom && (crop.y + crop.h) > hr.top) hideSet.add(hdr);
        }
      }
    }
    const hideEls = [...hideSet];
    const prevVis = hideEls.map((el) => el.style.visibility);

    let captureRes = null;
    try {
      hideEls.forEach((el) => { el.style.visibility = 'hidden'; });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      captureRes = await Promise.resolve(api.runtime.sendMessage({ type: 'captureTab' }));
      if (!captureRes) captureRes = { ok: false, error: 'Пустой ответ captureTab' };
    } catch (err) {
      captureRes = { ok: false, error: String(err?.message || err) };
    } finally {
      hideEls.forEach((el, i) => { el.style.visibility = prevVis[i]; });
    }

    if (!captureRes?.ok || !captureRes.dataUrl) {
      const errMsg = captureRes?.error || 'Не удалось снять экран';
      console.warn('[MAT Gemini] captureTab failed:', errMsg);
      shotBusy = false;
      flashShotState('is-err', '!', 2200, `Ошибка скриншота: ${errMsg}`);
      return;
    }

    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = captureRes.dataUrl;
      });
      const sx = img.naturalWidth / Math.max(1, vp.captureW);
      const sy = img.naturalHeight / Math.max(1, vp.captureH);
      const srcX = Math.max(0, Math.min(img.naturalWidth - 1, Math.round((crop.x - vp.left) * sx)));
      const srcY = Math.max(0, Math.min(img.naturalHeight - 1, Math.round((crop.y - vp.top) * sy)));
      const srcW = Math.max(1, Math.min(img.naturalWidth - srcX, Math.round(crop.w * sx)));
      const srcH = Math.max(1, Math.min(img.naturalHeight - srcY, Math.round(crop.h * sy)));

      const maxDim = 1600;
      const scale = Math.min(1, maxDim / Math.max(srcW, srcH, 1));
      const outW = Math.max(1, Math.round(srcW * scale));
      const outH = Math.max(1, Math.round(srcH * scale));

      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      canvas.getContext('2d').drawImage(img, srcX, srcY, srcW, srcH, 0, 0, outW, outH);

      let dataUrl = '';
      let mime = 'image/webp';
      let filename = 'mathacademy-task.webp';
      try {
        dataUrl = canvas.toDataURL('image/webp', 0.90);
      } catch {}
      if (!dataUrl || !dataUrl.startsWith('data:image/webp;base64,')) {
        dataUrl = canvas.toDataURL('image/png');
        mime = 'image/png';
        filename = 'mathacademy-task.png';
      }
      if (!dataUrl || !dataUrl.startsWith('data:image/')) {
        throw new Error('Не удалось сформировать изображение');
      }

      const ready = await waitForFrameReady(7500);
      let attachRes = null;
      if (ready) {
        attachRes = await sendImageToFrame(dataUrl, filename, mime);
      } else if (!authHintDismissed) {
        showAuthBar(true);
      }

      if (attachRes?.ok) {
        flashShotState('is-ok', '✓');
      } else if (attachRes?.copiedToClipboard) {
        flashShotState('is-ok', PASTE_HINT, 1800, 'Скриншот скопирован в буфер обмена');
      } else {
        // Fallback: кладём PNG в системный буфер обмена для быстрой вставки
        try {
          try { window.focus(); } catch {}
          const pngBlob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
          if (!pngBlob) throw new Error('png-blob-failed');
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
          flashShotState('is-ok', PASTE_HINT, 1800, 'Скриншот скопирован в буфер обмена');
        } catch (clipErr) {
          console.warn('[MAT Gemini] attach & clipboard failed:', attachRes, clipErr);
          flashShotState('is-err', '!', 2200, 'Не удалось прикрепить скриншот');
        }
      }
    } catch (err) {
      console.warn('[MAT Gemini] screenshot processing failed:', err);
      flashShotState('is-err', '!', 2200, `Ошибка скриншота: ${err?.message || err}`);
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
    else if (act === 'auth-dismiss') {
      authHintDismissed = true;
      showAuthBar(false);
    } else if (act === 'auth-tab') {
      window.open(URL_GEMINI, '_blank', 'noopener');
    } else if (act === 'reload') {
      if (frame) {
        frameReady = false;
        authHintDismissed = false;
        showAuthBar(false);
        frame.src = URL_GEMINI;
        armAuthHintTimer();
      }
    } else if (act === 'tab') {
      window.open(URL_GEMINI, '_blank', 'noopener');
    } else if (act === 'size') {
      wide = !wide;
      const vp = getViewportBox();
      if (vp.width <= 540) {
        preferredH = Math.round(vp.height * (wide ? 0.88 : 0.55));
      } else {
        preferredW = wide ? Math.min(580, vp.width - 24) : Math.min(440, vp.width - 24);
        preferredH = wide ? Math.min(780, vp.height - 24) : Math.min(620, vp.height - 24);
      }
      syncSizeBtn();
      clampPanelToViewport();
      saveRect();
    }
  });

  panel.addEventListener('pointerdown', () => window.__matBumpWidget(root), true);

  // Перетаскивание окна за шапку (строго исключаем кнопки и крутилку масштаба!)
  head.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, input, label, .mgem-zoom')) return;
    hasCustomPos = false;
    savedLeft = null;
    savedTop = null;
    clampPanelToViewport();
    try {
      localStorage.setItem(POS_KEY, JSON.stringify({ w: preferredW, h: preferredH }));
    } catch {}
  });
  head.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('button, input, label, .mgem-zoom')) return;
    if (activeDragPointerId !== null) return;
    e.preventDefault();
    const pid = e.pointerId;
    activeDragPointerId = pid;
    try { head.setPointerCapture(pid); } catch {}
    const r = panel.getBoundingClientRect();
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    panel.style.left = `${r.left}px`;
    panel.style.top = `${r.top}px`;
    const sx = e.clientX, sy = e.clientY, sl = r.left, st = r.top;
    panel.classList.add('mgem-dragging');
    const onMove = (ev) => {
      if (ev.pointerId !== pid) return;
      const vp = getViewportBox();
      const inset = vp.width <= 540 ? 8 : 12;
      const minL = vp.left + inset;
      const minT = vp.top + inset;
      const panelW = panel.offsetWidth || r.width || 320;
      const maxL = Math.max(minL, vp.left + vp.width - panelW - inset);
      const maxT = Math.max(minT, vp.top + vp.height - 60);
      const nl = Math.max(minL, Math.min(maxL, sl + ev.clientX - sx));
      const nt = Math.max(minT, Math.min(maxT, st + ev.clientY - sy));
      panel.style.left = `${nl}px`;
      panel.style.top = `${nt}px`;
    };
    const onUp = (ev) => {
      if (ev && ev.pointerId != null && ev.pointerId !== pid) return;
      if (activeDragPointerId !== pid) return;
      activeDragPointerId = null;
      cancelActiveDrag = null;
      try { head.releasePointerCapture(pid); } catch {}
      panel.classList.remove('mgem-dragging');
      head.removeEventListener('lostpointercapture', onUp);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      saveRect();
    };
    cancelActiveDrag = () => onUp(null);
    head.addEventListener('lostpointercapture', onUp);
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
  });

  // Изменение размера за верхний-левый и нижний-правый уголки
  for (const handle of panel.querySelectorAll('.mgem-resize')) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (activeDragPointerId !== null) return;
      e.preventDefault();
      e.stopPropagation();
      const pid = e.pointerId;
      activeDragPointerId = pid;
      try { handle.setPointerCapture(pid); } catch {}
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
        if (ev.pointerId !== pid) return;
        const vp = getViewportBox();
        const inset = vp.width <= 540 ? 8 : 12;
        const minW = Math.min(340, Math.max(240, vp.width - inset * 2));
        const minH = Math.min(360, Math.max(220, vp.height - inset * 2));
        const dx = ev.clientX - sx, dy = ev.clientY - sy;
        if (dir === 'br') {
          const maxW = Math.max(minW, vp.left + vp.width - r.left - inset);
          const maxH = Math.max(minH, vp.top + vp.height - r.top - inset);
          panel.style.width = `${Math.max(minW, Math.min(maxW, r.width + dx))}px`;
          panel.style.height = `${Math.max(minH, Math.min(maxH, r.height + dy))}px`;
        } else {
          const maxW = Math.max(minW, r.right - (vp.left + inset));
          const maxH = Math.max(minH, r.bottom - (vp.top + inset));
          const nw = Math.max(minW, Math.min(maxW, r.width - dx));
          const nh = Math.max(minH, Math.min(maxH, r.height - dy));
          panel.style.left = `${r.right - nw}px`;
          panel.style.top = `${r.bottom - nh}px`;
          panel.style.width = `${nw}px`;
          panel.style.height = `${nh}px`;
        }
      };
      const onUp = (ev) => {
        if (ev && ev.pointerId != null && ev.pointerId !== pid) return;
        if (activeDragPointerId !== pid) return;
        activeDragPointerId = null;
        cancelActiveDrag = null;
        try { handle.releasePointerCapture(pid); } catch {}
        panel.classList.remove('mgem-dragging');
        handle.removeEventListener('lostpointercapture', onUp);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('blur', onUp);
        saveRect();
      };
      cancelActiveDrag = () => onUp(null);
      handle.addEventListener('lostpointercapture', onUp);
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && cancelActiveDrag) cancelActiveDrag();
  });

  const onViewportChange = () => {
    syncTogglePosition();
    if (open) clampPanelToViewport();
  };
  window.addEventListener('resize', onViewportChange, { passive: true });
  window.visualViewport?.addEventListener('resize', onViewportChange, { passive: true });
  window.visualViewport?.addEventListener('scroll', onViewportChange, { passive: true });

  // Горячая клавиша Alt+Shift+G
  window.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyG') {
      if (e.repeat) return;
      e.preventDefault();
      setOpen(!open);
    }
  }, true);

  root.append(toggleBtn, panel);
  document.body.append(root);
  loadSavedRect();
  requestAnimationFrame(syncTogglePosition);
  setTimeout(syncTogglePosition, 250);

  window.__matGemini = {
    isOpen: () => open,
    set: setOpen,
    toggle: () => setOpen(!open),
    setZoom: (pct) => setZoom(pct, true),
    captureTask: (full) => captureAndAttachTask(!!full),
  };
})();
