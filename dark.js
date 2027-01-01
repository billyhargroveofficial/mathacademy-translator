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
      const d = localStorage.getItem(KEY_DARK);
      if (d === '0') return isMA ? 'winter-light' : 'light';
      if (d === '1') return isMA ? 'winter-dark' : 'dark';
      const prefersDark = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)').matches : true;
      return isMA ? (prefersDark ? 'winter-dark' : 'winter-light') : (prefersDark ? 'dark' : 'light');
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
    mo.observe(document, { childList: true });
  }

  function themeColor() {
    if (!document.head) return;
    let m = document.getElementById('mat-theme-color');
    if (!m) {
      m = document.createElement('meta');
      m.name = 'theme-color';
      m.id = 'mat-theme-color';
    }
    if (m.parentNode !== document.head) document.head.append(m);
    const t = readTheme();
    const nextColor = own ? (isDarkTheme(t) ? '#000000' : '#ffffff')
      : t === 'winter-dark' ? '#000000'
      : t === 'winter-light' ? '#fcfcfc'
      : t === 'dark' ? '#1a1a1a'
      : '#ffffff';
    if (m.content !== nextColor) m.content = nextColor;
  }
  if (document.head) themeColor();
  else document.addEventListener('DOMContentLoaded', themeColor, { once: true });

  function setTheme(next) {
    const t = normalizeTheme(next);
    const prev = readTheme();
    const darkOn = isDarkTheme(t);
    const root = getRoot();
    const winterOn = isWinterTheme(t);
    const alreadySynced = prev === t && root && (
      own
        ? root.classList.contains('mat-feed-dark') === darkOn
        : root.classList.contains('mat-dark') === darkOn
          && root.classList.contains('mat-winter') === winterOn
          && (!winterOn || root.getAttribute('data-mat-winter') === (darkOn ? 'dark' : 'light'))
    );
    try {
      localStorage.setItem(KEY_THEME, t);
      localStorage.setItem(KEY_DARK, darkOn ? '1' : '0');
    } catch {}
    if (alreadySynced) return t;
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

  addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    const t = readTheme();
    applyClasses(t);
    themeColor();
    window.__matDark.onChange?.(isDarkTheme(t), t);
  }, { passive: true });

  addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyD') { e.preventDefault(); e.stopImmediatePropagation(); window.__matDark.toggle(); }
    else if (isMA && e.altKey && e.shiftKey && e.code === 'KeyW') { e.preventDefault(); e.stopImmediatePropagation(); window.__matDark.toggleWinter(); }
  }, true);
})();
