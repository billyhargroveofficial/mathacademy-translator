'use strict';
const api = globalThis.browser ?? globalThis.chrome;

const DEFAULTS = {
  geminiKey: '',
  geminiModel: 'gemini-4-helium',
  geminiThinkingLevel: 'MINIMAL',
  targetLang: 'русский',
  autoTranslate: true,
  ...(globalThis.MAT_LOCAL_DEFAULTS || {}),
};

async function getSettings() {
  const saved = { ...((await api.storage.local.get('settings')).settings || {}) };
  if (!saved.geminiKey) delete saved.geminiKey;
  if (!saved.geminiModel) delete saved.geminiModel;
  if (!saved.geminiThinkingLevel) delete saved.geminiThinkingLevel;
  if (!saved.targetLang) delete saved.targetLang;
  delete saved.provider;
  delete saved.deepseekKey;
  delete saved.deepseekModel;
  delete saved.anthropicKey;
  delete saved.anthropicModel;
  delete saved.anthropicEffort;
  return { ...DEFAULTS, ...saved };
}

const SYSTEM = (lang) => `You translate fragments of a math or science web page (MathAcademy lessons, arXiv papers) from English into ${lang}.
Input: a JSON object mapping ids to HTML-like fragments. Output: ONLY a JSON object with exactly the same keys, each value the translated fragment.
Style & tone:
- Write clear, lively, engaging, natural ${lang} — like a great, sharp math teacher explaining an idea so it immediately clicks.
- Never translate word-for-word or use stiff, bureaucratic phrasing (e.g. avoid clunky calques like "нашим первым решением является", "следующим образом", "данное уравнение имеет место быть"). Rephrase smoothly into idiomatic, readable ${lang} while keeping the exact mathematical meaning and rigor.
- Make transitions, motivations, and explanations feel natural and effortless to read, without adding extra sentences or filler that aren't in the source.
Technical rules:
- <x i="N"></x> marks a formula, image or widget. Copy every such tag exactly once, unchanged, and place it where it belongs grammatically in the translation.
- A formula tag may already include its trailing punctuation (comma, period); never add the same punctuation right after the tag again.
- <gN>...</gN> marks formatting (bold, italic, link). Keep every such pair exactly once and translate the text inside it.
- Never translate or alter math, variable names, numbers or code. Do not add explanations outside the source meaning.
- Use standard, natural school/university math terminology in ${lang} (e.g. vertex → вершина, upward-opening parabola → парабола с ветвями вверх, determinant → определитель, reference angle → опорный угол; in research papers use established field terms like attention → внимание, embedding → эмбеддинг, theorem → теорема, lemma → лемма).
- Short UI labels (buttons, headers like EXPLANATION, Example:) stay crisp and short; keep their letter case style.
- Fragments come from one page; keep terminology and voice consistent between them.`;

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

// Глобальный ограничитель параллелизма + пауза по Retry-After/retryDelay и дедупликация запросов между вкладками
const GEMINI_MAX_CONCURRENT = 2;
const GEMINI_MIN_SPACING_MS = 350;
let geminiActive = 0;
let geminiNextStart = 0;
let geminiRateLimitUntil = 0;
const geminiWaiters = [];
const inFlightTrans = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseRetryDelayMs(resp, bodyText, attempt) {
  const hdr = resp.headers?.get?.('retry-after')?.trim();
  if (hdr) {
    const sec = Number(hdr);
    if (Number.isFinite(sec) && sec > 0) return Math.min(45000, Math.max(2000, Math.round(sec * 1000)));
  }
  const m = /"retryDelay"\s*:\s*"([\d.]+)s"/i.exec(bodyText || '')
    || /retry in\s+([\d.]+)\s*s/i.exec(bodyText || '');
  if (m) {
    const sec = parseFloat(m[1]);
    if (Number.isFinite(sec) && sec > 0) return Math.min(45000, Math.max(2000, Math.ceil(sec * 1000) + 400));
  }
  return Math.min(30000, 3000 * (2 ** attempt)) + Math.floor(Math.random() * 600);
}

async function acquireGeminiSlot() {
  if (geminiActive >= GEMINI_MAX_CONCURRENT) {
    await new Promise((res) => geminiWaiters.push(res));
  }
  geminiActive++;
  try {
    for (;;) {
      const now = Date.now();
      const waitUntil = Math.max(geminiNextStart, geminiRateLimitUntil);
      if (waitUntil <= now) {
        geminiNextStart = now + GEMINI_MIN_SPACING_MS;
        return;
      }
      await sleep(waitUntil - now);
    }
  } catch (e) {
    releaseGeminiSlot();
    throw e;
  }
}

function releaseGeminiSlot() {
  geminiActive = Math.max(0, geminiActive - 1);
  if (geminiWaiters.length && geminiActive < GEMINI_MAX_CONCURRENT) {
    geminiWaiters.shift()();
  }
}

