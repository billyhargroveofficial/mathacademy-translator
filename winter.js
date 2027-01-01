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
  const SKIP_SEL = '[data-mat-draw],[data-mat-cheat],[data-mat-calc],[data-mat-gem],#mat-badge,#mat-w-probe,#mat-winter-scene,#mat-winter-bg,#mat-winter-fg,mjx-container,.MathJax,.katex,.mq-math-mode,.mq-editable-field,.calcw,.CtxtMenu_Menu,.CtxtMenu_Info,svg,img,canvas,script,style,link,meta';

  const isWinter = () => root.classList.contains('mat-winter');
  const isAndroid = () => !!window.__matAndroidInk || root.classList.contains('mat-android');
  const isMobileBrowser = () => isAndroid() || (typeof matchMedia === 'function' && matchMedia('(pointer: coarse) and (hover: none)').matches);
  const winterMode = () => root.getAttribute('data-mat-winter') === 'light' ? 'light' : 'dark';
  const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  function syncFocusMode() {
    const p = location.pathname;
    const focus = /(?:^|\/)(?:tasks|topics|exams|diagnostics|quizzes|lessons|reviews|assessments|tests)\b/i.test(p);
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
      fog.addColorStop(0, 'rgba(148, 197, 240, 0.16)');
      fog.addColorStop(0.26, 'rgba(164, 206, 244, 0.085)');
      fog.addColorStop(0.58, 'rgba(180, 214, 246, 0.032)');
      fog.addColorStop(0.84, 'rgba(196, 222, 248, 0.008)');
      fog.addColorStop(1, 'rgba(200, 224, 248, 0)');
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
      const op = dark ? (0.032 + rnd() * 0.035) : (0.032 + rnd() * 0.036);
      patch.addColorStop(0, dark ? `rgba(255,255,255,${op.toFixed(3)})` : `rgba(148,197,240,${op.toFixed(3)})`);
      patch.addColorStop(1, dark ? 'rgba(255,255,255,0)' : 'rgba(164,206,244,0)');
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
      rimGrad.addColorStop(0, 'rgba(96, 158, 218, 0.28)');
      rimGrad.addColorStop(0.48, 'rgba(132, 184, 232, 0.11)');
      rimGrad.addColorStop(1, 'rgba(160, 202, 240, 0)');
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
        g.strokeStyle = `rgba(255, 255, 255, ${(alpha * 0.85).toFixed(3)})`;
        g.lineWidth = lw + 0.45;
        g.beginPath(); g.moveTo(x0 + 0.55, y0 + 0.65); g.lineTo(x1 + 0.55, y1 + 0.65); g.stroke();
        g.strokeStyle = `rgba(104, 160, 216, ${(alpha * 0.72).toFixed(3)})`;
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
        : (rnd() > 0.28 ? `rgba(104, 160, 216, ${(op * 0.78).toFixed(3)})` : `rgba(255, 255, 255, ${Math.min(0.95, op * 1.75).toFixed(3)})`);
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
      const op = fade * (dark ? (0.28 + rnd() * 0.32) : (0.20 + rnd() * 0.24));
      g.save();
      g.translate(px, py);
      g.strokeStyle = dark ? `rgba(255,255,255,${op.toFixed(3)})` : `rgba(96,156,216,${(op * 0.85).toFixed(3)})`;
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
    if (isMobileBrowser()) return;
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
      g.strokeStyle = 'rgba(116, 168, 220, 0.68)';
      g.lineWidth = Math.max(0.85, size * 0.145);
      traceCrystal();
    } else {
      g.strokeStyle = 'rgba(235, 246, 255, 0.96)';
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
        gr.addColorStop(0, 'rgba(142, 188, 232, 0.44)');
        gr.addColorStop(0.50, 'rgba(162, 202, 240, 0.18)');
        gr.addColorStop(1, 'rgba(162, 202, 240, 0)');
      } else {
        gr.addColorStop(0, 'rgba(128, 178, 226, 0.72)');
        gr.addColorStop(softness, 'rgba(154, 198, 238, 0.34)');
        gr.addColorStop(1, 'rgba(154, 198, 238, 0)');
      }
    } else {
      if (isBokeh) {
        gr.addColorStop(0, 'rgba(236, 247, 255, 0.88)');
        gr.addColorStop(0.28, 'rgba(218, 238, 255, 0.42)');
        gr.addColorStop(0.65, 'rgba(196, 226, 252, 0.10)');
        gr.addColorStop(1, 'rgba(255, 255, 255, 0)');
      } else {
        gr.addColorStop(0, 'rgba(240, 249, 255, 0.96)');
        gr.addColorStop(softness, 'rgba(214, 236, 254, 0.44)');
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
    if (isMobileBrowser() || !document.body) return;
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
  let spotRule = null;
  let pendingX = 0, pendingY = 0;

  function ensureSpotRule() {
    if (spotRule && spotRule.parentStyleSheet?.ownerNode?.isConnected) return spotRule;
    let styleEl = document.getElementById('mat-winter-spot-style');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'mat-winter-spot-style';
      styleEl.textContent = 'html.mat-winter [data-mat-w-spot-active="1"], html.mat-winter [data-mat-w-spot-active="1"]::before, html.mat-winter [data-mat-w-spot-active="1"]::after { --mx: -999px; --my: -999px; }';
      (document.head || document.documentElement).appendChild(styleEl);
    }
    try {
      spotRule = styleEl.sheet?.cssRules?.[0] || null;
    } catch {
      spotRule = null;
    }
    return spotRule;
  }

  function setSpotCoords(x, y) {
    const rule = ensureSpotRule();
    if (!rule) return;
    rule.style.setProperty('--mx', x);
    rule.style.setProperty('--my', y);
  }

  function setActiveSpot(el) {
    if (activeSpotEl && activeSpotEl !== el) {
      activeSpotEl.removeAttribute('data-mat-w-spot-active');
    }
    activeSpotEl = el || null;
    if (activeSpotEl) {
      ensureSpotRule();
      activeSpotEl.setAttribute('data-mat-w-spot-active', '1');
      activeSpotRect = activeSpotEl.getBoundingClientRect();
    } else {
      activeSpotRect = null;
      if (spotRule) setSpotCoords('-999px', '-999px');
    }
  }

  function attachSpotlight(el) {
    if (isMobileBrowser()) return;
    if (el.getAttribute('data-mat-w-spot') !== '1') el.setAttribute('data-mat-w-spot', '1');
    if (spotlightEls.has(el)) return;
    spotlightEls.add(el);
    el.addEventListener('pointerenter', () => {
      if (!isWinter()) return;
      setActiveSpot(el);
    }, { passive: true });
    el.addEventListener('pointerleave', (e) => {
      if (!isWinter()) return;
      el.removeAttribute('data-mat-w-spot-active');
      const outer = e.relatedTarget?.closest?.('[data-mat-w-spot="1"]');
      if (outer && outer !== el) {
        setActiveSpot(outer);
      } else if (activeSpotEl === el) {
        setActiveSpot(null);
      }
    }, { passive: true });
  }

  if (!isMobileBrowser()) {
    window.addEventListener('pointermove', (e) => {
      if (!activeSpotEl || !isWinter()) return;
      pendingX = e.clientX;
      pendingY = e.clientY;
      if (!spotRaf) {
        spotRaf = requestAnimationFrame(() => {
          spotRaf = 0;
          if (!activeSpotEl || !activeSpotEl.isConnected) { setActiveSpot(null); return; }
          if (!activeSpotRect) activeSpotRect = activeSpotEl.getBoundingClientRect();
          setSpotCoords(
            `${(pendingX - activeSpotRect.left).toFixed(1)}px`,
            `${(pendingY - activeSpotRect.top).toFixed(1)}px`
          );
        });
      }
    }, { passive: true });

    window.addEventListener('scroll', () => { activeSpotRect = null; }, { passive: true });
  }

  function runSpringChoreography() {
    if (isMobileBrowser() || !isWinter() || reducedMotion()) return;
    const rawEase = getComputedStyle(root).getPropertyValue('--mw-spring-smooth').trim();
    const easeSmooth = (rawEase && (typeof CSS === 'undefined' || !CSS.supports || CSS.supports('animation-timing-function', rawEase)))
      ? rawEase
      : 'cubic-bezier(0.22, 1, 0.36, 1)';

    const cards = Array.from(document.querySelectorAll('.sidebarFrame, [id^="task-"], div.step, div.questionWidget, div.unit'));
    // Фаза READ: считываем геометрию всех карточек до любых DOM-записей (0 layout thrashing)
    const rects = cards.map((el) => animatedEls.has(el) ? null : el.getBoundingClientRect());
    const vh = window.innerHeight;
    let idx = 0;
    for (let i = 0; i < cards.length; i++) {
      const el = cards[i];
      attachSpotlight(el);
      const r = rects[i];
      if (!r || r.height === 0 || r.width === 0) continue;
      animatedEls.add(el);
      if (r.top > vh + 120) continue;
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
    if (!str) return null;
    const s = str.trim().toLowerCase();
    if (!s || s === 'transparent' || s === 'rgba(0, 0, 0, 0)' || s === 'rgba(0,0,0,0)') return null;
    if (s === 'green') return [0, 128, 0, 1];
    if (s === 'red') return [255, 0, 0, 1];
    if (s === 'white') return [255, 255, 255, 1];
    if (s === 'black') return [0, 0, 0, 1];
    if (s[0] === '#') {
      if (s.length === 4) {
        const r = parseInt(s[1] + s[1], 16), g = parseInt(s[2] + s[2], 16), b = parseInt(s[3] + s[3], 16);
        return (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) ? null : [r, g, b, 1];
      }
      if (s.length === 7) {
        const r = parseInt(s.slice(1, 3), 16), g = parseInt(s.slice(3, 5), 16), b = parseInt(s.slice(5, 7), 16);
        return (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) ? null : [r, g, b, 1];
      }
      return null;
    }
    const m = s.match(/rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/);
    if (!m) return null;
    let a = 1;
    if (m[4] != null) a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    if (!Number.isFinite(a) || a < 0.05) return null;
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
  let scanGen = 0;

  function clearTags() {
    scanGen++;
    activeChunkedFullScan = false;
    scannedEls = new WeakSet();
    activeSpotEl = null;
    activeSpotRect = null;
    if (spotRule) setSpotCoords('-999px', '-999px');
    const attrs = ['data-mat-w', 'data-mat-w-ink', 'data-mat-w-bd', 'data-mat-w-m', 'data-mat-w-dis', 'data-mat-w-step', 'data-mat-w-current', 'data-mat-w-qseg', 'data-mat-w-qcur', 'data-mat-w-warn', 'data-mat-w-choice', 'data-mat-w-row', 'data-mat-w-health', 'data-mat-w-open', 'data-mat-w-spot', 'data-mat-w-spot-active'];
    for (const el of document.querySelectorAll(attrs.map((a) => `[${a}]`).join(','))) {
      for (const a of attrs) el.removeAttribute(a);
      el.style.removeProperty('--mx');
      el.style.removeProperty('--my');
    }
  }

  const STATIC_EXACT_SKIP = '#header, #stepsFrame, #stepsFrame > div, #progressBar, #progressBarPreviousButton, #progressBarNextButton, #exitButton, [id^="stepButton-"], #questions, table#buttonBar, table#buttonBar *, #timer, [id*="timer" i], [class*="timer" i], table.choicesTable, table.choicesTable td:first-child > div, #dailyGoalProgressBarFrame, #dailyGoalProgressBarFrame > div, [id^="day"], #courseProgress > div, #estimatedCompletion span, .button, a.button, .continueButton, .questionWidget-submitButton, .questionWidget-skipButton, #i406, #i701, #i403, #i188, #i190, #i1071, .enabledButton, .c281, .c110, .questionWidget-choiceLetterCircle, .questionWidget-healthFrame, .questionWidget-healthFrame *, .selectListFrame, .selectListOptions, .selectListOption, div.selectList > div:first-child:not(.selectListOptions), .selected, #confirmationDialog, #processingDialog, #flagContentDialog, #messageBox, #supportDialog, #xpGoalsDialog, #courseDialog, #i672, #i884, #coursesMenu, #userMenu, #adminMenu, #contentMenu, #i473, #i495, #i496, [data-mat-w="help-menu"], [data-mat-w="task-done"], div.menu, [data-mat-w="tooltip"], div.unitProgressBarFrame, div.unitProgressBarFrame table, .mathIcon, [class^="matheditor-"], .matheditor-wrapper-answer, .taskProgressBarFrame, .taskProgressBarFrame *, .leagueLevelColorFrame, .leagueLevelColorFrame *, .sidebarFrame div.course, .c75, .difficultyEasy, .difficultyModerate, .difficultyHard';
  const GLASS_CARDS_SEL = '.sidebarFrame, [id^="task-"], .step, .question, .questionWidget, .unit, #courseProgress > div, div.taskCompleted, [data-mat-w="task-done"]';
  const CTA_ANCESTOR_SEL = '.selectListOptions .selected, .selectListOption.selected, .button, a.button, .continueButton, .questionWidget-submitButton, #i406, #i701, #i190, #i1071.enabledButton, .enabledButton, [data-mat-w="cta"]';
  const TIMER_SEL = 'table#buttonBar td:not(#buttons), table#buttonBar td:not(#buttons) *, #timer, [id*="timer" i], [class*="timer" i]';
  const LOW_TIME_RE = /(?:^|\s)(?:<\s*1\s*(?:min|мин)|less\s+than\s+(?:1|a)\s+min(?:ute)?s?|меньше(?:\s+1)?\s+мин(?:уты|ут)?(?=$|[\s.,!?:;)])|(?:0?0:)?0?0:[0-5]\d(?![:\d])|time(?:'s| is)?\s+(?:up|expired)|время\s+вышло)|^(?:(?:осталось(?:\s+времени\s*:)?|time\s+(?:remaining|left)\s*:)\s*)?(?:~?\s*0\s*(?:h(?:ou)?r?s?|ч)(?:\s*,\s*|\s+))?(?:~?\s*0\s*(?:min(?:ute)?s?|мин|m)(?:\s*,\s*|\s+))?~?\s*[0-5]?\d\s*(?:sec(?:ond)?s?|сек|s)(?=$|[\s.,!?:;)])/i;
  const SELECT_PLACEHOLDER_RE = /^(?:select(?:\s+an?\s+option|\s+one|\s+answer)?|choose(?:\s+one)?|выберите(?:\s+вариант|\s+ответ)?|--+|—+|\.{2,}|…)$/i;
  const QUIZ_SUBMIT_RE = /submit|finish|complete|end\s+(?:quiz|test|exam)|отправить|завершить|сдать/i;
  const QUIZ_PREV_RE = /^(?:prev(?:ious)?|back|назад|предыдущ)/i;
  const QUIZ_NEXT_RE = /^(?:next|далее|вперёд|следующ)/i;
  const MODAL_SEL = '#confirmationDialog, #processingDialog, #flagContentDialog, #messageBox, #supportDialog, #xpGoalsDialog, #courseDialog, #knowledgeGraph, [id^="knowledgeGraph"], #i884, #coursesMenu, #userMenu, #adminMenu, #contentMenu, #i473, #i495, [data-mat-w="help-menu"], [role="dialog"], [id$="Dialog"]';

  function findQuizSegBar(seg) {
    if (!seg || seg.tagName !== 'DIV' || seg.children.length < 2) return null;
    for (let j = seg.children.length - 1; j >= 0; j--) {
      const ch = seg.children[j];
      if (ch.tagName === 'DIV' && ch.childElementCount === 0 && ch.textContent.trim() === '') return ch;
    }
    return null;
  }

  function getQuizProgressBar() {
    const q = document.getElementById('questions');
    if (!q) return null;
    const qCount = q.querySelectorAll(':scope > div.question').length;
    for (let p = q.previousElementSibling; p; p = p.previousElementSibling) {
      if (p.tagName !== 'DIV' || p.children.length < 3) continue;
      if (qCount > 0 && p.children.length !== qCount + 2) continue;
      let ok = true;
      for (let i = 1; i < p.children.length - 1; i++) {
        const seg = p.children[i];
        if (!findQuizSegBar(seg)) {
          ok = false;
          break;
        }
      }
      if (ok) return p;
    }
    return null;
  }

  function isQuizChromeNode(el, qProg) {
    if (qProg && (el === qProg || qProg.contains(el))) return true;
    if (el.parentElement === document.body && el.tagName === 'DIV') {
      const q = document.getElementById('questions');
      if (q && el.contains(q)) return true;
      const bb = document.getElementById('buttonBar');
      if (bb && el.contains(bb)) return true;
    }
    return false;
  }

  function setAttrIfChanged(el, name, val) {
    if (val == null) {
      if (el.hasAttribute(name)) el.removeAttribute(name);
    } else if (el.getAttribute(name) !== val) {
      el.setAttribute(name, val);
    }
  }

  let cachedSheetSig = '';
  const sheetRuleCache = new WeakMap();
  const classProbeCache = new Map();
  let probeHost = null;
  let siteCls = { selected: new Set(), qCurrent: new Set(), qDone: new Set(), btnDisabled: new Set(), correct: new Set(), incorrect: new Set(), flagged: new Set(), caretDisabled: new Set(), tooltip: new Set(), warnRed: new Set() };

  function ensureProbeHost() {
    if (probeHost && probeHost.isConnected) return probeHost;
    if (!document.body) return null;
    probeHost = document.getElementById('mat-w-probe');
    if (!probeHost) {
      probeHost = document.createElement('div');
      probeHost.id = 'mat-w-probe';
      probeHost.setAttribute('aria-hidden', 'true');
      probeHost.style.cssText = 'contain:strict;position:fixed;left:-9999px;top:-9999px;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;--white-color:#ffffff;--dark-blue-color:#1e194e;--blue-color:#096bb7;--light-blue-color:#00a5ff;--blue-gray-color:#f0f4f8;--green-gray-color:#f0f7f0;--green-color:#008000;--dark-green-color:#006400;--red-color:#dc2626;--dark-text-gray-color:#404040;--text-gray-color:#808080;--light-text-gray-color:#a0a0a0;--border-gray-color:#e0e0e0;--hover-gray-color:#f5f5f5;color:#404040;';
      document.body.appendChild(probeHost);
    }
    return probeHost;
  }

  function probeClassBatch(pairs) {
    if (!pairs || !pairs.length) return;
    const unseen = [];
    const seenKeys = new Set();
    for (let i = 0; i < pairs.length; i++) {
      const tag = pairs[i][0];
      const cls = pairs[i][1];
      const key = `${tag}:${cls}`;
      if (classProbeCache.has(key) || seenKeys.has(key)) continue;
      seenKeys.add(key);
      unseen.push([tag, cls, key]);
    }
    if (!unseen.length) return;
    const host = ensureProbeHost();
    if (!host) return;
    const frag = document.createDocumentFragment();
    const nodes = [];
    for (let i = 0; i < unseen.length; i++) {
      const tag = unseen[i][0];
      let el;
      if (tag === 'tr' || tag === 'td') {
        const tbl = document.createElement('table');
        const tr = document.createElement('tr');
        if (tag === 'tr') {
          tr.className = unseen[i][1];
          el = tr;
        } else {
          const td = document.createElement('td');
          td.className = unseen[i][1];
          tr.appendChild(td);
          el = td;
        }
        tbl.appendChild(tr);
        frag.appendChild(tbl);
      } else {
        el = document.createElement(tag);
        el.className = unseen[i][1];
        frag.appendChild(el);
      }
      nodes.push(el);
    }
    host.appendChild(frag);
    for (let i = 0; i < nodes.length; i++) {
      const tag = unseen[i][0];
      const key = unseen[i][2];
      const cs = getComputedStyle(nodes[i]);
      const bg = parseRgb(cs.backgroundColor);
      const col = parseRgb(cs.color);
      const bdCol = parseRgb(cs.borderTopColor || cs.borderColor);
      const bgImg = cs.backgroundImage || '';
      const cur = cs.cursor || '';
      const pos = cs.position;
      const z = parseInt(cs.zIndex, 10) || 0;
      const info = {
        qCurrent: false,
        qDone: false,
        selected: false,
        btnDisabled: false,
        correct: false,
        incorrect: false,
        flagged: false,
        caretDisabled: false,
        tooltip: false,
        warnRed: false,
        lbSelf: false,
      };
      const colLuma = col ? (0.299 * col[0] + 0.587 * col[1] + 0.114 * col[2]) : -1;
      if (col && col[0] > col[1] + 45 && col[0] > col[2] + 45) {
        info.warnRed = true;
      }
      if (bg) {
        const bgLuma = 0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2];
        const bgSpan = Math.max(bg[0], bg[1], bg[2]) - Math.min(bg[0], bg[1], bg[2]);
        if (pos === 'absolute' && z >= 100 && bg[0] < 50 && bg[1] < 45 && bg[2] >= 60 && bg[2] <= 115) {
          info.tooltip = true;
        }
        if (tag === 'tr' && bg[3] >= 0.4 && (bg[0] > 180 || bg[1] > 180 || bg[2] > 180) && !(bg[0] > 248 && bg[1] > 248 && bg[2] > 248)) {
          info.lbSelf = true;
        }
        if (tag !== 'span' && bg[3] >= 0.4) {
          if (bg[1] > bg[0] + 25 && bg[1] > bg[2] + 20) info.correct = true;
          else if (bg[0] > bg[1] + 40 && bg[0] > bg[2] + 40) info.incorrect = true;
          else if (bg[0] > 180 && bg[1] > 100 && bg[1] < 210 && bg[2] < 90) info.flagged = true;
          else if (isBlueTint(bg[0], bg[1], bg[2]) && bg[1] >= 140 && bg[2] >= 220) info.qCurrent = true;
          else if (!info.tooltip && isBlueTint(bg[0], bg[1], bg[2]) && bgLuma < 155) info.qDone = true;
          else if (bgSpan < 15 && bg[0] >= 45 && bg[0] <= 95 && bg[1] >= 45 && bg[1] <= 95 && bg[2] >= 45 && bg[2] <= 95 && colLuma >= 235) info.selected = true;
          else if (cur !== 'pointer' && bgSpan < 15 && bg[0] >= 180 && bg[0] <= 242 && bg[1] >= 180 && bg[1] <= 242 && bg[2] >= 180 && bg[2] <= 242) info.btnDisabled = true;
        }
      }
      if (tag !== 'span' && !info.correct && !info.incorrect && bdCol && col) {
        if (bdCol[1] > bdCol[0] + 25 && bdCol[1] > bdCol[2] + 20 && col[1] > col[0] + 25 && col[1] > col[2] + 20) {
          info.correct = true;
        } else if (bdCol[0] > bdCol[1] + 40 && bdCol[0] > bdCol[2] + 40 && col[0] > col[1] + 40 && col[0] > col[2] + 40) {
          info.incorrect = true;
        }
      }
      if (tag !== 'span' && bgImg.includes('caret') && (bgImg.includes('disabled') || cur === 'default')) {
        info.caretDisabled = true;
      }
      classProbeCache.set(key, info);
    }
    host.textContent = '';
  }

  function probeTagFor(el) {
    const t = (el?.tagName || '').toLowerCase();
    return (t === 'span' || t === 'td' || t === 'tr' || t === 'b' || t === 'strong' || t === 'p') ? t : 'div';
  }

  function collectProbePairs(el, out, allowAnyClass = false) {
    if (!el || !el.classList || !el.classList.length) return;
    const tag = probeTagFor(el);
    const sem = [];
    const cList = [];
    for (const c of el.classList) {
      if (/^c\d+$/.test(c)) {
        out.push([tag, c]);
        cList.push(c);
      } else if (!c.startsWith('mat-')) {
        sem.push(c);
        if (allowAnyClass) out.push([tag, c]);
      }
    }
    if (sem.length && cList.length) {
      const semJoined = sem.join(' ');
      for (const c of cList) out.push([tag, `${semJoined} ${c}`]);
    }
  }

  function computeSheetSig() {
    let totalRules = 0;
    let count = 0;
    for (const ss of document.styleSheets) {
      const ownerId = ss.ownerNode && ss.ownerNode.id;
      if (ownerId && ownerId.startsWith('mat-')) continue;
      if (ss.href && !/mathacademy\.com/i.test(ss.href)) continue;
      if (ss.href && ss.href.includes('/__mat_assets__/')) continue;
      try {
        totalRules += ss.cssRules.length;
        count++;
      } catch {}
    }
    return count + ':' + totalRules;
  }

  function getSiteClasses() {
    let totalRules = 0;
    const sheets = [];
    for (const ss of document.styleSheets) {
      const ownerId = ss.ownerNode && ss.ownerNode.id;
      if (ownerId && ownerId.startsWith('mat-')) continue;
      if (ss.href && !/mathacademy\.com/i.test(ss.href)) continue;
      if (ss.href && ss.href.includes('/__mat_assets__/')) continue;
      try {
        const len = ss.cssRules.length;
        totalRules += len;
        sheets.push([ss, len]);
      } catch {}
    }
    const sig = sheets.length + ':' + totalRules;
    if (sig === cachedSheetSig) return siteCls;
    const selected = new Set();
    const qCurrent = new Set();
    const qDone = new Set();
    const btnDisabled = new Set();
    const correct = new Set();
    const incorrect = new Set();
    const flagged = new Set();
    const caretDisabled = new Set();
    const tooltip = new Set();
    const warnRed = new Set();
    for (const [ss, len] of sheets) {
      let parsed = sheetRuleCache.get(ss);
      if (!parsed || parsed.len !== len) {
        parsed = { len, selected: [], qCurrent: [], qDone: [], btnDisabled: [], correct: [], incorrect: [], flagged: [], caretDisabled: [], tooltip: [], warnRed: [] };
        let rules;
        try { rules = ss.cssRules; } catch { continue; }
        for (const r of rules) {
          if (!r.selectorText || !r.style) continue;
          const parts = r.selectorText.split(',');
          for (const rawPart of parts) {
            const m = /(?:^|[\s>+~.\]]|#i\d+)(div|span|td|tr|b|strong|p)?\.(c\d+)(?:\s+(?:b|span|strong))?$/.exec(rawPart.trim());
            if (!m) continue;
            const tag = m[1] || '', cls = m[2];
            const bg = r.style.backgroundColor || '';
            const col = r.style.color || '';
            const colRgb = parseRgb(col);
            if (/--red-color/i.test(col) || (colRgb && colRgb[0] > colRgb[1] + 45 && colRgb[0] > colRgb[2] + 45)) {
              parsed.warnRed.push(cls);
            }
            if (tag !== 'span') {
              const bgRgb = parseRgb(bg);
              const bgSpan = bgRgb ? (Math.max(bgRgb[0], bgRgb[1], bgRgb[2]) - Math.min(bgRgb[0], bgRgb[1], bgRgb[2])) : 999;
              if (bg === 'rgb(64, 64, 64)' && (col === 'rgb(255, 255, 255)' || col === 'white')) parsed.selected.push(cls);
              else if (bg === 'rgb(0, 165, 255)' || /--light-blue-color/.test(bg)) parsed.qCurrent.push(cls);
              else if (bg === 'rgb(9, 107, 183)' || /--blue-color/.test(bg)) parsed.qDone.push(cls);
              else if (bgRgb) {
                const bgLuma = 0.299 * bgRgb[0] + 0.587 * bgRgb[1] + 0.114 * bgRgb[2];
                if (bgRgb[1] > bgRgb[0] + 25 && bgRgb[1] > bgRgb[2] + 20) parsed.correct.push(cls);
                else if (bgRgb[0] > bgRgb[1] + 40 && bgRgb[0] > bgRgb[2] + 40) parsed.incorrect.push(cls);
                else if (bgRgb[0] > 180 && bgRgb[1] > 100 && bgRgb[1] < 210 && bgRgb[2] < 90) parsed.flagged.push(cls);
                else if (isBlueTint(bgRgb[0], bgRgb[1], bgRgb[2]) && bgRgb[1] >= 140 && bgRgb[2] >= 220) parsed.qCurrent.push(cls);
                else if (isBlueTint(bgRgb[0], bgRgb[1], bgRgb[2]) && bgLuma < 155) parsed.qDone.push(cls);
                else if (r.style.cursor !== 'pointer' && bgSpan < 15 && bgRgb[0] >= 180 && bgRgb[0] <= 242) parsed.btnDisabled.push(cls);
              }
              const bgImg = r.style.backgroundImage || '';
              if (bgImg.includes('caret') && (bgImg.includes('disabled') || r.style.cursor === 'default')) {
                parsed.caretDisabled.push(cls);
              }
            }
            if (r.style.position === 'absolute' && (bg === 'rgb(30, 25, 78)' || /--dark-blue-color/.test(bg)) && parseInt(r.style.zIndex, 10) >= 100) {
              parsed.tooltip.push(cls);
            }
          }
        }
        sheetRuleCache.set(ss, parsed);
      }
      for (const c of parsed.selected) selected.add(c);
      for (const c of parsed.qCurrent) qCurrent.add(c);
      for (const c of parsed.qDone) qDone.add(c);
      for (const c of parsed.btnDisabled) btnDisabled.add(c);
      for (const c of parsed.correct) correct.add(c);
      for (const c of parsed.incorrect) incorrect.add(c);
      for (const c of parsed.flagged) flagged.add(c);
      for (const c of parsed.caretDisabled) caretDisabled.add(c);
      for (const c of parsed.tooltip) tooltip.add(c);
      for (const c of parsed.warnRed) warnRed.add(c);
    }
    cachedSheetSig = sig;
    siteCls = { selected, qCurrent, qDone, btnDisabled, correct, incorrect, flagged, caretDisabled, tooltip, warnRed };
    return siteCls;
  }

  function hasClassFlag(el, flag, sc) {
    if (!el || !el.classList || !el.classList.length) return false;
    const tag = probeTagFor(el);
    const set = sc && sc[flag];
    let semJoined = '';
    for (const c of el.classList) {
      if (set && set.has(c)) return true;
      const p = classProbeCache.get(`${tag}:${c}`);
      if (p && p[flag]) return true;
      if (!/^c\d+$/.test(c) && !c.startsWith('mat-')) {
        semJoined = semJoined ? `${semJoined} ${c}` : c;
      }
    }
    if (semJoined) {
      for (const c of el.classList) {
        if (!/^c\d+$/.test(c)) continue;
        const p = classProbeCache.get(`${tag}:${semJoined} ${c}`);
        if (p && p[flag]) return true;
      }
    }
    return false;
  }

  function isQuizQuestionAnswered(qEl, sc) {
    if (!qEl) return false;
    const isFieldVis = (n) => !n.hidden && n.style.display !== 'none' && getComputedStyle(n).display !== 'none';
    let hasChoiceGroup = false;
    let choiceAnswered = false;
    for (const c of qEl.querySelectorAll('div.questionWidget-choiceLetterCircle, table.choicesTable td:first-child > div')) {
      if (!isFieldVis(c)) continue;
      hasChoiceGroup = true;
      const bg = parseRgb(c.style.backgroundColor);
      const isFilled = !!(bg && bg[3] > 0.2 && (bg[0] + bg[1] + bg[2]) < 680);
      if (c.classList.contains('selected') || hasClassFlag(c, 'selected', sc) || c.getAttribute('aria-checked') === 'true' || isFilled) {
        choiceAnswered = true;
      }
    }
    for (const inp of qEl.querySelectorAll('input[type="checkbox"], input[type="radio"]')) {
      if (!isFieldVis(inp)) continue;
      hasChoiceGroup = true;
      if (inp.checked) choiceAnswered = true;
    }
    let fieldTotal = 0;
    let fieldFilled = 0;
    for (const f of qEl.querySelectorAll('.mq-editable-field')) {
      if (f.parentElement?.closest('.mq-editable-field')) continue;
      if (!isFieldVis(f)) continue;
      fieldTotal++;
      if (!f.classList.contains('mq-empty')) {
        const rb = f.querySelector('.mq-root-block');
        if (rb && rb.textContent.replace(/[\s\u200B\uFEFF]/g, '').length > 0) fieldFilled++;
      }
    }
    for (const inp of qEl.querySelectorAll('input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="checkbox"]):not([type="radio"]), textarea')) {
      if (inp.closest('.mq-editable-field')) continue;
      if (!isFieldVis(inp)) continue;
      fieldTotal++;
      if ((inp.value || '').trim().length > 0) fieldFilled++;
    }
    for (const sel of qEl.querySelectorAll('select')) {
      if (!isFieldVis(sel)) continue;
      fieldTotal++;
      if (sel.selectedIndex > 0 && (sel.value || '').trim().length > 0) fieldFilled++;
    }
    for (const slRoot of qEl.querySelectorAll('.selectList')) {
      if (!isFieldVis(slRoot)) continue;
      fieldTotal++;
      const sl = slRoot.querySelector('.selectListOptions .selectListOption.selected, .selectListOptions div.selected');
      if (sl) {
        const slTxt = (sl.textContent || '').trim();
        const hasMath = !!sl.querySelector('mjx-container, svg, img, .MathJax');
        if (hasMath || (slTxt.length > 0 && !SELECT_PLACEHOLDER_RE.test(slTxt))) {
          fieldFilled++;
        }
      }
    }
    return (hasChoiceGroup ? choiceAnswered : true)
      && (fieldTotal > 0 ? fieldFilled === fieldTotal : (hasChoiceGroup && choiceAnswered));
  }

  function syncTimerWarnOnly(outOps = null) {
    if (!isWinter()) return;
    const sc = getSiteClasses();
    const timerNodes = document.querySelectorAll(TIMER_SEL);
    if (!timerNodes.length) return;
    const probePairs = [];
    for (const tn of timerNodes) collectProbePairs(tn, probePairs, true);
    probeClassBatch(probePairs);
    const ops = outOps || [];
    for (const tn of timerNodes) {
      const rawInlineCol = tn.style.color || '';
      const inlineCol = parseRgb(rawInlineCol);
      const isInlineRed = !!(inlineCol && inlineCol[0] > inlineCol[1] + 45 && inlineCol[0] > inlineCol[2] + 45)
        || /--red-color|crimson|firebrick|darkred|orangered/i.test(rawInlineCol);
      const cls = tn.className || '';
      const txt = (tn.textContent || '').trim();
      const semanticLow = txt.length > 0 && txt.length < 48 && LOW_TIME_RE.test(txt);
      const warn = isInlineRed || /(?:warn|low|urgent|danger|red|alert)/i.test(cls) || hasClassFlag(tn, 'warnRed', sc) || semanticLow;
      ops.push([tn, 'data-mat-w-warn', warn ? '1' : null]);
    }
    if (!outOps) {
      for (const [el, attr, val] of ops) setAttrIfChanged(el, attr, val);
    }
  }

  // Динамическая синхронизация интерактивных состояний урока/квиза/прогресса (read -> write без layout thrashing)
  function syncDynamicControls(outOps = null) {
    if (!isWinter()) return;
    const sc = getSiteClasses();
    const ops = outOps || [];
    const qProg = getQuizProgressBar();

    // Собираем все динамические cNNN классы и пробируем разом (CORS-proof, 0 SecurityError)
    const probePairs = [];
    const stepBtnsRaw = document.querySelectorAll('#progressBar [id^="stepButton-"], [id^="stepButton-"]');
    const stepBtns = [];
    const stepSeen = new Set();
    for (const seg of stepBtnsRaw) {
      if (!stepSeen.has(seg)) {
        stepSeen.add(seg);
        stepBtns.push(seg);
        collectProbePairs(seg, probePairs);
      }
    }
    for (const id of ['progressBarPreviousButton', 'progressBarNextButton']) {
      collectProbePairs(document.getElementById(id), probePairs);
    }
    if (document.body) {
      for (const el of document.body.children) {
        if ((el.tagName === 'DIV' || el.tagName === 'SPAN') && !el.matches?.(SKIP_SEL)) {
          collectProbePairs(el, probePairs);
        }
      }
    }
    const choiceCircles = document.querySelectorAll('div.questionWidget-choiceLetterCircle, table.choicesTable td:first-child > div');
    for (const c of choiceCircles) collectProbePairs(c, probePairs);
    const submitBtns = document.querySelectorAll('div.questionWidget-submitButton');
    for (const sb of submitBtns) collectProbePairs(sb, probePairs);
    if (qProg) {
      collectProbePairs(qProg.firstElementChild, probePairs);
      collectProbePairs(qProg.lastElementChild, probePairs);
      for (let i = 1; i < qProg.children.length - 1; i++) {
        collectProbePairs(findQuizSegBar(qProg.children[i]), probePairs);
      }
    }
    const barBtns = document.querySelectorAll('table#buttonBar td#buttons > div');
    for (const btn of barBtns) collectProbePairs(btn, probePairs);
    const timerNodes = document.querySelectorAll(TIMER_SEL);
    for (const tn of timerNodes) collectProbePairs(tn, probePairs, true);

    probeClassBatch(probePairs);

    for (const hb of document.querySelectorAll('div.questionWidget-healthFrame > div')) {
      const bg = parseRgb(getComputedStyle(hb).backgroundColor);
      ops.push([hb, 'data-mat-w-health', (bg && isBlueTint(bg[0], bg[1], bg[2])) ? 'blue' : null]);
    }
    for (const arr of document.querySelectorAll('[id^="unitArrow-"]')) {
      const mod = document.getElementById('unitModules-' + arr.id.slice('unitArrow-'.length));
      const isOpen = !!(mod && !mod.hidden && mod.style.display !== 'none' && getComputedStyle(mod).display !== 'none');
      ops.push([arr, 'data-mat-w-open', isOpen ? '1' : null]);
    }
    for (const id of ['progressBarPreviousButton', 'progressBarNextButton']) {
      const btn = document.getElementById(id);
      if (!btn) continue;
      const dis = hasClassFlag(btn, 'caretDisabled', sc) || btn.classList.contains('disabled') || getComputedStyle(btn).cursor === 'default';
      ops.push([btn, 'data-mat-w-dis', dis ? '1' : null]);
    }
    if (document.body) {
      for (const el of document.body.children) {
        if ((el.tagName === 'DIV' || el.tagName === 'SPAN') && !el.matches?.(SKIP_SEL) && hasClassFlag(el, 'tooltip', sc)) {
          ops.push([el, 'data-mat-w', 'tooltip']);
        }
      }
    }

    // Структурно тегируем попап помощи («?» -> #helpMenu-reportError) и завершённые карточки задач (/learn)
    const helpRep = document.getElementById('helpMenu-reportError');
    if (helpRep && helpRep.parentElement && helpRep.parentElement !== document.body && helpRep.parentElement.id !== 'wrap') {
      ops.push([helpRep.parentElement, 'data-mat-w', 'help-menu']);
    }
    for (const taskEl of document.querySelectorAll('[id^="task-"]')) {
      if (taskEl.querySelector('input.taskCompletedDate')) {
        ops.push([taskEl, 'data-mat-w', 'task-done']);
      }
    }

    // Пилюли шагов урока [id^="stepButton-"]: отдельный data-mat-w-current="1" + CORS-proof done/correct/incorrect + позиционный (i < currentIdx)
    const currentIdx = stepBtns.findIndex((s) => s.classList.contains('current') || hasClassFlag(s, 'qCurrent', sc));
    for (let i = 0; i < stepBtns.length; i++) {
      const seg = stepBtns[i];
      const bg = parseRgb(seg.style.backgroundColor);
      const cls = seg.className || '';
      const isCur = (i === currentIdx) || seg.classList.contains('current') || hasClassFlag(seg, 'qCurrent', sc);
      ops.push([seg, 'data-mat-w-current', isCur ? '1' : null]);
      let val = null;
      if (/\b(?:correct|green)\b/i.test(cls) || hasClassFlag(seg, 'correct', sc) || (bg && bg[1] > bg[0] + 25 && bg[1] > bg[2] + 20)) {
        val = 'correct';
      } else if (/\b(?:incorrect|wrong|red)\b/i.test(cls) || hasClassFlag(seg, 'incorrect', sc) || (bg && bg[0] > bg[1] + 40 && bg[0] > bg[2] + 40)) {
        val = 'incorrect';
      } else if (
        hasClassFlag(seg, 'qDone', sc)
        || /\b(?:completed|done|visited)\b/i.test(cls)
        || (bg && !isCur && (isBlueTint(bg[0], bg[1], bg[2]) || (bg[0] + bg[1] + bg[2]) < 540))
        || (currentIdx > 0 && i < currentIdx)
      ) {
        val = 'done';
      }
      ops.push([seg, 'data-mat-w-step', val]);
    }
    // Тегируем структурные элементы урока/квиза атрибутами вместо селектора has() в winter.css
    const hdr = document.getElementById('header');
    if (hdr && hdr.querySelector('#progressBar')) {
      ops.push([hdr, 'data-mat-w', 'lesson-header']);
    }
    for (const anchor of [document.getElementById('questions'), document.getElementById('buttonBar')]) {
      if (!anchor) continue;
      let top = anchor;
      while (top.parentElement && top.parentElement !== document.body) top = top.parentElement;
      if (top.parentElement === document.body && top.tagName === 'DIV') {
        ops.push([top, 'data-mat-w', 'quiz-wrap']);
      }
    }
    const choiceRows = new Set();
    const rowState = new Map();
    for (const c of choiceCircles) {
      const bg = parseRgb(c.style.backgroundColor);
      const bd = parseRgb(c.style.borderColor || c.style.borderTopColor);
      const ic = parseRgb(c.style.color);
      const cls = c.className || '';
      const isFilled = !!(bg && bg[3] > 0.2 && (bg[0] + bg[1] + bg[2]) < 680);
      const colRaw = (c.style.color || '').trim().toLowerCase();
      const whiteInk = colRaw === 'white' || colRaw === '#fff' || colRaw === '#ffffff' || colRaw === 'rgb(255, 255, 255)';
      const isInlineGreenOutline = !!(bd && ic && bd[1] > bd[0] + 25 && bd[1] > bd[2] + 20 && ic[1] > ic[0] + 25 && ic[1] > ic[2] + 20);
      const isInlineRedOutline = !!(bd && ic && bd[0] > bd[1] + 40 && bd[0] > bd[2] + 40 && ic[0] > ic[1] + 40 && ic[0] > ic[2] + 40);
      const tr = c.closest('tr');
      let val = null;
      if (/\b(?:correct|green)\b/i.test(cls) || hasClassFlag(c, 'correct', sc) || (bg && bg[1] > bg[0] + 25 && bg[1] > bg[2] + 20) || isInlineGreenOutline) {
        val = 'correct';
      } else if (/\b(?:incorrect|wrong|red)\b/i.test(cls) || hasClassFlag(c, 'incorrect', sc) || (bg && bg[0] > bg[1] + 40 && bg[0] > bg[2] + 40) || isInlineRedOutline) {
        val = 'incorrect';
      } else if (
        c.classList.contains('selected')
        || hasClassFlag(c, 'selected', sc)
        || c.getAttribute('aria-checked') === 'true'
        || c.getAttribute('aria-selected') === 'true'
        || !!(tr && tr.querySelector('input:checked'))
        || isFilled
        || whiteInk
      ) {
        val = 'selected';
      }
      ops.push([c, 'data-mat-w-choice', val]);
      if (tr) {
        choiceRows.add(tr);
        if (val === 'correct' || val === 'incorrect') {
          rowState.set(tr, val);
        } else if (val === 'selected' && !rowState.has(tr)) {
          rowState.set(tr, 'selected');
        }
      }
    }
    for (const tr of choiceRows) {
      ops.push([tr, 'data-mat-w-row', rowState.get(tr) || null]);
    }
    for (const sb of submitBtns) {
      const bg = parseRgb(sb.style.backgroundColor);
      const dis = sb.classList.contains('c110')
        || sb.classList.contains('disabled')
        || (!sb.classList.contains('enabledButton') && hasClassFlag(sb, 'btnDisabled', sc))
        || (bg && bg[0] > 180 && bg[1] > 180 && bg[2] > 180 && Math.abs(bg[0] - bg[2]) < 15);
      ops.push([sb, 'data-mat-w-dis', dis ? '1' : null]);
    }
    // Страница теста / квиза: стрелки листания (< / >), нижние кнопки Назад/Далее/Отправить, сегменты прогресса и красный таймер
    const questions = Array.from(document.querySelectorAll('#questions > div.question'));
    let visibleCount = 0;
    let activeQuestionIdx = -1;
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      if (!q.hidden && q.style.display !== 'none' && getComputedStyle(q).display !== 'none') {
        visibleCount++;
        if (activeQuestionIdx === -1) activeQuestionIdx = i;
      }
    }
    if (visibleCount !== 1) activeQuestionIdx = -1;
    if (qProg) {
      ops.push([qProg, 'data-mat-w', 'quiz-prog']);
      const arrows = [
        [qProg.firstElementChild, activeQuestionIdx === 0],
        [qProg.lastElementChild, questions.length > 0 && activeQuestionIdx === questions.length - 1],
      ];
      for (const [arrow, atEdge] of arrows) {
        if (!arrow || arrow.tagName !== 'DIV') continue;
        const dis = (questions.length > 0 && activeQuestionIdx >= 0 && atEdge)
          || arrow.classList.contains('disabled')
          || hasClassFlag(arrow, 'caretDisabled', sc)
          || getComputedStyle(arrow).cursor === 'default';
        ops.push([arrow, 'data-mat-w-dis', dis ? '1' : null]);
      }
      const kids = qProg.children;
      for (let i = 1; i < kids.length - 1; i++) {
        const seg = kids[i];
        const bar = findQuizSegBar(seg);
        if (!bar) continue;
        const qIdx = i - 1;
        const cls = bar.className || '';
        const segCls = seg.className || '';
        const bg = parseRgb(bar.style.backgroundColor);
        const isCur = (activeQuestionIdx >= 0 && qIdx === activeQuestionIdx)
          || hasClassFlag(bar, 'qCurrent', sc)
          || /current/i.test(cls);
        ops.push([seg, 'data-mat-w-qcur', isCur ? '1' : null]);
        ops.push([bar, 'data-mat-w-qcur', isCur ? '1' : null]);
        let state = 'empty';
        if (/\b(?:correct|green)\b/i.test(cls) || hasClassFlag(bar, 'correct', sc) || (bg && bg[1] > bg[0] + 25 && bg[1] > bg[2] + 20)) state = 'correct';
        else if (/\b(?:incorrect|wrong|red)\b/i.test(cls) || hasClassFlag(bar, 'incorrect', sc) || (bg && bg[0] > bg[1] + 40 && bg[0] > bg[2] + 40)) state = 'incorrect';
        else if (
          /\b(?:flag|flagged|mark|marked|bookmark|amber|orange|yellow)\b/i.test(`${cls} ${segCls}`)
          || hasClassFlag(bar, 'flagged', sc)
          || (bg && bg[0] > 180 && bg[1] > 100 && bg[1] < 210 && bg[2] < 90)
          || !!seg.querySelector('[class*="flag" i], img[src*="flag" i]')
        ) state = 'flagged';
        else if (
          hasClassFlag(bar, 'qDone', sc)
          || /answered|done|complete/i.test(cls)
          || (bg && isBlueTint(bg[0], bg[1], bg[2]))
          || (questions[qIdx] && isQuizQuestionAnswered(questions[qIdx], sc))
        ) state = 'done';
        ops.push([bar, 'data-mat-w-qseg', state]);
      }
    }
    const barBtnList = Array.from(barBtns);
    let prevBtn = null;
    let nextBtn = null;
    let submitBtn = null;
    if (barBtnList.length >= 3) {
      prevBtn = barBtnList[0];
      nextBtn = barBtnList[1];
      submitBtn = barBtnList[barBtnList.length - 1];
    } else if (barBtnList.length === 2) {
      const t0 = (barBtnList[0].textContent || '').trim();
      const t1 = (barBtnList[1].textContent || '').trim();
      if (QUIZ_SUBMIT_RE.test(t1)) {
        submitBtn = barBtnList[1];
        if (QUIZ_NEXT_RE.test(t0)) nextBtn = barBtnList[0];
        else prevBtn = barBtnList[0];
      } else if (QUIZ_SUBMIT_RE.test(t0)) {
        submitBtn = barBtnList[0];
        if (QUIZ_PREV_RE.test(t1)) prevBtn = barBtnList[1];
        else nextBtn = barBtnList[1];
      } else if (QUIZ_NEXT_RE.test(t1) || QUIZ_PREV_RE.test(t0)) {
        prevBtn = barBtnList[0];
        nextBtn = barBtnList[1];
      } else {
        prevBtn = barBtnList[0];
        submitBtn = barBtnList[1];
      }
    } else if (barBtnList.length === 1) {
      const t0 = (barBtnList[0].textContent || '').trim();
      if (QUIZ_PREV_RE.test(t0)) prevBtn = barBtnList[0];
      else if (QUIZ_NEXT_RE.test(t0)) nextBtn = barBtnList[0];
      else submitBtn = barBtnList[0];
    }
    for (const btn of barBtnList) {
      if (btn !== submitBtn && btn.getAttribute('data-mat-w') === 'quiz-submit') {
        ops.push([btn, 'data-mat-w', null]);
      }
    }
    for (const [btn, atEdge] of [
      [prevBtn, activeQuestionIdx === 0],
      [nextBtn, questions.length > 0 && activeQuestionIdx === questions.length - 1],
    ]) {
      if (!btn) continue;
      const cur = getComputedStyle(btn).cursor;
      const dis = (questions.length > 0 && activeQuestionIdx >= 0 && atEdge)
        || !!btn.disabled
        || btn.classList.contains('disabled')
        || btn.classList.contains('c110')
        || btn.getAttribute('aria-disabled') === 'true'
        || cur === 'default'
        || cur === 'not-allowed'
        || (cur !== 'pointer' && (hasClassFlag(btn, 'btnDisabled', sc) || hasClassFlag(btn, 'caretDisabled', sc)));
      ops.push([btn, 'data-mat-w-dis', dis ? '1' : null]);
    }
    if (submitBtn) {
      ops.push([submitBtn, 'data-mat-w', 'quiz-submit']);
      const cur = getComputedStyle(submitBtn).cursor;
      const subDis = !!submitBtn.disabled
        || submitBtn.classList.contains('disabled')
        || submitBtn.classList.contains('c110')
        || submitBtn.classList.contains('c281')
        || submitBtn.classList.contains('processing')
        || submitBtn.getAttribute('aria-disabled') === 'true'
        || cur === 'not-allowed'
        || (!submitBtn.classList.contains('enabledButton') && (cur === 'default' || hasClassFlag(submitBtn, 'btnDisabled', sc)));
      ops.push([submitBtn, 'data-mat-w-dis', subDis ? '1' : null]);
    }
    // Подсветка красного предупреждения о малом остатке времени в таймере
    syncTimerWarnOnly(ops);
    if (!outOps) {
      for (const [el, attr, val] of ops) setAttrIfChanged(el, attr, val);
    }
  }

  let activeChunkedFullScan = false;

  function scanSurfaces(scanRoot = null, skipDyn = false, externalWrites = null) {
    if (!isWinter() || !document.body) return;
    if (!scanRoot) {
      scanGen++;
      activeChunkedFullScan = false;
    }
    syncFocusMode();

    const writes = externalWrites || [];
    if (!skipDyn) syncDynamicControls(writes);
    const queued = new Map();
    const queuedCta = new Set();
    for (let i = 0; i < writes.length; i++) {
      const [el, attr, val] = writes[i];
      let set = queued.get(el);
      if (!set) { set = new Set(); queued.set(el, set); }
      set.add(attr);
      if (attr === 'data-mat-w' && val === 'cta') queuedCta.add(el);
    }
    const isQueued = (el, attr) => !!queued.get(el)?.has(attr);
    const hasQueuedCtaAncestor = (el) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (queuedCta.has(p)) return true;
      }
      return false;
    };
    const queueWrite = (el, attr, val) => {
      let set = queued.get(el);
      if (set?.has(attr)) return;
      if (!set) { set = new Set(); queued.set(el, set); }
      set.add(attr);
      if (attr === 'data-mat-w' && val === 'cta') queuedCta.add(el);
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

      const topBar = document.getElementById('topBarContainer')
        || document.querySelector('#wrap > div:first-child:not(#header):not(#stepsFrame):not(#content)');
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

      const scanLeaderboardSelf = (lbTable) => {
        if (!lbTable) return;
        const trs = Array.from(lbTable.querySelectorAll('tr'));
        const lbPairs = [];
        for (const tr of trs) collectProbePairs(tr, lbPairs, true);
        probeClassBatch(lbPairs);
        const bgStrings = trs.map((tr) => getComputedStyle(tr).backgroundColor || '');
        const bgCounts = new Map();
        for (const s of bgStrings) bgCounts.set(s, (bgCounts.get(s) || 0) + 1);
        let majorityBg = '';
        let maxCnt = 0;
        for (const [s, c] of bgCounts) {
          if (c > maxCnt) { maxCnt = c; majorityBg = s; }
        }
        for (let i = 0; i < trs.length; i++) {
          const tr = trs[i];
          if (tr.dataset.matW === 'lb-self') continue;
          const inlineBg = parseRgb(tr.style.backgroundColor);
          const bg = parseRgb(bgStrings[i]);
          const isProbed = hasClassFlag(tr, 'lbSelf', siteCls);
          const isRgbHit = !!(bg && (bg[0] > 180 || bg[1] > 180 || bg[2] > 180) && !(bg[0] > 248 && bg[1] > 248 && bg[2] > 248));
          const isDistinct = trs.length >= 3 && bgStrings[i] !== majorityBg && bgStrings[i] !== 'rgba(0, 0, 0, 0)' && bgStrings[i] !== 'transparent';
          if (isProbed || inlineBg || isRgbHit || isDistinct) {
            queueWrite(tr, 'data-mat-w', 'lb-self');
          }
        }
      };

      scanLeaderboardSelf(document.getElementById('leaderboardTableFrame'));

      if (location.pathname === '/learn' || !!document.querySelector('[id^="task-"]')) {
        const rightCols = document.querySelectorAll('#content > div > div:last-child > div:not([id^="task-"])');
        for (const d of rightCols) {
          if (d.closest('.sidebarFrame')) continue;
          if (d.childElementCount === 0 && d.textContent.trim().length > 2 && d.textContent.trim().length < 40) {
            queueWrite(d, 'data-mat-w', 'date-header');
          }
        }
      }
    } else if (scanRoot.isConnected) {
      const weekly = document.getElementById('weeklyActivityFrame');
      if (weekly && (weekly === scanRoot || weekly.contains(scanRoot) || scanRoot.contains(weekly))) {
        for (const d of weekly.querySelectorAll('div')) {
          if (d.id && /^day\d+$/.test(d.id)) continue;
          const r = d.getBoundingClientRect();
          if (r.width > 120 && r.height >= 1 && r.height <= 3 && d.childElementCount === 0) queueWrite(d, 'data-mat-w', 'gridline');
        }
      }
      const lbTable = document.getElementById('leaderboardTableFrame');
      if (lbTable && (lbTable === scanRoot || lbTable.contains(scanRoot) || scanRoot.contains(lbTable))) {
        const trs = Array.from(lbTable.querySelectorAll('tr'));
        const lbPairs = [];
        for (const tr of trs) collectProbePairs(tr, lbPairs, true);
        probeClassBatch(lbPairs);
        const bgStrings = trs.map((tr) => getComputedStyle(tr).backgroundColor || '');
        const bgCounts = new Map();
        for (const s of bgStrings) bgCounts.set(s, (bgCounts.get(s) || 0) + 1);
        let majorityBg = '';
        let maxCnt = 0;
        for (const [s, c] of bgCounts) {
          if (c > maxCnt) { maxCnt = c; majorityBg = s; }
        }
        for (let i = 0; i < trs.length; i++) {
          const tr = trs[i];
          if (tr.dataset.matW === 'lb-self') continue;
          const inlineBg = parseRgb(tr.style.backgroundColor);
          const bg = parseRgb(bgStrings[i]);
          const isProbed = hasClassFlag(tr, 'lbSelf', siteCls);
          const isRgbHit = !!(bg && (bg[0] > 180 || bg[1] > 180 || bg[2] > 180) && !(bg[0] > 248 && bg[1] > 248 && bg[2] > 248));
          const isDistinct = trs.length >= 3 && bgStrings[i] !== majorityBg && bgStrings[i] !== 'rgba(0, 0, 0, 0)' && bgStrings[i] !== 'transparent';
          if (isProbed || inlineBg || isRgbHit || isDistinct) {
            queueWrite(tr, 'data-mat-w', 'lb-self');
          }
        }
      }
      if (location.pathname === '/learn' || !!document.querySelector('[id^="task-"]')) {
        const rightCols = document.querySelectorAll('#content > div > div:last-child > div:not([id^="task-"])');
        for (const d of rightCols) {
          if (d.closest('.sidebarFrame')) continue;
          if (d !== scanRoot && !scanRoot.contains(d)) continue;
          if (d.childElementCount === 0 && d.textContent.trim().length > 2 && d.textContent.trim().length < 40) {
            queueWrite(d, 'data-mat-w', 'date-header');
          }
        }
      }
    }

    const extraRoots = [];
    if (!scanRoot) {
      const qEl = document.getElementById('questions');
      const bbEl = document.getElementById('buttonBar');
      for (const anchor of [qEl, bbEl]) {
        if (!anchor) continue;
        let top = anchor;
        while (top.parentElement && top.parentElement !== document.body) top = top.parentElement;
        if (top.parentElement === document.body && top.tagName === 'DIV') extraRoots.push(top);
      }
      for (const child of document.body.children) {
        if (child.tagName !== 'DIV' || child.id === 'wrap' || child.matches?.(SKIP_SEL)) continue;
        if (child.hidden || child.style.display === 'none') continue;
        if (child.matches?.(MODAL_SEL)) extraRoots.push(child);
      }
    }
    const bases = scanRoot
      ? [scanRoot]
      : [document.getElementById('wrap'), ...extraRoots]
          .filter((el, i, arr) => el && el.isConnected && arr.indexOf(el) === i);
    const qProg = getQuizProgressBar();
    const SCAN_TAGS = new Set(['DIV', 'SECTION', 'ARTICLE', 'ASIDE', 'TABLE', 'TD', 'TH', 'TR', 'SPAN', 'P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LABEL', 'BLOCKQUOTE', 'BUTTON', 'A', 'STRONG', 'B', 'EM', 'SMALL', 'DT', 'DD', 'MARK']);
    if (bases.length) {
      const mode = winterMode();
      const myScanGen = scanGen;
      const nodes = [];
      for (const base of bases) {
        if (base.matches?.(SKIP_SEL) || base.hidden || base.style.display === 'none') continue;
        if (SCAN_TAGS.has(base.tagName) && !scannedEls.has(base)) nodes.push(base);
        const tw = document.createTreeWalker(base, NodeFilter.SHOW_ELEMENT, {
          acceptNode: (el) => {
            if (el.hidden || el.style.display === 'none' || el.matches(SKIP_SEL)) return NodeFilter.FILTER_REJECT; // prune hidden & MathJax/SVG/UI subtrees!
            if (scannedEls.has(el) || !SCAN_TAGS.has(el.tagName)) return NodeFilter.FILTER_SKIP;
            return NodeFilter.FILTER_ACCEPT;
          },
        });
        for (let n; (n = tw.nextNode()); ) nodes.push(n);
      }

      const processNodeSlice = (startIdx, endIdx, targetWrites) => {
        const localQueueWrite = (el, attr, val) => {
          let set = queued.get(el);
          if (set?.has(attr)) return;
          if (!set) { set = new Set(); queued.set(el, set); }
          set.add(attr);
          if (attr === 'data-mat-w' && val === 'cta') queuedCta.add(el);
          if (el.getAttribute(attr) !== val) targetWrites.push([el, attr, val]);
        };

        // ФАЗА 1: ТОЛЬКО ЧТЕНИЕ (0 forced synchronous Stylo layout reflow!)
        for (let idx = startIdx; idx < endIdx; idx++) {
          const el = nodes[idx];
          if (!el || !el.isConnected || scannedEls.has(el)) continue;
          if (el.hidden || el.style.display === 'none') continue;
          if (el.matches(STATIC_EXACT_SKIP) || isQuizChromeNode(el, qProg)) { scannedEls.add(el); continue; }
          const cs = getComputedStyle(el);
          if (cs.display === 'none') continue;

          scannedEls.add(el);
          const inCta = !!el.closest(CTA_ANCESTOR_SEL);
          let isScoreCircle = false;

          if (!el.hasAttribute('data-mat-w') && !el.hasAttribute('data-mat-w-m')
              && !isQueued(el, 'data-mat-w') && !isQueued(el, 'data-mat-w-m')) {
            const bg = parseRgb(cs.backgroundColor);
            if (bg) {
              const [r, g, b, a] = bg;
              const max = Math.max(r, g, b), min = Math.min(r, g, b);
              const sat = max ? (max - min) / max : 0;
              const luma = 0.299 * r + 0.587 * g + 0.114 * b;
              const blueBg = isBlueTint(r, g, b);
              let rect = null;
              const getRect = () => rect || (rect = el.getBoundingClientRect());
              const brRaw = cs.borderTopLeftRadius || '';
              const brPx = parseFloat(brRaw) || 0;
              if (brRaw.includes('%') ? brPx >= 40 : brPx >= 14) {
                const cr = getRect();
                const isRound = brRaw.includes('%')
                  ? brPx >= 40
                  : (brPx >= 14 && brPx >= Math.min(cr.width, cr.height) * 0.4);
                if (cr.width >= 28 && cr.height >= 28 && Math.abs(cr.width - cr.height) <= 6 && isRound) {
                  if (!(sat >= 0.28 && luma < 200 && cr.width < 56)) {
                    isScoreCircle = true;
                  }
                }
              }

              const isEmptyCell = el.childElementCount === 0 && el.textContent.trim() === '';
              const inMasteryScope = !!el.closest('.unit, .unitProgressBarFrame, [id^="unitModules-"], [data-mat-w="prog-bar"], [id*="activity" i], [id*="streak" i], [class*="heatmap" i]');
              const isMasteryCell = isEmptyCell && inMasteryScope && (
                el.tagName === 'TD'
                || (el.tagName === 'DIV' && getRect().height <= 32 && getRect().width > 0 && getRect().width <= 32)
              );
              const isInteractiveCta = cs.cursor === 'pointer' || el.tagName === 'BUTTON' || el.tagName === 'A' || el.getAttribute('role') === 'button';
              if (isScoreCircle) {
                localQueueWrite(el, 'data-mat-w', 'score-circle');
              } else if (isMasteryCell && blueBg && b >= 80) {
                const lvl = luma < 85 ? '6' : luma < 115 ? '5' : luma < 145 ? '4' : luma < 175 ? '3' : luma < 205 ? '2' : '1';
                localQueueWrite(el, 'data-mat-w-m', lvl);
                const barWrap = el.closest('div.unitProgressBarFrame');
                if (barWrap && !barWrap.hasAttribute('data-mat-w')) localQueueWrite(barWrap, 'data-mat-w', 'prog-bar');
              } else if (isMasteryCell && g > r + 20 && g > b + 15) {
                localQueueWrite(el, 'data-mat-w-m', luma < 145 ? '6' : '5');
              } else if (isMasteryCell && sat < 0.12 && luma >= 180 && a > 0.85) {
                localQueueWrite(el, 'data-mat-w-m', '0');
              } else if (blueBg && luma <= 185 && isInteractiveCta && el.textContent.trim().length > 0 && el.textContent.trim().length < 40 && getRect().width >= 56 && getRect().height >= 24 && getRect().height <= 56) {
                localQueueWrite(el, 'data-mat-w', 'cta');
              } else if (blueBg) {
                localQueueWrite(el, 'data-mat-w', 'tint');
              } else if (luma > 200 && g > r + 14 && g > b + 10) {
                localQueueWrite(el, 'data-mat-w', 'tint-green');
              } else if (luma > 200 && r > g + 14 && r > b + 10) {
                localQueueWrite(el, 'data-mat-w', 'tint-red');
              } else if (luma > 195 && r > b + 30 && g > b + 20) {
                localQueueWrite(el, 'data-mat-w', 'tint-amber');
              } else if (mode === 'dark' && luma > 215 && sat < 0.14 && a > 0.96) {
                const isGlassCard = el.matches(GLASS_CARDS_SEL);
                if (!isGlassCard) {
                  const mr = getRect();
                  const isSmallCell = mr.width <= 32 && mr.height <= 32 && el.childElementCount === 0;
                  const hasAll4Bd = parseFloat(cs.borderTopWidth) > 0 && parseFloat(cs.borderRightWidth) > 0
                    && parseFloat(cs.borderBottomWidth) > 0 && parseFloat(cs.borderLeftWidth) > 0;
                  const insideGlass = !!el.closest(GLASS_CARDS_SEL);
                  localQueueWrite(el, 'data-mat-w', (!isSmallCell && !insideGlass && mr.width >= 180 && mr.height >= 40 && hasAll4Bd) ? 'card' : 'subtle');
                }
              }
            }
          }

          if (!isScoreCircle && !el.hasAttribute('data-mat-w-bd')) {
            for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
              if (parseFloat(cs[`border${side}Width`]) <= 0) continue;
              const bd = parseRgb(cs[`border${side}Color`]);
              if (!bd) continue;
              const [r, g, b] = bd;
              if (isBlueTint(r, g, b)) { localQueueWrite(el, 'data-mat-w-bd', 'blue'); break; }
              if (r > 185 && g > 185 && b > 185 && Math.abs(r - b) < 24) { localQueueWrite(el, 'data-mat-w-bd', '1'); break; }
            }
          }

          const isCta = inCta || queuedCta.has(el) || hasQueuedCtaAncestor(el);
          if (!isCta && el.dataset.matAppliedColor === undefined && !el.hasAttribute('data-mat-w-ink') && !isQueued(el, 'data-mat-w-ink') && !el.classList.contains('mat-keep')) {
            const col = parseRgb(cs.color);
            if (col) {
              const [r, g, b] = col;
              const max = Math.max(r, g, b), min = Math.min(r, g, b);
              const sat = max ? (max - min) / max : 0;
              if (sat >= 0.16 && !!el.style.color && !!el.closest('.step, .question, .questionWidget')) {
                // Семантический цветной текст внутри урока/задачи обрабатывает colors.js
              } else {
                const luma = 0.299 * r + 0.587 * g + 0.114 * b;
                if (isBlueTint(r, g, b)) {
                  localQueueWrite(el, 'data-mat-w-ink', luma < 105 ? 'heading' : 'accent');
                } else if (g > 90 && r < 45 && b < 65) {
                  localQueueWrite(el, 'data-mat-w-ink', 'green');
                } else if (r > 130 && g < 55 && b < 65) {
                  localQueueWrite(el, 'data-mat-w-ink', 'red');
                } else if (max - min < 22) {
                  if (mode === 'light') {
                    if (luma >= 155) {
                      let hasDarkBg = false;
                      let cur = el;
                      for (let depth = 0; cur && cur !== document.body && depth < 5; depth++, cur = cur.parentElement) {
                        const ccs = depth === 0 ? cs : getComputedStyle(cur);
                        const bgCol = parseRgb(ccs.backgroundColor);
                        if (bgCol && bgCol[3] > 0.3) {
                          hasDarkBg = (0.299 * bgCol[0] + 0.587 * bgCol[1] + 0.114 * bgCol[2]) < 140;
                          break;
                        }
                      }
                      if (!hasDarkBg) localQueueWrite(el, 'data-mat-w-ink', luma > 210 ? 'body' : 'subtle');
                    } else if (luma >= 95 && luma < 155) {
                      localQueueWrite(el, 'data-mat-w-ink', 'muted');
                    }
                  } else if (mode === 'dark' && luma < 95) {
                    localQueueWrite(el, 'data-mat-w-ink', 'body');
                  } else if (!(mode === 'dark' && ((r === 163 && g === 163 && b === 163) || (r === 142 && g === 142 && b === 147) || (r === 115 && g === 115 && b === 115)))) {
                    if (luma >= 95 && luma < 155) localQueueWrite(el, 'data-mat-w-ink', 'muted');
                    else if (luma >= 155 && luma < 185) localQueueWrite(el, 'data-mat-w-ink', 'subtle');
                  }
                }
              }
            }
          }
        }
      };

      // На мобильных / Android первые 48 узлов первого экрана обрабатываем синхронно (убираем белую вспышку выше сгиба),
      // остальное чанкуем по 12 узлов с бюджетом 3.5мс/кадр (0 intra-frame Stylo reflow)
      if (!externalWrites && isMobileBrowser() && nodes.length > 48) {
        let cursor = Math.min(nodes.length, 48);
        const initWrites = writes.length ? writes.splice(0) : [];
        processNodeSlice(0, cursor, initWrites);
        for (const [el, attr, val] of initWrites) setAttrIfChanged(el, attr, val);
        if (!scanRoot) activeChunkedFullScan = true;
        const stepChunk = () => {
          if (!isWinter() || myScanGen !== scanGen) {
            if (!scanRoot && myScanGen === scanGen) activeChunkedFullScan = false;
            return;
          }
          const t0 = performance.now();
          const frameWrites = [];
          while (cursor < nodes.length) {
            const end = Math.min(nodes.length, cursor + 12);
            processNodeSlice(cursor, end, frameWrites);
            cursor = end;
            if (performance.now() - t0 >= 3.5) break;
          }
          for (const [el, attr, val] of frameWrites) {
            setAttrIfChanged(el, attr, val);
          }
          if (cursor < nodes.length) {
            requestAnimationFrame(stepChunk);
          } else if (!scanRoot) {
            activeChunkedFullScan = false;
            if (pendingRoots.size && !scanTimer) {
              scanTimer = setTimeout(flushPendingScan, 0);
            }
          }
        };
        requestAnimationFrame(stepChunk);
      } else {
        processNodeSlice(0, nodes.length, writes);
        if (!externalWrites) {
          for (const [el, attr, val] of writes) {
            setAttrIfChanged(el, attr, val);
          }
          writes.length = 0;
        }
      }
    }

    // Дописываем оставшиеся заголовки/топбар если bases был пуст
    if (!externalWrites) {
      for (const [el, attr, val] of writes) {
        setAttrIfChanged(el, attr, val);
      }
    }

    const CHOREO_SEL = '.sidebarFrame, [id^="task-"], div.step, div.questionWidget, div.unit, #dailyGoalProgressBarFrame, #weeklyActivityFrame';
    if (!isMobileBrowser() && (!scanRoot || scanRoot.matches?.(CHOREO_SEL) || scanRoot.querySelector?.(CHOREO_SEL))) {
      requestAnimationFrame(runSpringChoreography);
    }
  }

  let scanTimer = 0;
  let pendingRoots = new Set();
  function flushPendingScan() {
    scanTimer = 0;
    const roots = [...pendingRoots];
    pendingRoots.clear();
    if (!roots.length) return;
    if (roots.includes(null) || roots.length > 60) {
      scanSurfaces(null);
    } else {
      const live = roots.filter((r) => r?.isConnected);
      const topRoots = live.filter((r) => !live.some((other) => other !== r && other.contains(r)));
      if (!topRoots.length) return;
      const batchWrites = [];
      syncDynamicControls(batchWrites);
      for (const r of topRoots) scanSurfaces(r, true, batchWrites);
      for (const [el, attr, val] of batchWrites) setAttrIfChanged(el, attr, val);
    }
  }
  function scheduleScan(delay = 80, targetRoot = null) {
    if (activeChunkedFullScan && targetRoot !== null) {
      pendingRoots.add(targetRoot);
      return;
    }
    scanGen++;
    if (activeChunkedFullScan) {
      activeChunkedFullScan = false;
    }
    if (targetRoot) pendingRoots.add(targetRoot);
    else pendingRoots.add(null);
    clearTimeout(scanTimer);
    scanTimer = setTimeout(flushPendingScan, delay);
  }

  let dynTimer = 0;
  function scheduleDynSync() {
    clearTimeout(dynTimer);
    dynTimer = setTimeout(syncDynamicControls, 30);
  }
  let timerWarnTimer = 0;
  function scheduleTimerWarnSync() {
    clearTimeout(timerWarnTimer);
    timerWarnTimer = setTimeout(() => { timerWarnTimer = 0; syncTimerWarnOnly(); }, 30);
  }

  let lastWinterOn = null;
  let lastMode = null;
  function syncTheme() {
    document.getElementById('mat-winter-scene')?.remove();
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
      clearTimeout(scanTimer);
      scanTimer = 0;
      pendingRoots.clear();
      if (document.body) scanSurfaces(null);
      else scheduleScan(20, null);
    } else {
      clearTimeout(scanTimer);
      scanTimer = 0;
      pendingRoots.clear();
      clearTimeout(dynTimer);
      dynTimer = 0;
      clearTimeout(timerWarnTimer);
      timerWarnTimer = 0;
      root.classList.remove('mat-winter-focus');
      root.removeAttribute('data-mat-w-scene');
      clearCornerFrost();
      unmountSnow();
      clearTags();
      document.getElementById('mat-w-probe')?.remove();
      probeHost = null;
      document.getElementById('mat-winter-spot-style')?.remove();
      spotRule = null;
    }
  }

  // Наблюдатель #1: ТОЛЬКО смена темы на <html> (без subtree!)
  new MutationObserver(syncTheme).observe(root, {
    attributes: true,
    attributeFilter: ['class', 'data-mat-winter'],
  });

  // Делегированные слушатели change/input для мгновенного обновления пилюль квиза и выбранных строк
  document.addEventListener('change', (e) => {
    if (!isWinter()) return;
    if (e.target?.closest?.('#questions, .questionWidget, .step')) scheduleDynSync();
  }, true);
  document.addEventListener('input', (e) => {
    if (!isWinter()) return;
    if (e.target?.closest?.('#questions, .questionWidget')) scheduleDynSync();
  }, true);
  document.addEventListener('click', (e) => {
    if (!isWinter()) return;
    if (e.target?.closest?.('.selectListOption, .selectListOptions > div')) scheduleDynSync();
  }, true);

  // Наблюдатель #2: появление новых узлов и переключение видимости внутри #wrap/body (без шторма от MathQuill курсора / draw / mat-tr / 1Hz таймера)
  function startBodyObserver() {
    if (!document.body) return;
    const onBodyMutations = (muts) => {
      if (!isWinter() || window.__matMutating) return;
      let needsDyn = false;
      let needsTimerWarn = false;
      for (const m of muts) {
        if (m.target.nodeType === 1 && m.target.closest?.(SKIP_SEL)) continue;
        if (m.type === 'childList') {
          const inButtonBar = m.target.nodeType === 1 && !!m.target.closest?.('table#buttonBar, #timer, [id*="timer" i], [class*="timer" i]');
          if (inButtonBar) {
            if (m.target.closest?.('#buttons')) {
              needsDyn = true;
            } else {
              // 1Hz обновления таймера (<b> внутри td#timer): лёгкая проверка warn вместо полного syncDynamicControls()
              needsTimerWarn = true;
            }
            continue;
          }
          let sawElem = false;
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && !n.matches?.(SKIP_SEL)) {
              sawElem = true;
              scheduleScan(90, n);
            }
          }
          if (!sawElem) {
            for (const n of m.removedNodes) {
              if (n.nodeType === 1 && !n.matches?.(SKIP_SEL)) {
                sawElem = true;
                break;
              }
            }
          }
          if (sawElem) needsDyn = true;
        } else if (m.type === 'attributes') {
          const el = m.target;
          if (m.attributeName === 'class') {
            const stripCls = (v) => (v || '').replace(/\b(?:mat-tr-(?:loading|rel|1line|reveal)|mq-blink)\b/g, '').replace(/\s+/g, ' ').trim();
            if (stripCls(m.oldValue) === stripCls(el.getAttribute('class'))) continue;
          }
          if (m.attributeName === 'style') {
            const strip = (v) => (v || '')
              .replace(/--m[xy]\s*:[^;]*;?/g, '')
              .replace(/--mat-[a-z0-9-]+\s*:[^;]*;?/gi, '')
              .replace(/\s+/g, ' ')
              .replace(/;\s*;+/g, ';')
              .replace(/^;\s*|;\s*$/g, '')
              .trim();
            if (strip(m.oldValue) === strip(el.getAttribute('style'))) continue;
          }
          if (el.matches?.('#questions > div.question')) {
            if (!el.hidden && el.style.display !== 'none') {
              syncDynamicControls();
              scheduleScan(0, el);
            } else {
              needsDyn = true;
            }
            continue;
          }
          const qBar = getQuizProgressBar();
          if (el.id === 'progressBarPreviousButton' || el.id === 'progressBarNextButton'
              || el.id?.startsWith('stepButton-') || el.id?.startsWith('unitModules-')
              || el.classList?.contains('questionWidget-choiceLetterCircle')
              || el.classList?.contains('questionWidget-submitButton')
              || el.parentElement?.classList?.contains('questionWidget-healthFrame')
              || (qBar && qBar.contains(el))
              || el.closest?.('table#buttonBar #buttons, table.choicesTable, table.questionWidget-choicesTable')) {
            needsDyn = true;
            if (el.id?.startsWith('unitModules-')) scheduleScan(60, el);
          } else if (el.closest?.('table#buttonBar, #timer, [id*="timer" i], [class*="timer" i]')) {
            needsTimerWarn = true;
          } else if (el.matches?.(`${MODAL_SEL}, .questionWidget-result, [class*="feedback" i]`)) {
            scheduleScan(16, el);
          } else if (
            (m.attributeName === 'style' && /display\s*:\s*none/i.test(m.oldValue || '') && el.style.display !== 'none')
            || (m.attributeName === 'hidden' && !el.hidden)
          ) {
            scheduleScan(30, el);
          } else if (el.matches?.('.step, .questionWidget, .question, .unit, [id^="unitModules-"], [class*="explanation" i], [class*="solution" i]')) {
            scheduleScan(60, el);
          }
        }
      }
      if (needsDyn) scheduleDynSync();
      else if (needsTimerWarn) scheduleTimerWarnSync();
    };
    const bodyMo = new MutationObserver(onBodyMutations);
    bodyMo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ['style', 'class', 'hidden'],
    });
    if (typeof window.__matRegisterObserver === 'function') {
      window.__matRegisterObserver(bodyMo, onBodyMutations);
    } else {
      (window.__matPendingObservers = window.__matPendingObservers || []).push([bodyMo, onBodyMutations]);
    }
  }

  window.addEventListener('load', () => {
    if (!isWinter()) return;
    if (cachedSheetSig && computeSheetSig() === cachedSheetSig) {
      syncDynamicControls();
      return;
    }
    cachedSheetSig = '';
    classProbeCache.clear();
    scannedEls = new WeakSet();
    scheduleScan(0, null);
  }, { passive: true });

  window.addEventListener('resize', () => {
    activeSpotRect = null;
    if (bgCanvas) {
      resizeCanvases();
      if (reducedMotion()) renderFrame(0, 0);
    }
  }, { passive: true });

  document.addEventListener('visibilitychange', () => {
    if (!isWinter()) return;
    if (document.hidden) {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    } else if (!reducedMotion() && !rafId && bgCanvas) {
      lastTs = 0;
      rafId = requestAnimationFrame(tick);
    }
  });

  window.__matWinter = {
    checkRoute() {
      if (!isWinter()) return;
      syncFocusMode();
      cachedSheetSig = '';
      classProbeCache.clear();
      scannedEls = new WeakSet();
      scheduleScan(40, null);
    },
  };

  function boot() {
    syncTheme();
    startBodyObserver();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
