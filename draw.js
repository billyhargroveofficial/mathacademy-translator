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
  const WIDTH_KEY = 'mat-draw-width';
  const STROKE_PREFIX = 'mat-draw-v2:';

  const COLORS = [
    { id: 'auto', label: 'Основной (белый/чёрный)', dark: '#f4f5f7', light: '#181a20' },
    { id: 'blue', label: 'Синий', dark: '#5aa9ff', light: '#1d4ed8' },
    { id: 'red', label: 'Красный', dark: '#ff6b6b', light: '#dc2626' },
    { id: 'green', label: 'Зелёный', dark: '#4ade80', light: '#15803d' },
    { id: 'yellow', label: 'Жёлтый', dark: '#facc15', light: '#ca8a04' },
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
  let widthIdx = 0;
  try {
    const st = localStorage.getItem(TOOL_KEY);
    if (st === 'pen' || st === 'highlighter' || st === 'eraser' || (!window.__matAndroidInk && st === 'cursor')) tool = st;
    const sc = localStorage.getItem(COLOR_KEY);
    if (sc && COLORS.some((x) => x.id === sc)) colorId = sc;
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
  let currentPathKey = location.pathname;
  let documentEpoch = ((Date.now() & 0x7ffff) << 8);
  let committedNativeIds = new Set();
  const isAndroidNativeInk = () => !!window.__matAndroidInk;

  const hasMatDarkFilter = () => document.documentElement.classList.contains('mat-dark');
  const isDarkTheme = () => (
    hasMatDarkFilter()
    || document.documentElement.classList.contains('mat-feed-dark')
    || document.documentElement.getAttribute('data-darkreader-scheme') === 'dark'
  );

  function resolveColor(cId) {
    const c = COLORS.find((x) => x.id === cId) || COLORS[0];
    return isDarkTheme() ? c.dark : c.light;
  }

  function storageKey() {
    return STROKE_PREFIX + location.pathname;
  }

  // --- DOM-слои ---
  // 1. Документный <svg> со всеми штрихами — скроллится нативно браузером без JS!
  const svgEl = document.createElementNS(SVG_NS, 'svg');
  svgEl.id = 'mat-draw-svg';
  svgEl.setAttribute('class', 'notranslate');
  svgEl.setAttribute('data-mat-draw', '1');

  const hlLayer = document.createElementNS(SVG_NS, 'g');
  hlLayer.id = 'mat-draw-hl-layer';
  const penLayer = document.createElementNS(SVG_NS, 'g');
  penLayer.id = 'mat-draw-pen-layer';
  const livePath = document.createElementNS(SVG_NS, 'path');
  livePath.id = 'mat-draw-live-path';
  svgEl.append(hlLayer, penLayer, livePath);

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
  grip.title = 'Перетащить панель';

  const btnCursor = mkBtn(SVG_ICONS.cursor, 'Курсор — клики по странице (V)', '', () => setTool('cursor'));
  btnCursor.dataset.tool = 'cursor';
  const btnPen = mkBtn(SVG_ICONS.pen, 'Карандаш (B)', '', () => setTool('pen'));
  btnPen.dataset.tool = 'pen';
  const btnHL = mkBtn(SVG_ICONS.highlighter, 'Маркер (H)', 'mat-bar-extra', () => setTool('highlighter'));
  btnHL.dataset.tool = 'highlighter';
  const btnEraser = mkBtn(SVG_ICONS.eraser, 'Стёрка по штрихам (E)', 'mat-bar-extra', () => setTool('eraser'));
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

  const btnUndo = mkBtn(SVG_ICONS.undo, 'Отменить (⌘Z)', 'mat-bar-extra', undo);
  const btnClear = mkBtn(SVG_ICONS.clear, 'Очистить всё на странице (Alt+Shift+C)', 'mat-bar-extra', clearAll);
  const btnTheme = window.__matDark
    ? mkBtn(SVG_ICONS.moon, 'Сменить тему (Alt+Shift+D)', '', () => {
        const nextDark = window.__matDark.toggle();
        syncBarUI();
        recolorAllSVG();
        syncDarkFixedFallback();
        showToast(nextDark ? 'Тёмная тема' : 'Светлая тема');
      })
    : null;
  const btnCheat = window.__matCheat
    ? mkBtn(SVG_ICONS.cheat, 'Шпаргалка формул (Alt+Shift+F)', '', () => {
        const on = window.__matCheat.toggle();
        syncBarUI();
        showToast(on ? 'Шпаргалка открыта' : 'Шпаргалка свёрнута');
      })
    : null;
  if (window.__matCheat && btnCheat) {
    window.__matCheat.onChange = () => btnCheat.classList.toggle('active', window.__matCheat.isOpen());
  }
  const btnCollapse = mkBtn(SVG_ICONS.collapse, 'Свернуть / развернуть панель', '', () => {
    collapsed = !collapsed;
    try { localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0'); } catch {}
    bar.classList.toggle('mat-bar-collapsed', collapsed);
    syncBarUI();
  });

  bar.append(
    grip,
    btnCursor, btnPen, btnHL, btnEraser,
    sep1, colorsWrap,
    sep2, widthsWrap,
    sep3, btnUndo, btnClear,
    ...(btnTheme ? [btnTheme] : []),
    ...(btnCheat ? [btnCheat] : []),
    btnCollapse
  );
  uiLayer.append(bar, toastEl);

  // --- Позиция перетаскиваемой панели ---
  let barPos = null;
  try {
    const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
    if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') barPos = saved;
  } catch {}

  function applyBarPos() {
    if (!barPos) return;
    const vw = document.documentElement.clientWidth || window.innerWidth || 1200;
    const vh = document.documentElement.clientHeight || window.innerHeight || 800;
    const bw = bar.offsetWidth || 46;
    const bh = bar.offsetHeight || 220;
    const x = Math.max(8, Math.min(vw - bw - 8, barPos.x));
    const y = Math.max(8, Math.min(vh - bh - 8, barPos.y));
    bar.style.left = `${x}px`;
    bar.style.top = `${y}px`;
    bar.style.right = 'auto';
    bar.style.transform = 'none';
  }

  let dragBar = null;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const r = bar.getBoundingClientRect();
    const ur = uiLayer.getBoundingClientRect();
    dragBar = { dx: e.clientX - r.left, dy: e.clientY - r.top, uiL: ur.left, uiT: ur.top };
    grip.setPointerCapture(e.pointerId);
  });
  grip.addEventListener('pointermove', (e) => {
    if (!dragBar) return;
    e.stopPropagation();
    barPos = { x: e.clientX - dragBar.uiL - dragBar.dx, y: e.clientY - dragBar.uiT - dragBar.dy };
    applyBarPos();
  });
  const endDragBar = (e) => {
    if (!dragBar) return;
    e.stopPropagation();
    dragBar = null;
    try { localStorage.setItem(POS_KEY, JSON.stringify(barPos)); } catch {}
  };
  grip.addEventListener('pointerup', endDragBar);
  grip.addEventListener('pointercancel', endDragBar);
  grip.addEventListener('lostpointercapture', endDragBar);

  // Нативный position:fixed работает в обеих темах — JS-костылей на скролле больше не нужно!
  function syncDarkFixedFallback() {}

  // --- Тост ---
  let toastTimer = 0;
  function showToast(text) {
    toastEl.textContent = text;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1050);
  }

  function syncVisibility() {
    svgEl.classList.toggle('mat-draw-hidden', !visible);
    hitLayer.classList.toggle('mat-draw-hidden', !visible);
    uiLayer.classList.toggle('mat-draw-hidden', !visible);
  }

  function pushDrawStateToNative() {
    if (!isAndroidNativeInk()) return;
    try {
      window.MatNative?.onDrawState?.(JSON.stringify({
        visible,
        tool,
        colorId,
        colorHex: resolveColor(colorId),
        widthIdx,
        widthPx: WIDTHS[widthIdx].px,
        dark: isDarkTheme(),
        canUndo: undoStack.length > 0,
        canRedo: redoStack.length > 0,
        strokeCount: strokes.length,
        epoch: documentEpoch,
      }));
    } catch {}
  }

  function getViewportMetrics() {
    const vv = window.visualViewport;
    const dpr = window.devicePixelRatio || 1;
    const vvScale = vv ? vv.scale : 1;
    const vvLeft = vv ? vv.offsetLeft : 0;
    const vvTop = vv ? vv.offsetTop : 0;
    const r = svgEl.getBoundingClientRect();
    return {
      epoch: documentEpoch,
      dpr,
      vvScale,
      k: dpr * vvScale,
      vvLeft,
      vvTop,
      svgLeft: r.left,
      svgTop: r.top,
      scrollX: window.scrollX || 0,
      scrollY: window.scrollY || 0,
      vw: vv ? vv.width : (window.innerWidth || 1200),
      vh: vv ? vv.height : (window.innerHeight || 800),
    };
  }

  let metricsTimer = 0;
  let lastMetricsPushAt = 0;

  function pushMetricsNow() {
    if (metricsRaf) {
      cancelAnimationFrame(metricsRaf);
      metricsRaf = 0;
    }
    lastMetricsPushAt = performance.now();
    try {
      window.MatNative?.onViewportMetrics?.(JSON.stringify(getViewportMetrics()));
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
      (visible ? '' : ' mat-draw-hidden');
    btnCursor.classList.toggle('active', tool === 'cursor');
    btnPen.classList.toggle('active', tool === 'pen');
    btnHL.classList.toggle('active', tool === 'highlighter');
    btnEraser.classList.toggle('active', tool === 'eraser');
    for (const b of swatchBtns) {
      const id = b.dataset.colorId;
      b.style.backgroundColor = resolveColor(id);
      b.classList.toggle('active', id === colorId);
    }
    widthBtns.forEach((b, i) => b.classList.toggle('active', i === widthIdx));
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
    colorId = nextId;
    try { localStorage.setItem(COLOR_KEY, colorId); } catch {}
    if (!isAndroidNativeInk() && (tool === 'cursor' || tool === 'eraser')) setTool('pen', false);
    else if (isAndroidNativeInk() && tool === 'eraser') setTool('pen', false);
    syncBarUI();
  }

  function setWidth(idx) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= WIDTHS.length) return;
    widthIdx = idx;
    try { localStorage.setItem(WIDTH_KEY, String(widthIdx)); } catch {}
    if (!isAndroidNativeInk() && (tool === 'cursor' || tool === 'eraser')) setTool('pen', false);
    else if (isAndroidNativeInk() && tool === 'eraser') setTool('pen', false);
    syncBarUI();
  }

  function setTool(next, notify = true) {
    if (activeStroke) finishActiveStroke();
    tool = next;
    try { localStorage.setItem(TOOL_KEY, tool); } catch {}
    syncBarUI();
    if (hasMatDarkFilter()) syncDarkFixedFallback();
    if (notify) {
      const names = { cursor: 'Курсор (V)', pen: 'Карандаш (B)', highlighter: 'Маркер (H)', eraser: 'Стёрка (E)' };
      showToast(names[next] || next);
    }
  }

  function setVisible(on) {
    visible = !!on;
    try { localStorage.setItem(VIS_KEY, visible ? '1' : '0'); } catch {}
    if (!visible && tool !== 'cursor') tool = 'cursor';
    syncVisibility();
    syncBarUI();
    if (visible) {
      applyBarPos();
      syncDarkFixedFallback();
    }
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
      const sagittaTol = isAndroidNativeInk() ? 0.35 : 0.16;
      const maxSub = isAndroidNativeInk() ? 8 : 20;
      const subCurve = Math.ceil(Math.sqrt(sagitta / sagittaTol));
      const subRadius = Math.abs(p2.r - p0.r) > 0.4 ? Math.ceil(Math.abs(p2.r - p0.r) / 0.45) : 1;
      const sub = Math.max(1, Math.min(maxSub, Math.max(subCurve, subRadius)));
      for (let s = 1; s <= sub; s++) {
        const t = s / sub;
        const mt = 1 - t;
        out.push({
          x: mt * mt * p0.x + 2 * mt * t * ctrl.x + t * t * p2.x,
          y: mt * mt * p0.y + 2 * mt * t * ctrl.y + t * t * p2.y,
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

    // Точная огибающая круглой кисти (объединение выпуклых касательных капсул с единым CCW-обходом):
    // даёт идеально круглые концы и стыки без вырезов и заломов даже на острых углах (4, 2, M, Z), как во Freeform.
    const parts = [];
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

      const ax = x0 + r0 * wpx, ay = y0 + r0 * wpy;
      const bx = x1 + r1 * wpx, by = y1 + r1 * wpy;
      const cx = x1 + r1 * wmx, cy = y1 + r1 * wmy;
      const ex = x0 + r0 * wmx, ey = y0 + r0 * wmy;

      const largeEnd = c < 0 ? 1 : 0;
      const largeStart = c > 0 ? 1 : 0;

      parts.push(
        `M${fmt(ax)},${fmt(ay)} L${fmt(bx)},${fmt(by)} ` +
        `A${fmt(r1)},${fmt(r1)} 0 ${largeEnd},0 ${fmt(cx)},${fmt(cy)} ` +
        `L${fmt(ex)},${fmt(ey)} ` +
        `A${fmt(r0)},${fmt(r0)} 0 ${largeStart},0 ${fmt(ax)},${fmt(ay)} Z`
      );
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

  function styleStrokeEl(el, s) {
    const col = resolveColor(s.colorId);
    if (s.tool === 'highlighter') {
      el.setAttribute('fill', 'none');
      el.setAttribute('stroke', col);
      el.setAttribute('stroke-opacity', '0.32');
      el.setAttribute('stroke-width', fmt(s.width * 5.2));
      el.setAttribute('stroke-linecap', 'round');
      el.setAttribute('stroke-linejoin', 'round');
      el.setAttribute('d', buildHighlighterSVGPath(s.points));
    } else {
      el.setAttribute('fill', col);
      el.setAttribute('fill-rule', 'nonzero');
      el.setAttribute('stroke', 'none');
      el.setAttribute('d', buildRibbonSVGPath(s.points));
    }
  }

  function createStrokeElement(s) {
    const el = document.createElementNS(SVG_NS, 'path');
    styleStrokeEl(el, s);
    (s.tool === 'highlighter' ? hlLayer : penLayer).append(el);
    s.el = el;
    return el;
  }

  function rebuildAllSVG() {
    hlLayer.textContent = '';
    penLayer.textContent = '';
    for (let i = 0; i < strokes.length; i++) {
      createStrokeElement(strokes[i]);
    }
  }

  function recolorAllSVG() {
    for (let i = 0; i < strokes.length; i++) {
      const s = strokes[i];
      if (!s.el) continue;
      const col = resolveColor(s.colorId);
      if (s.tool === 'highlighter') s.el.setAttribute('stroke', col);
      else s.el.setAttribute('fill', col);
    }
    if (activeStroke) {
      const col = resolveColor(activeStroke.colorId);
      if (activeStroke.tool === 'highlighter') livePath.setAttribute('stroke', col);
      else livePath.setAttribute('fill', col);
    }
  }

  function renderLive() {
    liveRaf = 0;
    if (!activeStroke) {
      livePath.removeAttribute('d');
      return;
    }
    styleStrokeEl(livePath, activeStroke);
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
  function inkDraftKey() {
    return location.pathname + (location.search || '');
  }

  function saveStrokesNow() {
    if (!isAndroidNativeInk() || !window.MatNative?.savePageInk) return;
    try {
      const compact = strokes.map((s) => ({
        t: s.tool,
        c: s.colorId,
        w: s.width,
        p: s.points.map((pt) => [
          Math.round(pt.x * 10) / 10,
          Math.round(pt.y * 10) / 10,
          Math.round(pt.r * 100) / 100,
        ]),
      }));
      window.MatNative.savePageInk(inkDraftKey(), compact.length ? JSON.stringify(compact) : '[]');
    } catch {}
  }

  function saveStrokes() {
    if (!isAndroidNativeInk() || !window.MatNative?.savePageInk) return;
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(saveStrokesNow, 400);
  }

  function purgeLegacyStrokeStorage() {
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith(STROKE_PREFIX)) sessionStorage.removeItem(k);
      }
    } catch {}
  }

  function loadStrokesForCurrentPath() {
    documentEpoch++;
    committedNativeIds.clear();
    if (activeStroke) {
      activeStroke = null;
      activePointerId = null;
      livePath.removeAttribute('d');
    }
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
    if (isAndroidNativeInk() && window.MatNative?.loadPageInk) {
      try {
        const raw = window.MatNative.loadPageInk(inkDraftKey());
        if (raw && raw.startsWith('[')) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (!item || !Array.isArray(item.p) || !item.p.length) continue;
              const sTool = item.t === 'highlighter' ? 'highlighter' : 'pen';
              const sColor = COLORS.some((c) => c.id === item.c) ? item.c : 'auto';
              const sWidth = Number(item.w) || WIDTHS[0].px;
              const pts = item.p.map((pt) => ({
                x: Number(pt[0]) || 0,
                y: Number(pt[1]) || 0,
                r: Math.max(0.55, Number(pt[2]) || 1),
              }));
              const maxR = pts.reduce((m, p) => Math.max(m, p.r), sWidth);
              const pad = sTool === 'highlighter' ? sWidth * 3.5 : maxR + 2;
              strokes.push({
                id: nextStrokeId++,
                tool: sTool,
                colorId: sColor,
                width: sWidth,
                points: pts,
                bbox: computeBBox(pts, pad),
                el: null,
              });
            }
          }
        }
      } catch {}
    }
    rebuildAllSVG();
    pushDrawStateToNative();
    if (isAndroidNativeInk() && svgEl.isConnected) pushMetricsNow();
    scheduleMetricsPush(true);
  }

  function cloneState() {
    return strokes.map((s) => ({
      id: s.id, tool: s.tool, colorId: s.colorId, width: s.width, bbox: s.bbox, points: s.points, el: null,
    }));
  }

  function pushUndo(snapshot) {
    undoStack.push(snapshot);
    if (undoStack.length > 60) undoStack.shift();
    redoStack.length = 0;
  }

  function undo() {
    if (!undoStack.length) return;
    redoStack.push(cloneState());
    strokes = undoStack.pop();
    rebuildAllSVG();
    saveStrokes();
    pushDrawStateToNative();
  }

  function redo() {
    if (!redoStack.length) return;
    undoStack.push(cloneState());
    strokes = redoStack.pop();
    rebuildAllSVG();
    saveStrokes();
    pushDrawStateToNative();
  }

  function clearAll() {
    if (!strokes.length) return;
    pushUndo(cloneState());
    strokes = [];
    rebuildAllSVG();
    saveStrokes();
    pushDrawStateToNative();
    showToast('Очищено (⌘Z — вернуть)');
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

  function computeRadius(baseWidth, velocityPxMs, e) {
    // Медленно (аккуратные мелкие символы/индексы) -> тонко (0.68×),
    // быстро (уверенный росчерк) -> сочное утолщение до 1.85×!
    const normV = Math.max(0, Math.min(1, (velocityPxMs - 0.10) / 1.15));
    const speedMul = 0.68 + 1.17 * Math.pow(normV, 0.72);
    const hasPenPress = e.pointerType === 'pen' && typeof e.pressure === 'number' && e.pressure > 0.01 && Math.abs(e.pressure - 0.5) > 0.02;
    const pressMul = hasPenPress ? (0.76 + 0.50 * Math.max(0.08, Math.min(1.0, e.pressure))) : 1.0;
    return baseWidth * 0.5 * speedMul * pressMul;
  }

  function appendStrokeSample(stroke, e, forceFinal = false) {
    const pt = docPoint(e);
    const now = e.timeStamp || performance.now();
    const dt = Math.max(1.5, now - lastRawTime);
    const rawDist = Math.hypot(pt.x - lastRawX, pt.y - lastRawY);
    const instVel = rawDist / dt; // px / ms
    smoothVel = smoothVel * 0.62 + instVel * 0.38;
    lastRawTime = now;
    lastRawX = pt.x;
    lastRawY = pt.y;

    const pts = stroke.points;
    const prev = pts[pts.length - 1];
    const dist = Math.hypot(pt.x - prev.x, pt.y - prev.y);
    if (dist < (forceFinal ? 0.35 : 1.1)) return;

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
    cachedSvgRect = null;
    if (liveRaf) {
      cancelAnimationFrame(liveRaf);
      liveRaf = 0;
    }
    livePath.removeAttribute('d');

    const maxR = s.points.reduce((m, p) => Math.max(m, p.r), s.width);
    const pad = s.tool === 'highlighter' ? s.width * 3.5 : maxR + 2;
    s.bbox = computeBBox(s.points, pad);
    pushUndo(cloneState());
    strokes.push(s);
    createStrokeElement(s);
    saveStrokes();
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
    '[onclick]', '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  const EDITABLE_CHILD_SEL =
    '.mq-editable-field, .mq-textarea, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([data-mat-gem] *):not([data-mat-calc] *):not([data-mat-cheat] *), textarea:not([data-mat-gem] *):not([data-mat-calc] *), [contenteditable="true"]:not([data-mat-gem] *), [contenteditable=""]:not([data-mat-gem] *)';

  function isEditableVisible(el) {
    if (!el || !el.isConnected) return false;
    if (typeof el.checkVisibility === 'function') {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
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

  function isInsideAnswerInputBox(el, clientX, clientY) {
    // 1. Поднимаемся до 4 уровней от элемента под курсором: если это компактная рамка/квадратик вокруг поля ответа MathAcademy —
    // сразу переключаем карандаш на курсор по всей площади квадратика, а не только в узкой полоске текста внутри.
    let node = el;
    for (let depth = 0; depth < 4 && node && node !== document.body && node !== document.documentElement; depth++) {
      if (node.matches?.(EDITABLE_CHILD_SEL) && isEditableVisible(node)) return true;
      if (node.querySelectorAll) {
        const r = node.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.width <= 680 && r.height <= 200) {
          const inner = node.querySelectorAll(EDITABLE_CHILD_SEL);
          for (let j = 0; j < inner.length; j++) {
            if (isEditableVisible(inner[j])) return true;
          }
        }
      }
      node = node.parentElement;
    }

    // 2. Мягкий буфер 12px вокруг видимых полей ввода / MathQuill (и их ближайшей рамки), чтобы край квадратика тоже был курсором.
    // Обязательно проверяем isEditableVisible: скрытые через visibility:hidden модалки (например #flagContentDialog с textarea#i404 внизу страницы)
    // имеют ненулевой getBoundingClientRect и не должны создавать мёртвую зону для рисования!
    const fields = document.querySelectorAll(EDITABLE_CHILD_SEL);
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      const r = f.getBoundingClientRect();
      if (r.width <= 0 && r.height <= 0) continue;
      let hit =
        clientX >= r.left - 14 && clientX <= r.right + 14 &&
        clientY >= r.top - 12 && clientY <= r.bottom + 12;
      if (!hit) {
        const p = f.parentElement;
        if (p && p !== document.body && p !== document.documentElement) {
          const pr = p.getBoundingClientRect();
          if (pr.width > 0 && pr.height > 0 && pr.width <= 680 && pr.height <= 180) {
            hit =
              clientX >= pr.left - 10 && clientX <= pr.right + 10 &&
              clientY >= pr.top - 10 && clientY <= pr.bottom + 10;
          }
        }
      }
      if (hit && isEditableVisible(f)) return true;
    }
    return false;
  }

  function isInteractiveUnderPoint(clientX, clientY) {
    if (clientX < 0 || clientY < 0) return false;
    const stack = document.elementsFromPoint(clientX, clientY);
    for (let i = 0; i < stack.length; i++) {
      const el = stack[i];
      if (!el || el === document.documentElement || el === document.body) break;
      if (el === hitLayer || el === svgEl || svgEl.contains(el)) continue;
      if (el === uiLayer || uiLayer.contains(el)) return false;
      if (el.closest?.('#mat-calc-panel, #mat-calc-toggle')) return true;
      if (el.closest?.('#mat-calc-ui')) continue;
      if (el.closest?.('#mat-gem-panel, #mat-gem-toggle')) return true;
      if (el.closest?.('#mat-gem-ui')) continue;
      if (el.closest?.('#mat-cheat-head, #mat-cheat-pill, .mc-sec-head, #mat-xp-box')) return true;
      if (el.closest?.('#mat-cheat-ui')) continue;

      if (el.closest(INTERACTIVE_SEL)) return true;
      if (isInsideAnswerInputBox(el, clientX, clientY)) return true;

      const cur = getComputedStyle(el).cursor;
      if (cur === 'pointer') {
        const r = el.getBoundingClientRect();
        const area = r.width * r.height;
        const vpArea = (document.documentElement.clientWidth || 1200) * (document.documentElement.clientHeight || 800);
        if (area < vpArea * 0.7) return true;
      }
      return false;
    }
    return isInsideAnswerInputBox(null, clientX, clientY);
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

  function beginDrawPointer(e) {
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
    setHoverPassThrough(false);

    if (document.activeElement && isTypingTarget(document.activeElement)) {
      try { document.activeElement.blur(); } catch {}
    }

    e.preventDefault();
    activePointerId = e.pointerId;
    try { hitLayer.setPointerCapture(e.pointerId); } catch {}
    refreshSvgRect();

    const pt = docPoint(e);
    if (tool === 'eraser') {
      isErasing = true;
      eraseSnapshot = cloneState();
      eraseChanged = false;
      lastErasePt = pt;
      eraseAlong(pt, pt);
      return;
    }

    smoothVel = 0;
    lastRawTime = e.timeStamp || performance.now();
    lastRawX = pt.x;
    lastRawY = pt.y;
    const baseW = WIDTHS[widthIdx].px;
    const startR = computeRadius(baseW, 0, e);

    activeStroke = {
      id: nextStrokeId++,
      tool,
      colorId,
      width: baseW,
      points: [{ x: pt.x, y: pt.y, r: startR }],
      bbox: null,
      el: null,
    };
    scheduleRenderLive();
  }

  function handleActivePointerMove(e) {
    if (activePointerId !== e.pointerId) return;
    e.preventDefault();

    const evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
    const list = evs.length ? evs : [e];

    if (isErasing) {
      for (const ce of list) {
        const pt = docPoint(ce);
        eraseAlong(lastErasePt || pt, pt);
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
      eraseAlong(lastErasePt || pt, pt);
      isErasing = false;
      lastErasePt = null;
      cachedSvgRect = null;
      activePointerId = null;
      if (eraseChanged && eraseSnapshot) {
        pushUndo(eraseSnapshot);
        saveStrokes();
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
    if (activePointerId !== e.pointerId) return;
    const pid = e.pointerId;
    if (isErasing) {
      isErasing = false;
      lastErasePt = null;
      cachedSvgRect = null;
      activePointerId = null;
      if (eraseChanged && eraseSnapshot) {
        pushUndo(eraseSnapshot);
        saveStrokes();
      }
      eraseSnapshot = null;
      eraseChanged = false;
      try { hitLayer.releasePointerCapture(pid); } catch {}
      return;
    }
    // Критично для быстрого письма в Chrome (перо/трекпад/мышь):
    // lostpointercapture и pointercancel при быстром штрихе НЕ должны стирать уже нарисованный штрих!
    // Отменяем только случайный 1-точечный тач-скролл пальцем; перо, мышь и любой штрих >= 2 точек всегда коммитим.
    if (activeStroke) {
      const isTouchCancel = e.type === 'pointercancel' && e.pointerType === 'touch' && activeStroke.points.length < 2;
      if (isTouchCancel) {
        activeStroke = null;
        activePointerId = null;
        cachedSvgRect = null;
        if (liveRaf) {
          cancelAnimationFrame(liveRaf);
          liveRaf = 0;
        }
        livePath.removeAttribute('d');
      } else {
        finishActiveStroke();
      }
    } else {
      activePointerId = null;
      cachedSvgRect = null;
    }
    try { hitLayer.releasePointerCapture(pid); } catch {}
  }

  // На Android нативный InkHostLayout обрабатывает перо сам — не вешаем non-passive desktop capture listeners!
  if (!isAndroidNativeInk()) {
    window.addEventListener('pointerdown', (e) => {
      if (!visible || tool === 'cursor' || dragBar) return;
      if (e.button !== 0) return;
      if (e.target && (e.target === uiLayer || uiLayer.contains(e.target))) return;
      if (e.target === hitLayer) return; // обработает hitLayer.pointerdown ниже
      if (isInteractiveUnderPoint(e.clientX, e.clientY)) {
        setHoverPassThrough(true);
        return;
      }
      beginDrawPointer(e);
    }, { capture: true });

    hitLayer.addEventListener('pointerdown', (e) => {
      if (!visible || tool === 'cursor') return;
      if (e.button !== 0) return;
      if (isInteractiveUnderPoint(e.clientX, e.clientY)) {
        setHoverPassThrough(true);
        return;
      }
      beginDrawPointer(e);
    });

    window.addEventListener('pointermove', (e) => {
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

    document.addEventListener('click', () => {
      if (!visible || tool === 'cursor' || activePointerId !== null) return;
      scheduleDelayedHoverCheck(100);
    }, { passive: true, capture: true });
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
    if (e.altKey && e.shiftKey && e.code === 'KeyW') {
      e.preventDefault();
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
    const inCalc = !!(activeEl?.closest?.('[data-mat-calc]') || e.target?.closest?.('[data-mat-calc]'));
    const typing = isTypingTarget(activeEl) || isTypingTarget(e.target);

    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.code === 'KeyZ' && tool !== 'cursor' && (!typing || inCalc)) {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) redo(); else undo();
      return;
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
    applyBarPos();
    if (hasMatDarkFilter()) syncDarkFixedFallback();
    scheduleMetricsPush(true);
  }, { passive: true });

  if (window.visualViewport) {
    window.visualViewport.addEventListener('scroll', () => scheduleMetricsPush(false), { passive: true });
    window.visualViewport.addEventListener('resize', () => scheduleMetricsPush(true), { passive: true });
  }

  let lastObservedDark = isDarkTheme();
  new MutationObserver(() => {
    const nextDark = isDarkTheme();
    if (nextDark === lastObservedDark) return;
    lastObservedDark = nextDark;
    syncBarUI();
    recolorAllSVG();
    syncDarkFixedFallback();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-darkreader-scheme'] });

  function checkRoute() {
    if (location.pathname !== currentPathKey) {
      currentPathKey = location.pathname;
      if (activeStroke) finishActiveStroke();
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
    if (e.key === TOOL_KEY && (e.newValue === 'cursor' || e.newValue === 'pen' || e.newValue === 'highlighter' || e.newValue === 'eraser')) {
      tool = e.newValue;
      syncBarUI();
    } else if (e.key === COLOR_KEY && e.newValue && COLORS.some((x) => x.id === e.newValue)) {
      colorId = e.newValue;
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
  addEventListener('pagehide', () => {
    if (isAndroidNativeInk()) {
      clearTimeout(draftSaveTimer);
      saveStrokesNow();
      strokes = [];
      undoStack = [];
      redoStack = [];
      committedNativeIds.clear();
      if (penLayer) penLayer.replaceChildren();
      if (hlLayer) hlLayer.replaceChildren();
    }
  }, { passive: true });
  addEventListener('pageshow', (e) => {
    if (isAndroidNativeInk()) {
      if (e && e.persisted) documentEpoch++;
      syncBarUI();
      if (svgEl.isConnected) pushMetricsNow();
      scheduleMetricsPush(true);
    }
  });

  // --- Гибридный нативный мост Android (мокрый штрих в Kotlin -> сухой SVG в документе) ---
  function commitNativeStroke(payload) {
    if (!payload || !Array.isArray(payload.points) || !payload.points.length) {
      return { ok: false, reason: 'empty' };
    }
    if (documentEpoch <= 0 || payload.epoch == null || payload.epoch !== documentEpoch) {
      if (svgEl.isConnected) pushMetricsNow();
      scheduleMetricsPush(true);
      return { ok: false, reason: 'stale_epoch' };
    }
    const extId = payload.id != null ? String(payload.id) : null;
    if (extId && committedNativeIds.has(extId)) {
      return { ok: true, id: extId, duplicate: true };
    }
    const pts = payload.points.map((pt) => (
      Array.isArray(pt)
        ? { x: Number(pt[0]) || 0, y: Number(pt[1]) || 0, r: Math.max(0.55, Number(pt[2]) || 1) }
        : { x: Number(pt.x) || 0, y: Number(pt.y) || 0, r: Math.max(0.55, Number(pt.r) || 1) }
    ));
    const sTool = payload.tool === 'highlighter' ? 'highlighter' : 'pen';
    const sColor = COLORS.some((c) => c.id === payload.colorId) ? payload.colorId : colorId;
    const sWidth = Number(payload.width) || WIDTHS[widthIdx].px;
    const maxR = pts.reduce((m, p) => Math.max(m, p.r), sWidth);
    const pad = sTool === 'highlighter' ? sWidth * 3.5 : maxR + 2;
    const s = {
      id: nextStrokeId++,
      tool: sTool,
      colorId: sColor,
      width: sWidth,
      points: pts,
      bbox: computeBBox(pts, pad),
      el: null,
    };
    if (nativeEraseSnapshot !== null) {
      pushUndo(nativeEraseSnapshot.map((x) => ({
        id: x.id, tool: x.tool, colorId: x.colorId, width: x.width, bbox: x.bbox, points: x.points, el: null,
      })));
      nativeEraseSnapshot.push({
        id: s.id, tool: s.tool, colorId: s.colorId, width: s.width, bbox: s.bbox, points: s.points, el: null,
      });
    } else {
      pushUndo(cloneState());
    }
    strokes.push(s);
    createStrokeElement(s);
    saveStrokes();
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
  function beginNativeErase() {
    nativeEraseSnapshot = cloneState();
    nativeEraseChanged = false;
  }
  function eraseNativeSegments(segs, radiusCss = 12) {
    if (!Array.isArray(segs)) return false;
    const prevFlag = eraseChanged;
    eraseChanged = false;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (!Array.isArray(seg) || seg.length < 4) continue;
      eraseAlong({ x: seg[0], y: seg[1] }, { x: seg[2], y: seg[3] }, radiusCss);
    }
    if (eraseChanged) nativeEraseChanged = true;
    eraseChanged = prevFlag;
    return nativeEraseChanged;
  }
  function endNativeErase(commit = true) {
    if (commit) {
      if (nativeEraseChanged && nativeEraseSnapshot) {
        pushUndo(nativeEraseSnapshot);
        saveStrokes();
        pushDrawStateToNative();
      }
    } else if (nativeEraseChanged && nativeEraseSnapshot) {
      strokes = nativeEraseSnapshot;
      rebuildAllSVG();
    }
    nativeEraseSnapshot = null;
    nativeEraseChanged = false;
  }

  function eraseNativeTap(segs, radiusCss = 12) {
    if (!Array.isArray(segs) || !segs.length) return false;
    const snap = nativeEraseSnapshot === null ? cloneState() : null;
    const prevFlag = eraseChanged;
    eraseChanged = false;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (!Array.isArray(seg) || seg.length < 4) continue;
      eraseAlong({ x: seg[0], y: seg[1] }, { x: seg[2], y: seg[3] }, radiusCss);
    }
    const didChange = eraseChanged;
    eraseChanged = prevFlag;
    if (didChange) {
      if (nativeEraseSnapshot !== null) {
        nativeEraseChanged = true;
      } else {
        pushUndo(snap);
        saveStrokes();
        pushDrawStateToNative();
      }
    }
    return didChange;
  }

  // Hit-test интерактивных элементов для нативного стилуса Android
  window.__matHitTest = (u, v) => {
    if (isAndroidNativeInk() && performance.now() - lastMetricsPushAt > 25) {
      pushMetricsNow();
    }
    const vv = window.visualViewport;
    const vw = vv ? vv.width : (window.innerWidth || 1);
    const vh = vv ? vv.height : (window.innerHeight || 1);
    const ox = vv ? vv.offsetLeft : 0;
    const oy = vv ? vv.offsetTop : 0;
    const clientX = ox + u * vw;
    const clientY = oy + v * vh;
    const stack = document.elementsFromPoint(clientX, clientY);
    for (let i = 0; i < stack.length; i++) {
      const el = stack[i];
      if (!el || el === document.documentElement || el === document.body) break;
      if (el === hitLayer || el === svgEl || svgEl.contains(el)) continue;
      if (el === uiLayer) continue;
      if (el.closest?.('#mat-draw-bar')) return true;
      if (el.closest?.('#mat-calc-panel, #mat-calc-toggle')) return true;
      if (el.closest?.('#mat-calc-ui')) continue;
      if (el.closest?.('#mat-gem-panel, #mat-gem-toggle')) return true;
      if (el.closest?.('#mat-gem-ui')) continue;
      if (el.closest?.('#mat-cheat-head, #mat-cheat-pill, .mc-sec-head, #mat-xp-box')) return true;
      if (el.closest?.('#mat-cheat-ui')) continue;
      if (el.closest(INTERACTIVE_SEL)) return true;
      if (isInsideAnswerInputBox(el, clientX, clientY)) return true;
      const cur = getComputedStyle(el).cursor;
      if (cur === 'pointer') {
        const r = el.getBoundingClientRect();
        const area = r.width * r.height;
        if (area < vw * vh * 0.7) return true;
      }
      if (cur === 'text') {
        const r = el.getBoundingClientRect();
        if (r.width <= 680 && r.height <= 200) return true;
      }
      break;
    }
    return isInsideAnswerInputBox(null, clientX, clientY);
  };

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
    resetSession: loadStrokesForCurrentPath,
    showToast,
    getViewportMetrics,
    pushMetrics: scheduleMetricsPush,
    syncNative: () => {
      syncBarUI();
      if (isAndroidNativeInk() && svgEl.isConnected) pushMetricsNow();
      scheduleMetricsPush(true);
    },
    commitNativeStroke,
    beginNativeErase,
    eraseNativeSegments,
    endNativeErase,
    eraseNativeTap,
    getState: () => ({
      visible,
      tool,
      colorId,
      colorHex: resolveColor(colorId),
      widthIdx,
      widthPx: WIDTHS[widthIdx].px,
      dark: isDarkTheme(),
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
      strokeCount: strokes.length,
      epoch: documentEpoch,
    }),
  };

  function mount() {
    if (!document.body) return;
    document.body.append(svgEl, hitLayer, uiLayer);
    syncVisibility();
    syncBarUI();
    applyBarPos();
    syncDarkFixedFallback();
    loadStrokesForCurrentPath();
    if (isAndroidNativeInk() && svgEl.isConnected) pushMetricsNow();
    scheduleMetricsPush(true);
  }
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });
})();
