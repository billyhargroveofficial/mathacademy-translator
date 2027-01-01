'use strict';
// Невесомая минималистичная LaTeX-шпаргалка поверх MathAcademy + счётчик XP справа:
// - Настоящий Computer Modern через KaTeX HTML + WOFF2 (1-в-1 как формулы MathAcademy)
// - Один крупный читаемый столбец + крутилка масштаба (сохраняется в localStorage)
// - Раскрывающиеся секции (Тождества, Производные, Интегралы, Статистика, Графики)
// - Нативный position: fixed в обеих темах — 0 px дрожания при скролле на 120 Гц.
(() => {
  if (window.__matCheatInstalled) return;
  if (!/(^|\.)mathacademy\.com$/.test(location.hostname)) return;
  window.__matCheatInstalled = true;

  const COLLAPSE_KEY = 'mat-cheat-collapsed';
  const OPEN_KEY = 'mat-cheat-open';
  const SCALE_KEY = 'mat-cheat-scale';
  const POS_KEY = 'mat-cheat-pos';
  const XP_KEY = 'mat-xp-count';
  const XP_GOAL_KEY = 'mat-xp-goal';

  let collapsed = true;
  let openState = { id: false, deriv: false, integ: true, geom: false, stat: false, graph: false };
  let scale = 1.0;
  let pos = null;
  let xpCount = 0;
  let xpGoal = 120;

  const clampXp = (v) => Math.max(0, Math.min(99999, Math.round(v)));
  const clampXpGoal = (v) => Math.max(1, Math.min(99999, Math.round(v)));

  try {
    const savedCol = localStorage.getItem(COLLAPSE_KEY);
    if (savedCol === '0') collapsed = false;
    else if (savedCol === '1') collapsed = true;
  } catch {}
  try {
    const savedScale = Number(localStorage.getItem(SCALE_KEY));
    if (Number.isFinite(savedScale) && savedScale >= 0.7 && savedScale <= 1.8) scale = savedScale;
  } catch {}
  try {
    const savedXp = Number(localStorage.getItem(XP_KEY));
    if (Number.isFinite(savedXp)) xpCount = clampXp(savedXp);
    const savedGoal = Number(localStorage.getItem(XP_GOAL_KEY));
    if (Number.isFinite(savedGoal) && savedGoal > 0) xpGoal = clampXpGoal(savedGoal);
  } catch {}
  try {
    const savedOpen = JSON.parse(localStorage.getItem(OPEN_KEY) || 'null');
    if (savedOpen && typeof savedOpen === 'object') {
      openState = {
        id: !!savedOpen.id,
        deriv: savedOpen.deriv !== undefined ? !!savedOpen.deriv : !!savedOpen.calc,
        integ: savedOpen.integ !== undefined ? !!savedOpen.integ : !!savedOpen.calc,
        geom: !!savedOpen.geom,
        stat: !!savedOpen.stat,
        graph: !!savedOpen.graph,
      };
    }
  } catch {}
  try {
    const p = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
    if (p && typeof p.x === 'number' && typeof p.y === 'number') pos = p;
  } catch {}

  const isDarkTheme = () => (
    document.documentElement.classList.contains('mat-dark')
    || document.documentElement.getAttribute('data-darkreader-scheme') === 'dark'
  );

  function tex(expr) {
    if (collapsed) return expr;
    const K = globalThis.katex;
    if (K && typeof K.renderToString === 'function') {
      try {
        return K.renderToString(expr, { output: 'html', throwOnError: false, displayMode: false });
      } catch {}
    }
    return expr;
  }

  function plotSVG({ fn, altFn = null, xMin, xMax, yMin, yMax, asymptotes = [], yAsym = [], ticks = [] }) {
    const W = 96, H = 52;
    const mx = (x) => ((x - xMin) / (xMax - xMin)) * W;
    const my = (y) => H - ((y - yMin) / (yMax - yMin)) * H;
    const f = (n) => (Math.round(n * 10) / 10).toString();

    const parts = [];
    const y0 = my(0), x0 = mx(0);
    if (y0 >= 0 && y0 <= H) parts.push(`<line class="mc-axis" x1="0" y1="${f(y0)}" x2="${W}" y2="${f(y0)}"/>`);
    if (x0 >= 0 && x0 <= W) parts.push(`<line class="mc-axis" x1="${f(x0)}" y1="0" x2="${f(x0)}" y2="${H}"/>`);

    for (const ax of asymptotes) {
      const px = mx(ax);
      if (px > 1 && px < W - 1) parts.push(`<line class="mc-asym" x1="${f(px)}" y1="0" x2="${f(px)}" y2="${H}"/>`);
    }
    for (const ay of yAsym) {
      const py = my(ay);
      if (py > 1 && py < H - 1) parts.push(`<line class="mc-asym" x1="0" y1="${f(py)}" x2="${W}" y2="${f(py)}"/>`);
    }

    const trace = (func, cls) => {
      const steps = 64;
      const ySpan = yMax - yMin;
      const xs = [];
      for (let i = 0; i <= steps; i++) {
        xs.push(xMin + (i / steps) * (xMax - xMin));
      }
      if (xMin < 0 && xMax > 0) {
        let yZero = NaN, yNeg = NaN, yPos = NaN;
        try { yZero = func(0); } catch {}
        try { yNeg = func(-1e-6); } catch {}
        try { yPos = func(0.02); } catch {}
        if (Number.isFinite(yZero) && !Number.isFinite(yNeg)) {
          xs.push(0);
        } else if (!Number.isFinite(yZero) && Number.isFinite(yPos)) {
          for (const sx of [0.015, 0.03, 0.05, 0.08]) {
            if (sx > xMin && sx < xMax) xs.push(sx);
          }
        }
        xs.sort((a, b) => a - b);
      }
      let d = '';
      let prevY = null;
      let penDown = false;
      for (let i = 0; i < xs.length; i++) {
        const x = xs[i];
        if (i > 0 && Math.abs(x - xs[i - 1]) < 1e-9) continue;
        let y;
        try { y = func(x); } catch { y = NaN; }
        if (!Number.isFinite(y) || y < yMin - ySpan * 0.45 || y > yMax + ySpan * 0.45) {
          penDown = false;
          prevY = null;
          continue;
        }
        if (prevY !== null && Math.abs(y - prevY) > ySpan * 0.6) penDown = false;
        d += (penDown ? 'L' : 'M') + f(mx(x)) + ',' + f(my(y)) + ' ';
        penDown = true;
        prevY = y;
      }
      if (d) parts.push(`<path class="${cls}" d="${d.trim()}"/>`);
    };

    if (altFn) trace(altFn, 'mc-curve-alt');
    trace(fn, 'mc-curve');

    for (const [tx, ty, txt, dx = 2, dy = -2] of ticks) {
      parts.push(`<text class="mc-tick" x="${f(mx(tx) + dx)}" y="${f(my(ty) + dy)}">${txt}</text>`);
    }

    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${parts.join('')}</svg>`;
  }

  const GRAPHS = [
    { label: 'x^2', spec: { fn: (x) => x * x, xMin: -2.9, xMax: 2.9, yMin: -0.9, yMax: 7.5 } },
    { label: 'x^3', spec: { fn: (x) => x * x * x, xMin: -2.1, xMax: 2.1, yMin: -7.0, yMax: 7.0 } },
    { label: '|x|', spec: { fn: Math.abs, xMin: -3.8, xMax: 3.8, yMin: -0.7, yMax: 4.4 } },
    { label: '\\sqrt{x}', spec: { fn: (x) => (x >= 0 ? Math.sqrt(x) : NaN), xMin: -0.7, xMax: 5.2, yMin: -0.5, yMax: 2.8 } },
    { label: '\\sqrt[3]{x}', spec: { fn: Math.cbrt, xMin: -4.4, xMax: 4.4, yMin: -2.1, yMax: 2.1 } },
    { label: '\\tfrac{1}{x}', spec: { fn: (x) => (Math.abs(x) > 0.05 ? 1 / x : NaN), xMin: -3.8, xMax: 3.8, yMin: -3.8, yMax: 3.8 } },
    { label: '\\tfrac{1}{x^2}', spec: { fn: (x) => (Math.abs(x) > 0.06 ? 1 / (x * x) : NaN), xMin: -3.4, xMax: 3.4, yMin: -0.6, yMax: 5.2 } },
    {
      label: 'e^x,\\,e^{-x}',
      spec: { fn: Math.exp, altFn: (x) => Math.exp(-x), xMin: -2.5, xMax: 2.3, yMin: -0.6, yMax: 6.2, ticks: [[0, 1, '1', 3, 2]] },
    },
    {
      label: '\\ln x',
      spec: { fn: (x) => (x > 0 ? Math.log(x) : NaN), xMin: -0.7, xMax: 5.0, yMin: -2.8, yMax: 2.2, ticks: [[1, 0, '1', 1, 7]] },
    },
  ];

  // --- DOM ---
  const ui = document.createElement('div');
  ui.id = 'mat-cheat-ui';
  ui.className = 'notranslate' + (collapsed ? ' mat-cheat-collapsed' : '');
  ui.setAttribute('data-mat-cheat', '1');

  const panel = document.createElement('div');
  panel.id = 'mat-cheat-panel';

  const head = document.createElement('div');
  head.id = 'mat-cheat-head';

  const gripEl = document.createElement('span');
  gripEl.className = 'mc-grip';
  gripEl.title = 'Перетащить шпаргалку (двойной клик — сбросить)';

  const scaleWrap = document.createElement('div');
  scaleWrap.className = 'mc-scale-wrap';

  const btnZoomOut = document.createElement('button');
  btnZoomOut.type = 'button';
  btnZoomOut.textContent = '−';
  btnZoomOut.title = 'Уменьшить формулы';

  const scaleVal = document.createElement('button');
  scaleVal.type = 'button';
  scaleVal.id = 'mat-cheat-scale-val';
  scaleVal.title = 'Сбросить масштаб (100%)';

  const btnZoomIn = document.createElement('button');
  btnZoomIn.type = 'button';
  btnZoomIn.textContent = '+';
  btnZoomIn.title = 'Увеличить формулы';

  const btnCloseCheat = document.createElement('button');
  btnCloseCheat.type = 'button';
  btnCloseCheat.id = 'mat-cheat-close';
  btnCloseCheat.textContent = '×';
  btnCloseCheat.title = 'Скрыть шпаргалку (Alt+Shift+F)';

  scaleWrap.append(btnZoomOut, scaleVal, btnZoomIn);

  function applyScale(next, persist = false) {
    scale = Math.round(Math.max(0.7, Math.min(1.8, Number(next) || 1)) * 100) / 100;
    panel.style.setProperty('--mc-scale', String(scale));
    scaleVal.textContent = `${Math.round(scale * 100)}%`;
    if (persist) {
      try { localStorage.setItem(SCALE_KEY, String(scale)); } catch {}
    }
    if (typeof applyPos === 'function') applyPos();
  }

  for (const [btn, fn] of [
    [btnZoomOut, () => applyScale(scale - 0.1, true)],
    [scaleVal, () => applyScale(1.0, true)],
    [btnZoomIn, () => applyScale(scale + 0.1, true)],
    [btnCloseCheat, () => setCollapsed(true)],
  ]) {
    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
  }
  applyScale(scale, false);

  head.append(gripEl, scaleWrap, btnCloseCheat);

  const secEls = {};
  const secBuilders = {};
  const secRendered = new Set();
  let katexRetryArmed = false;
  let chunkRenderRaf = 0;
  let chunkRenderQueue = [];

  function renderSectionNow(key) {
    if (secRendered.has(key)) return;
    const sec = secEls[key];
    const builder = secBuilders[key];
    if (!sec || !builder) return;
    const body = sec.querySelector('.mc-sec-body');
    if (!body) return;
    body.innerHTML = builder();
    if (globalThis.katex) {
      secRendered.add(key);
    } else if (!katexRetryArmed) {
      katexRetryArmed = true;
      if (document.readyState === 'complete') {
        let tries = 0;
        const pollKatex = () => {
          if (globalThis.katex) {
            katexRetryArmed = false;
            renderOpenSections();
          } else if (++tries < 15) {
            setTimeout(pollKatex, 120);
          } else {
            katexRetryArmed = false;
          }
        };
        setTimeout(pollKatex, 80);
      } else {
        window.addEventListener('load', () => {
          katexRetryArmed = false;
          renderOpenSections();
        }, { once: true });
      }
    }
  }

  function pumpChunkRender() {
    chunkRenderRaf = 0;
    if (collapsed || !panel.isConnected) {
      chunkRenderQueue.length = 0;
      return;
    }
    while (chunkRenderQueue.length) {
      const key = chunkRenderQueue.shift();
      if (!openState[key] || secRendered.has(key)) continue;
      renderSectionNow(key);
      break;
    }
    if (chunkRenderQueue.length) {
      chunkRenderRaf = requestAnimationFrame(pumpChunkRender);
    } else {
      scheduleApplyPos();
    }
  }

  function renderOpenSections() {
    if (collapsed || !panel.isConnected) return;
    const needKeys = Object.keys(secEls).filter((k) => openState[k] && !secRendered.has(k));
    if (!needKeys.length) {
      scheduleApplyPos();
      return;
    }
    // Первая открытая секция рендерится синхронно (<15ms), остальные — по 1 за rAF
    renderSectionNow(needKeys.shift());
    scheduleApplyPos();
    if (needKeys.length) {
      for (const k of needKeys) {
        if (!chunkRenderQueue.includes(k)) chunkRenderQueue.push(k);
      }
      if (!chunkRenderRaf) chunkRenderRaf = requestAnimationFrame(pumpChunkRender);
    }
  }

  function mkSection(key, title, bodyBuilder) {
    const sec = document.createElement('div');
    sec.className = 'mc-sec' + (openState[key] ? '' : ' mc-closed');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mc-sec-head';
    btn.textContent = title;
    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openState[key] = !openState[key];
      sec.classList.toggle('mc-closed', !openState[key]);
      try { localStorage.setItem(OPEN_KEY, JSON.stringify(openState)); } catch {}
      if (openState[key]) renderOpenSections();
      if (typeof applyPos === 'function') applyPos();
    });

    const body = document.createElement('div');
    body.className = 'mc-sec-body';

    sec.append(btn, body);
    secEls[key] = sec;
    secBuilders[key] = typeof bodyBuilder === 'function' ? bodyBuilder : () => bodyBuilder;
    return sec;
  }

  const mkLines = (items) =>
    `<div class="mc-list">${items.map((it) => {
      const [expr, cls = ''] = Array.isArray(it) ? it : [it, ''];
      return `<div${cls ? ` class="${cls}"` : ''}>${tex(expr)}</div>`;
    }).join('')}</div>`;

  // 1. Тождества (1 чистый столбец — ленивый рендер при раскрытии!)
  const secId = mkSection('id', 'Тождества', () => mkLines([
    '\\sin^2 x + \\cos^2 x = 1',
    ['\\sin^2 x = 1 - \\cos^2 x', 'mc-dim'],
    ['\\cos^2 x = 1 - \\sin^2 x', 'mc-dim'],
    ['\\tan^2 x + 1 = \\sec^2 x', 'mc-gap'],
    ['\\tan^2 x = \\sec^2 x - 1', 'mc-dim'],
    ['\\sec^2 x - \\tan^2 x = 1', 'mc-dim'],
    ['1 + \\cot^2 x = \\csc^2 x', 'mc-gap'],
    ['\\cot^2 x = \\csc^2 x - 1', 'mc-dim'],
    ['\\csc^2 x - \\cot^2 x = 1', 'mc-dim'],
    ['\\tan = \\tfrac{\\sin}{\\cos}, \\quad \\cot = \\tfrac{\\cos}{\\sin}', 'mc-gap mc-dim'],
    ['\\sec = \\tfrac{1}{\\cos}, \\quad \\csc = \\tfrac{1}{\\sin}', 'mc-dim'],
  ]));

  // 2. Производные (1 чистый столбец)
  const secDeriv = mkSection('deriv', 'Производные', () => mkLines([
    '(x^n)\' = n x^{n-1}',
    '(\\ln |x|)\' = \\frac{1}{x}',
    '(\\log_a x)\' = \\frac{1}{x\\ln a}',
    '(e^x)\' = e^x',
    '(a^x)\' = a^x \\ln a',
    ['(\\sin x)\' = \\cos x', 'mc-gap'],
    '(\\cos x)\' = -\\sin x',
    '(\\tan x)\' = \\sec^2 x',
    '(\\cot x)\' = -\\csc^2 x',
    '(\\sec x)\' = \\sec x\\tan x',
    '(\\csc x)\' = -\\csc x\\cot x',
    ['(\\arcsin x)\' = \\frac{1}{\\sqrt{1-x^2}}', 'mc-gap'],
    '(\\arctan x)\' = \\frac{1}{1+x^2}',
  ]));

  // 3. Интегралы (1 чистый столбец)
  const secInteg = mkSection('integ', 'Интегралы', () => mkLines([
    '\\int x^n\\,\\mathrm{d}x = \\frac{x^{n+1}}{n+1}',
    '\\int \\frac{1}{x}\\,\\mathrm{d}x = \\ln |x|',
    '\\int \\ln x\\,\\mathrm{d}x = x\\ln x - x',
    '\\int e^x\\,\\mathrm{d}x = e^x',
    '\\int a^x\\,\\mathrm{d}x = \\frac{a^x}{\\ln a}',
    ['\\int \\cos x\\,\\mathrm{d}x = \\sin x', 'mc-gap'],
    '\\int \\sin x\\,\\mathrm{d}x = -\\cos x',
    '\\int \\sec^2 x\\,\\mathrm{d}x = \\tan x',
    '\\int \\csc^2 x\\,\\mathrm{d}x = -\\cot x',
    '\\int \\sec x\\tan x\\,\\mathrm{d}x = \\sec x',
    '\\int \\csc x\\cot x\\,\\mathrm{d}x = -\\csc x',
    ['\\int \\frac{\\mathrm{d}x}{\\sqrt{1-x^2}} = \\arcsin x', 'mc-gap'],
    '\\int \\frac{\\mathrm{d}x}{1+x^2} = \\arctan x',
  ]));

  // 4. Прямые, касательные, параболы и кривые (1 чистый столбец)
  const secGeom = mkSection('geom', 'Прямые и кривые', () => mkLines([
    'y - y_1 = m(x - x_1)',
    ['y = mx + b, \\qquad m = \\frac{y_2 - y_1}{x_2 - x_1}', 'mc-dim'],
    'y - f(a) = f\'(a)(x - a)',
    ['m_{\\perp} = -\\frac{1}{m}, \\qquad y - f(a) = -\\frac{1}{f\'(a)}(x - a)', 'mc-dim'],
    ['y = ax^2 + bx + c', 'mc-gap'],
    ['y = a(x - h)^2 + k, \\qquad h = -\\frac{b}{2a},\\; k = f(h)', 'mc-dim'],
    ['y = a(x - r_1)(x - r_2)', 'mc-dim'],
    ['x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}', 'mc-dim'],
    ['(x - h)^2 + (y - k)^2 = r^2', 'mc-gap'],
    ['\\frac{(x - h)^2}{a^2} + \\frac{(y - k)^2}{b^2} = 1', 'mc-dim'],
    ['\\frac{(x - h)^2}{a^2} - \\frac{(y - k)^2}{b^2} = 1', 'mc-dim'],
    ['d = \\sqrt{(x_2 - x_1)^2 + (y_2 - y_1)^2}', 'mc-gap'],
    ['M = \\left(\\frac{x_1 + x_2}{2},\\; \\frac{y_1 + y_2}{2}\\right)', 'mc-dim'],
  ]));

  // 5. Статистика (1 чистый крупный столбец)
  const secStat = mkSection('stat', 'Статистика', () => mkLines([
    'S_{xx} = \\sum (x_i - \\bar x)^2',
    ['S_{xx} = \\sum x_i^2 - \\frac{(\\sum x_i)^2}{n} = \\sum x_i^2 - n\\bar x^2', 'mc-dim'],
    ['S_{xy} = \\sum (x_i - \\bar x)(y_i - \\bar y)', 'mc-gap'],
    ['S_{xy} = \\sum x_i y_i - \\frac{\\sum x_i\\sum y_i}{n} = \\sum x_i y_i - n\\bar x\\bar y', 'mc-dim'],
    ['s_x^2 = \\frac{S_{xx}}{n - 1}, \\qquad s_x = \\sqrt{\\frac{S_{xx}}{n - 1}}', 'mc-gap'],
    '\\operatorname{cov}(x,y) = s_{xy} = \\frac{S_{xy}}{n - 1}',
    ['\\sigma_x^2 = \\frac{S_{xx}}{N}, \\qquad \\sigma_{xy} = \\frac{S_{xy}}{N}', 'mc-dim'],
    ['r = \\frac{S_{xy}}{\\sqrt{S_{xx} S_{yy}}}', 'mc-gap'],
    'b_1 = \\frac{S_{xy}}{S_{xx}}, \\qquad b_0 = \\bar y - b_1\\bar x',
  ]));

  // 6. Графики (крупная сетка 2 колонки, ленивый рендер SVG)
  const secGraph = mkSection('graph', 'Графики', () => `
    <div class="mc-graphs">
      ${GRAPHS.map((g) => `
        <div class="mc-gcard">
          ${plotSVG(g.spec)}
          <div class="mc-glabel">${tex(g.label)}</div>
        </div>
      `).join('')}
    </div>
  `);

  panel.append(head, secId, secDeriv, secInteg, secGeom, secStat, secGraph);

  // --- Минималистичный счётчик XP справа внизу ---
  const xpBox = document.createElement('div');
  xpBox.id = 'mat-xp-box';

  const xpPop = document.createElement('div');
  xpPop.id = 'mat-xp-pop';

  const xpInputRow = document.createElement('div');
  xpInputRow.className = 'mc-xp-input-row';

  const xpInput = document.createElement('input');
  xpInput.id = 'mat-xp-input';
  xpInput.type = 'text';
  xpInput.inputMode = 'text';
  xpInput.enterKeyHint = 'done';
  xpInput.spellcheck = false;
  xpInput.placeholder = '+15, =44, /120';
  xpInput.autocomplete = 'off';

  const isTouchLike = () => !!(
    window.__matAndroidInk
    || (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches)
  );

  const mkXpBtn = (label, title, onClick, extraCls = '') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mc-xp-btn' + (extraCls ? ' ' + extraCls : '');
    b.textContent = label;
    if (title) b.title = title;
    b.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault(); // Не теряем фокус xpInput раньше click
    });
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    return b;
  };

  let xpDirty = false;
  let btnGoalEdit = null;
  function renderXp() {
    xpVal.textContent = String(xpCount);
    xpUnit.textContent = `/ ${xpGoal} XP`;
    if (btnGoalEdit) btnGoalEdit.textContent = `Цель: ${xpGoal}`;
    const frac = xpGoal > 0 ? Math.max(0, Math.min(1, xpCount / xpGoal)) : 0;
    xpFill.style.transform = `scaleX(${frac.toFixed(4)})`;
    xpFill.classList.toggle('mc-xp-done', xpCount >= xpGoal);
  }

  function setXp(val) {
    if (!Number.isFinite(val)) return;
    xpDirty = true;
    xpCount = clampXp(val);
    try { localStorage.setItem(XP_KEY, String(xpCount)); } catch {}
    try { window.MatNative?.onXpChanged?.(xpCount, xpGoal); } catch {}
    renderXp();
  }

  function setXpGoal(val) {
    if (!Number.isFinite(val) || val <= 0) return;
    xpDirty = true;
    xpGoal = clampXpGoal(val);
    try { localStorage.setItem(XP_GOAL_KEY, String(xpGoal)); } catch {}
    try { window.MatNative?.onXpChanged?.(xpCount, xpGoal); } catch {}
    renderXp();
  }

  let invalidShakeTid = 0;
  function flashXpInvalid() {
    xpInput.classList.remove('mc-xp-invalid');
    void xpInput.offsetWidth;
    xpInput.classList.add('mc-xp-invalid');
    clearTimeout(invalidShakeTid);
    invalidShakeTid = setTimeout(() => xpInput.classList.remove('mc-xp-invalid'), 320);
  }

  function applyInput(sign = 1) {
    const raw = xpInput.value.trim().replace(',', '.');
    if (!raw) return false;
    let applied = false;
    if (raw.startsWith('/')) {
      const rest = raw.slice(1).trim();
      const g = rest ? Number(rest) : NaN;
      if (Number.isFinite(g) && g > 0) {
        setXpGoal(g);
        applied = true;
      }
    } else if (raw.startsWith('=')) {
      const rest = raw.slice(1).trim();
      const v = rest ? Number(rest) : NaN;
      if (Number.isFinite(v)) {
        setXp(v);
        applied = true;
      }
    } else {
      const v = Number(raw);
      if (Number.isFinite(v)) {
        const delta = raw.startsWith('-') ? v : sign * Math.abs(v);
        setXp(xpCount + delta);
        applied = true;
      }
    }
    if (applied) {
      xpInput.value = '';
      xpInput.classList.remove('mc-xp-invalid');
      return true;
    }
    flashXpInvalid();
    return false;
  }

  let resetConfirmTid = 0;
  let resetArmed = false;
  let btnReset = null;
  function disarmReset() {
    clearTimeout(resetConfirmTid);
    resetConfirmTid = 0;
    resetArmed = false;
    if (btnReset) {
      btnReset.textContent = '↺ 0';
      btnReset.classList.remove('mc-xp-confirm');
    }
  }

  function positionXpPop() {
    xpPop.style.marginRight = '0px';
    if (!xpBox.classList.contains('mat-xp-open')) return;
    const drawBar = document.getElementById('mat-draw-bar');
    if (!drawBar || drawBar.closest('.mat-draw-hidden')) return;
    const br = drawBar.getBoundingClientRect();
    if (br.width <= 0 || br.height <= 0) return;
    const pr = xpPop.getBoundingClientRect();
    if (pr.width <= 0 || pr.height <= 0) return;
    const overlapX = pr.right > br.left - 6 && pr.left < br.right + 6;
    const overlapY = pr.bottom > br.top - 6 && pr.top < br.bottom + 6;
    if (overlapX && overlapY) {
      const needed = Math.ceil(pr.right - br.left + 8);
      const maxSafe = Math.max(0, Math.floor(pr.left - 8));
      const shift = Math.min(needed, maxSafe);
      if (shift > 0) xpPop.style.marginRight = `${shift}px`;
    }
  }

  function setXpOpen(open) {
    if (!open) disarmReset();
    xpBox.classList.toggle('mat-xp-open', open);
    if (open) positionXpPop();
  }

  const btnSub = mkXpBtn('−', 'Вычесть введённое число', () => { disarmReset(); applyInput(-1); });
  const btnAdd = mkXpBtn('+', 'Добавить введённое число', () => { disarmReset(); applyInput(1); });
  xpInputRow.append(xpInput, btnSub, btnAdd);

  xpInput.addEventListener('pointerdown', (e) => e.stopPropagation());
  xpInput.addEventListener('focus', () => {
    disarmReset();
    if (xpInput.value) {
      setTimeout(() => {
        if (document.activeElement === xpInput) {
          try {
            if (xpInput.value.startsWith('/')) xpInput.setSelectionRange(1, xpInput.value.length);
            else xpInput.select();
          } catch {}
        }
      }, 0);
    }
  });
  xpInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      disarmReset();
      const ok = applyInput(1);
      if (ok && isTouchLike()) xpInput.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      disarmReset();
      xpInput.value = '';
      setXpOpen(false);
      xpInput.blur();
    }
  });

  const xpQuick = document.createElement('div');
  xpQuick.className = 'mc-xp-quick';
  for (const d of [-5, -1, 5, 10]) {
    xpQuick.append(mkXpBtn(d > 0 ? `+${d}` : `${d}`, `${d > 0 ? 'Добавить' : 'Вычесть'} ${Math.abs(d)} XP`, () => { disarmReset(); setXp(xpCount + d); }));
  }

  const xpFoot = document.createElement('div');
  xpFoot.className = 'mc-xp-foot';
  btnGoalEdit = document.createElement('button');
  btnGoalEdit.type = 'button';
  btnGoalEdit.className = 'mc-xp-goal-btn';
  btnGoalEdit.title = 'Изменить цель XP (формат /N)';
  btnGoalEdit.addEventListener('pointerdown', (e) => { e.stopPropagation(); e.preventDefault(); });
  btnGoalEdit.addEventListener('click', (e) => {
    e.stopPropagation();
    disarmReset();
    xpInput.value = `/${xpGoal}`;
    xpInput.focus();
    try { xpInput.setSelectionRange(1, xpInput.value.length); } catch {}
  });
  btnReset = mkXpBtn('↺ 0', 'Обнулить счётчик (нажмите дважды)', () => {
    if (!resetArmed) {
      resetArmed = true;
      btnReset.textContent = 'Точно? 0';
      btnReset.classList.add('mc-xp-confirm');
      clearTimeout(resetConfirmTid);
      resetConfirmTid = setTimeout(disarmReset, 3000);
      return;
    }
    disarmReset();
    xpInput.value = '';
    setXp(0);
  }, 'mc-xp-reset');
  xpFoot.append(btnGoalEdit, btnReset);

  xpPop.append(xpInputRow, xpQuick, xpFoot);

  const xpPill = document.createElement('button');
  xpPill.id = 'mat-xp-pill';
  xpPill.type = 'button';
  xpPill.title = 'Счётчик XP (клик — добавить / вычесть / обнулить)';
  const xpTop = document.createElement('div');
  xpTop.className = 'mc-xp-top';
  const xpVal = document.createElement('span');
  xpVal.id = 'mat-xp-val';
  const xpUnit = document.createElement('span');
  xpUnit.id = 'mat-xp-unit';
  xpTop.append(xpVal, xpUnit);
  const xpTrack = document.createElement('div');
  xpTrack.className = 'mc-xp-track';
  const xpFill = document.createElement('div');
  xpFill.id = 'mat-xp-fill';
  xpTrack.append(xpFill);
  xpPill.append(xpTop, xpTrack);
  renderXp();

  xpPill.addEventListener('pointerdown', (e) => e.stopPropagation());
  xpPill.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = !xpBox.classList.contains('mat-xp-open');
    setXpOpen(open);
    if (open && !isTouchLike()) setTimeout(() => xpInput.focus(), 20);
    else if (!open) xpInput.blur();
  });

  document.addEventListener('pointerdown', (e) => {
    if (xpBox.classList.contains('mat-xp-open') && !xpBox.contains(e.target)) {
      setXpOpen(false);
      if (document.activeElement === xpInput) xpInput.blur();
    }
  }, true);

  addEventListener('pageshow', (e) => {
    if (e && e.persisted) {
      try {
        const sx = Number(localStorage.getItem(XP_KEY));
        if (Number.isFinite(sx)) xpCount = clampXp(sx);
        const sg = Number(localStorage.getItem(XP_GOAL_KEY));
        if (Number.isFinite(sg) && sg > 0) xpGoal = clampXpGoal(sg);
        renderXp();
      } catch {}
    }
  }, { passive: true });

  addEventListener('storage', (e) => {
    if (e.key === XP_KEY) {
      const v = Number(e.newValue);
      if (Number.isFinite(v)) { xpCount = clampXp(v); renderXp(); }
    } else if (e.key === XP_GOAL_KEY) {
      const g = Number(e.newValue);
      if (Number.isFinite(g) && g > 0) { xpGoal = clampXpGoal(g); renderXp(); }
    } else if (e.key === SCALE_KEY) {
      const s = Number(e.newValue);
      if (Number.isFinite(s)) applyScale(s, false);
    } else if (e.key === OPEN_KEY && e.newValue) {
      try {
        const next = JSON.parse(e.newValue);
        for (const k of Object.keys(secEls)) {
          if (typeof next[k] === 'boolean') {
            openState[k] = next[k];
            secEls[k].classList.toggle('mc-closed', !next[k]);
          }
        }
        renderOpenSections();
      } catch {}
    }
  });

  xpBox.append(xpPop, xpPill);
  ui.append(panel, xpBox);

  function getViewportDims() {
    const cw = document.documentElement.clientWidth || window.innerWidth || 1200;
    const ch = document.documentElement.clientHeight || window.innerHeight || 800;
    const vv = window.visualViewport;
    if (vv && vv.scale <= 1.05) {
      return { vw: Math.min(cw, vv.width || cw), vh: Math.min(ch, vv.height || ch) };
    }
    return { vw: cw, vh: ch };
  }

  let posRaf = 0;
  function scheduleApplyPos() {
    if (xpBox.classList.contains('mat-xp-open')) positionXpPop();
    if (collapsed || posRaf) return;
    posRaf = requestAnimationFrame(() => { posRaf = 0; applyPos(); });
  }

  function applyPos() {
    if (collapsed || !panel.isConnected) return;
    const { vw, vh } = getViewportDims();
    if (pos) {
      const minPanelW = Math.min(160, Math.max(120, vw - 12));
      const w = Math.min(panel.offsetWidth || 260, Math.max(minPanelW, vw - 12));
      const h = Math.min(panel.offsetHeight || 160, vh - 12);
      const bottomReserve = 62;
      const maxX = Math.max(6, Math.min(vw - minPanelW - 12, vw - Math.min(w, 220) - 12));
      const x = Math.max(6, Math.min(maxX, pos.x));
      const maxY = Math.max(6, vh - Math.min(h, 120) - bottomReserve);
      const y = Math.max(6, Math.min(maxY, pos.y));
      pos = { x, y };
      panel.style.left = `${x}px`;
      panel.style.top = `${y}px`;
      panel.style.maxHeight = `${Math.max(120, vh - y - bottomReserve)}px`;
      panel.style.maxWidth = `${Math.max(minPanelW, vw - x - 12)}px`;
    } else {
      panel.style.maxWidth = '';
    }
    const hasOpenSec = Object.values(openState).some(Boolean);
    let needsScrim = false;
    if (hasOpenSec) {
      const pr = panel.getBoundingClientRect();
      const contentEl = document.querySelector('#wrap #content, #wrap #questions, #wrap #stepsFrame, #wrap > div:not(#header):not(#topBarContainer)') || document.getElementById('wrap');
      if (contentEl) {
        const cr = contentEl.getBoundingClientRect();
        needsScrim = cr.width > 0 && pr.right > cr.left - 4 && pr.left < cr.right + 4 && pr.bottom > cr.top && pr.top < cr.bottom;
      } else {
        needsScrim = vw <= 1360;
      }
    }
    panel.classList.toggle('mc-scrim', needsScrim);

    const canScrollY = panel.scrollHeight > panel.clientHeight + 2;
    const canScrollX = panel.scrollWidth > panel.clientWidth + 2;
    panel.classList.toggle('mc-scrollable', canScrollY || canScrollX);
    panel.classList.toggle('mc-overflow-x', canScrollX);
  }

  let drag = null;
  head.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, input')) return;
    e.stopPropagation();
    e.preventDefault();
    pos = null;
    try { localStorage.removeItem(POS_KEY); } catch {}
    panel.style.left = '';
    panel.style.top = '';
    panel.style.maxHeight = '';
    panel.style.maxWidth = '';
    applyPos();
  });
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !e.isPrimary || drag || e.target.closest('button, input')) return;
    e.stopPropagation();
    e.preventDefault();
    const r = panel.getBoundingClientRect();
    drag = { pointerId: e.pointerId, dx: e.clientX - r.left, dy: e.clientY - r.top };
    try { head.setPointerCapture(e.pointerId); } catch {}
  });
  head.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.stopPropagation();
    pos = { x: e.clientX - drag.dx, y: e.clientY - drag.dy };
    applyPos();
  });
  const endDrag = (e) => {
    if (!drag) return;
    if (e && typeof e.pointerId === 'number' && e.pointerId !== drag.pointerId) return;
    e?.stopPropagation?.();
    const pid = drag.pointerId;
    drag = null;
    try { head.releasePointerCapture(pid); } catch {}
    if (pos) applyPos();
    try { localStorage.setItem(POS_KEY, JSON.stringify(pos)); } catch {}
  };
  head.addEventListener('pointerup', endDrag);
  head.addEventListener('pointercancel', endDrag);
  head.addEventListener('lostpointercapture', endDrag);
  window.addEventListener('blur', () => { if (drag) endDrag(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && drag) endDrag(); });

  let prevKeypadOpen = false;
  function syncTheme() {
    ui.dataset.theme = isDarkTheme() ? 'dark' : 'light';
    const kpOpen = document.documentElement.classList.contains('mat-keypad-open');
    if (kpOpen !== prevKeypadOpen) {
      if (kpOpen) setXpOpen(false);
      prevKeypadOpen = kpOpen;
      applyPos();
    }
  }

  function setCollapsed(next) {
    collapsed = !!next;
    if (collapsed && chunkRenderRaf) {
      cancelAnimationFrame(chunkRenderRaf);
      chunkRenderRaf = 0;
      chunkRenderQueue.length = 0;
    }
    try { localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0'); } catch {}
    ui.classList.toggle('mat-cheat-collapsed', collapsed);
    if (!collapsed) {
      renderOpenSections();
      applyPos();
    }
    window.__matCheat?.onChange?.();
  }

  addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyF') {
      e.preventDefault();
      setCollapsed(!collapsed);
      return;
    }
    if (e.key === 'Escape' && xpBox.classList.contains('mat-xp-open')) {
      e.preventDefault();
      e.stopPropagation();
      setXpOpen(false);
      if (document.activeElement === xpInput) xpInput.blur();
    }
  }, true);

  addEventListener('resize', scheduleApplyPos, { passive: true });
  window.visualViewport?.addEventListener('resize', scheduleApplyPos, { passive: true });

  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-darkreader-scheme'],
  });

  window.__matCheat = {
    isOpen: () => !collapsed,
    setOpen: (on) => { setCollapsed(!on); return !collapsed; },
    toggle: () => { setCollapsed(!collapsed); return !collapsed; },
    getXp: () => ({ count: xpCount, goal: xpGoal }),
    syncXpFromNative: (count, goal) => {
      if (xpDirty) return;
      if (Number.isFinite(count)) {
        xpCount = clampXp(count);
        try { localStorage.setItem(XP_KEY, String(xpCount)); } catch {}
      }
      if (Number.isFinite(goal) && goal > 0) {
        xpGoal = clampXpGoal(goal);
        try { localStorage.setItem(XP_GOAL_KEY, String(xpGoal)); } catch {}
      }
      renderXp();
    },
    onChange: null,
  };
  try { window.dispatchEvent(new CustomEvent('mat-cheat-ready')); } catch {}

  function mount() {
    if (!document.body) return;
    document.body.append(ui);
    syncTheme();
    if (!collapsed) renderOpenSections();
    applyPos();
    try {
      document.fonts?.ready?.then(() => {
        if (!collapsed && panel.isConnected) scheduleApplyPos();
      });
    } catch {}
  }
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });
})();
