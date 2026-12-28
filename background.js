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
  if (!saved.deepseekModel) delete saved.deepseekModel;
  if (!saved.targetLang) delete saved.targetLang;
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

const LATEX_ESCAPE_RE = /(?<!\\)\\(?!(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))(?=[A-Za-z]{2,})/g;
const INLINE_LATEX_SEG_RE = /\$\$[^$"\n]+\$\$|(?<!\\)\$[^$"\n]+(?<!\\)\$|(?<!\\)\\\([^"\n]+?\\\)|(?<!\\)\\\[[^"\n]+?\\\]/g;
const CURRENCY_PROSE_RE = /^\$\d[\d,.]*(?:\s+[A-Za-zА-Яа-я]{2,}|[\s.,;:!?)\-–—/+%kMB"\\]*$)/;
const INLINE_LATEX_BS_RE = /(\\+)(?=(?!u[0-9a-fA-F]{4})(?![bfnrt](?![A-Za-z]))[A-Za-z{},;:!| %_#&^~()[\]])/g;
const ARXIV_ID_RE = /^(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)$/;

let cacheEpoch = 0;
api.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local' || !changes) return;
  if (changes.settings || Object.keys(changes).some((k) => (k.startsWith('t:') || k.startsWith('w2:')) && changes[k]?.newValue === undefined)) {
    cacheEpoch++;
  }
});

function repairInlineLatexBackslashes(raw) {
  if (!raw.includes('\\')) return raw;
  if (!raw.includes('$') && !raw.includes('\\(') && !raw.includes('\\[')) return raw;
  return raw.replace(INLINE_LATEX_SEG_RE, (seg) => {
    if (seg[0] === '$' && seg[1] !== '$' && CURRENCY_PROSE_RE.test(seg)) return seg;
    return seg.replace(INLINE_LATEX_BS_RE, (m) => (m.length % 2 === 1 ? m + '\\' : m));
  });
}

function tryParseJsonObj(text) {
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {}
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try {
      const v = JSON.parse(text.slice(a, b + 1));
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {}
  }
  return null;
}

function parseJsonObject(text, repairLatex = false) {
  if (typeof text !== 'string') throw new Error('Модель вернула не JSON');
  if (repairLatex && text.includes('\\')) {
    const inlineRepaired = repairInlineLatexBackslashes(text);
    const fullRepaired = inlineRepaired.replace(LATEX_ESCAPE_RE, '\\\\');
    const obj = tryParseJsonObj(fullRepaired) || tryParseJsonObj(inlineRepaired);
    if (obj) return obj;
  }
  const direct = tryParseJsonObj(text);
  if (direct) return direct;
  if (text.includes('\\')) {
    const repaired = tryParseJsonObj(text.replace(LATEX_ESCAPE_RE, '\\\\'));
    if (repaired) return repaired;
  }
  throw new Error('Модель вернула не JSON');
}

async function callDeepSeek(s, payload, system = SYSTEM(s.targetLang), { timeoutMs = 30000, repairLatex = false } = {}) {
  const r = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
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
  return parseJsonObject(j.choices?.[0]?.message?.content, repairLatex);
}

async function translate(sources) {
  const ep = cacheEpoch;
  const s = await getSettings();
  const prefix = `t:deepseek:${s.targetLang}:`;
  const keys = await Promise.all(sources.map((src) => sha1(src).then((h) => prefix + h)));
  const cached = await api.storage.local.get(keys);
  const out = sources.map((_, i) => cached[keys[i]] || null);
  const missing = out.map((v, i) => (v == null ? i : -1)).filter((i) => i >= 0);
  if (missing.length) {
    const payload = Object.fromEntries(missing.map((i) => [String(i), sources[i]]));
    if (!s.deepseekKey) throw new Error('Нет ключа DeepSeek — откройте настройки расширения');
    const res = await callDeepSeek(s, payload, SYSTEM(s.targetLang), { repairLatex: true });
    const toStore = {};
    for (const i of missing) {
      const t = res[String(i)];
      if (typeof t === 'string' && t.length > 0) { out[i] = t; toStore[keys[i]] = t; }
    }
    if (ep === cacheEpoch && Object.keys(toStore).length) await api.storage.local.set(toStore).catch(() => {});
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
  const safeIds = ids.filter((id) => ARXIV_ID_RE.test(id));
  if (!safeIds.length) return {};
  await arxivSlot();
  const r = await fetch(`https://export.arxiv.org/api/query?id_list=${safeIds.join(',')}&max_results=${safeIds.length}`,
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
  const ep = cacheEpoch;
  const s = await getSettings();
  const keys = ids.map((id) => `w2:${s.targetLang}:${id}`);   // w2 — с LaTeX
  const cached = await api.storage.local.get(keys);
  const out = ids.map((_, i) => cached[keys[i]] || null);
  const missing = ids.filter((_, i) => out[i] == null);
  if (missing.length && !cacheOnly) {
    let abs = await fetchAbstracts(missing);
    const lost = missing.filter((id) => !abs[id]);
    if (lost.length) abs = { ...abs, ...(await fetchAbstracts(lost)) };
    if (!missing.some((id) => abs[id])) throw new Error('arXiv API не отдал аннотации');
    const payload = Object.fromEntries(missing.filter((id) => abs[id]).map((id) => [id, abs[id]]));
    if (Object.keys(payload).length) {
      if (!s.deepseekKey) throw new Error('Нет ключа DeepSeek — откройте настройки расширения');
      const res = await callDeepSeek(s, payload, WHY_SYSTEM(s.targetLang), { timeoutMs: 60000, repairLatex: true });
      const toStore = {};
      ids.forEach((id, i) => {
        if (typeof res[id] === 'string' && res[id].length > 0) { out[i] = res[id]; toStore[keys[i]] = res[id]; }
      });
      if (ep === cacheEpoch && Object.keys(toStore).length) await api.storage.local.set(toStore).catch(() => {});
    }
  }
  return out;
}

function handle(msg, sender) {
  if (msg?.type === 'captureTab') {
    const winId = sender?.tab?.windowId;
    if (winId == null || !sender?.tab?.active) return Promise.resolve({ ok: false, error: 'Вкладка не активна' });
    return api.tabs.captureVisibleTab(winId, { format: 'png' })
      .then((dataUrl) => ({ ok: true, dataUrl }), (e) => ({ ok: false, error: String(e.message || e) }));
  }
  if (msg?.type === 'explain') {
    if (!Array.isArray(msg.ids)) return Promise.resolve({ ok: false, error: 'Некорректный список ids' });
    return explain(msg.ids, !!msg.cacheOnly).then((t) => ({ ok: true, t }), (e) => ({ ok: false, error: String(e.message || e) }));
  }
  if (msg?.type === 'translate') {
    if (!Array.isArray(msg.sources)) return Promise.resolve({ ok: false, error: 'Некорректный список sources' });
    return translate(msg.sources).then((t) => ({ ok: true, t }), (e) => ({ ok: false, error: String(e.message || e) }));
  }
  if (msg?.type === 'cacheGet') {
    if (!Array.isArray(msg.sources)) return Promise.resolve({ ok: false, error: 'Некорректный список sources' });
    return (async () => {
      const s = await getSettings();
      const prefix = `t:deepseek:${s.targetLang}:`;
      const keys = await Promise.all(msg.sources.map((src) => sha1(src).then((h) => prefix + h)));
      const cached = await api.storage.local.get(keys);
      return { ok: true, t: keys.map((k) => cached[k] || null) };
    })().catch((e) => ({ ok: false, error: String(e.message || e) }));
  }
  if (msg?.type === 'settings') {
    const extOrigin = api.runtime.getURL('');
    const isExtPage = sender?.id === api.runtime.id
      && typeof sender?.url === 'string'
      && sender.url.startsWith(extOrigin);
    return getSettings().then((s) => (
      isExtPage ? s : { targetLang: s.targetLang, autoTranslate: s.autoTranslate }
    ));
  }
  if (msg?.type === 'invalidate') {
    if (!Array.isArray(msg.sources)) return Promise.resolve();
    return Promise.all(msg.sources.map(sha1)).then(async (hs) => {
      const s = await getSettings();
      await api.storage.local.remove(hs.map((h) => `t:deepseek:${s.targetLang}:${h}`));
    });
  }
  if (msg?.type === 'openOptions') return api.runtime.openOptionsPage();
}

// Chrome не принимает Promise из обработчика, поэтому отвечаем через sendResponse.
api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  try {
    const r = handle(msg, sender);
    if (r && typeof r.then === 'function') { r.then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) })); return true; }
  } catch (e) {
    sendResponse({ ok: false, error: String(e) });
  }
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