async function callGemini(s, payload, system = SYSTEM(s.targetLang), { timeoutMs = 60000, repairLatex = false, maxRetries = 3 } = {}) {
  const model = (s.geminiModel || 'gemini-4-helium').replace(/^models\//, '');
  const thinkingLevel = (s.geminiThinkingLevel || 'MINIMAL').toUpperCase();
  const generationConfig = {
    responseMimeType: 'application/json',
  };
  if (thinkingLevel && thinkingLevel !== 'OFF' && thinkingLevel !== 'NONE') {
    generationConfig.thinkingConfig = { thinkingLevel };
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const reqBody = JSON.stringify({
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: JSON.stringify(payload) }] }],
    generationConfig,
  });

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await acquireGeminiSlot();
    let r, bodyText;
    try {
      r = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': s.geminiKey,
        },
        body: reqBody,
      });
      bodyText = await r.text();
    } finally {
      releaseGeminiSlot();
    }
    if (r.ok) {
      const j = JSON.parse(bodyText);
      const parts = j.candidates?.[0]?.content?.parts || [];
      const text = parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
      return parseJsonObject(text, repairLatex);
    }
    const retryable = r.status === 429 || r.status === 503 || r.status === 504;
    if (retryable) {
      const delayMs = parseRetryDelayMs(r, bodyText, attempt);
      geminiRateLimitUntil = Math.max(geminiRateLimitUntil, Date.now() + delayMs);
      if (attempt < maxRetries) {
        await sleep(delayMs);
        continue;
      }
    }
    throw new Error(`Gemini ${r.status}: ${bodyText.slice(0, 300)}`);
  }
}

async function translate(sources) {
  const ep = cacheEpoch;
  const s = await getSettings();
  const prefix = `t:gemini:${s.targetLang}:`;
  const keys = await Promise.all(sources.map((src) => sha1(src).then((h) => prefix + h)));
  const cached = await api.storage.local.get(keys);
  const out = sources.map((_, i) => cached[keys[i]] || null);

  const owned = [];
  const awaited = new Map();
  const missingIdx = [];
  for (let i = 0; i < sources.length; i++) {
    if (out[i] != null) continue;
    missingIdx.push(i);
    const k = keys[i];
    if (awaited.has(k) || owned.some((o) => o.k === k)) continue;
    const fKey = `${ep}:${k}`;
    const existing = inFlightTrans.get(fKey);
    if (existing) {
      awaited.set(k, existing);
    } else {
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      promise.catch(() => {});
      inFlightTrans.set(fKey, promise);
      owned.push({ k, fKey, src: sources[i], resolve, reject });
    }
  }

  const resolved = new Map();
  if (owned.length) {
    try {
      if (!s.geminiKey) throw new Error('Нет ключа Gemini — откройте настройки расширения');
      const payload = Object.fromEntries(owned.map((o, idx) => [String(idx), o.src]));
      const res = await callGemini(s, payload, SYSTEM(s.targetLang), { timeoutMs: 65000, repairLatex: true });
      const toStore = {};
      owned.forEach((o, idx) => {
        const t = res[String(idx)];
        const val = typeof t === 'string' && t.length > 0 ? t : null;
        if (val != null) { resolved.set(o.k, val); toStore[o.k] = val; }
        inFlightTrans.delete(o.fKey);
        o.resolve(val);
      });
      if (ep === cacheEpoch && Object.keys(toStore).length) await api.storage.local.set(toStore).catch(() => {});
    } catch (e) {
      for (const o of owned) {
        inFlightTrans.delete(o.fKey);
        o.reject(e);
      }
      throw e;
    }
  }

  let firstErr = null;
  for (const [k, prom] of awaited) {
    try {
      const v = await prom;
      if (v != null) resolved.set(k, v);
    } catch (e) {
      if (!firstErr) firstErr = e;
    }
  }
  if (!resolved.size && missingIdx.length === sources.length && firstErr) throw firstErr;

  for (const i of missingIdx) {
    const v = resolved.get(keys[i]);
    if (v != null) out[i] = v;
  }
  return out;
}

// Короткие объяснения «чем интересна статья» для списков arXiv: аннотации берём одним запросом
// к API arXiv, объяснения пишет Gemini, кэш по id статьи.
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
      if (!s.geminiKey) throw new Error('Нет ключа Gemini — откройте настройки расширения');
      const res = await callGemini(s, payload, WHY_SYSTEM(s.targetLang), { timeoutMs: 90000, repairLatex: true });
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
      const prefix = `t:gemini:${s.targetLang}:`;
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
      await api.storage.local.remove(hs.map((h) => `t:gemini:${s.targetLang}:${h}`));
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
