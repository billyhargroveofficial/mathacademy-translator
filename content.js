'use strict';
(() => {
  if (window.__matLoaded) return;
  window.__matLoaded = true;
  const api = globalThis.browser ?? globalThis.chrome;
  if (!api?.runtime) return;

  const LAZY = /(^|\.)arxiv\.org$/.test(location.hostname);
  // Всё, что переводить нельзя: формулы MathJax/KaTeX, редакторы ответа, код, картинки.
  const ATOMIC = [
    'mjx-container', '.mjpage', '.MathJax', '.MathJax_Preview', '.katex', 'svg', 'math', 'img', 'canvas',
    'script', 'style', 'code', 'pre', 'textarea', 'input', 'select', 'iframe',
    '.mq-editable-field', '.mq-math-mode', '[contenteditable=""]', '[contenteditable="true"]',
    '.ace_editor', '.notranslate', '#mat-badge', '#mat-winter-scene', '#mat-winter-bg', '#mat-winter-fg',
    '#mat-cheat-ui', '#mat-calc-ui', '#mat-gem-ui', '[data-mat-cheat]', '[data-mat-draw]', '[data-mat-calc]', '[data-mat-gem]',
    // шапка сайта, меню курсов и диалоги целей — не учебный текст
    '#topBarContainer', '[class^="coursesMenu"]', '[class^="xpGoalsDialog"]',
    ...(LAZY ? [
      '.ds-site-header', '.ds-site-footer', '.arxiv-html-header', '.ltx_page_navbar', '.ltx_authors',
      '.ltx_bibliography', '.authors', '.dateline', '.extra-services', '.submission-history', '.metatable',
      '#abs-outer .header', '.modal', '.list-authors', '.mat-why', '.mat-why-btn', '.mat-ava',
      '.mat-art-head', '#infobox', '#mat-nav', '#mat-nav-btn',
    ] : []),
  ].join(',');
  const IGNORE_MUT = '#mat-badge, [data-mat-draw], [data-mat-cheat], [data-mat-calc], [data-mat-gem], #mat-calc-ui, #mat-gem-ui, #mat-winter-scene, #mat-winter-bg, #mat-winter-fg, .mq-editable-field, .mq-math-mode, .mq-cursor, mjx-container, .MathJax, .c582 svg';
  const BATCH_UNITS = 35, BATCH_CHARS = 5500, VIEW_UNITS = 24, VIEW_CHARS = 3800, CONCURRENCY = 2;

  let done = new WeakMap();   // unit -> {src, tr, nodes, groups, atomicSet, orig, origKids, text}
  let pending = new WeakSet();
  const loadTimers = new WeakMap();
  let fails = new WeakMap();  // unit -> {src, count}: сколько раз модель потеряла формулы
  let netFails = new WeakMap();  // unit -> {src, count}: сколько раз запрос перевода упал (сеть, таймаут, API)
  const all = new Set();

  function getFailCount(map, u, src) {
    const rec = map.get(u);
    return rec && rec.src === src ? rec.count : 0;
  }
  function bumpFailCount(map, u, src) {
    const rec = map.get(u);
    const count = (rec && rec.src === src ? rec.count : 0) + 1;
    map.set(u, { src, count });
    return count;
  }
  let targetLang = (() => { try { return localStorage.getItem('mat-lang') || 'русский'; } catch { return 'русский'; } })();
  let enabled = (() => { try { return localStorage.getItem('mat-auto') !== '0'; } catch { return true; } })();
  let trCache = new Map();    // src -> перевод, чтобы мгновенно вернуть его, если страница перерисовала текст
  let generation = 0, inFlight = 0, errors = 0, lastError = '', mutating = false;
  let retryAfter = 0, retryTimer = 0;

  const SESS_KEY = () => `mat-hot-g:${targetLang}`;
  function putTrCache(src, tr) {
    if (trCache.has(src)) trCache.delete(src);
    trCache.set(src, tr);
    if (trCache.size > 400) {
      const first = trCache.keys().next().value;
      if (first !== undefined) trCache.delete(first);
    }
  }
  function loadSessionCache() {
    if (window.__matAndroidInk || window.__matCacheGetMem) return;
    try {
      const arr = JSON.parse(sessionStorage.getItem(SESS_KEY()) || '[]');
      if (Array.isArray(arr)) trCache = new Map(arr.slice(-400));
    } catch {}
  }
  let sessTimer = 0;
  function saveSessionCache() {
    if (window.__matAndroidInk || window.__matCacheGetMem) return;
    clearTimeout(sessTimer);
    sessTimer = setTimeout(() => {
      try {
        sessionStorage.setItem(SESS_KEY(), JSON.stringify(Array.from(trCache.entries()).slice(-400)));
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
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const RAW_TEX = /\\\(|\\\[|\$(?!\d[\d,.]*(?:[\s.,;:!?)\-–/+kMB]|$))[^$\n]+\$/;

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

  function ownText(unit, atomicSet) {
    let s = '';
    const walk = (parent) => {
      for (const n of parent.childNodes) {
        if (n.nodeType === 3) { s += n.data; continue; }
        if (n.nodeType !== 1 || (atomicSet && atomicSet.has(n)) || n.matches(ATOMIC) || isBlock(n)) continue;
        walk(n);
      }
    };
    walk(unit);
    return s;
  }

  // Превращает блок в строку с метками: <x i="N"></x> — формула/виджет, <gN>…</gN> — strong/em/a.
  function serialize(unit, displayCache = null) {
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
        if (d === 'none' || isBlockDisplay(n, d) || n.matches(ATOMIC) || !hasWords(n.textContent)) s += `<x i="${i}"></x>`;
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

  function collect(root, { includeRawTex = false } = {}) {
    const units = new Set();
    const displayCache = new Map();
    const blockCache = new Map();
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (t) => (hasWords(t.data) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    for (let t; (t = w.nextNode()); ) {
      const p = t.parentElement;
      if (!p || p.closest(ATOMIC)) continue;
      const u = blockOf(t, displayCache, blockCache);
      if (!u || units.has(u) || pending.has(u)) continue;
      if (LAZY && !near(u)) continue;
      const d = done.get(u);
      if (d && ownText(u, d.atomicSet) === d.text) continue;   // уже переведено нами
      if (isDirectActiveEdit(u)) {
        clearLoading(u);
        continue;
      }
      units.add(u);
    }
    const out = [];
    const rawTexUnits = [];
    for (const u of units) {
      const { src, nodes } = serialize(u, displayCache);
      const plain = src.replace(/<[^>]+>/g, '');
      if (!hasWords(plain)) continue;
      if (getFailCount(fails, u, src) >= 3 || getFailCount(netFails, u, src) >= 4) continue;
      const rawTex = RAW_TEX.test(plain);
      if (rawTex && !includeRawTex) { rawTexUnits.push({ u, src }); continue; }
      out.push({ u, src, nodes, rawTex });
    }
    out.rawTexUnits = rawTexUnits;
    out.hadRawTex = rawTexUnits.length > 0;
    return out;
  }

  const PUNCT_HEX = new Set(['2C', '2E', '3B', '3A']); // , . ; :
  const endsWithPunct = (n) => {
    const txt = (n.querySelector?.('title')?.textContent ?? n.querySelector?.('[data-mat-tex]')?.getAttribute('data-mat-tex') ?? n.textContent ?? '').trim();
    if (/[,.;:]$/.test(txt)) return true;
    // MathJax v3 SVG: последний глиф <path data-c="2C"> / <use data-c="2E">
    const dc = n.querySelectorAll?.('[data-c]');
    if (dc && dc.length) {
      const last = (dc[dc.length - 1].getAttribute('data-c') || '').toUpperCase();
      if (PUNCT_HEX.has(last)) return true;
    }
    // MathJax v2 SVG: последний <use xlink:href="#E1-MJMAIN-2C">
    const uses = n.querySelectorAll?.('use');
    if (uses && uses.length) {
      const href = uses[uses.length - 1].getAttribute('href') || uses[uses.length - 1].getAttribute('xlink:href') || '';
      if (/-(2C|2E|3B|3A)$/i.test(href)) return true;
    }
    return false;
  };

  // repair: если модель потеряла метки верхнего уровня (чаще всего выключные формулы после «we find that»),
  // вставляем их обратно после ближайшего предыдущего узла — лучше, чем оставить абзац на английском.
  function build(tr, nodes, repair = false) {
    const norm = tr.replace(/<x\s+i\s*=\s*["']?(\d+)["']?\s*\/?>(\s*<\/x>)?/gi, '<x i="$1"></x>');
    const doc = new DOMParser().parseFromString(`<body>${norm}</body>`, 'text/html');
    const used = new Set();
    // Формула может уже кончаться знаком («A,»); модель часто дописывает его ещё раз после метки.
    let afterPunct = false;
    const make = (src, target) => {
      for (const n of Array.from(src.childNodes)) {
        if (n.nodeType === 3) {
          if (afterPunct) {
            const stripped = n.data.replace(/^(\s*)[,.;:]+/, '$1');
            target.append(stripped);
            if (stripped.trim()) afterPunct = false;
          } else {
            target.append(n.data);
          }
          continue;
        }
        if (n.nodeType !== 1) continue;
        const tag = n.tagName.toLowerCase();
        let m;
        if (tag === 'x' && nodes[+n.getAttribute('i')] && !used.has(+n.getAttribute('i')) && !nodes.groups?.has(+n.getAttribute('i'))) {
          const i = +n.getAttribute('i'); used.add(i); target.append(nodes[i]);
          afterPunct = endsWithPunct(nodes[i]);
        } else if ((m = /^g(\d+)$/.exec(tag)) && nodes[+m[1]] && !used.has(+m[1]) && (!nodes.groups || nodes.groups.has(+m[1]))) {
          const i = +m[1]; used.add(i);
          const el = nodes[i]; el.replaceChildren(); make(n, el); target.append(el);
        } else if (tag === 'br') target.append(document.createElement('br'));
        else make(n, target);
      }
    };
    const frag = document.createDocumentFragment();
    make(doc.body, frag);
    if (repair && used.size < nodes.length) {
      const top = nodes.top || new Set();
      const missing = nodes.map((_, i) => i).filter((i) => !used.has(i));
      if (missing.every((i) => top.has(i))) {
        for (const i of missing) {
          let prev = -1;
          for (let j = i - 1; j >= 0; j--) if (top.has(j) && used.has(j)) { prev = j; break; }
          if (prev >= 0) nodes[prev].after(nodes[i]); else frag.prepend(nodes[i]);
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
    'table#buttonBar', 'table#buttonBar td', '#i1122', '#i919', '#i473', '#i474', '#helpMenu-reportError',
    '.sidebarFrame', '[id^="task-"]', 'div.step', 'div.question', 'div.questionWidget', 'div.unit',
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
    'Correct!': 'Верно!',
    'Correct': 'Верно',
    'Incorrect': 'Неверно',
    'Incorrect.': 'Неверно.',
    'Review': 'Обзор',
    'Lesson': 'Урок',
    'Quiz': 'Оценивание',
    'Multistep': 'Многошаговая',
    'Today': 'Сегодня',
    'TODAY': 'СЕГОДНЯ',
    'Yesterday': 'Вчера',
    'YESTERDAY': 'ВЧЕРА',
    'Does something look wrong?': 'Что-то выглядит неправильно?',
    'Report a content error': 'Сообщить об ошибке в содержании',
    'Report Content Error': 'Сообщить об ошибке в содержании',
    'Flag Content': 'Пожаловаться на содержимое',
    'Did you notice an error, or do you simply believe that something could be improved? Please explain below.': 'Вы заметили ошибку или просто считаете, что что-то можно улучшить? Пожалуйста, объясните ниже.',
    'Cancel': 'Отмена',
  };
  function localFastTranslate(src) {
    if (!/^(ru|рус)/i.test(targetLang)) return null;
    const s = src.trim();
    if (FAST_UI_RU[s]) return FAST_UI_RU[s];
    let m = /^Question\s+(\d+)$/i.exec(s);
    if (m) return `Вопрос ${m[1]}`;
    m = /^Example\s+(\d+)$/i.exec(s);
    if (m) return `Пример ${m[1]}`;
    m = /^Quiz\s+(\d+)$/i.exec(s);
    if (m) return `Тест ${m[1]}`;
    m = /^Completed(?:\s+at|\s*@)\s+(.+)$/i.exec(s);
    if (m) return `Завершено в ${m[1]}`;
    m = /^(<g0>)?(\d+)(<\/g0>)?\s+minutes?\s+remaining\.?$/i.exec(s);
    if (m) {
      const n = Number(m[2]);
      const num = m[1] ? `<g0>${m[2]}</g0>` : m[2];
      return `${num} ${ruPlural(n, 'минута осталась', 'минуты осталось', 'минут осталось')}`;
    }
    m = /^(<g0>)?(\d+)(<\/g0>)?\s+seconds?\s+remaining\.?$/i.exec(s);
    if (m) {
      const n = Number(m[2]);
      const num = m[1] ? `<g0>${m[2]}</g0>` : m[2];
      return `${num} ${ruPlural(n, 'секунда осталась', 'секунды осталось', 'секунд осталось')}`;
    }
    if (/^(?:<|&lt;|less than)\s*(?:<g0>)?(?:1|a)(?:<\/g0>)?\s+minutes?\s+remaining\.?$/i.test(s)) {
      return s.includes('<g0>') ? 'Меньше <g0>1</g0> минуты осталось' : 'Меньше 1 минуты осталось';
    }
    if (/^time(?:'s| is)?\s+(?:up|expired)\.?$/i.test(s)) return 'Время вышло';
    m = /^(<g0>)?(\d+)(<\/g0>)?\s+of\s+(<g1>)?(\d+)(<\/g1>)?\s+questions?\s+answered\.?$/i.exec(s);
    if (m) {
      const a = m[1] ? `<g0>${m[2]}</g0>` : m[2];
      const b = m[4] ? `<g1>${m[5]}</g1>` : m[5];
      return `${a} из ${b} вопросов отвечено`;
    }
    return null;
  }
  const INNER_BLOCK_OR_CTRL = 'p, div, table, ul, ol, form, input, textarea, select, button, .continueButton, .button, .mq-editable-field';

  let mo = null;
  function withMutating(fn) {
    const was = mutating;
    const preRecs = !was && mo ? mo.takeRecords() : null;
    mutating = true;
    try { return fn(); }
    finally {
      if (!was) {
        mo?.takeRecords();
        mutating = false;
        if (preRecs && preRecs.length && enabled && preRecs.some(isRealMutation)) {
          schedule(60);
        }
      }
    }
  }

  function clearLoading(u) {
    if (!u || !u.classList) return;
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

  function measureLoading(u) {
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

  function applyLoading(u, m, ttlMs = 28000) {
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

  function apply(item, tr, reveal = false) {
    const { u, src } = item;
    const wasLoading = u.classList.contains('mat-tr-loading');
    clearLoading(u);
    if (!u.isConnected) return false;
    if (isDirectActiveEdit(u)) {
      putTrCache(src, tr);
      saveSessionCache();
      return false;
    }
    const prevActive = document.activeElement;
    const restoreFocus = prevActive && prevActive !== u && u.contains(prevActive);
    let selStart = null, selEnd = null;
    if (restoreFocus && (prevActive.tagName === 'INPUT' || prevActive.tagName === 'TEXTAREA')) {
      try { selStart = prevActive.selectionStart; selEnd = prevActive.selectionEnd; } catch {}
    }
    const cur = serialize(u);
    if (cur.src !== src) return false;
    const nodes = cur.nodes;
    const groups = nodes.groups || new Set();
    const atomicSet = new Set();
    nodes.forEach((n, i) => { if (!groups.has(i)) atomicSet.add(n); });
    const orig = Array.from(u.childNodes);
    const origKids = nodes.map((n, i) => (groups.has(i) ? Array.from(n.childNodes) : null));
    const repair = getFailCount(fails, u, src) >= 1;
    const clones = nodes.map((n) => n.cloneNode(false)); clones.top = nodes.top; clones.groups = nodes.groups;
    const probe = build(tr, clones, repair);
    if (!probe.complete) {
      bumpFailCount(fails, u, src);
      if (trCache.delete(src)) saveSessionCache();
      Promise.resolve(api.runtime.sendMessage({ type: 'invalidate', sources: [src] })).catch(() => {});
      return false;
    }
    const { frag } = build(tr, nodes, repair);
    const shouldReveal = (reveal || wasLoading) && u.id !== 'i1122' && u.id !== 'i919' && !u.closest('#buttonBar');
    withMutating(() => {
      u.replaceChildren(frag);
      if (restoreFocus && prevActive.isConnected && document.activeElement !== prevActive) {
        try {
          prevActive.focus({ preventScroll: true });
          if (selStart != null && selEnd != null) prevActive.setSelectionRange(selStart, selEnd);
        } catch {}
      }
      if (shouldReveal) u.classList.add('mat-tr-reveal');
    });
    if (shouldReveal) setTimeout(() => withMutating(() => u.classList.remove('mat-tr-reveal')), 280);
    done.set(u, { src, tr, nodes, groups, atomicSet, orig, origKids, text: ownText(u, atomicSet), repair });
    putTrCache(src, tr);
    saveSessionCache();
    all.add(u);
    return true;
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
      const { frag } = build(d.tr, d.nodes, d.repair);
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
  // Перевод меняет высоту абзацев, и всё ниже изменённого прыгает. Перед вставкой запоминаем блок у верха
  // экрана и после неё прокручиваем страницу так, чтобы он остался на месте (Safari не умеет
  // overflow-anchor сам). Блоки-единицы перевода при этом не удаляются — меняются только их дети.
  function keepScroll(fn) {
    if (scrollY < 1) return fn();
    let el = document.elementFromPoint(innerWidth / 2, Math.min(120, innerHeight / 3));
    while (el && el !== document.body && !isBlock(el)) el = el.parentElement;
    const anchor = el && el !== document.body && el !== document.documentElement ? el : null;
    const before = anchor?.getBoundingClientRect().top;
    try { return fn(); } finally {
      if (anchor?.isConnected) {
        const d = anchor.getBoundingClientRect().top - before;
        if (Math.abs(d) >= 1) scrollBy(0, d);
      }
    }
  }

  const inView = (u) => {
    const r = u.getBoundingClientRect();
    return r.bottom > -200 && r.top < innerHeight + 400 && r.width > 0;
  };

  async function sha1Hex(s) {
    const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function lookupPersistentCache(items) {
    if (!items.length) return [];
    let tid = 0;
    try {
      const work = (async () => {
        if (globalThis.crypto?.subtle && api.storage?.local) {
          const prefix = `t:gemini:${targetLang}:`;
          const keys = await Promise.all(items.map((it) => sha1Hex(it.src).then((h) => prefix + h)));
          const cached = await api.storage.local.get(keys);
          return keys.map((k) => cached[k] ?? null);
        }
        const res = await api.runtime.sendMessage({ type: 'cacheGet', sources: items.map((it) => it.src) });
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

  async function runBatch(batch) {
    const gen = generation;
    inFlight++; render();
    try {
      const res = await Promise.race([
        api.runtime.sendMessage({ type: 'translate', sources: batch.map((b) => b.src) }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('перевод не ответил за 95 с')), 95000)),
      ]);
      if (gen !== generation) return;
      if (!res?.ok) throw new Error(res?.error || 'нет ответа от расширения');
      let missed = false;
      withMutating(() => {
        keepScroll(() => batch.forEach((b, i) => {
          if (res.t[i] && enabled && b.u.isConnected) {
            if (!apply(b, res.t[i])) missed = true;
          } else if (!res.t[i] && b.u.isConnected) {
            bumpFailCount(netFails, b.u, b.src);
            missed = true;
          }
        }));
      });
      errors = 0; lastError = ''; retryAfter = 0;
      clearTimeout(retryTimer); retryTimer = 0;
      if (missed && enabled) schedule(250);
    } catch (e) {
      if (gen === generation) {
        errors++; lastError = String(e.message || e); console.warn('[MA translator]', e);
        const isOffline = navigator.onLine === false;
        const isTransient = /\b(429|503|504)\b|RESOURCE_EXHAUSTED|overloaded|timed out|таймаут|не ответил/i.test(lastError);
        if (!isOffline && !isTransient) {
          batch.forEach((b) => bumpFailCount(netFails, b.u, b.src));
        }
        const delayMs = Math.min(45000, 3000 * (2 ** Math.min(errors - 1, 4)));
        retryAfter = Math.max(retryAfter, Date.now() + delayMs);
        if (enabled && !isOffline) armRetryTimer();
      }
    } finally {
      if (gen === generation) {
        withMutating(() => batch.forEach((b) => { pending.delete(b.u); clearLoading(b.u); }));
        inFlight = Math.max(0, inFlight - 1);
        render();
      } else if (enabled) {
        schedule(0);
      }
    }
  }

  function armRetryTimer() {
    if (!enabled || navigator.onLine === false) return;
    clearTimeout(retryTimer);
    const wait = Math.max(200, retryAfter - Date.now());
    retryTimer = setTimeout(() => {
      retryTimer = 0;
      if (enabled && navigator.onLine !== false) {
        pump();
        schedule(0);
      }
    }, wait);
  }

  let queue = [];
  function pump() {
    if (!enabled || navigator.onLine === false) return;
    if (Date.now() < retryAfter) {
      if (queue.length && !retryTimer) armRetryTimer();
      return;
    }
    const gen = generation;
    while (inFlight < CONCURRENCY && queue.length) {
      const batch = [];
      let chars = 0;
      const firstInView = inView(queue[0].u);
      const maxUnits = firstInView ? VIEW_UNITS : BATCH_UNITS;
      const maxChars = firstInView ? VIEW_CHARS : BATCH_CHARS;
      while (queue.length) {
        const it = queue[0];
        if (!it.u.isConnected) { queue.shift(); pending.delete(it.u); clearLoading(it.u); continue; }
        if (batch.length && (batch.length >= maxUnits || chars + it.src.length > maxChars)) break;
        queue.shift();
        batch.push(it);
        chars += it.src.length;
      }
      if (batch.length) runBatch(batch).then(() => { if (gen === generation) pump(); });
    }
  }

  async function scan() {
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
    if (!items.length) return;

    const missMem = [];
    const syncHits = [];
    for (const it of items) {
      const cached = localFastTranslate(it.src) || trCache.get(it.src);
      if (cached) syncHits.push([it, cached]);
      else {
        pending.add(it.u);
        missMem.push(it);
      }
    }
    let missed = false;
    if (syncHits.length) {
      withMutating(() => {
        keepScroll(() => {
          for (const [it, tr] of syncHits) {
            if (!apply(it, tr, false)) missed = true;
          }
        });
      });
    }
    if (!missMem.length) {
      if (missed && enabled) schedule(250);
      return;
    }

    // Сначала достаём готовое из storage.local / LruCache (~0.2–3 мс) — без шиммера и без очереди к DeepSeek
    const hits = await lookupPersistentCache(missMem);
    if (!enabled || gen !== generation) {
      if (gen === generation) {
        withMutating(() => missMem.forEach((it) => { pending.delete(it.u); clearLoading(it.u); }));
      }
      if (gen !== generation && enabled) schedule(0);
      return;
    }

    // Двухфазный READ -> WRITE (0 layout thrashing)
    const toApply = [];
    const toLoad = [];
    const toExtend = [];
    const todo = [];
    const dead = [];
    missMem.forEach((it, i) => {
      if (!it.u.isConnected) { dead.push(it); return; }
      if (hits[i]) {
        toApply.push([it, hits[i]]);
      } else {
        if (serialize(it.u).src !== it.src) {
          dead.push(it);
          missed = true;
          return;
        }
        const vis = inView(it.u);
        it.vis = vis ? 1 : 0;
        if (vis) {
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

    withMutating(() => {
      for (const it of dead) { pending.delete(it.u); clearLoading(it.u); }
      if (toApply.length) {
        keepScroll(() => {
          for (const [it, tr] of toApply) {
            pending.delete(it.u);
            if (!apply(it, tr)) missed = true;
          }
        });
      }
      for (const [u, m] of toLoad) applyLoading(u, m, 28000);
      for (const u of toExtend) {
        const prev = loadTimers.get(u);
        if (prev) clearTimeout(prev);
        loadTimers.set(u, setTimeout(() => withMutating(() => clearLoading(u)), 28000));
      }
    });
    if (missed && enabled) schedule(250);
    if (!todo.length) return;

    queue.push(...todo);
    queue.sort((a, b) => (b.vis || 0) - (a.vis || 0));
    pump();
  }

  let timer = 0, rafId = 0, lastScanAt = 0, lastScrollAt = 0, scanning = false, rescanQueued = false;
  let rawTexTimer = 0;
  let rawTexTries = new WeakMap();
  addEventListener('scroll', () => { lastScrollAt = performance.now(); }, { passive: true });

  async function runScan() {
    if (scanning) { rescanQueued = true; return; }
    scanning = true;
    lastScanAt = performance.now();
    try {
      await scan();
    } finally {
      // Чистим detached DOM-узлы из сильного Set all, чтобы WeakMap done не держал старые шаги/SVG в памяти WebView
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

  // Единый coalesce-планировщик без двойного запуска rAF + setTimeout и без дёрганья во время скролла
  const schedule = (ms = 120) => {
    if (!enabled) return;
    if (ms <= 0) {
      clearTimeout(timer); timer = 0;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      runScan();
      return;
    }
    const now = performance.now();
    if (now - lastScrollAt < 110) {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      clearTimeout(timer);
      timer = setTimeout(() => { timer = 0; runScan(); }, 130);
      return;
    }
    if (rafId) return;
    if (!scanning && (now - lastScanAt) >= ms) {
      clearTimeout(timer); timer = 0;
      rafId = requestAnimationFrame(() => { rafId = 0; runScan(); });
    } else {
      clearTimeout(timer);
      timer = setTimeout(() => { timer = 0; runScan(); }, ms);
    }
  };

  function isRealMutation(r) {
    const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
    if (!el || el.closest(IGNORE_MUT)) return false;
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

  // До первого paint: мгновенно применяем trCache / RAM-кэш И батчево маскируем новые видимые блоки (0 forced reflow)
  function instant(recs) {
    const roots = new Set();
    for (const r of recs) {
      if (r.type === 'attributes' && !isRealMutation(r)) continue;
      const t = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      if (t && t.isConnected && !t.closest(IGNORE_MUT) && t.textContent.length < 4000) roots.add(t);
    }
    if (!roots.size) return;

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
    if (!collected.length) return;

    const toApply = [];
    const missIdx = [];
    const missSrc = [];
    for (let i = 0; i < collected.length; i++) {
      const it = collected[i];
      if (!it.rawTex) {
        const tr = localFastTranslate(it.src) || trCache.get(it.src);
        if (tr) { toApply.push([it, tr]); continue; }
        missIdx.push(i);
        missSrc.push(it.src);
      }
    }

    // Android RAM-only lookup (<0.2 мс, без диска): моментальный перевод кэшированных шагов без шиммера!
    const ramHits = (missSrc.length && window.__matCacheGetMem) ? window.__matCacheGetMem(missSrc) : null;
    const ramMatched = new Set();
    if (Array.isArray(ramHits)) {
      for (let j = 0; j < missIdx.length; j++) {
        if (ramHits[j]) {
          const it = collected[missIdx[j]];
          toApply.push([it, ramHits[j]]);
          ramMatched.add(missIdx[j]);
        }
      }
    }

    const toLoad = [];
    for (let i = 0; i < collected.length; i++) {
      const it = collected[i];
      if (ramMatched.has(i)) continue;
      if (!it.rawTex && (localFastTranslate(it.src) || trCache.get(it.src))) continue;
      if (inView(it.u)) {
        const m = measureLoading(it.u);
        if (m) toLoad.push([it.u, m, it.rawTex ? 1800 : 28000]);
      }
    }

    if (!toApply.length && !toLoad.length) return;
    withMutating(() => {
      if (toApply.length) {
        keepScroll(() => {
          for (const [it, tr] of toApply) apply(it, tr, false);
        });
      }
      for (const [u, m, ttl] of toLoad) applyLoading(u, m, ttl);
    });
  }

  mo = new MutationObserver((recs) => {
    if (mutating || !enabled) return;
    if (!recs.some(isRealMutation)) return;
    instant(recs);
    schedule();
  });
  mo.observe(document.body, {
    childList: true, subtree: true, characterData: true,
    attributes: true, attributeOldValue: true, attributeFilter: ['style', 'class', 'hidden', 'open'],
  });

  // Без холостого setInterval(2500): досматриваем при возврате на вкладку, pageshow и снятии фокуса с поля
  document.addEventListener('visibilitychange', () => {
    if (enabled && document.visibilityState === 'visible') schedule(80);
  });
  addEventListener('online', () => {
    netFails = new WeakMap();
    errors = 0;
    lastError = '';
    retryAfter = 0;
    clearTimeout(retryTimer);
    retryTimer = 0;
    render();
    if (enabled) {
      pump();
      schedule(100);
    }
  });
  document.addEventListener('focusout', () => { if (enabled) schedule(100); }, true);
  addEventListener('pageshow', () => { if (enabled) schedule(80); });
  if (LAZY) addEventListener('scroll', () => { if (enabled) schedule(200); }, { passive: true });

  // Списки arXiv (/list/…, /catchup/…): под каждой статьёй короткое «чем это интересно» —
  // аннотацию фон берёт у API arXiv, объяснение пишет DeepSeek. Только для статей рядом с экраном.
  const LIST = LAZY && /^\/(list|catchup)\//.test(location.pathname);
  let whyBusy = 0;
  // Текст с формулами $…$: формулы рисует KaTeX (katex.min.js, только на arXiv) в MathML —
  // браузер отображает его сам, без шрифтов и CSS KaTeX.
  function renderWhy(box, text) {
    box.replaceChildren('💡 ');
    const K = globalThis.katex;
    for (const [i, part] of text.split(/(\$[^$]+\$)/).entries()) {
      if (i % 2 && K) {
        const span = document.createElement('span');
        try { span.innerHTML = K.renderToString(part.slice(1, -1), { output: 'mathml', throwOnError: false }); }
        catch { span.textContent = part; }
        box.append(span);
      } else box.append(part);
    }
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
      for (const dt of document.querySelectorAll('dl#articles > dt')) {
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
    const h = document.createElement('div'); h.className = 'mat-nav-h'; h.textContent = 'Разделы'; nav.append(h);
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
    btn.addEventListener('click', () => document.documentElement.classList.toggle('mat-nav-open'));
    nav.addEventListener('click', (e) => { if (e.target === nav) document.documentElement.classList.remove('mat-nav-open'); });
    document.body.append(nav, btn);
    // Прокручиваем само меню к текущему разделу (scrollIntoView в Safari двигает и страницу).
    const c = nav.querySelector('.mat-cur');
    if (c) nav.scrollTop = c.offsetTop - nav.clientHeight / 2;
  }
  // «💡» не генерируется сам: у статей рядом с экраном только смотрим кэш (бесплатно) и показываем
  // готовые объяснения, а для остальных в строке действий кнопка «💡 Объяснить» — запрос к модели по клику.
  const sendExplain = (ids, cacheOnly) => Promise.race([
    api.runtime.sendMessage({ type: 'explain', ids, cacheOnly }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('объяснение не пришло за 90 с')), 90000)),
  ]).then((res) => { if (!res?.ok) throw new Error(res?.error || 'нет ответа'); return res.t; });

  function whyBox(dd, text) {
    let box = dd.querySelector('.mat-why');
    if (!box) { box = document.createElement('div'); box.className = 'mat-why'; dd.append(box); }
    box.classList.toggle('mat-wait', text == null);
    if (text == null) box.textContent = '💡 Думаю…'; else renderWhy(box, text);
    return box;
  }

  function whyButton(dt, dd, id) {
    const btn = document.createElement('a');
    btn.href = '#'; btn.className = 'mat-why-btn'; btn.textContent = '💡';
    btn.title = 'Коротко и простыми словами: что сделали и чем это интересно';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      if (btn.dataset.busy) return;
      btn.dataset.busy = '1';
      let box;
      withMutating(() => { box = whyBox(dd, null); });
      sendExplain([id], false).then(([t]) => {
        if (!t) throw new Error('модель не вернула объяснение');
        withMutating(() => { whyBox(dd, t); btn.remove(); });
      }).catch((err) => {
        console.warn('[MA translator] explain', err);
        withMutating(() => { box.textContent = '💡 Не получилось: ' + (err.message || err); box.classList.add('mat-wait'); });
        delete btn.dataset.busy;
      });
    });
    dt.prepend(btn);
  }

  // HTML-статья arXiv в виде статьи X: колонка 640 px, крупный заголовок, под ним строка автора
  // (имена, «arXiv:… · раздел · дата», PDF и аннотация). Остальное — CSS .mat-article.
  const ARTICLE = LAZY && /^\/html\//.test(location.pathname);
  function articlify() {
    if (!ARTICLE) return;
    const root = document.documentElement;
    root.classList.add('mat-article');
    if (!window.__matDark) root.classList.toggle('mat-feed-dark', matchMedia('(prefers-color-scheme: dark)').matches);
    const h1 = document.querySelector('.ltx_title_document');
    if (!h1 || document.querySelector('.mat-art-head')) return;
    const names = [...document.querySelectorAll('.ltx_authors .ltx_personname')]
      .map((n) => (n.firstChild?.textContent || n.textContent).split('\n')[0].replace(/[\d,*†‡∗]+$/, '').trim())
      .filter(Boolean);
    const wm = (document.getElementById('watermark-tr')?.textContent || '').trim();   // «arXiv:2611.00149v1 [math.CO] 30 Oct 2026»
    const m = /arXiv:(\S+)\s+\[([^\]]+)\]\s*(.*)/.exec(wm);
    const id = m?.[1] || location.pathname.split('/')[2] || '';
    const head = document.createElement('div');
    head.className = 'mat-art-head';
    const first = names[0] || '?';
    const who = document.createElement('div');
    const nm = document.createElement('div'); nm.className = 'mat-art-names';
    const b = document.createElement('b'); b.textContent = first; nm.append(b);
    if (names.length > 1) nm.append(', ' + names.slice(1).join(', '));
    const sub = document.createElement('div'); sub.className = 'mat-art-sub';
    const base = id.replace(/v\d+$/, '');
    const a = (href, text) => { const l = document.createElement('a'); l.href = href; l.textContent = text; return l; };
    sub.append(`arXiv:${base}` + (m ? ` · ${m[2]} · ${m[3]}` : '') + ' · ', a(`/pdf/${id}`, 'PDF'), ' · ', a(`/abs/${id}`, 'Аннотация'));
    who.append(nm, sub);
    head.append(who);
    h1.after(head);
  }

  function whyScan() {
    if (!LIST || whyBusy) return;
    const todo = [];
    for (const dt of document.querySelectorAll('dl#articles dt')) {
      if (dt.dataset.matWhy) continue;
      const id = dt.querySelector('a[title="Abstract"]')?.id;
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
        keepScroll(() => todo.forEach((t, i) => (res[i] ? whyBox(t.dd, res[i]) : whyButton(t.dt, t.dd, t.id))));
      });
    }).finally(() => { whyBusy--; schedule(300); });
  }

  function stopPending() {
    queue.splice(0).forEach((it) => { pending.delete(it.u); clearLoading(it.u); });
    document.querySelectorAll('.mat-tr-loading').forEach(clearLoading);
  }

  function restoreAndResetAll() {
    generation++;
    inFlight = 0;
    retryAfter = 0;
    clearTimeout(retryTimer);
    retryTimer = 0;
    clearTimeout(sessTimer);
    sessTimer = 0;
    trCache.clear();
    fails = new WeakMap();
    netFails = new WeakMap();
    rawTexTries = new WeakMap();
    errors = 0;
    lastError = '';
    withMutating(() => {
      stopPending();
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

  function toggle() {
    enabled = !enabled;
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
      retryAfter = 0;
      clearTimeout(retryTimer);
      retryTimer = 0;
      runScan();
    }
    render();
  }

  // Плашка справа снизу: «RU/EN» — перевод/оригинал (Shift+клик — настройки).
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
  main.addEventListener('click', (e) => (e.shiftKey ? Promise.resolve(api.runtime.sendMessage({ type: 'openOptions' })).catch(() => {}) : toggle()));
  function render() {
    badge.className = !enabled ? 'mat-off' : errors ? 'mat-err' : '';
    main.textContent = !enabled ? 'EN' : inFlight ? `RU · ${inFlight}…` : errors ? 'RU · ошибка' : 'RU';
    main.title = (errors ? lastError + '\n' : '') + 'Клик — перевод/оригинал (Alt+Shift+T). Shift+клик — настройки.';
    window.__matPushState?.();
  }
  // В Chrome и Safari всё управление в меню кнопки расширения (popup.html), плашка там не нужна.
  if (!window.__matDark) document.body.append(badge);

  // Горячая клавиша Alt+Shift+T на странице (в Chrome/Safari, где нет commands в манифесте).
  if (window.__matDark) addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyT') { e.preventDefault(); toggle(); }
  }, true);

  // Сообщения от кнопки расширения и всплывающего меню (popup.js).
  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === 'toggle') toggle();
    else if (msg?.type === 'setTranslate') { if (msg.on !== enabled) toggle(); }
    else if (msg?.type === 'setTheme') { if (window.__matDark?.setTheme) window.__matDark.setTheme(msg.theme); }
    else if (msg?.type === 'setDark') { if (window.__matDark && msg.on !== window.__matDark.get()) window.__matDark.toggle(); }
    else if (msg?.type === 'setDraw') { if (window.__matDraw) window.__matDraw.set(!!msg.on); }
    else if (msg?.type === 'clearCache') {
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

  feedify();
  articlify();
  render();
  if (enabled) runScan();
  api.runtime.sendMessage({ type: 'settings' }).then((s) => {
    const nextEnabled = s?.autoTranslate !== false;
    const nextLang = s?.targetLang || 'русский';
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
    }
    render();
  }).catch(() => {});
})();
