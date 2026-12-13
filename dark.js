'use strict';
// Включает тёмную тему до отрисовки страницы. Выбор хранится в localStorage сайта: так его можно
// прочитать синхронно на document_start, без мигания белым.
// HTML-статьи arXiv (arxiv.org/html/…) расширение показывает как статью в X (content.css, .mat-article),
// а списки (/list/…) — лентой (.mat-feed). У обоих своя палитра (тёмная — .mat-feed-dark), инверсия не нужна;
// родную тему arXiv (ключ ar5iv_theme) держим светлой, чтобы её цвета не спорили с нашими.
(() => {
  const KEY = 'mat-dark';
  const getRoot = () => document.documentElement;
  const article = /(^|\.)arxiv\.org$/.test(location.hostname) && /^\/html\//.test(location.pathname);
  // Списки arXiv (/list/…) расширение показывает лентой в стиле X (content.css, .mat-feed) со своей
  // тёмной палитрой — инверсия там не нужна.
  const feed = /(^|\.)arxiv\.org$/.test(location.hostname) && /^\/(list|catchup)\//.test(location.pathname);
  const saved = () => {
    try { return localStorage.getItem(KEY) !== '0'; } catch { return true; }
  };
  const on = saved;
  const own = feed || article;   // страницы с нашей палитрой
  // Скрипт arXiv в <head> читает ar5iv_theme уже после нас, поэтому до загрузки хватает localStorage.
  function applyClasses(darkOn) {
    const root = getRoot();
    if (!root) return false;
    if (article) { try { localStorage.setItem('ar5iv_theme', 'light'); } catch {} root.classList.add('mat-article'); }
    if (feed) root.classList.add('mat-feed');
    if (own) root.classList.toggle('mat-feed-dark', darkOn);
    else root.classList.toggle('mat-dark', darkOn);
    return true;
  }
  if (!applyClasses(saved())) {
    const mo = new MutationObserver(() => {
      if (applyClasses(saved())) mo.disconnect();
    });
    mo.observe(document, { childList: true, subtree: true });
  }

  // Safari на iPhone красит полосу статуса по цвету страницы до фильтра (белому),
  // поэтому подсказываем ему цвет через theme-color: белый после invert(0.9) ≈ #1a1a1a.
  function themeColor() {
    if (!document.head) return;
    let m = document.getElementById('mat-theme-color');
    if (!m) {
      m = document.createElement('meta');
      m.name = 'theme-color';
      m.id = 'mat-theme-color';
    }
    document.head.append(m);   // последним, чтобы перекрыть theme-color сайта
    m.content = saved() ? (own ? '#000000' : '#1a1a1a') : '#ffffff';
  }
  if (document.head) themeColor();
  else document.addEventListener('DOMContentLoaded', themeColor, { once: true });
  function setDark(next) {
    const v = !!next;
    try { localStorage.setItem(KEY, v ? '1' : '0'); } catch {}
    applyClasses(v);
    themeColor();
    window.__matDark.onChange?.(v);
    try { window.MatNative?.onDarkChanged?.(v); } catch {}
    return v;
  }
  window.__matDark = {
    get: on,
    set: setDark,
    toggle() {
      return setDark(!on());
    },
  };
  addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyD') { e.preventDefault(); window.__matDark.toggle(); }
  }, true);
})();
