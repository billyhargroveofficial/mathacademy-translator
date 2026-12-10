'use strict';
// Пометки «учил / не учил» по старому аккаунту: только отрисовка на странице, никаких запросов к сайту.
(() => {
  if (window.__maKnownLoaded || !window.__maKnown) return;
  window.__maKnownLoaded = true;
  const { byId, byName } = window.__maKnown;
  const LABEL = {
    L: ['✓ учил', '#1f9d55'],
    P: ['✓ диагностика', '#1f9d55'],
    C: ['≈ условно', '#c28a00'],
    N: ['новая', '#8a8f98'],
  };
  const TASKS_KEY = 'ma-known-tasks';   // id задания -> статус, чтобы показать плашку и внутри урока
  let tasks = {};
  try { tasks = JSON.parse(sessionStorage.getItem(TASKS_KEY) || localStorage.getItem(TASKS_KEY) || '{}'); } catch (e) {}
  const saveTasks = () => { try { localStorage.setItem(TASKS_KEY, JSON.stringify(tasks)); } catch (e) {} };

  function chip(code) {
    const [t, c] = LABEL[code];
    const s = document.createElement('span');
    s.className = 'ma-known notranslate mat-keep';
    s.textContent = t;
    s.style.cssText = `display:inline-block;margin-left:8px;padding:1px 7px;border-radius:9px;font-size:11px;` +
      `font-weight:600;line-height:16px;vertical-align:middle;color:#fff;background:${c};white-space:nowrap;`;
    return s;
  }
  const norm = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();

  function mark(el, code) {
    if (!code || el.dataset.maKnown) return;
    el.dataset.maKnown = code;
    el.append(chip(code));
  }

  function scan(root = document) {
    // Ссылки на тему: /topics/<id> — точное совпадение по id.
    root.querySelectorAll?.('a[href*="/topics/"]').forEach((a) => {
      if (a.id.startsWith('taskStartButton') || !/[a-z]{3}/i.test(a.textContent) || /^start$/i.test(a.textContent.trim())) return;
      const m = a.getAttribute('href').match(/\/topics\/(\d+)/);
      if (m) mark(a, byId[m[1]]);
    });
    // Предстоящие задания: у них только название темы.
    root.querySelectorAll?.('[id^="taskName-"]').forEach((el) => {
      if (el.dataset.maKnown) return;
      const name = norm(el.dataset.maName || el.textContent);
      el.dataset.maName = name;
      const code = byName[name];
      if (!code) return;
      mark(el, code);
      tasks[el.id.slice(9)] = code;
      saveTasks();
    });
  }

  // Внутри урока: если в адресе есть id задания, которое мы видели на главной, — плашка в углу.
  function lessonBadge() {
    const m = location.pathname.match(/(\d{6,})/);
    const code = m && tasks[m[1]];
    let b = document.getElementById('ma-known-float');
    if (!code) { b?.remove(); return; }
    if (!b) {
      b = chip(code);
      b.id = 'ma-known-float';
      b.style.position = 'fixed'; b.style.left = '12px'; b.style.bottom = '12px';
      b.style.zIndex = 2147483646; b.style.fontSize = '13px'; b.style.padding = '4px 10px';
      document.body.append(b);
    }
  }

  scan(); lessonBadge();
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; scan(); lessonBadge(); });
  }).observe(document.body, { childList: true, subtree: true });
})();
