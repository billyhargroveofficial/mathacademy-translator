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

let lastActiveApiKey = String(DEFAULTS.geminiKey || '').trim();

function maskKeyHint(k) {
  const s = String(k || '').trim();
  if (s.length < 8) return '';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

async function getRawSettings() {
  return { ...((await api.storage.local.get('settings')).settings || {}) };
}

async function getSettings() {
  const saved = await getRawSettings();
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
  const eff = { ...DEFAULTS, ...saved };
  if (eff.geminiKey) lastActiveApiKey = String(eff.geminiKey).trim();
  return eff;
}

const SYSTEM = (lang) => `Translate English math/science web fragments (MathAcademy, arXiv) into ${lang}.
Input: JSON {id: fragment}. Output: ONLY a compact single-line JSON object with the exact same keys (no markdown fences, no extra whitespace).
Style:
- Write clear, lively, engaging, natural ${lang} — like a great, sharp math teacher explaining an idea so it immediately clicks.
- Rephrase smoothly into idiomatic ${lang} instead of stiff word-for-word calques, keeping exact mathematical meaning, rigor, and source conciseness (no extra sentences or filler).
- Keep terminology and voice consistent across fragments (in Russian problem prompts, use polite imperatives: Найдите, Вычислите, Выберите, Упростите).
- Short UI labels and headers stay crisp; preserve their letter case style.
Terminology (for Russian): evaluate → вычислите, leading coefficient → старший коэффициент, end behavior → поведение на бесконечности, reference angle → опорный угол, upward-opening parabola → парабола с ветвями вверх, factor → разложите на множители, sketch the graph → постройте график, piecewise → кусочно-заданная, antiderivative → первообразная, domain / range → область определения / множество значений, plug in / substitute → подставьте, cancel out → сокращаются, combine like terms → приведите подобные слагаемые, completing the square → выделение полного квадрата, isolate x → выразите x, x-/y-intercept → точка пересечения с осью Ox/Oy, dot / cross product → скалярное / векторное произведение, one-to-one / onto → инъективная / сюръективная; use established field terms in research papers.
Tags & math:
- Copy every <x i="N"></x> (formula/widget) and <gN>...</gN> (formatting) tag exactly once with the same index; never drop, duplicate, or renumber them. Place <x> where it fits grammatically; translate text inside <gN>; never invent raw HTML tags absent from the source.
- Keep a single space between words and <x> tags (except hyphenated forms like <x i="0"></x>-й), and never leave spaces between a tag and adjacent brackets/punctuation or inside <gN> before punctuation, e.g. (<x i="0"></x>), <g0>значение</g0>,.
- Use natural punctuation; if the source omits trailing punctuation right after a clause-ending <x> (baked inside the formula), do not add a duplicate period or comma.
- Never alter math, variable names, numbers, or code.`;

async function sha1(s) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

const PROSE_SAFE_BFNRT = 'frac|forall|fbox|flat|frown\\b|footnotesize\\b|beta|begin|binom|big[A-Za-z]*\\b|Big[A-Za-z]*\\b|bmod\\b|bullet\\b|boxed\\b|backslash\\b|bowtie\\b|breve\\b|blacksquare\\b|blacktriangleright\\b|nabla|neq\\b|not(?:in)?\\b|nexists\\b|nmid\\b|nleq\\b|ngeq\\b|nless\\b|ngtr\\b|nparallel\\b|nsubseteq\\b|nsupseteq\\b|nwarrow\\b|nearrow\\b|rho|right[A-Za-z]*|Rightarrow|rangle\\b|rceil\\b|rfloor\\b|rbrace\\b|rbrack\\b|rtimes\\b|restriction\\b|tfrac|theta|times\\b|tau\\b|tilde|triangle[A-Za-z]*|tanh\\b|therefore\\b|thicksim\\b|thickapprox\\b|twoheadrightarrow\\b';
const MATH_ONLY_BFNRT = `${PROSE_SAFE_BFNRT}|bf\\b|bar\\b|bm\\b|bot\\b|between\\b|ne\\b|nu\\b|ni\\b|neg\\b|natural\\b|rm\\b|text[A-Za-z]*|to\\b|top\\b|tan\\b|tiny\\b`;
const LATEX_ESCAPE_RE = new RegExp(`(?<!\\\\)\\\\(?=(?:${PROSE_SAFE_BFNRT})|(?!(?:["\\\\/bfnrt]|u[0-9a-fA-F]{4}))[A-Za-z]{2,})`, 'g');
const INLINE_LATEX_SEG_RE = /\$\$(?:[^$"\n\\]|\\.)+?\$\$|(?<!\\)\$(?:[^$"\n\\]|\\.)+?(?<!\\)\$|(?:(?<!\\)\\|(?<!\\)\\\\)\((?:[^"\n\\]|\\.)+?(?:(?<!\\)\\|(?<!\\)\\\\)\)|(?:(?<!\\)\\|(?<!\\)\\\\)\[(?:[^"\n\\]|\\.)+?(?:(?<!\\)\\|(?<!\\)\\\\)\]/g;
const CURRENCY_PROSE_RE = /^\$\d[\d,.]*(?:(?:[\s(\[{"'«—–-]+|\\[nrt]\s*)[A-Za-zА-Яа-яЁё]{2,}|[\s.,;:!?)\-–—/+%kMB"\\]*\$$)/;
const INLINE_LATEX_BS_RE = new RegExp(`(\\\\+)(?=(?:${MATH_ONLY_BFNRT})|(?!u[0-9a-fA-F]{4})(?![bfnrt])[A-Za-z{},;:!| %_#&^~()[\\]])`, 'g');
const NON_JSON_BS_RE = /(?<!\\)\\(?!(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))/;
const CURRENCY_ABBREV_NL_RE = /\\(?:ne\.g\.|ni\.e\.)/i;
const ENV_TOKEN_RE = /(\\+)(begin|end)\{[^}]+\}/g;
const RAW_ROW_BREAK_3_RE = new RegExp(`(?<!\\\\)\\\\\\\\\\\\(?=(?:${MATH_ONLY_BFNRT})|(?!u[0-9a-fA-F]{4})(?![bfnrt])[A-Za-z{},;:!| %_#&^~()[\\]])`, 'g');
const RAW_ROW_BREAK_2_RE = new RegExp(`(?<!\\\\)\\\\\\\\(?:(?![\\\\"])|(?=\\\\[nrt](?!(?:${MATH_ONLY_BFNRT}))))`, 'g');
const ARXIV_ID_RE = /^(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)$/;

const SECRET_RE = /(AQ\.[A-Za-z0-9_\-.]{10,}|AIza[A-Za-z0-9_\-]{15,}|([?&](?:key|api_?key|token|access_token|refresh_token|code)=)[^&\s"']+|((?:x-goog-api-key|authorization)\s*[:=]\s*(?:Bearer\s+|Basic\s+)?)[^\s,;"']+|((?:set-cookie|cookie)\s*:\s*)[^\r\n]+|("(?:x-goog-api-key|geminiKey|api[_-]?key|access[_-]?token|refresh[_-]?token|token|authorization|cookie)"\s*:\s*")[^"]+)/gi;
function redactSecrets(raw, activeKey = lastActiveApiKey) {
  let out = String(raw || '').replace(SECRET_RE, (_m, _g1, g2, g3, g4, g5) => {
    const prefix = g2 || g3 || g4 || g5 || '';
    return prefix ? `${prefix}[REDACTED]` : '[REDACTED]';
  });
  const key = String(activeKey || '').trim();
  if (key.length >= 8) {
    out = out.split(key).join('[REDACTED]');
    try {
      const enc = encodeURIComponent(key);
      if (enc && enc !== key) out = out.split(enc).join('[REDACTED]');
    } catch {}
  }
  return out;
}

class MaxTokensError extends Error {
  constructor(msg = 'Ответ модели обрезан (MAX_TOKENS)') {
    super(msg);
    this.isMaxTokens = true;
  }
}

let cacheEpoch = 0;
let invSeq = 0;
const MAX_INVALIDATED_ENTRIES = 512;
const invalidatedAt = new Map();
const selfRemovingKeys = new Map();
const selfEvictedKeys = new Map();
const CACHE_LRU_KEY = '_matCacheLru';
const CACHE_SOFT_MAX_KEYS = 12000;
const CACHE_SOFT_TARGET_KEYS = 9500;
const CACHE_SOFT_MAX_BYTES = Math.round(7.5 * 1024 * 1024);
const CACHE_SOFT_TARGET_BYTES = Math.round(6.0 * 1024 * 1024);
let lruOrder = null;
let lruLoadPromise = null;
let lruDirty = false;
let lruSaveTimer = 0;
let cacheWritesSinceCheck = 0;
let evictInFlight = null;
let evictInFlightForce = 0;

const GEM_FRAMES_SESSION_KEY = '_matGemTabFrames';
const gemTabFrames = new Map();
const deletedGemTabs = new Set();
let gemFramesHydrated = false;
let gemFramesHydratePromise = null;

async function hydrateGemTabFrames() {
  if (gemFramesHydrated) return;
  if (gemFramesHydratePromise) return gemFramesHydratePromise;
  gemFramesHydratePromise = (async () => {
    try {
      const res = await api.storage?.session?.get?.(GEM_FRAMES_SESSION_KEY);
      const map = res?.[GEM_FRAMES_SESSION_KEY];
      if (map && typeof map === 'object') {
        for (const [k, v] of Object.entries(map)) {
          const tid = Number(k);
          if (Number.isInteger(tid) && Number.isInteger(v) && v > 0 && !deletedGemTabs.has(tid) && !gemTabFrames.has(tid)) {
            gemTabFrames.set(tid, v);
          }
        }
      }
    } catch {}
    gemFramesHydrated = true;
    gemFramesHydratePromise = null;
    deletedGemTabs.clear();
  })();
  return gemFramesHydratePromise;
}

function persistGemTabFrames() {
  try {
    if (!api.storage?.session?.set) return;
    const obj = {};
    for (const [k, v] of gemTabFrames) obj[String(k)] = v;
    Promise.resolve(api.storage.session.set({ [GEM_FRAMES_SESSION_KEY]: obj })).catch(() => {});
  } catch {}
}

function recordGemFrame(tabId, frameId) {
  if (!Number.isInteger(tabId) || !Number.isInteger(frameId) || frameId <= 0) return;
  deletedGemTabs.delete(tabId);
  gemTabFrames.set(tabId, frameId);
  hydrateGemTabFrames().then(() => persistGemTabFrames());
}

async function getGemFrameId(tabId) {
  if (gemTabFrames.has(tabId)) return gemTabFrames.get(tabId);
  await hydrateGemTabFrames();
  return gemTabFrames.has(tabId) ? gemTabFrames.get(tabId) : null;
}

api.tabs?.onRemoved?.addListener((tabId) => {
  if (!gemFramesHydrated) deletedGemTabs.add(tabId);
  const had = gemTabFrames.delete(tabId);
  if (had || !gemFramesHydrated) {
    hydrateGemTabFrames().then(() => persistGemTabFrames());
  }
});

function markInvalidatedKey(k) {
  if (invalidatedAt.has(k)) invalidatedAt.delete(k);
  invalidatedAt.set(k, ++invSeq);
  while (invalidatedAt.size > MAX_INVALIDATED_ENTRIES) {
    const oldest = invalidatedAt.keys().next().value;
    invalidatedAt.delete(oldest);
  }
}
api.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local' || !changes) return;
  if (changes.settings) {
    cacheEpoch++;
    invalidatedAt.clear();
    rateStateResetGen++;
    rateStateHydrated = true;
    geminiRateLimitUntil = 0;
    geminiRateLimitStatus = 429;
    geminiThrottledUntil = 0;
    geminiConsecutiveOk = 0;
    clearTimeout(throttleRecoverTimer);
    throttleRecoverTimer = 0;
    geminiNextStart = 0;
    noThinkingLevelModels.clear();
    persistRateState();
    drainPoolWaiters(translatePool);
    return;
  }
  let removedCount = 0;
  for (const k of Object.keys(changes)) {
    if ((k.startsWith('t:') || k.startsWith('w2:')) && changes[k]?.newValue === undefined) {
      const evToks = selfEvictedKeys.get(k);
      if (evToks && evToks.size > 0) {
        const firstEvTok = evToks.values().next().value;
        evToks.delete(firstEvTok);
        if (evToks.size === 0) selfEvictedKeys.delete(k);
        continue;
      }
      const toks = selfRemovingKeys.get(k);
      if (toks && toks.size > 0) {
        const firstTok = toks.values().next().value;
        toks.delete(firstTok);
        if (toks.size === 0) selfRemovingKeys.delete(k);
        continue;
      }
      markInvalidatedKey(k);
      removedCount++;
    }
  }
  if (removedCount > 32) {
    cacheEpoch++;
    invalidatedAt.clear();
  }
});

const SHORT_NEWLINE_COLLIDE_RE = /^(?:ne|ni|nu|to|bf|bm|rm|bar|bot|top)\b/;

function isCurrencyProseSeg(seg, nextCh) {
  if (seg.length < 2 || seg[0] !== '$' || seg[1] === '$') return false;
  if (/[{}_^=]/.test(seg) || NON_JSON_BS_RE.test(seg)) return false;
  if (!CURRENCY_PROSE_RE.test(seg)) return false;
  INLINE_LATEX_BS_RE.lastIndex = 0;
  const hasMathBs = INLINE_LATEX_BS_RE.test(seg);
  INLINE_LATEX_BS_RE.lastIndex = 0;
  if (hasMathBs) {
    const followedByDigit = nextCh >= '0' && nextCh <= '9';
    if (!followedByDigit && !CURRENCY_ABBREV_NL_RE.test(seg)) return false;
  }
  return true;
}

function repairRawEnvRowBreaks(seg) {
  if (!seg.includes('\\begin{')) return seg;
  ENV_TOKEN_RE.lastIndex = 0;
  const stack = [];
  let last = 0;
  let out = '';
  let m;
  const fixChunk = (chunk) => chunk
    .replace(RAW_ROW_BREAK_3_RE, '\\\\\\\\\\\\')
    .replace(RAW_ROW_BREAK_2_RE, '\\\\\\\\');
  while ((m = ENV_TOKEN_RE.exec(seg)) !== null) {
    const chunk = seg.slice(last, m.index);
    out += (stack.length > 0 && stack[stack.length - 1]) ? fixChunk(chunk) : chunk;
    out += m[0];
    const isOddBs = (m[1].length % 2) === 1;
    if (m[2] === 'begin') stack.push(isOddBs);
    else if (stack.length > 0) stack.pop();
    last = m.index + m[0].length;
  }
  const tail = seg.slice(last);
  out += (stack.length > 0 && stack[stack.length - 1]) ? fixChunk(tail) : tail;
  return out;
}

function repairInlineLatexBackslashes(raw) {
  if (!raw.includes('\\')) return raw;
  if (!raw.includes('$') && !raw.includes('\\(') && !raw.includes('\\[')) return raw;
  return raw.replace(INLINE_LATEX_SEG_RE, (seg, offset, fullStr) => {
    const nextCh = fullStr[offset + seg.length] || '';
    if (isCurrencyProseSeg(seg, nextCh)) return seg;
    const out = repairRawEnvRowBreaks(seg);
    return out.replace(INLINE_LATEX_BS_RE, (m, _g1, off, str) => {
      if (m.length % 2 === 0) return m;
      if (m.length >= 5 && SHORT_NEWLINE_COLLIDE_RE.test(str.slice(off + m.length))) return m;
      return m + '\\';
    });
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

// Глобальный AIMD-ограничитель параллелизма + пейсинг (550ms / 2200ms при троттлинге)
// + 429/503 cooldown + дедупликация translate/explain между вкладками (паритет с TranslationEngine.kt).
const GEMINI_NORMAL_SPACING_MS = 550;
const GEMINI_THROTTLED_SPACING_MS = 2200;
const GEMINI_THROTTLE_WINDOW_MS = 90000;
const GEMINI_MIN_DEADLINE_RESERVE_MS = 6000;
const IO_BACKOFF_MS = [600, 1800, 4200];

const translatePool = { active: 0, waiters: [], maxConcurrent: () => (isThrottled() ? 1 : 2) };
const explainPool = { active: 0, waiters: [], maxConcurrent: () => 1 };

let geminiNextStart = 0;
let geminiRateLimitUntil = 0;
let geminiRateLimitStatus = 429;
let geminiThrottledUntil = 0;
let geminiConsecutiveOk = 0;
let throttleRecoverTimer = 0;
const noThinkingLevelModels = new Set();
const inFlightTrans = new Map();
const inFlightExplain = new Map();

const RATE_STATE_SESSION_KEY = '_matRateState';
let rateStateHydrated = false;
let rateStateHydratePromise = null;
let rateStateResetGen = 0;

const monoNow = () => (typeof performance?.now === 'function' ? performance.now() : Date.now());

function toWallMs(monoTarget) {
  const delta = monoTarget - monoNow();
  return delta > 0 ? Math.round(Date.now() + delta) : 0;
}

function persistRateState() {
  try {
    if (!api.storage?.session?.set) return;
    const state = {
      rateLimitUntilWall: toWallMs(geminiRateLimitUntil),
      rateLimitStatus: geminiRateLimitStatus,
      throttledUntilWall: toWallMs(geminiThrottledUntil),
      arxivNextWall: toWallMs(arxivNext),
      noThinkingModels: [...noThinkingLevelModels].slice(0, 64),
    };
    Promise.resolve(api.storage.session.set({ [RATE_STATE_SESSION_KEY]: state })).catch(() => {});
  } catch {}
}

async function hydrateRateState() {
  if (rateStateHydrated) return;
  if (rateStateHydratePromise) return rateStateHydratePromise;
  const startResetGen = rateStateResetGen;
  rateStateHydratePromise = (async () => {
    try {
      const res = await api.storage?.session?.get?.(RATE_STATE_SESSION_KEY);
      if (rateStateResetGen !== startResetGen) return;
      const st = res?.[RATE_STATE_SESSION_KEY];
      if (st && typeof st === 'object') {
        const nowWall = Date.now();
        const nowMono = monoNow();
        if (typeof st.rateLimitUntilWall === 'number' && st.rateLimitUntilWall > nowWall) {
          const tgt = nowMono + Math.min(180000, st.rateLimitUntilWall - nowWall);
          if (tgt > geminiRateLimitUntil) {
            geminiRateLimitUntil = tgt;
            geminiRateLimitStatus = st.rateLimitStatus === 503 ? 503 : 429;
          }
        }
        if (typeof st.throttledUntilWall === 'number' && st.throttledUntilWall > nowWall) {
          const tgt = nowMono + Math.min(180000, st.throttledUntilWall - nowWall);
          if (tgt > geminiThrottledUntil) {
            geminiThrottledUntil = tgt;
            clearTimeout(throttleRecoverTimer);
            throttleRecoverTimer = setTimeout(() => {
              throttleRecoverTimer = 0;
              drainPoolWaiters(translatePool);
            }, Math.max(50, geminiThrottledUntil - monoNow()) + 20);
          }
        }
        if (typeof st.arxivNextWall === 'number' && st.arxivNextWall > nowWall) {
          const tgt = nowMono + Math.min(15000, st.arxivNextWall - nowWall);
          if (tgt > arxivNext) arxivNext = tgt;
        }
        if (Array.isArray(st.noThinkingModels)) {
          for (const mk of st.noThinkingModels) {
            if (typeof mk === 'string' && mk.length > 0 && mk.length <= 128) noThinkingLevelModels.add(mk);
          }
        }
      }
    } catch {}
    if (rateStateResetGen === startResetGen) rateStateHydrated = true;
  })();
  return rateStateHydratePromise;
}

function isThrottled() {
  return monoNow() < geminiThrottledUntil;
}

function markThrottled() {
  geminiConsecutiveOk = 0;
  const now = monoNow();
  const until = now + GEMINI_THROTTLE_WINDOW_MS;
  if (until > geminiThrottledUntil) geminiThrottledUntil = until;
  clearTimeout(throttleRecoverTimer);
  throttleRecoverTimer = setTimeout(() => {
    throttleRecoverTimer = 0;
    drainPoolWaiters(translatePool);
  }, Math.max(50, geminiThrottledUntil - monoNow()) + 20);
  persistRateState();
}

function markRequestOk() {
  if (isThrottled() && ++geminiConsecutiveOk >= 6) {
    geminiThrottledUntil = 0;
    geminiConsecutiveOk = 0;
    clearTimeout(throttleRecoverTimer);
    throttleRecoverTimer = 0;
    persistRateState();
    drainPoolWaiters(translatePool);
  }
}

function extendRateLimit(delayMs, statusCode = 429) {
  const target = monoNow() + delayMs;
  if (target > geminiRateLimitUntil) {
    geminiRateLimitUntil = target;
    geminiRateLimitStatus = statusCode;
  } else if (statusCode === 429) {
    geminiRateLimitStatus = 429;
  }
  persistRateState();
}

// Активный MV3 SW keepalive (20s) только пока есть незавершённые запросы translate/explain.
let swKeepAliveOps = 0;
let swKeepAliveTimer = 0;
function beginSwKeepAlive() {
  swKeepAliveOps++;
  if (!swKeepAliveTimer && typeof api.runtime?.getPlatformInfo === 'function') {
    swKeepAliveTimer = setInterval(() => {
      try {
        Promise.resolve(api.runtime.getPlatformInfo()).catch(() => {});
      } catch {}
    }, 20000);
  }
}
function endSwKeepAlive() {
  swKeepAliveOps = Math.max(0, swKeepAliveOps - 1);
  if (swKeepAliveOps === 0 && swKeepAliveTimer) {
    clearInterval(swKeepAliveTimer);
    swKeepAliveTimer = 0;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randBetween = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

function parseRetryDelayMs(resp, bodyText, attempt) {
  const hdr = resp.headers?.get?.('retry-after')?.trim();
  if (hdr) {
    const sec = Number(hdr);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(120000, Math.max(2000, Math.round(sec * 1000)));
    }
    // RFC 9110 HTTP-date fallback
    const parsedDate = Date.parse(hdr);
    if (Number.isFinite(parsedDate)) {
      const delta = parsedDate - Date.now();
      if (delta > 0) return Math.min(120000, Math.max(2000, Math.round(delta)));
    }
  }
  const m = /"retryDelay"\s*:\s*"([\d.]+)s"/i.exec(bodyText || '')
    || /retry in\s+([\d.]+)\s*s/i.exec(bodyText || '');
  if (m) {
    const sec = parseFloat(m[1]);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(120000, Math.max(2000, Math.ceil(sec * 1000) + 400));
    }
  }
  return Math.min(30000, 3000 * (2 ** Math.min(attempt, 3)));
}

function drainPoolWaiters(pool) {
  while (pool.waiters.length && pool.active < pool.maxConcurrent()) {
    const w = pool.waiters.shift();
    if (w && !w.done) {
      w.done = true;
      clearTimeout(w.timer);
      pool.active++;
      w.resolve(true);
    }
  }
}

async function acquireGeminiSlot(pool, deadlineMs) {
  const remMs = deadlineMs - monoNow();
  if (remMs < GEMINI_MIN_DEADLINE_RESERVE_MS) {
    throw new Error('Gemini таймаут');
  }
  if (pool.active < pool.maxConcurrent() && pool.waiters.length === 0) {
    pool.active++;
    return;
  }
  const maxWaitMs = Math.max(1, remMs - GEMINI_MIN_DEADLINE_RESERVE_MS);
  const acquired = await new Promise((resolve) => {
    const waiter = { done: false, resolve, timer: 0 };
    waiter.timer = setTimeout(() => {
      if (waiter.done) return;
      waiter.done = true;
      const idx = pool.waiters.indexOf(waiter);
      if (idx >= 0) pool.waiters.splice(idx, 1);
      resolve(false);
    }, maxWaitMs);
    pool.waiters.push(waiter);
    drainPoolWaiters(pool);
  });
  if (!acquired) throw new Error('Gemini таймаут очереди');
}

function releaseGeminiSlot(pool) {
  pool.active = Math.max(0, pool.active - 1);
  drainPoolWaiters(pool);
}

async function paceRequestStart(deadlineMs) {
  const spacingMs = isThrottled() ? GEMINI_THROTTLED_SPACING_MS : GEMINI_NORMAL_SPACING_MS;
  const now = monoNow();
  const at = Math.max(now, geminiNextStart);
  const waitMs = at - now;
  if (waitMs > 0 && waitMs + GEMINI_MIN_DEADLINE_RESERVE_MS >= deadlineMs - now) {
    throw new Error('Gemini таймаут');
  }
  geminiNextStart = at + spacingMs;
  if (waitMs > 0) {
    await sleep(waitMs);
  }
}

function awaitWithDeadline(prom, deadlineMs) {
  const rem = Math.max(50, deadlineMs - monoNow());
  let timer = 0;
  return Promise.race([
    prom,
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error('Gemini таймаут')), rem);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function getAllStorageKeys() {
  if (typeof api.storage?.local?.getKeys === 'function') {
    return api.storage.local.getKeys();
  }
  const all = await api.storage.local.get(null);
  return Object.keys(all || {});
}

async function ensureLruLoaded() {
  if (lruOrder) return lruOrder;
  if (lruLoadPromise) return lruLoadPromise;
  const p = (async () => {
    try {
      const res = await api.storage.local.get(CACHE_LRU_KEY);
      if (lruLoadPromise !== p) return lruOrder || [];
      if (Array.isArray(res?.[CACHE_LRU_KEY])) {
        lruOrder = res[CACHE_LRU_KEY].filter((k) => typeof k === 'string' && (k.startsWith('t:') || k.startsWith('w2:')));
        return lruOrder;
      }
    } catch {}
    if (lruLoadPromise === p && !lruOrder) lruOrder = [];
    return lruOrder || [];
  })().finally(() => {
    if (lruLoadPromise === p) lruLoadPromise = null;
  });
  lruLoadPromise = p;
  return p;
}

function touchLruKeys(keys) {
  if (!lruOrder || !keys.length) return;
  const set = new Set(keys);
  lruOrder = lruOrder.filter((k) => !set.has(k));
  for (const k of keys) lruOrder.push(k);
  lruDirty = true;
  if (!lruSaveTimer) {
    lruSaveTimer = setTimeout(() => {
      lruSaveTimer = 0;
      if (!lruDirty || !lruOrder) return;
      lruDirty = false;
      const snap = lruOrder.slice(-20000);
      Promise.resolve(api.storage.local.set({ [CACHE_LRU_KEY]: snap })).catch(() => {});
    }, 1500);
  }
}

function isQuotaError(err) {
  const name = String(err?.name || '');
  const msg = String(err?.message || err || '');
  return name === 'QuotaExceededError' || /quota|exceeded|full|space/i.test(msg);
}

async function evictCache(forceDropFraction = 0) {
  while (evictInFlight) {
    if (forceDropFraction <= evictInFlightForce) return evictInFlight;
    await evictInFlight.catch(() => 0);
  }
  evictInFlightForce = forceDropFraction;
  const run = (async () => {
    const startEpoch = cacheEpoch;
    try {
      const allKeys = await getAllStorageKeys();
      if (cacheEpoch !== startEpoch) return 0;
      const cacheKeys = allKeys.filter((k) => k.startsWith('t:') || k.startsWith('w2:'));
      if (!cacheKeys.length) return 0;

      const existingSet = new Set(cacheKeys);
      const lru = (await ensureLruLoaded()).filter((k) => existingSet.has(k));
      if (cacheEpoch !== startEpoch) return 0;
      const inLru = new Set(lru);
      const untracked = cacheKeys.filter((k) => !inLru.has(k));
      // Untracked legacy keys are evicted first (oldest), followed by LRU head.
      const ordered = untracked.concat(lru);

      let bytes = 0;
      if (typeof api.storage?.local?.getBytesInUse === 'function') {
        try { bytes = await api.storage.local.getBytesInUse(null); } catch {}
      }
      if (cacheEpoch !== startEpoch) return 0;

      let dropCount = 0;
      if (forceDropFraction > 0) {
        dropCount = Math.max(1, Math.ceil(ordered.length * forceDropFraction));
      } else {
        if (ordered.length > CACHE_SOFT_MAX_KEYS) {
          dropCount = Math.max(dropCount, ordered.length - CACHE_SOFT_TARGET_KEYS);
        }
        if (bytes > CACHE_SOFT_MAX_BYTES) {
          const frac = Math.min(0.45, Math.max(0.15, 1 - (CACHE_SOFT_TARGET_BYTES / bytes)));
          dropCount = Math.max(dropCount, Math.ceil(ordered.length * frac));
        }
      }
      if (dropCount <= 0) {
        const newlyTouched = (lruOrder || []).filter((k) => !existingSet.has(k));
        lruOrder = ordered.concat(newlyTouched);
        return 0;
      }

      const toDrop = ordered.slice(0, Math.min(dropCount, ordered.length));
      const dropSet = new Set(toDrop);
      const newlyTouched = (lruOrder || []).filter((k) => !existingSet.has(k) && !dropSet.has(k));
      lruOrder = ordered.slice(toDrop.length).concat(newlyTouched);
      lruDirty = false;
      clearTimeout(lruSaveTimer);
      lruSaveTimer = 0;

      const tok = Symbol('selfEvict');
      for (const k of toDrop) {
        let toks = selfEvictedKeys.get(k);
        if (!toks) { toks = new Set(); selfEvictedKeys.set(k, toks); }
        toks.add(tok);
      }
      try {
        await api.storage.local.remove(toDrop);
        if (cacheEpoch === startEpoch) {
          await api.storage.local.set({ [CACHE_LRU_KEY]: lruOrder.slice(-20000) }).catch(() => {});
        }
      } finally {
        setTimeout(() => {
          for (const k of dropSet) {
            const toks = selfEvictedKeys.get(k);
            if (!toks) continue;
            toks.delete(tok);
            if (toks.size === 0) selfEvictedKeys.delete(k);
          }
        }, 5000);
      }
      return toDrop.length;
    } catch {
      return 0;
    } finally {
      if (evictInFlight === run) {
        evictInFlight = null;
        evictInFlightForce = 0;
      }
    }
  })();
  evictInFlight = run;
  return run;
}

async function setCacheWithQuotaRetry(toStore, expectedEpoch = cacheEpoch) {
  const newKeys = toStore ? Object.keys(toStore) : [];
  if (!newKeys.length) return;
  await ensureLruLoaded();
  for (let attempt = 0; attempt < 3; attempt++) {
    if (cacheEpoch !== expectedEpoch) return;
    try {
      await api.storage.local.set(toStore);
      if (cacheEpoch !== expectedEpoch) return;
      touchLruKeys(newKeys);
      cacheWritesSinceCheck++;
      if (cacheWritesSinceCheck >= 25) {
        cacheWritesSinceCheck = 0;
        let needEvict = lruOrder.length > CACHE_SOFT_MAX_KEYS;
        if (!needEvict && typeof api.storage?.local?.getBytesInUse === 'function') {
          try {
            const bytes = await api.storage.local.getBytesInUse(null);
            if (bytes > CACHE_SOFT_MAX_BYTES) needEvict = true;
          } catch {}
        }
        if (needEvict) evictCache(0).catch(() => {});
      }
      return;
    } catch (err) {
      if (!isQuotaError(err) || attempt >= 2) return;
      const dropped = await evictCache(0.25);
      if (!dropped) return;
    }
  }
}

async function callGemini(
  s,
  payload,
  system = SYSTEM(s.targetLang),
  { timeoutMs = 42000, deadlineMs = monoNow() + 86000, pool = translatePool, repairLatex = false, maxRetries = 3 } = {},
) {
  await hydrateRateState();
  const apiKey = String(s.geminiKey || '').trim();
  if (!apiKey) throw new Error('Нет ключа Gemini — откройте настройки расширения');
  if (!/^[\x21-\x7E]+$/.test(apiKey)) throw new Error('Некорректный ключ Gemini — проверьте настройки');
  lastActiveApiKey = apiKey;
  const rawModel = String(s.geminiModel || '').trim().replace(/^models\//i, '').trim();
  const model = /^[A-Za-z0-9._-]+$/.test(rawModel) ? rawModel : 'gemini-4-helium';
  const thinkingLevel = (s.geminiThinkingLevel || 'MINIMAL').trim().toUpperCase();
  const thinkingKey = `${model}:${thinkingLevel}`;
  const buildReqBody = (includeThinking) => {
    const generationConfig = { responseMimeType: 'application/json' };
    if (includeThinking && thinkingLevel && thinkingLevel !== 'OFF' && thinkingLevel !== 'NONE') {
      generationConfig.thinkingConfig = { thinkingLevel };
    }
    return JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: JSON.stringify(payload) }] }],
      generationConfig,
    });
  };
  let useThinking = !noThinkingLevelModels.has(thinkingKey);
  let reqBody = buildReqBody(useThinking);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  beginSwKeepAlive();
  try {
    let attempt = 0;
    let jsonRetried = false;
    let lastErr = null;

    while (attempt <= maxRetries) {
      const remBeforeMs = deadlineMs - monoNow();
      if (remBeforeMs < GEMINI_MIN_DEADLINE_RESERVE_MS) {
        throw lastErr || new Error('Gemini таймаут');
      }

      const cooldownRemMs = geminiRateLimitUntil - monoNow();
      if (cooldownRemMs > 0) {
        if (cooldownRemMs > 45000 || cooldownRemMs + GEMINI_MIN_DEADLINE_RESERVE_MS > remBeforeMs) {
          const sec = Math.max(1, Math.ceil(cooldownRemMs / 1000));
          throw new Error(`Gemini ${geminiRateLimitStatus}: пауза ${sec}с`);
        }
        await sleep(cooldownRemMs + randBetween(80, 360));
        continue;
      }

      await acquireGeminiSlot(pool, deadlineMs);

      const remPostAcquireMs = deadlineMs - monoNow();
      if (remPostAcquireMs < GEMINI_MIN_DEADLINE_RESERVE_MS) {
        releaseGeminiSlot(pool);
        throw lastErr || new Error('Gemini таймаут');
      }
      const postCooldownMs = geminiRateLimitUntil - monoNow();
      if (postCooldownMs > 0) {
        releaseGeminiSlot(pool);
        if (postCooldownMs > 45000 || postCooldownMs + GEMINI_MIN_DEADLINE_RESERVE_MS > remPostAcquireMs) {
          const sec = Math.max(1, Math.ceil(postCooldownMs / 1000));
          throw new Error(`Gemini ${geminiRateLimitStatus}: пауза ${sec}с`);
        }
        await sleep(postCooldownMs + randBetween(100, 450));
        continue;
      }

      let remExecMs = 0;
      try {
        await paceRequestStart(deadlineMs);
        remExecMs = deadlineMs - monoNow();
        if (remExecMs < GEMINI_MIN_DEADLINE_RESERVE_MS) {
          throw new Error('Gemini таймаут');
        }
      } catch (paceErr) {
        releaseGeminiSlot(pool);
        throw paceErr;
      }

      const afterPaceCooldownMs = geminiRateLimitUntil - monoNow();
      if (afterPaceCooldownMs > 0) {
        releaseGeminiSlot(pool);
        if (afterPaceCooldownMs > 45000 || afterPaceCooldownMs + GEMINI_MIN_DEADLINE_RESERVE_MS > remExecMs) {
          const sec = Math.max(1, Math.ceil(afterPaceCooldownMs / 1000));
          throw new Error(`Gemini ${geminiRateLimitStatus}: пауза ${sec}с`);
        }
        await sleep(afterPaceCooldownMs + randBetween(100, 450));
        continue;
      }

      let r = null;
      let bodyText = '';
      let retryDelayAfterRelease = -1;
      let retryImmediateNoThinking = false;
      try {
        const capMs = Math.min(timeoutMs, remExecMs);
        r = await fetch(url, {
          method: 'POST',
          signal: AbortSignal.timeout(capMs),
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: reqBody,
        });
        bodyText = await r.text();
      } catch (netErr) {
        releaseGeminiSlot(pool);
        lastErr = netErr;
        const backoff = IO_BACKOFF_MS[Math.min(attempt, IO_BACKOFF_MS.length - 1)];
        const remNowMs = deadlineMs - monoNow();
        if (attempt < maxRetries && backoff + GEMINI_MIN_DEADLINE_RESERVE_MS < remNowMs) {
          attempt++;
          await sleep(backoff + randBetween(50, 250));
          continue;
        }
        throw netErr;
      }
      releaseGeminiSlot(pool);

      if (r.ok) {
        markRequestOk();
        let finishReason = '';
        try {
          const j = JSON.parse(bodyText);
          const blockReason = j.promptFeedback?.blockReason || '';
          if (blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
            throw new Error(`Gemini blocked (${blockReason})`);
          }
          const cand0 = j.candidates?.[0];
          finishReason = cand0?.finishReason || '';
          if (/^(?:SAFETY|RECITATION|PROHIBITED_CONTENT|BLOCKLIST|SPII)$/.test(finishReason)) {
            throw new Error(`Gemini blocked (${finishReason})`);
          }
          const parts = cand0?.content?.parts || [];
          const text = parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
          return parseJsonObject(text, repairLatex);
        } catch (parseErr) {
          const isJsonErr = parseErr instanceof SyntaxError || String(parseErr?.message || '').includes('не JSON');
          if (finishReason === 'MAX_TOKENS' && isJsonErr) {
            throw new MaxTokensError();
          }
          const remNowMs = deadlineMs - monoNow();
          // Никогда не повторяем идентичный батч, упёршийся в MAX_TOKENS.
          if (!jsonRetried && finishReason !== 'MAX_TOKENS' && isJsonErr && attempt < maxRetries && remNowMs > GEMINI_MIN_DEADLINE_RESERVE_MS + 350) {
            jsonRetried = true;
            lastErr = parseErr;
            attempt++;
            await sleep(350);
            continue;
          }
          throw parseErr;
        }
      }

      // Авто-фолбэк, если модель отклоняет thinkingConfig/thinkingLevel с HTTP 400
      if (r.status === 400 && useThinking && /thinkingLevel|thinking_level|thinking level|thinkingConfig|thinking_config/i.test(bodyText)) {
        noThinkingLevelModels.add(thinkingKey);
        persistRateState();
        useThinking = false;
        reqBody = buildReqBody(false);
        retryImmediateNoThinking = true;
      }
      if (retryImmediateNoThinking) continue;

      const retryable = r.status === 429 || r.status === 500 || r.status === 502 || r.status === 503 || r.status === 504;
      let delayMs = 0;
      if (retryable) {
        const rawDelayMs = parseRetryDelayMs(r, bodyText, attempt);
        delayMs = r.status === 503 ? Math.min(rawDelayMs, 12000) : rawDelayMs;
        if (r.status === 429 || r.status === 503) {
          const sec = Math.max(1, Math.ceil((delayMs || 3000) / 1000));
          lastErr = new Error(`Gemini ${r.status}: пауза ${sec}с`);
        } else {
          lastErr = new Error(`Gemini ${r.status}: ${redactSecrets(bodyText, apiKey).slice(0, 200)}`);
        }
        if (r.status === 429) {
          markThrottled();
          extendRateLimit(delayMs, 429);
        } else if (r.status === 503) {
          markThrottled();
          extendRateLimit(Math.min(delayMs, 12000), 503);
        }
        const remNowMs = deadlineMs - monoNow();
        if (attempt < maxRetries && delayMs <= 45000 && delayMs + GEMINI_MIN_DEADLINE_RESERVE_MS < remNowMs) {
          retryDelayAfterRelease = delayMs + randBetween(100, 450);
        }
      }

      if (retryDelayAfterRelease > 0) {
        attempt++;
        await sleep(retryDelayAfterRelease);
        continue;
      }
      if (r.status === 429 || r.status === 503) {
        const sec = Math.max(1, Math.ceil((delayMs || 3000) / 1000));
        throw new Error(`Gemini ${r.status}: пауза ${sec}с`);
      }
      throw new Error(`Gemini ${r.status}: ${redactSecrets(bodyText, apiKey).slice(0, 300)}`);
    }
    throw lastErr || new Error('Gemini: не удалось получить ответ');
  } finally {
    endSwKeepAlive();
  }
}

async function translate(sources) {
  beginSwKeepAlive();
  try {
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
      const fKey = `${ep}:${invalidatedAt.get(k) ?? 0}:${k}`;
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

    const deadlineMs = monoNow() + 88000;
    const resolved = new Map();
    let ownedErr = null;
    if (owned.length) {
      const settledOwned = new Set();
      try {
        if (!s.geminiKey) throw new Error('Нет ключа Gemini — откройте настройки расширения');
        const startInvSeq = invSeq;
        const persistLeaf = async (items, resObj) => {
          const leafStore = {};
          for (let idx = 0; idx < items.length; idx++) {
            const o = items[idx];
            const t = resObj[String(idx)];
            const val = typeof t === 'string' && t.length > 0 ? t : null;
            if (val != null) {
              resolved.set(o.k, val);
              if ((invalidatedAt.get(o.k) ?? 0) <= startInvSeq) {
                leafStore[o.k] = val;
                invalidatedAt.delete(o.k);
              }
            }
            if (!settledOwned.has(o.k)) {
              settledOwned.add(o.k);
              inFlightTrans.delete(o.fKey);
              o.resolve(val);
            }
          }
          if (ep === cacheEpoch && Object.keys(leafStore).length) {
            await setCacheWithQuotaRetry(leafStore, ep);
          }
        };
        const runBatch = async (items, depth = 0) => {
          const payload = Object.fromEntries(items.map((o, idx) => [String(idx), o.src]));
          try {
            const res = await callGemini(s, payload, SYSTEM(s.targetLang), {
              timeoutMs: 42000,
              deadlineMs,
              pool: translatePool,
              repairLatex: true,
            });
            await persistLeaf(items, res);
          } catch (err) {
            if (err?.isMaxTokens && items.length > 1 && depth < 3 && deadlineMs - monoNow() > 12000) {
              const mid = Math.floor(items.length / 2);
              await runBatch(items.slice(0, mid), depth + 1);
              await runBatch(items.slice(mid), depth + 1);
              return;
            }
            throw err;
          }
        };
        await runBatch(owned);
      } catch (e) {
        ownedErr = e;
        for (const o of owned) {
          if (!settledOwned.has(o.k)) {
            settledOwned.add(o.k);
            inFlightTrans.delete(o.fKey);
            o.reject(e);
          }
        }
      } finally {
        for (const o of owned) {
          if (!settledOwned.has(o.k)) {
            settledOwned.add(o.k);
            inFlightTrans.delete(o.fKey);
            o.resolve(null);
          }
        }
      }
    }

    let firstErr = ownedErr;
    for (const [k, prom] of awaited) {
      try {
        const v = await awaitWithDeadline(prom, deadlineMs);
        if (v != null) resolved.set(k, v);
      } catch (e) {
        if (!firstErr) firstErr = e;
      }
    }
    if (!resolved.size && firstErr) throw firstErr;

    for (const i of missingIdx) {
      const v = resolved.get(keys[i]);
      if (v != null) out[i] = v;
    }
    return out;
  } finally {
    endSwKeepAlive();
  }
}

// Короткие объяснения «чем интересна статья» для списков arXiv: аннотации берём одним запросом
// к API arXiv, объяснения пишет Gemini, кэш по id статьи.
const WHY_SYSTEM = (lang) => `You explain new arXiv papers to a curious non-specialist (a student who knows basic university math).
Input: a JSON object mapping arXiv ids to {title, abstract}. Output: ONLY a compact single-line JSON object with the same keys.
Each value: 1–2 short sentences in ${lang}, plain language, no jargon without a hint of meaning.
Write every formula or math symbol as inline LaTeX in single dollars, e.g. $a^{2^n}+1$, $\\mathbb{Z}_p$; never use $$, \\(…\\), \\[…\\], raw currency $, or ^ / _ outside $…$.
Say what was actually done and why someone might care (a link to something familiar, an application, a famous problem).
If the paper is a narrow technical result, honestly say so in a few words. No hype, no filler openings like "This paper…" or "В этой статье…", start with the substance.`;

const decodeXmlEntities = (s) => s
  .replace(/&#(\d+);/g, (m, dec) => {
    const cp = Number.parseInt(dec, 10);
    return Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : m;
  })
  .replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => {
    const cp = Number.parseInt(hex, 16);
    return Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : m;
  })
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'")
  .replace(/&amp;/g, '&');

const xmlText = (s) => decodeXmlEntities(s.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

// API arXiv просит не чаще запроса в 3 с; при частых запросах отдаёт пустую или неполную ленту.
let arxivNext = 0;
async function arxivSlot(deadlineMs) {
  await hydrateRateState();
  const now = monoNow(), at = Math.max(now, arxivNext);
  const waitMs = at - now;
  if (deadlineMs && waitMs > 0 && now + waitMs + 3000 >= deadlineMs) {
    throw new Error('arXiv API таймаут');
  }
  arxivNext = at + 3100;
  persistRateState();
  if (waitMs > 0) await sleep(waitMs);
}

async function fetchAbstracts(ids, deadlineMs = monoNow() + 30000) {
  const safeIds = [...new Set(ids.filter((id) => ARXIV_ID_RE.test(id)))];
  if (!safeIds.length) return {};
  const url = `https://export.arxiv.org/api/query?id_list=${safeIds.join(',')}&max_results=${safeIds.length}`;
  let lastErr = null;
  for (let attempt = 0; attempt <= 2; attempt++) {
    const remBefore = deadlineMs - monoNow();
    if (remBefore < 3000) throw lastErr || new Error('arXiv API таймаут');
    await arxivSlot(deadlineMs);
    const remExecMs = deadlineMs - monoNow();
    if (remExecMs < 2000) throw lastErr || new Error('arXiv API таймаут');
    const capMs = Math.max(1000, Math.min(20000, remExecMs));
    let r = null;
    try {
      r = await fetch(url, { signal: AbortSignal.timeout(capMs) });
    } catch (e) {
      lastErr = e;
      if (attempt < 2 && deadlineMs - monoNow() > 4000) {
        await sleep(800 * (attempt + 1));
        continue;
      }
      throw e;
    }
    if (!r.ok) {
      const retryable = r.status === 429 || r.status === 500 || r.status === 502 || r.status === 503 || r.status === 504;
      lastErr = new Error(`arXiv API ${r.status}`);
      if (retryable && attempt < 2 && deadlineMs - monoNow() > 4000) {
        await sleep(800 * (attempt + 1));
        continue;
      }
      throw lastErr;
    }
    let xml = '';
    try {
      xml = await r.text();
    } catch (e) {
      lastErr = e;
      if (attempt < 2 && deadlineMs - monoNow() > 4000) {
        await sleep(800 * (attempt + 1));
        continue;
      }
      throw e;
    }
    const out = {};
    for (const m of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/g)) {
      const idMatch = /<id\b[^>]*>[^<]*\/abs\/([^<\s]+?)(v\d+)?\s*<\/id>/.exec(m[1]);
      if (!idMatch) continue;
      const baseId = idMatch[1];
      const ver = idMatch[2] || '';
      const entry = {
        title: xmlText(/<title\b[^>]*>([\s\S]*?)<\/title>/.exec(m[1])?.[1] || ''),
        abstract: xmlText(/<summary\b[^>]*>([\s\S]*?)<\/summary>/.exec(m[1])?.[1] || ''),
      };
      out[baseId] = entry;
      if (ver) out[baseId + ver] = entry;
    }
    return out;
  }
  throw lastErr || new Error('arXiv API не ответил');
}

async function explain(ids, cacheOnly = false) {
  const ep = cacheEpoch;
  const s = await getSettings();
  const keys = ids.map((id) => `w2:${s.targetLang}:${id}`);   // w2 — с LaTeX
  const cached = await api.storage.local.get(keys);
  const out = ids.map((_, i) => cached[keys[i]] || null);
  if (cacheOnly) return out;

  const owned = [];
  const awaited = new Map();
  const missingIdx = [];
  for (let i = 0; i < ids.length; i++) {
    if (out[i] != null) continue;
    missingIdx.push(i);
    const k = keys[i];
    if (awaited.has(k) || owned.some((o) => o.k === k)) continue;
    const fKey = `${ep}:${invalidatedAt.get(k) ?? 0}:${k}`;
    const existing = inFlightExplain.get(fKey);
    if (existing) {
      awaited.set(k, existing);
    } else {
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      promise.catch(() => {});
      inFlightExplain.set(fKey, promise);
      owned.push({ k, fKey, id: ids[i], resolve, reject });
    }
  }

  const deadlineMs = monoNow() + 88000;
  const resolved = new Map();
  let ownedErr = null;
  if (owned.length) {
    beginSwKeepAlive();
    const ownedById = new Map(owned.map((o) => [o.id, o]));
    const settledOwned = new Set();
    try {
      const startInvSeq = invSeq;
      const uniqueIds = owned.map((o) => o.id);
      let abs = await fetchAbstracts(uniqueIds, deadlineMs);
      const lost = uniqueIds.filter((id) => !abs[id] && ARXIV_ID_RE.test(id));
      if (lost.length) {
        if (Object.keys(abs).length > 0) {
          try { abs = { ...abs, ...(await fetchAbstracts(lost, deadlineMs)) }; } catch {}
        } else {
          abs = { ...abs, ...(await fetchAbstracts(lost, deadlineMs)) };
        }
      }
      const readyIds = uniqueIds.filter((id) => abs[id]);
      if (!readyIds.length) throw new Error('arXiv API не отдал аннотации');
      if (!s.geminiKey) throw new Error('Нет ключа Gemini — откройте настройки расширения');
      const persistExplainLeaf = async (batchIds, resObj) => {
        const leafStore = {};
        for (const id of batchIds) {
          const o = ownedById.get(id);
          if (!o) continue;
          const t = resObj[id];
          const val = typeof t === 'string' && t.length > 0 ? t : null;
          if (val != null) {
            resolved.set(o.k, val);
            if ((invalidatedAt.get(o.k) ?? 0) <= startInvSeq) {
              leafStore[o.k] = val;
              invalidatedAt.delete(o.k);
            }
          }
          if (!settledOwned.has(o.k)) {
            settledOwned.add(o.k);
            inFlightExplain.delete(o.fKey);
            o.resolve(val);
          }
        }
        if (ep === cacheEpoch && Object.keys(leafStore).length) {
          await setCacheWithQuotaRetry(leafStore, ep);
        }
      };
      const runExplainBatch = async (batchIds, depth = 0) => {
        const payload = Object.fromEntries(batchIds.map((id) => [id, abs[id]]));
        try {
          const res = await callGemini(s, payload, WHY_SYSTEM(s.targetLang), {
            timeoutMs: 46000,
            deadlineMs,
            pool: explainPool,
            repairLatex: true,
          });
          await persistExplainLeaf(batchIds, res);
        } catch (err) {
          if (err?.isMaxTokens && batchIds.length > 1 && depth < 3 && deadlineMs - monoNow() > 12000) {
            const mid = Math.floor(batchIds.length / 2);
            await runExplainBatch(batchIds.slice(0, mid), depth + 1);
            await runExplainBatch(batchIds.slice(mid), depth + 1);
            return;
          }
          throw err;
        }
      };
      await runExplainBatch(readyIds);
    } catch (e) {
      ownedErr = e;
      for (const o of owned) {
        if (!settledOwned.has(o.k)) {
          settledOwned.add(o.k);
          inFlightExplain.delete(o.fKey);
          o.reject(e);
        }
      }
    } finally {
      for (const o of owned) {
        if (!settledOwned.has(o.k)) {
          settledOwned.add(o.k);
          inFlightExplain.delete(o.fKey);
          o.resolve(null);
        }
      }
      endSwKeepAlive();
    }
  }

  let firstErr = ownedErr;
  for (const [k, prom] of awaited) {
    try {
      const v = await awaitWithDeadline(prom, deadlineMs);
      if (v != null) resolved.set(k, v);
    } catch (e) {
      if (!firstErr) firstErr = e;
    }
  }
  if (!resolved.size && firstErr) throw firstErr;

  for (const i of missingIdx) {
    const v = resolved.get(keys[i]);
    if (v != null) out[i] = v;
  }
  return out;
}

const MAX_RPC_SOURCES = 64;
const MAX_RPC_SOURCE_CHARS = 48000;
const MAX_RPC_EXPLAIN_IDS = 40;
const MAX_RPC_ID_LEN = 64;
const ALLOWED_GEM_CMDS = new Set(['ping', 'zoom', 'attach']);
const ALLOWED_GEM_MIMES = new Set(['image/webp', 'image/png', 'image/jpeg']);

function parseStrictHttpsUrl(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    if (u.port !== '' && u.port !== '443') return null;
    return u;
  } catch {
    return null;
  }
}

