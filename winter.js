'use strict';
// Зимняя атмосфера Google Antigravity (Тёмная + Светлая, 0% синевы):
//   1. Мощная многослойная 120 Гц метель на предрендеренных спрайтах (задний слой за стеклом + передний боке)
//      с живыми порывами ветра, видимая и в тёмной, и в светлой теме.
//   2. Пружинная хореография Framer Motion (WAAPI stagger-вход карточек + плавный рост XP-баров, без поломки position:fixed).
//   3. 120 Гц курсорный монохромный specular-блик по бордерам карточек (без forced reflow).
//   4. Умная DOM-страховка обфусцированных элементов MathAcademy (НИКАКИХ сетевых запросов / API).
(() => {
  if (window.__matWinterLoaded) return;
  if (!/(^|\.)mathacademy\.com$/.test(location.hostname)) return;
  window.__matWinterLoaded = true;

  const root = document.documentElement;
  const SKIP_SEL = '[data-mat-draw],[data-mat-cheat],[data-mat-calc],#mat-badge,#mat-winter-bg,#mat-winter-fg,mjx-container,.MathJax,.katex,.mq-math-mode,.mq-editable-field,svg,img,canvas,script,style,link,meta';

  const isWinter = () => root.classList.contains('mat-winter');
  const winterMode = () => root.getAttribute('data-mat-winter') === 'light' ? 'light' : 'dark';
  const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  function syncFocusMode() {
    const focus = /^\/(tasks|topics|exams|diagnostics|quizzes|lessons|reviews)\b/.test(location.pathname);
    root.classList.toggle('mat-winter-focus', focus);
  }

  // =========================================================================
  // 1. МОЩНАЯ 120 ГЦ МЕТЕЛЬ (ОФФСКРИН-СПРАЙТЫ ДЛЯ ТЁМНОЙ И СВЕТЛОЙ ТЕМЫ)
  // =========================================================================
  let bgCanvas = null, bgCtx = null;
  let fgCanvas = null, fgCtx = null;
  let rafId = 0;
  let bgFlakes = [];
  let fgFlakes = [];
  let sprites = null;
  let spriteTheme = null;

  // Рисуем 6-лучевую хрустальную снежинку на оффскрин-спрайт (100% монохром)
  function makeCrystalSprite(size, mode) {
    const c = document.createElement('canvas');
    const pad = 6;
    const dim = Math.ceil(size * 2 + pad * 2);
    c.width = dim;
    c.height = dim;
    const g = c.getContext('2d');
    const cx = dim / 2;
    const cy = dim / 2;

    if (mode === 'light') {
      // Мягкая серебристая тень-ореол, чтобы белая снежинка ярко читалась на светлом фоне
      const halo = g.createRadialGradient(cx, cy, size * 0.15, cx, cy, size + 3.5);
      halo.addColorStop(0, 'rgba(65, 65, 65, 0.24)');
      halo.addColorStop(0.65, 'rgba(95, 95, 95, 0.13)');
      halo.addColorStop(1, 'rgba(95, 95, 95, 0)');
      g.fillStyle = halo;
      g.beginPath();
      g.arc(cx, cy, size + 3.5, 0, Math.PI * 2);
      g.fill();
    } else {
      const glow = g.createRadialGradient(cx, cy, 0, cx, cy, size + 3);
      glow.addColorStop(0, 'rgba(255, 255, 255, 0.50)');
      glow.addColorStop(0.55, 'rgba(240, 240, 240, 0.16)');
      glow.addColorStop(1, 'rgba(255, 255, 255, 0)');
      g.fillStyle = glow;
      g.beginPath();
      g.arc(cx, cy, size + 3, 0, Math.PI * 2);
      g.fill();
    }

    g.save();
    g.translate(cx, cy);
    g.lineCap = 'round';
    for (let pass = 0; pass < (mode === 'light' ? 2 : 1); pass++) {
      g.strokeStyle = (mode === 'light' && pass === 0) ? 'rgba(72, 72, 72, 0.44)' : 'rgba(255, 255, 255, 0.96)';
      g.lineWidth = (mode === 'light' && pass === 0) ? Math.max(1.5, size * 0.28) : Math.max(0.85, size * 0.16);
      for (let i = 0; i < 6; i++) {
        const a = (i * Math.PI) / 3;
        const dx = Math.cos(a), dy = Math.sin(a);
        g.beginPath();
        g.moveTo(0, 0);
        g.lineTo(dx * size, dy * size);
        // Крошечные ответвления кристалла
        const bx = dx * size * 0.58, by = dy * size * 0.58;
        const br = size * 0.30;
        g.moveTo(bx, by);
        g.lineTo(bx + Math.cos(a + 0.65) * br, by + Math.sin(a + 0.65) * br);
        g.moveTo(bx, by);
        g.lineTo(bx + Math.cos(a - 0.65) * br, by + Math.sin(a - 0.65) * br);
        g.stroke();
      }
    }
    g.restore();
    return c;
  }

  // Рисуем мягкий снежный круг / боке-хлопье (100% монохром, дуал-тон для светлой темы)
  function makeFlakeSprite(radius, softness, mode) {
    const c = document.createElement('canvas');
    const dim = Math.ceil((radius + 4) * 2);
    c.width = dim;
    c.height = dim;
    const g = c.getContext('2d');
    const cx = dim / 2;
    const cy = dim / 2;

    if (mode === 'light') {
      // Мягкая пушистая серебристо-белая снежинка (без эффекта пустого пузырька)
      const gr = g.createRadialGradient(cx, cy, 0, cx, cy, radius + 2.5);
      gr.addColorStop(0, 'rgba(255, 255, 255, 0.96)');
      gr.addColorStop(0.38, 'rgba(205, 205, 205, 0.52)');
      gr.addColorStop(0.72, 'rgba(148, 148, 148, 0.22)');
      gr.addColorStop(1, 'rgba(130, 130, 130, 0)');
      g.fillStyle = gr;
      g.beginPath();
      g.arc(cx, cy, radius + 2.5, 0, Math.PI * 2);
      g.fill();
    } else {
      const gr = g.createRadialGradient(cx, cy, 0, cx, cy, radius + 2);
      gr.addColorStop(0, 'rgba(255, 255, 255, 0.96)');
      gr.addColorStop(softness, 'rgba(240, 240, 240, 0.45)');
      gr.addColorStop(1, 'rgba(255, 255, 255, 0)');
      g.fillStyle = gr;
      g.beginPath();
      g.arc(cx, cy, radius + 2, 0, Math.PI * 2);
      g.fill();
    }
    return c;
  }

  function ensureSprites() {
    const mode = winterMode();
    if (sprites && spriteTheme === mode) return;
    spriteTheme = mode;
    sprites = {
      dust: makeFlakeSprite(1.5, 0.4, mode),
      small: makeFlakeSprite(2.6, 0.5, mode),
      med: makeFlakeSprite(4.2, 0.55, mode),
      crystal: makeCrystalSprite(5.2, mode),
      bokeh: makeFlakeSprite(8.5, 0.35, mode),
    };
  }

  function spawnFlakes(w, h) {
    bgFlakes = [];
    fgFlakes = [];
    // Мощный многослойный снегопад с метелью
    const bgCount = Math.min(135, Math.max(85, Math.round((w * h) / 11500)));
    for (let i = 0; i < bgCount; i++) {
      const z = Math.random(); // 0 = далеко, 1 = близко
      const kind = z < 0.38 ? 'dust' : z < 0.72 ? 'small' : z < 0.90 ? 'med' : 'crystal';
      bgFlakes.push({
        x: Math.random() * (w + 160) - 80,
        y: Math.random() * h,
        kind,
        vy: 0.65 + z * 2.05,
        vx: -0.35 - z * 0.95, // диагональный ветер метели
        swayAmp: 0.25 + Math.random() * 0.65,
        swayFreq: 0.012 + Math.random() * 0.02,
        phase: Math.random() * Math.PI * 2,
        alpha: 0.34 + z * 0.58,
      });
    }

    // Передний слой крупных боке-хлопьев и снежинок (3D параллакс поверх стекла)
    const fgCount = Math.min(26, Math.max(14, Math.round((w * h) / 62000)));
    for (let i = 0; i < fgCount; i++) {
      const isCrystal = Math.random() > 0.58;
      fgFlakes.push({
        x: Math.random() * (w + 200) - 100,
        y: Math.random() * h,
        kind: isCrystal ? 'crystal' : 'bokeh',
        vy: 1.55 + Math.random() * 1.85,
        vx: -0.85 - Math.random() * 1.15,
        swayAmp: 0.55 + Math.random() * 0.85,
        swayFreq: 0.015 + Math.random() * 0.018,
        phase: Math.random() * Math.PI * 2,
        alpha: isCrystal ? (0.48 + Math.random() * 0.32) : (0.28 + Math.random() * 0.30),
      });
    }
  }

  function resizeCanvases() {
    if (!bgCanvas || !fgCanvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = window.innerWidth;
    const h = window.innerHeight;
    for (const [c, ctx] of [[bgCanvas, bgCtx], [fgCanvas, fgCtx]]) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    if (!bgFlakes.length) spawnFlakes(w, h);
  }

  function renderFrame(dt, tSec) {
    if (!bgCanvas || !fgCanvas) return;
    ensureSprites();
    const w = window.innerWidth;
    const h = window.innerHeight;

    // Живые порывы ветра метели (плавная волна с редкими усилениями)
    const gust = -0.65 - 0.85 * (0.5 + 0.5 * Math.sin(tSec * 0.32)) - 0.45 * Math.sin(tSec * 0.83 + 1.4);

    bgCtx.clearRect(0, 0, w, h);
    for (const f of bgFlakes) {
      f.phase += f.swayFreq * dt;
      f.y += f.vy * dt;
      f.x += (f.vx + gust * (f.kind === 'dust' ? 0.35 : 0.72) + Math.sin(f.phase) * f.swayAmp) * dt;
      if (f.y > h + 24) { f.y = -20; f.x = Math.random() * (w + 220) - 40; }
      if (f.x < -36) f.x = w + 28;
      else if (f.x > w + 48) f.x = -24;

      const sp = sprites[f.kind];
      bgCtx.globalAlpha = f.alpha;
      bgCtx.drawImage(sp, (f.x - sp.width * 0.5) | 0, (f.y - sp.height * 0.5) | 0);
    }
    bgCtx.globalAlpha = 1;

    fgCtx.clearRect(0, 0, w, h);
    for (const f of fgFlakes) {
      f.phase += f.swayFreq * dt;
      f.y += f.vy * dt;
      f.x += (f.vx + gust * 1.15 + Math.sin(f.phase) * f.swayAmp) * dt;
      if (f.y > h + 32) { f.y = -28; f.x = Math.random() * (w + 260) - 40; }
      if (f.x < -44) f.x = w + 34;
      else if (f.x > w + 56) f.x = -30;

      const sp = sprites[f.kind];
      fgCtx.globalAlpha = f.alpha;
      fgCtx.drawImage(sp, (f.x - sp.width * 0.5) | 0, (f.y - sp.height * 0.5) | 0);
    }
    fgCtx.globalAlpha = 1;
  }

  let lastTs = 0;
  function tick(ts) {
    if (!bgCanvas || !isWinter() || document.hidden) {
      rafId = 0;
      return;
    }
    const dt = lastTs ? Math.min(48, ts - lastTs) / 16.67 : 1;
    lastTs = ts;
    renderFrame(dt, ts * 0.001);
    rafId = requestAnimationFrame(tick);
  }

  function mountSnow() {
    if (!document.body) return;
    if (!bgCanvas) {
      bgCanvas = document.createElement('canvas');
      bgCanvas.id = 'mat-winter-bg';
      bgCanvas.className = 'notranslate';
      bgCanvas.setAttribute('aria-hidden', 'true');
      bgCanvas.setAttribute('data-mat-winter', '1');
      bgCtx = bgCanvas.getContext('2d');
      document.body.prepend(bgCanvas);

      fgCanvas = document.createElement('canvas');
      fgCanvas.id = 'mat-winter-fg';
      fgCanvas.className = 'notranslate';
      fgCanvas.setAttribute('aria-hidden', 'true');
      fgCanvas.setAttribute('data-mat-winter', '1');
      fgCtx = fgCanvas.getContext('2d');
      document.body.append(fgCanvas);

      resizeCanvases();
    }
    ensureSprites();
    if (reducedMotion()) {
      renderFrame(0, 0);
    } else if (!rafId && !document.hidden) {
      lastTs = 0;
      rafId = requestAnimationFrame(tick);
    }
  }

  function unmountSnow() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (bgCanvas) { bgCanvas.remove(); bgCanvas = null; bgCtx = null; }
    if (fgCanvas) { fgCanvas.remove(); fgCanvas = null; fgCtx = null; }
    bgFlakes = [];
    fgFlakes = [];
    sprites = null;
    spriteTheme = null;
  }

  // =========================================================================
  // 2. FRAMER MOTION SPRING-ХОРЕОГРАФИЯ (WAAPI STAGGER + 120 ГЦ SPOTLIGHT)
  // =========================================================================
  const animatedEls = new WeakSet();
  const spotlightEls = new WeakSet();
  let activeSpotEl = null;
  let activeSpotRect = null;
  let spotRaf = 0;
  let pendingX = 0, pendingY = 0;

  function attachSpotlight(el) {
    if (spotlightEls.has(el)) return;
    spotlightEls.add(el);
    el.setAttribute('data-mat-w-spot', '1');
    el.addEventListener('pointerenter', () => {
      activeSpotEl = el;
      activeSpotRect = el.getBoundingClientRect();
    }, { passive: true });
    el.addEventListener('pointerleave', () => {
      if (activeSpotEl === el) { activeSpotEl = null; activeSpotRect = null; }
    }, { passive: true });
  }

  window.addEventListener('pointermove', (e) => {
    if (!activeSpotEl || !activeSpotRect || !isWinter()) return;
    pendingX = e.clientX;
    pendingY = e.clientY;
    if (!spotRaf) {
      spotRaf = requestAnimationFrame(() => {
        spotRaf = 0;
        if (!activeSpotEl || !activeSpotRect) return;
        activeSpotEl.style.setProperty('--mx', `${(pendingX - activeSpotRect.left).toFixed(1)}px`);
        activeSpotEl.style.setProperty('--my', `${(pendingY - activeSpotRect.top).toFixed(1)}px`);
      });
    }
  }, { passive: true });

  window.addEventListener('scroll', () => { activeSpotRect = null; }, { passive: true });

  function runSpringChoreography() {
    if (!isWinter() || reducedMotion()) return;
    const easeSmooth = getComputedStyle(root).getPropertyValue('--mw-spring-smooth').trim()
      || 'cubic-bezier(0.22, 1, 0.36, 1)';

    // Карточки: плавный spring-вход со стаггером (сразу a.cancel() по финишу — НЕ ломает position:fixed!)
    const cards = document.querySelectorAll('.sidebarFrame, [id^="task-"], div.step, div.unit');
    let idx = 0;
    for (const el of cards) {
      attachSpotlight(el);
      if (animatedEls.has(el)) continue;
      animatedEls.add(el);
      const r = el.getBoundingClientRect();
      if (r.top > window.innerHeight + 120 || r.height === 0) continue;
      const delay = Math.min(idx * 42, 320);
      idx++;
      try {
        const a = el.animate(
          [
            { opacity: 0, transform: 'translateY(12px) scale(0.986)' },
            { opacity: 1, transform: 'none' },
          ],
          { duration: 480, delay, easing: easeSmooth, fill: 'backwards' }
        );
        a.onfinish = () => a.cancel();
      } catch {}
    }

    // Прогресс-бар СЕГОДНЯ: плавное пружинное заполнение по scaleX
    const dailyBar = document.querySelector('#dailyGoalProgressBarFrame > div');
    if (dailyBar && !animatedEls.has(dailyBar)) {
      animatedEls.add(dailyBar);
      try {
        const a = dailyBar.animate(
          [{ transform: 'scaleX(0.05)', opacity: 0.4 }, { transform: 'scaleX(1)', opacity: 1 }],
          { duration: 680, delay: 140, easing: easeSmooth, fill: 'backwards' }
        );
        a.onfinish = () => a.cancel();
      } catch {}
    }

    // Недельные столбики #day1..#day7: плавный рост снизу вверх
    const dayBars = document.querySelectorAll('#weeklyActivityFrame [id^="day"]');
    let di = 0;
    for (const bar of dayBars) {
      if (animatedEls.has(bar)) continue;
      animatedEls.add(bar);
      if (bar.offsetHeight <= 0) continue;
      try {
        const a = bar.animate(
          [{ transform: 'scaleY(0.05)', opacity: 0.3 }, { transform: 'scaleY(1)', opacity: 1 }],
          { duration: 620, delay: 180 + di * 55, easing: easeSmooth, fill: 'backwards' }
        );
        a.onfinish = () => a.cancel();
      } catch {}
      di++;
    }
  }

  // =========================================================================
  // 3. УМНАЯ DOM-СТРАХОВКА ОБФУСЦИРОВАННЫХ ЭЛЕМЕНТОВ MATHACADEMY (0% API)
  // =========================================================================
  function parseRgb(str) {
    if (!str || str === 'transparent' || str === 'rgba(0, 0, 0, 0)') return null;
    const m = str.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
    if (!m) return null;
    const a = m[4] == null ? 1 : parseFloat(m[4]);
    if (a < 0.05) return null;
    return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), a];
  }

  const tagged = new Set();

  function tagEl(el, attr, val) {
    if (el.getAttribute(attr) !== val) {
      el.setAttribute(attr, val);
      tagged.add(el);
    }
  }

  function clearTags() {
    for (const el of tagged) {
      el.removeAttribute('data-mat-w');
      el.removeAttribute('data-mat-w-ink');
      el.removeAttribute('data-mat-w-bd');
      el.removeAttribute('data-mat-w-m');
    }
    tagged.clear();
  }

  function scanSurfaces() {
    if (!isWinter() || !document.body) return;
    syncFocusMode();

    // 3a. Топбар, аватар, активная вкладка
    const firstBody = [...document.body.children].find(
      (el) => el.tagName === 'DIV' && el.id !== 'wrap' && !el.matches(SKIP_SEL)
    );
    if (firstBody) {
      const cs = getComputedStyle(firstBody);
      if (cs.position === 'fixed' && parseFloat(cs.height) <= 90) {
        tagEl(firstBody, 'data-mat-w', 'topbar-bg');
      }
    }

    const topBar = document.querySelector('#wrap > div:first-child');
    if (topBar) {
      for (const a of topBar.querySelectorAll('a:not(.coursesMenu-courseLink)')) {
        const cs = getComputedStyle(a);
        if (parseFloat(cs.borderBottomWidth) >= 1.5) {
          tagEl(a, 'data-mat-w', 'nav-active');
        }
      }
      for (const d of topBar.querySelectorAll('div')) {
        if (d.id === 'userMenu' || d.id === 'coursesMenu' || d.childElementCount > 0) continue;
        const r = d.getBoundingClientRect();
        if (r.width >= 28 && r.width <= 48 && Math.abs(r.width - r.height) <= 4 && d.textContent.trim().length <= 3) {
          tagEl(d, 'data-mat-w', 'avatar');
        }
      }
    }

    // 3b. Сетка недельного графика и дата завершения курса (убираем синий inline от colors.js)
    const estSpan = document.querySelector('#estimatedCompletion span');
    if (estSpan && estSpan.style.color) {
      estSpan.style.removeProperty('color');
    }

    const weekly = document.getElementById('weeklyActivityFrame');
    if (weekly) {
      for (const d of weekly.querySelectorAll('div')) {
        if (d.id && /^day\d+$/.test(d.id)) continue;
        const r = d.getBoundingClientRect();
        if (r.width > 120 && r.height >= 1 && r.height <= 3 && d.childElementCount === 0) {
          tagEl(d, 'data-mat-w', 'gridline');
        }
      }
    }

    // 3c. Строка самого пользователя в таблице лиги
    const lbTable = document.getElementById('leaderboardTableFrame');
    if (lbTable) {
      for (const tr of lbTable.querySelectorAll('tr')) {
        if (tr.dataset.matW === 'lb-self') continue;
        const bg = parseRgb(getComputedStyle(tr).backgroundColor);
        if (bg && (bg[0] > 180 || bg[1] > 180 || bg[2] > 180)) {
          tagEl(tr, 'data-mat-w', 'lb-self');
        }
      }
    }

    // 3d. Заголовки дат над завершёнными задачами
    const rightCols = document.querySelectorAll('#content > div > div:last-child > div:not([id^="task-"])');
    for (const d of rightCols) {
      if (d.closest('.sidebarFrame')) continue;
      if (d.childElementCount === 0 && d.textContent.trim().length > 2 && d.textContent.trim().length < 40) {
        tagEl(d, 'data-mat-w', 'date-header');
      }
    }

    // 3e. Обход элементов внутри #wrap: нейтральные светлые фоны / тёмный или синий текст → чистый монохром
    const wrap = document.getElementById('wrap');
    if (!wrap) return;
    const all = wrap.querySelectorAll('div, section, article, aside, table, td, th, tr, span, p, li, h1, h2, h3, h4, label, blockquote');
    for (const el of all) {
      if (el.closest(SKIP_SEL)) continue;
      if (el.matches('#dailyGoalProgressBarFrame, #dailyGoalProgressBarFrame > div, [id^="day"], .button, a.button, .leagueLevelColorFrame, .leagueLevelColorFrame *, .sidebarFrame div.course')) continue;

      const cs = getComputedStyle(el);

      if (!el.hasAttribute('data-mat-w') && !el.hasAttribute('data-mat-w-m')) {
        const bg = parseRgb(cs.backgroundColor);
        if (bg) {
          const [r, g, b] = bg;
          const max = Math.max(r, g, b);
          const min = Math.min(r, g, b);
          const sat = max ? (max - min) / max : 0;
          const luma = 0.299 * r + 0.587 * g + 0.114 * b;

          // Распознаём 6-ступенчатые синие полоски/квадратики прогресса MathAcademy и маппим в чистый монохром
          const isMasteryCell = (el.tagName === 'TD' && el.childElementCount === 0 && el.textContent.trim() === '')
            || (el.tagName === 'DIV' && el.childElementCount === 0 && el.textContent.trim() === '' && el.offsetHeight <= 24 && el.offsetWidth > 0);
          if (isMasteryCell && b > r + 18 && b >= 140) {
            const lvl = b <= 195 && r < 45 ? '6'
              : r < 45 ? '5'
              : r < 98 ? '4'
              : r < 142 ? '3'
              : r < 188 ? '2'
              : '1';
            tagEl(el, 'data-mat-w-m', lvl);
            const barWrap = el.closest('div.unitProgressBarFrame');
            if (barWrap && !barWrap.hasAttribute('data-mat-w')) {
              tagEl(barWrap, 'data-mat-w', 'prog-bar');
            }
          } else if (isMasteryCell && luma > 235 && sat < 0.08 && (el.closest('div.unitProgressBarFrame') || el.closest('[data-mat-w="prog-bar"]') || el.offsetWidth <= 24)) {
            tagEl(el, 'data-mat-w-m', '0');
          } else if (luma > 215 && sat < 0.14) {
            const rect = el.getBoundingClientRect();
            const isSmallCell = rect.width <= 32 && rect.height <= 32 && el.childElementCount === 0;
            const hasBd = parseFloat(cs.borderTopWidth) > 0 || parseFloat(cs.borderLeftWidth) > 0;
            if (!isSmallCell && rect.width >= 180 && rect.height >= 40 && hasBd) {
              tagEl(el, 'data-mat-w', 'card');
            } else if (!el.matches('.sidebarFrame, [id^="task-"], .step, .question, .unit')) {
              tagEl(el, 'data-mat-w', 'subtle');
            }
          } else if (luma > 200 && b > r + 15) {
            // Светло-голубые ячейки/плашки MathAcademy → чистый монохромный tint
            tagEl(el, 'data-mat-w', 'tint');
          }
        }
      }

      if (!el.hasAttribute('data-mat-w-bd')) {
        const bdTop = parseRgb(cs.borderTopColor);
        if (bdTop && parseFloat(cs.borderTopWidth) > 0) {
          const [r, g, b] = bdTop;
          if (r > 185 && g > 185 && b > 185 && Math.abs(r - b) < 24) {
            tagEl(el, 'data-mat-w-bd', '1');
          }
        }
      }

      if (!el.hasAttribute('data-mat-w-ink') && !el.classList.contains('mat-keep')) {
        const col = parseRgb(cs.color);
        if (col) {
          const [r, g, b] = col;
          const max = Math.max(r, g, b);
          const min = Math.min(r, g, b);
          const luma = 0.299 * r + 0.587 * g + 0.114 * b;

          if (r < 60 && g < 55 && b > 55 && b < 120) {
            tagEl(el, 'data-mat-w-ink', 'heading');
          } else if (g > 90 && r < 45 && b < 65) {
            tagEl(el, 'data-mat-w-ink', 'green');
          } else if (r > 130 && g < 55 && b < 65) {
            tagEl(el, 'data-mat-w-ink', 'red');
          } else if (b > 150 && r < 45 && g > 70 && g < 160) {
            tagEl(el, 'data-mat-w-ink', 'accent');
          } else if (max - min < 22) {
            if (luma < 95) tagEl(el, 'data-mat-w-ink', 'body');
            else if (luma < 155) tagEl(el, 'data-mat-w-ink', 'muted');
            else if (luma < 185) tagEl(el, 'data-mat-w-ink', 'subtle');
          }
        }
      }
    }

    runSpringChoreography();
  }

  let scanTimer = 0;
  function scheduleScan(delay = 80) {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scanSurfaces, delay);
  }

  let lastMode = null;
  function syncTheme() {
    if (isWinter()) {
      const m = winterMode();
      if (m !== lastMode) {
        lastMode = m;
        sprites = null;
        spriteTheme = null;
      }
      mountSnow();
      scheduleScan(20);
    } else {
      lastMode = null;
      unmountSnow();
      clearTags();
    }
  }

  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'attributes' && m.target === root) {
        syncTheme();
        return;
      }
    }
    if (isWinter()) scheduleScan(120);
  }).observe(root, {
    attributes: true,
    attributeFilter: ['class', 'data-mat-winter'],
    childList: true,
    subtree: true,
  });

  window.addEventListener('resize', () => {
    activeSpotRect = null;
    if (bgCanvas) {
      resizeCanvases();
      if (reducedMotion()) renderFrame(0, 0);
    }
  }, { passive: true });

  document.addEventListener('visibilitychange', () => {
    if (!isWinter()) return;
    if (!document.hidden && !reducedMotion() && !rafId && bgCanvas) {
      lastTs = 0;
      rafId = requestAnimationFrame(tick);
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', syncTheme, { once: true });
  } else {
    syncTheme();
  }
})();
