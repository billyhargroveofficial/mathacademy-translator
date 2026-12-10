const api = globalThis.browser ?? globalThis.chrome;
const F = ['deepseekKey', 'deepseekModel', 'targetLang', 'autoTranslate'];
const $ = (id) => document.getElementById(id);
const say = (t) => { $('status').textContent = t; setTimeout(() => ($('status').textContent = ''), 2500); };
api.runtime.sendMessage({ type: 'settings' }).then((s) => {
  for (const k of F) $(k).type === 'checkbox' ? ($(k).checked = s[k]) : ($(k).value = s[k]);
});
$('save').onclick = async () => {
  const settings = Object.fromEntries(F.map((k) => [k, $(k).type === 'checkbox' ? $(k).checked : $(k).value.trim()]));
  await api.storage.local.set({ settings });
  say('Сохранено');
};
$('clear').onclick = async () => {
  const all = await api.storage.local.get(null);
  await api.storage.local.remove(Object.keys(all).filter((k) => k.startsWith('t:')));
  say('Кэш очищен');
};
