'use strict';
// Цветные формулы и текст (\color{blue}, \color{red}, \color{black}, \colorbox{lightgray}…) на тёмном фоне:
// - Поддерживает HTML MathJax/KaTeX ([style*="color"]) И серверные MathJax SVG (<span class="c582"><svg>, .mjpage svg, mjx-container svg).
// - В тёмной теме (winter-dark / filter / Dark Reader):
//   * тёмный ахроматический текст/глифы (black, #000, #333) -> #f5f5f5
//   * цветные глифы (red, blue, green, purple, hex/rgb) -> яркие читаемые пастельно-насыщенные тона того же оттенка
//   * светлые подложки \colorbox (<rect fill="lightgray|yellow|lightblue|...">) -> тёмные подложки того же оттенка, чтобы светлый текст внутри читался идеально.
// - В светлой теме всё мгновенно восстанавливается.
(() => {
  if (window.__matColors) return;
  window.__matColors = true;
  const root = document.documentElement;
  const SEL = '[style*="color"]';
  const MATH_SEL = 'mjx-container, .MathJax, .katex, .mq-math-mode, .mq-editable-field, math, .c582, .mjpage, svg[aria-labelledby^="MathJax"]';
  const MATH_SVG_SEL = '.c582 svg, .mjpage svg, mjx-container svg, .MathJax_SVG svg, svg[aria-labelledby^="MathJax"]';
  const UI_SKIP = '#mat-badge, [data-mat-draw], [data-mat-cheat], [data-mat-calc], [data-mat-gem], #mat-winter-scene';
  const touched = new Set();
  const touchedSvg = new Set();

  const mode = () =>
    root.classList.contains('mat-winter')
      ? (root.getAttribute('data-mat-winter') === 'light' ? null : 'winter-dark')
      : root.classList.contains('mat-dark') ? 'filter'
      : root.getAttribute('data-darkreader-scheme') === 'dark' || document.querySelector('meta[name="darkreader"]') ? 'dr'
      : null;

  const probe = document.createElement('span');
  const rgbCache = new Map();
  function toRgb(c) {
    if (!c) return null;
    const key = c.trim().toLowerCase();
    if (!key || key === 'none' || key === 'transparent' || key === 'currentcolor' || key === 'inherit' || key.startsWith('url(')) return null;
    if (rgbCache.has(key)) return rgbCache.get(key);
    probe.style.color = '';
    probe.style.color = key;
    if (!probe.style.color) { rgbCache.set(key, null); return null; }
    (document.body || root).append(probe);
    const m = getComputedStyle(probe).color.match(/[\d.]+/g);
    probe.remove();
    const res = m && m.slice(0, 3).map(Number);
    rgbCache.set(key, res || null);
    return res || null;
  }
  function hsl([r, g, b]) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
    if (!d) return [0, 0, l];
    const s = d / (1 - Math.abs(2 * l - 1));
    const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [(h * 60 + 360) % 360, s, l];
  }
  // Светлый читаемый вариант того же оттенка для текста/глифов на тёмной карточке #111111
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
  // Тёмная подложка для \colorbox (<rect fill="lightgray|yellow|lightblue|...">) на тёмной карточке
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
      el.style.setProperty('color', el.dataset.matColor);
      el.classList.remove('mat-keep');
    }
    touched.clear();
    for (const el of touchedSvg) {
      if (el.dataset.matSvgFill !== undefined) el.style.removeProperty('fill');
      if (el.dataset.matSvgStroke !== undefined) el.style.removeProperty('stroke');
    }
    touchedSvg.clear();
  }

  function stripMathSvgTitles() {
    for (const title of document.querySelectorAll('.c582 svg title, .mjpage svg title, mjx-container svg title, .MathJax_SVG svg title, svg[aria-labelledby^="MathJax"] title')) {
      const svg = title.closest('svg');
      if (!svg || svg.closest(UI_SKIP)) continue;
      if (!svg.hasAttribute('data-mat-tex') && title.textContent) {
        svg.setAttribute('data-mat-tex', title.textContent);
      }
      title.remove();
    }
  }

  let current = null;
  function run() {
    stripMathSvgTitles();
    const m = mode();
    if (m !== current) { restore(); current = m; }
    if (!m) return;
    for (const el of document.querySelectorAll(SEL)) if (!touched.has(el)) fix(el, m);
    if (m === 'winter-dark' || m === 'dr') {
      for (const svg of document.querySelectorAll(MATH_SVG_SEL)) {
        if (svg.closest(UI_SKIP)) continue;
        for (const el of svg.querySelectorAll('[fill], [stroke]')) {
          if (!touchedSvg.has(el)) fixSvgNode(el);
        }
      }
    }
  }
  let t = 0;
  const later = () => { clearTimeout(t); t = setTimeout(run, 80); };
  new MutationObserver(later).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-mat-winter', 'data-darkreader-scheme'] });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
  else run();
})();
