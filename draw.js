'use strict';
// Оверлей рисования поверх страницы MathAcademy и arXiv.
// - Штрихи рендерятся в документный <svg> (скроллятся GPU-композитором браузера на 120 Гц с 0 px дрожания!)
// - Переменная толщина пера от скорости (+ нажима пера Huion) строится чистым векторным ribbon-контуром <path fill>
// - Эргономичный Freeform-карандаш (↖ справа-снизу), маркер, блок-ластик (Object Eraser) и фотошопные хоткеи B/V/E/H.
(() => {
  if (window.__matDrawInstalled) return;
  window.__matDrawInstalled = true;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const VIS_KEY = 'mat-draw-visible';
  const COLLAPSE_KEY = 'mat-draw-collapsed';
  const POS_KEY = 'mat-draw-bar-pos';
  const TOOL_KEY = 'mat-draw-tool';
  const COLOR_KEY = 'mat-draw-color';
  const HL_COLOR_KEY = 'mat-draw-hl-color';
  const WIDTH_KEY = 'mat-draw-width';
  const STROKE_PREFIX = 'mat-draw-v2:';

  const COLORS = [
    { id: 'auto', label: 'Основной (белый/чёрный)', dark: '#f4f5f7', light: '#181a20', hlDark: '#a78bfa', hlLight: '#e2e8f0' },
    { id: 'blue', label: 'Синий', dark: '#5aa9ff', light: '#1d4ed8', hlDark: '#38bdf8', hlLight: '#93c5fd' },
    { id: 'red', label: 'Красный', dark: '#ff6b6b', light: '#dc2626', hlDark: '#fb7185', hlLight: '#fda4af' },
    { id: 'green', label: 'Зелёный', dark: '#4ade80', light: '#15803d', hlDark: '#4ade80', hlLight: '#86efac' },
    { id: 'yellow', label: 'Жёлтый', dark: '#facc15', light: '#a16207', hlDark: '#facc15', hlLight: '#fde047' },
  ];

  const WIDTHS = [
    { id: 0, label: 'Тонкий', px: 2.0, barH: 1.5 },
    { id: 1, label: 'Средний', px: 3.4, barH: 3 },
    { id: 2, label: 'Толстый', px: 5.6, barH: 5 },
  ];

  let visible = true;
  try { visible = localStorage.getItem(VIS_KEY) !== '0'; } catch {}
  let collapsed = false;
  try { collapsed = localStorage.getItem(COLLAPSE_KEY) === '1'; } catch {}

  let tool = window.__matAndroidInk ? 'pen' : 'cursor'; // 'cursor' | 'pen' | 'highlighter' | 'eraser'
  let colorId = 'auto';
  let hlColorId = 'yellow';
  let widthIdx = 0;
  try {
    const st = localStorage.getItem(TOOL_KEY);
    if (st === 'pen' || st === 'highlighter' || st === 'eraser' || (!window.__matAndroidInk && st === 'cursor')) tool = st;
    const sc = localStorage.getItem(COLOR_KEY);
    if (sc && COLORS.some((x) => x.id === sc)) colorId = sc;
    const shc = localStorage.getItem(HL_COLOR_KEY);
    if (shc && COLORS.some((x) => x.id === shc)) hlColorId = shc;
    const swRaw = localStorage.getItem(WIDTH_KEY);
    if (swRaw !== null) {
      const sw = Number(swRaw);
      if (Number.isInteger(sw) && sw >= 0 && sw < WIDTHS.length) widthIdx = sw;
    }
  } catch {}

  let strokes = []; // [{ id, tool, colorId, width, points: [{x,y,r}], bbox, el }]
  let undoStack = [];
  let redoStack = [];
  let nextStrokeId = 1;

  let activeStroke = null;
  let activePointerId = null;
  let smoothVel = 0;
  let lastRawTime = 0;
  let lastRawX = 0;
  let lastRawY = 0;

  let isErasing = false;
  let eraseSnapshot = null;
  let eraseChanged = false;
  let lastErasePt = null;
  let hoverPassThrough = false;
  let lastHoverX = -1;
  let lastHoverY = -1;
  let hoverRaf = 0;
  let hoverResetTimer = 0;
  let cachedSvgRect = null;

  let liveRaf = 0;
  let metricsRaf = 0;

  function getActiveQuizQuestionSuffix() {
    const qs = document.querySelectorAll('#questions > div.question');
    if (qs.length <= 1) return '';
    let visibleCount = 0;
    let visibleQ = null;
    let visibleIdx = -1;
    for (let i = 0; i < qs.length; i++) {
      const q = qs[i];
      if (q.hidden || q.style.display === 'none') continue;
      if (getComputedStyle(q).display === 'none') continue;
      visibleCount++;
      visibleQ = q;
      visibleIdx = i;
      if (visibleCount > 1) return '';
    }
    if (visibleCount !== 1 || !visibleQ) return '';
    return '::q=' + (visibleQ.id ? visibleQ.id : String(visibleIdx));
  }

  function computeRouteKey() {
    return location.host + location.pathname + (location.search || '') + getActiveQuizQuestionSuffix();
  }

  let currentRouteKey = computeRouteKey();
  let documentEpoch = ((Date.now() & 0x7ffff) << 8) || 256;
  let lastNativeToolSeq = 0;
  let committedNativeIds = new Set();
  const isAndroidNativeInk = () => !!window.__matAndroidInk;
  const isApplePlatform = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');

  const getPageMemoryMax = () => (isAndroidNativeInk() ? 6 : 16);
  const getPageMemoryMaxPoints = () => (isAndroidNativeInk() ? 60000 : 180000);
  const pageMemoryStore = new Map(); // routeKey -> { strokes, undoStack, redoStack, hydrated, pointsCount }

  let sawHardwarePen = false;
  let activePointerType = '';
  let activeTouchStartMs = 0;
  let sawMultiTouchDuringGesture = false;
  let activeTouchMoveDist = 0;
  let lastTouchClientX = 0;
  let lastTouchClientY = 0;
  const activeTouchPointers = new Set();
  let pendingForwardTap = null;
  let lastNativeClickAt = 0;

  const hasMatDarkFilter = () => document.documentElement.classList.contains('mat-dark');
  const isDarkTheme = () => (
    hasMatDarkFilter()
    || document.documentElement.classList.contains('mat-feed-dark')
    || document.documentElement.getAttribute('data-darkreader-scheme') === 'dark'
  );

  function activeColorIdForTool(t = tool) {
    return t === 'highlighter' ? hlColorId : colorId;
  }

  function resolveColor(cId, forTool = 'pen') {
    const c = COLORS.find((x) => x.id === cId) || COLORS[0];
    const dark = isDarkTheme();
    if (forTool === 'highlighter') return dark ? c.hlDark : c.hlLight;
    return dark ? c.dark : c.light;
  }

  // --- DOM-слои ---
  // 1. Документные <svg> со всеми штрихами — скроллятся нативно браузером без JS!
  // Отдельный <svg id="mat-draw-hl-layer"> перед #mat-draw-svg позволяет mix-blend-mode
  // смешиваться напрямую с текстом/MathJax страницы, а не изолироваться внутри stacking context #mat-draw-svg.
  const hlLayer = document.createElementNS(SVG_NS, 'svg');
  hlLayer.id = 'mat-draw-hl-layer';
  hlLayer.setAttribute('class', 'notranslate');
  hlLayer.setAttribute('data-mat-draw', '1');

  const svgEl = document.createElementNS(SVG_NS, 'svg');
  svgEl.id = 'mat-draw-svg';
  svgEl.setAttribute('class', 'notranslate');
  svgEl.setAttribute('data-mat-draw', '1');

  const penLayer = document.createElementNS(SVG_NS, 'g');
  penLayer.id = 'mat-draw-pen-layer';
  svgEl.append(penLayer);

  // Отдельный лёгкий <svg> для мокрого штриха, чтобы live-рисование не инвалидировало кэш сухих штрихов
  const liveSvgEl = document.createElementNS(SVG_NS, 'svg');
  liveSvgEl.id = 'mat-draw-live-svg';
  liveSvgEl.setAttribute('class', 'notranslate');
  liveSvgEl.setAttribute('data-mat-draw', '1');
  const livePath = document.createElementNS(SVG_NS, 'path');
  livePath.id = 'mat-draw-live-path';
  liveSvgEl.append(livePath);

  // 2. Прозрачный слой перехвата указателя (pointer-events: auto только при рисовании/стёрке)
  const hitLayer = document.createElement('div');
  hitLayer.id = 'mat-draw-hit';
  hitLayer.className = 'notranslate mat-tool-cursor';
  hitLayer.setAttribute('data-mat-draw', '1');

  // 3. Плавающий UI (position: fixed — 0 прыжков при скролле!)
  const uiLayer = document.createElement('div');
  uiLayer.id = 'mat-draw-ui';
  uiLayer.className = 'notranslate';
  uiLayer.setAttribute('data-mat-draw', '1');

  const toastEl = document.createElement('div');
  toastEl.id = 'mat-draw-toast';

  const bar = document.createElement('div');
  bar.id = 'mat-draw-bar';
  if (collapsed) bar.classList.add('mat-bar-collapsed');

  const SVG_ICONS = {
    cursor: '<svg viewBox="0 0 24 24"><path d="M5 3l14 9-6.2 1.8L10 20 5 3z"/></svg>',
    pen: '<svg viewBox="0 0 24 24"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>',
    highlighter: '<svg viewBox="0 0 24 24"><path d="M9 11l-6 6v3h9l3-3"/><path d="M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/></svg>',
    eraser: '<svg viewBox="0 0 24 24"><path d="M20 20H7L3 16a2 2 0 0 1 0-2.8l9.6-9.6a2 2 0 0 1 2.8 0l5.6 5.6a2 2 0 0 1 0 2.8L13 20"/><path d="M6 11l7 7"/></svg>',
    undo: '<svg viewBox="0 0 24 24"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>',
    redo: '<svg viewBox="0 0 24 24"><path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/></svg>',
    clear: '<svg viewBox="0 0 24 24"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 14h10l1-14"/></svg>',
    sun: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>',
    moon: '<svg viewBox="0 0 24 24"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
    cheat: '<svg viewBox="0 0 24 24"><path d="M18 5H7l6 7-6 7h11"/></svg>',
    collapse: '<svg viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg>',
  };

  function mkBtn(svgHtml, title, extraClass, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = svgHtml;
    b.title = title;
    if (extraClass) b.className = extraClass;
    b.addEventListener('pointerdown', (e) => e.stopPropagation());
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    return b;
  }

  const grip = document.createElement('div');
  grip.className = 'mat-drag-grip';
  grip.title = 'Перетащить панель (двойной клик — сбросить)';

  const btnCursor = mkBtn(SVG_ICONS.cursor, 'Курсор — клики по странице (V)', '', () => setTool('cursor'));
  btnCursor.dataset.tool = 'cursor';
  const btnPen = mkBtn(SVG_ICONS.pen, 'Карандаш (B)', 'mat-tool-ink', () => setTool('pen'));
  btnPen.dataset.tool = 'pen';
  const btnHL = mkBtn(SVG_ICONS.highlighter, 'Маркер (H)', 'mat-tool-ink', () => setTool('highlighter'));
  btnHL.dataset.tool = 'highlighter';
  const btnEraser = mkBtn(SVG_ICONS.eraser, 'Стёрка по штрихам (E)', 'mat-tool-ink', () => setTool('eraser'));
  btnEraser.dataset.tool = 'eraser';

  const sep1 = document.createElement('div');
  sep1.className = 'mat-sep mat-bar-extra';

  const colorsWrap = document.createElement('div');
  colorsWrap.className = 'mat-colors mat-bar-extra';
  const swatchBtns = COLORS.map((c) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mat-swatch';
    b.title = c.label;
    b.dataset.colorId = c.id;
    b.addEventListener('pointerdown', (e) => e.stopPropagation());
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      setColor(c.id);
    });
    colorsWrap.append(b);
    return b;
  });

  const sep2 = document.createElement('div');
  sep2.className = 'mat-sep mat-bar-extra';

  const widthsWrap = document.createElement('div');
  widthsWrap.className = 'mat-widths mat-bar-extra';
  const widthBtns = WIDTHS.map((w) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mat-wbtn';
    b.title = w.label;
    const line = document.createElement('i');
    line.style.height = `${w.barH}px`;
    b.append(line);
    b.addEventListener('pointerdown', (e) => e.stopPropagation());
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      setWidth(w.id);
    });
    widthsWrap.append(b);
    return b;
  });

  const sep3 = document.createElement('div');
  sep3.className = 'mat-sep mat-bar-extra';

  let clearArmed = false;
  let clearArmTimer = 0;
  function disarmClear() {
    clearTimeout(clearArmTimer);
    clearArmTimer = 0;
    clearArmed = false;
    btnClear.classList.remove('mat-clear-armed');
  }

  const btnUndo = mkBtn(
    SVG_ICONS.undo,
    isAndroidNativeInk() ? 'Отменить' : (isApplePlatform ? 'Отменить (⌘Z)' : 'Отменить (Ctrl+Z)'),
    'mat-bar-extra',
    () => { disarmClear(); undo(); }
  );
  const btnRedo = mkBtn(
    SVG_ICONS.redo,
    isAndroidNativeInk() ? 'Повторить' : (isApplePlatform ? 'Повторить (⌘⇧Z)' : 'Повторить (Ctrl+Y / Ctrl+Shift+Z)'),
    'mat-bar-extra',
    () => { disarmClear(); redo(); }
  );

  const sep4 = document.createElement('div');
  sep4.className = 'mat-sep mat-bar-extra';

  const btnClear = mkBtn(
    SVG_ICONS.clear,
    isAndroidNativeInk() ? 'Очистить всё (два нажатия)' : 'Очистить всё (два нажатия · Alt+Shift+C)',
    'mat-bar-extra',
    () => {
      if (!strokes.length) return;
      if (!clearArmed) {
        clearArmed = true;
        btnClear.classList.add('mat-clear-armed');
        showToast('Нажмите ещё раз, чтобы очистить', { durationMs: 2500 });
        clearTimeout(clearArmTimer);
        clearArmTimer = setTimeout(disarmClear, 2500);
        return;
      }
      disarmClear();
      clearAll();
    }
  );
  const btnTheme = window.__matDark
    ? mkBtn(SVG_ICONS.moon, 'Сменить тему (Alt+Shift+D)', '', () => {
        disarmClear();
        const nextDark = window.__matDark.toggle();
        syncBarUI();
        recolorAllSVG();
        syncDarkFixedFallback();
        showToast(nextDark ? 'Тёмная тема' : 'Светлая тема');
      })
    : null;
  let btnCheat = null;
  function wireCheatBtn() {
    if (!window.__matCheat || btnCheat) return;
    btnCheat = mkBtn(SVG_ICONS.cheat, 'Шпаргалка формул (Alt+Shift+F)', '', () => {
      disarmClear();
      const on = window.__matCheat.toggle();
      syncBarUI();
      showToast(on ? 'Шпаргалка открыта' : 'Шпаргалка свёрнута');
    });
    window.__matCheat.onChange = () => btnCheat.classList.toggle('active', window.__matCheat.isOpen());
    if (btnCollapse.parentNode === bar) bar.insertBefore(btnCheat, btnCollapse);
    btnCheat.classList.toggle('active', window.__matCheat.isOpen());
    applyBarPos();
    scheduleMetricsPush(true);
  }
  const btnCollapse = mkBtn(SVG_ICONS.collapse, 'Свернуть / развернуть панель', '', () => {
    disarmClear();
    collapsed = !collapsed;
    try { localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0'); } catch {}
    bar.classList.toggle('mat-bar-collapsed', collapsed);
    syncBarUI();
    applyBarPos();
    scheduleMetricsPush(true);
  });

  bar.append(
    grip,
    btnCursor, btnPen, btnHL, btnEraser,
    sep1, colorsWrap,
    sep2, widthsWrap,
    sep3, btnUndo, btnRedo,
    sep4, btnClear,
    ...(btnTheme ? [btnTheme] : []),
    btnCollapse
  );
  if (window.__matCheat) wireCheatBtn();
  else window.addEventListener('mat-cheat-ready', wireCheatBtn, { once: true });
  uiLayer.append(bar, toastEl);

  // --- Позиция перетаскиваемой панели ---
  let barPos = null;
  try {
    const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
    if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') barPos = saved;
  } catch {}

  function getViewportDims() {
    const cw = document.documentElement.clientWidth || window.innerWidth || 1200;
    const ch = document.documentElement.clientHeight || window.innerHeight || 800;
    const vv = window.visualViewport;
    if (vv && vv.scale <= 1.05) {
      return { vw: Math.min(cw, vv.width || cw), vh: Math.min(ch, vv.height || ch) };
    }
    return { vw: cw, vh: ch };
  }

  function applyBarPos(cachedHeight = null) {
    if (!barPos) return;
    if (cachedHeight == null) bar.style.maxHeight = '';
    const { vw, vh } = getViewportDims();
    const bw = bar.offsetWidth || 46;
    const bh = cachedHeight != null ? cachedHeight : (bar.offsetHeight || 220);
    const kp = document.documentElement.classList.contains('mat-keypad-open');
    const x = Math.max(8, Math.min(vw - bw - 8, barPos.x));
    const bottomReserve = (x < 196 || x + bw > vw - 140) ? (kp ? 50 : 62) : 8;
    const maxAvailH = Math.max(120, vh - bottomReserve - 8);
    const y = Math.max(8, Math.min(vh - Math.min(bh, maxAvailH) - bottomReserve, barPos.y));
    barPos = { x, y };
    bar.style.left = `${x}px`;
    bar.style.top = `${y}px`;
    bar.style.right = 'auto';
    bar.style.transform = 'none';
    bar.style.maxHeight = `${Math.max(120, vh - y - bottomReserve)}px`;
  }

  let dragBar = null;
  grip.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    e.preventDefault();
    barPos = null;
    try { localStorage.removeItem(POS_KEY); } catch {}
    bar.style.left = '';
    bar.style.top = '';
    bar.style.right = '';
    bar.style.transform = '';
    bar.style.maxHeight = '';
    scheduleMetricsPush(true);
    showToast('Позиция панели сброшена');
  });
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !e.isPrimary || dragBar) return;
    e.stopPropagation();
    e.preventDefault();
    const r = bar.getBoundingClientRect();
    const ur = uiLayer.getBoundingClientRect();
    dragBar = {
      pointerId: e.pointerId,
      dx: e.clientX - r.left,
      dy: e.clientY - r.top,
      uiL: ur.left,
      uiT: ur.top,
      bh: bar.offsetHeight || r.height || 220,
    };
    try { grip.setPointerCapture(e.pointerId); } catch {}
  });
  grip.addEventListener('pointermove', (e) => {
    if (!dragBar || e.pointerId !== dragBar.pointerId) return;
    e.stopPropagation();
    barPos = { x: e.clientX - dragBar.uiL - dragBar.dx, y: e.clientY - dragBar.uiT - dragBar.dy };
    applyBarPos(dragBar.bh);
  });
  const endDragBar = (e) => {
    if (!dragBar) return;
    if (e && typeof e.pointerId === 'number' && e.pointerId !== dragBar.pointerId) return;
    e?.stopPropagation?.();
    const pid = dragBar.pointerId;
    dragBar = null;
    try { grip.releasePointerCapture(pid); } catch {}
    if (barPos) applyBarPos();
    try { localStorage.setItem(POS_KEY, JSON.stringify(barPos)); } catch {}
    scheduleMetricsPush(true);
  };
  grip.addEventListener('pointerup', endDragBar);
  grip.addEventListener('pointercancel', endDragBar);
  grip.addEventListener('lostpointercapture', endDragBar);

  // Нативный position:fixed работает в обеих темах — JS-костылей на скролле больше не нужно!
  function syncDarkFixedFallback() {}

  // --- Тост ---
  let toastTimer = 0;
  function showToast(text, opts = null) {
    const durationMs = (opts && typeof opts.durationMs === 'number') ? opts.durationMs : 1050;
    const actionLabel = opts && opts.actionLabel ? String(opts.actionLabel) : null;
    const onAction = opts && typeof opts.onAction === 'function' ? opts.onAction : null;
    toastEl.replaceChildren();
    toastEl.classList.remove('mat-toast-action');
    const span = document.createElement('span');
    span.textContent = text;
    toastEl.append(span);
    if (actionLabel && onAction) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mat-toast-btn';
      btn.textContent = actionLabel;
      btn.addEventListener('pointerdown', (e) => e.stopPropagation());
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        clearTimeout(toastTimer);
        toastEl.classList.remove('show', 'mat-toast-action');
        onAction();
      });
      toastEl.append(btn);
      toastEl.classList.add('mat-toast-action');
    }
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.remove('show', 'mat-toast-action');
    }, durationMs);
  }

  function syncVisibility() {
    hlLayer.classList.toggle('mat-draw-hidden', !visible);
    svgEl.classList.toggle('mat-draw-hidden', !visible);
    liveSvgEl.classList.toggle('mat-draw-hidden', !visible);
    hitLayer.classList.toggle('mat-draw-hidden', !visible);
    uiLayer.classList.toggle('mat-draw-hidden', !visible);
  }

  function pushDrawStateToNative() {
    if (!isAndroidNativeInk()) return;
    try {
      const activeColId = activeColorIdForTool(tool);
      window.MatNative?.onDrawState?.(JSON.stringify({
        visible,
        tool,
        colorId: activeColId,
        colorHex: resolveColor(activeColId, tool),
        penColorId: colorId,
        penColorHex: resolveColor(colorId, 'pen'),
        hlColorId,
        hlColorHex: resolveColor(hlColorId, 'highlighter'),
        widthIdx,
        widthPx: WIDTHS[widthIdx].px,
        dark: isDarkTheme(),
        canUndo: undoStack.length > 0,
        canRedo: redoStack.length > 0,
        strokeCount: strokes.length,
        epoch: documentEpoch,
        toolSeq: lastNativeToolSeq,
      }));
    } catch {}
  }

  function getViewportMetrics() {
    const vv = window.visualViewport;
    const dpr = window.devicePixelRatio || 1;
    const vvScale = vv ? vv.scale : 1;
    const vvLeft = vv ? vv.offsetLeft : 0;
    const vvTop = vv ? vv.offsetTop : 0;
    const vw = vv ? vv.width : (window.innerWidth || 1200);
    const vh = vv ? vv.height : (window.innerHeight || 800);
    const r = svgEl.getBoundingClientRect();
    const scrollX = window.scrollX || 0;
    const scrollY = window.scrollY || 0;
    let barRect = null;
    if (visible && bar.isConnected && vw > 0 && vh > 0) {
      const br = bar.getBoundingClientRect();
      if (br.width > 0 && br.height > 0) {
        barRect = [
          (br.left - vvLeft) / vw,
          (br.top - vvTop) / vh,
          (br.right - vvLeft) / vw,
          (br.bottom - vvTop) / vh,
        ];
      }
    }
    return {
      epoch: documentEpoch,
      routeKey: currentRouteKey,
      dpr,
      vvScale,
      k: dpr * vvScale,
      vvLeft,
      vvTop,
      svgLeft: r.left,
      svgTop: r.top,
      svgDocLeft: r.left + scrollX,
      svgDocTop: r.top + scrollY,
      scrollX,
      scrollY,
      vw,
      vh,
      barRect,
    };
  }

  let metricsTimer = 0;
  let lastMetricsPushAt = 0;

  function pushMetricsNow(precomputed = null) {
    if (metricsRaf) {
      cancelAnimationFrame(metricsRaf);
      metricsRaf = 0;
    }
    clearTimeout(metricsTimer);
    metricsTimer = 0;
    lastMetricsPushAt = performance.now();
    try {
      window.MatNative?.onViewportMetrics?.(JSON.stringify(precomputed || getViewportMetrics()));
    } catch {}
  }

  function scheduleMetricsPush(immediate = true) {
    if (!isAndroidNativeInk()) return;
    if (immediate) {
      clearTimeout(metricsTimer);
      metricsTimer = 0;
      if (!metricsRaf) metricsRaf = requestAnimationFrame(pushMetricsNow);
      return;
    }
    const elapsed = performance.now() - lastMetricsPushAt;
    if (elapsed >= 32 && !metricsRaf) {
      metricsRaf = requestAnimationFrame(pushMetricsNow);
    }
    clearTimeout(metricsTimer);
    metricsTimer = setTimeout(() => {
      metricsTimer = 0;
      if (!metricsRaf) metricsRaf = requestAnimationFrame(pushMetricsNow);
    }, 40);
  }

  function syncBarUI() {
    const dark = isDarkTheme();
    uiLayer.dataset.theme = dark ? 'dark' : 'light';
    if (tool === 'cursor' || !visible) hoverPassThrough = false;
    const hitActive = !isAndroidNativeInk() && tool !== 'cursor';
    hitLayer.className =
      `notranslate mat-tool-${tool}` +
      (hitActive ? ' mat-draw-active' : '') +
      (hoverPassThrough ? ' mat-draw-passthrough' : '') +
      (sawHardwarePen && hitActive ? ' mat-pen-only-hit' : '') +
      (visible ? '' : ' mat-draw-hidden');
    btnCursor.classList.toggle('active', tool === 'cursor');
    btnPen.classList.toggle('active', tool === 'pen');
    btnHL.classList.toggle('active', tool === 'highlighter');
    btnEraser.classList.toggle('active', tool === 'eraser');
    btnPen.classList.toggle('mat-collapsed-keep', tool === 'cursor' || tool === 'pen');
    btnHL.classList.toggle('mat-collapsed-keep', tool === 'highlighter');
    btnEraser.classList.toggle('mat-collapsed-keep', tool === 'eraser');
    const paletteTool = tool === 'highlighter' ? 'highlighter' : 'pen';
    const curColId = activeColorIdForTool(paletteTool);
    bar.style.setProperty('--mat-active-col', resolveColor(curColId, paletteTool));
    for (const b of swatchBtns) {
      const id = b.dataset.colorId;
      b.style.backgroundColor = resolveColor(id, paletteTool);
      b.classList.toggle('active', id === curColId);
    }
    widthBtns.forEach((b, i) => b.classList.toggle('active', i === widthIdx));
    btnUndo.classList.toggle('mat-disabled', undoStack.length === 0);
    btnRedo.classList.toggle('mat-disabled', redoStack.length === 0);
    btnClear.classList.toggle('mat-disabled', strokes.length === 0);
    if (!strokes.length && clearArmed) disarmClear();
    if (btnTheme) {
      const themeOn = window.__matDark ? window.__matDark.get() : dark;
      const wantIcon = themeOn ? 'sun' : 'moon';
      if (btnTheme.dataset.icon !== wantIcon) {
        btnTheme.dataset.icon = wantIcon;
        btnTheme.innerHTML = SVG_ICONS[wantIcon];
        btnTheme.title = themeOn ? 'Светлая тема (Alt+Shift+D)' : 'Тёмная тема (Alt+Shift+D)';
      }
    }
    if (btnCheat && window.__matCheat) {
      btnCheat.classList.toggle('active', window.__matCheat.isOpen());
    }
    btnCollapse.style.transform = collapsed ? 'rotate(180deg)' : 'none';
    pushDrawStateToNative();
  }

  function setColor(nextId) {
    if (!COLORS.some((x) => x.id === nextId)) return;
    disarmClear();
    if (tool === 'highlighter') {
      hlColorId = nextId;
      try { localStorage.setItem(HL_COLOR_KEY, hlColorId); } catch {}
    } else {
      colorId = nextId;
      try { localStorage.setItem(COLOR_KEY, colorId); } catch {}
      if (!isAndroidNativeInk() && (tool === 'cursor' || tool === 'eraser')) setTool('pen', false);
      else if (isAndroidNativeInk() && tool === 'eraser') setTool('pen', false);
    }
    syncBarUI();
  }

  function setWidth(idx) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= WIDTHS.length) return;
    disarmClear();
    widthIdx = idx;
    try { localStorage.setItem(WIDTH_KEY, String(widthIdx)); } catch {}
    if (!isAndroidNativeInk() && (tool === 'cursor' || tool === 'eraser')) setTool('pen', false);
    else if (isAndroidNativeInk() && tool === 'eraser') setTool('pen', false);
    syncBarUI();
  }

  function setTool(next, notify = true, toolSeq = null) {
    if (typeof toolSeq === 'number' && Number.isFinite(toolSeq) && toolSeq > lastNativeToolSeq) {
      lastNativeToolSeq = toolSeq;
    }
    disarmClear();
    pendingForwardTap = null;
    flushPendingEdits();
    tool = next;
    try { localStorage.setItem(TOOL_KEY, tool); } catch {}
    syncBarUI();
    if (hasMatDarkFilter()) syncDarkFixedFallback();
    if (notify) {
      const names = isAndroidNativeInk()
        ? { cursor: 'Курсор', pen: 'Карандаш', highlighter: 'Маркер', eraser: 'Стёрка' }
        : { cursor: 'Курсор (V)', pen: 'Карандаш (B)', highlighter: 'Маркер (H)', eraser: 'Стёрка (E)' };
      showToast(names[next] || next);
    }
  }

  function setVisible(on) {
    disarmClear();
    pendingForwardTap = null;
    flushPendingEdits();
    if (!on && dragBar) endDragBar();
    visible = !!on;
    try { localStorage.setItem(VIS_KEY, visible ? '1' : '0'); } catch {}
    if (!visible && tool !== 'cursor') tool = 'cursor';
    syncVisibility();
    syncBarUI();
    if (visible) {
      applyBarPos();
      syncDarkFixedFallback();
    }
    scheduleMetricsPush(true);
  }

  // --- Построение плавной векторной ленты с утолщением от скорости ---
  function fmt(n) {
    return (Math.round(n * 100) / 100).toString();
  }

  // Плавная выборка кривой через квадратичные Безье по серединам (убирает угловатость на быстрых штрихах)
  function sampleSmoothRibbonPoints(rawPts) {
    const n = rawPts.length;
    if (n <= 2) return rawPts;
    const out = [rawPts[0]];
    const androidInk = isAndroidNativeInk();
    const sagittaTol = androidInk ? 0.35 : 0.16;
    const maxSub = androidInk ? 8 : 20;
    const minStep = 0;
    for (let i = 1; i < n - 1; i++) {
      const p0 = i === 1 ? rawPts[0] : {
        x: (rawPts[i - 1].x + rawPts[i].x) * 0.5,
        y: (rawPts[i - 1].y + rawPts[i].y) * 0.5,
        r: (rawPts[i - 1].r + rawPts[i].r) * 0.5,
      };
      const ctrl = rawPts[i];
      const p2 = i === n - 2 ? rawPts[n - 1] : {
        x: (rawPts[i].x + rawPts[i + 1].x) * 0.5,
        y: (rawPts[i].y + rawPts[i + 1].y) * 0.5,
        r: (rawPts[i].r + rawPts[i + 1].r) * 0.5,
      };
      const midX = (p0.x + p2.x) * 0.5;
      const midY = (p0.y + p2.y) * 0.5;
      const sagitta = Math.hypot(ctrl.x - midX, ctrl.y - midY);
      const subCurve = Math.ceil(Math.sqrt(sagitta / sagittaTol));
      const subRadius = Math.abs(p2.r - p0.r) > 0.4 ? Math.ceil(Math.abs(p2.r - p0.r) / 0.45) : 1;
      const sub = Math.max(1, Math.min(maxSub, Math.max(subCurve, subRadius)));
      for (let s = 1; s <= sub; s++) {
        const t = s / sub;
        const mt = 1 - t;
        const nx = mt * mt * p0.x + 2 * mt * t * ctrl.x + t * t * p2.x;
        const ny = mt * mt * p0.y + 2 * mt * t * ctrl.y + t * t * p2.y;
        if (minStep > 0 && !(i === n - 2 && s === sub)) {
          const prev = out[out.length - 1];
          if (Math.hypot(nx - prev.x, ny - prev.y) < minStep) continue;
        }
        out.push({
          x: nx,
          y: ny,
          r: mt * mt * p0.r + 2 * mt * t * ctrl.r + t * t * p2.r,
        });
      }
    }
    return out;
  }

  function ccwCirclePath(x, y, r) {
    const rr = Math.max(0.55, r);
    // Оба полукруга идут CCW (sweep=0), чтобы обход совпадал с капсулами под fill-rule="nonzero"
    return `M${fmt(x + rr)},${fmt(y)} A${fmt(rr)},${fmt(rr)} 0 1,0 ${fmt(x - rr)},${fmt(y)} A${fmt(rr)},${fmt(rr)} 0 1,0 ${fmt(x + rr)},${fmt(y)} Z`;
  }

  function simplifyOutline(arr, tol) {
    const n = arr.length;
    if (n <= 2) return arr;
    const tolSq = tol * tol;
    const keep = new Uint8Array(n);
    keep[0] = 1;
    keep[n - 1] = 1;
    const stack = [0, n - 1];
    while (stack.length) {
      const end = stack.pop();
      const start = stack.pop();
      if (end - start <= 1) continue;
      const ax = arr[start][0], ay = arr[start][1];
      const bx = arr[end][0], by = arr[end][1];
      const dx = bx - ax, dy = by - ay;
      const lenSq = dx * dx + dy * dy;
      let maxDistSq = -1;
      let splitIdx = -1;
      for (let i = start + 1; i < end; i++) {
        const px = arr[i][0], py = arr[i][1];
        let distSq;
        if (lenSq > 1e-9) {
          let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
          if (t < 0) t = 0;
          else if (t > 1) t = 1;
          const ex = px - (ax + t * dx);
          const ey = py - (ay + t * dy);
          distSq = ex * ex + ey * ey;
        } else {
          const ex = px - ax;
          const ey = py - ay;
          distSq = ex * ex + ey * ey;
        }
        if (distSq > maxDistSq) {
          maxDistSq = distSq;
          splitIdx = i;
        }
      }
      if (maxDistSq > tolSq && splitIdx !== -1) {
        keep[splitIdx] = 1;
        stack.push(start, splitIdx, splitIdx, end);
      }
    }
    const res = [];
    for (let i = 0; i < n; i++) {
      if (keep[i]) res.push(arr[i]);
    }
    return res;
  }

  function buildRibbonSVGPath(rawPts) {
    if (!rawPts.length) return '';
    if (rawPts.length === 1) {
      const p = rawPts[0];
      return ccwCirclePath(p.x, p.y, Math.max(0.7, p.r));
    }

    const pts = sampleSmoothRibbonPoints(rawPts);
    const n = pts.length;

    // Сглаживание радиусов вдоль штриха, чтобы переходы толщины от скорости были шёлковыми
    const radii = pts.map((p) => Math.max(0.55, p.r));
    for (let pass = 0; pass < 2; pass++) {
      const next = radii.slice();
      for (let i = 1; i < n - 1; i++) {
        next[i] = radii[i - 1] * 0.25 + radii[i] * 0.5 + radii[i + 1] * 0.25;
      }
      for (let i = 1; i < n - 1; i++) radii[i] = next[i];
    }

    // Точная огибающая круглой кисти: объединяем гладкие участки (поворот < 38°, без самопересечения)
    // в единый замкнутый CCW-полигон с круглыми колпачками на концах и резких углах (4, 2, M, Z).
    // Это сокращает число SVG-дуг и подпутей на ~80-90% (быстрее в Moz2D/WebRender и Skia).
    const parts = [];
    const segs = [];
    for (let i = 1; i < n; i++) {
      const x0 = pts[i - 1].x, y0 = pts[i - 1].y, r0 = radii[i - 1];
      const x1 = pts[i].x, y1 = pts[i].y, r1 = radii[i];
      const dx = x1 - x0;
      const dy = y1 - y0;
      const d = Math.hypot(dx, dy);

      if (d <= Math.abs(r0 - r1) + 1e-3) {
        if (r0 >= r1) parts.push(ccwCirclePath(x0, y0, r0));
        else parts.push(ccwCirclePath(x1, y1, r1));
        continue;
      }

      const ux = dx / d;
      const uy = dy / d;
      const nx = -uy;
      const ny = ux;
      const c = Math.max(-0.999, Math.min(0.999, (r0 - r1) / d));
      const s = Math.sqrt(1 - c * c);

      // Внешние касательные нормали: + (левая сторона по ходу движения), - (правая сторона)
      const wpx = c * ux + s * nx;
      const wpy = c * uy + s * ny;
      const wmx = c * ux - s * nx;
      const wmy = c * uy - s * ny;

      segs.push({
        i, x0, y0, r0, x1, y1, r1, ux, uy, c,
        wpx, wpy, wmx, wmy,
        ax: x0 + r0 * wpx, ay: y0 + r0 * wpy,
        bx: x1 + r1 * wpx, by: y1 + r1 * wpy,
        cx: x1 + r1 * wmx, cy: y1 + r1 * wmy,
        ex: x0 + r0 * wmx, ey: y0 + r0 * wmy,
        largeEnd: c < 0 ? 1 : 0,
        largeStart: c > 0 ? 1 : 0,
      });
    }

    let runStart = 0;
    while (runStart < segs.length) {
      const s0 = segs[runStart];
      const leftPts = [[s0.ax, s0.ay]];
      const rightPts = [[s0.ex, s0.ey]];
      let runEnd = runStart;

      while (runEnd + 1 < segs.length) {
        const prev = segs[runEnd];
        const curr = segs[runEnd + 1];
        if (curr.i !== prev.i + 1) break;
        const dot = prev.ux * curr.ux + prev.uy * curr.uy;
        if (dot <= 0.78 || Math.abs(prev.c) >= 0.5 || Math.abs(curr.c) >= 0.5) break;

        let bpx = prev.wpx + curr.wpx, bpy = prev.wpy + curr.wpy;
        const bpLen = Math.hypot(bpx, bpy);
        let bmx = prev.wmx + curr.wmx, bmy = prev.wmy + curr.wmy;
        const bmLen = Math.hypot(bmx, bmy);
        if (bpLen < 1e-4 || bmLen < 1e-4) break;
        bpx /= bpLen; bpy /= bpLen;
        bmx /= bmLen; bmy /= bmLen;

        const rJ = prev.r1;
        const lpx = prev.x1 + rJ * bpx, lpy = prev.y1 + rJ * bpy;
        const rpx = prev.x1 + rJ * bmx, rpy = prev.y1 + rJ * bmy;

        const lastL = leftPts[leftPts.length - 1];
        const lastR = rightPts[rightPts.length - 1];
        const fwdPrevL = (lpx - lastL[0]) * prev.ux + (lpy - lastL[1]) * prev.uy;
        const fwdPrevR = (rpx - lastR[0]) * prev.ux + (rpy - lastR[1]) * prev.uy;
        const fwdCurrL = (curr.bx - lpx) * curr.ux + (curr.by - lpy) * curr.uy;
        const fwdCurrR = (curr.cx - rpx) * curr.ux + (curr.cy - rpy) * curr.uy;
        if (fwdPrevL <= 0 || fwdPrevR <= 0 || fwdCurrL <= 0 || fwdCurrR <= 0) break;

        leftPts.push([lpx, lpy]);
        rightPts.push([rpx, rpy]);
        runEnd++;
      }

      const sLast = segs[runEnd];
      leftPts.push([sLast.bx, sLast.by]);
      rightPts.push([sLast.cx, sLast.cy]);

      const flatTol = isAndroidNativeInk() ? 0.10 : 0.18;
      const simpL = simplifyOutline(leftPts, flatTol);
      const simpR = simplifyOutline(rightPts, flatTol);

      const cmd = [`M${fmt(simpL[0][0])},${fmt(simpL[0][1])}`];
      for (let k = 1; k < simpL.length; k++) {
        cmd.push(`L${fmt(simpL[k][0])},${fmt(simpL[k][1])}`);
      }
      cmd.push(`A${fmt(sLast.r1)},${fmt(sLast.r1)} 0 ${sLast.largeEnd},0 ${fmt(sLast.cx)},${fmt(sLast.cy)}`);
      for (let k = simpR.length - 2; k >= 0; k--) {
        cmd.push(`L${fmt(simpR[k][0])},${fmt(simpR[k][1])}`);
      }
      cmd.push(`A${fmt(s0.r0)},${fmt(s0.r0)} 0 ${s0.largeStart},0 ${fmt(s0.ax)},${fmt(s0.ay)} Z`);
      parts.push(cmd.join(' '));

      runStart = runEnd + 1;
    }

    return parts.length ? parts.join(' ') : ccwCirclePath(pts[0].x, pts[0].y, radii[0]);
  }

  function buildHighlighterSVGPath(pts) {
    if (!pts.length) return '';
    if (pts.length === 1) {
      return `M${fmt(pts[0].x)},${fmt(pts[0].y)} L${fmt(pts[0].x + 0.1)},${fmt(pts[0].y)}`;
    }
    const parts = [`M${fmt(pts[0].x)},${fmt(pts[0].y)}`];
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i].x + pts[i + 1].x) * 0.5;
      const my = (pts[i].y + pts[i + 1].y) * 0.5;
      parts.push(`Q${fmt(pts[i].x)},${fmt(pts[i].y)} ${fmt(mx)},${fmt(my)}`);
    }
    const last = pts[pts.length - 1];
    parts.push(`L${fmt(last.x)},${fmt(last.y)}`);
    return parts.join(' ');
  }

  function buildColorMap() {
    const dark = isDarkTheme();
    const pen = new Map();
    const hl = new Map();
    for (let i = 0; i < COLORS.length; i++) {
      pen.set(COLORS[i].id, dark ? COLORS[i].dark : COLORS[i].light);
      hl.set(COLORS[i].id, dark ? COLORS[i].hlDark : COLORS[i].hlLight);
    }
    return { pen, hl };
  }

  function styleStrokeEl(el, s, cachePath = true, resolvedCol = null) {
    const col = resolvedCol || resolveColor(s.colorId, s.tool);
    el.dataset.col = col;
    if (s.tool === 'highlighter') {
      el.setAttribute('fill', 'none');
      el.setAttribute('stroke', col);
      el.setAttribute('stroke-opacity', '1');
      el.setAttribute('stroke-width', fmt(s.width * 5.2));
      el.setAttribute('stroke-linecap', 'round');
      el.setAttribute('stroke-linejoin', 'round');
      const d = (cachePath && s.d) ? s.d : buildHighlighterSVGPath(s.points);
      if (cachePath) s.d = d;
      el.setAttribute('d', d);
    } else {
      el.setAttribute('fill', col);
      el.setAttribute('fill-rule', 'nonzero');
      el.setAttribute('stroke', 'none');
      const d = (cachePath && s.d) ? s.d : buildRibbonSVGPath(s.points);
      if (cachePath) s.d = d;
      el.setAttribute('d', d);
    }
  }

  function createStrokeElement(s) {
    const el = document.createElementNS(SVG_NS, 'path');
    el.dataset.sid = String(s.id);
    styleStrokeEl(el, s);
    (s.tool === 'highlighter' ? hlLayer : penLayer).append(el);
    s.el = el;
    return el;
  }

  function reconcileLayer(layer, list, colorMap) {
    const fallbackCol = colorMap.get('auto');
    if (layer.childNodes.length === 0 && list.length > 1) {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        const el = document.createElementNS(SVG_NS, 'path');
        el.dataset.sid = String(s.id);
        styleStrokeEl(el, s, true, colorMap.get(s.colorId) || fallbackCol);
        s.el = el;
        frag.appendChild(el);
      }
      layer.appendChild(frag);
      return;
    }
    const wantedIds = new Set();
    for (let i = 0; i < list.length; i++) wantedIds.add(list[i].id);
    const existing = new Map();
    for (let node = layer.firstChild; node; ) {
      const next = node.nextSibling;
      const sid = node.dataset ? Number(node.dataset.sid) : NaN;
      if (wantedIds.has(sid) && !existing.has(sid)) {
        existing.set(sid, node);
      } else {
        node.remove();
      }
      node = next;
    }
    let cursor = layer.firstChild;
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      const col = colorMap.get(s.colorId) || fallbackCol;
      let el = existing.get(s.id);
      if (el) {
        if (el.dataset.col !== col) {
          el.dataset.col = col;
          if (s.tool === 'highlighter') el.setAttribute('stroke', col);
          else el.setAttribute('fill', col);
        }
        s.el = el;
      } else {
        el = document.createElementNS(SVG_NS, 'path');
        el.dataset.sid = String(s.id);
        styleStrokeEl(el, s, true, col);
        s.el = el;
      }
      if (el === cursor) {
        cursor = cursor.nextSibling;
      } else {
        layer.insertBefore(el, cursor);
      }
    }
  }

  function rebuildAllSVG() {
    const hlList = [];
    const penList = [];
    for (let i = 0; i < strokes.length; i++) {
      const s = strokes[i];
      if (s.tool === 'highlighter') hlList.push(s);
      else penList.push(s);
    }
    const maps = buildColorMap();
    reconcileLayer(hlLayer, hlList, maps.hl);
    reconcileLayer(penLayer, penList, maps.pen);
  }

  function recolorAllSVG() {
    const maps = buildColorMap();
    const fallbackPen = maps.pen.get('auto');
    const fallbackHl = maps.hl.get('auto');
    for (let i = 0; i < strokes.length; i++) {
      const s = strokes[i];
      if (!s.el) continue;
      if (s.tool === 'highlighter') {
        const col = maps.hl.get(s.colorId) || fallbackHl;
        s.el.dataset.col = col;
        s.el.setAttribute('stroke', col);
      } else {
        const col = maps.pen.get(s.colorId) || fallbackPen;
        s.el.dataset.col = col;
        s.el.setAttribute('fill', col);
      }
    }
    if (activeStroke) {
      if (activeStroke.tool === 'highlighter') {
        const col = maps.hl.get(activeStroke.colorId) || fallbackHl;
        livePath.dataset.col = col;
        livePath.setAttribute('stroke', col);
      } else {
        const col = maps.pen.get(activeStroke.colorId) || fallbackPen;
        livePath.dataset.col = col;
        livePath.setAttribute('fill', col);
      }
    }
  }

  function renderLive() {
    liveRaf = 0;
    if (!activeStroke) {
      livePath.removeAttribute('d');
      liveSvgEl.style.zIndex = '';
      liveSvgEl.classList.remove('mat-live-hl');
      return;
    }
    liveSvgEl.classList.toggle('mat-live-hl', activeStroke.tool === 'highlighter');
    styleStrokeEl(livePath, activeStroke, false);
  }

  function scheduleRenderLive() {
    if (liveRaf) return;
    liveRaf = requestAnimationFrame(renderLive);
  }

  function computeBBox(pts, pad) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
  }

  // --- Нативное сохранение стилусных черновиков на Android (переживает перезагрузки / LTE-дропы) ---
  let draftSaveTimer = 0;
  const MAX_DRAFT_BYTES = 1_850_000;
  const MAX_SAVED_STROKES = 750;
  const RECENT_UNDECIMATED = 50;

  function inkDraftKey() {
    return currentRouteKey;
  }

  function decimateStrokePoints(pts, tol) {
    const n = pts.length;
    if (n <= 2) return pts;
    const tolSq = tol * tol;
    const keep = new Uint8Array(n);
    keep[0] = 1;
    keep[n - 1] = 1;
    const stack = [0, n - 1];
    while (stack.length) {
      const end = stack.pop();
      const start = stack.pop();
      if (end - start <= 1) continue;
      const ax = pts[start].x, ay = pts[start].y;
      const bx = pts[end].x, by = pts[end].y;
      const dx = bx - ax, dy = by - ay;
      const lenSq = dx * dx + dy * dy;
      let maxDistSq = -1;
      let splitIdx = -1;
      for (let i = start + 1; i < end; i++) {
        const px = pts[i].x, py = pts[i].y;
        let distSq;
        if (lenSq > 1e-9) {
          let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
          if (t < 0) t = 0;
          else if (t > 1) t = 1;
          const ex = px - (ax + t * dx);
          const ey = py - (ay + t * dy);
          distSq = ex * ex + ey * ey;
        } else {
          const ex = px - ax;
          const ey = py - ay;
          distSq = ex * ex + ey * ey;
        }
        if (distSq > maxDistSq) {
          maxDistSq = distSq;
          splitIdx = i;
        }
      }
      if (maxDistSq > tolSq && splitIdx !== -1) {
        keep[splitIdx] = 1;
        stack.push(start, splitIdx, splitIdx, end);
      }
    }
    const res = [];
    for (let i = 0; i < n; i++) {
      if (keep[i]) res.push(pts[i]);
    }
    return res;
  }

  function serializeCompactStroke(s, pts) {
    return {
      t: s.tool,
      c: s.colorId,
      w: s.width,
      p: pts.map((pt) => [
        Math.round(pt.x * 10) / 10,
        Math.round(pt.y * 10) / 10,
        Math.round(pt.r * 100) / 100,
      ]),
    };
  }

  function getCompactStrokeJson(s) {
    if (typeof s._compactJson === 'string') return s._compactJson;
    s._compactJson = JSON.stringify(serializeCompactStroke(s, s.points));
    return s._compactJson;
  }

  function getDecimatedStrokeJson(s) {
    if (typeof s._decimatedJson === 'string') return s._decimatedJson;
    s._decimatedJson = JSON.stringify(serializeCompactStroke(s, decimateStrokePoints(s.points, 0.35)));
    return s._decimatedJson;
  }

  function saveStrokesListNow(targetKey, list) {
    if (!isAndroidNativeInk() || !window.MatNative?.savePageInk) return;
    try {
      const sourceList = list.length > MAX_SAVED_STROKES
        ? list.slice(list.length - MAX_SAVED_STROKES)
        : list;
      let parts = sourceList.map(getCompactStrokeJson);
      let json = parts.length ? ('[' + parts.join(',') + ']') : '[]';
      if (json.length > MAX_DRAFT_BYTES && sourceList.length > RECENT_UNDECIMATED) {
        const cut = sourceList.length - RECENT_UNDECIMATED;
        parts = sourceList.map((s, idx) =>
          idx < cut ? getDecimatedStrokeJson(s) : getCompactStrokeJson(s)
        );
        json = '[' + parts.join(',') + ']';
      }
      while (json.length > MAX_DRAFT_BYTES && parts.length > 1) {
        const drop = Math.max(1, Math.floor(parts.length * 0.15));
        parts = parts.slice(drop);
        json = '[' + parts.join(',') + ']';
      }
      window.MatNative.savePageInk(targetKey || inkDraftKey(), json);
    } catch {}
  }

  function saveStrokesNow(explicitKey = null) {
    saveStrokesListNow(explicitKey || inkDraftKey(), strokes);
  }

  function saveStrokes() {
    if (!isAndroidNativeInk() || !window.MatNative?.savePageInk) return;
    clearTimeout(draftSaveTimer);
    const schedule = (delayMs) => {
      draftSaveTimer = setTimeout(() => {
        draftSaveTimer = 0;
        if (hydratedEpoch !== documentEpoch && performance.now() < hydrateWaitUntil) {
          schedule(250);
          return;
        }
        saveStrokesNow();
      }, delayMs);
    };
    schedule(strokes.length > 250 ? 4500 : 2200);
  }

  function purgeLegacyStrokeStorage() {
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith(STROKE_PREFIX)) sessionStorage.removeItem(k);
      }
    } catch {}
  }

  let hydratedEpoch = -1;
  let hydrateWaitUntil = 0;

  function cloneStrokeShallow(s) {
    return {
      id: s.id,
      tool: s.tool,
      colorId: s.colorId,
      width: s.width,
      bbox: s.bbox,
      points: s.points,
      d: s.d || null,
      _compactJson: s._compactJson || null,
      _decimatedJson: s._decimatedJson || null,
      el: null,
    };
  }

  function cloneStrokeStripped(s) {
    return {
      id: s.id,
      tool: s.tool,
      colorId: s.colorId,
      width: s.width,
      bbox: s.bbox,
      points: s.points,
      d: null,
      _compactJson: s._compactJson || null,
      _decimatedJson: s._decimatedJson || null,
      el: null,
    };
  }

  function countMemUniquePoints(mem) {
    const seen = new Set();
    let total = 0;
    const addList = (list) => {
      if (!Array.isArray(list)) return;
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s || seen.has(s.id)) continue;
        seen.add(s.id);
        total += s.points ? s.points.length : 0;
      }
    };
    addList(mem.strokes);
    if (Array.isArray(mem.undoStack)) {
      for (let i = 0; i < mem.undoStack.length; i++) addList(mem.undoStack[i]);
    }
    if (Array.isArray(mem.redoStack)) {
      for (let i = 0; i < mem.redoStack.length; i++) addList(mem.redoStack[i]);
    }
    return total;
  }

  function evictPageMemory() {
    const maxPages = getPageMemoryMax();
    const maxPts = getPageMemoryMaxPoints();
    let totalPts = 0;
    for (const m of pageMemoryStore.values()) totalPts += (m.pointsCount || 0);
    while (pageMemoryStore.size > maxPages || (pageMemoryStore.size > 1 && totalPts > maxPts)) {
      const oldest = pageMemoryStore.keys().next().value;
      if (oldest === undefined) break;
      const val = pageMemoryStore.get(oldest);
      totalPts -= (val?.pointsCount || 0);
      pageMemoryStore.delete(oldest);
    }
  }

  function saveToPageMemory(key) {
    if (!key) return;
    if (pageMemoryStore.has(key)) pageMemoryStore.delete(key);
    const androidInk = isAndroidNativeInk();
    const hydrated = !androidInk || hydratedEpoch === documentEpoch;
    const memStrokes = strokes.map(cloneStrokeStripped);
    let memUndo = [];
    let memRedo = [];
    if (androidInk) {
      if (!hydrated) {
        memUndo = undoStack.map((snap) => snap.map(cloneStrokeStripped));
        memRedo = redoStack.map((snap) => snap.map(cloneStrokeStripped));
      }
    } else {
      memUndo = undoStack.slice(-4).map((snap) => snap.map(cloneStrokeStripped));
    }
    const entry = {
      strokes: memStrokes,
      undoStack: memUndo,
      redoStack: memRedo,
      hydrated,
      pointsCount: 0,
    };
    entry.pointsCount = countMemUniquePoints(entry);
    pageMemoryStore.set(key, entry);
    evictPageMemory();
  }

  function parseDraftStrokes(raw) {
    if (typeof raw !== 'string' || !raw.startsWith('[')) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return null;
      const loaded = [];
      for (const item of parsed) {
        if (!item || !Array.isArray(item.p) || !item.p.length) continue;
        const sTool = item.t === 'highlighter' ? 'highlighter' : 'pen';
        const sColor = COLORS.some((c) => c.id === item.c) ? item.c : 'auto';
        const wRaw = Number(item.w);
        const sWidth = Number.isFinite(wRaw) && wRaw > 0 ? wRaw : WIDTHS[0].px;
        const pts = [];
        for (let i = 0; i < item.p.length; i++) {
          const pt = item.p[i];
          if (!Array.isArray(pt) || pt.length < 2) continue;
          const x = Number(pt[0]);
          const y = Number(pt[1]);
          if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
          const rRaw = Number(pt[2]);
          pts.push({ x, y, r: Math.max(0.55, Number.isFinite(rRaw) && rRaw > 0 ? rRaw : 1) });
        }
        if (!pts.length) continue;
        const maxR = pts.reduce((m, p) => Math.max(m, p.r), sWidth);
        const pad = sTool === 'highlighter' ? sWidth * 3.5 : maxR + 2;
        loaded.push({
          id: nextStrokeId++,
          tool: sTool,
          colorId: sColor,
          width: sWidth,
          points: pts,
          bbox: computeBBox(pts, pad),
          _compactJson: null,
          _decimatedJson: null,
          el: null,
        });
      }
      return loaded;
    } catch {
      return null;
    }
  }

  function applyLoadedDraft(pageKey, raw, expectedEpoch = null) {
    const isCurrentKey = pageKey === inkDraftKey() || (!location.search && !getActiveQuizQuestionSuffix() && pageKey === (location.pathname || '/'));
    if (!isCurrentKey) {
      // Пользователь успел переключиться на другой вопрос (<1500 мс) до прихода async-черновика:
      // безопасно сливаем загруженный черновик в pageMemoryStore и досохраняем!
      const mem = pageMemoryStore.get(pageKey);
      if (mem && !mem.hydrated) {
        const loadedLate = parseDraftStrokes(raw);
        if (loadedLate) {
          mem.hydrated = true;
          if (loadedLate.length) {
            const hadLocal = mem.strokes.length > 0;
            if (mem.undoStack.length) {
              mem.undoStack = mem.undoStack.map((snap) => loadedLate.map(cloneStrokeShallow).concat(snap));
            }
            if (mem.redoStack.length) {
              mem.redoStack = mem.redoStack.map((snap) => loadedLate.map(cloneStrokeShallow).concat(snap));
            }
            mem.strokes = hadLocal ? loadedLate.concat(mem.strokes) : loadedLate;
            if (isAndroidNativeInk()) {
              mem.undoStack = [];
              mem.redoStack = [];
            }
            mem.pointsCount = countMemUniquePoints(mem);
            evictPageMemory();
            if (hadLocal) saveStrokesListNow(pageKey, mem.strokes);
          } else {
            if (isAndroidNativeInk()) {
              mem.undoStack = [];
              mem.redoStack = [];
            }
            mem.pointsCount = countMemUniquePoints(mem);
            evictPageMemory();
            if (mem.strokes.length > 0) saveStrokesListNow(pageKey, mem.strokes);
          }
          return true;
        }
      }
      return false;
    }
    if (expectedEpoch !== null && expectedEpoch !== documentEpoch) return false;
    if (hydratedEpoch === documentEpoch) return false;
    const loaded = parseDraftStrokes(raw);
    if (!loaded) return false;
    hydratedEpoch = documentEpoch;
    hydrateWaitUntil = 0;
    if (!loaded.length) {
      if (strokes.length > 0) saveStrokes();
      return true;
    }
    const hadNewStrokes = strokes.length > 0;
    // Препендим перед уже нарисованными за время async-загрузки штрихами и обновляем undo/redo-снимки,
    // чтобы Undo не стирал загруженный черновик
    if (undoStack.length) {
      undoStack = undoStack.map((snap) => loaded.map(cloneStrokeShallow).concat(snap));
    }
    if (redoStack.length) {
      redoStack = redoStack.map((snap) => loaded.map(cloneStrokeShallow).concat(snap));
    }
    if (nativeEraseSnapshot !== null) {
      nativeEraseSnapshot = loaded.map(cloneStrokeShallow).concat(nativeEraseSnapshot);
    }
    if (eraseSnapshot !== null) {
      eraseSnapshot = loaded.map(cloneStrokeShallow).concat(eraseSnapshot);
    }
    strokes = hadNewStrokes ? loaded.concat(strokes) : loaded;
    rebuildAllSVG();
    if (hadNewStrokes) saveStrokes();
    syncBarUI();
    return true;
  }

  function loadStrokesForCurrentPath(deferMetrics = false) {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = 0;
    disarmClear();
    clearTimeout(toastTimer);
    toastTimer = 0;
    toastEl.classList.remove('show', 'mat-toast-action');
    documentEpoch++;
    lastNativeToolSeq = 0;
    hydratedEpoch = -1;
    hydrateWaitUntil = 0;
    invalidateEditableRectCache();
    committedNativeIds.clear();
    if (activeStroke) {
      activeStroke = null;
      activePointerId = null;
      activePointerType = '';
      activeTouchStartMs = 0;
      activeTouchMoveDist = 0;
      livePath.removeAttribute('d');
    }
    sawMultiTouchDuringGesture = false;
    pendingForwardTap = null;
    liveSvgEl.style.zIndex = '';
    liveSvgEl.classList.remove('mat-live-hl');
    isErasing = false;
    eraseSnapshot = null;
    eraseChanged = false;
    lastErasePt = null;
    nativeEraseSnapshot = null;
    nativeEraseChanged = false;
    strokes = [];
    undoStack = [];
    redoStack = [];
    purgeLegacyStrokeStorage();

    const key = inkDraftKey();
    const mem = pageMemoryStore.get(key);
    let needNativeHydrate = isAndroidNativeInk() && !!window.MatNative?.loadPageInk;
    if (mem) {
      pageMemoryStore.delete(key);
      pageMemoryStore.set(key, mem);
      strokes = mem.strokes.map(cloneStrokeShallow);
      undoStack = mem.undoStack.map((snap) => snap.map(cloneStrokeShallow));
      redoStack = mem.redoStack.map((snap) => snap.map(cloneStrokeShallow));
      if (mem.hydrated || !isAndroidNativeInk()) {
        hydratedEpoch = documentEpoch;
        hydrateWaitUntil = 0;
        needNativeHydrate = false;
      }
    }
    if (needNativeHydrate) {
      try {
        const ep = documentEpoch;
        const cached = typeof window.MatNative.hasPageInkCached === 'function'
          ? !!window.MatNative.hasPageInkCached(key)
          : true;
        const maybeRaw = window.MatNative.loadPageInk(key);
        if (maybeRaw && typeof maybeRaw.then === 'function') {
          hydrateWaitUntil = performance.now() + 1500;
          maybeRaw.then((str) => {
            if (typeof str === 'string') applyLoadedDraft(key, str || '[]', ep);
          }).catch(() => {});
        } else if (cached) {
          applyLoadedDraft(key, (typeof maybeRaw === 'string' && maybeRaw) ? maybeRaw : '[]', ep);
          hydratedEpoch = documentEpoch;
          hydrateWaitUntil = 0;
        } else {
          hydrateWaitUntil = performance.now() + 1500;
        }
      } catch {}
    }
    rebuildAllSVG();
    syncBarUI();
    if (!deferMetrics && isAndroidNativeInk() && svgEl.isConnected) pushMetricsNow();
    scheduleMetricsPush(true);
  }

  function cloneState() {
    return strokes.map(cloneStrokeShallow);
  }

  const MAX_UNDO = 40;
  function pushUndo(snapshot) {
    undoStack.push(snapshot);
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    redoStack.length = 0;
  }

  function undo() {
    disarmClear();
    flushPendingEdits();
    if (!undoStack.length) return;
    redoStack.push(cloneState());
    strokes = undoStack.pop();
    rebuildAllSVG();
    saveStrokes();
    syncBarUI();
  }

  function redo() {
    disarmClear();
    flushPendingEdits();
    if (!redoStack.length) return;
    undoStack.push(cloneState());
    strokes = redoStack.pop();
    rebuildAllSVG();
    saveStrokes();
    syncBarUI();
  }

  function clearAll() {
    disarmClear();
    flushPendingEdits();
    if (!strokes.length) return;
    pushUndo(cloneState());
    strokes = [];
    rebuildAllSVG();
    saveStrokes();
    syncBarUI();
    showToast(
      isAndroidNativeInk() ? 'Очищено' : (isApplePlatform ? 'Очищено (⌘Z)' : 'Очищено (Ctrl+Z)'),
      { durationMs: 4000, actionLabel: 'Отменить', onAction: undo }
    );
  }

  // --- Object Eraser ---
  function distPtToSegSq(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq > 1e-6 ? ((px - ax) * dx + (py - ay) * dy) / lenSq : 0;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * dx, cy = ay + t * dy;
    const ex = px - cx, ey = py - cy;
    return ex * ex + ey * ey;
  }

  function segsIntersect(a, b, c, d) {
    const ccw = (p1, p2, p3) => (p3.y - p1.y) * (p2.x - p1.x) > (p2.y - p1.y) * (p3.x - p1.x);
    return (ccw(a, c, d) !== ccw(b, c, d)) && (ccw(a, b, c) !== ccw(a, b, d));
  }

  function strokeHitBySegment(s, pA, pB, radius) {
    const pad = radius + (s.tool === 'highlighter' ? s.width * 2.6 : s.width * 0.8);
    const segMinX = Math.min(pA.x, pB.x) - pad;
    const segMaxX = Math.max(pA.x, pB.x) + pad;
    const segMinY = Math.min(pA.y, pB.y) - pad;
    const segMaxY = Math.max(pA.y, pB.y) + pad;
    const b = s.bbox;
    if (b && (b.maxX < segMinX || b.minX > segMaxX || b.maxY < segMinY || b.minY > segMaxY)) return false;

    const rSq = pad * pad;
    const pts = s.points;
    if (pts.length === 1) return distPtToSegSq(pts[0].x, pts[0].y, pA.x, pA.y, pB.x, pB.y) <= rSq;
    for (let i = 1; i < pts.length; i++) {
      const q0 = pts[i - 1], q1 = pts[i];
      if (segsIntersect(pA, pB, q0, q1)) return true;
      if (distPtToSegSq(q0.x, q0.y, pA.x, pA.y, pB.x, pB.y) <= rSq) return true;
      if (distPtToSegSq(q1.x, q1.y, pA.x, pA.y, pB.x, pB.y) <= rSq) return true;
      if (distPtToSegSq(pA.x, pA.y, q0.x, q0.y, q1.x, q1.y) <= rSq) return true;
      if (distPtToSegSq(pB.x, pB.y, q0.x, q0.y, q1.x, q1.y) <= rSq) return true;
    }
    return false;
  }

  function eraseAlong(pA, pB, radius = 12) {
    for (let i = strokes.length - 1; i >= 0; i--) {
      if (strokeHitBySegment(strokes[i], pA, pB, radius)) {
        strokes[i].el?.remove();
        strokes.splice(i, 1);
        eraseChanged = true;
      }
    }
  }

  // --- Ввод пером / мышью с живым утолщением от скорости ---
  function refreshSvgRect() {
    cachedSvgRect = svgEl.getBoundingClientRect();
    return cachedSvgRect;
  }

  function docPoint(e) {
    const r = cachedSvgRect || refreshSvgRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function getDesktopEraseRadius() {
    const vvScale = Math.max(0.5, window.visualViewport?.scale || 1);
    return Math.max(2, Math.min(22, 12 / vvScale));
  }

  function computeRadius(baseWidth, velocityPxMs, e) {
    // Медленно (аккуратные мелкие символы/индексы) -> тонко (0.68×),
    // быстро (уверенный росчерк) -> сочное утолщение до 1.85×!
    const normV = Math.max(0, Math.min(1, (velocityPxMs - 0.10) / 1.15));
    const speedMul = 0.68 + 1.17 * Math.pow(normV, 0.72);
    const hasPenPress = e.pointerType === 'pen' && typeof e.pressure === 'number' && e.pressure > 0.01 && Math.abs(e.pressure - 0.5) > 0.02;
    const pressMul = hasPenPress ? (0.76 + 0.50 * Math.max(0.08, Math.min(1.0, e.pressure))) : 1.0;
    return Math.max(0.55, baseWidth * 0.5 * speedMul * pressMul);
  }

  function appendStrokeSample(stroke, e, forceFinal = false) {
    const pt = docPoint(e);
    const now = e.timeStamp || performance.now();
    const dt = Math.max(1.5, now - lastRawTime);
    const vvScale = Math.max(0.5, window.visualViewport?.scale || 1);
    const rawDist = Math.hypot(pt.x - lastRawX, pt.y - lastRawY);
    const instVel = (rawDist * vvScale) / dt; // visual px / ms
    smoothVel = smoothVel * 0.62 + instVel * 0.38;
    lastRawTime = now;
    lastRawX = pt.x;
    lastRawY = pt.y;

    const pts = stroke.points;
    const prev = pts[pts.length - 1];
    const dist = Math.hypot(pt.x - prev.x, pt.y - prev.y);
    const minStep = (forceFinal ? 0.35 : 1.1) / vvScale;
    if (dist < minStep) return;

    const alpha = forceFinal ? 1.0 : 0.72;
    const r = computeRadius(stroke.width, smoothVel, e);
    pts.push({
      x: prev.x + (pt.x - prev.x) * alpha,
      y: prev.y + (pt.y - prev.y) * alpha,
      r: prev.r * 0.35 + r * 0.65,
    });
  }

  function finishActiveStroke() {
    if (!activeStroke) return;
    const s = activeStroke;
    activeStroke = null;
    activePointerId = null;
    activePointerType = '';
    activeTouchStartMs = 0;
    activeTouchMoveDist = 0;
    cachedSvgRect = null;
    if (liveRaf) {
      cancelAnimationFrame(liveRaf);
      liveRaf = 0;
    }
    livePath.removeAttribute('d');
    liveSvgEl.style.zIndex = '';
    liveSvgEl.classList.remove('mat-live-hl');

    const maxR = s.points.reduce((m, p) => Math.max(m, p.r), s.width);
    const pad = s.tool === 'highlighter' ? s.width * 3.5 : maxR + 2;
    s.bbox = computeBBox(s.points, pad);
    s._compactJson = null;
    s._decimatedJson = null;
    pushUndo(cloneState());
    strokes.push(s);
    createStrokeElement(s);
    saveStrokes();
    syncBarUI();
  }

  // --- Авто-пропуск кликов на кнопки/ссылки/поля ввода при наведении ---
  const INTERACTIVE_SEL = [
    'a[href]', 'button', 'input', 'textarea', 'select', 'label', 'summary', 'details > summary',
    '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
    '[role="checkbox"]', '[role="radio"]', '[role="switch"]', '[role="option"]',
    '[role="textbox"]', '[contenteditable="true"]', '[contenteditable=""]',
    '.mq-editable-field', '.mq-textarea', '.mq-root-block',
    '[class*="answerInput" i]', '[class*="mathInput" i]', '[class*="inputBox" i]',
    '[class*="inputContainer" i]', '[id*="answerInput" i]', '[id*="mathInput" i]',
    'table#buttonBar td#buttons > div', 'div[data-mat-w="quiz-prog"] > div',
    'table.choicesTable td:first-child > div', 'table.choicesTable tr',
    'table.questionWidget-choicesTable tr', '.questionWidget-choiceLetterCircle',
    '.selectListFrame', '.selectListOptions', '.selectListOption',
    'div.selectList > div:first-child', 'div.mathIcon',
    '[class^="matheditor-toolbar-"]', '#progressBarPreviousButton',
    '#progressBarNextButton', '#exitButton', '[id^="stepButton-"]',
    '.button', '.continueButton', '.questionWidget-submitButton', '.questionWidget-skipButton',
    '.ltx_note', '.ltx_note_mark',
  ].join(',');

  // Формулы и основные рисунки/графики: поверх них ВСЕГДА можно рисовать стилусом
  // (даже если MathJax ставит tabindex="0", cursor: pointer или обработчик контекстного меню),
  // если только они не находятся внутри реальной кнопки/варианта ответа/дропдауна (проверяется выше через INTERACTIVE_SEL).
  const DRAWABLE_CONTENT_SEL = [
    'mjx-container', '.MathJax', '.MathJax_SVG', '.MathJax_Display',
    '.MathJax_CHTML', '.MathJax_Preview', '.MJX_Assistive_MathML',
    'svg[aria-labelledby^="MathJax"]', 'svg[data-mat-tex]',
    '.katex', '.katex-display', 'math',
    '.graphic', '.questionGraphicFrame', '.questionGraphic',
    '.exampleGraphic', '.lessonGraphic', '.explanationGraphic',
    'figure', 'figcaption', 'img', 'canvas', 'svg',
    '.ltx_figure', '.ltx_equation', '.ltx_eqn_table', '.ltx_Math',
  ].join(',');

  const SOFT_INTERACTIVE_SEL = '[onclick], [tabindex]:not([tabindex="-1"])';

  function isStructuralQuizProgPill(el) {
    if (!el || !document.getElementById('buttonBar') || !document.getElementById('questions')) return false;
    const pill = el.closest?.('[data-mat-w="quiz-prog"] > div, #wrap > div > div > div, #wrap > div > div, body > div > div > div, body > div > div');
    if (!pill || pill.closest('#questions, #buttonBar')) return false;
    const parent = pill.parentElement;
    if (!parent || parent.children.length < 3) return false;
    const qCount = document.querySelectorAll('#questions > div.question').length;
    if (qCount < 2 || parent.children.length < qCount) return false;
    const r = pill.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.width > 72 || r.height > 64) return false;
    return getComputedStyle(pill).cursor === 'pointer' || /^\s*\d{1,3}\s*$/.test(pill.textContent || '');
  }

  const EDITABLE_CHILD_SEL =
    '.mq-editable-field, .mq-textarea, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([data-mat-gem] *):not([data-mat-calc] *):not([data-mat-cheat] *), textarea:not([data-mat-gem] *):not([data-mat-calc] *), [contenteditable="true"]:not([data-mat-gem] *), [contenteditable=""]:not([data-mat-gem] *)';

  function isEditableVisible(el) {
    if (!el || !el.isConnected) return false;
    if (typeof el.checkVisibility === 'function') {
      if (!el.checkVisibility({ checkOpacity: true, opacityProperty: true, checkVisibilityCSS: true, visibilityProperty: true })) return false;
    }
    const cs = getComputedStyle(el);
    if (
      cs.display === 'none' ||
      cs.visibility === 'hidden' ||
      cs.visibility === 'collapse' ||
      cs.pointerEvents === 'none' ||
      parseFloat(cs.opacity) <= 0.01
    ) {
      return false;
    }
    return true;
  }

  let editableRectCache = null;
  let editableRectCacheAt = 0;
  let editableCacheExpireTimer = 0;
  const EDITABLE_CACHE_TTL_MS = 250;

  function invalidateEditableRectCache() {
    clearTimeout(editableCacheExpireTimer);
    editableCacheExpireTimer = 0;
    editableRectCache = null;
    editableRectCacheAt = 0;
  }

  function getVisibleEditableRects() {
    const now = performance.now();
    if (editableRectCache && (now - editableRectCacheAt) < EDITABLE_CACHE_TTL_MS) {
      return editableRectCache;
    }
    const fields = document.querySelectorAll(EDITABLE_CHILD_SEL);
    const list = [];
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      const r = f.getBoundingClientRect();
      if (r.width <= 0 && r.height <= 0) continue;
      if (!isEditableVisible(f)) continue;
      let pr = null;
      const p = f.parentElement;
      if (p && p !== document.body && p !== document.documentElement) {
        const candidate = p.getBoundingClientRect();
        // Только тесная рамка-обёртка самого поля ввода (не общий абзац с формулами/рисунками рядом!)
        if (
          candidate.width > 0 && candidate.height > 0 &&
          candidate.width <= r.width + 36 && candidate.height <= r.height + 24 &&
          !p.querySelector('mjx-container, .MathJax, .MathJax_SVG, img, canvas')
        ) {
          pr = candidate;
        }
      }
      list.push({ el: f, r, pr });
    }
    editableRectCache = list;
    editableRectCacheAt = now;
    clearTimeout(editableCacheExpireTimer);
    editableCacheExpireTimer = setTimeout(() => {
      editableCacheExpireTimer = 0;
      editableRectCache = null;
      editableRectCacheAt = 0;
    }, 300);
    return list;
  }

  function isInsideAnswerInputBox(el, clientX, clientY) {
    const cached = getVisibleEditableRects();
    if (!cached.length) return false;

    const onDrawable = !!(el && el.closest?.(DRAWABLE_CONTENT_SEL));

    // 1. Само поле ввода или его внутренний потомок
    if (el) {
      for (let j = 0; j < cached.length; j++) {
        const cEl = cached[j].el;
        if (!cEl.isConnected) continue;
        if (cEl === el || cEl.contains(el)) return true;
      }
    }

    // 2. Компактный буфер вокруг реального прямоугольника поля ввода (и его тесной рамки-обёртки).
    // Если перо прямо на формуле/рисунке рядом с полем — буфер минимальный (3px), чтобы можно было рисовать поверх формул!
    const padX = onDrawable ? 3 : 10;
    const padY = onDrawable ? 3 : 8;
    for (let i = 0; i < cached.length; i++) {
      const entry = cached[i];
      if (!entry.el.isConnected) continue;
      const r = entry.r;
      if (
        clientX >= r.left - padX && clientX <= r.right + padX &&
        clientY >= r.top - padY && clientY <= r.bottom + padY
      ) {
        return true;
      }
      const pr = entry.pr;
      if (
        !onDrawable && pr &&
        clientX >= pr.left - 6 && clientX <= pr.right + 6 &&
        clientY >= pr.top - 6 && clientY <= pr.bottom + 6
      ) {
        return true;
      }
    }
    return false;
  }

  function isInteractiveUnderPoint(clientX, clientY) {
    if (clientX < 0 || clientY < 0) return false;
    const stack = document.elementsFromPoint(clientX, clientY);
    for (let i = 0; i < stack.length; i++) {
      const el = stack[i];
      if (!el || el === document.documentElement || el === document.body) break;
      if (el === hitLayer || el === hlLayer || hlLayer.contains(el) || el === svgEl || svgEl.contains(el) || el === liveSvgEl || liveSvgEl.contains(el)) continue;
      if (el === uiLayer || uiLayer.contains(el)) return false;
      if (el.closest?.('#mat-calc-panel, #mat-calc-toggle')) return true;
      if (el.closest?.('#mat-calc-ui')) continue;
      if (el.closest?.('#mat-gem-panel, #mat-gem-toggle')) return true;
      if (el.closest?.('#mat-gem-ui')) continue;
      if (el.closest?.('#mat-cheat-head, .mc-sec-head, #mat-xp-box')) return true;
      if (el.closest?.('#mat-cheat-ui')) continue;

      if (el.closest(INTERACTIVE_SEL) || isStructuralQuizProgPill(el)) return true;
      if (isInsideAnswerInputBox(el, clientX, clientY)) return true;
      if (el.closest(DRAWABLE_CONTENT_SEL)) return false;

      const vpArea = (document.documentElement.clientWidth || 1200) * (document.documentElement.clientHeight || 800);
      const softHit = el.closest(SOFT_INTERACTIVE_SEL);
      if (softHit) {
        const sr = softHit.getBoundingClientRect();
        if (sr.width * sr.height < vpArea * 0.5) return true;
      }
      const cur = getComputedStyle(el).cursor;
      if (cur === 'pointer') {
        const r = el.getBoundingClientRect();
        const area = r.width * r.height;
        if (area < vpArea * 0.5) return true;
      }
      return false;
    }
    return isInsideAnswerInputBox(null, clientX, clientY);
  }

  function findBufferedEditableAt(el, clientX, clientY) {
    const cached = getVisibleEditableRects();
    if (!cached.length) return null;

    const onDrawable = !!(el && el.closest?.(DRAWABLE_CONTENT_SEL));

    if (el) {
      for (let j = 0; j < cached.length; j++) {
        const cEl = cached[j].el;
        if (!cEl.isConnected) continue;
        if (cEl === el || cEl.contains(el)) return cEl;
      }
    }

    const padX = onDrawable ? 3 : 10;
    const padY = onDrawable ? 3 : 8;
    for (let i = 0; i < cached.length; i++) {
      const entry = cached[i];
      if (!entry.el.isConnected) continue;
      const r = entry.r;
      if (
        clientX >= r.left - padX && clientX <= r.right + padX &&
        clientY >= r.top - padY && clientY <= r.bottom + padY
      ) {
        return entry.el;
      }
      const pr = entry.pr;
      if (
        !onDrawable && pr &&
        clientX >= pr.left - 6 && clientX <= pr.right + 6 &&
        clientY >= pr.top - 6 && clientY <= pr.bottom + 6
      ) {
        return entry.el;
      }
    }
    return null;
  }

  function findInteractiveElementAt(clientX, clientY) {
    if (clientX < 0 || clientY < 0) return null;
    const stack = document.elementsFromPoint(clientX, clientY);
    let firstCandidate = null;
    for (let i = 0; i < stack.length; i++) {
      const el = stack[i];
      if (!el || el === document.documentElement || el === document.body) break;
      if (el === hitLayer || el === hlLayer || hlLayer.contains(el) || el === svgEl || svgEl.contains(el) || el === liveSvgEl || liveSvgEl.contains(el)) continue;
      if (el === uiLayer || uiLayer.contains(el)) return null;
      if (el.closest?.('#mat-calc-panel, #mat-calc-toggle')) {
        return el.closest?.(INTERACTIVE_SEL) || el;
      }
      if (el.closest?.('#mat-calc-ui')) continue;
      if (el.closest?.('#mat-gem-panel, #mat-gem-toggle')) {
        return el.closest?.(INTERACTIVE_SEL) || el;
      }
      if (el.closest?.('#mat-gem-ui')) continue;
      if (el.closest?.('#mat-cheat-head, .mc-sec-head, #mat-xp-box')) {
        return el.closest?.(INTERACTIVE_SEL) || el;
      }
      if (el.closest?.('#mat-cheat-ui')) continue;

      const match = el.closest?.(INTERACTIVE_SEL);
      if (match) return match;
      const editable = findBufferedEditableAt(el, clientX, clientY);
      if (editable) return editable;
      firstCandidate = el;
      break;
    }
    const buffered = findBufferedEditableAt(null, clientX, clientY);
    if (buffered) return buffered;
    return firstCandidate;
  }

  function forwardTapToElement(el, clientX, clientY) {
    if (!el || !el.isConnected) return;
    if (performance.now() - lastNativeClickAt < 80) return;
    try {
      const mq = el.classList?.contains('mq-editable-field') ? el : el.closest?.('.mq-editable-field');
      if (mq) {
        const evOpts = { bubbles: true, cancelable: true, clientX, clientY, button: 0 };
        el.dispatchEvent(new MouseEvent('mousedown', evOpts));
        el.dispatchEvent(new MouseEvent('mouseup', evOpts));
        el.dispatchEvent(new MouseEvent('click', evOpts));
        const ta = mq.querySelector('.mq-textarea textarea, textarea');
        if (ta) ta.focus({ preventScroll: true });
        return;
      }
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) {
        el.focus({ preventScroll: true });
        if (typeof el.click === 'function') el.click();
        return;
      }
      if (typeof el.click === 'function') {
        el.click();
      } else {
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX, clientY, button: 0 }));
      }
    } catch {}
  }

  function cancelActiveTouchStroke() {
    if (!activeStroke) return;
    const pid = activePointerId;
    activeStroke = null;
    activePointerId = null;
    activePointerType = '';
    activeTouchStartMs = 0;
    activeTouchMoveDist = 0;
    cachedSvgRect = null;
    if (liveRaf) {
      cancelAnimationFrame(liveRaf);
      liveRaf = 0;
    }
    livePath.removeAttribute('d');
    liveSvgEl.style.zIndex = '';
    liveSvgEl.classList.remove('mat-live-hl');
    if (pid !== null) {
      try { hitLayer.releasePointerCapture(pid); } catch {}
    }
  }

  function cancelActiveTouchErase() {
    if (!isErasing) return;
    const pid = activePointerId;
    isErasing = false;
    lastErasePt = null;
    cachedSvgRect = null;
    activePointerId = null;
    activePointerType = '';
    activeTouchStartMs = 0;
    activeTouchMoveDist = 0;
    if (eraseChanged && eraseSnapshot) {
      strokes = eraseSnapshot;
      rebuildAllSVG();
      syncBarUI();
    }
    eraseSnapshot = null;
    eraseChanged = false;
    if (pid !== null) {
      try { hitLayer.releasePointerCapture(pid); } catch {}
    }
  }

  function setHoverPassThrough(on) {
    if (hoverPassThrough === on) return;
    hoverPassThrough = on;
    hitLayer.classList.toggle('mat-draw-passthrough', on);
  }

  function updateHoverPassThrough(clientX, clientY) {
    if (!visible || tool === 'cursor' || activePointerId !== null || activeStroke || isErasing || dragBar) {
      setHoverPassThrough(false);
      return;
    }
    setHoverPassThrough(isInteractiveUnderPoint(clientX, clientY));
  }

  function scheduleHoverCheck() {
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = 0;
      if (lastHoverX >= 0) updateHoverPassThrough(lastHoverX, lastHoverY);
    });
  }

  function scheduleDelayedHoverCheck(delayMs) {
    clearTimeout(hoverResetTimer);
    hoverResetTimer = setTimeout(() => {
      hoverResetTimer = 0;
      if (activePointerId === null && !activeStroke && !isErasing && lastHoverX >= 0) {
        updateHoverPassThrough(lastHoverX, lastHoverY);
      }
    }, delayMs);
  }

  function beginDrawPointer(e, forceEraser = false) {
    // Если предыдущий быстрый штрих не успел получить pointerup (например, новый pointerId у пера),
    // обязательно сохраняем его вместо перезаписи!
    if (activeStroke) finishActiveStroke();
    if (isErasing) {
      isErasing = false;
      lastErasePt = null;
      if (eraseChanged && eraseSnapshot) {
        pushUndo(eraseSnapshot);
        saveStrokes();
      }
      eraseSnapshot = null;
      eraseChanged = false;
    }

    clearTimeout(hoverResetTimer);
    hoverResetTimer = 0;
    pendingForwardTap = null;
    setHoverPassThrough(false);

    if (document.activeElement && isTypingTarget(document.activeElement)) {
      try { document.activeElement.blur(); } catch {}
    }

    e.preventDefault();
    activePointerId = e.pointerId;
    activePointerType = e.pointerType || '';
    activeTouchStartMs = activePointerType === 'touch' ? performance.now() : 0;
    activeTouchMoveDist = 0;
    lastTouchClientX = e.clientX;
    lastTouchClientY = e.clientY;
    if (activePointerType === 'touch' && activeTouchPointers.size <= 1 && e.isPrimary) {
      sawMultiTouchDuringGesture = false;
    }
    try { hitLayer.setPointerCapture(e.pointerId); } catch {}
    refreshSvgRect();

    const pt = docPoint(e);
    const deskEraseRad = getDesktopEraseRadius();
    if (tool === 'eraser' || forceEraser) {
      disarmClear();
      isErasing = true;
      eraseSnapshot = cloneState();
      eraseChanged = false;
      lastErasePt = pt;
      eraseAlong(pt, pt, deskEraseRad);
      return;
    }

    disarmClear();
    smoothVel = 0;
    lastRawTime = e.timeStamp || performance.now();
    lastRawX = pt.x;
    lastRawY = pt.y;
    const baseW = WIDTHS[widthIdx].px;
    const startR = computeRadius(baseW, 0, e);

    activeStroke = {
      id: nextStrokeId++,
      tool,
      colorId: activeColorIdForTool(tool),
      width: baseW,
      points: [{ x: pt.x, y: pt.y, r: startR }],
      bbox: null,
      _compactJson: null,
      _decimatedJson: null,
      el: null,
    };
    liveSvgEl.style.zIndex = activeStroke.tool === 'highlighter' ? '2147483636' : '';
    liveSvgEl.classList.toggle('mat-live-hl', activeStroke.tool === 'highlighter');
    scheduleRenderLive();
  }

  function handleActivePointerMove(e) {
    if (activePointerId !== e.pointerId) return;
    e.preventDefault();

    const evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
    const list = evs.length ? evs : [e];

    if (activePointerType === 'touch') {
      for (const ce of list) {
        activeTouchMoveDist += Math.hypot(ce.clientX - lastTouchClientX, ce.clientY - lastTouchClientY);
        lastTouchClientX = ce.clientX;
        lastTouchClientY = ce.clientY;
      }
    }

    if (isErasing) {
      const deskEraseRad = getDesktopEraseRadius();
      for (const ce of list) {
        const pt = docPoint(ce);
        eraseAlong(lastErasePt || pt, pt, deskEraseRad);
        lastErasePt = pt;
      }
      return;
    }

    if (!activeStroke) return;
    for (const ce of list) appendStrokeSample(activeStroke, ce);
    scheduleRenderLive();
  }

  function endPointer(e) {
    if (activePointerId !== e.pointerId) return;
    const pid = e.pointerId;
    if (isErasing) {
      const pt = docPoint(e);
      const deskEraseRad = getDesktopEraseRadius();
      eraseAlong(lastErasePt || pt, pt, deskEraseRad);
      isErasing = false;
      lastErasePt = null;
      cachedSvgRect = null;
      activePointerId = null;
      activePointerType = '';
      activeTouchStartMs = 0;
      activeTouchMoveDist = 0;
      if (eraseChanged && eraseSnapshot) {
        pushUndo(eraseSnapshot);
        saveStrokes();
        syncBarUI();
      }
      eraseSnapshot = null;
      eraseChanged = false;
      try { hitLayer.releasePointerCapture(pid); } catch {}
      return;
    }
    if (activeStroke) {
      // Не теряем финальную точку короткого/быстрого штриха, если pointerup пришёл сразу после pointerdown!
      const evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
      for (const ce of evs) appendStrokeSample(activeStroke, ce);
      appendStrokeSample(activeStroke, e, true);
    }
    finishActiveStroke();
    try { hitLayer.releasePointerCapture(pid); } catch {}
  }

  function handleLostOrCancel(e) {
    if (e.pointerType === 'touch') activeTouchPointers.delete(e.pointerId);
    if (pendingForwardTap && pendingForwardTap.pointerId === e.pointerId) pendingForwardTap = null;
    const wasMultiTouch = sawMultiTouchDuringGesture;
    if (e.pointerType === 'touch' && activeTouchPointers.size === 0) {
      sawMultiTouchDuringGesture = false;
    }
    if (activePointerId !== e.pointerId) return;
    const pid = e.pointerId;
    if (isErasing) {
      if (e.type === 'pointercancel' && e.pointerType === 'touch' && (wasMultiTouch || activeTouchMoveDist <= 18)) {
        cancelActiveTouchErase();
        return;
      }
      isErasing = false;
      lastErasePt = null;
      cachedSvgRect = null;
      activePointerId = null;
      activePointerType = '';
      activeTouchStartMs = 0;
      activeTouchMoveDist = 0;
      if (eraseChanged && eraseSnapshot) {
        pushUndo(eraseSnapshot);
        saveStrokes();
        syncBarUI();
      }
      eraseSnapshot = null;
      eraseChanged = false;
      try { hitLayer.releasePointerCapture(pid); } catch {}
      return;
    }
    // Критично для быстрого письма в Chrome (перо/трекпад/мышь):
    // lostpointercapture и pointercancel при быстром штрихе НЕ должны стирать уже нарисованный штрих!
    // Отменяем только случайный тач-жест (мультитач/пинч или короткий тач-скролл); перо и мышь всегда коммитим.
    if (activeStroke) {
      const isTouchCancel = e.type === 'pointercancel' && e.pointerType === 'touch' &&
        (wasMultiTouch || activeStroke.points.length < 2 || activeTouchMoveDist <= 18);
      if (isTouchCancel) {
        cancelActiveTouchStroke();
      } else {
        finishActiveStroke();
      }
    } else {
      activePointerId = null;
      activePointerType = '';
      activeTouchStartMs = 0;
      activeTouchMoveDist = 0;
      cachedSvgRect = null;
    }
    try { hitLayer.releasePointerCapture(pid); } catch {}
  }

  // На Android нативный InkHostLayout обрабатывает перо сам — не вешаем non-passive desktop capture listeners!
  if (!isAndroidNativeInk()) {
    window.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'pen' && !sawHardwarePen) {
        sawHardwarePen = true;
        if (tool !== 'cursor' && visible) hitLayer.classList.add('mat-pen-only-hit');
      }
      if (e.pointerType === 'touch') {
        activeTouchPointers.add(e.pointerId);
        if (activeTouchPointers.size === 1 && e.isPrimary) {
          sawMultiTouchDuringGesture = false;
          activeTouchMoveDist = 0;
        }
        if (activeTouchPointers.size >= 2 || !e.isPrimary) {
          sawMultiTouchDuringGesture = true;
          if (activePointerType === 'touch' && ((performance.now() - activeTouchStartMs) <= 300 || activeTouchMoveDist <= 28)) {
            if (activeStroke) {
              cancelActiveTouchStroke();
            } else if (isErasing) {
              cancelActiveTouchErase();
            }
          }
          return;
        }
        if (sawHardwarePen) {
          if (tool !== 'cursor' && visible) hitLayer.classList.add('mat-pen-only-hit');
          return;
        }
      }
      if (!visible || tool === 'cursor' || dragBar) return;
      const isPenEraser = e.pointerType === 'pen' && e.button === 5;
      if ((e.button !== 0 && !isPenEraser) || !e.isPrimary) return;
      if (e.target && (e.target === uiLayer || uiLayer.contains(e.target))) return;
      if (e.target === hitLayer) return; // обработает hitLayer.pointerdown ниже
      if (isInteractiveUnderPoint(e.clientX, e.clientY)) {
        setHoverPassThrough(true);
        return;
      }
      beginDrawPointer(e, isPenEraser);
    }, { capture: true });

    hitLayer.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'pen' && !sawHardwarePen) {
        sawHardwarePen = true;
        if (tool !== 'cursor' && visible) hitLayer.classList.add('mat-pen-only-hit');
      }
      if (e.pointerType === 'touch' && (sawHardwarePen || activeTouchPointers.size >= 2 || !e.isPrimary)) {
        return;
      }
      if (!visible || tool === 'cursor') return;
      const isPenEraser = e.pointerType === 'pen' && e.button === 5;
      if ((e.button !== 0 && !isPenEraser) || !e.isPrimary) return;
      if (isInteractiveUnderPoint(e.clientX, e.clientY)) {
        const targetEl = findInteractiveElementAt(e.clientX, e.clientY);
        setHoverPassThrough(true);
        if (targetEl) {
          e.preventDefault();
          pendingForwardTap = {
            pointerId: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            el: targetEl,
          };
        }
        return;
      }
      beginDrawPointer(e, isPenEraser);
    });

    window.addEventListener('touchmove', (e) => {
      if (activePointerId !== null && activePointerType === 'pen') {
        e.preventDefault();
      }
    }, { capture: true, passive: false });

    window.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'pen' && !sawHardwarePen) {
        sawHardwarePen = true;
        if (tool !== 'cursor' && visible) hitLayer.classList.add('mat-pen-only-hit');
      } else if (e.pointerType === 'mouse' && sawHardwarePen && hitLayer.classList.contains('mat-pen-only-hit')) {
        hitLayer.classList.remove('mat-pen-only-hit');
      } else if (e.pointerType === 'pen' && sawHardwarePen && !hitLayer.classList.contains('mat-pen-only-hit') && tool !== 'cursor' && visible) {
        hitLayer.classList.add('mat-pen-only-hit');
      }
      lastHoverX = e.clientX;
      lastHoverY = e.clientY;
      if (activePointerId !== null) {
        handleActivePointerMove(e);
        return;
      }
      if (!visible || tool === 'cursor' || dragBar) return;
      if (e.buttons !== 0) return;
      scheduleHoverCheck();
    }, { capture: true });

    window.addEventListener('pointerup', (e) => {
      if (e.pointerType === 'touch') {
        activeTouchPointers.delete(e.pointerId);
        if (activeTouchPointers.size === 0) sawMultiTouchDuringGesture = false;
      }
      if (pendingForwardTap && pendingForwardTap.pointerId === e.pointerId) {
        const tap = pendingForwardTap;
        pendingForwardTap = null;
        if (Math.hypot(e.clientX - tap.x, e.clientY - tap.y) <= 14 && tap.el && tap.el.isConnected) {
          forwardTapToElement(tap.el, e.clientX, e.clientY);
        }
        lastHoverX = e.clientX;
        lastHoverY = e.clientY;
        scheduleDelayedHoverCheck(60);
        return;
      }
      if (activePointerId !== null && activePointerId === e.pointerId) {
        endPointer(e);
        lastHoverX = e.clientX;
        lastHoverY = e.clientY;
        scheduleDelayedHoverCheck(60);
        return;
      }
      if (!visible || tool === 'cursor' || activePointerId !== null) return;
      lastHoverX = e.clientX;
      lastHoverY = e.clientY;
      scheduleDelayedHoverCheck(60);
    }, { capture: true });

    window.addEventListener('pointercancel', handleLostOrCancel, { capture: true });
    hitLayer.addEventListener('lostpointercapture', handleLostOrCancel);
    hitLayer.addEventListener('dragstart', (e) => e.preventDefault());

    document.addEventListener('click', (e) => {
      if (e.isTrusted) lastNativeClickAt = performance.now();
      if (!visible || tool === 'cursor' || activePointerId !== null) return;
      scheduleDelayedHoverCheck(100);
    }, { passive: true, capture: true });

    window.addEventListener('blur', () => {
      activeTouchPointers.clear();
      sawMultiTouchDuringGesture = false;
      activeTouchMoveDist = 0;
      pendingForwardTap = null;
      if (dragBar) endDragBar();
      flushPendingEdits();
      activePointerId = null;
      activePointerType = '';
      activeTouchStartMs = 0;
      cachedSvgRect = null;
    });
  }

  // --- Горячие клавиши (EN и RU через e.code) ---
  function isTypingTarget(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (el.isContentEditable) return true;
    if (el.closest?.('.mq-editable-field, .mq-textarea, [contenteditable="true"], [role="textbox"]')) return true;
    return false;
  }

  addEventListener('keydown', (e) => {
    const isToggleDrawKey = e.altKey && e.shiftKey && (
      e.code === 'KeyP'
      || (e.code === 'KeyW' && !/(^|\.)mathacademy\.com$/i.test(location.hostname))
    );
    if (isToggleDrawKey) {
      e.preventDefault();
      e.stopImmediatePropagation();
      setVisible(!visible);
      showToast(visible ? 'Рисование включено (B — перо, V — курсор)' : 'Рисование скрыто');
      return;
    }
    if (!visible) return;

    if (e.altKey && e.shiftKey && e.code === 'KeyC') {
      e.preventDefault();
      clearAll();
      return;
    }

    const activeEl = document.activeElement;
    const inCalc = !!(window.__matCalc?.isOpen?.()) && !!(
      activeEl?.closest?.('#mat-calc-panel, [data-mat-calc]')
      || e.target?.closest?.('#mat-calc-panel, [data-mat-calc]')
      || window.__matCalc?.hasRecentInteraction?.()
    );
    const typing = isTypingTarget(activeEl) || isTypingTarget(e.target);

    const isUndoKey = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.code === 'KeyZ';
    const isRedoKey = ((e.metaKey || e.ctrlKey) && !e.altKey && e.shiftKey && e.code === 'KeyZ')
      || (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.code === 'KeyY');
    if ((isUndoKey || isRedoKey) && !typing && !inCalc) {
      const canAct = isRedoKey ? redoStack.length > 0 : undoStack.length > 0;
      if (canAct || tool !== 'cursor') {
        e.preventDefault();
        e.stopPropagation();
        if (isRedoKey) redo(); else undo();
        return;
      }
    }

    if (typing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat) return;

    if (e.code === 'KeyV' && !isAndroidNativeInk()) { e.preventDefault(); setTool('cursor'); }
    else if (e.code === 'KeyB') { e.preventDefault(); setTool('pen'); }
    else if (e.code === 'KeyH') { e.preventDefault(); setTool('highlighter'); }
    else if (e.code === 'KeyE') { e.preventDefault(); setTool('eraser'); }
    else if (e.code === 'Escape' && !isAndroidNativeInk() && tool !== 'cursor') { e.preventDefault(); setTool('cursor'); }
  }, true);

  // При обычном скролле в светлой теме / с Dark Reader не трогаем вообще ничего (0 px джиттера)!
  addEventListener('scroll', () => {
    cachedSvgRect = null;
    invalidateEditableRectCache();
    if (hasMatDarkFilter()) syncDarkFixedFallback();
    if (!isAndroidNativeInk() && visible && tool !== 'cursor' && activePointerId === null && lastHoverX >= 0) {
      scheduleHoverCheck();
    }
    scheduleMetricsPush(false);
  }, { passive: true });

  addEventListener('scrollend', () => scheduleMetricsPush(true), { passive: true });
  addEventListener('touchend', () => scheduleMetricsPush(true), { passive: true });
  addEventListener('touchcancel', () => scheduleMetricsPush(true), { passive: true });

  addEventListener('resize', () => {
    cachedSvgRect = null;
    invalidateEditableRectCache();
    applyBarPos();
    if (hasMatDarkFilter()) syncDarkFixedFallback();
    scheduleMetricsPush(true);
  }, { passive: true });

  document.addEventListener('focusin', invalidateEditableRectCache, { capture: true, passive: true });

  if (window.visualViewport) {
    window.visualViewport.addEventListener('scroll', () => {
      cachedSvgRect = null;
      invalidateEditableRectCache();
      scheduleMetricsPush(false);
    }, { passive: true });
    window.visualViewport.addEventListener('resize', () => {
      cachedSvgRect = null;
      invalidateEditableRectCache();
      applyBarPos();
      scheduleMetricsPush(true);
    }, { passive: true });
  }

  let lastObservedDark = isDarkTheme();
  let lastObservedKeypad = document.documentElement.classList.contains('mat-keypad-open');
  new MutationObserver(() => {
    const nextDark = isDarkTheme();
    const nextKp = document.documentElement.classList.contains('mat-keypad-open');
    if (nextDark !== lastObservedDark) {
      lastObservedDark = nextDark;
      syncBarUI();
      recolorAllSVG();
      syncDarkFixedFallback();
    }
    if (nextKp !== lastObservedKeypad) {
      lastObservedKeypad = nextKp;
      applyBarPos();
      scheduleMetricsPush(true);
    }
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-darkreader-scheme'] });

  function flushPendingEdits() {
    const pid = activePointerId;
    if (activeStroke) finishActiveStroke();
    if (isErasing) {
      isErasing = false;
      lastErasePt = null;
      activePointerId = null;
      activePointerType = '';
      activeTouchStartMs = 0;
      activeTouchMoveDist = 0;
      cachedSvgRect = null;
      if (eraseChanged && eraseSnapshot) {
        pushUndo(eraseSnapshot);
        saveStrokes();
        syncBarUI();
      }
      eraseSnapshot = null;
      eraseChanged = false;
    }
    if (pid !== null) {
      activePointerId = null;
      activePointerType = '';
      activeTouchStartMs = 0;
      activeTouchMoveDist = 0;
      try { hitLayer.releasePointerCapture(pid); } catch {}
    }
    if (nativeEraseChanged) {
      if (nativeEraseSnapshot) pushUndo(nativeEraseSnapshot);
      nativeEraseSnapshot = null;
      nativeEraseChanged = false;
      saveStrokes();
      syncBarUI();
    } else {
      nativeEraseSnapshot = null;
      nativeEraseChanged = false;
    }
  }

  function flushDraftBeforeRouteChange() {
    flushPendingEdits();
    saveToPageMemory(currentRouteKey);
    if (draftSaveTimer && (hydratedEpoch === documentEpoch || performance.now() >= hydrateWaitUntil)) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = 0;
      saveStrokesNow(currentRouteKey);
    }
  }

  function checkRoute() {
    const nextKey = computeRouteKey();
    if (nextKey !== currentRouteKey) {
      invalidateEditableRectCache();
      flushDraftBeforeRouteChange();
      currentRouteKey = nextKey;
      loadStrokesForCurrentPath();
    } else if (isAndroidNativeInk()) {
      scheduleMetricsPush(true);
    }
  }
  for (const fn of ['pushState', 'replaceState']) {
    const orig = history[fn];
    if (typeof orig === 'function') {
      history[fn] = function (...args) {
        const res = orig.apply(this, args);
        checkRoute();
        return res;
      };
    }
  }
  addEventListener('storage', (e) => {
    if (e.key === TOOL_KEY && (e.newValue === 'pen' || e.newValue === 'highlighter' || e.newValue === 'eraser' || (!isAndroidNativeInk() && e.newValue === 'cursor'))) {
      pendingForwardTap = null;
      flushPendingEdits();
      tool = e.newValue;
      syncBarUI();
    } else if (e.key === COLOR_KEY && e.newValue && COLORS.some((x) => x.id === e.newValue)) {
      colorId = e.newValue;
      syncBarUI();
    } else if (e.key === HL_COLOR_KEY && e.newValue && COLORS.some((x) => x.id === e.newValue)) {
      hlColorId = e.newValue;
      syncBarUI();
    } else if (e.key === WIDTH_KEY && e.newValue !== null) {
      const sw = Number(e.newValue);
      if (Number.isInteger(sw) && sw >= 0 && sw < WIDTHS.length) {
        widthIdx = sw;
        syncBarUI();
      }
    }
  });

  addEventListener('popstate', checkRoute);
  addEventListener('hashchange', checkRoute);
  if (window.navigation && typeof window.navigation.addEventListener === 'function') {
    try { window.navigation.addEventListener('navigatesuccess', checkRoute); } catch {}
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      activeTouchPointers.clear();
      sawMultiTouchDuringGesture = false;
      activeTouchMoveDist = 0;
      pendingForwardTap = null;
      if (dragBar) endDragBar();
      flushDraftBeforeRouteChange();
      invalidateEditableRectCache();
    }
  });
  document.addEventListener('click', () => {
    if (computeRouteKey() !== currentRouteKey) {
      checkRoute();
    } else {
      setTimeout(() => {
        if (computeRouteKey() !== currentRouteKey) checkRoute();
      }, 0);
    }
  }, { capture: true, passive: true });
  addEventListener('pagehide', () => {
    activeTouchPointers.clear();
    sawMultiTouchDuringGesture = false;
    activeTouchMoveDist = 0;
    pendingForwardTap = null;
    if (dragBar) endDragBar();
    flushDraftBeforeRouteChange();
    invalidateEditableRectCache();
    clearTimeout(toastTimer); toastTimer = 0;
    clearTimeout(hoverResetTimer); hoverResetTimer = 0;
    clearTimeout(metricsTimer); metricsTimer = 0;
    clearTimeout(draftSaveTimer); draftSaveTimer = 0;
    clearTimeout(clearArmTimer); clearArmTimer = 0;
    activeStroke = null;
    activePointerId = null;
    activePointerType = '';
    activeTouchStartMs = 0;
    eraseSnapshot = null;
    eraseChanged = false;
    isErasing = false;
    lastErasePt = null;
    nativeEraseSnapshot = null;
    nativeEraseChanged = false;
    cachedSvgRect = null;
    if (isAndroidNativeInk()) {
      strokes = [];
      undoStack = [];
      redoStack = [];
      committedNativeIds.clear();
      pageMemoryStore.clear();
      if (penLayer) penLayer.replaceChildren();
      if (hlLayer) hlLayer.replaceChildren();
    }
  }, { passive: true });
  addEventListener('pageshow', (e) => {
    if (isAndroidNativeInk()) {
      if (e && e.persisted) {
        currentRouteKey = computeRouteKey();
        loadStrokesForCurrentPath();
      }
      syncBarUI();
      if (svgEl.isConnected) pushMetricsNow();
      scheduleMetricsPush(true);
    }
  });

  function notifyNativeInkActive() {
    try { window.dispatchEvent(new CustomEvent('mat:native-ink-active')); } catch {}
  }

  // --- Гибридный нативный мост Android (мокрый штрих в Kotlin -> сухой SVG в документе) ---
  function commitNativeStroke(payload) {
    const rawPts = payload ? (payload.pts ?? payload.ptsFlat ?? payload.points) : null;
    if (!payload || !Array.isArray(rawPts) || !rawPts.length) {
      return { ok: false, reason: 'empty' };
    }
    if (documentEpoch <= 0 || payload.epoch == null || payload.epoch !== documentEpoch) {
      const m = getViewportMetrics();
      if (svgEl.isConnected) pushMetricsNow(m);
      return { ok: false, reason: 'stale_epoch', metrics: m };
    }
    const extId = payload.id != null ? String(payload.id) : null;
    if (extId && committedNativeIds.has(extId)) {
      return { ok: true, id: extId, duplicate: true };
    }
    const pts = [];
    if (typeof rawPts[0] === 'number') {
      if (rawPts.length < 3) return { ok: false, reason: 'empty' };
      for (let i = 0; i + 2 < rawPts.length; i += 3) {
        const x = Number(rawPts[i]);
        const y = Number(rawPts[i + 1]);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        const rRaw = Number(rawPts[i + 2]);
        pts.push({ x, y, r: Math.max(0.55, Number.isFinite(rRaw) && rRaw > 0 ? rRaw : 1) });
      }
    } else {
      for (let i = 0; i < rawPts.length; i++) {
        const pt = rawPts[i];
        if (!pt) continue;
        const x = Number(Array.isArray(pt) ? pt[0] : pt.x);
        const y = Number(Array.isArray(pt) ? pt[1] : pt.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        const rRaw = Number(Array.isArray(pt) ? pt[2] : pt.r);
        pts.push({ x, y, r: Math.max(0.55, Number.isFinite(rRaw) && rRaw > 0 ? rRaw : 1) });
      }
    }
    if (!pts.length) return { ok: false, reason: 'empty' };
    disarmClear();
    notifyNativeInkActive();
    const sTool = payload.tool === 'highlighter' ? 'highlighter' : 'pen';
    const sColor = COLORS.some((c) => c.id === payload.colorId) ? payload.colorId : activeColorIdForTool(sTool);
    const wRaw = Number(payload.width);
    const sWidth = Number.isFinite(wRaw) && wRaw > 0 ? wRaw : WIDTHS[widthIdx].px;
    const maxR = pts.reduce((m, p) => Math.max(m, p.r), sWidth);
    const pad = sTool === 'highlighter' ? sWidth * 3.5 : maxR + 2;
    const s = {
      id: nextStrokeId++,
      tool: sTool,
      colorId: sColor,
      width: sWidth,
      points: pts,
      bbox: computeBBox(pts, pad),
      _compactJson: null,
      _decimatedJson: null,
      el: null,
    };
    if (nativeEraseSnapshot !== null) {
      pushUndo(nativeEraseSnapshot.map(cloneStrokeShallow));
      nativeEraseSnapshot.push(cloneStrokeShallow(s));
    } else {
      pushUndo(cloneState());
    }
    strokes.push(s);
    createStrokeElement(s);
    saveStrokes();
    syncBarUI();
    if (extId) {
      committedNativeIds.add(extId);
      if (committedNativeIds.size > 500) {
        const first = committedNativeIds.values().next().value;
        if (first !== undefined) committedNativeIds.delete(first);
      }
    }
    return { ok: true, id: extId, count: strokes.length };
  }

  let nativeEraseSnapshot = null;
  let nativeEraseChanged = false;
  function isStaleNativeEpoch(epoch) {
    return documentEpoch <= 0
      || (isAndroidNativeInk() && (epoch == null || epoch <= 0))
      || (epoch != null && epoch > 0 && epoch !== documentEpoch);
  }
  function beginNativeErase(epoch = null) {
    if (isStaleNativeEpoch(epoch)) return;
    disarmClear();
    notifyNativeInkActive();
    nativeEraseSnapshot = cloneState();
    nativeEraseChanged = false;
  }
  function eraseRawSegments(segs, radiusCss) {
    if (!Array.isArray(segs) || !segs.length) return;
    const rRaw = Number(radiusCss);
    const rad = Number.isFinite(rRaw) && rRaw > 0 ? rRaw : 12;
    if (typeof segs[0] === 'number') {
      for (let i = 0; i + 3 < segs.length; i += 4) {
        const x0 = Number(segs[i]), y0 = Number(segs[i + 1]);
        const x1 = Number(segs[i + 2]), y1 = Number(segs[i + 3]);
        if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) continue;
        eraseAlong({ x: x0, y: y0 }, { x: x1, y: y1 }, rad);
      }
    } else {
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        if (!Array.isArray(seg) || seg.length < 4) continue;
        const x0 = Number(seg[0]), y0 = Number(seg[1]);
        const x1 = Number(seg[2]), y1 = Number(seg[3]);
        if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) continue;
        eraseAlong({ x: x0, y: y0 }, { x: x1, y: y1 }, rad);
      }
    }
  }
  function eraseNativeSegments(segs, radiusCss = 12, epoch = null) {
    if (isStaleNativeEpoch(epoch)) return false;
    if (!Array.isArray(segs)) return false;
    notifyNativeInkActive();
    if (nativeEraseSnapshot === null) {
      nativeEraseSnapshot = cloneState();
      nativeEraseChanged = false;
    }
    const prevFlag = eraseChanged;
    eraseChanged = false;
    eraseRawSegments(segs, radiusCss);
    if (eraseChanged) nativeEraseChanged = true;
    eraseChanged = prevFlag;
    return nativeEraseChanged;
  }
  function endNativeErase(commit = true, epoch = null) {
    if (isStaleNativeEpoch(epoch)) return;
    if (commit) {
      if (nativeEraseChanged && nativeEraseSnapshot) {
        pushUndo(nativeEraseSnapshot);
        saveStrokes();
        syncBarUI();
      }
    } else if (nativeEraseChanged && nativeEraseSnapshot) {
      strokes = nativeEraseSnapshot;
      rebuildAllSVG();
      syncBarUI();
    }
    nativeEraseSnapshot = null;
    nativeEraseChanged = false;
  }

  function eraseNativeTap(segs, radiusCss = 12, epoch = null) {
    if (isStaleNativeEpoch(epoch)) return false;
    if (!Array.isArray(segs) || !segs.length) return false;
    disarmClear();
    notifyNativeInkActive();
    const snap = nativeEraseSnapshot === null ? cloneState() : null;
    const prevFlag = eraseChanged;
    eraseChanged = false;
    eraseRawSegments(segs, radiusCss);
    const didChange = eraseChanged;
    eraseChanged = prevFlag;
    if (didChange) {
      if (nativeEraseSnapshot !== null) {
        nativeEraseChanged = true;
      } else {
        pushUndo(snap);
        saveStrokes();
        syncBarUI();
      }
    }
    return didChange;
  }

  // Hit-test интерактивных элементов для нативного стилуса Android
  window.__matHitTest = (u, v) => {
    if (isAndroidNativeInk() && performance.now() - lastMetricsPushAt > 40) {
      scheduleMetricsPush(false);
    }
    const vv = window.visualViewport;
    const vw = vv ? vv.width : (window.innerWidth || 1);
    const vh = vv ? vv.height : (window.innerHeight || 1);
    const ox = vv ? vv.offsetLeft : 0;
    const oy = vv ? vv.offsetTop : 0;
    const layoutArea = (document.documentElement.clientWidth || vw) * (document.documentElement.clientHeight || vh);
    const clientX = ox + u * vw;
    const clientY = oy + v * vh;
    const stack = document.elementsFromPoint(clientX, clientY);
    let checkedAnswerBox = false;
    for (let i = 0; i < stack.length; i++) {
      const el = stack[i];
      if (!el || el === document.documentElement || el === document.body) break;
      if (el === hitLayer || el === hlLayer || hlLayer.contains(el) || el === svgEl || svgEl.contains(el) || el === liveSvgEl || liveSvgEl.contains(el)) continue;
      if (el === uiLayer) continue;
      if (el.closest?.('#mat-draw-bar')) return true;
      if (el.closest?.('#mat-calc-panel, #mat-calc-toggle')) return true;
      if (el.closest?.('#mat-calc-ui')) continue;
      if (el.closest?.('#mat-gem-panel, #mat-gem-toggle')) return true;
      if (el.closest?.('#mat-gem-ui')) continue;
      if (el.closest?.('#mat-cheat-head, .mc-sec-head, #mat-xp-box')) return true;
      if (el.closest?.('#mat-cheat-ui')) continue;
      if (el.closest(INTERACTIVE_SEL) || isStructuralQuizProgPill(el)) return true;
      checkedAnswerBox = true;
      if (isInsideAnswerInputBox(el, clientX, clientY)) return true;
      if (el.closest(DRAWABLE_CONTENT_SEL)) return false;
      const softHit = el.closest(SOFT_INTERACTIVE_SEL);
      if (softHit) {
        const sr = softHit.getBoundingClientRect();
        if (sr.width * sr.height < layoutArea * 0.5) return true;
      }
      const cur = getComputedStyle(el).cursor;
      if (cur === 'pointer') {
        const r = el.getBoundingClientRect();
        const area = r.width * r.height;
        if (area < layoutArea * 0.5) return true;
      }
      return false;
    }
    return checkedAnswerBox ? false : isInsideAnswerInputBox(null, clientX, clientY);
  };

  window.__matDrawApplyDraft = (pageKey, jsonStr) => applyLoadedDraft(pageKey, jsonStr);
  window.__matDrawCheckRoute = checkRoute;

  function trimMemory() {
    for (const [k, entry] of pageMemoryStore) {
      if (entry.hydrated || !entry.strokes?.length) {
        pageMemoryStore.delete(k);
      }
    }
    invalidateEditableRectCache();
    if (undoStack.length > 10) undoStack = undoStack.slice(-10);
    redoStack.length = 0;
    syncBarUI();
  }

  window.__matDraw = {
    get: () => visible,
    set: (on) => { setVisible(!!on); return visible; },
    toggle: () => { setVisible(!visible); return visible; },
    setTool,
    setColor,
    setWidth,
    undo,
    redo,
    clear: clearAll,
    trimMemory,
    resetSession: loadStrokesForCurrentPath,
    checkRoute,
    flushDraft: flushDraftBeforeRouteChange,
    applyDraft: (pageKey, jsonStr) => applyLoadedDraft(pageKey, jsonStr),
    showToast,
    getViewportMetrics,
    pushMetrics: scheduleMetricsPush,
    syncNative: () => {
      checkRoute();
      syncBarUI();
      if (isAndroidNativeInk() && svgEl.isConnected) pushMetricsNow();
      scheduleMetricsPush(true);
    },
    commitNativeStroke,
    beginNativeErase,
    eraseNativeSegments,
    endNativeErase,
    eraseNativeTap,
    getState: () => {
      const activeColId = activeColorIdForTool(tool);
      return {
        visible,
        tool,
        colorId: activeColId,
        colorHex: resolveColor(activeColId, tool),
        penColorId: colorId,
        penColorHex: resolveColor(colorId, 'pen'),
        hlColorId,
        hlColorHex: resolveColor(hlColorId, 'highlighter'),
        widthIdx,
        widthPx: WIDTHS[widthIdx].px,
        dark: isDarkTheme(),
        canUndo: undoStack.length > 0,
        canRedo: redoStack.length > 0,
        strokeCount: strokes.length,
        epoch: documentEpoch,
        toolSeq: lastNativeToolSeq,
      };
    },
  };

  const TIMER_IGNORE_SEL = '#buttonBar, #timer, [id*="timer" i], [class*="timer" i], [id*="countdown" i], [class*="countdown" i]';
  let editableCacheMo = null;
  function mount() {
    if (!document.body) return;
    currentRouteKey = computeRouteKey();
    document.body.append(hlLayer, svgEl, liveSvgEl, hitLayer, uiLayer);
    if (!editableCacheMo) {
      editableCacheMo = new MutationObserver((records) => {
        if (window.__matMutating) return;
        let sawEditableMutation = false;
        let sawQuestionMutation = false;
        for (let i = 0; i < records.length; i++) {
          const t = records[i].target;
          if (
            t === hlLayer || t === svgEl || t === penLayer
            || t === liveSvgEl || t === livePath
            || t === uiLayer || t === toastEl
            || hlLayer.contains(t) || svgEl.contains(t) || liveSvgEl.contains(t) || uiLayer.contains(t)
          ) {
            continue;
          }
          const el = t && t.nodeType === 1 ? t : t?.parentElement;
          if (el) {
            if (el.id === 'questions' || el.classList?.contains('question') || el.closest?.('#questions > div.question')) {
              sawQuestionMutation = true;
            }
            if (el.closest?.(TIMER_IGNORE_SEL) && !el.closest?.('#buttons')) {
              continue;
            }
          }
          sawEditableMutation = true;
        }
        if (sawEditableMutation) invalidateEditableRectCache();
        if (sawQuestionMutation && computeRouteKey() !== currentRouteKey) {
          checkRoute();
        }
      });
      editableCacheMo.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'disabled', 'readonly', 'aria-hidden'],
      });
    }
    syncVisibility();
    syncBarUI();
    applyBarPos();
    syncDarkFixedFallback();
    loadStrokesForCurrentPath(true);
    scheduleMetricsPush(true);
  }
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });
})();
