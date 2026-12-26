'use strict';
const api = globalThis.browser ?? globalThis.chrome;

const DEFAULTS = {
  deepseekKey: '',
  deepseekModel: 'deepseek-chat',
  targetLang: 'русский',
  autoTranslate: true,
  ...(globalThis.MAT_LOCAL_DEFAULTS || {}),
};

async function getSettings() {
  const saved = { ...((await api.storage.local.get('settings')).settings || {}) };
  if (!saved.deepseekKey) delete saved.deepseekKey;
  delete saved.provider;
  delete saved.anthropicKey;
  delete saved.anthropicModel;
  delete saved.anthropicEffort;
  return { ...DEFAULTS, ...saved };
}

const SYSTEM = (lang) => `You translate fragments of a math or science web page (MathAcademy lessons, arXiv papers) from English into ${lang}.
Input: a JSON object mapping ids to HTML-like fragments. Output: ONLY a JSON object with exactly the same keys, each value the translated fragment.
Rules:
- <x i="N"></x> marks a formula, image or widget. Copy every such tag exactly once, unchanged, and place it where it belongs grammatically in the translation.
- A formula tag may already include its trailing punctuation (comma, period); never add the same punctuation right after the tag again.
- <gN>...</gN> marks formatting (bold, italic, link). Keep every such pair exactly once and translate the text inside it.
- Never translate or alter math, variable names, numbers or code. Do not add explanations.
- Use standard school/university math terminology in ${lang} (e.g. vertex → вершина, upward-opening parabola → парабола с ветвями вверх, determinant → определитель; in research papers use the established terms of the field, e.g. attention → внимание, embedding → эмбеддинг, theorem → теорема, lemma → лемма).
- Short UI labels (buttons, headers like EXPLANATION, Example:) stay short; keep their letter case style.
- Fragments come from one page; keep terminology consistent between them.`;

async function sha1(s) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

function parseJsonObject(text) {
  // Модели пишут LaTeX внутри JSON с одним обратным слэшем: «\mathbb» ломает разбор, а «\frac» тихо
  // превращается в перевод страницы + «rac». Команду из 2+ латинских букв после одиночного «\» экранируем.
  text = text.replace(/(?<!\\)\\(?=[A-Za-z]{2,})/g, '\\\\');
  try { return JSON.parse(text); } catch {}
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a >= 0 && b > a) return JSON.parse(text.slice(a, b + 1));
  throw new Error('Модель вернула не JSON');
}

async function callDeepSeek(s, payload, system = SYSTEM(s.targetLang)) {
  const r = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.deepseekKey}` },
    body: JSON.stringify({
      model: s.deepseekModel,
      temperature: 1.0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: JSON.stringify(payload) },
      ],
    }),
  });
  if (!r.ok) throw new Error(`DeepSeek ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  return parseJsonObject(j.choices[0].message.content);
}

async function translate(sources) {
  const s = await getSettings();
  const prefix = `t:deepseek:${s.targetLang}:`;
  const keys = await Promise.all(sources.map((src) => sha1(src).then((h) => prefix + h)));
  const cached = await api.storage.local.get(keys);
  const out = sources.map((_, i) => cached[keys[i]] ?? null);
  const missing = out.map((v, i) => (v == null ? i : -1)).filter((i) => i >= 0);
  if (missing.length) {
    const payload = Object.fromEntries(missing.map((i) => [String(i), sources[i]]));
    if (!s.deepseekKey) throw new Error('Нет ключа DeepSeek — откройте настройки расширения');
    const res = await callDeepSeek(s, payload);
    const toStore = {};
    for (const i of missing) {
      const t = res[String(i)];
      if (typeof t === 'string') { out[i] = t; toStore[keys[i]] = t; }
    }
    await api.storage.local.set(toStore);
  }
  return out;
}

// Короткие объяснения «чем интересна статья» для списков arXiv: аннотации берём одним запросом
// к API arXiv, объяснения пишет DeepSeek, кэш по id статьи.
const WHY_SYSTEM = (lang) => `You explain new arXiv papers to a curious non-specialist (a student who knows basic university math).
Input: a JSON object mapping arXiv ids to {title, abstract}. Output: ONLY a JSON object with the same keys.
Each value: 1–2 short sentences in ${lang}, plain language, no jargon without a hint of meaning.
Write every formula or math symbol as inline LaTeX in single dollars, e.g. $a^{2^n}+1$, $\\mathbb{Z}_p$; never use ^ or _ outside $…$.
Say what was actually done and why someone might care (a link to something familiar, an application, a famous problem).
If the paper is a narrow technical result, honestly say so in a few words. No hype, no "в этой статье", start with the substance.`;