function isMaTopUrl(raw) {
  const u = parseStrictHttpsUrl(raw);
  if (!u) return false;
  const host = u.hostname.toLowerCase();
  if (host === 'assets.mathacademy.com') return false;
  if (host !== 'mathacademy.com' && !host.endsWith('.mathacademy.com')) return false;
  const path = u.pathname.replace(/\/{2,}/g, '/');
  if (/^\/(?:api|img|graphics)(?:\/|$)/i.test(path)) return false;
  return true;
}

function isArxivTopUrl(raw) {
  const u = parseStrictHttpsUrl(raw);
  if (!u) return false;
  const host = u.hostname.toLowerCase();
  if (host === 'export.arxiv.org' || host === 'static.arxiv.org' || host === 'info.arxiv.org') return false;
  if (host !== 'arxiv.org' && !host.endsWith('.arxiv.org')) return false;
  const path = u.pathname.replace(/\/{2,}/g, '/');
  if (/^\/(?:pdf|src|ps|e-print)(?:\/|$)/i.test(path)) return false;
  return true;
}

function isGeminiAppFrameUrl(raw) {
  const u = parseStrictHttpsUrl(raw);
  if (!u) return false;
  if (u.hostname.toLowerCase() !== 'gemini.google.com') return false;
  const path = u.pathname.replace(/\/{2,}/g, '/');
  if (/^\/_\/auth(?:\/|$)/i.test(path)) return false;
  return true;
}

