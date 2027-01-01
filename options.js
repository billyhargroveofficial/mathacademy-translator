'use strict';
const api = globalThis.browser ?? globalThis.chrome;
const THINKING_LEVELS = new Set(['HIGH', 'MEDIUM', 'LOW', 'MINIMAL', 'OFF']);
const CORE_ORIGINS = [
  'https://mathacademy.com/*',
  'https://*.mathacademy.com/*',
  'https://arxiv.org/*',
  'https://*.arxiv.org/*',
  'https://generativelanguage.googleapis.com/*',
];
const normalizeThinkingLevel = (v) => {
  const up = String(v || '').trim().toUpperCase();
  return THINKING_LEVELS.has(up) ? up : 'MINIMAL';
};
const $ = (id) => document.getElementById(id);

let statusTimer = 0;
let clearConfirmTimer = 0;
let clearArmed = false;
let prevSettings = null;
let hasLocalDefaultKey = false;
let localDefaultKeyHint = '';

const ver = api.runtime?.getManifest?.()?.version;
if (ver && $('ver')) $('ver').textContent = `v${ver}`;

function say(text, kind = 'info') {
  const el = $('status');
  el.textContent = text;
  el.className = kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : kind === 'warn' ? 'warn' : '';
  clearTimeout(statusTimer);
  statusTimer = 0;
  if (kind !== 'err' && text) {
    statusTimer = setTimeout(() => {
      el.textContent = '';
      el.className = '';
    }, 3500);
  }
}

function getRequestOrigins() {
  const manifestHosts = api.runtime?.getManifest?.()?.host_permissions;
  if (Array.isArray(manifestHosts) && manifestHosts.length) return manifestHosts;
  return CORE_ORIGINS;
}

async function checkHostPermissions() {
  if (!api.permissions?.contains || !$('permBanner')) return true;
  try {
    const ok = await api.permissions.contains({ origins: CORE_ORIGINS });
    $('permBanner').style.display = ok ? 'none' : 'block';
    return ok;
  } catch {
    return true;
  }
}

$('permBtn')?.addEventListener('click', async () => {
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
    $('permBanner').style.display = 'none';
    say('Доступ к сайтам разрешён', 'ok');
  } else {
    say('Разрешение не выдано — расширение не сможет работать на страницах', 'err');
  }
});

async function notifyTabs(msg) {
  try {
    const tabs = await api.tabs.query({
      url: ['https://mathacademy.com/*', 'https://*.mathacademy.com/*', 'https://arxiv.org/*', 'https://*.arxiv.org/*'],
    });
    await Promise.allSettled(tabs.map((t) => api.tabs.sendMessage(t.id, msg)));
  } catch {}
}

function updateKeyPlaceholder() {
  const keyInput = $('geminiKey');
  const keyHint = $('keyHint');
  if (hasLocalDefaultKey) {
    keyInput.placeholder = localDefaultKeyHint
      ? `Ключ из config.local.js (${localDefaultKeyHint})`
      : 'Используется ключ из config.local.js';
    keyHint.textContent = 'Оставьте поле пустым, чтобы использовать встроенный ключ из config.local.js, или введите свой для переопределения.';
  } else {
    keyInput.placeholder = 'AIza…';
    keyHint.textContent = 'Хранится локально в браузере и отправляется только в generativelanguage.googleapis.com.';
  }
}

function applySettingsToForm(s) {
  if (typeof s.hasLocalDefaultKey === 'boolean') hasLocalDefaultKey = s.hasLocalDefaultKey;
  if (typeof s.localDefaultKeyHint === 'string') localDefaultKeyHint = s.localDefaultKeyHint;
  const storedKey = typeof s.storedGeminiKey === 'string' ? s.storedGeminiKey : '';
  const modelVal = (typeof s.storedGeminiModel === 'string' && s.storedGeminiModel)
    ? s.storedGeminiModel
    : (s.geminiModel || 'gemini-4-helium');
  const normalized = {
    geminiKey: storedKey,
    geminiModel: modelVal,
    geminiThinkingLevel: normalizeThinkingLevel(s.geminiThinkingLevel),
    targetLang: s.targetLang || 'русский',
    autoTranslate: s.autoTranslate !== false,
  };
  prevSettings = { ...normalized };
  $('geminiKey').value = normalized.geminiKey;
  $('geminiModel').value = normalized.geminiModel;
  $('geminiThinkingLevel').value = normalized.geminiThinkingLevel;
  $('targetLang').value = normalized.targetLang;
  $('autoTranslate').checked = normalized.autoTranslate;
  updateKeyPlaceholder();
  $('save').disabled = false;
  $('testKey').disabled = false;
}