const xmlText = (s) => s.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

// API arXiv просит не чаще запроса в 3 с; при частых запросах отдаёт пустую или неполную ленту.
let arxivNext = 0;
async function arxivSlot() {
  const now = Date.now(), at = Math.max(now, arxivNext);
  arxivNext = at + 3100;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

async function fetchAbstracts(ids) {
  await arxivSlot();
  const r = await fetch(`https://export.arxiv.org/api/query?id_list=${ids.join(',')}&max_results=${ids.length}`,
    { signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`arXiv API ${r.status}`);
  const xml = await r.text();
  const out = {};
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const id = /<id>[^<]*\/abs\/([^<]+?)(v\d+)?<\/id>/.exec(m[1])?.[1];
    if (!id) continue;
    out[id] = { title: xmlText(/<title>([\s\S]*?)<\/title>/.exec(m[1])?.[1] || ''), abstract: xmlText(/<summary>([\s\S]*?)<\/summary>/.exec(m[1])?.[1] || '') };
  }
  return out;
}

async function explain(ids, cacheOnly = false) {
  const s = await getSettings();
  const keys = ids.map((id) => `w2:${s.targetLang}:${id}`);   // w2 — с LaTeX
  const cached = await api.storage.local.get(keys);
  const out = ids.map((_, i) => cached[keys[i]] ?? null);
  const missing = ids.filter((_, i) => out[i] == null);
  if (missing.length && !cacheOnly) {
    let abs = await fetchAbstracts(missing);
    const lost = missing.filter((id) => !abs[id]);
    if (lost.length) abs = { ...abs, ...(await fetchAbstracts(lost)) };
    if (!missing.some((id) => abs[id])) throw new Error('arXiv API не отдал аннотации');
    const payload = Object.fromEntries(missing.filter((id) => abs[id]).map((id) => [id, abs[id]]));
    if (Object.keys(payload).length) {
      if (!s.deepseekKey) throw new Error('Нет ключа DeepSeek — откройте настройки расширения');
      const res = await callDeepSeek(s, payload, WHY_SYSTEM(s.targetLang));
      const toStore = {};
      ids.forEach((id, i) => { if (typeof res[id] === 'string') { out[i] = res[id]; toStore[keys[i]] = res[id]; } });
      await api.storage.local.set(toStore);
    }
  }
  return out;
}

function handle(msg, sender) {
  if (msg?.type === 'captureTab') {
    const winId = sender?.tab?.windowId;
    if (winId == null) return Promise.resolve({ ok: false, error: 'Нет окна вкладки' });
    return api.tabs.captureVisibleTab(winId, { format: 'png' })
      .then((dataUrl) => ({ ok: true, dataUrl }), (e) => ({ ok: false, error: String(e.message || e) }));
  }
  if (msg?.type === 'explain') {
    return explain(msg.ids, !!msg.cacheOnly).then((t) => ({ ok: true, t }), (e) => ({ ok: false, error: String(e.message || e) }));
  }
  if (msg?.type === 'translate') {
    return translate(msg.sources).then((t) => ({ ok: true, t }), (e) => ({ ok: false, error: String(e.message || e) }));
  }
  if (msg?.type === 'cacheGet') {
    return (async () => {
      const s = await getSettings();
      const prefix = `t:deepseek:${s.targetLang}:`;
      const keys = await Promise.all(msg.sources.map((src) => sha1(src).then((h) => prefix + h)));
      const cached = await api.storage.local.get(keys);
      return { ok: true, t: keys.map((k) => cached[k] ?? null) };
    })().catch((e) => ({ ok: false, error: String(e.message || e) }));
  }
  if (msg?.type === 'settings') return getSettings();
  if (msg?.type === 'invalidate') {
    return Promise.all(msg.sources.map(sha1)).then(async (hs) => {
      const s = await getSettings();
      await api.storage.local.remove(hs.map((h) => `t:deepseek:${s.targetLang}:${h}`));
    });
  }
  if (msg?.type === 'openOptions') return api.runtime.openOptionsPage();
}

// Chrome не принимает Promise из обработчика, поэтому отвечаем через sendResponse.
api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const r = handle(msg, sender);
  if (r && typeof r.then === 'function') { r.then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) })); return true; }
});

async function sendToggle(tabId) {
  try { await api.tabs.sendMessage(tabId, { type: 'toggle' }); } catch {}
}
// В Safari-сборке нет commands (там меню popup), и ошибка здесь уронила бы весь service worker.
api.action?.onClicked.addListener((tab) => sendToggle(tab.id));
api.commands?.onCommand.addListener(async (cmd) => {
  if (cmd !== 'toggle-translation') return;
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (tab) sendToggle(tab.id);
});
