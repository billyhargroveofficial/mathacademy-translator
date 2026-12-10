'use strict';
// Меню кнопки расширения (Chrome и Safari): перевод (DeepSeek) и тёмная тема для текущей вкладки.
const api = globalThis.browser ?? globalThis.chrome;
const rows = {
  translate: document.getElementById('translate'),
  dark: document.getElementById('dark'),
  draw: document.getElementById('draw'),
};
const status = document.getElementById('status');
let tabId = null;

document.getElementById('opts').addEventListener('click', () => {
  api.runtime.openOptionsPage();
  window.close();
});

function paint(st) {
  if (!st) return;
  rows.translate.classList.toggle('on', !!st.translate);
  rows.dark.classList.toggle('on', !!st.dark);
  rows.draw.classList.toggle('on', !!st.draw);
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
    // Сайт наш, но вкладка не отвечает: на ней остался скрипт прежней версии расширения — помогает перезагрузка страницы.
    if (/^https?:\/\/([^/]*\.)?(mathacademy\.com|arxiv\.org)\//.test(tab?.url || '')) {
      note.textContent = 'Расширение не отвечает на этой вкладке — перезагрузите страницу (⌘R).';
    }
    note.style.display = 'block';
    return;
  }
  paint(st);
  rows.translate.addEventListener('click', async () => paint(await send({ type: 'setTranslate', on: !rows.translate.classList.contains('on') })));
  rows.dark.addEventListener('click', async () => paint(await send({ type: 'setDark', on: !rows.dark.classList.contains('on') })));
  rows.draw.addEventListener('click', async () => paint(await send({ type: 'setDraw', on: !rows.draw.classList.contains('on') })));
  // Пока меню открыто, обновляем прогресс перевода.
  setInterval(async () => { try { paint(await send({ type: 'state' })); } catch {} }, 1000);
})();