async function refreshCacheStats() {
  const meta = $('cacheMeta');
  if (!meta) return;
  try {
    const res = await api.runtime.sendMessage({ type: 'cacheStats' });
    if (res && res.ok) {
      const mb = typeof res.bytes === 'number' ? ` · ${(res.bytes / (1024 * 1024)).toFixed(2)} МБ` : '';
      meta.textContent = `Записей в кэше: ${res.count}${mb}`;
      return;
    }
  } catch {}
  try {
    const keys = typeof api.storage?.local?.getKeys === 'function'
      ? await api.storage.local.getKeys()
      : Object.keys(await api.storage.local.get(null));
    const count = keys.filter((k) => k.startsWith('t:') || k.startsWith('w2:')).length;
    meta.textContent = `Записей в кэше: ${count}`;
  } catch {
    meta.textContent = 'Размер кэша недоступен';
  }
}

$('toggleKey').addEventListener('click', () => {
  const inp = $('geminiKey');
  const btn = $('toggleKey');
  const showing = inp.type === 'text';
  inp.type = showing ? 'password' : 'text';
  btn.textContent = showing ? 'Показать' : 'Скрыть';
  btn.setAttribute('aria-pressed', String(!showing));
});

$('save').disabled = true;
$('testKey').disabled = true;

(async () => {
  await checkHostPermissions();
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const s = await api.runtime.sendMessage({ type: 'settings' });
      if (!s || s.ok === false || typeof s.geminiKey !== 'string') {
        throw new Error(s?.error || 'Нет ответа от фонового скрипта');
      }
      applySettingsToForm(s);
      refreshCacheStats();
      return;
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
    }
  }
  // Fallback к прямому чтению storage.local, если service worker не успел проснуться
  try {
    const stored = (await api.storage.local.get('settings')).settings || {};
    applySettingsToForm({
      storedGeminiKey: typeof stored.geminiKey === 'string' ? stored.geminiKey : '',
      storedGeminiModel: typeof stored.geminiModel === 'string' ? stored.geminiModel : '',
      geminiModel: stored.geminiModel || 'gemini-4-helium',
      geminiThinkingLevel: stored.geminiThinkingLevel || 'MINIMAL',
      targetLang: stored.targetLang || 'русский',
      autoTranslate: stored.autoTranslate !== false,
    });
    say('Фоновый скрипт не ответил — настройки загружены из локального хранилища', 'warn');
  } catch {
    say('Ошибка загрузки настроек: ' + (lastErr?.message || lastErr), 'err');
  }
  refreshCacheStats();
})();