function validateSources(sources) {
  if (!Array.isArray(sources) || sources.length > MAX_RPC_SOURCES) return false;
  let total = 0;
  for (let i = 0; i < sources.length; i++) {
    if (typeof sources[i] !== 'string') return false;
    total += sources[i].length;
    if (total > MAX_RPC_SOURCE_CHARS) return false;
  }
  return true;
}

function validateIds(ids) {
  if (!Array.isArray(ids) || ids.length > MAX_RPC_EXPLAIN_IDS) return false;
  for (let i = 0; i < ids.length; i++) {
    if (typeof ids[i] !== 'string' || ids[i].length > MAX_RPC_ID_LEN) return false;
  }
  return true;
}

async function relayToGeminiFrame(tabId, payload) {
  const fid = await getGemFrameId(tabId);
  if (fid != null) {
    try {
      const res = await api.tabs.sendMessage(tabId, payload, { frameId: fid });
      if (res && typeof res === 'object') return res;
    } catch {}
    if (gemTabFrames.get(tabId) === fid) {
      gemTabFrames.delete(tabId);
      hydrateGemTabFrames().then(() => persistGemTabFrames());
    }
  }
  try {
    const res = await api.tabs.sendMessage(tabId, payload);
    return (res && typeof res === 'object') ? res : { ok: false, error: 'Фрейм Gemini не ответил' };
  } catch (e) {
    return { ok: false, error: redactSecrets(e?.message || e) };
  }
}

