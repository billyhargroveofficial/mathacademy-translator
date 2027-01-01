'use strict';
// Меню кнопки расширения (Chrome, Vivaldi, Firefox/Zen и Safari): перевод (Gemini), тема (Зимняя Тёмная/Светлая + Обычная) и рисование.
const api = globalThis.browser ?? globalThis.chrome;
const CORE_ORIGINS = [
  'https://mathacademy.com/*',
  'https://*.mathacademy.com/*',
  'https://arxiv.org/*',
  'https://*.arxiv.org/*',
  'https://generativelanguage.googleapis.com/*',
];
const KEY_ERR_RE = /Нет ключа|Некорректный ключ|\b(?:401|403)\b|API key|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT/i;
const rows = {
  translate: document.getElementById('translate'),
  theme: document.getElementById('theme-row'),
  draw: document.getElementById('draw'),
};
const themeSeg = document.getElementById('theme-seg');
const themeHint = document.getElementById('theme-hint');
const themeBtns = [...themeSeg.querySelectorAll('button[data-theme]')];
const winterBtns = themeBtns.filter((b) => b.dataset.theme.startsWith('winter-'));
const darkBtn = themeBtns.find((b) => b.dataset.theme === 'dark');
const lightBtn = themeBtns.find((b) => b.dataset.theme === 'light');
const optsRow = document.getElementById('opts');
const permBanner = document.getElementById('perm-banner');
const permBtn = document.getElementById('perm-btn');
const status = document.getElementById('status');
const note = document.getElementById('note');
let tabId = null;

function getRequestOrigins() {
  const manifestHosts = api.runtime?.getManifest?.()?.host_permissions;
  if (Array.isArray(manifestHosts) && manifestHosts.length) return manifestHosts;
  return CORE_ORIGINS;
}

async function checkHostPermissions() {
  if (!api.permissions?.contains || !permBanner) return true;
  try {
    const ok = await api.permissions.contains({ origins: CORE_ORIGINS });
    permBanner.style.display = ok ? 'none' : 'block';
    return ok;
  } catch {
    return true;
  }
}

if (permBtn) {
  permBtn.addEventListener('click', async () => {
    if (!api.permissions?.request) return;
    let granted = false;
    try {
      granted = await api.permissions.request({ origins: getRequestOrigins() });
    } catch {
      try {
        granted = await api.permissions.request({ origins: CORE_ORIGINS });
      } catch {}
    }
    if (granted) {
      permBanner.style.display = 'none';
      if (tabId != null) {
        try { await api.tabs.reload(tabId); } catch {}
      }
      window.close();
    }
  });
}

function bindActivate(el, handler) {
  el.addEventListener('click', handler);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handler(e);
    }
  });
}

function openOptions() {
  Promise.resolve()
    .then(() => api.runtime.openOptionsPage())
    .catch(() => api.tabs.create({ url: api.runtime.getURL('options.html') }))
    .catch(() => {})
    .finally(() => window.close());
}
bindActivate(optsRow, openOptions);

function isExcludedPageUrl(url) {
  if (!url) return false;
  return (
    /^https?:\/\/(?:export|static|info)\.arxiv\.org(?:\/|$)/i.test(url)
    || /^https?:\/\/(?:[^/]*\.)?arxiv\.org\/(?:pdf|src|ps|e-print)(?:\/|$|\?)/i.test(url)
    || /^https?:\/\/assets\.mathacademy\.com(?:\/|$)/i.test(url)
    || /^https?:\/\/(?:www\.)?mathacademy\.com\/(?:api|img|graphics)(?:\/|$|\?)/i.test(url)
  );
}

function showUnavailableNote(url) {
  Object.values(rows).forEach((r) => {
    r.classList.add('off-site');
    if (r.hasAttribute('tabindex')) r.setAttribute('tabindex', '-1');
  });
  for (const b of themeBtns) b.disabled = true;
  status.style.display = 'none';
  if (isExcludedPageUrl(url)) {
    note.textContent = 'На страницах PDF/API расширение отключено — откройте HTML-статью arXiv или урок MathAcademy.';
  } else if (/^https?:\/\/([^/]*\.)?(mathacademy\.com|arxiv\.org)\//i.test(url || '')) {
    const isTouch = /Android|Mobile/i.test(navigator.userAgent || '');
    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
    const hint = isTouch ? '' : (isMac ? ' (⌘R)' : ' (Ctrl+R)');
    note.textContent = `Расширение не отвечает на этой вкладке — перезагрузите страницу${hint}.`;
  } else {
    note.textContent = 'Откройте mathacademy.com или arxiv.org, чтобы управлять переводом и темой.';
  }
  note.style.display = 'block';
}

