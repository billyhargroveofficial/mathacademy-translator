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
  const isAndroid = () => !!window.__matAndroidInk || root.classList.contains('mat-android');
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
    if (isAndroid()) return;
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
    if (isAndroid() || !document.body) return;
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
    if (isAndroid()) return;
    if (el.getAttribute('data-mat-w-spot') !== '1') el.setAttribute('data-mat-w-spot', '1');
    if (spotlightEls.has(el)) return;
    spotlightEls.add(el);
    el.addEventListener('pointerenter', () => {
      if (!isWinter()) return;
      activeSpotEl = el;
      activeSpotRect = el.getBoundingClientRect();
    }, { passive: true });
    el.addEventListener('pointerleave', (e) => {
      if (!isWinter()) return;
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

  if (!isAndroid()) {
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
  }

  function runSpringChoreography() {
    if (isAndroid() || !isWinter() || reducedMotion()) return;
    const easeSmooth = getComputedStyle(root).getPropertyValue('--mw-spring-smooth').trim()
      || 'cubic-bezier(0.22, 1, 0.36, 1)';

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
    const attrs = ['data-mat-w', 'data-mat-w-ink', 'data-mat-w-bd', 'data-mat-w-m', 'data-mat-w-dis', 'data-mat-w-step', 'data-mat-w-qseg', 'data-mat-w-choice', 'data-mat-w-health', 'data-mat-w-open', 'data-mat-w-spot'];
    for (const el of document.querySelectorAll(attrs.map((a) => `[${a}]`).join(','))) {
      for (const a of attrs) el.removeAttribute(a);
      el.style.removeProperty('--mx');
      el.style.removeProperty('--my');
    }
  }

  const STATIC_EXACT_SKIP = '#header, #stepsFrame, #stepsFrame > div, #progressBar, #progressBarPreviousButton, #progressBarNextButton, #exitButton, [id^="stepButton-"], #questions, table#buttonBar, table#buttonBar *, table.choicesTable, table.choicesTable td:first-child > div, #dailyGoalProgressBarFrame, #dailyGoalProgressBarFrame > div, [id^="day"], .button, a.button, .continueButton, .questionWidget-submitButton, .questionWidget-skipButton, #i406, #i701, #i403, #i188, #i190, #i1071, .enabledButton, .c281, .c110, .questionWidget-choiceLetterCircle, .questionWidget-healthFrame, .questionWidget-healthFrame *, .selectListFrame, .selectListOptions, .selectListOption, .c833, .selected, #confirmationDialog, #processingDialog, #flagContentDialog, #messageBox, #supportDialog, #xpGoalsDialog, #courseDialog, #i672, #i884, #coursesMenu, #userMenu, #adminMenu, #contentMenu, #i473, div.menu, [data-mat-w="tooltip"], div.c396, div.unitProgressBarFrame, div.unitProgressBarFrame table, .mathIcon, [class^="matheditor-"], .matheditor-wrapper-answer, .taskProgressBarFrame, .taskProgressBarFrame *, .leagueLevelColorFrame, .leagueLevelColorFrame *, .sidebarFrame div.course, .c75, .difficultyEasy, .difficultyModerate, .difficultyHard';
  const GLASS_CARDS_SEL = '.sidebarFrame, [id^="task-"], .step, .question, .questionWidget, .unit, #courseProgress > div, div.taskCompleted';
  const CTA_ANCESTOR_SEL = '.selected, .selectListOption, .button, a.button, .continueButton, .questionWidget-submitButton, #i406, #i701, #i190, #i1071.enabledButton, .enabledButton, [data-mat-w="cta"]';

  function getQuizProgressBar() {
    const q = document.getElementById('questions');
    const prev = q && q.previousElementSibling;
    return prev && prev.tagName === 'DIV' ? prev : null;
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
  let siteCls = { selected: new Set(), qCurrent: new Set(), qDone: new Set(), caretDisabled: new Set(), tooltip: new Set() };
  function getSiteClasses() {
    let totalRules = 0;
    for (const ss of document.styleSheets) {
      if (ss.href && !/mathacademy\.com/i.test(ss.href)) continue;
      try { totalRules += ss.cssRules.length; } catch {}
    }
    const sig = document.styleSheets.length + ':' + totalRules;
    if (sig === cachedSheetSig) return siteCls;
    const selected = new Set();
    const qCurrent = new Set();
    const qDone = new Set(['c87']);
    const caretDisabled = new Set();
    const tooltip = new Set();
    for (const ss of document.styleSheets) {
      if (ss.href && !/mathacademy\.com/i.test(ss.href)) continue;
      let rules;
      try { rules = ss.cssRules; } catch { continue; }
      for (const r of rules) {
        if (!r.selectorText || !r.style) continue;
        const m = /^(div|span)?\.(c\d+)$/.exec(r.selectorText.trim());
        if (!m) continue;
        const tag = m[1] || '', cls = m[2];
        const bg = r.style.backgroundColor;
        const col = r.style.color;
        if (tag !== 'span') {
          if (bg === 'rgb(64, 64, 64)' && col === 'rgb(255, 255, 255)') selected.add(cls);
          else if (bg === 'rgb(0, 165, 255)') qCurrent.add(cls);
          else if (bg === 'rgb(9, 107, 183)') qDone.add(cls);
          const bgImg = r.style.backgroundImage || '';
          if (bgImg.includes('caret') && (bgImg.includes('disabled') || r.style.cursor === 'default')) {
            caretDisabled.add(cls);
          }
        }
        if (r.style.position === 'absolute' && bg === 'rgb(30, 25, 78)' && parseInt(r.style.zIndex, 10) >= 100) {
          tooltip.add(cls);
        }
      }
    }
    cachedSheetSig = sig;
    siteCls = { selected, qCurrent, qDone, caretDisabled, tooltip };
    return siteCls;
  }

  function hasAnyClass(el, set) {
    for (const c of el.classList) if (set.has(c)) return true;
    return false;
  }

  // Динамическая синхронизация интерактивных состояний урока/квиза/прогресса (read -> write без layout thrashing)
  function syncDynamicControls() {
    if (!isWinter()) return;
    const sc = getSiteClasses();
    const ops = [];
    for (const hb of document.querySelectorAll('div.questionWidget-healthFrame > div')) {
      const bg = parseRgb(getComputedStyle(hb).backgroundColor);
      ops.push([hb, 'data-mat-w-health', (bg && isBlueTint(bg[0], bg[1], bg[2])) ? 'blue' : null]);
    }
    for (const arr of document.querySelectorAll('[id^="unitArrow-"]')) {
      const mod = document.getElementById('unitModules-' + arr.id.slice('unitArrow-'.length));
      ops.push([arr, 'data-mat-w-open', (mod && mod.offsetHeight > 0) ? '1' : null]);
    }
    for (const id of ['progressBarPreviousButton', 'progressBarNextButton']) {
      const btn = document.getElementById(id);
      if (!btn) continue;
      const dis = hasAnyClass(btn, sc.caretDisabled);
      ops.push([btn, 'data-mat-w-dis', dis ? '1' : null]);
    }
    if (sc.tooltip.size && document.body) {
      for (const el of document.body.children) {
        if ((el.tagName === 'DIV' || el.tagName === 'SPAN') && hasAnyClass(el, sc.tooltip)) {
          ops.push([el, 'data-mat-w', 'tooltip']);
        }
      }
    }
    for (const seg of document.querySelectorAll('[id^="stepButton-"]')) {
      const raw = (seg.style.backgroundColor || '').toLowerCase();
      const cls = seg.className || '';
      let val = null;
      if (/correct|green/.test(cls) || /rgb\(\s*0\s*,\s*1[02]\d/.test(raw) || raw === 'green') val = 'correct';
      else if (/incorrect|wrong|red/.test(cls) || /rgb\(\s*2\d\d\s*,\s*0/.test(raw) || raw === 'red') val = 'incorrect';
      else if (hasAnyClass(seg, sc.qDone) || /completed|done|visited/.test(cls) || (raw && !seg.classList.contains('current'))) val = 'done';
      ops.push([seg, 'data-mat-w-step', val]);
    }
    for (const c of document.querySelectorAll('div.questionWidget-choiceLetterCircle, table.choicesTable td:first-child > div')) {
      const bg = parseRgb(c.style.backgroundColor);
      const isFilled = !!(bg && bg[3] > 0.2 && (bg[0] + bg[1] + bg[2]) < 680);
      const colRaw = (c.style.color || '').toLowerCase();
      const whiteInk = colRaw === 'white' || colRaw === '#fff' || colRaw === '#ffffff' || colRaw === 'rgb(255, 255, 255)';
      let val = null;
      if (bg && bg[1] > bg[0] + 25 && bg[1] > bg[2] + 20) val = 'correct';
      else if (bg && bg[0] > bg[1] + 40 && bg[0] > bg[2] + 40) val = 'incorrect';
      else if (c.classList.contains('selected') || hasAnyClass(c, sc.selected) || isFilled || whiteInk) val = 'selected';
      ops.push([c, 'data-mat-w-choice', val]);
    }
    for (const sb of document.querySelectorAll('div.questionWidget-submitButton')) {
      const bg = parseRgb(sb.style.backgroundColor);
      const dis = sb.classList.contains('c110') || sb.classList.contains('disabled')
        || (bg && bg[0] > 180 && bg[1] > 180 && bg[2] > 180 && Math.abs(bg[0] - bg[2]) < 15);
      ops.push([sb, 'data-mat-w-dis', dis ? '1' : null]);
    }
    // Страница теста / квиза: стрелки листания (< / >), нижние кнопки Назад/Далее и сегменты прогресса (без :has())
    const qProg = getQuizProgressBar();
    if (qProg) {
      for (const arrow of [qProg.firstElementChild, qProg.lastElementChild]) {
        if (!arrow || arrow.tagName !== 'DIV') continue;
        const cs = getComputedStyle(arrow);
        const dis = cs.cursor === 'default' || cs.backgroundImage.includes('disabled');
        ops.push([arrow, 'data-mat-w-dis', dis ? '1' : null]);
      }
      const kids = qProg.children;
      for (let i = 1; i < kids.length - 1; i++) {
        const bar = kids[i].lastElementChild;
        if (!bar) continue;
        const cls = bar.className || '';
        let state = null;
        if (hasAnyClass(bar, sc.qCurrent) || /current/i.test(cls)) state = 'current';
        else if (hasAnyClass(bar, sc.qDone) || /answered|done|complete/i.test(cls)) state = 'done';
        else if (bar.classList.contains('c1050') || bar.classList.contains('c1049')) state = 'empty';
        ops.push([bar, 'data-mat-w-qseg', state]);
      }
    }
    for (const btn of document.querySelectorAll('table#buttonBar td#buttons > div:nth-child(1), table#buttonBar td#buttons > div:nth-child(2)')) {
      const dis = btn.classList.contains('c287') || btn.classList.contains('disabled') || getComputedStyle(btn).cursor === 'default';
      ops.push([btn, 'data-mat-w-dis', dis ? '1' : null]);
    }
    for (const [el, attr, val] of ops) setAttrIfChanged(el, attr, val);
  }

  function scanSurfaces(scanRoot = null, skipDyn = false) {
    if (!isWinter() || !document.body) return;
    syncFocusMode();
    if (!skipDyn) syncDynamicControls();

    const writes = [];
    const queued = new Map();
    const queuedCta = new Set();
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
        if (d !== scanRoot && !scanRoot.contains(d)) continue;
        if (d.childElementCount === 0 && d.textContent.trim().length > 2 && d.textContent.trim().length < 40) {
          queueWrite(d, 'data-mat-w', 'date-header');
        }
      }
    }

    const quizRoots = [];
    if (!scanRoot) {
      const qEl = document.getElementById('questions');
      const bbEl = document.getElementById('buttonBar');
      for (const anchor of [qEl, bbEl]) {
        if (!anchor) continue;
        let top = anchor;
        while (top.parentElement && top.parentElement !== document.body) top = top.parentElement;
        if (top.parentElement === document.body && top.tagName === 'DIV') quizRoots.push(top);
      }
    }
    const bases = scanRoot
      ? [scanRoot]
      : [document.getElementById('wrap'), ...quizRoots]
          .filter((el, i, arr) => el && el.isConnected && arr.indexOf(el) === i);
    const qProg = getQuizProgressBar();
    if (bases.length) {
      const mode = winterMode();
      const sel = 'div, section, article, aside, table, td, th, tr, span, p, li, h1, h2, h3, h4, h5, h6, label, blockquote, button, a, strong, b, em, small, dt, dd';
      const nodes = [];
      for (const base of bases) {
        if (base.matches?.(sel)) nodes.push(base);
        for (const n of base.querySelectorAll(sel)) nodes.push(n);
      }

      const processNodeSlice = (startIdx, endIdx) => {
        const localWrites = [];
        const localQueueWrite = (el, attr, val) => {
          let set = queued.get(el);
          if (set?.has(attr)) return;
          if (!set) { set = new Set(); queued.set(el, set); }
          set.add(attr);
          if (attr === 'data-mat-w' && val === 'cta') queuedCta.add(el);
          if (el.getAttribute(attr) !== val) localWrites.push([el, attr, val]);
        };

        // ФАЗА 1: ТОЛЬКО ЧТЕНИЕ (0 forced synchronous reflow!)
        for (let idx = startIdx; idx < endIdx; idx++) {
          const el = nodes[idx];
          if (!el || !el.isConnected || scannedEls.has(el)) continue;
          if (el.closest(SKIP_SEL)) { scannedEls.add(el); continue; }
          if (el.matches(STATIC_EXACT_SKIP) || isQuizChromeNode(el, qProg)) { scannedEls.add(el); continue; }
          // Пропускаем скрытые/свёрнутые узлы (перепроверим их, когда раскроются!)
          if (el.offsetWidth === 0 && el.offsetHeight === 0 && el.tagName !== 'TR' && el.tagName !== 'TD') continue;

          scannedEls.add(el);
          const cs = getComputedStyle(el);
          const inCta = !!el.closest(CTA_ANCESTOR_SEL);

          if (!el.hasAttribute('data-mat-w') && !el.hasAttribute('data-mat-w-m')
              && !isQueued(el, 'data-mat-w') && !isQueued(el, 'data-mat-w-m')) {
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
                localQueueWrite(el, 'data-mat-w-m', lvl);
                const barWrap = el.closest('div.unitProgressBarFrame');
                if (barWrap && !barWrap.hasAttribute('data-mat-w')) localQueueWrite(barWrap, 'data-mat-w', 'prog-bar');
              } else if (isMasteryCell && luma > 235 && sat < 0.08 && a > 0.96 && (el.closest('div.unitProgressBarFrame') || el.closest('[data-mat-w="prog-bar"]') || el.offsetWidth <= 24)) {
                localQueueWrite(el, 'data-mat-w-m', '0');
              } else if (blueBg && luma <= 185 && el.offsetHeight >= 24 && el.offsetHeight <= 56 && el.textContent.trim().length > 0 && el.textContent.trim().length < 40) {
                localQueueWrite(el, 'data-mat-w', 'cta');
              } else if (blueBg) {
                localQueueWrite(el, 'data-mat-w', 'tint');
              } else if (luma > 200 && g > r + 14 && g > b + 10) {
                localQueueWrite(el, 'data-mat-w', 'tint-green');
              } else if (luma > 200 && r > g + 14 && r > b + 10) {
                localQueueWrite(el, 'data-mat-w', 'tint-red');
              } else if (luma > 215 && sat < 0.14 && a > 0.96) {
                const isGlassCard = el.matches(GLASS_CARDS_SEL);
                if (!isGlassCard) {
                  const isSmallCell = el.offsetWidth <= 32 && el.offsetHeight <= 32 && el.childElementCount === 0;
                  const hasBd = parseFloat(cs.borderTopWidth) > 0 || parseFloat(cs.borderLeftWidth) > 0;
                  localQueueWrite(el, 'data-mat-w', (!isSmallCell && el.offsetWidth >= 180 && el.offsetHeight >= 40 && hasBd) ? 'card' : 'subtle');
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
              if (isBlueTint(r, g, b)) { localQueueWrite(el, 'data-mat-w-bd', 'blue'); break; }
              if (r > 185 && g > 185 && b > 185 && Math.abs(r - b) < 24) { localQueueWrite(el, 'data-mat-w-bd', '1'); break; }
            }
          }

          const isCta = inCta || queuedCta.has(el) || hasQueuedCtaAncestor(el);
          if (!isCta && !el.hasAttribute('data-mat-w-ink') && !isQueued(el, 'data-mat-w-ink') && !el.classList.contains('mat-keep')) {
            const col = parseRgb(cs.color);
            if (col) {
              const [r, g, b] = col;
              const max = Math.max(r, g, b), min = Math.min(r, g, b);
              const luma = 0.299 * r + 0.587 * g + 0.114 * b;
              if (isBlueTint(r, g, b)) {
                localQueueWrite(el, 'data-mat-w-ink', luma < 105 ? 'heading' : 'accent');
              } else if (g > 90 && r < 45 && b < 65) {
                localQueueWrite(el, 'data-mat-w-ink', 'green');
              } else if (r > 130 && g < 55 && b < 65) {
                localQueueWrite(el, 'data-mat-w-ink', 'red');
              } else if (max - min < 22) {
                if (mode === 'light' && luma > 210) localQueueWrite(el, 'data-mat-w-ink', 'body');
                else if (mode === 'dark' && luma < 95) localQueueWrite(el, 'data-mat-w-ink', 'body');
                else if (!(mode === 'dark' && r === g && g === b && (r === 163 || r === 115))) {
                  if (luma >= 95 && luma < 155) localQueueWrite(el, 'data-mat-w-ink', 'muted');
                  else if (luma >= 155 && luma < 185) localQueueWrite(el, 'data-mat-w-ink', 'subtle');
                }
              }
            }
          }
        }

        // ФАЗА 2: ТОЛЬКО ЗАПИСЬ (единый батч)
        for (const [el, attr, val] of localWrites) {
          el.setAttribute(attr, val);
        }
      };

      // На Android чанкуем проход по 120 узлов на rAF, чтобы не блокировать тапы и стилус на тяжёлых страницах
      if (isAndroid() && nodes.length > 140) {
        for (const [el, attr, val] of writes) el.setAttribute(attr, val);
        writes.length = 0;
        const CHUNK = 120;
        let cursor = 0;
        const stepChunk = () => {
          if (!isWinter()) return;
          const end = Math.min(nodes.length, cursor + CHUNK);
          processNodeSlice(cursor, end);
          cursor = end;
          if (cursor < nodes.length) requestAnimationFrame(stepChunk);
        };
        stepChunk();
      } else {
        for (const [el, attr, val] of writes) el.setAttribute(attr, val);
        writes.length = 0;
        processNodeSlice(0, nodes.length);
      }
    }

    // Дописываем оставшиеся заголовки/топбар если bases был пуст
    for (const [el, attr, val] of writes) {
      el.setAttribute(attr, val);
    }

    const CHOREO_SEL = '.sidebarFrame, [id^="task-"], div.step, div.questionWidget, div.unit, #dailyGoalProgressBarFrame, #weeklyActivityFrame';
    if (!isAndroid() && (!scanRoot || scanRoot.matches?.(CHOREO_SEL) || scanRoot.querySelector?.(CHOREO_SEL))) {
      requestAnimationFrame(runSpringChoreography);
    }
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
      if (roots.includes(null) || roots.length > 60) {
        scanSurfaces(null);
      } else {
        const live = roots.filter((r) => r?.isConnected);
        const topRoots = live.filter((r) => !live.some((other) => other !== r && other.contains(r)));
        if (!topRoots.length) return;
        syncDynamicControls();
        for (const r of topRoots) scanSurfaces(r, true);
      }
    }, delay);
  }

  let dynTimer = 0;
  function scheduleDynSync() {
    clearTimeout(dynTimer);
    dynTimer = setTimeout(syncDynamicControls, 30);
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
      scheduleScan(20, null);
    } else {
      clearCornerFrost();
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
      if (!isWinter() || window.__matMutating) return;
      let needsDyn = false;
      for (const m of muts) {
        if (m.target.nodeType === 1 && m.target.closest?.(SKIP_SEL)) continue;
        if (m.type === 'childList') {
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
          const qBar = document.getElementById('questions')?.previousElementSibling;
          if (el.id === 'progressBarPreviousButton' || el.id === 'progressBarNextButton'
              || el.id?.startsWith('stepButton-') || el.id?.startsWith('unitModules-')
              || el.classList?.contains('questionWidget-choiceLetterCircle')
              || el.classList?.contains('questionWidget-submitButton')
              || el.parentElement?.classList?.contains('questionWidget-healthFrame')
              || (qBar && qBar.contains(el))
              || el.closest?.('table#buttonBar, table.choicesTable')) {
            needsDyn = true;
            if (el.id?.startsWith('unitModules-')) scheduleScan(60, el);
          } else if (el.matches?.('.step, .questionWidget, .question, #confirmationDialog, #flagContentDialog, #messageBox, #supportDialog, #xpGoalsDialog, #courseDialog, #coursesMenu, #userMenu, #i473')) {
            scheduleScan(60, el);
          }
        }
      }
      if (needsDyn) scheduleDynSync();
    }).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ['style', 'class'],
    });
  }

  window.addEventListener('load', () => {
    if (!isWinter()) return;
    cachedSheetSig = '';
    scheduleDynSync();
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

  function boot() {
    syncTheme();
    startBodyObserver();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
