'use strict';
// Плавающий портал gemini.google.com прямо внутри MathAcademy.
// Открывается кнопкой «✦ Gemini» слева снизу (рядом с Calc) или клавишей Alt+Shift+G.
// Iframe создаётся лениво при первом открытии и сохраняет чат при сворачивании.
(() => {
  if (window.__matGeminiPortalLoaded) return;
  if (!/(^|\.)mathacademy\.com$/.test(location.hostname)) return;
  if (window.top !== window.self) return;
  window.__matGeminiPortalLoaded = true;

  const URL_GEMINI = 'https://gemini.google.com/app';
  const POS_KEY = 'mat-gem-rect-v1';

  const root = document.createElement('div');
  root.id = 'mat-gem-ui';
  root.className = 'notranslate mat-gem-hidden';
  root.setAttribute('data-mat-gem', '1');

  const isDark = () =>
    document.documentElement.classList.contains('mat-dark')
    || document.documentElement.getAttribute('data-mat-winter') === 'dark';

  const syncTheme = () => {
    root.dataset.theme = isDark() ? 'dark' : 'light';
  };
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-mat-winter'],
  });

  // Кнопка-пилюля рядом с Calc
  const toggleBtn = document.createElement('button');
  toggleBtn.id = 'mat-gem-toggle';
  toggleBtn.type = 'button';
  toggleBtn.title = 'Портал Gemini (Alt+Shift+G)';
  toggleBtn.innerHTML =
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2c.5 5.2 4.8 9.5 10 10-5.2.5-9.5 4.8-10 10-.5-5.2-4.8-9.5-10-10 5.2-.5 9.5-4.8 10-10z"/></svg>'
    + '<span>Gemini</span>';

  // Плавающая панель
  const panel = document.createElement('div');
  panel.id = 'mat-gem-panel';
  panel.innerHTML = `
    <div id="mat-gem-head" title="Перетащить окно">
      <span class="mgem-title"><span class="mgem-dot"></span>Gemini</span>
      <div class="mgem-actions">
        <button type="button" class="mgem-btn" data-act="size" title="Компактный / Широкий">⤢</button>
        <button type="button" class="mgem-btn" data-act="reload" title="Обновить Gemini">↻</button>
        <button type="button" class="mgem-btn" data-act="tab" title="Открыть в отдельной вкладке">↗</button>
        <button type="button" class="mgem-btn" data-act="close" title="Свернуть (Alt+Shift+G)">✕</button>
      </div>
    </div>
    <div id="mat-gem-body"></div>
    <div class="mgem-resize mgem-resize-tl" data-dir="tl"></div>
    <div class="mgem-resize mgem-resize-br" data-dir="br"></div>
  `;

  const head = panel.querySelector('#mat-gem-head');
  const body = panel.querySelector('#mat-gem-body');
  let frame = null;
  let open = false;
  let wide = false;

  function loadSavedRect() {
    try {
      const r = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (!r) return;
      if (r.w >= 320 && r.w <= window.innerWidth - 20) panel.style.width = `${r.w}px`;
      if (r.h >= 360 && r.h <= window.innerHeight - 60) panel.style.height = `${r.h}px`;
      if (typeof r.left === 'number' && typeof r.top === 'number') {
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
        panel.style.left = `${Math.max(12, Math.min(window.innerWidth - 180, r.left))}px`;
        panel.style.top = `${Math.max(12, Math.min(window.innerHeight - 120, r.top))}px`;
      }
    } catch {}
  }

  function saveRect() {
    const r = panel.getBoundingClientRect();
    try {
      localStorage.setItem(POS_KEY, JSON.stringify({
        left: Math.round(r.left),
        top: Math.round(r.top),
        w: Math.round(r.width),
        h: Math.round(r.height),
      }));
    } catch {}
  }

  function ensureFrame() {
    if (frame) return;
    frame = document.createElement('iframe');
    frame.id = 'mat-gem-frame';
    frame.src = URL_GEMINI;
    frame.allow = 'clipboard-read; clipboard-write; microphone';
    body.append(frame);
  }

  function setOpen(next) {
    open = !!next;
    if (open) ensureFrame();
    root.classList.toggle('mat-gem-hidden', !open);
    toggleBtn.classList.toggle('active', open);
  }

  toggleBtn.addEventListener('click', () => setOpen(!open));

  panel.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'close') setOpen(false);
    else if (act === 'reload') {
      if (frame) frame.src = URL_GEMINI;
    } else if (act === 'tab') {
      window.open(URL_GEMINI, '_blank', 'noopener');
    } else if (act === 'size') {
      wide = !wide;
      panel.style.width = wide ? `${Math.min(580, window.innerWidth - 40)}px` : '440px';
      panel.style.height = wide ? `${Math.min(780, window.innerHeight - 90)}px` : '620px';
      saveRect();
    }
  });

  // Перетаскивание окна за шапку
  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    e.preventDefault();
    const r = panel.getBoundingClientRect();
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    panel.style.left = `${r.left}px`;
    panel.style.top = `${r.top}px`;
    const sx = e.clientX, sy = e.clientY, sl = r.left, st = r.top;
    panel.classList.add('mgem-dragging');
    const onMove = (ev) => {
      const nl = Math.max(8, Math.min(window.innerWidth - 120, sl + ev.clientX - sx));
      const nt = Math.max(8, Math.min(window.innerHeight - 60, st + ev.clientY - sy));
      panel.style.left = `${nl}px`;
      panel.style.top = `${nt}px`;
    };
    const onUp = () => {
      panel.classList.remove('mgem-dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      saveRect();
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onUp, { once: true });
  });

  // Изменение размера за верхний-левый и нижний-правый уголки
  for (const handle of panel.querySelectorAll('.mgem-resize')) {
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const dir = handle.dataset.dir;
      const r = panel.getBoundingClientRect();
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      panel.style.left = `${r.left}px`;
      panel.style.top = `${r.top}px`;
      panel.style.width = `${r.width}px`;
      panel.style.height = `${r.height}px`;
      const sx = e.clientX, sy = e.clientY;
      panel.classList.add('mgem-dragging');
      const onMove = (ev) => {
        const dx = ev.clientX - sx, dy = ev.clientY - sy;
        if (dir === 'br') {
          panel.style.width = `${Math.max(320, Math.min(window.innerWidth - r.left - 12, r.width + dx))}px`;
          panel.style.height = `${Math.max(360, Math.min(window.innerHeight - r.top - 12, r.height + dy))}px`;
        } else {
          const nw = Math.max(320, Math.min(r.right - 12, r.width - dx));
          const nh = Math.max(360, Math.min(r.bottom - 12, r.height - dy));
          panel.style.left = `${r.right - nw}px`;
          panel.style.top = `${r.bottom - nh}px`;
          panel.style.width = `${nw}px`;
          panel.style.height = `${nh}px`;
        }
      };
      const onUp = () => {
        panel.classList.remove('mgem-dragging');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        saveRect();
      };
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', onUp, { once: true });
    });
  }

  // Горячая клавиша Alt+Shift+G
  window.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyG') {
      e.preventDefault();
      setOpen(!open);
    }
  }, true);

  root.append(toggleBtn, panel);
  document.body.append(root);
  loadSavedRect();

  window.__matGemini = {
    isOpen: () => open,
    set: setOpen,
    toggle: () => setOpen(!open),
  };
})();
