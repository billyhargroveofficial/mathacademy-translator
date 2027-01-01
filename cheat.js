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

  let collapsed = false;
  let openState = { id: false, deriv: false, integ: true, geom: false, stat: false, graph: false };
  let scale = 1.0;
  let pos = null;
  let xpCount = 0;
  let xpGoal = 120;

  try {
    const savedCol = localStorage.getItem(COLLAPSE_KEY);
    if (savedCol === '1' || savedCol === '0') collapsed = savedCol === '1';
    else if (window.innerWidth < 900) collapsed = true;
  } catch {}
  try {
    const savedScale = Number(localStorage.getItem(SCALE_KEY));
    if (Number.isFinite(savedScale) && savedScale >= 0.7 && savedScale <= 2.2) scale = savedScale;
  } catch {}
  try {
    const savedXp = Number(localStorage.getItem(XP_KEY));
    if (Number.isFinite(savedXp)) xpCount = Math.round(savedXp);
    const savedGoal = Number(localStorage.getItem(XP_GOAL_KEY));
    if (Number.isFinite(savedGoal) && savedGoal > 0) xpGoal = Math.round(savedGoal);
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
      const steps = 120;
      const ySpan = yMax - yMin;
      let d = '';
      let prevY = null;
      let penDown = false;
      for (let i = 0; i <= steps; i++) {
        const x = xMin + (i / steps) * (xMax - xMin);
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
      label: 'e^x,\\,a^x',
      spec: { fn: Math.exp, altFn: (x) => Math.exp(-x), xMin: -2.5, xMax: 2.3, yMin: -0.6, yMax: 6.2, ticks: [[0, 1, '1', 3, 2]] },
    },
    {
      label: '\\ln x',
      spec: { fn: (x) => (x > 0.02 ? Math.log(x) : NaN), xMin: -0.7, xMax: 5.0, yMin: -2.8, yMax: 2.2, ticks: [[1, 0, '1', 1, 7]] },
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
  gripEl.title = 'Перетащить шпаргалку';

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
  ]) {
    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
  }
  applyScale(scale, false);

  head.append(gripEl, scaleWrap);

  const secEls = {};
  const secBuilders = {};
  const secRendered = new Set();
  let katexLoading = false;

  function renderSectionNow(key) {
    if (secRendered.has(key)) return;
    const sec = secEls[key];
    const builder = secBuilders[key];
    if (!sec || !builder) return;
    const body = sec.querySelector('.mc-sec-body');
    if (!body) return;
    body.innerHTML = builder();
    secRendered.add(key);
  }

  function renderOpenSections() {
    if (collapsed) return;
    const needKeys = Object.keys(secEls).filter((k) => openState[k] && !secRendered.has(k));
    if (!needKeys.length) return;
    if (!globalThis.katex && typeof window.__matEnsureKatex === 'function') {
      if (katexLoading) return;
      katexLoading = true;
      window.__matEnsureKatex()
        .catch(() => {})
        .finally(() => {
          katexLoading = false;
          renderOpenSections();
        });
      return;
    }
    for (const k of needKeys) renderSectionNow(k);
    if (typeof applyPos === 'function') applyPos();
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
  xpInput.inputMode = window.__matAndroidInk ? 'text' : 'numeric';
  xpInput.placeholder = '+15, -5, =44';
  xpInput.autocomplete = 'off';

  const mkXpBtn = (label, title, onClick, extraCls = '') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mc-xp-btn' + (extraCls ? ' ' + extraCls : '');
    b.textContent = label;
    if (title) b.title = title;
    b.addEventListener('pointerdown', (e) => e.stopPropagation());
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    return b;
  };

  function renderXp() {
    xpVal.textContent = String(xpCount);
    xpUnit.textContent = `/ ${xpGoal} XP`;
    const pct = xpGoal > 0 ? Math.max(0, Math.min(100, (xpCount / xpGoal) * 100)) : 0;
    xpFill.style.width = `${pct.toFixed(1)}%`;
    xpFill.classList.toggle('mc-xp-done', xpCount >= xpGoal);
  }

  function setXp(val) {
    xpCount = Math.round(val);
    try { localStorage.setItem(XP_KEY, String(xpCount)); } catch {}
    try { window.MatNative?.onXpChanged?.(xpCount, xpGoal); } catch {}
    renderXp();
  }

  function setXpGoal(val) {
    if (!Number.isFinite(val) || val <= 0) return;
    xpGoal = Math.round(val);
    try { localStorage.setItem(XP_GOAL_KEY, String(xpGoal)); } catch {}
    try { window.MatNative?.onXpChanged?.(xpCount, xpGoal); } catch {}
    renderXp();
  }

  function applyInput(sign = 1) {
    const raw = xpInput.value.trim().replace(',', '.');
    if (!raw) return;
    if (raw.startsWith('/')) {
      const g = Number(raw.slice(1).trim());
      if (Number.isFinite(g) && g > 0) setXpGoal(g);
    } else if (raw.startsWith('=')) {
      const v = Number(raw.slice(1).trim());
      if (Number.isFinite(v)) setXp(v);
    } else {
      const v = Number(raw);
      if (Number.isFinite(v)) setXp(xpCount + (raw.startsWith('-') || raw.startsWith('+') ? v : sign * v));
    }
    xpInput.value = '';
  }

  const btnSub = mkXpBtn('−', 'Вычесть введённое число', () => applyInput(-1));
  const btnAdd = mkXpBtn('+', 'Добавить введённое число', () => applyInput(1));
  xpInputRow.append(xpInput, btnSub, btnAdd);

  xpInput.addEventListener('pointerdown', (e) => e.stopPropagation());
  xpInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      applyInput(1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      xpBox.classList.remove('mat-xp-open');
      xpInput.blur();
    }
  });

  const xpQuick = document.createElement('div');
  xpQuick.className = 'mc-xp-quick';
  for (const d of [-5, -1, 5, 10]) {
    xpQuick.append(mkXpBtn(d > 0 ? `+${d}` : `${d}`, `${d > 0 ? 'Добавить' : 'Вычесть'} ${Math.abs(d)} XP`, () => setXp(xpCount + d)));
  }

  const xpFoot = document.createElement('div');
  xpFoot.className = 'mc-xp-foot';
  const xpHint = document.createElement('span');
  xpHint.className = 'mc-xp-hint';
  xpHint.textContent = '=N · /цель';
  const btnReset = mkXpBtn('↺ 0', 'Обнулить счётчик', () => setXp(0), 'mc-xp-reset');
  xpFoot.append(xpHint, btnReset);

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
    const open = xpBox.classList.toggle('mat-xp-open');
    if (open && !window.__matAndroidInk) setTimeout(() => xpInput.focus(), 20);
  });

  document.addEventListener('pointerdown', (e) => {
    if (xpBox.classList.contains('mat-xp-open') && !xpBox.contains(e.target)) {
      xpBox.classList.remove('mat-xp-open');
    }
  }, true);

  addEventListener('storage', (e) => {
    if (e.key === XP_KEY) {
      const v = Number(e.newValue);
      if (Number.isFinite(v)) { xpCount = Math.round(v); renderXp(); }
    } else if (e.key === XP_GOAL_KEY) {
      const g = Number(e.newValue);
      if (Number.isFinite(g) && g > 0) { xpGoal = Math.round(g); renderXp(); }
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

  function applyPos() {
    if (!pos) return;
    const { vw, vh } = getViewportDims();
    const w = Math.min(panel.offsetWidth || 260, vw - 12);
    const h = Math.min(panel.offsetHeight || 160, vh - 12);
    const bottomReserve = 62;
    const x = Math.max(6, Math.min(vw - w - 6, pos.x));
    const maxY = Math.max(6, vh - Math.min(h, 120) - bottomReserve);
    const y = Math.max(6, Math.min(maxY, pos.y));
    panel.style.left = `${x}px`;
    panel.style.top = `${y}px`;
    panel.style.maxHeight = `${Math.max(120, vh - y - bottomReserve)}px`;
  }

  let drag = null;
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button, input')) return;
    e.stopPropagation();
    e.preventDefault();
    const r = panel.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    head.setPointerCapture(e.pointerId);
  });
  head.addEventListener('pointermove', (e) => {
    if (!drag) return;
    e.stopPropagation();
    pos = { x: e.clientX - drag.dx, y: e.clientY - drag.dy };
    applyPos();
  });
  const endDrag = (e) => {
    if (!drag) return;
    e.stopPropagation();
    drag = null;
    try { localStorage.setItem(POS_KEY, JSON.stringify(pos)); } catch {}
  };
  head.addEventListener('pointerup', endDrag);
  head.addEventListener('pointercancel', endDrag);
  head.addEventListener('lostpointercapture', endDrag);

  let prevKeypadOpen = false;
  function syncTheme() {
    ui.dataset.theme = isDarkTheme() ? 'dark' : 'light';
    const kpOpen = document.documentElement.classList.contains('mat-keypad-open');
    if (kpOpen && !prevKeypadOpen) {
      xpBox.classList.remove('mat-xp-open');
    }
    prevKeypadOpen = kpOpen;
  }

  function setCollapsed(next) {
    collapsed = !!next;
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
    }
  }, true);

  addEventListener('resize', applyPos, { passive: true });
  window.visualViewport?.addEventListener('resize', applyPos, { passive: true });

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
      if (Number.isFinite(count)) {
        xpCount = Math.round(count);
        try { localStorage.setItem(XP_KEY, String(xpCount)); } catch {}
      }
      if (Number.isFinite(goal) && goal > 0) {
        xpGoal = Math.round(goal);
        try { localStorage.setItem(XP_GOAL_KEY, String(xpGoal)); } catch {}
      }
      renderXp();
    },
    onChange: null,
  };

  function mount() {
    if (!document.body) return;
    document.body.append(ui);
    syncTheme();
    if (!collapsed) renderOpenSections();
    applyPos();
  }
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });
})();
