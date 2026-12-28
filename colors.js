'use strict';
// Цветные формулы и текст (\color{blue}, \color{red}, \color{black}, \colorbox{lightgray}…) на тёмном фоне:
// - Поддерживает HTML MathJax/KaTeX ([style*="color"]) И серверные MathJax SVG (fill/stroke атрибуты + inline style).
// - Без DOM-мутаций при парсинге цветов (Canvas2D fallback), без пробуждений на .mq-blink (наблюдаем только style/fill/stroke).
(() => {
  if (window.__matColors) return;
  window.__matColors = true;
  const root = document.documentElement;
  const SEL = '[style*="color"]';
  const MATH_SEL = 'mjx-container, .MathJax, .katex, .mq-math-mode, .mq-editable-field, math, .c582, .mjpage, svg[aria-labelledby^="MathJax"]';
  const MATH_SVG_SEL = '.c582 svg, .mjpage svg, mjx-container svg, .MathJax_SVG svg, svg[aria-labelledby^="MathJax"]';
  const SVG_NODE_SEL = '[fill], [stroke], [style*="fill"], [style*="stroke"], [data-mat-svg-fill], [data-mat-svg-stroke]';
  const MATH_TITLE_SEL = '.c582 svg title, .mjpage svg title, mjx-container svg title, .MathJax_SVG svg title, svg[aria-labelledby^="MathJax"] title';
  const UI_SKIP = '#mat-badge, [data-mat-draw], [data-mat-cheat], [data-mat-calc], [data-mat-gem], #mat-winter-scene';
  const touched = new Set();
  const touchedSvg = new Set();
  let seenElColor = new WeakMap();
  let seenSvgStyle = new WeakMap();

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
      } else if (key.length === 5) {
        const a = parseInt(key[4] + key[4], 16);
        if (!Number.isNaN(a) && a >= 13) {
          res = [parseInt(key[1] + key[1], 16), parseInt(key[2] + key[2], 16), parseInt(key[3] + key[3], 16)];
        }
      } else if (key.length === 7) {
        res = [parseInt(key.slice(1, 3), 16), parseInt(key.slice(3, 5), 16), parseInt(key.slice(5, 7), 16)];
      } else if (key.length === 9) {
        const a = parseInt(key.slice(7, 9), 16);
        if (!Number.isNaN(a) && a >= 13) {
          res = [parseInt(key.slice(1, 3), 16), parseInt(key.slice(3, 5), 16), parseInt(key.slice(5, 7), 16)];
        }
      }
      if (res && res.some(Number.isNaN)) res = null;
    } else if (key.startsWith('rgb')) {
      const m = key.match(/[\d.]+%?/g);
      if (m && m.length >= 3) {
        let okAlpha = true;
        if (m.length >= 4) {
          const rawA = m[3];
          const aVal = rawA.endsWith('%') ? parseFloat(rawA) / 100 : parseFloat(rawA);
          if (Number.isFinite(aVal) && aVal < 0.05) okAlpha = false;
        }
        const ch = (v) => (v.endsWith('%') ? parseFloat(v) * 2.55 : parseFloat(v));
        if (okAlpha) res = [ch(m[0]), ch(m[1]), ch(m[2])];
      }
    }

    if (!res && !key.startsWith('#') && !key.startsWith('rgb')) {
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
          if (m && m.length >= 3 && (m.length < 4 || parseFloat(m[3]) >= 0.05)) {
            res = [+m[0], +m[1], +m[2]];
          }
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
    if (el.closest(UI_SKIP)) return;
    const curColor = el.style.getPropertyValue('color');
    if (m === 'winter-dark' && !el.closest(MATH_SEL)) {
      if (curColor) seenElColor.set(el, curColor);
      return;
    }
    if (!curColor) return;
    if (seenElColor.get(el) === curColor) return;
    if (el.dataset.matAppliedColor && curColor === el.dataset.matAppliedColor) {
      seenElColor.set(el, curColor);
      return;
    }
    el.dataset.matColor = curColor;
    const b = bright(curColor, m === 'winter-dark');
    if (!b) {
      delete el.dataset.matAppliedColor;
      el.classList.remove('mat-keep');
      touched.delete(el);
      seenElColor.set(el, curColor);
      return;
    }
    el.style.setProperty('color', b, 'important');
    const applied = el.style.getPropertyValue('color');
    el.dataset.matAppliedColor = applied;
    seenElColor.set(el, applied);
    el.classList.toggle('mat-keep', m === 'filter');
    touched.add(el);
  }

  function fixSvgProp(el, prop, isRect) {
    const dataKey = prop === 'fill' ? 'matSvgFill' : 'matSvgStroke';
    const inlineKey = prop === 'fill' ? 'matSvgInlineFill' : 'matSvgInlineStroke';
    const appliedKey = prop === 'fill' ? 'matAppliedSvgFill' : 'matAppliedSvgStroke';

    const curInline = el.style.getPropertyValue(prop);
    const attrVal = el.getAttribute(prop) || '';
    const isOurs = !!(el.dataset[appliedKey] && curInline === el.dataset[appliedKey]);
    const raw = isOurs ? (el.dataset[inlineKey] || attrVal) : (curInline || attrVal);

    if (!raw) {
      if (isOurs || el.dataset[dataKey] !== undefined) {
        el.style.removeProperty(prop);
        delete el.dataset[dataKey];
        delete el.dataset[inlineKey];
        delete el.dataset[appliedKey];
      }
      return false;
    }

    const next = isRect ? darkBoxFill(raw) : bright(raw, true);
    if (!next) {
      if (isOurs) el.style.removeProperty(prop);
      delete el.dataset[dataKey];
      delete el.dataset[inlineKey];
      delete el.dataset[appliedKey];
      return false;
    }

    el.dataset[dataKey] = raw;
    if (!isOurs && curInline) el.dataset[inlineKey] = curInline;
    else if (!curInline) delete el.dataset[inlineKey];
    el.style.setProperty(prop, next, 'important');
    el.dataset[appliedKey] = el.style.getPropertyValue(prop);
    return true;
  }

  function fixSvgNode(el) {
    const attrFill = el.getAttribute('fill') || '';
    const attrStroke = el.getAttribute('stroke') || '';
    const stFill = el.style.getPropertyValue('fill');
    const stStroke = el.style.getPropertyValue('stroke');
    const sig = `${attrFill}|${attrStroke}|${stFill}|${stStroke}`;
    if (seenSvgStyle.get(el) === sig) return;

    const isRect = el.tagName.toLowerCase() === 'rect';
    const fChanged = fixSvgProp(el, 'fill', isRect);
    const sChanged = fixSvgProp(el, 'stroke', false);

    const newSig = `${el.getAttribute('fill') || ''}|${el.getAttribute('stroke') || ''}|${el.style.getPropertyValue('fill')}|${el.style.getPropertyValue('stroke')}`;
    seenSvgStyle.set(el, newSig);

    if (fChanged || sChanged) touchedSvg.add(el);
    else touchedSvg.delete(el);
  }

  function restore() {
    for (const el of touched) {
      if (el.dataset.matColor !== undefined) {
        el.style.setProperty('color', el.dataset.matColor);
      }
      delete el.dataset.matAppliedColor;
      el.classList.remove('mat-keep');
    }
    touched.clear();
    for (const el of touchedSvg) {
      if (el.dataset.matSvgInlineFill !== undefined) el.style.setProperty('fill', el.dataset.matSvgInlineFill);
      else if (el.dataset.matSvgFill !== undefined) el.style.removeProperty('fill');
      if (el.dataset.matSvgInlineStroke !== undefined) el.style.setProperty('stroke', el.dataset.matSvgInlineStroke);
      else if (el.dataset.matSvgStroke !== undefined) el.style.removeProperty('stroke');
      delete el.dataset.matSvgFill;
      delete el.dataset.matSvgStroke;
      delete el.dataset.matSvgInlineFill;
      delete el.dataset.matSvgInlineStroke;
      delete el.dataset.matAppliedSvgFill;
      delete el.dataset.matAppliedSvgStroke;
    }
    touchedSvg.clear();
    seenElColor = new WeakMap();
    seenSvgStyle = new WeakMap();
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
      if (scope !== document && scope.closest?.(MATH_SVG_SEL) && !scope.closest(UI_SKIP)) {
        if (scope.matches?.(SVG_NODE_SEL) || scope.dataset?.matSvgFill !== undefined || scope.dataset?.matSvgStroke !== undefined) {
          fixSvgNode(scope);
        }
        for (const el of scope.querySelectorAll(SVG_NODE_SEL)) fixSvgNode(el);
      }
      const svgs = scope.matches?.(MATH_SVG_SEL) ? [scope] : scope.querySelectorAll(MATH_SVG_SEL);
      for (const svg of svgs) {
        if (svg.closest(UI_SKIP)) continue;
        for (const el of svg.querySelectorAll(SVG_NODE_SEL)) {
          fixSvgNode(el);
        }
      }
    }
  }

  let t = 0;
  let firstQueuedAt = 0;
  const pendingRoots = new Set();
  function flushScheduled() {
    clearTimeout(t);
    t = 0;
    firstQueuedAt = 0;
    const roots = [...pendingRoots];
    pendingRoots.clear();
    if (roots.includes(null) || roots.length > 60) {
      run(document);
    } else {
      const live = roots.filter((r) => r?.isConnected);
      const topRoots = live.filter((r) => !live.some((o) => o !== r && o.contains(r)));
      for (const r of topRoots) run(r);
    }
    if (touched.size > 200) {
      for (const el of touched) {
        if (!el.isConnected) touched.delete(el);
      }
    }
    if (touchedSvg.size > 200) {
      for (const el of touchedSvg) {
        if (!el.isConnected) touchedSvg.delete(el);
      }
    }
  }
  function scheduleRun(targetRoot) {
    pendingRoots.add(targetRoot || null);
    const now = performance.now();
    if (!firstQueuedAt) firstQueuedAt = now;
    if (now - firstQueuedAt >= 240) {
      flushScheduled();
      return;
    }
    clearTimeout(t);
    t = setTimeout(flushScheduled, 80);
  }

  // Наблюдатель #1: смена темы на <html>
  new MutationObserver(() => scheduleRun(null)).observe(root, {
    attributes: true,
    attributeFilter: ['class', 'data-mat-winter', 'data-darkreader-scheme'],
  });

  // Наблюдатель #2: новые узлы + динамическая смена style/fill/stroke (без class — .mq-blink не будит!)
  function startBodyObserver() {
    if (!document.body) return;
    new MutationObserver((muts) => {
      for (const mut of muts) {
        const tgt = mut.target;
        if (tgt.nodeType === 1 && tgt.closest?.(UI_SKIP)) continue;
        if (mut.type === 'childList') {
          for (const n of mut.addedNodes) {
            if (n.nodeType === 1 && !n.matches?.(UI_SKIP) && !n.closest?.(UI_SKIP)) {
              scheduleRun(n);
            }
          }
        } else if (mut.type === 'attributes' && tgt.nodeType === 1) {
          const m = mode();
          if (!m) continue;
          if (mut.attributeName === 'style') {
            if (m !== 'winter-dark' || tgt.closest?.(MATH_SEL)) {
              const cur = tgt.style.getPropertyValue('color');
              if (!cur) {
                if (touched.delete(tgt) || tgt.dataset.matAppliedColor !== undefined) {
                  delete tgt.dataset.matAppliedColor;
                  delete tgt.dataset.matColor;
                  tgt.classList.remove('mat-keep');
                  seenElColor.delete(tgt);
                }
              } else if (cur !== tgt.dataset.matAppliedColor && seenElColor.get(tgt) !== cur) {
                scheduleRun(tgt);
              }
            }
            if ((m === 'winter-dark' || m === 'dr') && tgt.closest?.(MATH_SVG_SEL)) {
              const f = tgt.style.getPropertyValue('fill');
              const s = tgt.style.getPropertyValue('stroke');
              const fChanged = f ? f !== tgt.dataset.matAppliedSvgFill : tgt.dataset.matAppliedSvgFill !== undefined;
              const sChanged = s ? s !== tgt.dataset.matAppliedSvgStroke : tgt.dataset.matAppliedSvgStroke !== undefined;
              if ((fChanged || sChanged) && seenSvgStyle.get(tgt) !== `${tgt.getAttribute('fill') || ''}|${tgt.getAttribute('stroke') || ''}|${f}|${s}`) {
                scheduleRun(tgt);
              }
            }
          } else if (mut.attributeName === 'fill' || mut.attributeName === 'stroke') {
            if ((m === 'winter-dark' || m === 'dr') && tgt.closest?.(MATH_SVG_SEL)) scheduleRun(tgt);
          }
        }
      }
    }).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'fill', 'stroke'],
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { run(document); startBodyObserver(); }, { once: true });
  } else {
    run(document);
    startBodyObserver();
  }
})();
