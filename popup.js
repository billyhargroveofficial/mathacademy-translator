'use strict';
// Меню кнопки расширения (Chrome и Safari): перевод (DeepSeek), тема (Зимняя Тёмная/Светлая + Обычная) и рисование.
const api = globalThis.browser ?? globalThis.chrome;
const rows = {
  translate: document.getElementById('translate'),
  theme: document.getElementById('theme-row'),
  draw: document.getElementById('draw'),
};
const themeSeg = document.getElementById('theme-seg');
const themeBtns = [...themeSeg.querySelectorAll('button[data-theme]')];
const winterBtns = themeBtns.filter((b) => b.dataset.theme.startsWith('winter-'));
const status = document.getElementById('status');
let tabId = null;

document.getElementById('opts').addEventListener('click', () => {
  Promise.resolve(api.runtime.openOptionsPage()).catch(() => {}).finally(() => window.close());
});

function paint(st) {
  if (!st) return;
  rows.translate.classList.toggle('on', !!st.translate);
  rows.draw.classList.toggle('on', !!st.draw);
  const showWinter = st.isMA !== false;
  for (const b of winterBtns) b.style.display = showWinter ? '' : 'none';
  const activeTheme = st.theme || (st.dark ? (showWinter ? 'winter-dark' : 'dark') : 'light');
  for (const b of themeBtns) {
    b.classList.toggle('active', b.dataset.theme === activeTheme);
  }
  status.className = st.error ? 'err' : '';
  status.textContent = st.error ? `Ошибка: ${st.error}` : st.inFlight ? `Переводится… (${st.inFlight})` : '';
  status.style.display = status.textContent ? 'block' : 'none';
}

const send = (msg) => api.tabs.sendMessage(tabId, msg);

(async () => {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id;
  let st = null;
  try { st = tabId != null && (await send({ type: 'state' })); } catch {}
  if (!st) {
    Object.values(rows).forEach((r) => r.classList.add('off-site'));
    const note = document.getElementById('note');
    if (/^https?:\/\/([^/]*\.)?(mathacademy\.com|arxiv\.org)\//.test(tab?.url || '')) {
      note.textContent = 'Расширение не отвечает на этой вкладке — перезагрузите страницу (⌘R).';
    }
    note.style.display = 'block';
    return;
  }
  paint(st);
  const safeSend = async (msg) => {
    try { paint(await send(msg)); } catch {}
  };
  rows.translate.addEventListener('click', () => safeSend({ type: 'setTranslate', on: !rows.translate.classList.contains('on') }));
  for (const b of themeBtns) {
    b.addEventListener('click', () => safeSend({ type: 'setTheme', theme: b.dataset.theme }));
  }
  rows.draw.addEventListener('click', () => safeSend({ type: 'setDraw', on: !rows.draw.classList.contains('on') }));
  setInterval(async () => { try { paint(await send({ type: 'state' })); } catch {} }, 1000);
})();