function paint(st) {
  if (!st) return;
  const trOn = !!st.translate;
  const drawOn = !!st.draw;
  rows.translate.classList.toggle('on', trOn);
  rows.translate.setAttribute('aria-checked', String(trOn));
  rows.draw.classList.toggle('on', drawOn);
  rows.draw.setAttribute('aria-checked', String(drawOn));
  const showWinter = st.isMA !== false;
  for (const b of winterBtns) b.style.display = showWinter ? '' : 'none';
  if (themeHint) themeHint.textContent = showWinter ? 'Alt+Shift+D · W' : 'Alt+Shift+D';
  if (darkBtn) darkBtn.textContent = showWinter ? 'Обычная тёмн.' : 'Тёмная';
  if (lightBtn) lightBtn.textContent = showWinter ? 'Обычная светл.' : 'Светлая';
  const activeTheme = st.theme || (st.dark ? (showWinter ? 'winter-dark' : 'dark') : 'light');
  for (const b of themeBtns) {
    b.classList.toggle('active', b.dataset.theme === activeTheme);
  }
  const hasErr = !!st.error;
  const isKeyErr = hasErr && KEY_ERR_RE.test(String(st.error));
  status.className = hasErr ? 'err' : '';
  status.textContent = hasErr
    ? `Ошибка: ${st.error} (${isKeyErr ? 'нажмите для настроек' : 'нажмите для повтора'})`
    : st.inFlight ? `Переводится… (${st.inFlight})` : '';
  status.style.cursor = hasErr ? 'pointer' : '';
  status.style.display = status.textContent ? 'block' : 'none';
  if (hasErr) {
    status.setAttribute('role', 'button');
    status.setAttribute('tabindex', '0');
  } else {
    status.removeAttribute('role');
    status.removeAttribute('tabindex');
  }
}

const send = (msg) => api.tabs.sendMessage(tabId, msg);

(async () => {
  const permsOk = await checkHostPermissions();
  let tab = null;
  try {
    const list = await api.tabs.query({ active: true, currentWindow: true });
    tab = list?.[0] || null;
  } catch {
    showUnavailableNote('');
    return;
  }
  tabId = tab?.id ?? null;
  let st = null;
  if (tabId != null && !isExcludedPageUrl(tab?.url || '')) {
    try { st = await send({ type: 'state' }); } catch {}
  }
  if (!st) {
    showUnavailableNote(tab?.url || '');
    if (!permsOk) {
      note.textContent = 'Нажмите «Разрешить доступ к сайтам» выше, чтобы включить расширение.';
    }
    return;
  }
  paint(st);
  let reqSeq = 0;
  let pollTimer = 0;
  let pollInFlight = false;
  let failCount = 0;

  const stopPolling = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = 0;
    }
  };
  window.addEventListener('pagehide', stopPolling);

  const safeSend = async (msg) => {
    const seq = ++reqSeq;
    try {
      const next = await send(msg);
      if (seq === reqSeq && next) {
        failCount = 0;
        paint(next);
      }
    } catch {
      if (seq !== reqSeq) return;
      failCount++;
      if (failCount >= 2) {
        stopPolling();
        let curUrl = tab?.url || '';
        try {
          const curTab = await api.tabs.get(tabId);
          curUrl = curTab?.url || curUrl;
        } catch {}
        showUnavailableNote(curUrl);
      }
    }
  };

  bindActivate(rows.translate, () => safeSend({ type: 'setTranslate', on: !rows.translate.classList.contains('on') }));
  for (const b of themeBtns) {
    b.addEventListener('click', () => safeSend({ type: 'setTheme', theme: b.dataset.theme }));
  }
  bindActivate(rows.draw, () => safeSend({ type: 'setDraw', on: !rows.draw.classList.contains('on') }));
  bindActivate(status, () => {
    if (!status.classList.contains('err')) return;
    if (KEY_ERR_RE.test(status.textContent || '')) {
      openOptions();
    } else {
      safeSend({ type: 'retry' });
    }
  });

  pollTimer = setInterval(async () => {
    if (document.hidden || pollInFlight) return;
    pollInFlight = true;
    const seq = ++reqSeq;
    try {
      const next = await send({ type: 'state' });
      if (seq === reqSeq && next) {
        failCount = 0;
        paint(next);
      }
    } catch {
      if (seq === reqSeq) {
        failCount++;
        if (failCount >= 2) {
          stopPolling();
          let curUrl = tab?.url || '';
          try {
            const curTab = await api.tabs.get(tabId);
            curUrl = curTab?.url || curUrl;
          } catch {}
          showUnavailableNote(curUrl);
        }
      }
    } finally {
      pollInFlight = false;
    }
  }, 1000);
})();
