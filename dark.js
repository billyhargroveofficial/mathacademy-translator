'use strict';
// Включает тему до отрисовки страницы (document_start, без мигания).
// На mathacademy.com поддерживаются 4 режима:
//   - 'winter-dark'  (по умолчанию): Зимняя Antigravity Тёмная (монохромный обсидиан + иней + метель)
//   - 'winter-light' : Зимняя Antigravity Светлая (морозный алебастр + хрусталь + снег)
//   - 'dark'         : классическая тёмная (filter: invert(0.9))
//   - 'light'        : обычная светлая MathAcademy
// Кнопка солнца/луны в draw.js и Alt+Shift+D переключают Тёмная ↔ Светлая, сохраняя зимний стиль!
// Alt+Shift+W переключает Зимний Antigravity ↔ Обычный стиль, сохраняя тёмный/светлый режим.
// На arxiv.org работает своя палитра (.mat-feed-dark / .mat-dark), зимняя тема туда не вмешивается.
(() => {
  const KEY_DARK = 'mat-dark';
  const KEY_THEME = 'mat-theme';
  const VALID = new Set(['winter-dark', 'winter-light', 'dark', 'light']);

  const getRoot = () => document.documentElement;
  const isMA = /(^|\.)mathacademy\.com$/.test(location.hostname);
  const article = /(^|\.)arxiv\.org$/.test(location.hostname) && /^\/html\//.test(location.pathname);
  const feed = /(^|\.)arxiv\.org$/.test(location.hostname) && /^\/(list|catchup)\//.test(location.pathname);
  const own = feed || article;

  function normalizeTheme(raw) {
    if (raw === 'winter') raw = 'winter-dark';
    if (!VALID.has(raw)) raw = isMA ? 'winter-dark' : 'dark';
    if (!isMA) return raw === 'light' || raw === 'winter-light' ? 'light' : 'dark';
    return raw;
  }

  function readTheme() {
    try {
      const t = localStorage.getItem(KEY_THEME);
      if (t) return normalizeTheme(t);
      if (isMA) return 'winter-dark';
      return localStorage.getItem(KEY_DARK) === '0' ? 'light' : 'dark';
    } catch {
      return isMA ? 'winter-dark' : 'dark';
    }
  }

  const isDarkTheme = (t) => t === 'winter-dark' || t === 'dark';
  const isWinterTheme = (t) => isMA && (t === 'winter-dark' || t === 'winter-light');

  function applyClasses(theme) {
    const root = getRoot();
    if (!root) return false;
    const darkOn = isDarkTheme(theme);
    const winterOn = isWinterTheme(theme);
    if (article) { try { localStorage.setItem('ar5iv_theme', 'light'); } catch {} root.classList.add('mat-article'); }
    if (feed) root.classList.add('mat-feed');
    if (own) {
      root.classList.toggle('mat-feed-dark', darkOn);
      root.classList.remove('mat-winter');
      root.removeAttribute('data-mat-winter');
    } else {
      root.classList.toggle('mat-dark', darkOn);
      root.classList.toggle('mat-winter', winterOn);
      if (winterOn) root.setAttribute('data-mat-winter', darkOn ? 'dark' : 'light');
      else root.removeAttribute('data-mat-winter');
    }
    return true;
  }

  if (!applyClasses(readTheme())) {
    const mo = new MutationObserver(() => {
      if (applyClasses(readTheme())) mo.disconnect();
    });
    mo.observe(document, { childList: true, subtree: true });
  }

  function themeColor() {
    if (!document.head) return;
    let m = document.getElementById('mat-theme-color');
    if (!m) {
      m = document.createElement('meta');
      m.name = 'theme-color';
      m.id = 'mat-theme-color';
    }
    document.head.append(m);
    const t = readTheme();
    if (own) m.content = isDarkTheme(t) ? '#000000' : '#ffffff';
    else if (t === 'winter-dark') m.content = '#000000';
    else if (t === 'winter-light') m.content = '#fcfcfc';
    else if (t === 'dark') m.content = '#1a1a1a';
    else m.content = '#ffffff';
  }
  if (document.head) themeColor();
  else document.addEventListener('DOMContentLoaded', themeColor, { once: true });

  function setTheme(next) {
    const t = normalizeTheme(next);
    const darkOn = isDarkTheme(t);
    try {
      localStorage.setItem(KEY_THEME, t);
      localStorage.setItem(KEY_DARK, darkOn ? '1' : '0');
    } catch {}
    applyClasses(t);
    themeColor();
    window.__matDark.onChange?.(darkOn, t);
    try { window.MatNative?.onDarkChanged?.(darkOn); } catch {}
    return t;
  }

  function setDark(next) {
    const cur = readTheme();
    const wantDark = !!next;
    const winter = isWinterTheme(cur);
    const target = winter
      ? (wantDark ? 'winter-dark' : 'winter-light')
      : (wantDark ? 'dark' : 'light');
    setTheme(target);
    return wantDark;
  }

  window.__matDark = {
    get: () => isDarkTheme(readTheme()),
    getTheme: readTheme,
    isWinter: () => isWinterTheme(readTheme()),
    set: setDark,
    setTheme,
    toggle() {
      return setDark(!isDarkTheme(readTheme()));
    },
    toggleWinter() {
      if (!isMA) return readTheme();
      const cur = readTheme();
      const dark = isDarkTheme(cur);
      return setTheme(isWinterTheme(cur) ? (dark ? 'dark' : 'light') : (dark ? 'winter-dark' : 'winter-light'));
    },
  };

  addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyD') { e.preventDefault(); window.__matDark.toggle(); }
    else if (isMA && e.altKey && e.shiftKey && e.code === 'KeyW') { e.preventDefault(); window.__matDark.toggleWinter(); }
  }, true);
})();