$('optsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const rawKey = $('geminiKey').value.trim();
    const rawModel = $('geminiModel').value.trim();
    const rawLang = $('targetLang').value.trim();
    const autoTranslate = !!$('autoTranslate').checked;

    if (rawKey) {
      if (!/^[\x21-\x7E]+$/.test(rawKey)) {
        say('Ключ Gemini должен содержать только ASCII-символы без пробелов', 'err');
        return;
      }
      if (rawKey.length < 12) {
        say('Ключ Gemini слишком короткий (минимум 12 символов)', 'err');
        return;
      }
      if (/^sk-/i.test(rawKey)) {
        say('Похоже на ключ OpenAI/Anthropic (sk-…), нужен ключ Gemini из Google AI Studio', 'err');
        return;
      }
    }
    const model = rawModel.replace(/^models\//i, '').trim();
    if (rawModel && !/^[A-Za-z0-9._-]+$/.test(model)) {
      say('Некорректное имя модели (допустимы латиница, цифры, . _ -)', 'err');
      return;
    }
    if (rawLang.length > 48) {
      say('Название языка перевода не должно превышать 48 символов', 'err');
      return;
    }

    const settings = {
      geminiKey: rawKey,
      geminiModel: model || 'gemini-4-helium',
      geminiThinkingLevel: normalizeThinkingLevel($('geminiThinkingLevel').value),
      targetLang: rawLang || 'русский',
      autoTranslate,
    };
    await api.storage.local.set({ settings });
    if (prevSettings) {
      if (settings.autoTranslate !== prevSettings.autoTranslate) {
        await notifyTabs({ type: 'setTranslate', on: settings.autoTranslate });
      }
      if (settings.targetLang !== prevSettings.targetLang) {
        await notifyTabs({ type: 'clearCache', targetLang: settings.targetLang });
      } else if (
        settings.geminiKey !== prevSettings.geminiKey
        || settings.geminiModel !== prevSettings.geminiModel
        || settings.geminiThinkingLevel !== prevSettings.geminiThinkingLevel
      ) {
        await notifyTabs({ type: 'retry' });
      }
    }
    applySettingsToForm({
      ...settings,
      storedGeminiKey: settings.geminiKey,
      storedGeminiModel: settings.geminiModel,
    });
    say('Настройки сохранены', 'ok');
  } catch (err) {
    say('Ошибка сохранения: ' + (err?.message || err), 'err');
  }
});

$('testKey').addEventListener('click', async () => {
  const btn = $('testKey');
  const rawKey = $('geminiKey').value.trim();
  const rawModel = $('geminiModel').value.trim().replace(/^models\//i, '').trim();
  if (rawKey && (rawKey.length < 12 || !/^[\x21-\x7E]+$/.test(rawKey))) {
    say('Проверьте формат ключа (минимум 12 ASCII-символов без пробелов)', 'err');
    return;
  }
  btn.disabled = true;
  say('Проверяем ключ и модель…', 'info');
  try {
    const res = await api.runtime.sendMessage({
      type: 'testKey',
      geminiKey: rawKey,
      geminiModel: rawModel || 'gemini-4-helium',
    });
    if (res?.ok) {
      say(`Ключ и модель «${res.model}» работают`, 'ok');
    } else {
      say(res?.error || 'Не удалось проверить ключ', 'err');
    }
  } catch (err) {
    say('Ошибка проверки: ' + (err?.message || err), 'err');
  } finally {
    btn.disabled = false;
  }
});

function disarmClear() {
  clearArmed = false;
  clearTimeout(clearConfirmTimer);
  clearConfirmTimer = 0;
  const btn = $('clear');
  if (btn) {
    btn.textContent = 'Очистить кэш';
    btn.classList.remove('confirm');
  }
}

$('clear').addEventListener('click', async () => {
  const btn = $('clear');
  if (!clearArmed) {
    clearArmed = true;
    btn.textContent = 'Точно очистить кэш?';
    btn.classList.add('confirm');
    clearConfirmTimer = setTimeout(disarmClear, 5000);
    return;
  }
  disarmClear();
  btn.disabled = true;
  try {
    let removed = null;
    try {
      const res = await api.runtime.sendMessage({ type: 'clearCache' });
      if (res && res.ok !== false && typeof res.removed === 'number') {
        removed = res.removed;
      }
    } catch {}
    if (removed === null) {
      const allKeys = typeof api.storage?.local?.getKeys === 'function'
        ? await api.storage.local.getKeys()
        : Object.keys(await api.storage.local.get(null));
      const toRemove = allKeys.filter((k) => k.startsWith('t:') || k.startsWith('w2:'));
      const removeList = allKeys.includes('_matCacheLru') ? toRemove.concat('_matCacheLru') : toRemove;
      if (removeList.length) await api.storage.local.remove(removeList);
      removed = toRemove.length;
    }
    await notifyTabs({ type: 'clearCache' });
    say(removed > 0 ? `Кэш очищен (удалено записей: ${removed})` : 'Кэш уже пуст', 'ok');
    refreshCacheStats();
  } catch (err) {
    say('Ошибка очистки кэша: ' + (err?.message || err), 'err');
  } finally {
    btn.disabled = false;
  }
});
