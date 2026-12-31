'use strict';
const api = globalThis.browser ?? globalThis.chrome;
const F = ['geminiKey', 'geminiModel', 'geminiThinkingLevel', 'targetLang', 'autoTranslate'];
const $ = (id) => document.getElementById(id);
let statusTimer = 0;
const say = (t) => {
  $('status').textContent = t;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => ($('status').textContent = ''), 2500);
};

$('save').disabled = true;
api.runtime.sendMessage({ type: 'settings' }).then((s) => {
  if (!s || s.ok === false || typeof s.geminiKey !== 'string') {
    throw new Error(s?.error || 'Нет ответа от расширения');
  }
  for (const k of F) $(k).type === 'checkbox' ? ($(k).checked = !!s[k]) : ($(k).value = s[k] ?? '');
  $('save').disabled = false;
}).catch((e) => {
  say('Ошибка загрузки: ' + (e?.message || e));
});

$('save').onclick = async () => {
  try {
    const settings = Object.fromEntries(F.map((k) => [k, $(k).type === 'checkbox' ? $(k).checked : $(k).value.trim()]));
    await api.storage.local.set({ settings });
    say('Сохранено');
  } catch (e) {
    say('Ошибка сохранения: ' + (e?.message || e));
  }
};

$('clear').onclick = async () => {
  try {
    const all = await api.storage.local.get(null);
    const toRemove = Object.keys(all).filter((k) => k.startsWith('t:') || k.startsWith('w2:'));
    if (toRemove.length) await api.storage.local.remove(toRemove);
    try {
      const tabs = await api.tabs.query({
        url: ['*://mathacademy.com/*', '*://*.mathacademy.com/*', '*://arxiv.org/*', '*://*.arxiv.org/*'],
      });
      await Promise.allSettled(tabs.map((t) => api.tabs.sendMessage(t.id, { type: 'clearCache' })));
    } catch {}
    say('Кэш очищен');
  } catch (e) {
    say('Ошибка очистки: ' + (e?.message || e));
  }
};
