'use strict';
// Цветные формулы и текст (\color{blue}, \color{red}, \color{black}, \colorbox{lightgray}…) на тёмном фоне:
// - Поддерживает HTML MathJax/KaTeX ([style*="color"]) И серверные MathJax SVG (<span class="c582"><svg>, .mjpage svg, mjx-container svg).
// - Без DOM-мутаций при парсинге цветов (Canvas2D fallback), без повторных обходов тысяч SVG на мигании курсора MathQuill (.mq-blink).
(() => {
  if (window.__matColors) return;
  window.__matColors = true;
  const root = document.documentElement;
  const SEL = '[style*="color"]';
  const MATH_SEL = 'mjx-container, .MathJax, .katex, .mq-math-mode, .mq-editable-field, math, .c582, .mjpage, svg[aria-labelledby^="MathJax"]';
  const MATH_SVG_SEL = '.c582 svg, .mjpage svg, mjx-container svg, .MathJax_SVG svg, svg[aria-labelledby^="MathJax"]';
  const MATH_TITLE_SEL = '.c582 svg title, .mjpage svg title, mjx-container svg title, .MathJax_SVG svg title, svg[aria-labelledby^="MathJax"] title';
  const UI_SKIP = '#mat-badge, [data-mat-draw], [data-mat-cheat], [data-mat-calc], [data-mat-gem], #mat-winter-scene';
  const touched = new Set();
  const touchedSvg = new Set();
  let checkedEl = new WeakSet();
  let checkedSvg = new WeakSet();

  const mode = () =>
    root.classList.contains('mat-winter')
      ? (root.getAttribute('data-mat-winter') === 'light' ? null : 'winter-dark')
      : root.classList.contains('mat-dark') ? 'filter'
      : root.getAttribute('data-darkreader-scheme') === 'dark' || document.querySelector('meta[name="darkreader"]') ? 'dr'
      : null;

  const rgbCache = new Map();
  let colorCtx = null;
  function toRgb(c) {
    if (!c) return null;
    const key = c.trim().toLowerCase();
    if (!key || key === 'none' || key === 'transparent' || key === 'currentcolor' || key === 'inherit' || key.startsWith('url(')) return null;
    if (rgbCache.has(key)) return rgbCache.get(key);

    let res = null;
    if (key[0] === '#') {
      if (key.length === 4) {
        res = [parseInt(key[1] + key[1], 16), parseInt(key[2] + key[2], 16), parseInt(key[3] + key[3], 16)];
      } else if (key.length === 7 || key.length === 9) {
        res = [parseInt(key.slice(1, 3), 16), parseInt(key.slice(3, 5), 16), parseInt(key.slice(5, 7), 16)];
      }
      if (res && res.some(Number.isNaN)) res = null;
    } else if (key.startsWith('rgb')) {
      const m = key.match(/[\d.]+/g);
      if (m && m.length >= 3) res = [+m[0], +m[1], +m[2]];
    }

    if (!res) {
      if (!colorCtx) {
        const cv = document.createElement('canvas');
        cv.width = 1; cv.height = 1;
        colorCtx = cv.getContext('2d');
      }
      if (colorCtx) {
        colorCtx.fillStyle = '#010203';
        colorCtx.fillStyle = key;
        if (colorCtx.fillStyle === '#010203') {
          colorCtx.fillStyle = '#040506';
          colorCtx.fillStyle = key;
          if (colorCtx.fillStyle === '#040506') {
            rgbCache.set(key, null);
            return null;
          }
        }
        const out = colorCtx.fillStyle;
        if (out[0] === '#' && out.length === 7) {
          res = [parseInt(out.slice(1, 3), 16), parseInt(out.slice(3, 5), 16), parseInt(out.slice(5, 7), 16)];
        } else {
          const m = out.match(/[\d.]+/g);
          if (m && m.length >= 3) res = [+m[0], +m[1], +m[2]];
        }
      }
    }
    rgbCache.set(key, res);
    return res;
  }

  function hsl([r, g, b]) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
    if (!d) return [0, 0, l];
    const s = d / (1 - Math.abs(2 * l - 1));
    const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [(h * 60 + 360) % 360, s, l];
  }

  function bright(orig, allowDarkGrayToWhite = false) {
    const rgb = toRgb(orig);
    if (!rgb) return null;
    let [h, s, l] = hsl(rgb);
    if (s < 0.16) {
      if (allowDarkGrayToWhite && l < 0.45) return '#f5f5f5';
      return null;
    }
    if (l >= 0.66) return null;
    const blue = h > 200 && h < 265;
    const red = h < 18 || h > 342;
    const green = h >= 85 && h <= 165;
    if (blue) h = 212;
    const outL = blue ? 73 : red ? 70 : green ? 66 : 69;
    return `hsl(${Math.round(h)} ${Math.round(Math.max(s, 0.78) * 100)}% ${outL}%)`;
  }

  function darkBoxFill(orig) {
    const rgb = toRgb(orig);
    if (!rgb) return null;
    const [h, s, l] = hsl(rgb);
    if (l < 0.35) return null;
    if (s < 0.16) return '#2c2c2e';
    return `hsl(${Math.round(h)} ${Math.round(Math.min(0.65, Math.max(0.35, s)) * 100)}% 24%)`;
  }

  function fix(el, m) {
    if (checkedEl.has(el)) return;
    checkedEl.add(el);
    if (el.closest(UI_SKIP)) return;
    if (m === 'winter-dark' && !el.closest(MATH_SEL)) return;
    if (!el.dataset.matColor) {
      const c = el.style.getPropertyValue('color');
      if (!c) return;
      el.dataset.matColor = c;
    }
    const b = bright(el.dataset.matColor, m === 'winter-dark');
    if (!b) return;
    el.style.setProperty('color', b, 'important');
    el.classList.toggle('mat-keep', m === 'filter');
    touched.add(el);
  }

  function fixSvgNode(el) {
    if (checkedSvg.has(el)) return;
    checkedSvg.add(el);
    const tag = el.tagName.toLowerCase();
    const isRect = tag === 'rect';
    const rawFill = el.dataset.matSvgFill ?? el.getAttribute('fill');
    const rawStroke = el.dataset.matSvgStroke ?? el.getAttribute('stroke');
    let changed = false;

    if (rawFill) {
      const nextFill = isRect ? darkBoxFill(rawFill) : bright(rawFill, true);
      if (nextFill) {
        if (el.dataset.matSvgFill === undefined) el.dataset.matSvgFill = rawFill;
        el.style.setProperty('fill', nextFill, 'important');
        changed = true;
      }
    }
    if (rawStroke) {
      const nextStroke = isRect ? darkBoxFill(rawStroke) : bright(rawStroke, true);
      if (nextStroke) {
        if (el.dataset.matSvgStroke === undefined) el.dataset.matSvgStroke = rawStroke;
        el.style.setProperty('stroke', nextStroke, 'important');
        changed = true;
      }
    }
    if (changed) touchedSvg.add(el);
  }

  function restore() {
    for (const el of touched) {
      if (!el.isConnected) continue;
      el.style.setProperty('color', el.dataset.matColor);
      el.classList.remove('mat-keep');
    }
    touched.clear();
    for (const el of touchedSvg) {
      if (!el.isConnected) continue;
      if (el.dataset.matSvgFill !== undefined) el.style.removeProperty('fill');
      if (el.dataset.matSvgStroke !== undefined) el.style.removeProperty('stroke');
    }
    touchedSvg.clear();
    checkedEl = new WeakSet();
    checkedSvg = new WeakSet();
  }

  function stripMathSvgTitles(scope) {
    if (!scope || !scope.querySelectorAll) return;
    const titles = scope.matches?.(MATH_TITLE_SEL) ? [scope] : scope.querySelectorAll(MATH_TITLE_SEL);
    for (const title of titles) {
      const svg = title.closest('svg');
      if (!svg || svg.closest(UI_SKIP)) continue;
      if (!svg.hasAttribute('data-mat-tex') && title.textContent) {
        svg.setAttribute('data-mat-tex', title.textContent);
      }
      title.remove();
    }
  }

  let current = null;
  function run(scope = document) {
    const m = mode();
    if (m !== current) {
      restore();
      current = m;
      scope = document;
    }
    stripMathSvgTitles(scope);
    if (!m || !scope || !scope.querySelectorAll) return;

    if (scope.matches?.(SEL)) fix(scope, m);
    for (const el of scope.querySelectorAll(SEL)) fix(el, m);

    if (m === 'winter-dark' || m === 'dr') {
      const svgs = scope.matches?.(MATH_SVG_SEL) ? [scope] : scope.querySelectorAll(MATH_SVG_SEL);
      for (const svg of svgs) {
        if (svg.closest(UI_SKIP)) continue;
        for (const el of svg.querySelectorAll('[fill], [stroke]')) {
          fixSvgNode(el);
        }
      }
    }
  }

  let t = 0;
  const pendingRoots = new Set();
  function scheduleRun(targetRoot) {
    pendingRoots.add(targetRoot || null);
    clearTimeout(t);
    t = setTimeout(() => {
      const roots = [...pendingRoots];
      pendingRoots.clear();
      if (roots.includes(null)) run(document);
      else for (const r of roots) if (r?.isConnected) run(r);
    }, 80);
  }

  // Наблюдатель #1: только смена темы на <html> (без subtree — мигание курсора MathQuill не дёргает run)
  new MutationObserver(() => scheduleRun(null)).observe(root, {
    attributes: true,
    attributeFilter: ['class', 'data-mat-winter', 'data-darkreader-scheme'],
  });

  // Наблюдатель #2: только добавление новых узлов (без attributes!)
  function startBodyObserver() {
    if (!document.body) return;
    new MutationObserver((muts) => {
      for (const mut of muts) {
        if (mut.target.nodeType === 1 && mut.target.closest?.(UI_SKIP)) continue;
        for (const n of mut.addedNodes) {
          if (n.nodeType === 1 && !n.matches?.(UI_SKIP) && !n.closest?.(UI_SKIP)) {
            scheduleRun(n);
          }
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { run(document); startBodyObserver(); }, { once: true });
  } else {
    run(document);
    startBodyObserver();
  }
})();