async function testGeminiKeyAndModel(rawKey, rawModel) {
  const eff = await getSettings();
  const apiKey = String(rawKey || eff.geminiKey || '').trim();
  if (!apiKey) return { ok: false, error: 'Ключ Gemini не задан' };
  if (apiKey.length < 12 || !/^[\x21-\x7E]+$/.test(apiKey)) {
    return { ok: false, error: 'Некорректный формат ключа (минимум 12 ASCII-символов без пробелов)' };
  }
  const cleanModel = String(rawModel || eff.geminiModel || 'gemini-4-helium').trim().replace(/^models\//i, '').trim();
  if (!/^[A-Za-z0-9._-]+$/.test(cleanModel)) {
    return { ok: false, error: 'Некорректное имя модели' };
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}`;
  try {
    const r = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(12000),
      headers: { 'x-goog-api-key': apiKey },
    });
    const text = await r.text();
    if (r.ok) return { ok: true, model: cleanModel };
    if (r.status === 401 || r.status === 403) {
      return { ok: false, status: r.status, error: `HTTP ${r.status}: неверный или заблокированный ключ Gemini` };
    }
    if (r.status === 404) {
      return { ok: false, status: 404, error: `HTTP 404: модель «${cleanModel}» не найдена` };
    }
    return { ok: false, status: r.status, error: `HTTP ${r.status}: ${redactSecrets(text, apiKey).slice(0, 180)}` };
  } catch (e) {
    return { ok: false, error: `Сетевая ошибка: ${redactSecrets(e?.message || e, apiKey)}` };
  }
}

function handle(msg, sender) {
  if (sender?.id !== api.runtime.id) {
    return Promise.resolve({ ok: false, error: 'Недопустимый отправитель' });
  }
  const extOrigin = api.runtime.getURL('');
  const senderUrl = typeof sender?.url === 'string' ? sender.url : '';
  const isExtPage = senderUrl.startsWith(extOrigin);
  const isTopFrame = sender?.frameId === 0;
  const isMaTopFrame = isTopFrame && isMaTopUrl(senderUrl);
  const isArxivTopFrame = isTopFrame && isArxivTopUrl(senderUrl);
  const isAllowedContentTopFrame = isMaTopFrame || isArxivTopFrame;
  const isGeminiSubframeOfMa = sender?.frameId > 0
    && isGeminiAppFrameUrl(senderUrl)
    && isMaTopUrl(sender?.tab?.url || '');

  if (msg?.type === 'gemFrameBoot') {
    if (isGeminiSubframeOfMa && sender?.tab?.id != null) {
      recordGemFrame(sender.tab.id, sender.frameId);
    }
    return Promise.resolve({ ok: true, isMaParent: isGeminiSubframeOfMa });
  }
  if (msg?.type === 'gemFrameReady') {
    if (!isGeminiSubframeOfMa || sender?.tab?.id == null) {
      return Promise.resolve({ ok: false, error: 'Недопустимый источник gemFrameReady' });
    }
    recordGemFrame(sender.tab.id, sender.frameId);
    Promise.resolve(api.tabs.sendMessage(sender.tab.id, { type: 'matGemPortalEvt', evt: 'ready' }, { frameId: 0 })).catch(() => {});
    return Promise.resolve({ ok: true });
  }
  if (msg?.type === 'gemFrameToggle') {
    if (!isGeminiSubframeOfMa || sender?.tab?.id == null) {
      return Promise.resolve({ ok: false, error: 'Недопустимый источник gemFrameToggle' });
    }
    Promise.resolve(api.tabs.sendMessage(sender.tab.id, { type: 'matGemPortalEvt', evt: 'toggle' }, { frameId: 0 })).catch(() => {});
    return Promise.resolve({ ok: true });
  }
  if (msg?.type === 'gemPortalCmd') {
    if (!isMaTopFrame || sender?.tab?.id == null) {
      return Promise.resolve({ ok: false, error: 'Недопустимый источник gemPortalCmd' });
    }
    const cmd = typeof msg.cmd === 'string' ? msg.cmd : '';
    if (!ALLOWED_GEM_CMDS.has(cmd)) {
      return Promise.resolve({ ok: false, error: 'Недопустимая команда gemPortalCmd' });
    }
    const rpc = { type: 'matGemFrameRpc', cmd };
    if (cmd === 'zoom') {
      const z = Number(msg.zoom);
      if (!Number.isFinite(z)) return Promise.resolve({ ok: false, error: 'Некорректный zoom' });
      rpc.zoom = Math.min(1.2, Math.max(0.55, z));
    } else if (cmd === 'attach') {
      if (typeof msg.dataUrl !== 'string' || !msg.dataUrl.startsWith('data:image/') || msg.dataUrl.length > 7 * 1024 * 1024) {
        return Promise.resolve({ ok: false, error: 'Некорректный dataUrl' });
      }
      if (typeof msg.mime !== 'string' || !ALLOWED_GEM_MIMES.has(msg.mime)) {
        return Promise.resolve({ ok: false, error: 'Недопустимый MIME' });
      }
      rpc.dataUrl = msg.dataUrl;
      rpc.mime = msg.mime;
      rpc.filename = typeof msg.filename === 'string' ? msg.filename.slice(0, 128) : 'mathacademy-task.webp';
      rpc.reqId = typeof msg.reqId === 'string' ? msg.reqId.slice(0, 64) : '';
    }
    return relayToGeminiFrame(sender.tab.id, rpc);
  }
  if (msg?.type === 'captureTab') {
    if (!isMaTopFrame) {
      return Promise.resolve({ ok: false, error: 'Недопустимый источник captureTab' });
    }
    const winId = sender?.tab?.windowId;
    if (winId == null || !sender?.tab?.active) return Promise.resolve({ ok: false, error: 'Вкладка не активна' });
    return api.tabs.captureVisibleTab(winId, { format: 'png' })
      .then((dataUrl) => ({ ok: true, dataUrl }), (e) => ({ ok: false, error: redactSecrets(e.message || e) }));
  }
  if (msg?.type === 'explain') {
    if (!isArxivTopFrame) return Promise.resolve({ ok: false, error: 'Недопустимый источник explain' });
    if (!validateIds(msg.ids)) return Promise.resolve({ ok: false, error: 'Некорректный список ids' });
    return explain(msg.ids, !!msg.cacheOnly).then((t) => ({ ok: true, t }), (e) => ({ ok: false, error: redactSecrets(e.message || e) }));
  }
  if (msg?.type === 'translate') {
    if (!isAllowedContentTopFrame) return Promise.resolve({ ok: false, error: 'Недопустимый источник translate' });
    if (!validateSources(msg.sources)) return Promise.resolve({ ok: false, error: 'Некорректный список sources' });
    return translate(msg.sources).then((t) => ({ ok: true, t }), (e) => ({ ok: false, error: redactSecrets(e.message || e) }));
  }
  if (msg?.type === 'cacheGet') {
    if (!isAllowedContentTopFrame) return Promise.resolve({ ok: false, error: 'Недопустимый источник cacheGet' });
    if (!validateSources(msg.sources)) return Promise.resolve({ ok: false, error: 'Некорректный список sources' });
    return (async () => {
      const s = await getSettings();
      const prefix = `t:gemini:${s.targetLang}:`;
      const keys = await Promise.all(msg.sources.map((src) => sha1(src).then((h) => prefix + h)));
      const cached = await api.storage.local.get(keys);
      return { ok: true, t: keys.map((k) => cached[k] || null) };
    })().catch((e) => ({ ok: false, error: redactSecrets(e.message || e) }));
  }
  if (msg?.type === 'settings') {
    if (!isExtPage) {
      return getSettings().then((s) => ({ targetLang: s.targetLang, autoTranslate: s.autoTranslate }));
    }
    return Promise.all([getSettings(), getRawSettings()]).then(([eff, raw]) => ({
      ...eff,
      storedGeminiKey: typeof raw.geminiKey === 'string' ? raw.geminiKey.trim() : '',
      hasLocalDefaultKey: !!String(DEFAULTS.geminiKey || '').trim(),
      localDefaultKeyHint: maskKeyHint(DEFAULTS.geminiKey),
      storedGeminiModel: typeof raw.geminiModel === 'string' ? raw.geminiModel.trim() : '',
    }));
  }
  if (msg?.type === 'testKey') {
    if (!isExtPage) return Promise.resolve({ ok: false, error: 'Недопустимый источник testKey' });
    return testGeminiKeyAndModel(msg.geminiKey, msg.geminiModel);
  }
  if (msg?.type === 'cacheStats') {
    if (!isExtPage) return Promise.resolve({ ok: false, error: 'Недопустимый источник cacheStats' });
    return (async () => {
      const allKeys = await getAllStorageKeys();
      const cacheKeys = allKeys.filter((k) => k.startsWith('t:') || k.startsWith('w2:'));
      let bytes = null;
      if (typeof api.storage?.local?.getBytesInUse === 'function') {
        try { bytes = await api.storage.local.getBytesInUse(null); } catch {}
      }
      return { ok: true, count: cacheKeys.length, bytes };
    })().catch((e) => ({ ok: false, error: redactSecrets(e.message || e) }));
  }
  if (msg?.type === 'clearCache') {
    if (!isExtPage) return Promise.resolve({ ok: false, error: 'Недопустимый источник clearCache' });
    cacheEpoch++;
    invalidatedAt.clear();
    lruOrder = [];
    lruLoadPromise = null;
    lruDirty = false;
    clearTimeout(lruSaveTimer);
    lruSaveTimer = 0;
    return (async () => {
      const allKeys = await getAllStorageKeys();
      const toRemove = allKeys.filter((k) => k.startsWith('t:') || k.startsWith('w2:'));
      const removeList = allKeys.includes(CACHE_LRU_KEY) ? toRemove.concat(CACHE_LRU_KEY) : toRemove;
      if (removeList.length) await api.storage.local.remove(removeList);
      return { ok: true, removed: toRemove.length };
    })().catch((e) => ({ ok: false, error: redactSecrets(e.message || e) }));
  }
  if (msg?.type === 'invalidate') {
    if (!isAllowedContentTopFrame) return Promise.resolve({ ok: false, error: 'Недопустимый источник invalidate' });
    if (!validateSources(msg.sources)) return Promise.resolve();
    return Promise.all([getSettings(), Promise.all(msg.sources.map(sha1))]).then(async ([s, hs]) => {
      const keys = [...new Set(hs.map((h) => `t:gemini:${s.targetLang}:${h}`))];
      for (const k of keys) markInvalidatedKey(k);
      const existing = await api.storage.local.get(keys);
      const presentKeys = Object.keys(existing);
      if (!presentKeys.length) return;
      const tok = Symbol('selfRemove');
      for (const k of presentKeys) {
        let toks = selfRemovingKeys.get(k);
        if (!toks) { toks = new Set(); selfRemovingKeys.set(k, toks); }
        toks.add(tok);
      }
      try {
        await api.storage.local.remove(presentKeys);
      } finally {
        setTimeout(() => {
          for (const k of presentKeys) {
            const toks = selfRemovingKeys.get(k);
            if (!toks) continue;
            toks.delete(tok);
            if (toks.size === 0) selfRemovingKeys.delete(k);
          }
        }, 5000);
      }
    });
  }
  if (msg?.type === 'openOptions') {
    if (!isExtPage && !isAllowedContentTopFrame) return Promise.resolve({ ok: false, error: 'Недопустимый источник openOptions' });
    return Promise.resolve()
      .then(() => api.runtime.openOptionsPage())
      .then(() => ({ ok: true }))
      .catch(() => api.tabs.create({ url: api.runtime.getURL('options.html') }).then(() => ({ ok: true })));
  }
}

// Chrome не принимает Promise из обработчика, поэтому отвечаем через sendResponse.
api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  try {
    const r = handle(msg, sender);
    if (r && typeof r.then === 'function') { r.then(sendResponse, (e) => sendResponse({ ok: false, error: redactSecrets(e?.message || e) })); return true; }
  } catch (e) {
    sendResponse({ ok: false, error: redactSecrets(e?.message || e) });
  }
});
