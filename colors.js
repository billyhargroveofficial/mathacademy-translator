'use strict';
// Цветные формулы и текст (\color{blue}, \color{red}… → style="color: …") на тёмном фоне почти не видны.
// В тёмной теме заменяем такие цвета на светлые с тем же оттенком:
//   - Классическая тёмная (html.mat-dark без mat-winter — фильтр invert): помечаем .mat-keep;
//   - Зимняя тёмная (html.mat-winter[data-mat-winter="dark"] — без invert): правим ТОЛЬКО формулы,
//     не трогая UI-хром сайта (0% синевы в интерфейсе);
//   - Зимняя светлая: не трогаем;
//   - Chrome с Dark Reader: просто ставим светлый цвет.
(() => {
  if (window.__matColors) return;
  window.__matColors = true;
  const root = document.documentElement;
  const SEL = '[style*="color"]';
  const MATH_SEL = 'mjx-container, .MathJax, .katex, .mq-math-mode, .mq-editable-field, math';
  const UI_SKIP = '#mat-badge, [data-mat-draw], [data-mat-cheat], [data-mat-calc], [data-mat-gem], #mat-winter-scene';
  const touched = new Set();

  const mode = () =>
    root.classList.contains('mat-winter')
      ? (root.getAttribute('data-mat-winter') === 'light' ? null : 'winter-dark')
      : root.classList.contains('mat-dark') ? 'filter'
      : root.getAttribute('data-darkreader-scheme') === 'dark' || document.querySelector('meta[name="darkreader"]') ? 'dr'
      : null;

  const probe = document.createElement('span');
  function toRgb(c) {
    probe.style.color = '';
    probe.style.color = c;
    if (!probe.style.color) return null;
    (document.body || root).append(probe);
    const m = getComputedStyle(probe).color.match(/[\d.]+/g);
    probe.remove();
    return m && m.slice(0, 3).map(Number);
  }
  function hsl([r, g, b]) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
    if (!d) return [0, 0, l];
    const s = d / (1 - Math.abs(2 * l - 1));
    const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [(h * 60 + 360) % 360, s, l];
  }
  // Светлый вариант того же оттенка.
  function bright(orig) {
    const rgb = toRgb(orig);
    if (!rgb) return null;
    let [h, s] = hsl(rgb);
    if (s < 0.2) return null;               // серые и чёрные оставляет сама тема
    const blue = h > 200 && h < 260;
    if (blue) h = 215;
    return `hsl(${Math.round(h)} ${Math.round(Math.max(s, 0.75) * 100)}% ${blue ? 70 : 66}%)`;
  }

  function fix(el, m) {
    if (el.closest(UI_SKIP)) return;
    if (m === 'winter-dark' && !el.closest(MATH_SEL)) return;
    if (!el.dataset.matColor) {
      const c = el.style.getPropertyValue('color');
      if (!c) return;
      el.dataset.matColor = c;
    }
    const b = bright(el.dataset.matColor);
    if (!b) return;
    el.style.setProperty('color', b, 'important');
    el.classList.toggle('mat-keep', m === 'filter');
    touched.add(el);
  }
  function restore() {
    for (const el of touched) {
      el.style.setProperty('color', el.dataset.matColor);
      el.classList.remove('mat-keep');
    }
    touched.clear();
  }

  let current = null;
  function run() {
    const m = mode();
    if (m !== current) { restore(); current = m; }
    if (!m) return;
    for (const el of document.querySelectorAll(SEL)) if (!touched.has(el)) fix(el, m);
  }
  let t = 0;
  const later = () => { clearTimeout(t); t = setTimeout(run, 120); };
  new MutationObserver(later).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-mat-winter', 'data-darkreader-scheme'] });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
  else run();
})();
