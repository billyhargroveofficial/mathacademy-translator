'use strict';
// Зимняя атмосфера Google Antigravity (Тёмная + Светлая, 100% монохром R=G=B, 0% синевы):
//   1. 120 Гц многослойная метель на Retina-спрайтах (3 вида хрустальных снежинок с 3D-вращением и мерцанием,
//      живые порывы ветра, воздушный передний боке — без |0 джиттера и без forced reflow).
//   2. Процедурная текстура замерзания в углах карточек по дуге 20px (перистый иней + морозная дымка + микро-искры).
//   3. Пружинная хореография Framer Motion (WAAPI stagger + плавный рост XP-баров) и 120 Гц курсорный блик.
//   4. Двухфазная (read -> write) DOM-страховка с универсальным HSL-фильтром синевы и динамической синхронизацией уроков/квизов.
//   НИКАКИХ сетевых запросов (fetch/XHR) — 100% безопасно.
(() => {
  if (window.__matWinterLoaded) return;
  if (!/(^|\.)mathacademy\.com$/.test(location.hostname)) return;
  window.__matWinterLoaded = true;

  const root = document.documentElement;
  const SKIP_SEL = '[data-mat-draw],[data-mat-cheat],[data-mat-calc],[data-mat-gem],#mat-badge,#mat-winter-scene,#mat-winter-bg,#mat-winter-fg,mjx-container,.MathJax,.katex,.mq-math-mode,.mq-editable-field,.calcw,.CtxtMenu_Menu,.CtxtMenu_Info,svg,img,canvas,script,style,link,meta';

  const isWinter = () => root.classList.contains('mat-winter');
  const winterMode = () => root.getAttribute('data-mat-winter') === 'light' ? 'light' : 'dark';
  const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  function syncFocusMode() {
    const p = location.pathname;
    const focus = /^\/(tasks|topics|exams|diagnostics|quizzes|lessons|reviews)\b/.test(p);
    const progress = !focus && /\/progress\b/.test(p);
    if (root.classList.contains('mat-winter-focus') !== focus) {
      root.classList.toggle('mat-winter-focus', focus);
    }
    const sc = focus ? 'focus' : progress ? 'progress' : 'learn';
    if (root.getAttribute('data-mat-w-scene') !== sc) {
      root.setAttribute('data-mat-w-scene', sc);
    }
  }

  // =========================================================================
  // 1. ПРОЦЕДУРНАЯ ТЕКСТУРА ЗАМЕРЗАНИЯ ПО ДУГЕ 20px УГЛОВ (0% СИНЕВЫ)
  // =========================================================================
  let frostMode = null;

  function makeCornerFrostUrl(w, h, corner, mode) {
    const dpr = 2;
    const c = document.createElement('canvas');
    c.width = w * dpr;
    c.height = h * dpr;
    const g = c.getContext('2d');
    g.scale(dpr, dpr);

    const isTR = corner === 'tr';
    const rad = 20;
    const ox = isTR ? w : 0;
    const oy = isTR ? 0 : h;
    const maxR = Math.hypot(w, h) * 0.92;
    const dark = mode === 'dark';

    let seed = (isTR ? 13379 : 91841) + (dark ? 7 : 103);
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    // Клип по реальному скруглению 20px угла
    g.save();
    g.beginPath();
    if (isTR) {
      g.moveTo(0, 0);
      g.lineTo(w - rad, 0);
      g.arcTo(w, 0, w, rad, rad);
      g.lineTo(w, h);
      g.lineTo(0, h);
    } else {
      g.moveTo(0, 0);
      g.lineTo(w, 0);
      g.lineTo(w, h);
      g.lineTo(rad, h);
      g.arcTo(0, h, 0, h - rad, rad);
    }
    g.closePath();
    g.clip();

    // 1. Многослойная морозная дымка из угла + мягкие облачка заморозки
    const fog = g.createRadialGradient(ox, oy, 2, ox, oy, maxR * 0.86);
    if (dark) {
      fog.addColorStop(0, 'rgba(255, 255, 255, 0.16)');
      fog.addColorStop(0.24, 'rgba(245, 245, 245, 0.085)');
      fog.addColorStop(0.56, 'rgba(230, 230, 230, 0.028)');
      fog.addColorStop(0.84, 'rgba(220, 220, 220, 0.006)');
      fog.addColorStop(1, 'rgba(255, 255, 255, 0)');
    } else {
      fog.addColorStop(0, 'rgba(132, 132, 132, 0.22)');
      fog.addColorStop(0.26, 'rgba(154, 154, 154, 0.115)');
      fog.addColorStop(0.58, 'rgba(176, 176, 176, 0.04)');
      fog.addColorStop(0.84, 'rgba(195, 195, 195, 0.009)');
      fog.addColorStop(1, 'rgba(200, 200, 200, 0)');
    }
    g.fillStyle = fog;
    g.fillRect(0, 0, w, h);

    for (let i = 0; i < 6; i++) {
      const a = isTR ? (Math.PI * 0.54 + rnd() * Math.PI * 0.42) : (-Math.PI * 0.46 + rnd() * Math.PI * 0.42);
      const dist = (0.12 + rnd() * 0.42) * maxR;
      const cx = ox + Math.cos(a) * dist;
      const cy = oy + Math.sin(a) * dist;
      const pr = 26 + rnd() * 48;
      const patch = g.createRadialGradient(cx, cy, 0, cx, cy, pr);
      const op = dark ? (0.032 + rnd() * 0.035) : (0.042 + rnd() * 0.048);
      patch.addColorStop(0, dark ? `rgba(255,255,255,${op.toFixed(3)})` : `rgba(140,140,140,${op.toFixed(3)})`);
      patch.addColorStop(1, 'rgba(160,160,160,0)');
      g.fillStyle = patch;
      g.beginPath();
      g.arc(cx, cy, pr, 0, Math.PI * 2);
      g.fill();
    }

    // 2. Хрустальная ледяная кромка вдоль дуги угла
    g.save();
    g.beginPath();
    if (isTR) {
      g.moveTo(w * 0.34, 0.75);
      g.lineTo(w - rad, 0.75);
      g.arcTo(w - 0.75, 0.75, w - 0.75, rad, rad - 0.75);
      g.lineTo(w - 0.75, h * 0.66);
    } else {
      g.moveTo(0.75, h * 0.36);
      g.lineTo(0.75, h - rad);
      g.arcTo(0.75, h - 0.75, rad, h - 0.75, rad - 0.75);
      g.lineTo(w * 0.62, h - 0.75);
    }
    const rimGrad = g.createRadialGradient(ox, oy, 2, ox, oy, maxR * 0.68);
    if (dark) {
      rimGrad.addColorStop(0, 'rgba(255, 255, 255, 0.44)');
      rimGrad.addColorStop(0.5, 'rgba(235, 235, 235, 0.15)');
      rimGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
    } else {
      rimGrad.addColorStop(0, 'rgba(62, 62, 62, 0.34)');
      rimGrad.addColorStop(0.48, 'rgba(105, 105, 105, 0.13)');
      rimGrad.addColorStop(1, 'rgba(140, 140, 140, 0)');
    }
    g.strokeStyle = rimGrad;
    g.lineWidth = 1.55;
    g.stroke();
    g.restore();

    // 3. Перистые дендриты инея (изогнутая ось + ритмичные иголки ёлочкой)
    function strokeSpine(x0, y0, x1, y1, lw, alpha) {
      g.lineCap = 'round';
      if (dark) {
        g.strokeStyle = `rgba(255, 255, 255, ${(alpha * 0.28).toFixed(3)})`;
        g.lineWidth = lw + 1.05;
        g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
        g.strokeStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
        g.lineWidth = lw;
        g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
      } else {
        g.strokeStyle = `rgba(255, 255, 255, ${(alpha * 0.90).toFixed(3)})`;
        g.lineWidth = lw + 0.45;
        g.beginPath(); g.moveTo(x0 + 0.55, y0 + 0.65); g.lineTo(x1 + 0.55, y1 + 0.65); g.stroke();
        g.strokeStyle = `rgba(56, 56, 56, ${alpha.toFixed(3)})`;
        g.lineWidth = lw;
        g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
      }
    }

    function drawHoarfrostPlume(x0, y0, angle, len, alpha, curvature, canSubBranch) {
      const segs = Math.max(5, Math.min(11, Math.round(len / 5.2)));
      let cx = x0, cy = y0, curAng = angle;
      const step = len / segs;
      for (let i = 0; i < segs; i++) {
        const t = i / segs;
        const tNext = (i + 1) / segs;
        const nx = cx + Math.cos(curAng) * step;
        const ny = cy + Math.sin(curAng) * step;
        const segAlpha = alpha * (1 - t * 0.62);
        const lw = Math.max(0.38, (1.02 - t * 0.60) * (canSubBranch ? 1 : 0.72));
        strokeSpine(cx, cy, nx, ny, lw, segAlpha);

        if (i >= 1) {
          const env = Math.sin(Math.min(1, tNext) * Math.PI * 0.88);
          const barbBase = len * (0.24 + rnd() * 0.14) * env;
          for (const side of [-1, 1]) {
            if (rnd() < 0.12) continue;
            const bAng = curAng + side * (0.62 + rnd() * 0.24);
            const bLen = barbBase * (0.76 + rnd() * 0.48);
            if (bLen < 2.4) continue;
            const bx1 = nx + Math.cos(bAng) * bLen;
            const by1 = ny + Math.sin(bAng) * bLen;
            strokeSpine(nx, ny, bx1, by1, Math.max(0.32, lw * 0.66), segAlpha * 0.82);

            if (canSubBranch && bLen > 8.5) {
              const mx = nx + (bx1 - nx) * 0.52;
              const my = ny + (by1 - ny) * 0.52;
              const tLen = bLen * 0.42;
              for (const s2 of [-1, 1]) {
                const a2 = bAng + s2 * 0.68;
                strokeSpine(mx, my, mx + Math.cos(a2) * tLen, my + Math.sin(a2) * tLen, 0.34, segAlpha * 0.52);
              }
            }
          }
        }
        cx = nx;
        cy = ny;
        curAng += curvature;
      }
    }

    function pointOnCornerPerimeter(u) {
      const spanX = w * (isTR ? 0.64 : 0.56);
      const spanY = h * (isTR ? 0.64 : 0.54);
      if (isTR) {
        if (u < 0.38) {
          const k = u / 0.38;
          return { x: w - spanX + k * (spanX - rad), y: 0.5, normal: Math.PI * 0.5 };
        }
        if (u <= 0.62) {
          const theta = -Math.PI * 0.5 + ((u - 0.38) / 0.24) * (Math.PI * 0.5);
          return { x: (w - rad) + Math.cos(theta) * (rad - 0.5), y: rad + Math.sin(theta) * (rad - 0.5), normal: theta + Math.PI };
        }
        const k = (u - 0.62) / 0.38;
        return { x: w - 0.5, y: rad + k * (spanY - rad), normal: Math.PI };
      } else {
        if (u < 0.38) {
          const k = u / 0.38;
          return { x: 0.5, y: h - spanY + k * (spanY - rad), normal: 0 };
        }
        if (u <= 0.62) {
          const theta = Math.PI - ((u - 0.38) / 0.24) * (Math.PI * 0.5);
          return { x: rad + Math.cos(theta) * (rad - 0.5), y: (h - rad) + Math.sin(theta) * (rad - 0.5), normal: theta - Math.PI };
        }
        const k = (u - 0.62) / 0.38;
        return { x: rad + k * (spanX - rad), y: h - 0.5, normal: -Math.PI * 0.5 };
      }
    }

    const plumeCount = isTR ? 18 : 12;
    for (let i = 0; i < plumeCount; i++) {
      const u = Math.min(0.98, Math.max(0.02, (i + 0.2 + rnd() * 0.6) / plumeCount));
      const p = pointOnCornerPerimeter(u);
      const boost = Math.max(0.28, 1 - Math.abs(u - 0.5) * 1.85);
      const len = (isTR ? 54 : 36) * (0.48 + boost * 0.72) * (0.72 + rnd() * 0.52);
      const ang = p.normal + (rnd() - 0.5) * 0.42;
      const curve = (rnd() - 0.5) * 0.055;
      const alpha = (dark ? 0.54 : 0.46) * (0.38 + boost * 0.62) * (0.82 + rnd() * 0.26);
      drawHoarfrostPlume(p.x, p.y, ang, len, alpha, curve, boost > 0.52);
    }

    const apexNeedles = isTR ? 11 : 7;
    for (let i = 0; i < apexNeedles; i++) {
      const u = 0.34 + rnd() * 0.32;
      const p = pointOnCornerPerimeter(u);
      const len = (isTR ? 18 : 13) * (0.65 + rnd() * 0.65);
      drawHoarfrostPlume(p.x, p.y, p.normal + (rnd() - 0.5) * 0.5, len, dark ? 0.40 : 0.36, (rnd() - 0.5) * 0.04, false);
    }

    // 4. Многомасштабная кристаллическая пыль и инеистая зернистость
    const dots = isTR ? 500 : 290;
    for (let i = 0; i < dots; i++) {
      const rNorm = Math.pow(rnd(), 1.62);
      const r = rNorm * maxR * 0.88;
      const a = isTR ? (Math.PI * 0.5 + rnd() * Math.PI * 0.5) : (-Math.PI * 0.5 + rnd() * Math.PI * 0.5);
      const px = ox + Math.cos(a) * r;
      const py = oy + Math.sin(a) * r;
      if (px < 1 || px > w - 1 || py < 1 || py > h - 1) continue;
      const fade = Math.max(0, 1 - rNorm * 1.12);
      const isGrain = rnd() > 0.78;
      const sz = isGrain ? (0.85 + rnd() * 0.92) : (0.35 + rnd() * 0.62);
      const op = fade * (dark ? (0.16 + rnd() * 0.44) : (0.13 + rnd() * 0.35));
      g.fillStyle = dark
        ? `rgba(255, 255, 255, ${op.toFixed(3)})`
        : (rnd() > 0.28 ? `rgba(68, 68, 68, ${op.toFixed(3)})` : `rgba(255, 255, 255, ${Math.min(0.95, op * 1.75).toFixed(3)})`);
      g.beginPath();
      g.arc(px, py, sz, 0, Math.PI * 2);
      g.fill();
    }

    // 5. Микро-искры `+` и миниатюрные 6-лучевые кристаллики внутри веера
    const sparkles = isTR ? 16 : 8;
    for (let i = 0; i < sparkles; i++) {
      const rNorm = 0.16 + Math.pow(rnd(), 1.25) * 0.62;
      const r = rNorm * maxR * 0.84;
      const a = isTR ? (Math.PI * 0.54 + rnd() * Math.PI * 0.42) : (-Math.PI * 0.46 + rnd() * Math.PI * 0.42);
      const px = ox + Math.cos(a) * r;
      const py = oy + Math.sin(a) * r;
      if (px < 8 || px > w - 8 || py < 8 || py > h - 8) continue;
      const fade = Math.max(0.15, 1 - rNorm * 1.05);
      const op = fade * (dark ? (0.28 + rnd() * 0.32) : (0.22 + rnd() * 0.26));
      g.save();
      g.translate(px, py);
      g.strokeStyle = dark ? `rgba(255,255,255,${op.toFixed(3)})` : `rgba(80,80,80,${op.toFixed(3)})`;
      g.lineCap = 'round';
      if (i % 4 === 0) {
        const sr = 2.6 + rnd() * 2.2;
        g.lineWidth = 0.55;
        g.rotate(rnd() * Math.PI);
        for (let k = 0; k < 6; k++) {
          const ka = (k * Math.PI) / 3;
          g.beginPath(); g.moveTo(0, 0); g.lineTo(Math.cos(ka) * sr, Math.sin(ka) * sr); g.stroke();
        }
      } else {
        const sr = 2.0 + rnd() * 2.4;
        g.lineWidth = 0.65;
        g.beginPath(); g.moveTo(-sr, 0); g.lineTo(sr, 0); g.moveTo(0, -sr); g.lineTo(0, sr); g.stroke();
      }
      g.restore();
    }

    g.restore();

    // 6. Гарантированное затухание в 0 к внутренним краям холста (ноль швов)
    g.save();
    g.globalCompositeOperation = 'destination-in';
    const mask = g.createRadialGradient(ox, oy, Math.min(w, h) * 0.12, ox, oy, Math.min(w, h) * 1.18);
    mask.addColorStop(0, 'rgba(0,0,0,1)');
    mask.addColorStop(0.62, 'rgba(0,0,0,0.92)');
    mask.addColorStop(0.86, 'rgba(0,0,0,0.28)');
    mask.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = mask;
    g.fillRect(0, 0, w, h);
    g.restore();

    return `url("${c.toDataURL('image/png')}")`;
  }

  function ensureCornerFrost() {
    const mode = winterMode();
    if (frostMode === mode) return;
    frostMode = mode;
    root.style.setProperty('--mw-frost-corner-tr', makeCornerFrostUrl(300, 220, 'tr', mode));
    root.style.setProperty('--mw-frost-corner-bl', makeCornerFrostUrl(220, 165, 'bl', mode));
  }

  function clearCornerFrost() {
    frostMode = null;
    root.style.removeProperty('--mw-frost-corner-tr');
    root.style.removeProperty('--mw-frost-corner-bl');
  }

  // =========================================================================
  // 2. 120 ГЦ RETINA-МЕТЕЛЬ (3 ВИДА СНЕЖИНОК, 3D-ВРАЩЕНИЕ, БОКЕ, ПОРЫВЫ ВЕТРА)
  // =========================================================================
  let bgCanvas = null, bgCtx = null;
  let fgCanvas = null, fgCtx = null;
  let rafId = 0;
  let bgFlakes = [];
  let fgFlakes = [];
  let sprites = null;
  let spriteTheme = null;
  let viewW = 0, viewH = 0, lastArea = 0;

  function makeCrystalSprite(size, mode, variant) {
    const sDpr = Math.min(window.devicePixelRatio || 1, 2);
    const pad = 5;
    const dim = Math.ceil(size * 2 + pad * 2);
    const c = document.createElement('canvas');
    c.width = dim * sDpr;
    c.height = dim * sDpr;
    c._dim = dim;
    const g = c.getContext('2d');
    g.scale(sDpr, sDpr);
    const cx = dim / 2;
    const cy = dim / 2;

    if (mode === 'dark') {
      const glow = g.createRadialGradient(cx, cy, 0, cx, cy, size + 2.5);
      glow.addColorStop(0, 'rgba(255, 255, 255, 0.36)');
      glow.addColorStop(0.55, 'rgba(240, 240, 240, 0.10)');
      glow.addColorStop(1, 'rgba(255, 255, 255, 0)');
      g.fillStyle = glow;
      g.beginPath(); g.arc(cx, cy, size + 2.5, 0, Math.PI * 2); g.fill();
    }

    function traceCrystal() {
      for (let i = 0; i < 6; i++) {
        const a = (i * Math.PI) / 3;
        const dx = Math.cos(a), dy = Math.sin(a);
        g.beginPath();
        g.moveTo(0, 0);
        g.lineTo(dx * size, dy * size);
        if (variant === 0) {
          for (const [pos, br] of [[0.46, 0.32], [0.74, 0.20]]) {
            const bx = dx * size * pos, by = dy * size * pos;
            g.moveTo(bx, by); g.lineTo(bx + Math.cos(a + 0.62) * size * br, by + Math.sin(a + 0.62) * size * br);
            g.moveTo(bx, by); g.lineTo(bx + Math.cos(a - 0.62) * size * br, by + Math.sin(a - 0.62) * size * br);
          }
        } else if (variant === 1) {
          const rHex = size * 0.42;
          const aNext = ((i + 1) * Math.PI) / 3;
          g.moveTo(Math.cos(a) * rHex, Math.sin(a) * rHex);
          g.lineTo(Math.cos(aNext) * rHex, Math.sin(aNext) * rHex);
          const bx = dx * size * 0.68, by = dy * size * 0.68;
          g.moveTo(bx, by); g.lineTo(bx + Math.cos(a + 0.72) * size * 0.24, by + Math.sin(a + 0.72) * size * 0.24);
          g.moveTo(bx, by); g.lineTo(bx + Math.cos(a - 0.72) * size * 0.24, by + Math.sin(a - 0.72) * size * 0.24);
        } else {
          for (const [pos, br] of [[0.35, 0.24], [0.58, 0.30], [0.80, 0.16]]) {
            const bx = dx * size * pos, by = dy * size * pos;
            g.moveTo(bx, by); g.lineTo(bx + Math.cos(a + 0.56) * size * br, by + Math.sin(a + 0.56) * size * br);
            g.moveTo(bx, by); g.lineTo(bx + Math.cos(a - 0.56) * size * br, by + Math.sin(a - 0.56) * size * br);
          }
        }
        g.stroke();
      }
    }

    g.save();
    g.translate(cx, cy);
    g.lineCap = 'round';
    if (mode === 'light') {
      g.save();
      g.translate(0, 0.7);
      g.strokeStyle = 'rgba(72, 72, 72, 0.34)';
      g.lineWidth = Math.max(1.25, size * 0.21);
      traceCrystal();
      g.restore();
      g.strokeStyle = 'rgba(255, 255, 255, 0.98)';
      g.lineWidth = Math.max(0.75, size * 0.13);
      traceCrystal();
    } else {
      g.strokeStyle = 'rgba(255, 255, 255, 0.96)';
      g.lineWidth = Math.max(0.75, size * 0.135);
      traceCrystal();
    }
    g.restore();
    return c;
  }

  function makeFlakeSprite(radius, softness, mode, isBokeh = false) {
    const sDpr = Math.min(window.devicePixelRatio || 1, 2);
    const pad = isBokeh ? 5 : 3;
    const dim = Math.ceil((radius + pad) * 2);
    const c = document.createElement('canvas');
    c.width = dim * sDpr;
    c.height = dim * sDpr;
    c._dim = dim;
    const g = c.getContext('2d');
    g.scale(sDpr, sDpr);
    const cx = dim / 2;
    const cy = dim / 2;

    const gr = g.createRadialGradient(cx, cy, 0, cx, cy, radius + pad * 0.6);
    if (mode === 'light') {
      if (isBokeh) {
        gr.addColorStop(0, 'rgba(255, 255, 255, 0.84)');
        gr.addColorStop(0.45, 'rgba(248, 248, 248, 0.36)');
        gr.addColorStop(0.78, 'rgba(175, 175, 175, 0.13)');
        gr.addColorStop(1, 'rgba(175, 175, 175, 0)');
      } else {
        gr.addColorStop(0, 'rgba(255, 255, 255, 0.98)');
        gr.addColorStop(0.42, 'rgba(232, 232, 232, 0.66)');
        gr.addColorStop(0.76, 'rgba(145, 145, 145, 0.24)');
        gr.addColorStop(1, 'rgba(145, 145, 145, 0)');
      }
    } else {
      if (isBokeh) {
        gr.addColorStop(0, 'rgba(255, 255, 255, 0.88)');
        gr.addColorStop(0.28, 'rgba(246, 246, 246, 0.42)');
        gr.addColorStop(0.65, 'rgba(230, 230, 230, 0.10)');
        gr.addColorStop(1, 'rgba(255, 255, 255, 0)');
      } else {
        gr.addColorStop(0, 'rgba(255, 255, 255, 0.96)');
        gr.addColorStop(softness, 'rgba(242, 242, 242, 0.44)');
        gr.addColorStop(1, 'rgba(255, 255, 255, 0)');
      }
    }
    g.fillStyle = gr;
    g.beginPath(); g.arc(cx, cy, radius + pad * 0.6, 0, Math.PI * 2); g.fill();
    return c;
  }

  function ensureSprites() {
    const mode = winterMode();
    if (sprites && spriteTheme === mode) return;
    spriteTheme = mode;
    sprites = {
      dust: makeFlakeSprite(1.35, 0.42, mode, false),
      small: makeFlakeSprite(2.5, 0.50, mode, false),
      med: makeFlakeSprite(4.0, 0.52, mode, false),
      c0: makeCrystalSprite(5.4, mode, 0),
      c1: makeCrystalSprite(5.8, mode, 1),
      c2: makeCrystalSprite(6.4, mode, 2),
      fgC0: makeCrystalSprite(8.4, mode, 0),
      fgC1: makeCrystalSprite(9.2, mode, 2),
      bokeh: makeFlakeSprite(10.5, 0.32, mode, true),
    };
  }

  function spawnFlakes(w, h) {
    bgFlakes = [];
    fgFlakes = [];
    lastArea = w * h;
    const bgCrystals = ['c0', 'c1', 'c2'];
    const fgCrystals = ['fgC0', 'fgC1'];

    const bgCount = Math.min(130, Math.max(82, Math.round((w * h) / 11800)));
    for (let i = 0; i < bgCount; i++) {
      const z = Math.random();
      const isCrystal = z >= 0.84;
      const kind = z < 0.36 ? 'dust' : z < 0.68 ? 'small' : z < 0.84 ? 'med' : bgCrystals[i % 3];
      bgFlakes.push({
        x: Math.random() * (w + 180) - 90,
        y: Math.random() * h,
        kind,
        isCrystal,
        scale: isCrystal ? (0.72 + Math.random() * 0.56) : (0.78 + Math.random() * 0.44),
        vy: 0.62 + z * 2.0,
        vx: -0.35 - z * 0.95,
        swayAmp: 0.24 + Math.random() * 0.62,
        swayFreq: 0.012 + Math.random() * 0.02,
        phase: Math.random() * Math.PI * 2,
        rot: Math.random() * Math.PI * 2,
        vrot: (Math.random() > 0.5 ? 1 : -1) * (0.012 + Math.random() * 0.026),
        tumble: Math.random() * Math.PI * 2,
        vtumble: (Math.random() > 0.5 ? 1 : -1) * (0.008 + Math.random() * 0.018),
        glint: Math.random() * Math.PI * 2,
        alpha: 0.34 + z * 0.56,
      });
    }

    const fgCount = Math.min(24, Math.max(14, Math.round((w * h) / 65000)));
    for (let i = 0; i < fgCount; i++) {
      const isCrystal = Math.random() > 0.48;
      fgFlakes.push({
        x: Math.random() * (w + 220) - 110,
        y: Math.random() * h,
        kind: isCrystal ? fgCrystals[i % 2] : 'bokeh',
        isCrystal,
        scale: isCrystal ? (0.74 + Math.random() * 0.48) : (0.76 + Math.random() * 0.54),
        vy: 1.48 + Math.random() * 1.80,
        vx: -0.82 - Math.random() * 1.10,
        swayAmp: 0.50 + Math.random() * 0.80,
        swayFreq: 0.014 + Math.random() * 0.018,
        phase: Math.random() * Math.PI * 2,
        rot: Math.random() * Math.PI * 2,
        vrot: (Math.random() > 0.5 ? 1 : -1) * (0.016 + Math.random() * 0.030),
        tumble: Math.random() * Math.PI * 2,
        vtumble: (Math.random() > 0.5 ? 1 : -1) * (0.010 + Math.random() * 0.020),
        glint: Math.random() * Math.PI * 2,
        alpha: isCrystal ? (0.48 + Math.random() * 0.34) : (0.28 + Math.random() * 0.28),
      });
    }
  }

  function resizeCanvases() {
    if (!bgCanvas || !fgCanvas) return;
    viewW = window.innerWidth;
    viewH = window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    for (const [c, ctx] of [[bgCanvas, bgCtx], [fgCanvas, fgCtx]]) {
      c.width = Math.round(viewW * dpr);
      c.height = Math.round(viewH * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    const area = viewW * viewH;
    if (!bgFlakes.length || (lastArea && Math.abs(area - lastArea) / lastArea > 0.28)) {
      spawnFlakes(viewW, viewH);
    }
  }

  function drawLayer(ctx, list, dt, tSec, gust, windMul, padY, padX) {
    ctx.clearRect(0, 0, viewW, viewH);
    for (const f of list) {
      f.phase += f.swayFreq * dt;
      const eddy = Math.sin(f.y * 0.0042 + tSec * 0.55) * 0.26;
      f.y += f.vy * dt;
      f.x += (f.vx + gust * (f.kind === 'dust' ? 0.35 : windMul) + eddy + Math.sin(f.phase) * f.swayAmp) * dt;
      if (f.y > viewH + padY) { f.y = -padY; f.x = Math.random() * (viewW + 240) - 40; }
      if (f.x < -padX) f.x = viewW + padX * 0.7;
      else if (f.x > viewW + padX + 12) f.x = -padX * 0.7;

      const sp = sprites[f.kind];
      const dim = sp._dim;
      if (f.isCrystal) {
        f.rot += f.vrot * dt;
        f.tumble += f.vtumble * dt;
        const tiltY = 0.62 + 0.38 * Math.abs(Math.cos(f.tumble));
        const twinkle = 0.84 + 0.16 * Math.sin(f.glint + tSec * 2.1);
        ctx.globalAlpha = f.alpha * twinkle;
        ctx.save();
        ctx.translate(f.x, f.y);
        ctx.rotate(f.rot);
        ctx.scale(f.scale, f.scale * tiltY);
        ctx.drawImage(sp, -dim * 0.5, -dim * 0.5, dim, dim);
        ctx.restore();
      } else {
        ctx.globalAlpha = f.alpha;
        const s = dim * f.scale;
        ctx.drawImage(sp, f.x - s * 0.5, f.y - s * 0.5, s, s);
      }
    }
    ctx.globalAlpha = 1;
  }

  function renderFrame(dt, tSec) {
    if (!bgCanvas || !fgCanvas || !viewW) return;
    ensureSprites();
    const gust = -0.65 - 0.85 * (0.5 + 0.5 * Math.sin(tSec * 0.32)) - 0.45 * Math.sin(tSec * 0.83 + 1.4);
    drawLayer(bgCtx, bgFlakes, dt, tSec, gust, 0.72, 24, 38);
    drawLayer(fgCtx, fgFlakes, dt, tSec, gust, 1.15, 34, 48);
  }

  let lastTs = 0;
  function tick(ts) {
    if (!bgCanvas || !isWinter() || document.hidden) { rafId = 0; return; }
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
      bgCtx = bgCanvas.getContext('2d');
      document.body.prepend(bgCanvas);

      fgCanvas = document.createElement('canvas');
      fgCanvas.id = 'mat-winter-fg';
      fgCanvas.className = 'notranslate';
      fgCanvas.setAttribute('aria-hidden', 'true');
      fgCtx = fgCanvas.getContext('2d');
      document.body.append(fgCanvas);

      resizeCanvases();
    }
    ensureSprites();
    if (reducedMotion()) renderFrame(0, 0);
    else if (!rafId && !document.hidden) { lastTs = 0; rafId = requestAnimationFrame(tick); }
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
  // 3. FRAMER MOTION SPRING-ХОРЕОГРАФИЯ И 120 ГЦ SPOTLIGHT (БЕЗ УТЕЧЕК/БАГОВ)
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
    el.addEventListener('pointerleave', (e) => {
      el.style.setProperty('--mx', '-999px');
      el.style.setProperty('--my', '-999px');
      const outer = e.relatedTarget?.closest?.('[data-mat-w-spot="1"]');
      if (outer && outer !== el) {
        activeSpotEl = outer;
        activeSpotRect = outer.getBoundingClientRect();
      } else if (activeSpotEl === el) {
        activeSpotEl = null;
        activeSpotRect = null;
      }
    }, { passive: true });
  }

  window.addEventListener('pointermove', (e) => {
    if (!activeSpotEl || !isWinter()) return;
    pendingX = e.clientX;
    pendingY = e.clientY;
    if (!spotRaf) {
      spotRaf = requestAnimationFrame(() => {
        spotRaf = 0;
        if (!activeSpotEl || !activeSpotEl.isConnected) { activeSpotEl = activeSpotRect = null; return; }
        if (!activeSpotRect) activeSpotRect = activeSpotEl.getBoundingClientRect();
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

    const cards = document.querySelectorAll('.sidebarFrame, [id^="task-"], div.step, div.questionWidget, div.unit');
    let idx = 0;
    for (const el of cards) {
      attachSpotlight(el);
      if (animatedEls.has(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.height === 0 || r.width === 0) continue; // не помечаем скрытые элементы, чтобы они анимировались при показе!
      animatedEls.add(el);
      if (r.top > window.innerHeight + 120) continue;
      const delay = Math.min(idx * 42, 320);
      idx++;
      try {
        const a = el.animate(
          [{ opacity: 0, transform: 'translateY(12px) scale(0.986)' }, { opacity: 1, transform: 'none' }],
          { duration: 480, delay, easing: easeSmooth, fill: 'backwards' }
        );
        a.onfinish = () => a.cancel();
      } catch {}
    }

    const dailyBar = document.querySelector('#dailyGoalProgressBarFrame > div');
    if (dailyBar && !animatedEls.has(dailyBar) && dailyBar.offsetWidth > 0) {
      animatedEls.add(dailyBar);
      try {
        const a = dailyBar.animate(
          [{ transform: 'scaleX(0.05)', opacity: 0.4 }, { transform: 'scaleX(1)', opacity: 1 }],
          { duration: 680, delay: 140, easing: easeSmooth, fill: 'backwards' }
        );
        a.onfinish = () => a.cancel();
      } catch {}
    }

    const dayBars = document.querySelectorAll('#weeklyActivityFrame [id^="day"]');
    let di = 0;
    for (const bar of dayBars) {
      if (animatedEls.has(bar) || bar.offsetHeight <= 0) continue;
      animatedEls.add(bar);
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
  // 4. ДВУХФАЗНАЯ DOM-СТРАХОВКА (READ -> WRITE) + УНИВЕРСАЛЬНЫЙ HSL ФИЛЬТР СИНЕВЫ
  // =========================================================================
  function parseRgb(str) {
    if (!str || str === 'transparent' || str === 'rgba(0, 0, 0, 0)') return null;
    const m = str.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
    if (!m) return null;
    const a = m[4] == null ? 1 : parseFloat(m[4]);
    if (a < 0.05) return null;
    return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), a];
  }

  // Универсальный детектор синих/голубых/индиго оттенков (hue 175°..265°), сохраняет изумруд и красный
  function isBlueTint(r, g, b) {
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const d = max - min;
    if (d < 9) return false;
    const l = (max + min) / 510;
    const s = d / (255 * (1 - Math.abs(2 * l - 1)) || 1);
    if (s < 0.09) return false;
    let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
    return h >= 175 && h <= 265;
  }

  let scannedEls = new WeakSet();

  function clearTags() {
    scannedEls = new WeakSet();
    activeSpotEl = null;
    activeSpotRect = null;
    const attrs = ['data-mat-w', 'data-mat-w-ink', 'data-mat-w-bd', 'data-mat-w-m', 'data-mat-w-dis', 'data-mat-w-step', 'data-mat-w-choice', 'data-mat-w-health', 'data-mat-w-open', 'data-mat-w-spot'];
    for (const el of document.querySelectorAll(attrs.map((a) => `[${a}]`).join(','))) {
      for (const a of attrs) el.removeAttribute(a);
      el.style.removeProperty('--mx');
      el.style.removeProperty('--my');
    }
  }

  const STATIC_EXACT_SKIP = '#header, #stepsFrame, #stepsFrame > div, #progressBar, #progressBarPreviousButton, #progressBarNextButton, #exitButton, [id^="stepButton-"], #dailyGoalProgressBarFrame, #dailyGoalProgressBarFrame > div, [id^="day"], .button, a.button, .continueButton, .questionWidget-submitButton, .questionWidget-skipButton, #i406, #i701, #i403, #i188, #i190, .c110, .questionWidget-choiceLetterCircle, .questionWidget-healthFrame, .questionWidget-healthFrame *, .selectListFrame, .selectListOptions, .selectListOption, .c833, .selected, #confirmationDialog, #processingDialog, #flagContentDialog, #messageBox, #supportDialog, #xpGoalsDialog, #courseDialog, #i672, #i884, #coursesMenu, #userMenu, #adminMenu, #contentMenu, div.menu, .mathIcon, [class^="matheditor-"], .matheditor-wrapper-answer, .taskProgressBarFrame, .taskProgressBarFrame *, .leagueLevelColorFrame, .leagueLevelColorFrame *, .sidebarFrame div.course, .c75, .difficultyEasy, .difficultyModerate, .difficultyHard, span.c998';
  const GLASS_CARDS_SEL = '.sidebarFrame, [id^="task-"], .step, .question, .questionWidget, .unit, #courseProgress > div, div.taskCompleted';
  const CTA_ANCESTOR_SEL = '.selected, .selectListOption, .button, a.button, .continueButton, .questionWidget-submitButton, #i406, #i701, #i190, [data-mat-w="cta"]';

  // Динамическая синхронизация интерактивных состояний урока/квиза/прогресса (вызывается быстро без полного обхода)
  function syncDynamicControls() {
    if (!isWinter()) return;
    for (const id of ['progressBarPreviousButton', 'progressBarNextButton']) {
      const btn = document.getElementById(id);
      if (!btn) continue;
      const dis = btn.classList.contains('c670') || btn.classList.contains('c668');
      if (dis) btn.setAttribute('data-mat-w-dis', '1');
      else btn.removeAttribute('data-mat-w-dis');
    }
    for (const seg of document.querySelectorAll('[id^="stepButton-"]')) {
      const raw = (seg.style.backgroundColor || '').toLowerCase();
      const cls = seg.className || '';
      if (/correct|green/.test(cls) || /rgb\(\s*0\s*,\s*1[02]\d/.test(raw) || raw === 'green') {
        seg.setAttribute('data-mat-w-step', 'correct');
      } else if (/incorrect|wrong|red/.test(cls) || /rgb\(\s*2\d\d\s*,\s*0/.test(raw) || raw === 'red') {
        seg.setAttribute('data-mat-w-step', 'incorrect');
      } else if (/completed|done|visited/.test(cls) || (raw && !seg.classList.contains('current'))) {
        seg.setAttribute('data-mat-w-step', 'done');
      } else {
        seg.removeAttribute('data-mat-w-step');
      }
    }
    for (const c of document.querySelectorAll('div.questionWidget-choiceLetterCircle')) {
      const bg = parseRgb(c.style.backgroundColor);
      if (c.classList.contains('selected') || (bg && isBlueTint(bg[0], bg[1], bg[2]))) {
        c.setAttribute('data-mat-w-choice', 'selected');
      } else if (bg && bg[1] > bg[0] + 25 && bg[1] > bg[2] + 20) {
        c.setAttribute('data-mat-w-choice', 'correct');
      } else if (bg && bg[0] > bg[1] + 40 && bg[0] > bg[2] + 40) {
        c.setAttribute('data-mat-w-choice', 'incorrect');
      } else {
        c.removeAttribute('data-mat-w-choice');
      }
    }
    for (const sb of document.querySelectorAll('div.questionWidget-submitButton')) {
      const bg = parseRgb(sb.style.backgroundColor);
      const dis = sb.classList.contains('c110') || sb.classList.contains('disabled')
        || (bg && bg[0] > 180 && bg[1] > 180 && bg[2] > 180 && Math.abs(bg[0] - bg[2]) < 15);
      if (dis) sb.setAttribute('data-mat-w-dis', '1');
      else sb.removeAttribute('data-mat-w-dis');
    }
    for (const hb of document.querySelectorAll('div.questionWidget-healthFrame > div')) {
      const bg = parseRgb(hb.style.backgroundColor || getComputedStyle(hb).backgroundColor);
      if (bg && isBlueTint(bg[0], bg[1], bg[2])) hb.setAttribute('data-mat-w-health', 'blue');
      else hb.removeAttribute('data-mat-w-health');
    }
    for (const arr of document.querySelectorAll('[id^="unitArrow-"]')) {
      const mod = document.getElementById('unitModules-' + arr.id.slice('unitArrow-'.length));
      if (mod && mod.offsetHeight > 0) arr.setAttribute('data-mat-w-open', '1');
      else arr.removeAttribute('data-mat-w-open');
    }
  }

  function scanSurfaces(scanRoot = null) {
    if (!isWinter() || !document.body) return;
    syncFocusMode();
    syncDynamicControls();

    const writes = [];
    const queueWrite = (el, attr, val) => {
      if (el.getAttribute(attr) !== val) writes.push([el, attr, val]);
    };

    if (!scanRoot) {
      // Топбар, активная вкладка, аватар
      const firstBody = [...document.body.children].find(
        (el) => el.tagName === 'DIV' && el.id !== 'wrap' && !el.matches(SKIP_SEL)
      );
      if (firstBody) {
        const cs = getComputedStyle(firstBody);
        if (cs.position === 'fixed' && parseFloat(cs.height) <= 90) queueWrite(firstBody, 'data-mat-w', 'topbar-bg');
      }

      const topBar = document.querySelector('#wrap > div:first-child:not(#header):not(#stepsFrame):not(#content)');
      if (topBar) {
        for (const a of topBar.querySelectorAll('a:not(.coursesMenu-courseLink)')) {
          if (parseFloat(getComputedStyle(a).borderBottomWidth) >= 1.5) queueWrite(a, 'data-mat-w', 'nav-active');
        }
        for (const d of topBar.querySelectorAll('div')) {
          if (d.id === 'userMenu' || d.id === 'coursesMenu' || d.childElementCount > 0) continue;
          const r = d.getBoundingClientRect();
          if (r.width >= 28 && r.width <= 48 && Math.abs(r.width - r.height) <= 4 && d.textContent.trim().length <= 3) {
            queueWrite(d, 'data-mat-w', 'avatar');
          }
        }
      }

      const weekly = document.getElementById('weeklyActivityFrame');
      if (weekly) {
        for (const d of weekly.querySelectorAll('div')) {
          if (d.id && /^day\d+$/.test(d.id)) continue;
          const r = d.getBoundingClientRect();
          if (r.width > 120 && r.height >= 1 && r.height <= 3 && d.childElementCount === 0) queueWrite(d, 'data-mat-w', 'gridline');
        }
      }

      const lbTable = document.getElementById('leaderboardTableFrame');
      if (lbTable) {
        for (const tr of lbTable.querySelectorAll('tr')) {
          if (tr.dataset.matW === 'lb-self') continue;
          const bg = parseRgb(getComputedStyle(tr).backgroundColor);
          if (bg && (bg[0] > 180 || bg[1] > 180 || bg[2] > 180) && !(bg[0] > 248 && bg[1] > 248 && bg[2] > 248)) {
            queueWrite(tr, 'data-mat-w', 'lb-self');
          }
        }
      }

      const rightCols = document.querySelectorAll('#content > div > div:last-child > div:not([id^="task-"])');
      for (const d of rightCols) {
        if (d.closest('.sidebarFrame')) continue;
        if (d.childElementCount === 0 && d.textContent.trim().length > 2 && d.textContent.trim().length < 40) {
          queueWrite(d, 'data-mat-w', 'date-header');
        }
      }
    }

    const base = scanRoot || document.getElementById('wrap');
    if (base && base.isConnected) {
      const mode = winterMode();
      const sel = 'div, section, article, aside, table, td, th, tr, span, p, li, h1, h2, h3, h4, h5, h6, label, blockquote, button, a, strong, b, em, small, dt, dd';
      const nodes = base.matches?.(sel) ? [base, ...base.querySelectorAll(sel)] : base.querySelectorAll(sel);

      // ФАЗА 1: ТОЛЬКО ЧТЕНИЕ (0 forced synchronous reflow!)
      for (const el of nodes) {
        if (scannedEls.has(el)) continue;
        if (el.closest(SKIP_SEL)) { scannedEls.add(el); continue; }
        if (el.matches(STATIC_EXACT_SKIP)) { scannedEls.add(el); continue; }
        // Пропускаем скрытые/свёрнутые узлы (перепроверим их, когда раскроются!)
        if (el.offsetWidth === 0 && el.offsetHeight === 0 && el.tagName !== 'TR' && el.tagName !== 'TD') continue;

        scannedEls.add(el);
        const cs = getComputedStyle(el);
        const inCta = !!el.closest(CTA_ANCESTOR_SEL);

        if (!el.hasAttribute('data-mat-w') && !el.hasAttribute('data-mat-w-m')) {
          const bg = parseRgb(cs.backgroundColor);
          if (bg) {
            const [r, g, b, a] = bg;
            const max = Math.max(r, g, b), min = Math.min(r, g, b);
            const sat = max ? (max - min) / max : 0;
            const luma = 0.299 * r + 0.587 * g + 0.114 * b;
            const blueBg = isBlueTint(r, g, b);

            const isMasteryCell = (el.tagName === 'TD' && el.childElementCount === 0 && el.textContent.trim() === '')
              || (el.tagName === 'DIV' && el.childElementCount === 0 && el.textContent.trim() === '' && el.offsetHeight <= 24 && el.offsetWidth > 0);
            if (isMasteryCell && blueBg && b >= 80) {
              const lvl = luma < 85 ? '6' : luma < 115 ? '5' : luma < 145 ? '4' : luma < 175 ? '3' : luma < 205 ? '2' : '1';
              queueWrite(el, 'data-mat-w-m', lvl);
              const barWrap = el.closest('div.unitProgressBarFrame');
              if (barWrap && !barWrap.hasAttribute('data-mat-w')) queueWrite(barWrap, 'data-mat-w', 'prog-bar');
            } else if (isMasteryCell && luma > 235 && sat < 0.08 && a > 0.96 && (el.closest('div.unitProgressBarFrame') || el.closest('[data-mat-w="prog-bar"]') || el.offsetWidth <= 24)) {
              queueWrite(el, 'data-mat-w-m', '0');
            } else if (blueBg && luma <= 185 && el.offsetHeight >= 24 && el.offsetHeight <= 56 && el.textContent.trim().length > 0 && el.textContent.trim().length < 40) {
              queueWrite(el, 'data-mat-w', 'cta');
            } else if (blueBg) {
              queueWrite(el, 'data-mat-w', 'tint');
            } else if (luma > 200 && g > r + 14 && g > b + 10) {
              queueWrite(el, 'data-mat-w', 'tint-green');
            } else if (luma > 200 && r > g + 14 && r > b + 10) {
              queueWrite(el, 'data-mat-w', 'tint-red');
            } else if (luma > 215 && sat < 0.14 && a > 0.96) {
              // a > 0.96 гарантирует, что светлые полупрозрачные glass-карточки Winter Light никогда не самотегируются
              const isGlassCard = el.matches(GLASS_CARDS_SEL);
              if (!isGlassCard) {
                const isSmallCell = el.offsetWidth <= 32 && el.offsetHeight <= 32 && el.childElementCount === 0;
                const hasBd = parseFloat(cs.borderTopWidth) > 0 || parseFloat(cs.borderLeftWidth) > 0;
                queueWrite(el, 'data-mat-w', (!isSmallCell && el.offsetWidth >= 180 && el.offsetHeight >= 40 && hasBd) ? 'card' : 'subtle');
              }
            }
          }
        }

        if (!el.hasAttribute('data-mat-w-bd')) {
          for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
            if (parseFloat(cs[`border${side}Width`]) <= 0) continue;
            const bd = parseRgb(cs[`border${side}Color`]);
            if (!bd) continue;
            const [r, g, b] = bd;
            if (isBlueTint(r, g, b)) { queueWrite(el, 'data-mat-w-bd', 'blue'); break; }
            if (r > 185 && g > 185 && b > 185 && Math.abs(r - b) < 24) { queueWrite(el, 'data-mat-w-bd', '1'); break; }
          }
        }

        if (!inCta && !el.hasAttribute('data-mat-w-ink') && !el.classList.contains('mat-keep')) {
          const col = parseRgb(cs.color);
          if (col) {
            const [r, g, b] = col;
            const max = Math.max(r, g, b), min = Math.min(r, g, b);
            const luma = 0.299 * r + 0.587 * g + 0.114 * b;
            if (isBlueTint(r, g, b)) {
              queueWrite(el, 'data-mat-w-ink', luma < 105 ? 'heading' : 'accent');
            } else if (g > 90 && r < 45 && b < 65) {
              queueWrite(el, 'data-mat-w-ink', 'green');
            } else if (r > 130 && g < 55 && b < 65) {
              queueWrite(el, 'data-mat-w-ink', 'red');
            } else if (max - min < 22) {
              if (mode === 'light' && luma > 210) queueWrite(el, 'data-mat-w-ink', 'body');
              else if (mode === 'dark' && luma < 95) queueWrite(el, 'data-mat-w-ink', 'body');
              else if (luma >= 95 && luma < 155) queueWrite(el, 'data-mat-w-ink', 'muted');
              else if (luma >= 155 && luma < 185) queueWrite(el, 'data-mat-w-ink', 'subtle');
            }
          }
        }
      }
    }

    // ФАЗА 2: ТОЛЬКО ЗАПИСЬ (единый батч)
    for (const [el, attr, val] of writes) {
      el.setAttribute(attr, val);
    }

    runSpringChoreography();
  }

  let scanTimer = 0;
  let pendingRoots = new Set();
  function scheduleScan(delay = 80, targetRoot = null) {
    if (targetRoot) pendingRoots.add(targetRoot);
    else pendingRoots.add(null);
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      const roots = [...pendingRoots];
      pendingRoots.clear();
      if (roots.includes(null)) scanSurfaces(null);
      else {
        syncDynamicControls();
        for (const r of roots) if (r?.isConnected) scanSurfaces(r);
      }
    }, delay);
  }

  let dynTimer = 0;
  function scheduleDynSync() {
    clearTimeout(dynTimer);
    dynTimer = setTimeout(syncDynamicControls, 30);
  }

  // =========================================================================
  // 1B. АНИМИРОВАННАЯ СЕВЕРНАЯ ЗИМНЯЯ SVG-СЦЕНА (AURORA PINE & SILVER FROST)
  // =========================================================================
  const MWS_ARCHETYPES = {
    spire:   { tiers: 6, widthRatio: 0.22, widthPow: 0.90, droop: -0.045, trunkFrac: 0.075, snowCov: 0.45, lobes: 2 },
    broad:   { tiers: 5, widthRatio: 0.33, widthPow: 0.72, droop:  0.055, trunkFrac: 0.085, snowCov: 0.50, lobes: 3 },
    sapling: { tiers: 4, widthRatio: 0.29, widthPow: 0.80, droop: -0.020, trunkFrac: 0.055, snowCov: 0.46, lobes: 2 },
  };
  const MWS_PAL = {
    dark: {
      moon: '#f5fbff', moonShade: '#bae0fc',
      haloIn: 'rgba(224,242,254,0.28)', haloMid: 'rgba(125,211,252,0.12)',
      mtnDark: ['#1c2e45', '#0f1a29'], mtnLit: ['#2c4768', '#152438'], mtnRim: 'rgba(205,232,254,0.26)',
      hillFar: ['#16263b', '#0d1724'], hillMid: ['#122033', '#0a121f'], hillNear: ['#1a2c44', '#080e18'],
      crust: 'rgba(196,228,254,0.38)', crustSoft: 'rgba(168,208,242,0.18)',
      treeline: '#112136',
      pineMid: ['#1c3754', '#0e1d30'], pineHero: ['#18324d', '#091524'],
      trunk: ['#142030', '#080f18'],
      snowCap: ['#f2f9ff', '#bddbf4', '#7aa5cc'], snowCapOp: [0.94, 0.78, 0.26], snowMidOp: 0.72,
    },
    light: {
      moon: '#ffffff', moonShade: '#dceefa',
      haloIn: 'rgba(255,255,255,0.94)', haloMid: 'rgba(186,224,252,0.42)',
      mtnDark: ['#c2d6ea', '#d6e5f4'], mtnLit: ['#f4f9ff', '#dfecf8'], mtnRim: 'rgba(255,255,255,0.94)',
      hillFar: ['#d4e3f2', '#e4eff9'], hillMid: ['#e2edf8', '#f0f6fc'], hillNear: ['#f6faff', '#ffffff'],
      crust: 'rgba(255,255,255,0.96)', crustSoft: 'rgba(36,84,142,0.15)',
      treeline: '#8aaad0',
      pineMid: ['#4f79a8', '#335882'], pineHero: ['#244d7a', '#143154'],
      trunk: ['#334e6b', '#1f334a'],
      snowCap: ['#ffffff', '#eaf4fc', '#c4dcf2'], snowCapOp: [0.98, 0.92, 0.74], snowMidOp: 0.90,
    },
  };

  const mwsN = (v) => Math.round(v * 10) / 10;
  function mwsRng(seed) {
    let s = seed >>> 0;
    return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  }
  function mwsSplitCubic(p0, p1, p2, p3, t) {
    const L = (a, b) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    const a = L(p0, p1), b = L(p1, p2), c = L(p2, p3);
    const d = L(a, b), e = L(b, c);
    return [p0, a, d, L(d, e)];
  }
  function mwsEvalCubic(p0, p1, p2, p3, t) {
    const u = 1 - t;
    return [
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ];
  }
  function mwsEvalQuad(p0, p1, p2, t) {
    const u = 1 - t;
    return [
      u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0],
      u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1],
    ];
  }

  function buildPineTree({ cx, baseY, height: H, type = 'spire', seed = 101, bodyFill = 'url(#mws-pine-hero)', snowOpacity = 1, swayCls = '' }) {
    const rnd = mwsRng(seed);
    const cfg = MWS_ARCHETYPES[type] || MWS_ARCHETYPES.spire;
    const N = cfg.tiers;
    const W = H * cfg.widthRatio;
    const trunkH = H * cfg.trunkFrac;
    const crownH = H - trunkH;
    const apexY = baseY - H;
    const lean = (rnd() - 0.5) * 0.032 * H;
    const apexX = cx + lean;
    const axisX = (u) => apexX + (cx - apexX) * u;

    const tiers = [];
    for (let i = 0; i < N; i++) {
      const uTop = i === 0 ? 0 : Math.pow(i / N, 1.15) * 0.85;
      const uTip = Math.pow((i + 1) / N, 1.05);
      const yTop = apexY + crownH * uTop;
      const axTop = axisX(uTop);
      const axBot = axisX(uTip);
      const tierH = crownH * (uTip - uTop);
      const wBase = W * (0.12 + 0.88 * Math.pow(uTip, cfg.widthPow));
      const wR = wBase * (0.93 + rnd() * 0.15);
      const wL = wBase * (0.93 + rnd() * 0.15);
      const tipRx = axBot + wR;
      const tipRy = apexY + crownH * (uTip + (rnd() - 0.5) * 0.018);
      const tipLx = axBot - wL;
      const tipLy = apexY + crownH * (uTip + (rnd() - 0.5) * 0.018);
      const dropR = tipRy - yTop;
      const dropL = tipLy - yTop;

      const r0 = [axTop, yTop];
      const r1 = [axTop + wR * (0.19 + rnd() * 0.06), yTop + dropR * (0.45 + rnd() * 0.06)];
      const r2 = [axTop + wR * (0.64 + rnd() * 0.08), tipRy - dropR * (0.06 - cfg.droop)];
      const r3 = [tipRx, tipRy];

      const l0 = [axTop, yTop];
      const l1 = [axTop - wL * (0.19 + rnd() * 0.06), yTop + dropL * (0.45 + rnd() * 0.06)];
      const l2 = [axTop - wL * (0.64 + rnd() * 0.08), tipLy - dropL * (0.06 - cfg.droop)];
      const l3 = [tipLx, tipLy];

      const yAvg = (tipRy + tipLy) * 0.5;
      const midBot = [axBot + (rnd() - 0.5) * wBase * 0.07, yAvg + tierH * (0.07 + rnd() * 0.04)];
      const botCtrlR = [axBot + wR * 0.52, tipRy - tierH * (0.09 + rnd() * 0.05)];
      const botCtrlL = [axBot - wL * 0.52, tipLy - tierH * (0.09 + rnd() * 0.05)];

      let bottomSeg;
      if (cfg.lobes === 3 && i >= 2) {
        const subR = [axBot + wR * 0.40, yAvg + tierH * (0.04 + rnd() * 0.03)];
        const subL = [axBot - wL * 0.40, yAvg + tierH * (0.04 + rnd() * 0.03)];
        const cR1 = [axBot + wR * 0.72, tipRy - tierH * 0.09];
        const cM  = [axBot, yAvg - tierH * 0.05];
        const cL1 = [axBot - wL * 0.72, tipLy - tierH * 0.09];
        bottomSeg = `Q${mwsN(cR1[0])},${mwsN(cR1[1])} ${mwsN(subR[0])},${mwsN(subR[1])} Q${mwsN(cM[0])},${mwsN(cM[1])} ${mwsN(subL[0])},${mwsN(subL[1])} Q${mwsN(cL1[0])},${mwsN(cL1[1])} ${mwsN(l3[0])},${mwsN(l3[1])}`;
      } else {
        bottomSeg = `Q${mwsN(botCtrlR[0])},${mwsN(botCtrlR[1])} ${mwsN(midBot[0])},${mwsN(midBot[1])} Q${mwsN(botCtrlL[0])},${mwsN(botCtrlL[1])} ${mwsN(l3[0])},${mwsN(l3[1])}`;
      }

      const bodyD = `M${mwsN(r0[0])},${mwsN(r0[1])} C${mwsN(r1[0])},${mwsN(r1[1])} ${mwsN(r2[0])},${mwsN(r2[1])} ${mwsN(r3[0])},${mwsN(r3[1])} ${bottomSeg} C${mwsN(l2[0])},${mwsN(l2[1])} ${mwsN(l1[0])},${mwsN(l1[1])} ${mwsN(l0[0])},${mwsN(l0[1])}Z`;

      let snowD = '';
      if (snowOpacity > 0) {
        const tR = 0.90 + rnd() * 0.06;
        const tL = 0.80 + rnd() * 0.07;
        const sR = mwsSplitCubic(r0, r1, r2, r3, tR);
        const sL = mwsSplitCubic(l0, l1, l2, l3, tL);
        const mix = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
        const covR = cfg.snowCov * (1.02 + rnd() * 0.12);
        const covL = cfg.snowCov * (0.82 + rnd() * 0.12);

        const pR0 = mix(mwsEvalCubic(r0, r1, r2, r3, tR * 0.82), mwsEvalQuad(midBot, botCtrlR, r3, tR * 0.82), covR * 0.72);
        const pR1 = mix(mwsEvalCubic(r0, r1, r2, r3, tR * 0.56), mwsEvalQuad(midBot, botCtrlR, r3, tR * 0.56), covR * 0.92);
        const cMid = [axTop + (axBot - axTop) * 0.5, yTop + (midBot[1] - yTop) * (covR * 0.94 + 0.06)];
        const pL1 = mix(mwsEvalCubic(l0, l1, l2, l3, tL * 0.56), mwsEvalQuad(midBot, botCtrlL, l3, tL * 0.56), covL * 0.88);
        const pL0 = mix(mwsEvalCubic(l0, l1, l2, l3, tL * 0.82), mwsEvalQuad(midBot, botCtrlL, l3, tL * 0.82), covL * 0.66);
        const creaseR = Math.min(pR1[1], cMid[1]) - tierH * 0.04;
        const creaseL = Math.min(pL1[1], cMid[1]) - tierH * 0.04;

        snowD = [
          `M${mwsN(sL[3][0])},${mwsN(sL[3][1])}`,
          `C${mwsN(sL[2][0])},${mwsN(sL[2][1])} ${mwsN(sL[1][0])},${mwsN(sL[1][1])} ${mwsN(sL[0][0])},${mwsN(sL[0][1])}`,
          `C${mwsN(sR[1][0])},${mwsN(sR[1][1])} ${mwsN(sR[2][0])},${mwsN(sR[2][1])} ${mwsN(sR[3][0])},${mwsN(sR[3][1])}`,
          `Q${mwsN(pR0[0])},${mwsN(pR0[1])} ${mwsN(pR1[0])},${mwsN(pR1[1])}`,
          `Q${mwsN((pR1[0] + cMid[0]) * 0.5)},${mwsN(creaseR)} ${mwsN(cMid[0])},${mwsN(cMid[1])}`,
          `Q${mwsN((pL1[0] + cMid[0]) * 0.5)},${mwsN(creaseL)} ${mwsN(pL1[0])},${mwsN(pL1[1])}`,
          `Q${mwsN(pL0[0])},${mwsN(pL0[1])} ${mwsN(sL[3][0])},${mwsN(sL[3][1])}Z`,
        ].join(' ');
      }
      tiers.push({ bodyD, snowD });
    }

    const twTop = H * 0.020, twBot = H * 0.038;
    const trunkTopY = baseY - trunkH - H * 0.08;
    const trunkD = `M${mwsN(cx - twTop)},${mwsN(trunkTopY)} L${mwsN(cx + twTop)},${mwsN(trunkTopY)} L${mwsN(cx + twBot)},${mwsN(baseY + 14)} L${mwsN(cx - twBot)},${mwsN(baseY + 14)}Z`;
    const gOpen = swayCls
      ? `<g class="mws-tree-sway ${swayCls}" style="--mws-ox:${mwsN(cx)}px;--mws-oy:${mwsN(baseY)}px">`
      : '<g>';
    const parts = [gOpen, `<path d="${trunkD}" fill="url(#mws-trunk)"/>`];
    for (let i = N - 1; i >= 0; i--) {
      parts.push(`<path d="${tiers[i].bodyD}" fill="${bodyFill}"/>`);
      if (tiers[i].snowD) {
        parts.push(`<path d="${tiers[i].snowD}" fill="url(#mws-snow-cap)"${snowOpacity < 1 ? ` opacity="${snowOpacity}"` : ''}/>`);
      }
    }
    parts.push('</g>');
    return parts.join('');
  }

  function buildFarTreeline(specs, seedBase = 700) {
    const segs = [];
    specs.forEach(([cx, baseY, H], idx) => {
      const rnd = mwsRng(seedBase + idx * 31);
      const W = H * (0.24 + rnd() * 0.08);
      const tiers = 3;
      const apexY = baseY - H;
      let d = `M${mwsN(cx)},${mwsN(apexY)}`;
      const rP = [], lP = [];
      for (let i = 0; i < tiers; i++) {
        const u = (i + 1) / tiers;
        const yTip = apexY + H * u;
        const w = W * (0.36 + 0.64 * u);
        rP.push([cx + w * (0.94 + rnd() * 0.12), yTip, cx + w * 0.42, yTip - H * 0.06]);
        lP.push([cx - w * (0.94 + rnd() * 0.12), yTip, cx - w * 0.42, yTip - H * 0.06]);
      }
      let px = cx, py = apexY;
      for (let i = 0; i < tiers; i++) {
        const [tx, ty, nx, ny] = rP[i];
        d += ` Q${mwsN(px + (tx - px) * 0.25)},${mwsN(py + (ty - py) * 0.65)} ${mwsN(tx)},${mwsN(ty)}`;
        if (i < tiers - 1) { d += ` Q${mwsN((tx + nx) * 0.5)},${mwsN(ny - 1.5)} ${mwsN(nx)},${mwsN(ny)}`; px = nx; py = ny; }
      }
      d += ` L${mwsN(lP[tiers - 1][0])},${mwsN(lP[tiers - 1][1])}`;
      for (let i = tiers - 1; i >= 0; i--) {
        const [tx, ty] = lP[i];
        const prevX = i === 0 ? cx : lP[i - 1][2];
        const prevY = i === 0 ? apexY : lP[i - 1][3];
        d += ` Q${mwsN(prevX + (tx - prevX) * 0.25)},${mwsN(prevY + (ty - prevY) * 0.65)} ${mwsN(prevX)},${mwsN(prevY)}`;
        if (i > 0) d += ` Q${mwsN((lP[i - 1][0] + prevX) * 0.5)},${mwsN(prevY - 1.5)} ${mwsN(lP[i - 1][0])},${mwsN(lP[i - 1][1])}`;
      }
      segs.push(d + 'Z');
    });
    return segs.join(' ');
  }

  function buildCrystalStars(seed = 2026) {
    const rnd = mwsRng(seed);
    const groups = [[], [], [], []];
    for (let i = 0; i < 28; i++) {
      // Держим звёзды правее левой зоны шпаргалки (x < 390 пропускаем) и вне луны
      const rightSide = i < 18;
      const x = rightSide ? 1320 + rnd() * 560 : 440 + rnd() * 880;
      const y = 66 + rnd() * (rightSide ? 320 : 210);
      if (Math.hypot(x - 1748, y - 152) < 92) continue;
      const op = mwsN(rightSide ? 0.36 + rnd() * 0.54 : 0.16 + rnd() * 0.26);
      let el;
      if (i < 5) {
        const r = mwsN(3.0 + rnd() * 2.2);
        el = `<path d="M${mwsN(x)},${mwsN(y - r)} Q${mwsN(x)},${mwsN(y)} ${mwsN(x + r)},${mwsN(y)} Q${mwsN(x)},${mwsN(y)} ${mwsN(x)},${mwsN(y + r)} Q${mwsN(x)},${mwsN(y)} ${mwsN(x - r)},${mwsN(y)} Q${mwsN(x)},${mwsN(y)} ${mwsN(x)},${mwsN(y - r)}Z" fill="#eef5f2" opacity="${op}"/>`;
      } else {
        el = `<circle cx="${mwsN(x)}" cy="${mwsN(y)}" r="${mwsN(0.8 + rnd() * 1.15)}" fill="#eef5f2" opacity="${op}"/>`;
      }
      groups[i % 4].push(el);
    }
    return groups.map((g, idx) => `<g class="mws-stars mws-stars-${idx + 1}">${g.join('')}</g>`).join('');
  }

  let sceneEl = null;
  let sceneMode = null;

  function buildWinterSceneHtml(mode) {
    const p = MWS_PAL[mode] || MWS_PAL.dark;
    const dark = mode === 'dark';

    const farHillY = (x) => {
      const nx = (x - 960) / 960;
      return 892 - 64 * Math.pow(Math.abs(nx), 1.65) + Math.sin(x * 0.0065) * 14;
    };
    const farTrees = [];
    const rFar = mwsRng(8821);
    for (let x = 60; x <= 1860; x += 48) {
      const dist = Math.abs(x - 960);
      if (dist < 320 && rFar() < 0.58) continue;
      const jx = x + (rFar() - 0.5) * 26;
      farTrees.push([jx, farHillY(jx) + 14, (dist > 420 ? 44 : 30) + rFar() * 34]);
    }
    const farTreelineD = buildFarTreeline(farTrees, 910);

    const midA = [
      { cx: 248,  baseY: 944, height: 158, type: 'spire',   seed: 1201 },
      { cx: 446,  baseY: 966, height: 112, type: 'sapling', seed: 1203 },
      { cx: 1385, baseY: 978, height: 96,  type: 'spire',   seed: 1205 },
      { cx: 1575, baseY: 952, height: 156, type: 'broad',   seed: 1207 },
    ];
    const midB = [
      { cx: 344,  baseY: 954, height: 134, type: 'broad',   seed: 1202 },
      { cx: 535,  baseY: 978, height: 88,  type: 'spire',   seed: 1204 },
      { cx: 1472, baseY: 966, height: 122, type: 'sapling', seed: 1206 },
      { cx: 1676, baseY: 940, height: 194, type: 'spire',   seed: 1208 },
    ];
    const midASvg = midA.map((s) => buildPineTree({ ...s, bodyFill: 'url(#mws-pine-mid)', snowOpacity: p.snowMidOp })).join('');
    const midBSvg = midB.map((s) => buildPineTree({ ...s, bodyFill: 'url(#mws-pine-mid)', snowOpacity: p.snowMidOp })).join('');

    // Левая роща чуть ниже (защита зоны прозрачной шпаргалки #mat-cheat-panel), правая — высокая главная кулиса
    const leftHero = [
      { cx: 26,  baseY: 1060, height: 332, type: 'spire',   seed: 101, swayCls: 'mws-sway-2' },
      { cx: 116, baseY: 1070, height: 274, type: 'broad',   seed: 202, swayCls: 'mws-sway-4' },
      { cx: 210, baseY: 1074, height: 218, type: 'spire',   seed: 303 },
      { cx: 294, baseY: 1080, height: 156, type: 'sapling', seed: 404 },
    ];
    const rightHero = [
      { cx: 1894, baseY: 1054, height: 472, type: 'spire',   seed: 606, swayCls: 'mws-sway-1' },
      { cx: 1798, baseY: 1066, height: 382, type: 'broad',   seed: 707, swayCls: 'mws-sway-3' },
      { cx: 1702, baseY: 1072, height: 304, type: 'spire',   seed: 808, swayCls: 'mws-sway-2' },
      { cx: 1620, baseY: 1078, height: 208, type: 'sapling', seed: 909 },
      { cx: 1552, baseY: 1084, height: 142, type: 'sapling', seed: 1010 },
    ];

    // Хрустальный серп луны чистым 2-дуговым <path> без <mask> (0% overhead композитора)
    const moonShape = dark
      ? `<circle cx="1748" cy="152" r="26" fill="#eef5f2" opacity="0.05"/>
         <path d="M1758,128 A26,26 0 1,0 1772,163 A21,21 0 1,1 1758,128 Z" fill="url(#mws-moon-disc)"/>`
      : `<circle cx="1748" cy="152" r="27" fill="url(#mws-moon-disc)" opacity="0.96"/>`;

    return `<aside id="mat-winter-scene" class="notranslate" aria-hidden="true">
      <div class="mws-aurora mws-aurora-a"></div>
      <div class="mws-aurora mws-aurora-b"></div>
      <div class="mws-mist mws-mist-far"></div>
      <svg class="mws-stage" xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">
        <defs>
          <radialGradient id="mws-moon-halo" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="${p.haloIn}"/>
            <stop offset="38%" stop-color="${p.haloMid}"/>
            <stop offset="100%" stop-color="rgba(255,255,255,0)"/>
          </radialGradient>
          <linearGradient id="mws-moon-disc" x1="0.85" y1="0.1" x2="0.15" y2="0.9">
            <stop offset="0%" stop-color="${p.moon}"/>
            <stop offset="100%" stop-color="${p.moonShade}"/>
          </linearGradient>
          <linearGradient id="mws-mtn-dark" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${p.mtnDark[0]}"/>
            <stop offset="100%" stop-color="${p.mtnDark[1]}"/>
          </linearGradient>
          <linearGradient id="mws-mtn-lit" x1="0.8" y1="0" x2="0.2" y2="1">
            <stop offset="0%" stop-color="${p.mtnLit[0]}"/>
            <stop offset="100%" stop-color="${p.mtnLit[1]}"/>
          </linearGradient>
          <linearGradient id="mws-hill-far" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${p.hillFar[0]}"/>
            <stop offset="100%" stop-color="${p.hillFar[1]}"/>
          </linearGradient>
          <linearGradient id="mws-hill-mid" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${p.hillMid[0]}"/>
            <stop offset="100%" stop-color="${p.hillMid[1]}"/>
          </linearGradient>
          <linearGradient id="mws-hill-near" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${p.hillNear[0]}"/>
            <stop offset="100%" stop-color="${p.hillNear[1]}"/>
          </linearGradient>
          <linearGradient id="mws-pine-mid" x1="0.7" y1="0" x2="0.3" y2="1">
            <stop offset="0%" stop-color="${p.pineMid[0]}"/>
            <stop offset="100%" stop-color="${p.pineMid[1]}"/>
          </linearGradient>
          <linearGradient id="mws-pine-hero" x1="0.72" y1="0" x2="0.28" y2="1">
            <stop offset="0%" stop-color="${p.pineHero[0]}"/>
            <stop offset="100%" stop-color="${p.pineHero[1]}"/>
          </linearGradient>
          <linearGradient id="mws-trunk" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stop-color="${p.trunk[1]}"/>
            <stop offset="65%" stop-color="${p.trunk[0]}"/>
            <stop offset="100%" stop-color="${p.trunk[1]}"/>
          </linearGradient>
          <linearGradient id="mws-snow-cap" x1="0.82" y1="0" x2="0.18" y2="1">
            <stop offset="0%" stop-color="${p.snowCap[0]}" stop-opacity="${p.snowCapOp[0]}"/>
            <stop offset="56%" stop-color="${p.snowCap[1]}" stop-opacity="${p.snowCapOp[1]}"/>
            <stop offset="100%" stop-color="${p.snowCap[2]}" stop-opacity="${p.snowCapOp[2]}"/>
          </linearGradient>
        </defs>
        ${dark ? `<svg x="0" y="0" width="100%" height="100%" viewBox="0 0 1920 1080" preserveAspectRatio="xMidYMin slice">${buildCrystalStars(2026)}</svg>` : ''}
        <svg x="0" y="0" width="100%" height="100%" viewBox="0 0 1920 1080" preserveAspectRatio="xMaxYMin meet">
          <circle cx="1748" cy="152" r="168" fill="url(#mws-moon-halo)"/>
          <circle cx="1748" cy="152" r="64" fill="url(#mws-moon-halo)" opacity="0.72"/>
          ${moonShape}
        </svg>
        <svg x="0" y="0" width="100%" height="100%" viewBox="0 0 1920 1080" preserveAspectRatio="xMidYMax slice">
          <path d="M-20,900 L145,742 L265,692 L420,774 L575,726 L765,812 L960,832 L1165,800 L1340,722 L1505,768 L1665,668 L1805,742 L1940,860 L1940,1100 L-20,1100Z" fill="url(#mws-mtn-dark)"/>
          <path d="M265,692 L420,774 L350,838 L292,754Z M575,726 L765,812 L655,848 L605,774Z M1340,722 L1505,768 L1435,842 L1365,770Z M1665,668 L1805,742 L1742,845 L1690,742Z" fill="url(#mws-mtn-lit)" opacity="0.74"/>
          <path d="M265,692 L420,774 M575,726 L765,812 M1340,722 L1505,768 M1665,668 L1805,742" fill="none" stroke="${p.mtnRim}" stroke-width="1.2"/>
          <path d="${farTreelineD}" fill="${p.treeline}" opacity="${dark ? 0.88 : 0.56}"/>
          <path d="M-20,842 C280,816 580,878 960,894 C1340,910 1640,816 1940,838 L1940,1100 L-20,1100Z" fill="url(#mws-hill-far)"/>
          <path d="M-20,842 C280,816 580,878 960,894 C1340,910 1640,816 1940,838" fill="none" stroke="${p.crustSoft}" stroke-width="1.4"/>
          <g class="mws-mid-sway mws-mid-a" opacity="${dark ? 0.92 : 0.88}">${midASvg}</g>
          <g class="mws-mid-sway mws-mid-b" opacity="${dark ? 0.92 : 0.88}">${midBSvg}</g>
          <path d="M-20,916 C320,888 620,970 960,974 C1300,978 1600,886 1940,912 L1940,1100 L-20,1100Z" fill="url(#mws-hill-mid)"/>
          <path d="M-20,916 C320,888 620,970 960,974 C1300,978 1600,886 1940,912" fill="none" stroke="${p.crust}" stroke-width="1.5"/>
          <path d="M-20,1014 C340,986 650,1036 960,1032 C1270,1028 1580,984 1940,1012 L1940,1100 L-20,1100Z" fill="url(#mws-hill-near)"/>
          <path d="M-20,1014 C340,986 650,1036 960,1032 C1270,1028 1580,984 1940,1012" fill="none" stroke="${p.crust}" stroke-width="1.7" opacity="0.82"/>
        </svg>
        <svg x="0" y="0" width="100%" height="100%" viewBox="0 0 1920 1080" preserveAspectRatio="xMinYMax meet">
          <g>${leftHero.map((s) => buildPineTree(s)).join('')}</g>
          <path d="M-20,1022 C95,1008 225,1030 355,1056 C425,1070 478,1078 520,1100 L-20,1100Z" fill="url(#mws-hill-near)"/>
          <path d="M-20,1022 C95,1008 225,1030 355,1056" fill="none" stroke="${p.crust}" stroke-width="1.6" opacity="0.74"/>
        </svg>
        <svg x="0" y="0" width="100%" height="100%" viewBox="0 0 1920 1080" preserveAspectRatio="xMaxYMax meet">
          <g>${rightHero.map((s) => buildPineTree(s)).join('')}</g>
          <path d="M1940,1018 C1825,1004 1695,1026 1565,1054 C1495,1069 1442,1076 1400,1100 L1940,1100Z" fill="url(#mws-hill-near)"/>
          <path d="M1940,1018 C1825,1004 1695,1026 1565,1054" fill="none" stroke="${p.crust}" stroke-width="1.6" opacity="0.74"/>
        </svg>
      </svg>
      <div class="mws-mist mws-mist-near"></div>
      <div class="mws-cheat-scrim"></div>
    </aside>`;
  }

  function mountScene() {
    if (!document.body) return;
    const mode = winterMode();
    if (sceneEl && sceneEl.isConnected && sceneMode === mode) return;
    if (sceneEl) sceneEl.remove();
    sceneMode = mode;
    const tpl = document.createElement('template');
    tpl.innerHTML = buildWinterSceneHtml(mode);
    sceneEl = tpl.content.firstElementChild;
    if (bgCanvas && bgCanvas.isConnected) bgCanvas.before(sceneEl);
    else document.body.prepend(sceneEl);
  }

  function unmountScene() {
    if (sceneEl) { sceneEl.remove(); sceneEl = null; }
    sceneMode = null;
  }

  let lastWinterOn = null;
  let lastMode = null;
  function syncTheme() {
    const on = isWinter();
    const m = on ? winterMode() : null;
    if (on === lastWinterOn && m === lastMode) return;
    if (lastMode && m && m !== lastMode) clearTags();
    lastWinterOn = on;
    lastMode = m;
    if (on) {
      sprites = null;
      spriteTheme = null;
      ensureCornerFrost();
      mountSnow();
      mountScene();
      scheduleScan(20, null);
    } else {
      clearCornerFrost();
      unmountScene();
      unmountSnow();
      clearTags();
    }
  }

  // Наблюдатель #1: ТОЛЬКО смена темы на <html> (без subtree!)
  new MutationObserver(syncTheme).observe(root, {
    attributes: true,
    attributeFilter: ['class', 'data-mat-winter'],
  });

  // Наблюдатель #2: появление новых узлов и переключение видимости внутри #wrap/body (без шторма от MathQuill курсора / draw / mat-tr)
  function startBodyObserver() {
    if (!document.body) return;
    new MutationObserver((muts) => {
      if (!isWinter()) return;
      let needsDyn = false;
      for (const m of muts) {
        if (m.target.nodeType === 1 && m.target.closest?.(SKIP_SEL)) continue;
        if (m.type === 'childList') {
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && !n.matches?.(SKIP_SEL)) {
              scheduleScan(90, n);
            }
          }
          needsDyn = true;
        } else if (m.type === 'attributes') {
          const el = m.target;
          if (el.id === 'progressBarPreviousButton' || el.id === 'progressBarNextButton'
              || el.id?.startsWith('stepButton-') || el.id?.startsWith('unitModules-')
              || el.classList?.contains('questionWidget-choiceLetterCircle')
              || el.classList?.contains('questionWidget-submitButton')
              || el.parentElement?.classList?.contains('questionWidget-healthFrame')) {
            needsDyn = true;
            if (el.id?.startsWith('unitModules-')) scheduleScan(60, el);
          } else if (el.classList?.contains('step') || el.classList?.contains('questionWidget')) {
            scheduleScan(60, el);
          }
        }
      }
      if (needsDyn) scheduleDynSync();
    }).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class'],
    });
  }

  window.addEventListener('resize', () => {
    activeSpotRect = null;
    if (bgCanvas) {
      resizeCanvases();
      if (reducedMotion()) renderFrame(0, 0);
    }
  }, { passive: true });

  document.addEventListener('visibilitychange', () => {
    if (!isWinter()) return;
    root.classList.toggle('mat-winter-paused', document.hidden);
    if (!document.hidden && !reducedMotion() && !rafId && bgCanvas) {
      lastTs = 0;
      rafId = requestAnimationFrame(tick);
    }
  });

  function boot() {
    syncTheme();
    startBodyObserver();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
