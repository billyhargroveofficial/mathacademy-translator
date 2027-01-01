'use strict';
(() => {
  if (window.__matLoaded) return;
  window.__matLoaded = true;
  const api = globalThis.browser ?? globalThis.chrome;
  if (!api?.runtime) return;

  const LAZY = /(^|\.)arxiv\.org$/.test(location.hostname);
  const IS_MA = /(^|\.)mathacademy\.com$/.test(location.hostname);
  if (IS_MA) document.documentElement.classList.add('mat-ma');
  // Всё, что переводить нельзя: формулы MathJax/KaTeX, редакторы ответа, код, картинки.
  const ATOMIC = [
    'mjx-container', '.mjpage', '.MathJax', '.MathJax_Preview', '.katex', 'svg', 'math', 'img', 'canvas',
    'script', 'style', 'code', 'pre', 'textarea', 'input', 'select', 'iframe',
    '.mq-editable-field', '.mq-math-mode', '[contenteditable=""]', '[contenteditable="true"]',
    '.ace_editor', '.notranslate', '#mat-badge', '#mat-err-pill', '[data-mat-toast]', '#mat-w-probe', '#mat-winter-scene', '#mat-winter-bg', '#mat-winter-fg',
    '#mat-cheat-ui', '#mat-calc-ui', '#mat-gem-ui', '[data-mat-cheat]', '[data-mat-draw]', '[data-mat-calc]', '[data-mat-gem]',
    // шапка сайта, меню курсов, лидерборд и диалоги целей — не учебный текст
    '#topBarContainer', '#leaderboardTableFrame', '#coursesMenu', '[class^="coursesMenu"]', '#xpGoalsDialog', '[class^="xpGoalsDialog"]',
    // платёжные/учётные PII-поля — никогда не отправляем в Gemini
    '[data-stripe]', '.StripeElement', '[class*="billing" i]', '[class*="invoice" i]', '[class*="payment" i]', '[class*="cardNumber" i]', '[autocomplete^="cc-"]', '[autocomplete*="password"]',
    ...(LAZY ? [
      '.ds-site-header', '.ds-site-footer', 'header.desktop_header', 'header.mobile_header',
      '.arxiv-html-header', '.arxiv-html-footer', '.ltx_page_footer', '.ltx_eqn_eqno',
      '.ltx_page_navbar', '.ltx_authors',
      '.ltx_bibliography', '.ltx_listing', '.ltx_verbatim', '.authors', '.dateline', '.extra-services', '.submission-history', '.metatable',
      '#abs-outer .header', '.modal', '.list-authors', '.arxiv-result .tags', '.mat-why', '.mat-why-btn', '.mat-ava',
      '.mat-art-head', '#infobox', '#mat-nav', '#mat-nav-btn', '#mat-toc-btn',
    ] : []),
  ].join(',');
  const PII_ROUTE_RE = /(?:^|\/)(?:billing|checkout|payments?|subscriptions?|invoices?|settings|account|profile|login|signin|signup|register|(?:reset|forgot|change)-password)(?:\/|$)/i;
  const ATOMIC_TAGS = new Set(['MJX-CONTAINER', 'SVG', 'MATH', 'IMG', 'CANVAS', 'SCRIPT', 'STYLE', 'CODE', 'PRE', 'TEXTAREA', 'INPUT', 'SELECT', 'IFRAME']);
  const isAtomicEl = (el) => ATOMIC_TAGS.has((el.tagName || '').toUpperCase()) || el.matches(ATOMIC);
  const IGNORE_MUT = '#mat-badge, #mat-err-pill, [data-mat-toast], #mat-w-probe, #mat-toc-btn, [data-mat-draw], [data-mat-cheat], [data-mat-calc], [data-mat-gem], #mat-calc-ui, #mat-gem-ui, #mat-winter-scene, #mat-winter-bg, #mat-winter-fg, .mq-editable-field, .mq-math-mode, .mq-cursor, mjx-container, .MathJax, .c582 svg';
  const TIMER_SEL = '#buttonBar, #timer, [id*="timer" i], [class*="timer" i], [id*="countdown" i], [class*="countdown" i]';
  const isTimerFirewallNode = (el) => !!(el && el.closest?.(TIMER_SEL) && !el.closest?.('#buttons'));
  const isTimedQuiz = () =>
    !!document.getElementById('buttonBar')
    || !!document.getElementById('questions')
    || /(?:^|\/)(?:quizzes|exams|diagnostics|tests|assessments)\b/i.test(location.pathname);
  const FATAL_AUTH_RE = /\b(401|403)\b|API key|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT|Нет ключа|Некорректный ключ/i;
  const ACTIVE_Q_SEL = '.questionWidget, #questions .question, table.choicesTable';
  const EXPLAN_SEL = '[class*="explanation" i], [class*="solution" i]';
  const BATCH_UNITS = 35, BATCH_CHARS = 5500, VIEW_UNITS = 24, VIEW_CHARS = 3800, FIRST_VIEW_UNITS = 22, FIRST_VIEW_CHARS = 3600, CONCURRENCY = 2;
  const NET_FAIL_DECAY_MS = 60000;
  let didFirstBatch = false;
  let didRawTexSettle = false;
  let rawTexSettleTimer = 0;
  let netFailRetryTimer = 0;
  let activePointerTarget = null;
  const deferredApplies = new Map();
  let deferredFlushTid = 0;
  addEventListener('pointerdown', (e) => {
    if (deferredFlushTid) { clearTimeout(deferredFlushTid); deferredFlushTid = 0; }
    activePointerTarget = e.target || null;
  }, { capture: true, passive: true });
  function runDeferredAppliesNow() {
    if (!deferredApplies.size) return;
    const list = Array.from(deferredApplies.values());
    deferredApplies.clear();
    if (!enabled) return;
    applyBatch(list);
  }
  function flushDeferredApplies(sync = false) {
    if (deferredFlushTid) { clearTimeout(deferredFlushTid); deferredFlushTid = 0; }
    if (sync) {
      activePointerTarget = null;
      runDeferredAppliesNow();
      return;
    }
    if (activePointerTarget === null && !deferredApplies.size) return;
    deferredFlushTid = setTimeout(() => {
      deferredFlushTid = 0;
      activePointerTarget = null;
      runDeferredAppliesNow();
    }, 80);
  }
  addEventListener('pointerup', () => flushDeferredApplies(false), { capture: true, passive: true });
  addEventListener('pointercancel', () => flushDeferredApplies(false), { capture: true, passive: true });
  addEventListener('blur', () => flushDeferredApplies(true), { passive: true });
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushDeferredApplies(true); });

  let done = new WeakMap();   // unit -> {src, tr, nodes, groups, atomicSet, orig, origKids, text}
  let pending = new WeakSet();
  const loadTimers = new WeakMap();
  let fails = new WeakMap();  // unit -> {src, count}: сколько раз модель потеряла формулы
  let netFails = new WeakMap();  // unit -> {src, count}: сколько раз запрос перевода упал (сеть, таймаут, API)
  let rawTexTimer = 0;
  let rawTexTries = new WeakMap();
  const all = new Set();

  function getFailCount(map, u, src, decayMs = 0) {
    const rec = map.get(u);
    if (!rec || rec.src !== src) return 0;
    if (decayMs > 0 && rec.ts && (Date.now() - rec.ts) >= decayMs) {
      map.delete(u);
      return 0;
    }
    return rec.count;
  }
  function bumpFailCount(map, u, src, decayMs = 0) {
    const now = Date.now();
    const rec = map.get(u);
    const expired = !rec || rec.src !== src || (decayMs > 0 && rec.ts && (now - rec.ts) >= decayMs);
    const count = (expired ? 0 : rec.count) + 1;
    map.set(u, { src, count, ts: now });
    return count;
  }
  let targetLang = (() => { try { return localStorage.getItem('mat-lang') || 'русский'; } catch { return 'русский'; } })();
  let enabled = (() => { try { return localStorage.getItem('mat-auto') !== '0'; } catch { return true; } })();
  let trCache = new Map();    // src -> перевод, чтобы мгновенно вернуть его, если страница перерисовала текст
  const inFlightSrcs = new Map(); // canonSrc -> Promise<string|null> (клиентская дедупликация параллельных RPC)
  let generation = 0, inFlight = 0, errors = 0, lastError = '', mutating = false;
  let retryAfter = 0, retryTimer = 0, retryAfterSetAt = 0, retryAfterIsRateLimit = false;
  let errPill = null, errPillDismissedFor = '', errPillCountdownTid = 0;

  const MAX_TR_CACHE = window.__matAndroidInk ? 1200 : 400;
  const SESS_CACHE_LIMIT = window.__matAndroidInk ? 600 : 400;
  const SESS_KEY = () => `mat-hot-g:${targetLang}`;
  function putTrCache(src, tr) {
    if (trCache.has(src)) trCache.delete(src);
    trCache.set(src, tr);
    if (trCache.size > MAX_TR_CACHE) {
      const first = trCache.keys().next().value;
      if (first !== undefined) trCache.delete(first);
    }
  }
  function loadSessionCache() {
    try {
      const arr = JSON.parse(sessionStorage.getItem(SESS_KEY()) || '[]');
      if (Array.isArray(arr)) trCache = new Map(arr.slice(-SESS_CACHE_LIMIT));
    } catch {}
  }
  let sessTimer = 0;
  function saveSessionCache() {
    clearTimeout(sessTimer);
    sessTimer = setTimeout(() => {
      try {
        sessionStorage.setItem(SESS_KEY(), JSON.stringify(Array.from(trCache.entries()).slice(-SESS_CACHE_LIMIT)));
      } catch {}
    }, 350);
  }
  loadSessionCache();

  function getDisplay(el, cache) {
    if (cache) {
      let d = cache.get(el);
      if (d !== undefined) return d;
      d = getComputedStyle(el).display;
      cache.set(el, d);
      return d;
    }
    return getComputedStyle(el).display;
  }
  const isBlockDisplay = (el, d) =>
    (d !== 'inline' && d !== 'contents' && d !== 'none') || el.tagName === 'TD' || el.tagName === 'LI';
  const isBlock = (el) => isBlockDisplay(el, getComputedStyle(el).display);
  const hasWords = (s) => /[A-Za-z]{2,}/.test(s);
  const LATEX_BLOCK_RE = /\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|(?<!\\)\$(?!\s|\$)(?:\\.|[^$\\\n])+?(?<!\\)(?<![\s(–—])\$(?!\d)|\\begin\{[^}]+\}[\s\S]*?\\end\{[^}]+\}/g;
  const stripLatexProse = (s) => s.replace(LATEX_BLOCK_RE, ' ').replace(/\\[A-Za-z]+/g, ' ');
  const MATH_OR_UNIT_LATIN = /\b(?:sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|log|ln|exp|lim|det|dim|ker|mod|min|max|sup|inf|gcd|lcm|arg|deg|rad|dx|dy|dz|dt|XP|OK|PDF|API|URL|HTML|CSS|JS|AM|PM|ms|px|KB|MB|GB|LaTeX|MathJax|arXiv|MathAcademy)\b/gi;
  const MATH_EXPR_FN = /\b(?:sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|log|ln|exp|lim|det|gcd|lcm|dx|dy|dz|dt)\b/gi;
  function isAlreadyRussian(plain) {
    if (!/^(ru|рус)/i.test(targetLang)) return false;
    if (/\b\d+\s*(?:min(?:ute)?s?|sec(?:ond)?s?|hrs?|hours?)\b|(?:^|:\s*)<\s*1\s*min(?:ute)?\b/i.test(plain)) return false;
    const cyr = (plain.match(/[А-Яа-яЁё]/g) || []).length;
    if (cyr < 3) return false;
    const remLatin = (plain.replace(MATH_OR_UNIT_LATIN, ' ').match(/[A-Za-z]{2,}/g) || []).join('').length;
    return remLatin === 0 || (cyr >= 6 && remLatin < cyr * 0.25);
  }
  const isSkipPureToken = (plain) => {
    const s = plain.replace(/[\u00A0\u200B-\u200D\u2060\uFEFF]/g, ' ').trim();
    if (!s) return true;
    if (/^(?:[+\-−≈~≤≥<>]?\s*\d[\d,.\s/:–-]*\s*)?(?:XP|pts?|%|°|rad|deg|ms|s|m|h|px|em|rem|KB|MB|GB|Hz|kHz|MHz|cm|mm|km|kg|mg|mL|AM|PM|UTC|GMT|EST|EDT|PST|PDT)$/i.test(s)) return true;
    if (/^\d+(?:st|nd|rd|th)$/i.test(s)) return true;
    if (/^\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM|UTC|GMT|EST|EDT|PST|PDT)?$/i.test(s)) return true;
    if (/^(?:II|III|IV|VI|VII|VIII|IX|XI|XII)$/.test(s)) return true;
    if (/^[△∠⊥∥]+[A-Z]{2,4}(?:\s*=\s*[\d.°]+)?$/.test(s)) return true;
    if (/^v?\d+(?:\.\d+){1,3}(?:-[A-Za-z0-9.]+)?$/i.test(s)) return true;
    if (/^(?:https?:\/\/\S+|www\.\S+|[^\s@]+@[^\s@]+\.[^\s@]+|arXiv:\d{4}\.\d{4,5}(?:v\d+)?)$/i.test(s)) return true;
    if (
      !/\b(?:secs?|mins?)\s*$/i.test(s) &&
      /^[\s\d+\-−*/^_=<>≤≥≈≠±·×÷()[\]{}.,:;!?|°πθφλμαβγ∆△∠∞A-Za-z]+$/.test(s) &&
      /[(\d=+\-−*/^_πθ∞]|(?:^|[^A-Za-z])d[a-z]\s*\/\s*d[a-z]/i.test(s) &&
      !hasWords(s.replace(MATH_EXPR_FN, ' '))
    ) return true;
    return false;
  };
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const RAW_TEX = /\$\$[\s\S]*?\$\$|\\\(|\\\[|\\begin\{[^}]+\}|(?<!\\)\$(?!\s|\$)(?:\\.|[^$\\\n])+?(?<!\\)(?<![\s(–—])\$(?!\d)/;

  // Проверка наличия переводимых слов СТРОГО вне ATOMIC-потомков (убирает гонку с colors.js <svg><title>)
  function hasNonAtomicWords(el, displayCache, wordsCache) {
    if (wordsCache) {
      const cached = wordsCache.get(el);
      if (cached !== undefined) return cached;
    }
    let res = false;
    for (const n of el.childNodes) {
      if (n.nodeType === 3) {
        if (hasWords(n.data)) { res = true; break; }
        continue;
      }
      if (n.nodeType !== 1) continue;
      const d = getDisplay(n, displayCache);
      if (d === 'none' || isBlockDisplay(n, d) || isAtomicEl(n)) continue;
      if (hasNonAtomicWords(n, displayCache, wordsCache)) { res = true; break; }
    }
    if (wordsCache) wordsCache.set(el, res);
    return res;
  }

  function isMathSvgEl(svg) {
    if (!svg || svg.nodeType !== 1 || (svg.tagName || '').toUpperCase() !== 'SVG') return false;
    if (svg.hasAttribute('data-mat-tex')) return true;
    if ((svg.getAttribute('aria-labelledby') || '').startsWith('MathJax')) return true;
    if (svg.closest?.('mjx-container, .MathJax, .MathJax_SVG, .mjpage, .c582, .katex')) return true;
    if (svg.querySelector?.('[data-mml-node]')) return true;
    const uses = svg.querySelectorAll?.('use');
    if (uses && uses.length) {
      for (const u of uses) {
        const href = u.getAttribute('href') || u.getAttribute('xlink:href') || '';
        if (/(?:MJMAIN|MJMATH|MJX)/i.test(href)) return true;
      }
    }
    return false;
  }

  function isSemanticBoundaryNode(el, displayCache = null) {
    if (!el || el.nodeType !== 1) return false;
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || el.hidden || el.style?.display === 'none' || getDisplay(el, displayCache) === 'none') return false;
    if (tag === 'MJX-CONTAINER' || tag === 'MATH' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return true;
    if (
      el.classList && (
        el.classList.contains('MathJax') ||
        el.classList.contains('MathJax_SVG') ||
        el.classList.contains('katex') ||
        el.classList.contains('mjpage') ||
        el.classList.contains('c582') ||
        el.classList.contains('mq-editable-field') ||
        el.classList.contains('mq-math-mode')
      )
    ) return true;
    if (el.hasAttribute('data-mat-tex')) return true;
    if (tag === 'SVG' && isMathSvgEl(el)) return true;
    if (el.querySelector?.('mjx-container, math, .MathJax, .MathJax_SVG, .katex, .c582, svg[data-mat-tex], svg[aria-labelledby^="MathJax"], svg [data-mml-node]')) return true;
    const svgs = el.querySelectorAll?.('svg');
    if (svgs && svgs.length) {
      for (const s of svgs) if (isMathSvgEl(s)) return true;
    }
    // Inline formula or number-bearing span (e.g. "30°", "x = 2") must stay in canonSrc for Russian grammar agreement!
    if (tag !== 'BR' && tag !== 'HR' && tag !== 'SVG' && tag !== 'IMG' && (el.textContent || '').trim().length > 0) return true;
    return false;
  }

  // Канонизация ключа кэша: нормализация пробелов, итеративное снятие декоративных внешних <x> и обёрток <gK>, перенумерация с 0
  function canonicalizeSrc(rawSrc, nodes = null, displayCache = null) {
    let s = rawSrc
      .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const wraps = [];
    let m;
    let changed = true;
    while (changed) {
      changed = false;
      if ((m = /^(<x i="(\d+)"><\/x>\s*)/.exec(s))) {
        const idx = +m[2];
        if (!(nodes && nodes[idx] && isSemanticBoundaryNode(nodes[idx], displayCache))) {
          wraps.push({ kind: 'pre', val: m[1] });
          s = s.slice(m[1].length);
          changed = true;
          continue;
        }
      }
      if ((m = /(\s*<x i="(\d+)"><\/x>)$/.exec(s))) {
        const idx = +m[2];
        if (!(nodes && nodes[idx] && isSemanticBoundaryNode(nodes[idx], displayCache))) {
          wraps.push({ kind: 'suf', val: m[1] });
          s = s.slice(0, s.length - m[1].length);
          changed = true;
          continue;
        }
      }
      if ((m = /^<g(\d+)>([\s\S]*)<\/g\1>$/.exec(s))) {
        const idx = m[1];
        const inner = m[2];
        const trimmed = inner.trim();
        // Убеждаемся, что тег <gN> не закрывается раньше конца строки и не пустой
        if (trimmed && !inner.includes(`</g${idx}>`)) {
          const start = inner.indexOf(trimmed);
          wraps.push({
            kind: 'grp',
            val: idx,
            lead: inner.slice(0, start),
            trail: inner.slice(start + trimmed.length),
          });
          s = trimmed;
          changed = true;
          continue;
        }
      }
    }
    const origToCanon = new Map();
    const canonToOrig = [];
    const mapIdx = (orig) => {
      let c = origToCanon.get(orig);
      if (c === undefined) {
        c = canonToOrig.length;
        origToCanon.set(orig, c);
        canonToOrig.push(orig);
      }
      return c;
    };
    const canonSrc = s.replace(/<x i="(\d+)"><\/x>|<(\/?)g(\d+)>/g, (_, xi, slash, gi) => {
      if (xi !== undefined) return `<x i="${mapIdx(xi)}"></x>`;
      return `<${slash || ''}g${mapIdx(gi)}>`;
    }).trim();
    return { canonSrc, wraps, canonToOrig };
  }

  function uncanonicalizeTr(canonTr, meta) {
    if (!meta) return canonTr;
    const { wraps, canonToOrig } = meta;
    let body = String(canonTr).trim();
    if (canonToOrig.length) {
      body = body.replace(
        /<x\s+i\s*=\s*["']?(\d+)["']?\s*\/?>(?:\s*<\/\s*x\s*>)?|<\s*(\/?)\s*g(\d+)\s*>/gi,
        (full, xi, slash, gi) => {
          if (xi !== undefined) {
            const orig = canonToOrig[+xi];
            return orig !== undefined ? `<x i="${orig}"></x>` : full;
          }
          const orig = canonToOrig[+gi];
          return orig !== undefined ? `<${slash || ''}g${orig}>` : full;
        }
      );
    }
    for (let i = wraps.length - 1; i >= 0; i--) {
      const w = wraps[i];
      if (w.kind === 'pre') body = w.val + body;
      else if (w.kind === 'suf') body = body + w.val;
      else if (w.kind === 'grp') body = `<g${w.val}>${w.lead}${body}${w.trail}</g${w.val}>`;
    }
    return body;
  }

  function blockOf(node, displayCache, blockCache) {
    const p = node.parentElement;
    if (!p || p === document.body) return null;
    if (blockCache && blockCache.has(p)) return blockCache.get(p);
    let res = null;
    for (let el = p; el && el !== document.body; el = el.parentElement) {
      const d = getDisplay(el, displayCache);
      if (d === 'none') { res = null; break; } // не выпрыгиваем вверх на контейнер-родитель
      if (isBlockDisplay(el, d)) { res = el; break; }
    }
    if (blockCache) blockCache.set(p, res);
    return res;
  }

  function ownText(unit, atomicSet, displayCache = null) {
    let s = '';
    const walk = (parent) => {
      for (const n of parent.childNodes) {
        if (n.nodeType === 3) { s += n.data; continue; }
        if (n.nodeType !== 1 || n.tagName === 'BR' || (atomicSet && atomicSet.has(n)) || isAtomicEl(n)) continue;
        const d = getDisplay(n, displayCache);
        if (d === 'none' || isBlockDisplay(n, d)) continue;
        walk(n);
      }
    };
    walk(unit);
    return s;
  }

  // Превращает блок в строку с метками: <x i="N"></x> — формула/виджет, <gN>…</gN> — strong/em/a.
  function serialize(unit, displayCache = null, wordsCache = null) {
    const nodes = [];
    const top = new Set();
    const groups = new Set();
    const walk = (parent) => {
      let s = '';
      for (const n of parent.childNodes) {
        if (n.nodeType === 3) { s += esc(n.data); continue; }
        if (n.nodeType !== 1) continue;
        const i = nodes.push(n) - 1;
        if (parent === unit) top.add(i);
        const d = getDisplay(n, displayCache);
        if (d === 'none' || isBlockDisplay(n, d) || isAtomicEl(n) || !hasNonAtomicWords(n, displayCache, wordsCache)) s += `<x i="${i}"></x>`;
        else { groups.add(i); s += `<g${i}>${walk(n)}</g${i}>`; }
      }
      return s;
    };
    const src = walk(unit).replace(/\s+/g, ' ').trim();
    nodes.top = top;
    nodes.groups = groups;
    return { src, nodes };
  }

  function isDirectActiveEdit(u) {
    const active = document.activeElement;
    if (!active || !u.contains(active)) return false;
    // Фокус внутри ATOMIC-потомка (MathQuill / <input> в вопросе с пропусками) не должен блокировать перевод текста вопроса
    if (active !== u && active.closest(ATOMIC)) return false;
    return true;
  }

  function hasRevealedAtomicWords(u, d, displayCache, wordsCache) {
    if (!d?.atomicSet?.size) return false;
    for (const n of d.atomicSet) {
      if (!n || n.nodeType !== 1 || !u.contains(n) || isAtomicEl(n)) continue;
      const disp = getDisplay(n, displayCache);
      if (disp === 'none' || isBlockDisplay(n, disp)) continue;
      if (hasNonAtomicWords(n, displayCache, wordsCache)) return true;
    }
    return false;
  }

  function collect(root, { includeRawTex = false } = {}) {
    if (IS_MA && PII_ROUTE_RE.test(location.pathname)) {
      const empty = [];
      empty.rawTexUnits = [];
      empty.hadRawTex = false;
      return empty;
    }
    const units = new Set();
    const displayCache = new Map();
    const blockCache = new Map();
    const wordsCache = new Map();
    if (root !== document.body && root.nodeType === 1) {
      if (root.hidden || isAtomicEl(root) || root.style?.display === 'none' || root.closest(ATOMIC) || getDisplay(root, displayCache) === 'none') {
        const empty = [];
        empty.rawTexUnits = [];
        empty.hadRawTex = false;
        return empty;
      }
    }
    const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        if (n.nodeType === 1) {
          if (n.hidden || isAtomicEl(n) || n.style?.display === 'none' || getDisplay(n, displayCache) === 'none') {
            return NodeFilter.FILTER_REJECT; // раннее отсечение скрытых шагов/вопросов и ATOMIC-поддеревьев
          }
          return NodeFilter.FILTER_SKIP;
        }
        return hasWords(n.data) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    const toRestoreBeforeSerialize = [];
    for (let t; (t = w.nextNode()); ) {
      const p = t.parentElement;
      if (!p) continue;
      const u = blockOf(t, displayCache, blockCache);
      if (!u || units.has(u) || pending.has(u)) continue;
      if (LAZY && !near(u)) continue;
      const d = done.get(u);
      if (d && ownText(u, d.atomicSet, displayCache) === d.text) {
        if (!hasRevealedAtomicWords(u, d, displayCache, wordsCache)) continue;   // уже переведено нами
        if (isDirectActiveEdit(u)) {
          clearLoading(u);
          continue;
        }
        toRestoreBeforeSerialize.push(u);
      } else if (isDirectActiveEdit(u)) {
        clearLoading(u);
        continue;
      }
      units.add(u);
    }
    if (toRestoreBeforeSerialize.length) {
      const prevActive = document.activeElement;
      const restoreFocus = prevActive && toRestoreBeforeSerialize.some((u) => prevActive !== u && u.contains(prevActive));
      let selStart = null, selEnd = null;
      if (restoreFocus && (prevActive.tagName === 'INPUT' || prevActive.tagName === 'TEXTAREA')) {
        try { selStart = prevActive.selectionStart; selEnd = prevActive.selectionEnd; } catch {}
      }
      withMutating(() => {
        for (const u of toRestoreBeforeSerialize) {
          showOriginal(u, true);
          done.delete(u);
          all.delete(u);
        }
        if (restoreFocus && prevActive.isConnected && document.activeElement !== prevActive) {
          try {
            prevActive.focus({ preventScroll: true });
            if (selStart != null && selEnd != null) prevActive.setSelectionRange(selStart, selEnd);
          } catch {}
        }
      });
      wordsCache.clear();
    }
    const out = [];
    const rawTexUnits = [];
    let minNetCooldown = Infinity;
    for (const u of units) {
      const { src, nodes } = serialize(u, displayCache, wordsCache);
      const canon = canonicalizeSrc(src, nodes, displayCache);
      const plain = canon.canonSrc.replace(/<[^>]+>/g, '').replace(/&(?:nbsp|amp|lt|gt|quot|#\d+);/gi, ' ');
      const proseOnly = stripLatexProse(plain);
      if (!hasWords(proseOnly) || isSkipPureToken(proseOnly) || isAlreadyRussian(proseOnly)) continue;
      if (getFailCount(fails, u, src) >= 3) continue;
      if (getFailCount(netFails, u, src, NET_FAIL_DECAY_MS) >= 4) {
        const rec = netFails.get(u);
        if (rec?.ts) {
          const rem = Math.max(500, NET_FAIL_DECAY_MS - (Date.now() - rec.ts) + 100);
          if (rem < minNetCooldown) minNetCooldown = rem;
        }
        continue;
      }
      const rawTex = RAW_TEX.test(plain);
      if (rawTex && !includeRawTex && getFailCount(rawTexTries, u, src) < 5) { rawTexUnits.push({ u, src }); continue; }
      const timerOnly = isTimerFirewallNode(u);
      if (timerOnly && !localFastTranslate(canon.canonSrc)) continue;
      out.push({ u, src, canonSrc: canon.canonSrc, canon, nodes, rawTex, timerOnly });
    }
    if (Number.isFinite(minNetCooldown) && !netFailRetryTimer && enabled) {
      netFailRetryTimer = setTimeout(() => {
        netFailRetryTimer = 0;
        if (enabled && navigator.onLine !== false) schedule(0);
      }, minNetCooldown);
    }
    out.rawTexUnits = rawTexUnits;
    out.hadRawTex = rawTexUnits.length > 0;
    return out;
  }

  const PUNCT_HEX = new Set(['2C', '2E', '3B', '3A']); // , . ; :
  const cleanTexTail = (raw) => String(raw || '')
    .replace(/\\text\s*\{\s*([,.;:])\s*\}/g, '$1')
    .replace(/(?:\\[,;:! ]|\\q?quad|\s|\$|\\\)|\\\]|\})+$/g, '');
  const cleanTexHead = (raw) => String(raw || '')
    .replace(/\\text\s*\{\s*([,.;:])\s*\}/g, '$1')
    .replace(/^(?:\\[,;:! ]|\\q?quad|\s|\$|\\\(|\\\[|\{)+/g, '');

  function isMathLeafEl(el) {
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'SVG' || tag === 'MJX-CONTAINER' || tag === 'MATH') return true;
    if (el.hasAttribute?.('data-mat-tex')) return true;
    return !!(el.classList && (
      el.classList.contains('MathJax') ||
      el.classList.contains('MathJax_SVG') ||
      el.classList.contains('mjpage') ||
      el.classList.contains('katex') ||
      el.classList.contains('c582')
    ));
  }

  function findEdgeVisibleNode(root, fromEnd, displayCache) {
    const kids = root.childNodes;
    const step = fromEnd ? -1 : 1;
    for (let i = fromEnd ? kids.length - 1 : 0; i >= 0 && i < kids.length; i += step) {
      const c = kids[i];
      if (c.nodeType === 3) {
        const t = c.data.trim();
        if (t) return { type: 'text', text: t };
        continue;
      }
      if (c.nodeType !== 1) continue;
      const tag = (c.tagName || '').toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'BR' || c.hidden || c.style?.display === 'none') continue;
      if (c.isConnected && getDisplay(c, displayCache) === 'none') continue;
      if (isMathLeafEl(c)) return { type: 'el', el: c };
      const nested = findEdgeVisibleNode(c, fromEnd, displayCache);
      if (nested) return nested;
    }
    return null;
  }

  function checkEdgePunct(n, fromEnd, displayCache = null) {
    if (!n || n.nodeType !== 1) return false;
    const tag = (n.tagName || '').toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || n.hidden || n.style?.display === 'none') return false;
    if (n.isConnected && getDisplay(n, displayCache) === 'none') return false;

    let targetEl = n;
    if (!isMathLeafEl(n)) {
      const edge = findEdgeVisibleNode(n, fromEnd, displayCache);
      if (!edge) return false;
      if (edge.type === 'text') {
        const t = edge.text;
        if (fromEnd) {
          if (/(?:\.{2,}|…)$/.test(t)) return false;
          return /[,.;:]$/.test(t);
        }
        if (/^(?:\.{2,}|…)/.test(t)) return false;
        return /^[,.;:]/.test(t);
      }
      targetEl = edge.el;
    }

    const tTag = (targetEl.tagName || '').toUpperCase();
    if (tTag === 'SVG' && !isMathSvgEl(targetEl)) return false;

    // LaTeXML <math>: prefer alttext / application/x-tex annotation over speech textContent
    let rawTxt = '';
    const mathEl = tTag === 'MATH' ? targetEl : targetEl.querySelector?.('math');
    if (mathEl) {
      rawTxt = (
        mathEl.getAttribute('alttext')
        || mathEl.querySelector?.('annotation[encoding="application/x-tex"]')?.textContent
        || ''
      ).trim();
    }
    if (!rawTxt) {
      const tex = (targetEl.getAttribute?.('data-mat-tex') ?? targetEl.querySelector?.('[data-mat-tex]')?.getAttribute('data-mat-tex') ?? '').trim();
      const svgEl = tTag === 'SVG' ? targetEl : targetEl.querySelector?.('svg');
      const titleTxt = svgEl && isMathSvgEl(svgEl) ? (svgEl.querySelector?.('title')?.textContent || '').trim() : '';
      rawTxt = titleTxt || tex || (tTag !== 'SVG' ? (targetEl.textContent ?? '').trim() : '');
    }
    if (rawTxt) {
      const cleaned = fromEnd ? cleanTexTail(rawTxt) : cleanTexHead(rawTxt);
      if (fromEnd) {
        if (/(?:\.{2,}|…|\\[lcvd]?dots\s*)$/.test(cleaned)) return false;
        if (/[,.;:]$/.test(cleaned)) return true;
      } else {
        if (/^(?:\.{2,}|…|\\[lcvd]?dots\b)/.test(cleaned)) return false;
        if (/^[,.;:]/.test(cleaned)) return true;
      }
    }

    // MathJax v3 SVG: [data-c="2C"|"2E"|"3B"|"3A"]
    const dc = targetEl.querySelectorAll?.('[data-c]');
    if (dc && dc.length) {
      const idx = fromEnd ? dc.length - 1 : 0;
      const adj = fromEnd ? dc.length - 2 : 1;
      const code = (dc[idx].getAttribute('data-c') || '').toUpperCase();
      if (code === '2E' && dc[adj] && (dc[adj].getAttribute('data-c') || '').toUpperCase() === '2E') return false;
      if (PUNCT_HEX.has(code)) return true;
    }

    // MathJax v2 SVG: <use href="#E1-MJMAIN-2C">
    const uses = targetEl.querySelectorAll?.('use');
    if (uses && uses.length) {
      const idx = fromEnd ? uses.length - 1 : 0;
      const adj = fromEnd ? uses.length - 2 : 1;
      const href = uses[idx].getAttribute('href') || uses[idx].getAttribute('xlink:href') || '';
      if (/-2E$/i.test(href) && uses[adj]) {
        const adjHref = uses[adj].getAttribute('href') || uses[adj].getAttribute('xlink:href') || '';
        if (/-2E$/i.test(adjHref)) return false;
      }
      if (/-(2C|2E|3B|3A)$/i.test(href)) return true;
    }

    // MathJax v3 CHTML: <mjx-c class="mjx-c2C|2E|3B|3A">
    const chtml = targetEl.querySelectorAll?.('mjx-c');
    if (chtml && chtml.length) {
      const idx = fromEnd ? chtml.length - 1 : 0;
      const adj = fromEnd ? chtml.length - 2 : 1;
      const cls = chtml[idx].className || '';
      const m = /\bmjx-c(2C|2E|3B|3A)\b/i.exec(cls);
      if (m) {
        if (m[1].toUpperCase() === '2E' && chtml[adj] && /\bmjx-c2E\b/i.test(chtml[adj].className || '')) return false;
        return true;
      }
    }
    return false;
  }

  const endsWithPunct = (n, displayCache = null) => checkEdgePunct(n, true, displayCache);
  const startsWithPunct = (n, displayCache = null) => checkEdgePunct(n, false, displayCache);

  function normalizeTagSpacing(tr, origSrc = '') {
    let norm = String(tr)
      .replace(/<x\s+i\s*=\s*["']?(\d+)["']?\s*\/?>(?:\s*<\/\s*x\s*>)?/gi, '<x i="$1"></x>')
      .replace(/<\s*(\/?)\s*g(\d+)\s*>/gi, '<$1g$2>')
      .replace(/[ \t\r\n]*[\u00A0\u202F\u2009][ \t\r\n]*/g, ' ')
      .replace(/[ \t\r\n]+/g, ' ')
      .replace(/([(\[{«“])\s+(?=(?:<g\d+>)*<x i="\d+">|<(?:g\d+)>)/g, '$1')
      .replace(/([(\[{«“](?:<g\d+>)+)\s+/g, '$1')
      .replace(/(<\/(?:x|g\d+)>[)\]}»”]*)\s+((?!\.\.)[,.;:?!)\]}»”]|-(?:й|я|е|го|му|м|х|ю|ой|ей|ом|ем|ых|их|мерн[А-Яа-яЁё]*)(?![А-Яа-яЁёA-Za-z0-9_])|[%°])/gi, '$1$2')
      .replace(/(<\/(?:x|g\d+)>)\s+([)\]}»”])/g, '$1$2')
      .replace(/\s+((?:<\/g\d+>)+(?=(?!\.\.)[)\]}»”,.;:?!]))/g, '$1')
      .replace(/([^\s(\[{«“])\s+([,;?!)\]}»”])(?=\s|$|[)\]}»”.,;:?!])/g, '$1$2')
      .replace(/([А-Яа-яЁёA-Za-z0-9)\]}»”])\s+([.:])(?!\.)(?=\s|$|[)\]}»”,;?!])/g, '$1$2');

    if (origSrc) {
      const spBefore = new Set();
      const spAfter = new Set();
      for (const m of origSrc.matchAll(/\s<x i="(\d+)"><\/x>/g)) spBefore.add(m[1]);
      for (const m of origSrc.matchAll(/<x i="(\d+)"><\/x>\s/g)) spAfter.add(m[1]);
      if (spBefore.size) {
        norm = norm.replace(/([А-Яа-яЁёA-Za-z0-9)\]}»”%°.,;:!?])(<x i="(\d+)"><\/x>)/g, (f, ch, tag, k) =>
          spBefore.has(k) ? `${ch} ${tag}` : f
        );
      }
      if (spAfter.size) {
        norm = norm.replace(/(<x i="(\d+)"><\/x>)([А-Яа-яЁёA-Za-z0-9(\[{«“])/g, (f, tag, k, ch) =>
          spAfter.has(k) ? `${tag} ${ch}` : f
        );
      }
      if (origSrc.includes('></x><x i="')) {
        const adj = new Set();
        for (const m of origSrc.matchAll(/<x i="(\d+)"><\/x>(?=<x i="(\d+)"><\/x>)/g)) {
          adj.add(`${m[1]}:${m[2]}`);
        }
        if (adj.size) {
          norm = norm.replace(/(<x i="(\d+)"><\/x>)\s+(?=<x i="(\d+)"><\/x>)/g, (full, left, a, b) =>
            adj.has(`${a}:${b}`) ? left : full
          );
        }
      }
    }
    return norm;
  }

  const sharedDomParser = new DOMParser();
  // repair: если модель потеряла метки верхнего уровня (чаще всего выключные формулы после «we find that»),
  // вставляем их обратно после ближайшего предыдущего узла — лучше, чем оставить абзац на английском.
  function build(tr, nodes, repair = false, origSrc = '', displayCache = null) {
    if (nodes.length === 0 && !tr.includes('<') && !tr.includes('&')) {
      const frag = document.createDocumentFragment();
      frag.append(document.createTextNode(normalizeTagSpacing(tr, origSrc)));
      return { frag, complete: true };
    }
    const norm = normalizeTagSpacing(tr, origSrc);
    // Экранируем «голые» знаки неравенств (<) и непарные однобуквенные <b/i/u/s>, чтобы a<b>c не съедал текст
    const lowerNorm = norm.toLowerCase();
    const safeNorm = norm
      .replace(/<(\/?)([a-zA-Z0-9]+)(?:\s+i="(\d+)")?(\s*\/?)>/g, (full, slash, tagName, xi, trail, offset) => {
        const t = tagName.toLowerCase();
        if (t === 'x' && !slash && xi !== undefined && !trail) return full;
        if (t === 'x' && slash && xi === undefined && !trail) return full;
        if (/^g\d+$/.test(t) && xi === undefined && !trail) return full;
        if (t === 'br' && !slash && xi === undefined) return full;
        if (/^(?:b|i|em|strong|u|s|sub|sup)$/.test(t) && xi === undefined && !trail) {
          if (!slash) {
            const after = offset + full.length;
            const isInlineMathIneq = t.length === 1 && offset > 0 && /[A-Za-z0-9]/.test(norm[offset - 1]) && /[A-Za-z0-9]/.test(norm[after] || '');
            const closeIdx = lowerNorm.indexOf(`</${t}>`, after);
            const nextOpen = lowerNorm.indexOf(`<${t}>`, after);
            if (!isInlineMathIneq && closeIdx !== -1 && (nextOpen === -1 || closeIdx < nextOpen)) return full;
          } else {
            const openIdx = lowerNorm.lastIndexOf(`<${t}>`, offset);
            const prevClose = offset > 0 ? lowerNorm.lastIndexOf(`</${t}>`, offset - 1) : -1;
            if (openIdx !== -1 && openIdx > prevClose) return full;
          }
        }
        return '&lt;' + full.slice(1);
      })
      .replace(/<(?!x i="\d+">|\/x>|\/?g\d+>|\/?(?:b|i|em|strong|u|s|sub|sup)>|br\s*\/?>)/gi, '&lt;');
    const doc = sharedDomParser.parseFromString(`<body>${safeNorm}</body>`, 'text/html');
    const used = new Set();
    // Формула может уже кончаться знаком («A,»); модель часто дописывает его ещё раз после метки.
    let afterPunct = false;
    const make = (src, target, inInteractive = false) => {
      for (const n of Array.from(src.childNodes)) {
        if (n.nodeType === 3) {
          if (afterPunct) {
            const stripped = n.data.replace(/^\s*(?!\.{2,}|…)[,.;:]+([ \t]*)/, (_, sp) => (sp ? ' ' : ''));
            target.append(stripped);
            if (stripped !== n.data || stripped.trim()) afterPunct = false;
          } else {
            target.append(n.data);
          }
          continue;
        }
        if (n.nodeType !== 1) continue;
        const tag = n.tagName.toLowerCase();
        let m;
        if (tag === 'x' && nodes[+n.getAttribute('i')] && !used.has(+n.getAttribute('i')) && !nodes.groups?.has(+n.getAttribute('i'))) {
          const i = +n.getAttribute('i');
          used.add(i);
          const nodeEl = nodes[i];
          const leadingPunct = startsWithPunct(nodeEl, displayCache);
          const trailingPunct = endsWithPunct(nodeEl, displayCache);
          if (leadingPunct) {
            const last = target.lastChild;
            if (last && last.nodeType === 3) {
              last.data = last.data.replace(/(?<!\.)[,.;:]\s*$/, '');
            }
          }
          target.append(nodeEl);
          afterPunct = trailingPunct;
        } else if ((m = /^g(\d+)$/.exec(tag)) && nodes[+m[1]] && !used.has(+m[1]) && (!nodes.groups || nodes.groups.has(+m[1]))) {
          const i = +m[1];
          const el = nodes[i];
          const isInter = /^(?:A|BUTTON)$/i.test(el.tagName || '');
          if (inInteractive && isInter) continue;
          used.add(i);
          el.replaceChildren(); make(n, el, inInteractive || isInter); target.append(el);
        } else if (tag === 'br') {
          afterPunct = false;
          target.append(document.createElement('br'));
        } else make(n, target, inInteractive);
      }
    };
    const frag = document.createDocumentFragment();
    make(doc.body, frag, false);
    if (repair && used.size < nodes.length) {
      const top = nodes.top || new Set();
      const groups = nodes.groups || new Set();
      const missing = nodes.map((_, i) => i).filter((i) => !used.has(i));
      // Чиним только потерянные верхнеуровневые атомарные узлы (<x>), никогда не дублируем текстовые группы (<gN>)
      if (missing.every((i) => top.has(i) && !groups.has(i))) {
        const needsSpace = (sib, isPrev) => {
          if (!sib) return false;
          if (sib.nodeType === 1) return sib.tagName !== 'BR';
          if (sib.nodeType === 3) return isPrev ? !/\s$/.test(sib.data) : !/^\s/.test(sib.data);
          return false;
        };
        for (const i of missing) {
          let prev = -1;
          for (let j = i - 1; j >= 0; j--) if (top.has(j) && used.has(j)) { prev = j; break; }
          if (prev >= 0) nodes[prev].after(nodes[i]);
          else {
            let next = -1;
            for (let j = i + 1; j < nodes.length; j++) if (top.has(j) && used.has(j)) { next = j; break; }
            if (next >= 0) nodes[next].before(nodes[i]);
            else if (i > 0 || (origSrc && !origSrc.trimStart().startsWith(`<x i="${i}"></x>`))) frag.append(nodes[i]);
            else frag.prepend(nodes[i]);
          }
          if (origSrc) {
            if (new RegExp(`\\s<x i="${i}"><\\/x>`).test(origSrc) && needsSpace(nodes[i].previousSibling, true)) {
              nodes[i].before(document.createTextNode(' '));
            }
            if (new RegExp(`<x i="${i}"><\\/x>\\s`).test(origSrc) && needsSpace(nodes[i].nextSibling, false)) {
              nodes[i].after(document.createTextNode(' '));
            }
          }
          used.add(i);
        }
      }
    }
    return { frag, complete: used.size === nodes.length };
  }

  const SKIP_SKEL = [
    'table', 'tbody', 'thead', 'tfoot', 'tr', 'ul', 'ol', 'dl', 'form', 'nav', 'header', 'footer', 'main',
    'button', 'a.button', '.button', '.continueButton', '.questionWidget-submitButton', '.questionWidget-skipButton',
    '[data-mat-w="cta"]', '[data-mat-w-spot="1"]', '[role="button"]', '[id^="stepButton-"]',
    '#header', '#exitButton', '#progressBar', '#progressBarPreviousButton', '#progressBarNextButton',
    'table#buttonBar', 'table#buttonBar *', '#timer', '[id*="timer" i]', '#i1122', '#i919', '#i473', '#i474', '#helpMenu-reportError',
    '.sidebarFrame', '[id^="task-"]', 'div.step', 'div.question', 'div.questionWidget', 'div.unit',
    '.selectList', '.selectListFrame', '.selectListOptions', '.selectListOption',
  ].join(',');

  // Мгновенный локальный перевод тикающего таймера и счётчика ответов теста — без DeepSeek, без скелетонов и без мигания
  function ruPlural(n, one, few, many) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b === 1) return one;
    if (b >= 2 && b <= 4) return few;
    return many;
  }
  const FAST_UI_RU = {
    'Introduction': 'Введение',
    'Example': 'Пример',
    'Explanation': 'Объяснение',
    'EXPLANATION': 'ОБЪЯСНЕНИЕ',
    'Summary': 'Итог',
    'Submit': 'Отправить',
    'SUBMIT': 'ОТПРАВИТЬ',
    'Continue': 'Продолжить',
    'CONTINUE': 'ПРОДОЛЖИТЬ',
    'Skip': 'Пропустить',
    'SKIP': 'ПРОПУСТИТЬ',
    'Next': 'Далее',
    'NEXT': 'ДАЛЕЕ',
    'Back': 'Назад',
    'BACK': 'НАЗАД',
    'Previous': 'Назад',
    'PREVIOUS': 'НАЗАД',
    'Submit Quiz': 'Отправить тест',
    'SUBMIT QUIZ': 'ОТПРАВИТЬ ТЕСТ',
    'Finish': 'Завершить',
    'FINISH': 'ЗАВЕРШИТЬ',
    'Done': 'Готово',
    'Close': 'Закрыть',
    'Save': 'Сохранить',
    'Cancel': 'Отмена',
    'Confirm': 'Подтвердить',
    'OK': 'ОК',
    'Yes': 'Да',
    'No': 'Нет',
    'Start': 'Начать',
    'Resume': 'Продолжить',
    'Begin': 'Начать',
    'Retry': 'Повторить',
    'Try Again': 'Попробовать снова',
    'Try again': 'Попробовать снова',
    'Correct!': 'Верно!',
    'Correct': 'Верно',
    'Incorrect': 'Неверно',
    'Incorrect.': 'Неверно.',
    'Incorrect!': 'Неверно!',
    'Partially Correct': 'Частично верно',
    'Review': 'Повторение',
    'REVIEW': 'ПОВТОРЕНИЕ',
    'Lesson': 'Урок',
    'LESSON': 'УРОК',
    'Quiz': 'Тест',
    'QUIZ': 'ТЕСТ',
    'Assessment': 'Оценивание',
    'ASSESSMENT': 'ОЦЕНИВАНИЕ',
    'Assessment Complete': 'Оценивание завершено',
    'Diagnostic': 'Диагностика',
    'Multistep': 'Многошаговая',
    'MULTISTEP': 'МНОГОШАГОВАЯ',
    'Practice': 'Практика',
    'Learn': 'Обучение',
    'Courses': 'Курсы',
    'Course': 'Курс',
    'Progress': 'Прогресс',
    'Activity': 'Активность',
    'Settings': 'Настройки',
    'Profile': 'Профиль',
    'Help': 'Помощь',
    'Sign Out': 'Выйти',
    'Log Out': 'Выйти',
    'Today': 'Сегодня',
    'TODAY': 'СЕГОДНЯ',
    'Yesterday': 'Вчера',
    'YESTERDAY': 'ВЧЕРА',
    'This Week': 'На этой неделе',
    'Last Week': 'На прошлой неделе',
    'Daily Goal': 'Дневная цель',
    'DAILY GOAL': 'ДНЕВНАЯ ЦЕЛЬ',
    'Weekly Activity': 'Недельная активность',
    'WEEKLY ACTIVITY': 'НЕДЕЛЬНАЯ АКТИВНОСТЬ',
    'Completed Tasks': 'Выполненные задания',
    'COMPLETED TASKS': 'ВЫПОЛНЕННЫЕ ЗАДАНИЯ',
    'Available Tasks': 'Доступные задания',
    'Tasks': 'Задания',
    'Units': 'Разделы',
    'Topics': 'Темы',
    'Prerequisites': 'Пререквизиты',
    'Mastered': 'Освоено',
    'In Progress': 'В процессе',
    'Not Started': 'Не начато',
    'Locked': 'Закрыто',
    'Easy': 'Лёгкая',
    'Moderate': 'Средняя',
    'Hard': 'Сложная',
    'Question': 'Вопрос',
    'Solution': 'Решение',
    'SOLUTION': 'РЕШЕНИЕ',
    'Hint': 'Подсказка',
    'Show Explanation': 'Показать объяснение',
    'Hide Explanation': 'Скрыть объяснение',
    'Show Solution': 'Показать решение',
    'View Solution': 'Посмотреть решение',
    'Your Answer': 'Ваш ответ',
    'Your answer': 'Ваш ответ',
    'Correct Answer': 'Правильный ответ',
    'Correct answer': 'Правильный ответ',
    'Select an answer': 'Выберите ответ',
    'Select all that apply': 'Выберите все подходящие варианты',
    'Select all that apply.': 'Выберите все подходящие варианты.',
    'Simplify your answer.': 'Упростите ответ.',
    'Simplify completely.': 'Упростите полностью.',
    'Give an exact answer.': 'Дайте точный ответ.',
    'Enter an exact answer.': 'Введите точный ответ.',
    'True': 'Верно',
    'False': 'Неверно',
    'None of the above': 'Ничего из перечисленного',
    'All of the above': 'Всё перечисленное',
    'Undefined': 'Не определено',
    'Does not exist': 'Не существует',
    'No solution': 'Нет решений',
    'Infinitely many solutions': 'Бесконечно много решений',
    'Task Complete': 'Задание выполнено',
    'Lesson Complete': 'Урок завершён',
    'Review Complete': 'Повторение завершено',
    'Quiz Complete': 'Тест завершён',
    'Great job!': 'Отличная работа!',
    'Good job!': 'Хорошая работа!',
    'Well done!': 'Отлично!',
    'Keep going!': 'Продолжайте в том же духе!',
    'Loading...': 'Загрузка…',
    'Processing...': 'Обработка…',
    'Submitting...': 'Отправка…',
    'Please wait...': 'Подождите…',
    'Does something look wrong?': 'Что-то выглядит неправильно?',
    'Report a content error': 'Сообщить об ошибке в содержании',
    'Report Content Error': 'Сообщить об ошибке в содержании',
    'Flag Content': 'Сообщить об ошибке',
    'Did you notice an error, or do you simply believe that something could be improved? Please explain below.': 'Вы заметили ошибку или просто считаете, что что-то можно улучшить? Пожалуйста, объясните ниже.',
    'Are you sure you want to exit?': 'Вы уверены, что хотите выйти?',
    'Are you sure you want to skip this question?': 'Вы уверены, что хотите пропустить этот вопрос?',
    'You have unanswered questions.': 'У вас есть вопросы без ответа.',
    'Knowledge Points': 'Баллы знаний',
    'Estimated Completion': 'Ожидаемое завершение',
    'Course Progress': 'Прогресс по курсу',
    'XP Earned': 'Заработано XP',
    'Daily XP': 'XP за день',
    'Total XP': 'Всего XP',
    'Edit Goal': 'Изменить цель',
    'Change Course': 'Сменить курс',
    'Settings & Preferences': 'Настройки',
    'Submit Answer': 'Отправить ответ',
    'SUBMIT ANSWER': 'ОТПРАВИТЬ ОТВЕТ',
    'Next Question': 'Следующий вопрос',
    'Previous Question': 'Предыдущий вопрос',
    'Next Step': 'Следующий шаг',
    'Previous Step': 'Предыдущий шаг',
    'Continue Lesson': 'Продолжить урок',
    'Continue Review': 'Продолжить повторение',
    'Start Lesson': 'Начать урок',
    'Start Review': 'Начать повторение',
    'Start Quiz': 'Начать тест',
    'Start Diagnostic': 'Начать диагностику',
    'Take Quiz': 'Пройти тест',
    'Resume Quiz': 'Продолжить тест',
    'Review Quiz': 'Разбор теста',
    'Check Answer': 'Проверить ответ',
    'Check': 'Проверить',
    'Show Hint': 'Показать подсказку',
    'Hide Hint': 'Скрыть подсказку',
    'Hide Solution': 'Скрыть решение',
    'Skip Question': 'Пропустить вопрос',
    'Exit': 'Выйти',
    'Exit Lesson': 'Выйти из урока',
    'Exit Quiz': 'Выйти из теста',
    'Return to Dashboard': 'Вернуться на главную',
    'Back to Courses': 'К курсам',
    'Back to Course': 'К курсу',
    'Dashboard': 'Главная',
    'Home': 'Главная',
    'Leaderboard': 'Лидерборд',
    'League': 'Лига',
    'Leagues': 'Лиги',
    'Overall XP': 'Общий XP',
    'Weekly XP': 'XP за неделю',
    'Streak': 'Серия',
    'Day Streak': 'Дней подряд',
    'Completed': 'Завершено',
    'Incomplete': 'Не завершено',
    'Unanswered': 'Без ответа',
    'Answered': 'Отвечено',
    'Skipped': 'Пропущено',
    'Score': 'Результат',
    'Accuracy': 'Точность',
    'Time Elapsed': 'Затрачено времени',
    'Time Remaining': 'Осталось времени',
    'Quiz Results': 'Результаты теста',
    'Results': 'Результаты',
    'Review Answers': 'Проверить ответы',
    'Submit & Finish': 'Отправить и завершить',
    'Got it': 'Понятно',
    'Got it!': 'Понятно!',
    'Examples': 'Примеры',
    'Questions': 'Вопросы',
    'Exercises': 'Упражнения',
    'Tutorial': 'Обучение',
    'Guided Practice': 'Практика с подсказками',
    'Knowledge Graph': 'Граф знаний',
    'Course Map': 'Карта курса',
    'Topic': 'Тема',
    'Lesson Overview': 'Обзор урока',
    'Not enough data': 'Недостаточно данных',
    'No tasks available': 'Нет доступных заданий',
    'More': 'Ещё',
    'Show More': 'Показать ещё',
    'Show Less': 'Скрыть',
    'Yes, exit': 'Да, выйти',
    'Yes, skip': 'Да, пропустить',
    'Stay': 'Остаться',
    'Keep working': 'Продолжить работу',
    'Select one': 'Выберите один вариант',
    'Select one.': 'Выберите один вариант.',
    'Enter your answer': 'Введите ответ',
    'Enter your answer.': 'Введите ответ.',
    'Enter an integer or simplified fraction.': 'Введите целое число или несократимую дробь.',
    'Round to the nearest hundredth.': 'Округлите до сотых.',
    'Round to the nearest tenth.': 'Округлите до десятых.',
    'Round to two decimal places.': 'Округлите до двух знаков после запятой.',
    'Correct.': 'Верно.',
    'Partially correct.': 'Частично верно.',
    'Partially Correct.': 'Частично верно.',
    'Almost!': 'Почти!',
    'Not quite.': 'Не совсем.',
    'Finish Quiz': 'Завершить тест',
    'End Quiz': 'Завершить тест',
    'Begin Quiz': 'Начать тест',
    'Continue Quiz': 'Продолжить тест',
    'Pause': 'Пауза',
    'Save & Exit': 'Сохранить и выйти',
    'Save and Exit': 'Сохранить и выйти',
    'Return to Quiz': 'Вернуться к тесту',
    'Back to Quiz': 'Назад к тесту',
    'Go Back': 'Назад',
    'Review Results': 'Посмотреть результаты',
    'View Results': 'Посмотреть результаты',
    'Exit Review': 'Выйти из разбора',
    'Done Reviewing': 'Завершить разбор',
    'Finish Review': 'Завершить повторение',
    'Flag Question': 'Отметить вопрос',
    'Unflag Question': 'Снять отметку',
    'Mark for Review': 'Отметить для проверки',
    'Clear Answer': 'Очистить ответ',
    'Reset': 'Сбросить',
    'Flagged': 'Отмечено',
    'Current Question': 'Текущий вопрос',
    'Timed Quiz': 'Тест на время',
    'Time Limit': 'Лимит времени',
    'Passing Score': 'Проходной балл',
    'Your Score': 'Ваш результат',
    'Final Score': 'Итоговый результат',
    'Quiz Score': 'Результат теста',
    'Quiz Summary': 'Итоги теста',
    'Quiz Complete!': 'Тест завершён!',
    'Quiz Submitted': 'Тест отправлен',
    'Answers Submitted': 'Ответы отправлены',
    'Not answered': 'Нет ответа',
    'Not Answered': 'Нет ответа',
    'Question not answered': 'На вопрос нет ответа',
    'Saved': 'Сохранено',
    'Answer saved': 'Ответ сохранён',
    'Saving...': 'Сохранение…',
    'Grading...': 'Проверка…',
    'Grading quiz...': 'Проверка теста…',
    'Submitting quiz...': 'Отправка теста…',
    'Are you sure you want to submit?': 'Вы уверены, что хотите отправить?',
    'Are you sure you want to submit this quiz?': 'Вы уверены, что хотите отправить этот тест?',
    'Are you sure you want to finish?': 'Вы уверены, что хотите завершить?',
    'Once you submit, you cannot change your answers.': 'После отправки вы не сможете изменить свои ответы.',
    'Click Submit to finish.': 'Нажмите «Отправить», чтобы завершить.',
    'No penalty for guessing.': 'За неверный ответ баллы не снимаются.',
    'All questions answered': 'Отвечено на все вопросы',
    'All questions answered.': 'Отвечено на все вопросы.',
    'No questions answered': 'Нет отвеченных вопросов',
    'No questions answered.': 'Нет отвеченных вопросов.',
    'Definition': 'Определение',
    'Theorem': 'Теорема',
    'Proof': 'Доказательство',
    'Note': 'Примечание',
    'Recall': 'Напомним',
    'Problem': 'Задача',
    'Exercise': 'Упражнение',
    'Less than a minute remaining': 'Осталось меньше минуты',
    'Less than a minute remaining.': 'Осталось меньше минуты.',
    "Time's up!": 'Время вышло!',
    'Time is up!': 'Время вышло!',
    'Knowledge Point': 'Ключевой пункт',
    "I don't know": 'Не знаю',
    "I Don't Know": 'Не знаю',
    "I'm not sure": 'Не уверен',
    'Placement Diagnostic': 'Входная диагностика',
    'Diagnostic Complete': 'Диагностика завершена',
    'Diagnostic Results': 'Результаты диагностики',
    'Continue Diagnostic': 'Продолжить диагностику',
    'Resume Diagnostic': 'Продолжить диагностику',
    'Exit Diagnostic': 'Выйти из диагностики',
    'Do not guess.': 'Не угадывайте.',
    'Topics Mastered': 'Освоенные темы',
    'Estimated Progress': 'Оценка прогресса',
    'Submit Test': 'Отправить тест',
    'SUBMIT TEST': 'ОТПРАВИТЬ ТЕСТ',
    'Start Test': 'Начать тест',
    'Resume Test': 'Продолжить тест',
    'Review Test': 'Разбор теста',
    'Test Results': 'Результаты теста',
    'Test Complete': 'Тест завершён',
    'Timed Test': 'Тест на время',
    'Flag': 'Отметить',
    'Unflag': 'Снять отметку',
    'Unattempted': 'Без попытки',
    'No Answer': 'Нет ответа',
    'No answer': 'Нет ответа',
    'Partial Credit': 'Частичный балл',
    'Back to Results': 'К результатам',
    'Back to Summary': 'К итогам',
    'View Explanation': 'Показать объяснение',
    'Are you sure you want to submit your quiz?': 'Вы уверены, что хотите отправить тест?',
    'Are you sure you want to submit your test?': 'Вы уверены, что хотите отправить тест?',
    'You have unanswered questions. Are you sure you want to submit?': 'У вас есть вопросы без ответа. Вы уверены, что хотите отправить?',
    'Warm-Up': 'Разминка',
    'Key Idea': 'Ключевая идея',
    'Key Concept': 'Ключевое понятие',
    'Important': 'Важно',
    'Remark': 'Замечание',
    'Notation': 'Обозначение',
    'Property': 'Свойство',
    'Properties': 'Свойства',
    'Formula': 'Формула',
    'Rule': 'Правило',
    'Corollary': 'Следствие',
    'Lemma': 'Лемма',
    'Proposition': 'Утверждение',
    'Claim': 'Утверждение',
    'Worked Example': 'Разобранный пример',
    'Try It': 'Попробуйте сами',
    'Your Turn': 'Ваша очередь',
    'Show Steps': 'Показать шаги',
    'Hide Steps': 'Скрыть шаги',
    'Step-by-Step Solution': 'Пошаговое решение',
    'Next Part': 'Следующая часть',
    'Previous Part': 'Предыдущая часть',
    'Show Answer': 'Показать ответ',
    'Hide Answer': 'Скрыть ответ',
    'Reveal Answer': 'Показать ответ',
    'Check My Answer': 'Проверить ответ',
    'Multistep Problem': 'Многошаговая задача',
    'Multistep Complete': 'Многошаговая задача завершена',
    'Bonus XP': 'Бонусный XP',
    'Speed Bonus': 'Бонус за скорость',
    'Accuracy Bonus': 'Бонус за точность',
    'Streak Bonus': 'Бонус за серию',
    'Perfect!': 'Идеально!',
    'Perfect Score!': 'Идеальный результат!',
    'Nice work!': 'Отличная работа!',
    'Excellent!': 'Отлично!',
    'Retake Quiz': 'Пройти тест заново',
    'View Mistakes': 'Показать ошибки',
    'Hide Mistakes': 'Скрыть ошибки',
    'Correct Answers': 'Правильные ответы',
    'Incorrect Answers': 'Неправильные ответы',
    'Time Spent': 'Затрачено времени',
    'Average Time': 'Среднее время',
    'My Tasks': 'Мои задания',
    'Up Next': 'Далее',
    'Next Up': 'Далее',
    'Recent Activity': 'Недавняя активность',
    'Activity Log': 'Журнал активности',
    'Daily Pace': 'Дневной темп',
    'Average Daily XP': 'Средний XP в день',
    'Course Completion': 'Завершение курса',
    'Estimated Finish Date': 'Ожидаемая дата завершения',
    'Mastery': 'Уровень освоения',
    'Needs Review': 'Нужно повторить',
    'Due for Review': 'Пора повторить',
    'Overdue': 'Просрочено',
    'Up to Date': 'Актуально',
    'Available': 'Доступно',
    'Module': 'Модуль',
    'Chapter': 'Глава',
    'Section': 'Раздел',
    'All Units': 'Все разделы',
    'All Topics': 'Все темы',
    'Expand All': 'Развернуть всё',
    'Collapse All': 'Свернуть всё',
    'Last 7 Days': 'Последние 7 дней',
    'Last 30 Days': 'Последние 30 дней',
    'All Time': 'За всё время',
    'Just now': 'Только что',
    'Select the correct answer.': 'Выберите правильный ответ.',
    'Choose the correct answer.': 'Выберите правильный ответ.',
    'Fill in the blank.': 'Заполните пропуск.',
    'Fill in the blanks.': 'Заполните пропуски.',
    'Enter an integer.': 'Введите целое число.',
    'Enter a simplified fraction.': 'Введите несократимую дробь.',
    'Round to the nearest integer.': 'Округлите до целого.',
    'Round to the nearest thousandth.': 'Округлите до тысячных.',
    'Round to one decimal place.': 'Округлите до одного знака после запятой.',
    'Round to three decimal places.': 'Округлите до трёх знаков после запятой.',
    'Write your answer in simplest form.': 'Запишите ответ в простейшем виде.',
    'Invalid input.': 'Некорректный ввод.',
    'Invalid answer.': 'Некорректный ответ.',
    'Please enter an answer.': 'Пожалуйста, введите ответ.',
    'Please select an answer.': 'Пожалуйста, выберите ответ.',
    'Your answer is not simplified.': 'Ответ не упрощён.',
    'Something went wrong.': 'Что-то пошло не так.',
    'Please try again.': 'Пожалуйста, попробуйте снова.',
    'Connection lost.': 'Соединение потеряно.',
    'Session expired.': 'Сессия истекла.',
  };
  const FAST_UI_RU_LOWER = new Map();
  for (const [k, v] of Object.entries(FAST_UI_RU)) {
    const lk = k.toLowerCase();
    if (!FAST_UI_RU_LOWER.has(lk)) FAST_UI_RU_LOWER.set(lk, v);
  }
  const NUM_PAT = '(?:<g\\d+>\\d+<\\/g\\d+>|<x i="\\d+"><\\/x>|\\d+)';
  function parseNumTok(tok) {
    let m;
    if ((m = /^<g(\d+)>(\d+)<\/g(\d+)>$/.exec(tok))) {
      if (m[1] !== m[3]) return null;
      return { out: tok, n: Number(m[2]), isX: false };
    }
    if (/^<x i="\d+"><\/x>$/.test(tok)) return { out: tok, n: null, isX: true };
    if (/^\d+$/.test(tok)) return { out: tok, n: Number(tok), isX: false };
    return null;
  }
  const RE_Q_OF_M = new RegExp(`^Question\\s+(${NUM_PAT})\\s+of\\s+(${NUM_PAT})$`, 'i');
  const RE_STEP_OF_M = new RegExp(`^Step\\s+(${NUM_PAT})\\s+of\\s+(${NUM_PAT})$`, 'i');
  const RE_PROB_OF_M = new RegExp(`^Problem\\s+(${NUM_PAT})\\s+of\\s+(${NUM_PAT})$`, 'i');
  const RE_KP_OF_M = new RegExp(`^Knowledge\\s+Point\\s+(${NUM_PAT})\\s+of\\s+(${NUM_PAT})$`, 'i');
  const RE_EX_OF_M = new RegExp(`^Example\\s+(${NUM_PAT})\\s+of\\s+(${NUM_PAT})$`, 'i');
  const RE_PART_OF_M = new RegExp(`^Part\\s+(${NUM_PAT})\\s+of\\s+(${NUM_PAT})$`, 'i');
  const RE_N_OF_M = new RegExp(`^(${NUM_PAT})\\s+of\\s+(${NUM_PAT})$`, 'i');
  const RE_HEAD_NUM = new RegExp(`^(Question|Example|Step|Unit|Quiz|Problem|Exercise|Knowledge\\s+Point|Module|Chapter|Section)\\s+(${NUM_PAT})$`, 'i');
  const RE_PART_NUM = new RegExp(`^Part\\s+(${NUM_PAT}|[A-Z])$`, 'i');
  const RE_MIN_ONLY = new RegExp(`^(~?)(${NUM_PAT})\\s*(?:min(?:ute)?s?|m)$`, 'i');
  const RE_SEC_ONLY = new RegExp(`^(~?)(${NUM_PAT})\\s*(?:sec(?:ond)?s?|s)$`, 'i');
  const RE_HR_MIN_SEC_REM = new RegExp(`^(~?)(${NUM_PAT})\\s*(?:h(?:ours?|rs?)?)(?:\\s*,\\s*|\\s*)(${NUM_PAT})\\s*(?:min(?:ute)?s?|m)(?:\\s*,\\s*|\\s*)(${NUM_PAT})\\s*(?:sec(?:ond)?s?|s)\\s+(?:remaining|left)\\.?$`, 'i');
  const RE_HR_MIN_SEC = new RegExp(`^(~?)(${NUM_PAT})\\s*(?:h(?:ours?|rs?)?)(?:\\s*,\\s*|\\s*)(${NUM_PAT})\\s*(?:min(?:ute)?s?|m)(?:\\s*,\\s*|\\s*)(${NUM_PAT})\\s*(?:sec(?:ond)?s?|s)$`, 'i');
  const RE_HR_MIN_REM = new RegExp(`^(~?)(${NUM_PAT})\\s*(?:h(?:ours?|rs?)?)(?:\\s*,\\s*|\\s*)(${NUM_PAT})\\s*(?:min(?:ute)?s?|m)\\s+(?:remaining|left)\\.?$`, 'i');
  const RE_HR_MIN = new RegExp(`^(~?)(${NUM_PAT})\\s*(?:h(?:ours?|rs?)?)(?:\\s*,\\s*|\\s*)(${NUM_PAT})\\s*(?:min(?:ute)?s?|m)$`, 'i');
  const RE_MIN_SEC_REM = new RegExp(`^(~?)(${NUM_PAT})\\s*(?:min(?:ute)?s?|m)(?:\\s*,\\s*|\\s*)(${NUM_PAT})\\s*(?:sec(?:ond)?s?|s)\\s+(?:remaining|left)\\.?$`, 'i');
  const RE_MIN_SEC = new RegExp(`^(~?)(${NUM_PAT})\\s*(?:min(?:ute)?s?|m)(?:\\s*,\\s*|\\s*)(${NUM_PAT})\\s*(?:sec(?:ond)?s?|s)$`, 'i');
  const RE_MIN_REM = new RegExp(`^(~?)(${NUM_PAT})\\s*(?:min(?:ute)?s?|m)\\s+(?:remaining|left)\\.?$`, 'i');
  const RE_SEC_REM = new RegExp(`^(~?)(${NUM_PAT})\\s*(?:sec(?:ond)?s?|s)\\s+(?:remaining|left)\\.?$`, 'i');
  const RE_LT1_MIN_REM = /^(?:<|&lt;|less than)\s*(?:(<g(\d+)>1<\/g\2>)|(<x i="\d+"><\/x>)|1|a)\s+min(?:ute)?s?(\s+(?:remaining|left))?\.?$/i;
  const RE_CLOCK_REM = /^(\d{1,2}:\d{2}(?::\d{2})?|<x i="\d+"><\/x>)\s+(?:remaining|left)\.?$/i;
  const RE_ANS_OF = new RegExp(`^(${NUM_PAT})\\s+of\\s+(${NUM_PAT})(?:\\s+questions?)?\\s+answered\\.?$`, 'i');
  const RE_CORR_OF = new RegExp(`^(${NUM_PAT})\\s+of\\s+(${NUM_PAT})\\s+correct\\.?$`, 'i');
  const RE_ALL_ANS = new RegExp(`^All\\s+(${NUM_PAT})\\s+questions?\\s+answered\\.?$`, 'i');
  const RE_Q_REM = new RegExp(`^(${NUM_PAT})\\s+questions?\\s+(?:remaining|left)\\.?$`, 'i');
  const RE_UNANS = new RegExp(`^(${NUM_PAT})\\s+unanswered(\\s+questions?)?\\.?$`, 'i');
  const RE_YOU_UNANS = new RegExp(`^You\\s+have\\s+(${NUM_PAT})\\s+unanswered\\s+questions?\\.?$`, 'i');
  const RE_TOPICS_DONE = new RegExp(`^(${NUM_PAT})\\s+of\\s+(${NUM_PAT})\\s+(topics?|lessons?)\\s+completed\\.?$`, 'i');
  const RE_EARN_XP = new RegExp(`^Earn\\s+(${NUM_PAT})\\s+XP\\.?$`, 'i');
  const RE_EARNED_XP = new RegExp(`^(You\\s+)?Earned\\s+(${NUM_PAT})\\s+XP\\.?$`, 'i');
  const RE_XP_REM = new RegExp(`^(${NUM_PAT})\\s+XP\\s+(?:remaining|left)\\.?$`, 'i');
  const RE_DAY_STREAK = new RegExp(`^(${NUM_PAT})[\\s-]day\\s+streak\\.?$`, 'i');
  const RE_SCORE_PCT = /^Score\s*:\s*(\d+(?:\.\d+)?%|<x i="\d+"><\/x>)$/i;
  const RE_AGO = new RegExp(`^(Completed\\s+)?(a|an|${NUM_PAT})\\s+(min(?:ute)?|hr|hour|day|week|month)s?\\s+ago\\.?$`, 'i');
  const HEAD_NUM_RU = {
    question: 'Вопрос', example: 'Пример', step: 'Шаг', unit: 'Раздел',
    quiz: 'Тест', problem: 'Задача', exercise: 'Упражнение',
    'knowledge point': 'Ключевой пункт', module: 'Модуль', chapter: 'Глава', section: 'Раздел',
  };
  const SINGLE_VERB_RU = {
    find: 'Найдите', evaluate: 'Вычислите', simplify: 'Упростите', solve: 'Решите',
    compute: 'Вычислите', differentiate: 'Продифференцируйте',
    integrate: 'Проинтегрируйте', calculate: 'Вычислите',
    determine: 'Определите', rewrite: 'Перепишите', express: 'Выразите',
    sketch: 'Постройте', factor: 'Разложите на множители',
    expand: 'Раскройте скобки в', graph: 'Постройте график',
    convert: 'Преобразуйте', approximate: 'Приближённо вычислите',
    estimate: 'Оцените', prove: 'Докажите', verify: 'Проверьте',
  };
  const RE_SINGLE_VERB = /^(Find|Evaluate|Simplify|Solve|Compute|Differentiate|Integrate|Calculate|Determine|Rewrite|Express|Sketch|Factor|Expand|Graph|Convert|Approximate|Estimate|Prove|Verify)\s+(<x i="0"><\/x>)(\.?)$/;

  function lookupFastDict(str) {
    const key = str.includes('&') ? str.replace(/&amp;/gi, '&') : str;
    if (LAZY && /^(?:units|review)\.?$/i.test(key)) return null;
    if (Object.hasOwn(FAST_UI_RU, key)) return FAST_UI_RU[key];
    const isAllCaps = key === key.toUpperCase() && /[A-Z]/.test(key);
    const matchCase = (hit) => {
      if (!hit) return null;
      if (isAllCaps) return hit.toUpperCase();
      if (/^[a-z]/.test(key) && /^[А-ЯЁ]/.test(hit)) return hit[0].toLowerCase() + hit.slice(1);
      return hit;
    };
    const lowHit = FAST_UI_RU_LOWER.get(key.toLowerCase());
    if (lowHit) return matchCase(lowHit);
    if (key.endsWith('.') && !key.endsWith('..')) {
      const bare = key.slice(0, -1);
      const bareHit = Object.hasOwn(FAST_UI_RU, bare) ? FAST_UI_RU[bare] : FAST_UI_RU_LOWER.get(bare.toLowerCase());
      if (bareHit) {
        const res = matchCase(bareHit);
        return /[.!?…]$/.test(res) ? res : res + '.';
      }
    } else if (!/[.!?…:]$/.test(key)) {
      const dotKey = key + '.';
      const dotHit = Object.hasOwn(FAST_UI_RU, dotKey) ? FAST_UI_RU[dotKey] : FAST_UI_RU_LOWER.get(dotKey.toLowerCase());
      if (dotHit) {
        const res = matchCase(dotHit);
        return res.endsWith('.') && !res.endsWith('..') ? res.slice(0, -1) : res;
      }
    }
    return null;
  }

  function localFastTranslate(canonSrc) {
    if (!/^(ru|рус)/i.test(targetLang)) return null;
    const raw = canonSrc.trim();
    if (!raw) return null;
    const direct = lookupFastDict(raw);
    if (direct) return direct;

    let m = /^(?:Time\s+(remaining|left|elapsed|limit|taken)|(Осталось времени|Затрачено времени|Лимит времени))\s*:\s*(.+)$/i.exec(raw);
    if (m) {
      const kind = m[1] ? m[1].toLowerCase() : '';
      const ruPrefix = m[2]
        ? (m[2][0].toUpperCase() + m[2].slice(1).toLowerCase())
        : (kind === 'elapsed' || kind === 'taken' ? 'Затрачено времени' : kind === 'limit' ? 'Лимит времени' : 'Осталось времени');
      const rest = m[3].trim();
      const gm = /^<g(\d+)>([\s\S]+)<\/g\1>$/.exec(rest);
      const inner = gm ? gm[2].trim() : rest;
      let trInner = localFastTranslate(inner);
      if (!trInner) {
        const restProse = stripLatexProse(inner.replace(/<[^>]+>/g, '').replace(/&(?:nbsp|amp|lt|gt|quot|#\d+);/gi, ' '));
        if (hasWords(restProse) && !isSkipPureToken(restProse) && !isAlreadyRussian(restProse)) return null;
        trInner = inner;
      } else {
        if (ruPrefix === 'Осталось времени') trInner = trInner.replace(/^Осталось\s+/i, '');
        trInner = trInner.replace(/^Меньше(?=\s|$)/, 'меньше');
      }
      const trRest = gm ? `<g${gm[1]}>${trInner}</g${gm[1]}>` : trInner;
      return `${ruPrefix}: ${trRest}`;
    }
    if ((m = RE_SCORE_PCT.exec(raw))) {
      return `Результат: ${m[1]}`;
    }

    const hasColon = raw.endsWith(':');
    const s = hasColon ? raw.slice(0, -1).trimEnd() : raw;
    const colon = hasColon ? ':' : '';
    if (hasColon) {
      const hit = lookupFastDict(s);
      if (hit) return hit + ':';
    }

    if ((m = RE_Q_OF_M.exec(s))) {
      const a = parseNumTok(m[1]), b = parseNumTok(m[2]);
      if (a && b) return `Вопрос ${a.out} из ${b.out}${colon}`;
    }
    if ((m = RE_STEP_OF_M.exec(s))) {
      const a = parseNumTok(m[1]), b = parseNumTok(m[2]);
      if (a && b) return `Шаг ${a.out} из ${b.out}${colon}`;
    }
    if ((m = RE_PROB_OF_M.exec(s))) {
      const a = parseNumTok(m[1]), b = parseNumTok(m[2]);
      if (a && b) return `Задача ${a.out} из ${b.out}${colon}`;
    }
    if ((m = RE_KP_OF_M.exec(s))) {
      const a = parseNumTok(m[1]), b = parseNumTok(m[2]);
      if (a && b) return `Ключевой пункт ${a.out} из ${b.out}${colon}`;
    }
    if ((m = RE_EX_OF_M.exec(s))) {
      const a = parseNumTok(m[1]), b = parseNumTok(m[2]);
      if (a && b) return `Пример ${a.out} из ${b.out}${colon}`;
    }
    if ((m = RE_PART_OF_M.exec(s))) {
      const a = parseNumTok(m[1]), b = parseNumTok(m[2]);
      if (a && b) return `Часть ${a.out} из ${b.out}${colon}`;
    }
    if ((m = RE_HEAD_NUM.exec(s))) {
      const a = parseNumTok(m[2]);
      const headKey = m[1].toLowerCase().replace(/\s+/g, ' ');
      if (a && HEAD_NUM_RU[headKey]) return `${HEAD_NUM_RU[headKey]} ${a.out}${colon}`;
    }
    if ((m = RE_PART_NUM.exec(s))) {
      const a = /^[A-Z]$/i.test(m[1]) ? { out: m[1] } : parseNumTok(m[1]);
      if (a) return `Часть ${a.out}${colon}`;
    }
    if ((m = RE_N_OF_M.exec(s))) {
      const a = parseNumTok(m[1]), b = parseNumTok(m[2]);
      if (a && b && !a.isX && !b.isX) return `${a.out} из ${b.out}${colon}`;
    }
    if (hasColon) return null;

    if ((m = RE_MIN_ONLY.exec(s))) {
      const a = parseNumTok(m[2]);
      if (a) return `${m[1]}${a.out} мин`;
    }
    if ((m = RE_SEC_ONLY.exec(s))) {
      const a = parseNumTok(m[2]);
      if (a) return `${m[1]}${a.out} сек`;
    }
    if ((m = RE_HR_MIN_SEC_REM.exec(s))) {
      const h = parseNumTok(m[2]), mn = parseNumTok(m[3]), sc = parseNumTok(m[4]);
      if (h && mn && sc) return `Осталось ${m[1]}${h.out} ч ${mn.out} мин ${sc.out} сек`;
    }
    if ((m = RE_HR_MIN_SEC.exec(s))) {
      const h = parseNumTok(m[2]), mn = parseNumTok(m[3]), sc = parseNumTok(m[4]);
      if (h && mn && sc) return `${m[1]}${h.out} ч ${mn.out} мин ${sc.out} сек`;
    }
    if ((m = RE_HR_MIN_REM.exec(s))) {
      const a = parseNumTok(m[2]), b = parseNumTok(m[3]);
      if (a && b) return `Осталось ${m[1]}${a.out} ч ${b.out} мин`;
    }
    if ((m = RE_HR_MIN.exec(s))) {
      const a = parseNumTok(m[2]), b = parseNumTok(m[3]);
      if (a && b) return `${m[1]}${a.out} ч ${b.out} мин`;
    }
    if ((m = RE_MIN_SEC_REM.exec(s))) {
      const a = parseNumTok(m[2]), b = parseNumTok(m[3]);
      if (a && b) return `Осталось ${m[1]}${a.out} мин ${b.out} сек`;
    }
    if ((m = RE_MIN_SEC.exec(s))) {
      const a = parseNumTok(m[2]), b = parseNumTok(m[3]);
      if (a && b) return `${m[1]}${a.out} мин ${b.out} сек`;
    }
    if ((m = RE_MIN_REM.exec(s))) {
      const a = parseNumTok(m[2]);
      if (a) return `Осталось ${m[1]}${a.out} мин`;
    }
    if ((m = RE_SEC_REM.exec(s))) {
      const a = parseNumTok(m[2]);
      if (a) return `Осталось ${m[1]}${a.out} сек`;
    }
    if ((m = RE_LT1_MIN_REM.exec(s))) {
      const tok = m[1] || m[3];
      if (m[4]) return tok ? `Осталось меньше ${tok} мин` : 'Осталось меньше минуты';
      return tok ? `Меньше ${tok} мин` : 'Меньше минуты';
    }
    if ((m = RE_CLOCK_REM.exec(s))) {
      return `Осталось ${m[1]}`;
    }
    if (/^time(?:'s| is)?\s+(?:up|expired)[.!]?$/i.test(s)) {
      return s.endsWith('!') ? 'Время вышло!' : 'Время вышло';
    }
    if ((m = /^Completed(?:\s+at|\s*@)\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?|<x i="\d+"><\/x>)$/i.exec(s))) {
      return `Завершено в ${m[1]}`;
    }
    if ((m = RE_ANS_OF.exec(s))) {
      const a = parseNumTok(m[1]), b = parseNumTok(m[2]);
      if (a && b) return `Отвечено: ${a.out} из ${b.out}`;
    }
    if ((m = RE_CORR_OF.exec(s))) {
      const a = parseNumTok(m[1]), b = parseNumTok(m[2]);
      if (a && b) return `Верно: ${a.out} из ${b.out}`;
    }
    if ((m = RE_ALL_ANS.exec(s))) {
      const a = parseNumTok(m[1]);
      if (a) {
        if (a.isX) return `Отвечено на все вопросы (${a.out})`;
        if (a.n === 1) return `Отвечено на ${a.out} вопрос`;
        return `Отвечено на все ${a.out} ${ruPlural(a.n, 'вопрос', 'вопроса', 'вопросов')}`;
      }
    }
    if ((m = RE_Q_REM.exec(s))) {
      const a = parseNumTok(m[1]);
      if (a) {
        if (a.isX) return `Осталось вопросов: ${a.out}`;
        return `${ruPlural(a.n, 'Остался', 'Осталось', 'Осталось')} ${a.out} ${ruPlural(a.n, 'вопрос', 'вопроса', 'вопросов')}`;
      }
    }
    if ((m = RE_UNANS.exec(s))) {
      const a = parseNumTok(m[1]);
      if (a) {
        if (!m[2] || a.isX) return `Без ответа: ${a.out}`;
        return `Без ответа: ${a.out} ${ruPlural(a.n, 'вопрос', 'вопроса', 'вопросов')}`;
      }
    }
    if ((m = RE_YOU_UNANS.exec(s))) {
      const a = parseNumTok(m[1]);
      if (a) return `Вопросов без ответа: ${a.out}.`;
    }
    if ((m = RE_TOPICS_DONE.exec(s))) {
      const a = parseNumTok(m[1]), b = parseNumTok(m[2]);
      if (a && b) {
        const isLesson = /^lesson/i.test(m[3]);
        return `${isLesson ? 'Пройдено уроков' : 'Пройдено тем'}: ${a.out} из ${b.out}`;
      }
    }
    if ((m = RE_EARN_XP.exec(s))) {
      const a = parseNumTok(m[1]);
      if (a) return `Заработайте ${a.out} XP`;
    }
    if ((m = RE_EARNED_XP.exec(s))) {
      const a = parseNumTok(m[2]);
      if (a) return m[1] ? `Вы заработали ${a.out} XP` : `Заработано ${a.out} XP`;
    }
    if ((m = RE_XP_REM.exec(s))) {
      const a = parseNumTok(m[1]);
      if (a) return `Осталось ${a.out} XP`;
    }
    if ((m = RE_DAY_STREAK.exec(s))) {
      const a = parseNumTok(m[1]);
      if (a) return `Серия: ${a.out} дн.`;
    }
    if ((m = RE_AGO.exec(s))) {
      const isArticle = /^(?:a|an)$/i.test(m[2]);
      const a = isArticle ? { out: '1', n: 1, isX: false } : parseNumTok(m[2]);
      if (a) {
        const rawU = m[3].toLowerCase();
        const u = rawU.startsWith('min') ? 'minute' : (rawU === 'hr' || rawU === 'hour') ? 'hour' : rawU;
        const unitStr = a.isX
          ? (u === 'minute' ? 'мин' : u === 'hour' ? 'ч' : u === 'day' ? 'дн.' : u === 'week' ? 'нед.' : 'мес.')
          : (u === 'minute'
            ? ruPlural(a.n, 'минуту', 'минуты', 'минут')
            : u === 'hour'
              ? ruPlural(a.n, 'час', 'часа', 'часов')
              : u === 'day'
                ? ruPlural(a.n, 'день', 'дня', 'дней')
                : u === 'week'
                  ? ruPlural(a.n, 'неделю', 'недели', 'недель')
                  : ruPlural(a.n, 'месяц', 'месяца', 'месяцев'));
        return `${m[1] ? 'Завершено ' : ''}${isArticle ? '' : a.out + ' '}${unitStr} назад`;
      }
    }
    if (!LAZY && (m = RE_SINGLE_VERB.exec(s))) {
      return `${SINGLE_VERB_RU[m[1].toLowerCase()]} ${m[2]}${m[3]}`;
    }
    return null;
  }
  const INNER_BLOCK_OR_CTRL = 'p, div, table, ul, ol, form, input, textarea, select, button, .continueButton, .button, .mq-editable-field';

  let mo = null;
  const externalObservers = new Map();
  window.__matRegisterObserver = (obs, cb) => {
    if (obs && typeof obs.takeRecords === 'function') {
      externalObservers.set(obs, typeof cb === 'function' ? cb : null);
    }
  };
  if (Array.isArray(window.__matPendingObservers)) {
    for (const entry of window.__matPendingObservers) {
      if (Array.isArray(entry)) window.__matRegisterObserver(entry[0], entry[1]);
      else window.__matRegisterObserver(entry);
    }
    delete window.__matPendingObservers;
  }
  let drainingPreRecs = false;
  function withMutating(fn) {
    const was = mutating;
    const preRecs = !was && mo ? mo.takeRecords() : null;
    const extPre = [];
    if (!was) {
      for (const [obs, cb] of externalObservers) {
        try {
          const r = obs.takeRecords();
          if (r.length && cb) extPre.push([cb, r, obs]);
        } catch {}
      }
    }
    mutating = true;
    window.__matMutating = true;
    try { return fn(); }
    finally {
      if (!was) {
        mo?.takeRecords();
        for (const obs of externalObservers.keys()) {
          try { obs.takeRecords(); } catch {}
        }
        mutating = false;
        window.__matMutating = false;
        for (const [cb, r, obs] of extPre) {
          try { cb(r, obs); } catch {}
        }
        if (!drainingPreRecs && preRecs && preRecs.length && enabled && preRecs.some(isRealMutation)) {
          drainingPreRecs = true;
          let needsScan = true;
          try { needsScan = instant(preRecs)?.needsScan !== false; } catch {}
          finally { drainingPreRecs = false; }
          if (needsScan) schedule(60);
        }
      }
    }
  }

  const shouldSkipShimmer = () =>
    !!window.__matAndroidInk || isTimedQuiz() || navigator.onLine === false || Date.now() < retryAfter || errors > 0;
  const deferredShimmers = new Map();
  let deferredShimmerTid = 0;

  function clearLoading(u) {
    if (!u || !u.classList) return;
    deferredShimmers.delete(u);
    const tid = loadTimers.get(u);
    if (tid) { clearTimeout(tid); loadTimers.delete(u); }
    u.classList.remove('mat-tr-loading', 'mat-tr-rel', 'mat-tr-1line');
    u.style.removeProperty('--mat-lh');
    u.style.removeProperty('--mat-bar');
    u.style.removeProperty('--mat-pt');
    u.style.removeProperty('--mat-pr');
    u.style.removeProperty('--mat-pb');
    u.style.removeProperty('--mat-pl');
  }

  function flushDeferredShimmers() {
    deferredShimmerTid = 0;
    if (!deferredShimmers.size) return;
    const list = Array.from(deferredShimmers.entries());
    deferredShimmers.clear();
    if (!enabled || shouldSkipShimmer()) return;
    withMutating(() => {
      for (const [u, info] of list) {
        if (!u.isConnected || u.classList.contains('mat-tr-loading')) continue;
        const d = done.get(u);
        if (d && ownText(u, d.atomicSet) === d.text) continue;
        applyLoading(u, info.m, info.ttl);
      }
    });
  }

  function scheduleDeferredShimmers(entries) {
    if (!entries.length || shouldSkipShimmer()) return;
    for (const [u, m, ttl] of entries) deferredShimmers.set(u, { m, ttl });
    if (!deferredShimmerTid) deferredShimmerTid = setTimeout(flushDeferredShimmers, 25);
  }

  function measureLoading(u) {
    if (shouldSkipShimmer()) return null;
    if (!u || !u.classList || u.classList.contains('mat-tr-loading')) return null;
    if (u === document.body || u.id === 'wrap' || u.id === 'content' || u.id === 'stepsFrame') return null;
    if (u.matches(SKIP_SKEL)) return null;
    if (u.querySelector(INNER_BLOCK_OR_CTRL)) return null;
    const r = u.getBoundingClientRect();
    if (r.width < 24 || r.height < 10 || r.height > 520) return null;

    const cs = getComputedStyle(u);
    const fs = parseFloat(cs.fontSize) || 16;
    const lh = parseFloat(cs.lineHeight) || fs * 1.45;
    const pt = parseFloat(cs.paddingTop) || 0;
    const pb = parseFloat(cs.paddingBottom) || 0;
    const contentH = Math.max(0, r.height - pt - pb);
    return {
      needsRel: cs.position === 'static',
      lh: `${lh.toFixed(1)}px`,
      bar: `${Math.max(8, Math.round(fs * 0.64))}px`,
      pt: `${Math.max(2, Math.round(pt))}px`,
      pr: `${Math.round(parseFloat(cs.paddingRight) || 0)}px`,
      pb: `${Math.max(2, Math.round(pb))}px`,
      pl: `${Math.round(parseFloat(cs.paddingLeft) || 0)}px`,
      is1Line: contentH <= lh * 1.55,
    };
  }

  function applyLoading(u, m, ttlMs = 12000) {
    if (!u || !m) return;
    if (m.needsRel) u.classList.add('mat-tr-rel');
    u.style.setProperty('--mat-lh', m.lh);
    u.style.setProperty('--mat-bar', m.bar);
    u.style.setProperty('--mat-pt', m.pt);
    u.style.setProperty('--mat-pr', m.pr);
    u.style.setProperty('--mat-pb', m.pb);
    u.style.setProperty('--mat-pl', m.pl);
    u.classList.toggle('mat-tr-1line', m.is1Line);
    u.classList.add('mat-tr-loading');

    const prev = loadTimers.get(u);
    if (prev) clearTimeout(prev);
    loadTimers.set(u, setTimeout(() => withMutating(() => clearLoading(u)), ttlMs));
  }

  // Единый коалесцирующий таймер снятия .mat-tr-reveal на десктопе (на Android reveal отключён)
  const revealQueue = new Map();
  let revealCleanTimer = 0;
  function flushRevealCleanup() {
    revealCleanTimer = 0;
    const now = performance.now();
    const expired = [];
    let nextDelay = Infinity;
    for (const [el, exp] of revealQueue) {
      if (exp <= now + 16) {
        expired.push(el);
        revealQueue.delete(el);
      } else {
        const d = exp - now;
        if (d < nextDelay) nextDelay = d;
      }
    }
    if (expired.length) {
      withMutating(() => {
        for (const el of expired) el.classList.remove('mat-tr-reveal');
      });
    }
    if (revealQueue.size && Number.isFinite(nextDelay)) {
      revealCleanTimer = setTimeout(flushRevealCleanup, Math.max(16, Math.ceil(nextDelay)));
    }
  }
  function scheduleRevealCleanup(u) {
    revealQueue.set(u, performance.now() + 280);
    if (!revealCleanTimer) revealCleanTimer = setTimeout(flushRevealCleanup, 280);
  }

  // Фаза 1 (READ-ONLY): сериализация, проверка и сборка пробы без единой записи в живой DOM
  function prepareApply(item, canonTr, reveal, displayCache, wordsCache, invalidKeys, fromLocal = false) {
    const { u, src, canonSrc, canon } = item;
    const cacheKey = canonSrc || src;
    const wasLoading = u.classList.contains('mat-tr-loading');
    if (!u.isConnected) return { status: 'skip', u, wasLoading };
    if (isDirectActiveEdit(u)) {
      if (fromLocal) return { status: 'edit', u, wasLoading, cacheDirty: false };
      const changed = trCache.get(cacheKey) !== canonTr;
      putTrCache(cacheKey, canonTr);
      return { status: 'edit', u, wasLoading, cacheDirty: changed };
    }
    // Не подменяем DOM под нажатым пальцем/стилусом — дожидаемся pointerup, чтобы не съесть клик!
    if (activePointerTarget && (u === activePointerTarget || u.contains(activePointerTarget))) {
      let changed = false;
      if (!fromLocal) {
        changed = trCache.get(cacheKey) !== canonTr;
        putTrCache(cacheKey, canonTr);
      }
      deferredApplies.set(u, [item, canonTr, reveal, fromLocal]);
      return { status: 'defer', u, wasLoading, cacheDirty: changed };
    }
    const prevActive = document.activeElement;
    const restoreFocus = prevActive && prevActive !== u && u.contains(prevActive);
    let selStart = null, selEnd = null;
    if (restoreFocus && (prevActive.tagName === 'INPUT' || prevActive.tagName === 'TEXTAREA')) {
      try { selStart = prevActive.selectionStart; selEnd = prevActive.selectionEnd; } catch {}
    }
    const cur = serialize(u, displayCache, wordsCache);
    if (cur.src !== src) return { status: 'mismatch', u, wasLoading };
    const nodes = cur.nodes;
    const groups = nodes.groups || new Set();
    const atomicSet = new Set();
    nodes.forEach((n, i) => { if (!groups.has(i)) atomicSet.add(n); });
    const orig = Array.from(u.childNodes);
    const origKids = nodes.map((n, i) => (groups.has(i) ? Array.from(n.childNodes) : null));
    const tr = canon ? uncanonicalizeTr(canonTr, canon) : canonTr;
    const clones1 = nodes.map((n) => n.cloneNode(false)); clones1.top = nodes.top; clones1.groups = nodes.groups;
    let useRepair = false;
    let probe = build(tr, clones1, false, src, displayCache);
    if (!probe.complete) {
      // Сначала пробуем безопасный top-level repair — НЕ удаляем рабочий перевод из SQLite!
      const clones2 = nodes.map((n) => n.cloneNode(false)); clones2.top = nodes.top; clones2.groups = nodes.groups;
      const repairedProbe = build(tr, clones2, true, src, displayCache);
      if (repairedProbe.complete) {
        probe = repairedProbe;
        useRepair = true;
      }
    }
    if (!probe.complete) {
      bumpFailCount(fails, u, src);
      const deleted = fromLocal ? false : trCache.delete(cacheKey);
      if (invalidKeys && !fromLocal) invalidKeys.push(cacheKey);
      return { status: 'fail', u, wasLoading, cacheDirty: deleted };
    }
    const shouldReveal = !window.__matAndroidInk && (reveal || wasLoading) && u.id !== 'i1122' && u.id !== 'i919' && !u.closest(TIMER_SEL);
    return {
      status: 'ready', u, src, cacheKey, canonTr, tr, nodes, groups, atomicSet,
      orig, origKids, useRepair, restoreFocus, prevActive, selStart, selEnd, shouldReveal, fromLocal,
    };
  }

  // Фаза 2 (WRITE-ONLY): мутация DOM без последующих getComputedStyle (0 Stylo flush на элемент)
  function commitPreparedApply(p, displayCache) {
    const { u, src, cacheKey, canonTr, tr, nodes, groups, atomicSet, orig, origKids, useRepair, restoreFocus, prevActive, selStart, selEnd, shouldReveal, fromLocal } = p;
    clearLoading(u);
    if (!u.isConnected) return false;
    const { frag } = build(tr, nodes, useRepair, src, displayCache);
    u.replaceChildren(frag);
    if (restoreFocus && prevActive.isConnected && document.activeElement !== prevActive) {
      try {
        prevActive.focus({ preventScroll: true });
        if (selStart != null && selEnd != null) prevActive.setSelectionRange(selStart, selEnd);
      } catch {}
    }
    if (shouldReveal) {
      u.classList.add('mat-tr-reveal');
      scheduleRevealCleanup(u);
    }
    done.set(u, { src, tr, nodes, groups, atomicSet, orig, origKids, text: ownText(u, atomicSet, displayCache), repair: useRepair });
    let cacheChanged = false;
    if (!fromLocal) {
      cacheChanged = trCache.get(cacheKey) !== canonTr;
      putTrCache(cacheKey, canonTr);
    }
    all.add(u);
    return cacheChanged ? 'cached' : 'unchanged';
  }

  function applyBatch(pairs, displayCache = new Map(), wordsCache = new Map()) {
    if (!pairs.length) return { applied: 0, deferred: 0, missed: false };
    const ready = [];
    const clearOnly = [];
    const invalidKeys = [];
    const seenU = new Set();
    let missed = false;
    let deferred = 0;
    let cacheDirty = false;
    for (let i = 0; i < pairs.length; i++) {
      const [item, canonTr, reveal = false, fromLocal = false] = pairs[i];
      if (!item || seenU.has(item.u)) continue;
      seenU.add(item.u);
      const p = prepareApply(item, canonTr, reveal, displayCache, wordsCache, invalidKeys, fromLocal);
      if (p.cacheDirty) cacheDirty = true;
      if (p.status === 'ready') {
        ready.push(p);
      } else if (p.status === 'defer') {
        deferred++;
        if (p.wasLoading) clearOnly.push(p.u);
      } else {
        if (p.wasLoading) clearOnly.push(p.u);
        if (p.status !== 'skip') missed = true;
      }
    }
    if (invalidKeys.length) {
      Promise.resolve(api.runtime.sendMessage({ type: 'invalidate', sources: invalidKeys })).catch(() => {});
    }
    let applied = 0;
    if (ready.length || clearOnly.length) {
      withMutating(() => {
        for (const u of clearOnly) clearLoading(u);
        if (ready.length) {
          keepScroll(() => {
            for (const p of ready) {
              const res = commitPreparedApply(p, displayCache);
              if (res) {
                applied++;
                if (res === 'cached') cacheDirty = true;
              } else {
                missed = true;
              }
            }
          });
        }
      });
    }
    if (cacheDirty) saveSessionCache();
    return { applied, deferred, missed };
  }

  function apply(item, canonTr, reveal = false, fromLocal = false) {
    const res = applyBatch([[item, canonTr, reveal, fromLocal]]);
    return res.applied > 0 || res.deferred > 0;
  }

  function showOriginal(u, force = false) {
    const d = done.get(u);
    if (!d || ownText(u, d.atomicSet) !== d.text || d.nodes.some((n) => !n.isConnected || !u.contains(n))) {
      done.delete(u);
      all.delete(u);
      return;
    }
    if (!force && document.activeElement && u.contains(document.activeElement)) return;
    try {
      // Detach group elements first so inverted model nesting (<g1><g0/></g1>) never triggers HierarchyRequestError
      d.nodes.forEach((n, i) => { if (d.groups.has(i)) n.remove(); });
      d.nodes.forEach((n, i) => { if (d.groups.has(i) && d.origKids[i]) n.replaceChildren(...d.origKids[i]); });
      u.replaceChildren(...d.orig);
      d.text = ownText(u, d.atomicSet);
    } catch {
      done.delete(u);
      all.delete(u);
    }
  }
  function showTranslation(u) {
    const d = done.get(u);
    if (!d || ownText(u, d.atomicSet) !== d.text || d.nodes.some((n) => !n.isConnected || !u.contains(n))) {
      done.delete(u);
      all.delete(u);
      return;
    }
    if (document.activeElement && u.contains(document.activeElement)) return;
    try {
      const { frag } = build(d.tr, d.nodes, d.repair, d.src);
      u.replaceChildren(frag);
      d.text = ownText(u, d.atomicSet);
    } catch {
      done.delete(u);
      all.delete(u);
    }
  }

  const near = (u) => {
    const r = u.getBoundingClientRect();
    return r.bottom > -innerHeight && r.top < innerHeight * 2.5 && r.width > 0;
  };
  const SCROLL_ANCHOR_SKIP = '#header, #topBarContainer, #mat-badge, #mat-err-pill, #mat-nav, #mat-nav-btn, #mat-toc-btn, [data-mat-draw], [data-mat-cheat], [data-mat-calc], [data-mat-gem], [data-mat-toast]';
  let adjustingScroll = false;
  function hasFixedOrChromeAncestor(el) {
    for (let cur = el; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
      if (cur.matches?.(SCROLL_ANCHOR_SKIP)) return true;
      const pos = getComputedStyle(cur).position;
      if (pos === 'fixed' || pos === 'sticky') return true;
    }
    return false;
  }
  // Перевод меняет высоту абзацев, и всё ниже изменённого прыгает. Перед вставкой запоминаем блок у верха
  // экрана и после неё прокручиваем страницу так, чтобы он остался на месте (Safari не умеет
  // overflow-anchor сам). Блоки-единицы перевода при этом не удаляются — меняются только их дети.
  function keepScroll(fn) {
    if (scrollY < 1) return fn();
    const y = Math.max(96, Math.min(160, innerHeight * 0.35));
    const hits = typeof document.elementsFromPoint === 'function'
      ? document.elementsFromPoint(innerWidth / 2, y)
      : [document.elementFromPoint(innerWidth / 2, y)].filter(Boolean);
    let anchor = null;
    for (const hit of hits) {
      if (!hit || hit === document.body || hit === document.documentElement) continue;
      if (hasFixedOrChromeAncestor(hit)) continue;
      let el = hit;
      while (el && el !== document.body && !isBlock(el)) el = el.parentElement;
      if (el && el !== document.body && el !== document.documentElement && !hasFixedOrChromeAncestor(el)) {
        anchor = el;
        break;
      }
    }
    const before = anchor?.getBoundingClientRect().top;
    try { return fn(); } finally {
      if (anchor?.isConnected) {
        const d = anchor.getBoundingClientRect().top - before;
        if (Math.abs(d) >= 1) {
          adjustingScroll = true;
          scrollBy({ left: 0, top: d, behavior: 'instant' });
          requestAnimationFrame(() => { adjustingScroll = false; });
        }
      }
    }
  }

  function measurePriority(u) {
    const r = u.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return { prio: 0, dist: 1e9 };
    const strictlyOnScreen = r.bottom > 0 && r.top < innerHeight;
    if (strictlyOnScreen) {
      const inActiveQ = !!u.closest(ACTIVE_Q_SEL) && !u.closest(EXPLAN_SEL);
      return { prio: inActiveQ ? 4 : 3, dist: Math.max(0, r.top) };
    }
    if (r.bottom > -200 && r.top < innerHeight + 400) return { prio: 2, dist: Math.abs(r.top) };
    return { prio: 1, dist: Math.abs(r.top) };
  }
  const inView = (u) => measurePriority(u).prio >= 2;

  async function sha1Hex(s) {
    const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function lookupPersistentCache(items) {
    if (!items.length) return [];
    let tid = 0;
    try {
      const work = (async () => {
        const keysSrc = items.map((it) => it.canonSrc || it.src);
        if (!window.__matAndroidInk && globalThis.crypto?.subtle && api.storage?.local) {
          const prefix = `t:gemini:${targetLang}:`;
          const keys = await Promise.all(keysSrc.map((s) => sha1Hex(s).then((h) => prefix + h)));
          const cached = await api.storage.local.get(keys);
          return keys.map((k) => cached[k] ?? null);
        }
        const res = await api.runtime.sendMessage({ type: 'cacheGet', sources: keysSrc });
        return res?.ok ? res.t : [];
      })();
      return await Promise.race([
        work.catch(() => []),
        new Promise((res) => { tid = setTimeout(() => res([]), 2500); }),
      ]);
    } catch {
      return [];
    } finally {
      clearTimeout(tid);
    }
  }

  function registerInFlightSrcs(keys) {
    const entries = [];
    for (const k of keys) {
      if (inFlightSrcs.has(k)) continue;
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      inFlightSrcs.set(k, promise);
      entries.push({ k, promise, resolve, settled: false });
    }
    return entries;
  }
  function settleInFlightSrcs(entries, lookupFn) {
    for (const e of entries) {
      if (e.settled) continue;
      e.settled = true;
      if (inFlightSrcs.get(e.k) === e.promise) inFlightSrcs.delete(e.k);
      try { e.resolve(lookupFn ? (lookupFn(e.k) ?? null) : null); } catch {}
    }
  }
  function applyPrewarmRateLimit(errMsg) {
    const s = String(errMsg || '');
    if (!s || FATAL_AUTH_RE.test(s)) return;
    const pauseM = /пауза\s+(\d+)\s*с/i.exec(s);
    if (pauseM) {
      const delayMs = Math.min(120000, Math.max(1000, Number(pauseM[1]) * 1000 + 350));
      const now = Date.now();
      retryAfter = Math.max(retryAfter, now + delayMs);
      retryAfterSetAt = now;
      retryAfterIsRateLimit = true;
      if (enabled && navigator.onLine !== false) armRetryTimer();
    } else if (/\b(429|503)\b|RESOURCE_EXHAUSTED|overloaded/i.test(s)) {
      const now = Date.now();
      retryAfter = Math.max(retryAfter, now + 15000);
      retryAfterSetAt = now;
      retryAfterIsRateLimit = true;
      if (enabled && navigator.onLine !== false) armRetryTimer();
    }
  }

  async function runBatch(batch) {
    const gen = generation;
    const batchStartedAt = Date.now();
    inFlight++; render();
    // Дедупликация одинаковых canonSrc внутри батча — 0 дублирующихся строк в Gemini API
    const uniqueSrcs = [];
    const srcToIdx = new Map();
    const itemMap = [];
    for (const b of batch) {
      const key = b.canonSrc || b.src;
      let idx = srcToIdx.get(key);
      if (idx === undefined) {
        idx = uniqueSrcs.length;
        srcToIdx.set(key, idx);
        uniqueSrcs.push(key);
      }
      itemMap.push(idx);
    }
    const flightEntries = registerInFlightSrcs(uniqueSrcs);
    let rpcTid = 0;
    try {
      const res = await Promise.race([
        api.runtime.sendMessage({ type: 'translate', sources: uniqueSrcs }),
        new Promise((_, rej) => { rpcTid = setTimeout(() => rej(new Error('перевод не ответил за 102 с')), 102000); }),
      ]);
      if (gen !== generation) return;
      if (!res?.ok) throw new Error(res?.error || 'нет ответа от расширения');
      settleInFlightSrcs(flightEntries, (k) => {
        const idx = srcToIdx.get(k);
        return idx !== undefined ? (res.t?.[idx] || null) : null;
      });
      const anySucceeded = batch.some((b, i) => !!res.t[itemMap[i]]);
      let missed = false;
      const pairs = [];
      batch.forEach((b, i) => {
        const tr = res.t[itemMap[i]];
        if (tr && enabled && b.u.isConnected) {
          pairs.push([b, tr, true]);
        } else if (!tr && b.u.isConnected) {
          if (!anySucceeded) bumpFailCount(netFails, b.u, b.src, NET_FAIL_DECAY_MS);
          missed = true;
        }
      });
      if (pairs.length) {
        const r = applyBatch(pairs);
        if (r.missed) missed = true;
      }
      if (!(retryAfterIsRateLimit && Date.now() < retryAfter && batchStartedAt < retryAfterSetAt)) {
        errors = 0; lastError = ''; errPillDismissedFor = ''; retryAfter = 0;
        retryAfterSetAt = 0; retryAfterIsRateLimit = false;
        clearTimeout(retryTimer); retryTimer = 0;
      }
      if (missed && enabled) schedule(250);
    } catch (e) {
      settleInFlightSrcs(flightEntries, null);
      const errMsg = String(e?.message || e || '');
      if (/^Canceled\b/i.test(errMsg)) {
        if (gen === generation && enabled) schedule(150);
        return;
      }
      if (gen === generation) {
        errors++; lastError = errMsg; console.warn('[MA translator]', e);
        const isOffline = navigator.onLine === false;
        const isFatalAuth = FATAL_AUTH_RE.test(lastError);
        const pauseM = /пауза\s+(\d+)\s*с/i.exec(lastError);
        const isRateLimit = !isFatalAuth && (!!pauseM || /\b(?:429|503)\b|RESOURCE_EXHAUSTED/i.test(lastError));
        const isTransient = !isFatalAuth && (!!pauseM || /\b(429|500|502|503|504)\b|RESOURCE_EXHAUSTED|overloaded|timed out|timeout|таймаут|не ответил|Нет сети|не удалось получить ответ|Native port|ConnectionShutdown|ProtocolException|ClosedChannel|StreamReset|deadline|не JSON|EOF|unexpected end|reset|abort|resolve|UnknownHost|connect|SSL|socket|broken pipe|network|Failed to fetch|Canceled|disconnect|message port closed|Receiving end/i.test(lastError));
        if (!isOffline && !isTransient) {
          batch.forEach((b) => bumpFailCount(netFails, b.u, b.src, NET_FAIL_DECAY_MS));
        }
        let delayMs;
        if (isFatalAuth) {
          delayMs = 120000;
        } else if (pauseM) {
          errors = 1;
          delayMs = Math.min(120000, Math.max(1000, Number(pauseM[1]) * 1000 + 350));
        } else {
          delayMs = Math.min(45000, 3000 * (2 ** Math.min(errors - 1, 4)));
        }
        const now = Date.now();
        retryAfter = Math.max(retryAfter, now + delayMs);
        if (isRateLimit) {
          retryAfterSetAt = now;
          retryAfterIsRateLimit = true;
        }
        if (enabled && !isFatalAuth) {
          if (isOffline) armOfflineWatchdog();
          else armRetryTimer();
        }
      }
    } finally {
      clearTimeout(rpcTid);
      settleInFlightSrcs(flightEntries, null);
      if (gen === generation) {
        withMutating(() => batch.forEach((b) => { pending.delete(b.u); clearLoading(b.u); }));
        inFlight = Math.max(0, inFlight - 1);
        if (inFlight === 0 && queue.length === 0) didFirstBatch = false;
        render();
        scheduleIdlePrewarm();
      } else if (enabled) {
        schedule(0);
      }
    }
  }

  function armOfflineWatchdog() {
    if (!enabled) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = 0;
      if (!enabled) return;
      if (navigator.onLine === false) {
        if (errors > 0 || queue.length > 0) armOfflineWatchdog();
        return;
      }
      if (lastError && FATAL_AUTH_RE.test(lastError)) {
        render();
        return;
      }
      if (retryAfterIsRateLimit && Date.now() < retryAfter) {
        render();
        if (enabled) armRetryTimer();
        return;
      }
      errors = 0; lastError = ''; errPillDismissedFor = ''; retryAfter = 0;
      retryAfterSetAt = 0; retryAfterIsRateLimit = false;
      render();
      pump();
      schedule(0);
    }, 5000);
  }

  function armRetryTimer() {
    if (!enabled) return;
    if (navigator.onLine === false) {
      armOfflineWatchdog();
      return;
    }
    clearTimeout(retryTimer);
    const wait = Math.max(200, retryAfter - Date.now());
    retryTimer = setTimeout(() => {
      retryTimer = 0;
      if (!enabled) return;
      if (navigator.onLine === false) {
        armOfflineWatchdog();
        return;
      }
      pump();
      schedule(0);
    }, wait);
  }

  function isHiddenQuestionOrStep(u) {
    const container = u?.closest?.('#questions .question, #stepsFrame .step');
    return !!(container && container.offsetWidth === 0 && container.offsetHeight === 0);
  }

  let queue = [];
  function pump() {
    if (!enabled) return;
    if (navigator.onLine === false) {
      if (queue.length && !retryTimer) armOfflineWatchdog();
      return;
    }
    if (Date.now() < retryAfter) {
      if (queue.length && !retryTimer) armRetryTimer();
      return;
    }
    const gen = generation;
    const maxConc = window.__matLowNet ? 1 : CONCURRENCY;
    while (inFlight < maxConc && queue.length) {
      const batch = [];
      const instantHits = [];
      let chars = 0;
      const firstPrio = queue[0]?.prio || 0;
      const firstInView = firstPrio >= 2;
      const isFirst = !didFirstBatch && firstPrio >= 3;
      const maxUnits = isFirst ? FIRST_VIEW_UNITS : (firstInView ? VIEW_UNITS : BATCH_UNITS);
      const maxChars = isFirst ? FIRST_VIEW_CHARS : (firstInView ? VIEW_CHARS : BATCH_CHARS);
      while (queue.length) {
        const it = queue[0];
        if (!it.u.isConnected || isHiddenQuestionOrStep(it.u)) {
          queue.shift();
          pending.delete(it.u);
          clearLoading(it.u);
          continue;
        }
        const key = it.canonSrc || it.src;
        const localTr = localFastTranslate(key);
        if (it.timerOnly || isTimerFirewallNode(it.u)) {
          queue.shift();
          pending.delete(it.u);
          clearLoading(it.u);
          if (localTr) instantHits.push([it, localTr, false, true]);
          continue;
        }
        const cached = localTr || trCache.get(key);
        if (cached) {
          queue.shift();
          pending.delete(it.u);
          instantHits.push([it, cached, false, !!localTr]);
          continue;
        }
        const existingFlight = inFlightSrcs.get(key);
        if (existingFlight) {
          queue.shift();
          existingFlight.then((tr) => {
            if (gen !== generation) return;
            if (tr && enabled && it.u.isConnected) {
              const r = applyBatch([[it, tr, true]]);
              if (r.missed && enabled) schedule(250);
            } else if (enabled && it.u.isConnected) {
              schedule(250);
            }
          }).finally(() => {
            if (gen === generation) withMutating(() => { pending.delete(it.u); clearLoading(it.u); });
          });
          continue;
        }
        if (firstPrio >= 3 && batch.length >= 10 && (it.prio || 0) < 3) break;
        if (batch.length && (batch.length >= maxUnits || chars + key.length > maxChars)) break;
        queue.shift();
        batch.push(it);
        chars += key.length;
      }
      if (instantHits.length) {
        applyBatch(instantHits);
      }
      if (batch.length) {
        didFirstBatch = true;
        runBatch(batch).then(() => { if (gen === generation) pump(); });
      }
    }
  }

  let lastContentHref = location.href.split('#')[0];
  function checkDesktopRoute() {
    if (window.__matAndroidInk) return false;
    const cur = location.href.split('#')[0];
    if (cur === lastContentHref) return false;
    lastContentHref = cur;
    window.__matContent?.onRouteChange?.();
    return true;
  }

  async function scan() {
    checkDesktopRoute();
    if (!enabled || !document.body) return;
    const gen = generation;
    feedify();
    whyScan();
    const items = collect(document.body);
    if (items.rawTexUnits?.length) {
      let minRetry = Infinity;
      for (const { u, src } of items.rawTexUnits) {
        const c = getFailCount(rawTexTries, u, src);
        if (c < 5) {
          bumpFailCount(rawTexTries, u, src);
          if (c < minRetry) minRetry = c;
        }
      }
      if (minRetry < 5) {
        clearTimeout(rawTexTimer);
        rawTexTimer = setTimeout(() => schedule(0), 450 * (minRetry + 1));
      }
    }
    if (!items.length) {
      scheduleIdlePrewarm();
      return;
    }

    const missMem = [];
    const syncHits = [];
    for (const it of items) {
      const key = it.canonSrc || it.src;
      const localTr = localFastTranslate(key);
      if (it.timerOnly || isTimerFirewallNode(it.u)) {
        if (localTr) syncHits.push([it, localTr, false, true]);
        continue;
      }
      const cached = localTr || trCache.get(key);
      if (cached) syncHits.push([it, cached, false, !!localTr]);
      else {
        pending.add(it.u);
        missMem.push(it);
      }
    }

    const stillMiss = missMem;

    let missed = false;
    if (syncHits.length) {
      const r = applyBatch(syncHits);
      if (r.missed) missed = true;
    }
    if (!stillMiss.length) {
      if (missed && enabled) schedule(250);
      else scheduleIdlePrewarm();
      return;
    }

    // Сначала достаём готовое из storage.local / SQLite (~0.5–3 мс) — без очереди к Gemini
    const hits = await lookupPersistentCache(stillMiss);
    if (!enabled || gen !== generation) {
      if (gen === generation) {
        withMutating(() => stillMiss.forEach((it) => { pending.delete(it.u); clearLoading(it.u); }));
      }
      if (gen !== generation && enabled) schedule(0);
      return;
    }

    // Двухфазный READ -> WRITE (0 layout thrashing и 0 Stylo flush между apply)
    const scanDisplayCache = new Map();
    const scanWordsCache = new Map();
    const preparedApply = [];
    const clearOnlyApply = [];
    const invalidKeys = [];
    const toLoad = [];
    const toExtend = [];
    const todo = [];
    const dead = [];
    const skipShimmer = shouldSkipShimmer();
    let cacheDirty = false;
    stillMiss.forEach((it, i) => {
      if (!it.u.isConnected || isTimerFirewallNode(it.u) || isHiddenQuestionOrStep(it.u)) { dead.push(it); return; }
      if (hits[i]) {
        pending.delete(it.u);
        const p = prepareApply(it, hits[i], false, scanDisplayCache, scanWordsCache, invalidKeys);
        if (p.cacheDirty) cacheDirty = true;
        if (p.status === 'ready') preparedApply.push(p);
        else {
          if (p.wasLoading) clearOnlyApply.push(p.u);
          if (p.status !== 'defer' && p.status !== 'skip') missed = true;
        }
      } else {
        if (serialize(it.u, scanDisplayCache, scanWordsCache).src !== it.src) {
          dead.push(it);
          missed = true;
          return;
        }
        const mp = measurePriority(it.u);
        it.prio = mp.prio;
        it.dist = mp.dist;
        if (mp.prio >= 2 && !skipShimmer) {
          if (it.u.classList.contains('mat-tr-loading')) {
            toExtend.push(it.u);
          } else {
            const m = measureLoading(it.u);
            if (m) toLoad.push([it.u, m]);
          }
        }
        todo.push(it);
      }
    });
    if (invalidKeys.length) {
      Promise.resolve(api.runtime.sendMessage({ type: 'invalidate', sources: invalidKeys })).catch(() => {});
    }

    withMutating(() => {
      for (const it of dead) { pending.delete(it.u); clearLoading(it.u); }
      for (const u of clearOnlyApply) clearLoading(u);
      if (preparedApply.length) {
        keepScroll(() => {
          for (const p of preparedApply) {
            const res = commitPreparedApply(p, scanDisplayCache);
            if (res) {
              if (res === 'cached') cacheDirty = true;
            } else {
              missed = true;
            }
          }
        });
      }
      for (const [u, m] of toLoad) applyLoading(u, m, 12000);
      for (const u of toExtend) {
        const prev = loadTimers.get(u);
        if (prev) clearTimeout(prev);
        loadTimers.set(u, setTimeout(() => withMutating(() => clearLoading(u)), 12000));
      }
    });
    if (cacheDirty) saveSessionCache();
    if (missed && enabled) schedule(250);
    if (!todo.length) {
      scheduleIdlePrewarm();
      return;
    }

    const keptQueue = [];
    for (const q of queue) {
      if (!q.u.isConnected || isHiddenQuestionOrStep(q.u)) {
        pending.delete(q.u);
        clearLoading(q.u);
        continue;
      }
      const mp = measurePriority(q.u);
      q.prio = mp.prio;
      q.dist = mp.dist;
      keptQueue.push(q);
    }
    queue = keptQueue;
    queue.push(...todo);
    queue.sort((a, b) => ((b.prio || 0) - (a.prio || 0)) || ((a.dist ?? 1e9) - (b.dist ?? 1e9)));
    if (!isTimedQuiz() && !didFirstBatch && items.rawTexUnits?.length > 0 && todo.length > 0 && todo.length <= 6 && !didRawTexSettle) {
      didRawTexSettle = true;
      clearTimeout(rawTexSettleTimer);
      rawTexSettleTimer = setTimeout(() => {
        rawTexSettleTimer = 0;
        if (enabled && gen === generation) {
          runScan();
          pump();
        }
      }, 220);
      return;
    }
    if (rawTexSettleTimer) {
      if (!isTimedQuiz() && !didFirstBatch && queue.length <= 6 && items.rawTexUnits?.length > 0) return;
      clearTimeout(rawTexSettleTimer);
      rawTexSettleTimer = 0;
    }
    pump();
  }

  // Фоновый idle-предперевод 1–2 следующих скрытых шагов урока/квиза + префетч /graphics/* на Android (и на Desktop в Timed Quiz)
  let idlePrewarmTimer = 0;
  let idlePrewarmGen = -1;
  const prewarmedHidden = new Set();
  const prefetchedGraphics = new Set();
  function scheduleIdlePrewarm() {
    if ((!window.__matAndroidInk && !isTimedQuiz()) || LAZY || !enabled || errors > 0) return;
    if (inFlight > 0 || queue.length > 0 || idlePrewarmGen === generation) return;
    if (Date.now() < retryAfter) return;
    clearTimeout(idlePrewarmTimer);
    idlePrewarmTimer = setTimeout(runIdlePrewarm, 1800);
  }
  function blockOfInHiddenRoot(node, rootStep, displayCache, blockCache) {
    const p = node.parentElement;
    if (!p || p === document.body) return null;
    if (blockCache.has(p)) return blockCache.get(p);
    let res = null;
    for (let el = p; el && el !== document.body; el = el.parentElement) {
      if (el === rootStep) { res = rootStep; break; }
      const d = getDisplay(el, displayCache);
      if (d === 'none') { res = null; break; }
      if (isBlockDisplay(el, d)) { res = el; break; }
    }
    blockCache.set(p, res);
    return res;
  }
  async function runIdlePrewarm() {
    idlePrewarmTimer = 0;
    if (PII_ROUTE_RE.test(location.pathname)) return;
    if ((!window.__matAndroidInk && !isTimedQuiz()) || LAZY || !enabled || errors > 0 || inFlight > 0 || queue.length > 0 || idlePrewarmGen === generation) return;
    if (document.hidden || navigator.onLine === false || Date.now() < retryAfter) return;
    const gen = generation;
    const maxSteps = window.__matLowNet ? 1 : 2;
    const maxUnits = window.__matLowNet ? 8 : 12;
    const maxChars = window.__matLowNet ? 1400 : 2200;
    const steps = Array.from(document.querySelectorAll('#stepsFrame div.step, #questions div.question'));
    if (steps.length < 2) return;
    const hiddenNext = [];
    let sawVisible = false;
    for (const st of steps) {
      const vis = st.offsetWidth > 0 && st.offsetHeight > 0;
      if (vis) { sawVisible = true; continue; }
      if (sawVisible) {
        hiddenNext.push(st);
        if (hiddenNext.length >= maxSteps) break;
      }
    }
    if (!hiddenNext.length) return;
    // Префетч картинок /graphics/* из следующих шагов (попадают в дисковый кэш GeckoView)
    for (const st of hiddenNext) {
      for (const img of st.querySelectorAll('img[src]')) {
        const s = img.getAttribute('src');
        if (!s || prefetchedGraphics.has(s)) continue;
        try {
          const u = new URL(s, location.href);
          if ((u.origin === location.origin || (u.protocol === 'https:' && u.hostname === 'assets.mathacademy.com')) && u.pathname.startsWith('/graphics/')) {
            prefetchedGraphics.add(s);
            const im = new Image();
            im.src = u.href;
          }
        } catch {}
      }
    }
    // Собираем текстовые блоки скрытых шагов тем же путём blockOf + serialize + canonicalizeSrc, что и collect()
    if (prewarmedHidden.size > 400) prewarmedHidden.clear();
    if (prefetchedGraphics.size > 200) prefetchedGraphics.clear();
    const preDisplayCache = new Map();
    const preBlockCache = new Map();
    const preWordsCache = new Map();
    const candSrcs = [];
    let chars = 0;
    for (const st of hiddenNext) {
      const units = new Set();
      const w = document.createTreeWalker(st, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => {
          if (n.nodeType === 1) {
            if (n === st) return NodeFilter.FILTER_SKIP;
            if (n.hidden || isAtomicEl(n) || n.style?.display === 'none' || getDisplay(n, preDisplayCache) === 'none') {
              return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_SKIP;
          }
          return hasWords(n.data) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        },
      });
      for (let t; (t = w.nextNode()); ) {
        const u = blockOfInHiddenRoot(t, st, preDisplayCache, preBlockCache);
        if (!u || units.has(u) || isTimerFirewallNode(u) || u.closest(ATOMIC)) continue;
        units.add(u);
      }
      for (const el of units) {
        const { src, nodes } = serialize(el, preDisplayCache, preWordsCache);
        const { canonSrc } = canonicalizeSrc(src, nodes, preDisplayCache);
        const plain = canonSrc.replace(/<[^>]+>/g, '').replace(/&(?:nbsp|amp|lt|gt|quot|#\d+);/gi, ' ');
        const proseOnly = stripLatexProse(plain);
        if (!hasWords(proseOnly) || isSkipPureToken(proseOnly) || isAlreadyRussian(proseOnly) || RAW_TEX.test(plain)) continue;
        if (prewarmedHidden.has(canonSrc) || localFastTranslate(canonSrc) || trCache.get(canonSrc)) continue;
        prewarmedHidden.add(canonSrc);
        candSrcs.push(canonSrc);
        chars += canonSrc.length;
        if (candSrcs.length >= maxUnits || chars >= maxChars) break;
      }
      if (candSrcs.length >= maxUnits || chars >= maxChars) break;
    }
    if (!candSrcs.length) return;
    idlePrewarmGen = gen;
    let toFetch = candSrcs;
    let flightEntries = [];
    let countedInFlight = false;
    let rpcTid = 0;
    try {
      const cached = await lookupPersistentCache(candSrcs.map((canonSrc) => ({ canonSrc })));
      if (gen !== generation) return;
      const misses = [];
      let populated = false;
      for (let i = 0; i < candSrcs.length; i++) {
        if (cached[i]) {
          putTrCache(candSrcs[i], cached[i]);
          populated = true;
        } else {
          misses.push(candSrcs[i]);
        }
      }
      if (populated) saveSessionCache();
      toFetch = misses;
      if (!toFetch.length) return;
      if (window.__matLowNet) {
        toFetch.forEach((k) => prewarmedHidden.delete(k));
        return;
      }
      toFetch = toFetch.filter((k) => !inFlightSrcs.has(k));
      if (!toFetch.length) return;
      if (!enabled || errors > 0 || inFlight > 0 || queue.length > 0 || document.hidden || navigator.onLine === false || Date.now() < retryAfter) {
        toFetch.forEach((k) => prewarmedHidden.delete(k));
        return;
      }
      inFlight++;
      countedInFlight = true;
      render();
      flightEntries = registerInFlightSrcs(toFetch);
      const srcToIdx = new Map(toFetch.map((k, i) => [k, i]));
      const res = await Promise.race([
        api.runtime.sendMessage({ type: 'translate', sources: toFetch }),
        new Promise((_, rej) => { rpcTid = setTimeout(() => rej(new Error('перевод не ответил за 102 с')), 102000); }),
      ]);
      if (gen !== generation) return;
      if (res?.ok && Array.isArray(res.t)) {
        settleInFlightSrcs(flightEntries, (k) => {
          const idx = srcToIdx.get(k);
          return idx !== undefined ? (res.t[idx] || null) : null;
        });
        if (enabled) {
          let savedAny = false;
          toFetch.forEach((k, i) => { if (res.t[i]) { putTrCache(k, res.t[i]); savedAny = true; } });
          if (savedAny) saveSessionCache();
        } else {
          toFetch.forEach((k) => prewarmedHidden.delete(k));
        }
      } else {
        settleInFlightSrcs(flightEntries, null);
        toFetch.forEach((k) => prewarmedHidden.delete(k));
        applyPrewarmRateLimit(res?.error);
      }
    } catch (err) {
      settleInFlightSrcs(flightEntries, null);
      if (gen === generation) {
        toFetch.forEach((k) => prewarmedHidden.delete(k));
        applyPrewarmRateLimit(err?.message || err);
      }
    } finally {
      clearTimeout(rpcTid);
      settleInFlightSrcs(flightEntries, null);
      if (idlePrewarmGen === gen) idlePrewarmGen = -1;
      if (countedInFlight && gen === generation) {
        inFlight = Math.max(0, inFlight - 1);
        render();
        if (enabled && queue.length > 0) pump();
      }
    }
  }

  let timer = 0, rafId = 0, scheduleFirstAt = 0, lastScanAt = 0, lastScrollAt = 0, scanning = false, rescanQueued = false;
  addEventListener('scroll', () => { if (!adjustingScroll) lastScrollAt = performance.now(); }, { passive: true });

  async function runScan() {
    if (scanning) { rescanQueued = true; return; }
    scanning = true;
    lastScanAt = performance.now();
    try {
      await scan();
    } finally {
      // Чистим detached DOM-узлы из сильного Set all, чтобы WeakMap done не держал старые шаги/SVG в памяти GeckoView/браузера
      if (all.size > 80) {
        for (const el of all) {
          if (!el.isConnected) {
            all.delete(el);
            done.delete(el);
          }
        }
      }
      scanning = false;
      if (rescanQueued && enabled) {
        rescanQueued = false;
        schedule(120);
      }
    }
  }

  // Единый coalesce-планировщик: ms <= 0 мгновенно; для мутаций trailing 150 мс (maxWait 400 мс) без дёрганья во время скролла
  const schedule = (ms = 120) => {
    if (!enabled) return;
    if (ms <= 0) {
      clearTimeout(timer); timer = 0;
      scheduleFirstAt = 0;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      runScan();
      return;
    }
    const now = performance.now();
    if (now - lastScrollAt < 110) {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      clearTimeout(timer);
      scheduleFirstAt = 0;
      timer = setTimeout(() => { timer = 0; runScan(); }, 130);
      return;
    }
    if (rafId) return;
    const delay = ms >= 150 ? ms : 150;
    if (!scheduleFirstAt) scheduleFirstAt = now;
    const remainMax = 400 - (now - scheduleFirstAt);
    clearTimeout(timer);
    if (remainMax <= 0) {
      timer = 0;
      scheduleFirstAt = 0;
      rafId = requestAnimationFrame(() => { rafId = 0; runScan(); });
    } else {
      timer = setTimeout(() => {
        timer = 0;
        scheduleFirstAt = 0;
        runScan();
      }, Math.min(delay, remainMax));
    }
  };

  function isRealMutation(r) {
    const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
    if (!el || el.closest(IGNORE_MUT)) return false;
    if (isTimerFirewallNode(el)) {
      if (r.type === 'characterData') {
        if (!hasWords(r.target.data || '') && !hasWords(el.textContent || '')) return false;
      } else if (r.type === 'childList') {
        const listHasWords = (list) => {
          for (const n of list) if (hasWords(n.textContent || '')) return true;
          return false;
        };
        if (!listHasWords(r.addedNodes) && !listHasWords(r.removedNodes) && !hasWords(el.textContent || '')) return false;
      }
    }
    if (r.type === 'attributes') {
      if (r.attributeName === 'style') {
        const strip = (v) => (v || '').replace(/--m[xy]:[^;]+;?/g, '').replace(/--mat-[a-z]+:[^;]+;?/g, '').trim();
        return strip(r.oldValue) !== strip(el.getAttribute('style'));
      }
      if (r.attributeName === 'class') {
        const strip = (v) => (v || '').replace(/\b(?:mat-tr-(?:loading|rel|1line|reveal)|mq-blink)\b/g, '').replace(/\s+/g, ' ').trim();
        return strip(r.oldValue) !== strip(el.getAttribute('class'));
      }
    }
    return true;
  }

  // До первого paint: мгновенно применяем localFastTranslate / trCache; на десктопе шиммер откладываем на ~25 мс, чтобы хиты из storage.local не мигали
  function instant(recs) {
    const roots = new Set();
    let hasReal = false;
    let allTimerOrChar = true;
    for (const r of recs) {
      if (!isRealMutation(r)) continue;
      hasReal = true;
      const t = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      if (!(r.type === 'characterData' || isTimerFirewallNode(t))) allTimerOrChar = false;
      if (t && t.isConnected && !t.closest(IGNORE_MUT) && t.textContent.length < 16000) roots.add(t);
    }
    if (!roots.size) return { needsScan: hasReal && !allTimerOrChar };

    const collected = [];
    const seen = new Set();
    for (const root of roots) {
      for (const it of collect(root, { includeRawTex: true })) {
        if (!seen.has(it.u)) {
          seen.add(it.u);
          collected.push(it);
        }
      }
    }
    if (!collected.length) return { needsScan: !allTimerOrChar };

    const toApply = [];
    let missCount = 0;
    for (let i = 0; i < collected.length; i++) {
      const it = collected[i];
      const timerOnly = it.timerOnly || isTimerFirewallNode(it.u);
      if (!it.rawTex) {
        const key = it.canonSrc || it.src;
        const localTr = localFastTranslate(key);
        if (timerOnly) {
          if (localTr) toApply.push([it, localTr, true]);
          continue;
        }
        const tr = localTr || trCache.get(key);
        if (tr) { toApply.push([it, tr, !!localTr]); continue; }
      }
      if (!timerOnly) missCount++;
    }

    const toLoad = [];
    if (!shouldSkipShimmer()) {
      for (let i = 0; i < collected.length; i++) {
        const it = collected[i];
        if (it.timerOnly || isTimerFirewallNode(it.u)) continue;
        const key = it.canonSrc || it.src;
        if (!it.rawTex && (localFastTranslate(key) || trCache.get(key))) continue;
        if (inView(it.u)) {
          const m = measureLoading(it.u);
          if (m) toLoad.push([it.u, m, it.rawTex ? 1800 : 12000]);
        }
      }
    }

    if (!toApply.length && !toLoad.length) return { needsScan: !allTimerOrChar || missCount > 0 };
    const instDisplayCache = new Map();
    const instWordsCache = new Map();
    const preparedApply = [];
    const clearOnlyApply = [];
    const invalidKeys = [];
    let cacheDirty = false;
    let applyMissed = false;
    for (const [it, tr, fromLocal] of toApply) {
      const p = prepareApply(it, tr, false, instDisplayCache, instWordsCache, invalidKeys, fromLocal);
      if (p.cacheDirty) cacheDirty = true;
      if (p.status === 'ready') preparedApply.push(p);
      else {
        if (p.wasLoading) clearOnlyApply.push(p.u);
        if (p.status !== 'defer' && p.status !== 'skip') applyMissed = true;
      }
    }
    if (invalidKeys.length) {
      Promise.resolve(api.runtime.sendMessage({ type: 'invalidate', sources: invalidKeys })).catch(() => {});
    }
    if (!preparedApply.length && !clearOnlyApply.length && !toLoad.length) {
      if (cacheDirty) saveSessionCache();
      return { needsScan: !allTimerOrChar || missCount > 0 || applyMissed };
    }
    const skipKeepScroll = preparedApply.length > 0 && preparedApply.every((p) => p.u.closest(TIMER_SEL));
    withMutating(() => {
      for (const u of clearOnlyApply) clearLoading(u);
      if (preparedApply.length) {
        const commitAll = () => {
          for (const p of preparedApply) {
            const res = commitPreparedApply(p, instDisplayCache);
            if (res) {
              if (res === 'cached') cacheDirty = true;
            } else {
              applyMissed = true;
            }
          }
        };
        if (skipKeepScroll) commitAll();
        else keepScroll(commitAll);
      }
    });
    if (toLoad.length) scheduleDeferredShimmers(toLoad);
    if (cacheDirty) saveSessionCache();
    return { needsScan: !allTimerOrChar || missCount > 0 || applyMissed };
  }

  mo = new MutationObserver((recs) => {
    if (mutating || !enabled) return;
    if (!recs.some(isRealMutation)) return;
    const res = instant(recs);
    if (res?.needsScan !== false) schedule();
  });
  function observeBody() {
    if (!document.body) return;
    mo.observe(document.body, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeOldValue: true, attributeFilter: ['style', 'class', 'hidden', 'open'],
    });
  }
  if (document.body) observeBody();
  else document.addEventListener('DOMContentLoaded', observeBody, { once: true });

  // Без холостого setInterval(2500): досматриваем при возврате на вкладку, pageshow и снятии фокуса с поля
  document.addEventListener('visibilitychange', () => {
    if (enabled && document.visibilityState === 'visible') schedule(80);
  });
  addEventListener('offline', () => {
    clearTimeout(deferredShimmerTid);
    deferredShimmerTid = 0;
    deferredShimmers.clear();
    withMutating(() => {
      document.querySelectorAll('.mat-tr-loading').forEach(clearLoading);
    });
  });
  addEventListener('online', () => {
    netFails = new WeakMap();
    if (lastError && FATAL_AUTH_RE.test(lastError)) {
      render();
      return;
    }
    if (retryAfterIsRateLimit && Date.now() < retryAfter) {
      render();
      if (enabled) armRetryTimer();
      return;
    }
    errors = 0;
    lastError = '';
    errPillDismissedFor = '';
    retryAfter = 0;
    retryAfterSetAt = 0;
    retryAfterIsRateLimit = false;
    clearTimeout(retryTimer);
    retryTimer = 0;
    render();
    if (enabled) {
      pump();
      schedule(100);
    }
  });
  if (!window.__matAndroidInk) {
    addEventListener('popstate', checkDesktopRoute, { passive: true });
    window.navigation?.addEventListener?.('navigatesuccess', checkDesktopRoute);
  }
  document.addEventListener('focusout', () => { if (enabled) schedule(100); }, true);
  addEventListener('pageshow', () => { if (enabled) schedule(80); });
  let whyScrollTimer = 0;
  if (LAZY) addEventListener('scroll', () => {
    if (enabled) schedule(200);
    else if (LIST && !whyScrollTimer) {
      whyScrollTimer = setTimeout(() => { whyScrollTimer = 0; whyScan(); }, 200);
    }
  }, { passive: true });

  // Списки arXiv (/list/…, /catchup/…): под каждой статьёй короткое «чем это интересно» —
  // аннотацию фон берёт у API arXiv, объяснение пишет модель. Только для статей рядом с экраном.
  const LIST = LAZY && /^\/(list|catchup)\//.test(location.pathname);
  let whyBusy = 0;
  const WHY_TEX_RE = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|(?<!\\)\$(?!\s|\$)(?:\\.|[^$\\\n])+?(?<!\\)(?<![\s(–—])\$(?!\d))/g;
  // Текст с формулами $…$: формулы рисует KaTeX (katex.min.js) в MathML —
  // браузер отображает его сам, без шрифтов и CSS KaTeX.
  function renderWhy(box, text) {
    box.replaceChildren('💡 ');
    const K = globalThis.katex;
    const raw = String(text || '');
    WHY_TEX_RE.lastIndex = 0;
    let last = 0;
    let m;
    while ((m = WHY_TEX_RE.exec(raw))) {
      if (m.index > last) box.append(raw.slice(last, m.index).replace(/\\\$/g, '$'));
      const part = m[0];
      last = m.index + part.length;
      if (K) {
        let tex = '';
        let displayMode = false;
        if (part.startsWith('$$') && part.endsWith('$$')) {
          tex = part.slice(2, -2);
          displayMode = true;
        } else if (part.startsWith('\\[') && part.endsWith('\\]')) {
          tex = part.slice(2, -2);
          displayMode = true;
        } else if (part.startsWith('\\(') && part.endsWith('\\)')) {
          tex = part.slice(2, -2);
        } else {
          tex = part.slice(1, -1);
        }
        const span = document.createElement('span');
        try {
          K.render(tex, span, {
            output: 'mathml',
            displayMode,
            throwOnError: false,
            trust: false,
            maxExpand: 200,
            maxSize: 10,
          });
        } catch {
          span.textContent = part;
        }
        box.append(span);
      } else {
        box.append(part);
      }
    }
    if (last < raw.length) box.append(raw.slice(last).replace(/\\\$/g, '$'));
  }
  // Лента в стиле X: каждую пару dt/dd заворачиваем в <div class="mat-post"> (в <dl> это допустимо).
  // Остальное делает CSS (content.css, .mat-feed).
  function feedify() {
    if (!LIST) return;
    const root = document.documentElement;
    root.classList.add('mat-feed');
    if (!window.__matDark) root.classList.toggle('mat-feed-dark', matchMedia('(prefers-color-scheme: dark)').matches);
    withMutating(() => {
      buildNav();
      for (const dt of document.querySelectorAll('#dlpage dl > dt')) {
        const dd = dt.nextElementSibling;
        if (dd?.tagName !== 'DD') continue;
        const post = document.createElement('div');
        post.className = 'mat-post';
        dt.before(post);
        post.append(dt, dd);
        const abs = dd.querySelector('p.mathjax');
        if (abs) abs.addEventListener('click', () => abs.classList.toggle('mat-open'));
      }
    });
  }
  // Левое меню в стиле X: группы → архивы → подразделы (arxiv-cats.js). Ссылки сохраняют режим списка
  // текущей страницы (new / recent / current / pastweek / месяц), текущий раздел выделен и раскрыт.
  function buildNav() {
    const cats = globalThis.MAT_ARXIV_CATS;
    if (!cats || document.getElementById('mat-nav')) return;
    const [, kind, cur = '', m] = location.pathname.split('/');
    const mode = kind === 'list' && m ? m : 'new';
    const curArch = cur.split('.')[0];
    const link = (code, label, cls) => {
      const a = document.createElement('a');
      a.href = `/list/${code}/${mode}`;
      a.className = cls + (code === cur ? ' mat-cur' : '');
      const t = document.createElement('span'); t.textContent = label; t.title = label; a.append(t);
      const c = document.createElement('small'); c.textContent = code; a.append(c);
      return a;
    };
    const nav = document.createElement('nav');
    nav.id = 'mat-nav';
    const h = document.createElement('div'); h.className = 'mat-nav-h';
    const hLabel = document.createElement('span'); hLabel.textContent = 'Разделы';
    const hClose = document.createElement('button');
    hClose.type = 'button'; hClose.className = 'mat-nav-close'; hClose.textContent = '×';
    hClose.setAttribute('aria-label', 'Закрыть разделы');
    hClose.addEventListener('click', () => document.documentElement.classList.remove('mat-nav-open'));
    h.append(hLabel, hClose);
    nav.append(h);
    for (const g of cats) {
      const det = document.createElement('details');
      det.open = g.archives.some((a) => a.code === curArch);
      const sum = document.createElement('summary'); sum.textContent = g.name; det.append(sum);
      for (const a of g.archives) {
        if (!a.subs) { det.append(link(a.code, a.name, 'mat-sub')); continue; }
        det.append(link(a.code, a.subs.length && g.archives.length > 1 ? a.name : 'Все разделы', 'mat-arch'));
        for (const [code, name] of a.subs) det.append(link(code, name, 'mat-sub'));
      }
      nav.append(det);
    }
    const btn = document.createElement('button');
    btn.id = 'mat-nav-btn'; btn.type = 'button'; btn.textContent = '☰ Разделы';
    btn.addEventListener('click', () => {
      const opened = document.documentElement.classList.toggle('mat-nav-open');
      if (opened) {
        const curEl = nav.querySelector('.mat-cur');
        if (curEl) requestAnimationFrame(() => { nav.scrollTop = Math.max(0, curEl.offsetTop - nav.clientHeight / 2); });
      }
    });
    nav.addEventListener('click', (e) => { if (e.target === nav) document.documentElement.classList.remove('mat-nav-open'); });
    document.addEventListener('click', (e) => {
      if (!document.documentElement.classList.contains('mat-nav-open')) return;
      if (!nav.contains(e.target) && !btn.contains(e.target)) document.documentElement.classList.remove('mat-nav-open');
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && document.documentElement.classList.contains('mat-nav-open')) {
        document.documentElement.classList.remove('mat-nav-open');
      }
    });
    document.body.append(nav, btn);
    // Прокручиваем само меню к текущему разделу (scrollIntoView в Safari двигает и страницу).
    const c = nav.querySelector('.mat-cur');
    if (c) nav.scrollTop = c.offsetTop - nav.clientHeight / 2;
  }
  // «💡» не генерируется сам: у статей рядом с экраном только смотрим кэш (бесплатно) и показываем
  // готовые объяснения, а для остальных в строке действий кнопка «💡 Объяснить» — запрос к модели по клику.
  const sendExplain = (ids, cacheOnly) => {
    let tid = 0;
    return Promise.race([
      api.runtime.sendMessage({ type: 'explain', ids, cacheOnly }),
      new Promise((_, rej) => { tid = setTimeout(() => rej(new Error('объяснение не пришло за 102 с')), 102000); }),
    ]).then((res) => { if (!res?.ok) throw new Error(res?.error || 'нет ответа'); return res.t; })
      .finally(() => clearTimeout(tid));
  };

  function attachWhyClose(box, dt, dd, id) {
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'mat-why-close';
    closeBtn.textContent = '×';
    closeBtn.title = 'Свернуть объяснение';
    closeBtn.setAttribute('aria-label', 'Свернуть объяснение');
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      withMutating(() => {
        keepScroll(() => {
          box.remove();
          if (dt && id && !dt.querySelector('.mat-why-btn')) whyButton(dt, dd, id);
        });
      });
    });
    box.append(closeBtn);
  }

  function whyBox(dd, text, dt = null, id = '') {
    let box = dd.querySelector('.mat-why');
    if (!box) { box = document.createElement('div'); box.className = 'mat-why'; dd.append(box); }
    box.classList.remove('mat-err');
    box.classList.toggle('mat-wait', text == null);
    box.onclick = null;
    if (text == null) {
      box.replaceChildren('💡 Думаю…');
    } else {
      renderWhy(box, text);
      attachWhyClose(box, dt, dd, id);
    }
    return box;
  }

  function whyButton(dt, dd, id) {
    if (dt.querySelector('.mat-why-btn')) return;
    const btn = document.createElement('a');
    btn.href = '#'; btn.className = 'mat-why-btn'; btn.textContent = '💡 Объяснить';
    btn.title = 'Коротко и простыми словами: что сделали и чем это интересно';
    const triggerExplain = () => {
      if (btn.dataset.busy) return;
      btn.dataset.busy = '1';
      let box;
      withMutating(() => { keepScroll(() => { box = whyBox(dd, null, dt, id); }); });
      sendExplain([id], false).then(([t]) => {
        if (!t) throw new Error('модель не вернула объяснение');
        withMutating(() => { keepScroll(() => { whyBox(dd, t, dt, id); btn.remove(); }); });
      }).catch((err) => {
        console.warn('[MA translator] explain', err);
        withMutating(() => {
          keepScroll(() => {
            box.classList.remove('mat-wait');
            box.classList.add('mat-err');
            box.replaceChildren('💡 Не получилось: ' + (err.message || err));
            const retrySpan = document.createElement('span');
            retrySpan.className = 'mat-why-retry';
            retrySpan.textContent = 'Повторить';
            box.append(retrySpan);
            attachWhyClose(box, dt, dd, id);
            box.onclick = (ev) => {
              if (ev.target?.closest?.('.mat-why-close')) return;
              triggerExplain();
            };
          });
        });
        delete btn.dataset.busy;
      });
    };
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      triggerExplain();
    });
    dt.prepend(btn);
  }

  // HTML-статья arXiv в виде статьи X: колонка 640 px, крупный заголовок, под ним строка автора
  // (имена, «arXiv:… · раздел · дата», PDF и аннотация). Остальное — CSS .mat-article.
  const ARTICLE = LAZY && /^\/html\//.test(location.pathname);
  function extractPersonName(el) {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('.ltx_note, sup, .ltx_role_affiliation, .ltx_contact').forEach((c) => c.remove());
    return (clone.textContent || '').replace(/\s+/g, ' ').replace(/[\d,*†‡∗]+$/g, '').trim();
  }
  function articlify() {
    if (!ARTICLE) return;
    const root = document.documentElement;
    root.classList.add('mat-article');
    if (!window.__matDark) root.classList.toggle('mat-feed-dark', matchMedia('(prefers-color-scheme: dark)').matches);
    withMutating(() => {
      for (const tbl of document.querySelectorAll('table.ltx_eqn_table')) {
        if (tbl.parentElement?.classList.contains('mat-eqn-scroll')) continue;
        const wrap = document.createElement('div');
        wrap.className = 'mat-eqn-scroll';
        tbl.before(wrap);
        wrap.append(tbl);
      }
      const tocNav = document.querySelector('nav.ltx_page_navbar');
      if (tocNav && !document.getElementById('mat-toc-btn') && document.body) {
        const tocBtn = document.createElement('button');
        tocBtn.id = 'mat-toc-btn';
        tocBtn.type = 'button';
        tocBtn.textContent = '☰ Содержание';
        tocBtn.addEventListener('click', () => root.classList.toggle('mat-toc-open'));
        tocNav.addEventListener('click', (e) => {
          if (e.target?.closest?.('a')) root.classList.remove('mat-toc-open');
        });
        document.addEventListener('click', (e) => {
          if (!root.classList.contains('mat-toc-open')) return;
          if (!tocNav.contains(e.target) && !tocBtn.contains(e.target)) root.classList.remove('mat-toc-open');
        });
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape' && root.classList.contains('mat-toc-open')) root.classList.remove('mat-toc-open');
        });
        document.body.append(tocBtn);
      }
      const h1 = document.querySelector('.ltx_title_document');
      if (!h1 || document.querySelector('.mat-art-head')) return;
      let authorEls = [...document.querySelectorAll('.ltx_authors .ltx_personname')];
      if (!authorEls.length) authorEls = [...document.querySelectorAll('.ltx_authors .ltx_author, .ltx_authors .ltx_creator')];
      const names = authorEls
        .map(extractPersonName)
        .filter(Boolean);
      const ARXIV_ID_RE = /^(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)$/;
      const wm = (document.getElementById('watermark-tr')?.textContent || '').trim();   // «arXiv:2611.00149v1 [math.CO] 30 Oct 2026»
      const m = /arXiv:(\S+)\s+\[([^\]]+)\]\s*(.*)/.exec(wm);
      const wmId = m?.[1] && ARXIV_ID_RE.test(m[1]) ? m[1] : '';
      const pathId = location.pathname.replace(/^\/html\/|\/index\.html?$|\/+$/gi, '');
      const id = wmId || (ARXIV_ID_RE.test(pathId) ? pathId : '');
      const fallbackDate = !m ? (document.querySelector('.ltx_dates')?.textContent || '').replace(/\s+/g, ' ').trim() : '';
      const head = document.createElement('div');
      head.className = 'mat-art-head';
      const who = document.createElement('div');
      if (names.length > 0) {
        root.classList.add('mat-has-authors');
        const nm = document.createElement('div'); nm.className = 'mat-art-names';
        const renderAuthors = (expanded) => {
          nm.replaceChildren();
          const shown = expanded || names.length <= 6 ? names : names.slice(0, 6);
          const b = document.createElement('b'); b.textContent = shown[0]; nm.append(b);
          if (shown.length > 1) nm.append(', ' + shown.slice(1).join(', '));
          if (names.length > 6) {
            const toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.className = 'mat-art-more';
            toggleBtn.textContent = expanded ? 'Свернуть' : `и ещё ${names.length - 6}`;
            toggleBtn.addEventListener('click', () => withMutating(() => renderAuthors(!expanded)));
            nm.append(toggleBtn);
          }
        };
        renderAuthors(false);
        who.append(nm);
      }
      const sub = document.createElement('div'); sub.className = 'mat-art-sub';
      const base = id.replace(/v\d+$/, '');
      const baseOrigin = location.hostname === 'arxiv.org' ? '' : 'https://arxiv.org';
      const a = (href, text) => { const l = document.createElement('a'); l.href = href; l.textContent = text; return l; };
      const metaLabel = document.createElement('span');
      metaLabel.textContent = (base ? `arXiv:${base}` : 'arXiv') + (wmId && m ? ` · ${m[2]} · ${m[3]}` : (fallbackDate ? ` · ${fallbackDate}` : ''));
      sub.append(metaLabel);
      if (id) sub.append(a(`${baseOrigin}/pdf/${id}`, 'PDF'), a(`${baseOrigin}/abs/${id}`, 'Аннотация'));
      who.append(sub);
      head.append(who);
      h1.after(head);
    });
  }

  function whyScan() {
    if (!LIST || whyBusy) return;
    const todo = [];
    for (const dt of document.querySelectorAll('#dlpage dl dt')) {
      if (dt.dataset.matWhy) continue;
      const id = dt.querySelector('a[title="Abstract"]')?.id
        || /\/abs\/([^?#]+)/.exec(dt.querySelector('a[href*="/abs/"]')?.getAttribute('href') || '')?.[1];
      const dd = dt.nextElementSibling;
      if (!id || dd?.tagName !== 'DD' || !near(dt)) continue;   // у dd в ленте display: contents — у него нет размеров
      dt.dataset.matWhy = '1';
      todo.push({ id, dt, dd });
      if (todo.length >= 25) break;
    }
    if (!todo.length) return;
    whyBusy++;
    sendExplain(todo.map((t) => t.id), true).catch(() => []).then((res) => {
      withMutating(() => {
        keepScroll(() => todo.forEach((t, i) => (res[i] ? whyBox(t.dd, res[i], t.dt, t.id) : whyButton(t.dt, t.dd, t.id))));
      });
    }).finally(() => {
      whyBusy--;
      if (enabled) schedule(300);
      else if (LIST && todo.length >= 25) setTimeout(whyScan, 300);
    });
  }

  function stopPending() {
    activePointerTarget = null;
    deferredApplies.clear();
    clearTimeout(deferredFlushTid);
    deferredFlushTid = 0;
    clearTimeout(deferredShimmerTid);
    deferredShimmerTid = 0;
    deferredShimmers.clear();
    clearTimeout(revealCleanTimer);
    revealCleanTimer = 0;
    clearTimeout(rawTexSettleTimer);
    rawTexSettleTimer = 0;
    clearTimeout(netFailRetryTimer);
    netFailRetryTimer = 0;
    clearTimeout(errPillCountdownTid);
    errPillCountdownTid = 0;
    for (const el of revealQueue.keys()) el.classList.remove('mat-tr-reveal');
    revealQueue.clear();
    queue.splice(0).forEach((it) => { pending.delete(it.u); clearLoading(it.u); });
    document.querySelectorAll('.mat-tr-loading').forEach(clearLoading);
  }

  function restoreAndResetAll() {
    generation++;
    inFlight = 0;
    didFirstBatch = false;
    didRawTexSettle = false;
    inFlightSrcs.clear();
    retryAfter = 0;
    retryAfterSetAt = 0;
    retryAfterIsRateLimit = false;
    idlePrewarmGen = -1;
    clearTimeout(retryTimer);
    retryTimer = 0;
    clearTimeout(sessTimer);
    sessTimer = 0;
    clearTimeout(idlePrewarmTimer);
    idlePrewarmTimer = 0;
    prewarmedHidden.clear();
    prefetchedGraphics.clear();
    trCache.clear();
    fails = new WeakMap();
    netFails = new WeakMap();
    rawTexTries = new WeakMap();
    errors = 0;
    lastError = '';
    errPillDismissedFor = '';
    withMutating(() => {
      stopPending();
      if (LIST) {
        document.querySelectorAll('.mat-why, .mat-why-btn').forEach((el) => el.remove());
        document.querySelectorAll('#dlpage dl dt[data-mat-why]').forEach((dt) => { delete dt.dataset.matWhy; });
      }
      keepScroll(() => {
        for (const u of Array.from(all)) {
          if (u.isConnected) showOriginal(u, true);
        }
      });
    });
    done = new WeakMap();
    pending = new WeakSet();
    all.clear();
  }

  function retryNow() {
    fails = new WeakMap();
    netFails = new WeakMap();
    rawTexTries = new WeakMap();
    errors = 0;
    lastError = '';
    errPillDismissedFor = '';
    retryAfter = 0;
    retryAfterSetAt = 0;
    retryAfterIsRateLimit = false;
    clearTimeout(retryTimer);
    retryTimer = 0;
    render();
    if (enabled) {
      pump();
      schedule(0);
    }
  }

  function toggle() {
    enabled = !enabled;
    try { localStorage.setItem('mat-auto', enabled ? '1' : '0'); } catch {}
    withMutating(() => {
      if (!enabled) stopPending();
      keepScroll(() => {
        for (const u of Array.from(all)) {
          if (!u.isConnected) { all.delete(u); continue; }
          (enabled ? showTranslation : showOriginal)(u);
        }
      });
    });
    if (enabled) {
      fails = new WeakMap();
      netFails = new WeakMap();
      rawTexTries = new WeakMap();
      errors = 0;
      lastError = '';
      errPillDismissedFor = '';
      retryAfter = 0;
      retryAfterSetAt = 0;
      retryAfterIsRateLimit = false;
      clearTimeout(retryTimer);
      retryTimer = 0;
      runScan();
    }
    render();
  }

  // Плашка справа снизу: «RU/EN» — перевод/оригинал (при ошибке 1 клик — повтор / настройки; Shift+клик — настройки).
  const badge = document.createElement('div');
  badge.id = 'mat-badge';
  const main = document.createElement('span');
  badge.append(main);
  // В сборках с тёмной темой (Chrome/Safari, dark.js): кнопка ☾/☀ переключает её.
  if (window.__matDark) {
    const dark = document.createElement('span');
    dark.className = 'mat-prov';
    const paint = () => { dark.textContent = window.__matDark.get() ? '☀' : '☾'; dark.title = 'Тёмная тема (Alt+Shift+D)'; };
    dark.addEventListener('click', () => { window.__matDark.toggle(); paint(); });
    window.__matDark.onChange = paint;
    paint();
    badge.append(dark);
  }
  main.addEventListener('click', (e) => {
    if (e.shiftKey) {
      Promise.resolve(api.runtime.sendMessage({ type: 'openOptions' })).catch(() => {});
    } else if (enabled && errors > 0) {
      if (FATAL_AUTH_RE.test(lastError)) {
        Promise.resolve(api.runtime.sendMessage({ type: 'openOptions' })).catch(() => {});
      } else {
        retryNow();
      }
    } else {
      toggle();
    }
  });

  // Компактная плашка ошибки на Desktop (Chrome/Safari, где #mat-badge скрыт): 1 клик — «Повторить» или «Настройки».
  function syncErrPill() {
    if (window.__matAndroidInk || !window.__matDark) return;
    const shouldShow = enabled && errors > 0 && lastError && errPillDismissedFor !== lastError;
    if (!shouldShow) {
      clearTimeout(errPillCountdownTid);
      errPillCountdownTid = 0;
      if (errPill && errPill.isConnected) withMutating(() => errPill.remove());
      return;
    }
    const isAuth = FATAL_AUTH_RE.test(lastError);
    if (!errPill) {
      errPill = document.createElement('div');
      errPill.id = 'mat-err-pill';
      errPill.setAttribute('data-mat-toast', '1');
      errPill.setAttribute('role', 'status');
      errPill.setAttribute('aria-live', 'polite');
      const msgEl = document.createElement('span');
      msgEl.className = 'mat-err-msg';
      const actBtn = document.createElement('button');
      actBtn.type = 'button';
      actBtn.className = 'mat-err-act';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'mat-err-close';
      closeBtn.textContent = '×';
      closeBtn.title = 'Скрыть';
      closeBtn.setAttribute('aria-label', 'Скрыть ошибку');
      actBtn.addEventListener('click', () => {
        if (FATAL_AUTH_RE.test(lastError)) {
          Promise.resolve(api.runtime.sendMessage({ type: 'openOptions' })).catch(() => {});
        } else {
          retryNow();
        }
      });
      closeBtn.addEventListener('click', () => {
        errPillDismissedFor = lastError;
        syncErrPill();
      });
      errPill.append(msgEl, actBtn, closeBtn);
    }
    const msgEl = errPill.querySelector('.mat-err-msg');
    const actBtn = errPill.querySelector('.mat-err-act');
    const pauseM = /пауза\s+(\d+)\s*с/i.exec(lastError);
    const remainSec = retryAfter > Date.now() ? Math.ceil((retryAfter - Date.now()) / 1000) : 0;
    const isRateLimit = !isAuth && (!!pauseM || /\b429\b|RESOURCE_EXHAUSTED/i.test(lastError));
    const hasCountdown = !isAuth && remainSec > 0;
    if (msgEl) {
      msgEl.textContent = isAuth
        ? 'Ошибка ключа API'
        : isRateLimit
          ? (remainSec > 0 ? `Лимит API · пауза ${remainSec}с` : 'Лимит API · автоповтор…')
          : (remainSec > 0 ? `Ошибка перевода · повтор через ${remainSec}с` : 'Ошибка перевода');
      msgEl.title = lastError;
    }
    if (actBtn) actBtn.textContent = isAuth ? 'Настройки' : 'Повторить';
    errPill.title = lastError;
    if (!errPill.isConnected && document.body) {
      withMutating(() => document.body.append(errPill));
    }
    clearTimeout(errPillCountdownTid);
    errPillCountdownTid = 0;
    if (hasCountdown) {
      errPillCountdownTid = setTimeout(() => {
        errPillCountdownTid = 0;
        syncErrPill();
      }, 1000);
    }
  }

  function render() {
    badge.className = !enabled ? 'mat-off' : errors ? 'mat-err' : '';
    main.textContent = !enabled ? 'EN' : inFlight ? `RU · ${inFlight}…` : errors ? 'RU · ошибка' : 'RU';
    const errHint = enabled && errors > 0
      ? (FATAL_AUTH_RE.test(lastError) ? 'Клик — открыть настройки. ' : 'Клик — повторить перевод. ')
      : '';
    main.title = (errors ? lastError + '\n' : '') + errHint + 'Клик — перевод/оригинал (Alt+Shift+T). Shift+клик — настройки.';
    syncErrPill();
    window.__matPushState?.();
  }
  // В Chrome и Safari всё управление в меню кнопки расширения (popup.html), плашка там не нужна.
  if (!window.__matDark) {
    if (document.body) document.body.append(badge);
    else document.addEventListener('DOMContentLoaded', () => document.body?.append(badge), { once: true });
  }

  // Горячая клавиша Alt+Shift+T на странице (в Chrome/Safari, где нет commands в манифесте).
  if (window.__matDark) addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyT') { e.preventDefault(); toggle(); }
  }, true);

  // Сообщения от кнопки расширения и всплывающего меню (popup.js).
  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === 'toggle') toggle();
    else if (msg?.type === 'setTranslate') {
      if (msg.on !== enabled) toggle();
      else { try { localStorage.setItem('mat-auto', enabled ? '1' : '0'); } catch {} }
    }
    else if (msg?.type === 'retry') retryNow();
    else if (msg?.type === 'setLowNet') {
      window.__matLowNet = !!msg.on;
      document.documentElement.classList.toggle('mat-low-net', !!msg.on);
      clearTimeout(idlePrewarmTimer);
      idlePrewarmTimer = 0;
      scheduleIdlePrewarm();
    }
    else if (msg?.type === 'setTheme') { if (window.__matDark?.setTheme) window.__matDark.setTheme(msg.theme); }
    else if (msg?.type === 'setDark') { if (window.__matDark && msg.on !== window.__matDark.get()) window.__matDark.toggle(); }
    else if (msg?.type === 'setDraw') { if (window.__matDraw) window.__matDraw.set(!!msg.on); }
    else if (msg?.type === 'clearCache') {
      if (typeof msg.targetLang === 'string' && msg.targetLang && msg.targetLang !== targetLang) {
        targetLang = msg.targetLang;
        try { localStorage.setItem('mat-lang', targetLang); } catch {}
      }
      restoreAndResetAll();
      try {
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
          const k = sessionStorage.key(i);
          if (k && (k.startsWith('mat-hot:') || k.startsWith('mat-hot-g:'))) sessionStorage.removeItem(k);
        }
      } catch {}
      if (enabled) schedule(0);
      render();
    }
    else if (msg?.type !== 'state') return;
    sendResponse({
      translate: enabled,
      dark: window.__matDark ? window.__matDark.get() : null,
      theme: window.__matDark?.getTheme ? window.__matDark.getTheme() : null,
      isMA: /(^|\.)mathacademy\.com$/.test(location.hostname),
      draw: window.__matDraw ? window.__matDraw.get() : null,
      inFlight,
      error: errors ? lastError : '',
    });
  });

  window.__matContent = {
    onRouteChange() {
      lastContentHref = location.href.split('#')[0];
      generation++;
      inFlight = 0;
      didFirstBatch = false;
      didRawTexSettle = false;
      inFlightSrcs.clear();
      retryAfter = 0;
      retryAfterSetAt = 0;
      retryAfterIsRateLimit = false;
      idlePrewarmGen = -1;
      clearTimeout(retryTimer);
      retryTimer = 0;
      clearTimeout(rawTexTimer);
      rawTexTimer = 0;
      clearTimeout(idlePrewarmTimer);
      idlePrewarmTimer = 0;
      prewarmedHidden.clear();
      prefetchedGraphics.clear();
      errors = 0;
      lastError = '';
      errPillDismissedFor = '';
      withMutating(() => stopPending());
      pending = new WeakSet();
      for (const el of all) {
        if (!el.isConnected) {
          all.delete(el);
          done.delete(el);
        }
      }
      render();
      if (LIST) whyScan();
      if (enabled) schedule(0);
    },
  };

  function applySettingsUpdate(s, fromStorageChange = false, oldVal = null) {
    if (!s || typeof s !== 'object') return;
    const nextEnabled = s.autoTranslate !== false;
    const nextLang = (typeof s.targetLang === 'string' && s.targetLang.trim()) ? s.targetLang.trim() : 'русский';
    try {
      localStorage.setItem('mat-auto', nextEnabled ? '1' : '0');
      localStorage.setItem('mat-lang', nextLang);
    } catch {}
    if (nextLang !== targetLang) {
      targetLang = nextLang;
      restoreAndResetAll();
      loadSessionCache();
      if (nextEnabled) {
        enabled = true;
        schedule(0);
      } else {
        enabled = false;
      }
      render();
      return;
    }
    if (!nextEnabled && enabled) {
      enabled = false;
      withMutating(() => {
        stopPending();
        keepScroll(() => {
          for (const u of Array.from(all)) {
            if (!u.isConnected) { all.delete(u); continue; }
            showOriginal(u);
          }
        });
      });
    } else if (nextEnabled && !enabled) {
      enabled = true;
      schedule(0);
    } else if (fromStorageChange && enabled && (errors > 0 || retryAfter > Date.now()) && oldVal && (
      s.geminiKey !== oldVal.geminiKey ||
      s.geminiModel !== oldVal.geminiModel ||
      s.geminiThinkingLevel !== oldVal.geminiThinkingLevel
    )) {
      retryNow();
      return;
    }
    render();
  }

  api.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes?.settings?.newValue) {
      applySettingsUpdate(changes.settings.newValue, true, changes.settings.oldValue || null);
    }
  });

  feedify();
  articlify();
  if (LIST) whyScan();
  render();
  if (enabled) runScan();
  api.runtime.sendMessage({ type: 'settings' }).then((s) => applySettingsUpdate(s, false)).catch(() => {});
})();
