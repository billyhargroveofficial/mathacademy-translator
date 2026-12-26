'use strict';
(() => {
  if (window.__matLoaded) return;
  window.__matLoaded = true;
  const api = globalThis.browser ?? globalThis.chrome;

  // Всё, что переводить нельзя: формулы MathJax/KaTeX, редакторы ответа, код, картинки.
  const ATOMIC = [
    'mjx-container', '.mjpage', '.MathJax', '.katex', 'svg', 'math', 'img', 'canvas',
    'script', 'style', 'code', 'pre', 'textarea', 'input', 'select', 'iframe',
    '.mq-editable-field', '.mq-math-mode', '[contenteditable=""]', '[contenteditable="true"]',
    '.ace_editor', '.notranslate', '#mat-badge', '#mat-winter-bg', '#mat-cheat-ui', '#mat-calc-ui', '[data-mat-cheat]', '[data-mat-draw]', '[data-mat-calc]', '[data-mat-winter]',
    // шапка сайта, меню курсов и диалоги целей — не учебный текст
    '#topBarContainer', '[class^="coursesMenu"]', '[class^="xpGoalsDialog"]',
    // arXiv: шапка и подвал сайта, авторы, список литературы, служебные блоки страницы аннотации
    '.ds-site-header', '.ds-site-footer', '.arxiv-html-header', '.ltx_page_navbar', '.ltx_authors',
    '.ltx_bibliography', '.authors', '.dateline', '.extra-services', '.submission-history', '.metatable',
    '#abs-outer .header', '.modal', '.list-authors', '.mat-why', '.mat-why-btn', '.mat-ava', '.mat-art-head', '#infobox', '#mat-nav', '#mat-nav-btn',
  ].join(',');
  // Статьи arXiv бывают на десятки страниц: переводим только то, что рядом с экраном, и догоняем при прокрутке.
  const LAZY = /(^|\.)arxiv\.org$/.test(location.hostname);
  const BATCH_UNITS = 12, BATCH_CHARS = 1800, CONCURRENCY = 8;

  const done = new WeakMap();   // unit -> {src, tr, nodes, orig, origKids, text}
  const pending = new WeakSet();
  let fails = new WeakMap();  // unit -> сколько раз модель потеряла формулы
  let netFails = new WeakMap();  // unit -> сколько раз запрос перевода упал (сеть, таймаут, API)
  const all = new Set();
  let trCache = new Map();    // src -> перевод, чтобы мгновенно вернуть его, если страница перерисовала текст
  let enabled = true, generation = 0, inFlight = 0, errors = 0, lastError = '', mutating = false;

  const isBlock = (el) => {
    const d = getComputedStyle(el).display;
    return d !== 'inline' && d !== 'contents' && d !== 'none' || el.tagName === 'TD' || el.tagName === 'LI';
  };
  const hasWords = (s) => /[A-Za-z]{2,}/.test(s);
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  function blockOf(node) {
    for (let el = node.parentElement; el && el !== document.body; el = el.parentElement) {
      if (isBlock(el)) return el;
    }
    return null;
  }

  // Превращает блок в строку с метками: <x i="N"></x> — формула/виджет, <gN>…</gN> — strong/em/a.
  function serialize(unit) {
    const nodes = [];
    const top = new Set();
    const walk = (parent) => {
      let s = '';
      for (const n of parent.childNodes) {
        if (n.nodeType === 3) { s += esc(n.data); continue; }
        if (n.nodeType !== 1) continue;
        const i = nodes.push(n) - 1;
        if (parent === unit) top.add(i);
        if (n.matches(ATOMIC) || isBlock(n) || !hasWords(n.textContent)) s += `<x i="${i}"></x>`;
        else s += `<g${i}>${walk(n)}</g${i}>`;
      }
      return s;
    };
    const src = walk(unit).replace(/\s+/g, ' ').trim();
    nodes.top = top;
    return { src, nodes };
  }

  function collect(root) {
    const units = new Set();
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (t) => (hasWords(t.data) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    for (let t; (t = w.nextNode()); ) {
      const p = t.parentElement;
      if (!p || p.closest(ATOMIC)) continue;
      const u = blockOf(t);
      if (!u || units.has(u) || pending.has(u)) continue;
      if (LAZY && !near(u)) continue;
      const d = done.get(u);
      if (d && u.textContent === d.text) continue;   // уже переведено нами
      // Не перестраиваем блок, внутри которого сейчас активно поле ввода / MathQuill
      if (document.activeElement && u.contains(document.activeElement)) continue;
      if ((fails.get(u) || 0) >= 3 || (netFails.get(u) || 0) >= 4) continue;
      units.add(u);
    }
    const out = [];
    for (const u of units) {
      // Сырой TeX до отрисовки MathJax не трогаем — дождёмся следующей мутации.
      // Math Academy пишет формулы и через одиночные $…$ (в квизах MathJax рисует их позже, чем в уроках).
      // Пробелы внутри бывают («$ \\left| … \\right| = $»); ложное срабатывание на «$5 и $10» не страшно —
      // такой абзац просто останется на английском.
      if (/\\\(|\\\[|\$[^$]+\$/.test(u.textContent)) continue;
      const { src, nodes } = serialize(u);
      if (!hasWords(src.replace(/<[^>]+>/g, ''))) continue;
      out.push({ u, src, nodes });
    }
    return out;
  }

  const endsWithPunct = (n) =>
    /[,.;:]$/.test((n.querySelector?.('title')?.textContent ?? n.textContent ?? '').trim());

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
          target.append(afterPunct ? n.data.replace(/^(\s*)[,.;:]/, '$1') : n.data);
          afterPunct = false;
          continue;
        }
        if (n.nodeType !== 1) continue;
        const tag = n.tagName.toLowerCase();
        let m;
        if (tag === 'x' && nodes[+n.getAttribute('i')] && !used.has(+n.getAttribute('i'))) {
          const i = +n.getAttribute('i'); used.add(i); target.append(nodes[i]);
          afterPunct = endsWithPunct(nodes[i]);
        } else if ((m = /^g(\d+)$/.exec(tag)) && nodes[+m[1]] && !used.has(+m[1])) {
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

  function apply(item, tr) {
    const { u, src, nodes } = item;
    const orig = Array.from(u.childNodes);
    const origKids = nodes.map((n) => Array.from(n.childNodes));
    // Проверяем на копиях, что все формулы на месте; иначе оставляем оригинал.
    // Со второй неудачи разрешаем вернуть потерянные формулы на место сами.
    const repair = (fails.get(u) || 0) >= 1;
    const clones = nodes.map((n) => n.cloneNode(false)); clones.top = nodes.top;
    const probe = build(tr, clones, repair);
    if (!probe.complete) {
      fails.set(u, (fails.get(u) || 0) + 1);
      api.runtime.sendMessage({ type: 'invalidate', sources: [src] });
      return false;
    }
    const was = mutating;
    mutating = true;
    const { frag } = build(tr, nodes, repair);
    u.replaceChildren(frag);
    mutating = was;
    done.set(u, { src, tr, nodes, orig, origKids, text: u.textContent, repair });
    trCache.set(src, tr);
    all.add(u);
    return true;
  }

  function showOriginal(u) {
    const d = done.get(u);
    if (!d) return;
    d.nodes.forEach((n, i) => n.replaceChildren(...d.origKids[i]));
    u.replaceChildren(...d.orig);
    d.text = u.textContent;
  }
  function showTranslation(u) {
    const d = done.get(u);
    if (!d) return;
    const { frag } = build(d.tr, d.nodes, d.repair);
    u.replaceChildren(frag);
    d.text = u.textContent;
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

  async function runBatch(batch) {
    const gen = generation;
    inFlight++; render();
    try {
      // Safari может усыпить фоновый скрипт посреди запроса, и ответ не придёт никогда; без таймаута
      // такие запросы навсегда занимают слоты, и новые задания перестают переводиться.
      const res = await Promise.race([
        api.runtime.sendMessage({ type: 'translate', sources: batch.map((b) => b.src) }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('перевод не ответил за 90 с')), 90000)),
      ]);
      if (gen !== generation) return;   // ответ от прежнего провайдера
      if (!res?.ok) throw new Error(res?.error || 'нет ответа от расширения');
      mutating = true;
      keepScroll(() => batch.forEach((b, i) => { if (res.t[i] && enabled && b.u.isConnected) apply(b, res.t[i]); }));
      mutating = false;
      errors = 0; lastError = '';
    } catch (e) {
      errors++; lastError = String(e.message || e); console.warn('[MA translator]', e);
      batch.forEach((b) => netFails.set(b.u, (netFails.get(b.u) || 0) + 1));
      if (gen === generation) setTimeout(() => schedule(0), 3000);   // повтор
    } finally {
      batch.forEach((b) => pending.delete(b.u));
      inFlight--; render();
      if (gen !== generation) schedule();
    }
  }

  let queue = [];
  function pump() {
    while (inFlight < CONCURRENCY && queue.length) {
      const batch = [];
      let chars = 0;
      while (queue.length && batch.length < BATCH_UNITS && chars + queue[0].src.length <= BATCH_CHARS || (queue.length && !batch.length)) {
        const it = queue.shift(); batch.push(it); chars += it.src.length;
      }
      runBatch(batch).then(pump);
    }
  }

  function scan() {
    if (!enabled) return;
    feedify();
    whyScan();
    const items = collect(document.body);
    if (!items.length) return;
    items.forEach((it) => pending.add(it.u));
    // Сначала то, что видно на экране, — чтобы перевод появлялся сразу.
    items.sort((a, b) => inView(b.u) - inView(a.u));
    queue.push(...items);
    pump();
  }

  let timer = 0;
  const schedule = (ms = 250) => { clearTimeout(timer); timer = setTimeout(scan, ms); };
  // Страница может перезаписывать уже переведённый текст тем же исходником (таймер квиза — каждые 0,5 с).
  // Такой текст переводим сразу из кэша в колбэке наблюдателя, до отрисовки, иначе он мигает.
  function instant(recs) {
    const roots = new Set();
    for (const r of recs) {
      if (r.type === 'attributes') continue;
      const t = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      if (t && t.isConnected && !t.closest('#mat-badge, [data-mat-draw], [data-mat-cheat]') && t.textContent.length < 2000) roots.add(t);
    }
    mutating = true;
    keepScroll(() => {
      for (const root of roots) {
        for (const it of collect(root)) {
          const tr = trCache.get(it.src);
          if (tr) apply(it, tr);
        }
      }
    });
    mutating = false;
  }
  new MutationObserver((recs) => {
    if (mutating || !enabled) return;
    if (trCache.size) instant(recs);
    if (recs.some((r) => !r.target.closest?.('#mat-badge, [data-mat-draw], [data-mat-cheat]'))) schedule();
  })
    .observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['style', 'class'] });

  // Подстраховка: если какая-то мутация прошла мимо (задание показали без изменения DOM, наблюдатель
  // сработал во время нашей вставки), раз в 2,5 с досматриваем видимую страницу.
  setInterval(() => { if (enabled && !inFlight && document.visibilityState === 'visible') scan(); }, 2500);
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
    const was = mutating; mutating = true;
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
    mutating = was;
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
      mutating = true; const box = whyBox(dd, null); mutating = false;
      sendExplain([id], false).then(([t]) => {
        if (!t) throw new Error('модель не вернула объяснение');
        mutating = true; whyBox(dd, t); btn.remove(); mutating = false;
      }).catch((err) => {
        console.warn('[MA translator] explain', err);
        mutating = true; box.textContent = '💡 Не получилось: ' + (err.message || err); box.classList.add('mat-wait'); mutating = false;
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
      mutating = true;
      keepScroll(() => todo.forEach((t, i) => (res[i] ? whyBox(t.dd, res[i]) : whyButton(t.dt, t.dd, t.id))));
      mutating = false;
    }).finally(() => { whyBusy--; schedule(300); });
  }

  function toggle() {
    enabled = !enabled;
    mutating = true;
    keepScroll(() => { for (const u of all) if (u.isConnected) (enabled ? showTranslation : showOriginal)(u); });
    mutating = false;
    if (enabled) scan();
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
  main.addEventListener('click', (e) => (e.shiftKey ? api.runtime.sendMessage({ type: 'openOptions' }) : toggle()));
  function render() {
    badge.className = !enabled ? 'mat-off' : errors ? 'mat-err' : '';
    main.textContent = !enabled ? 'EN' : inFlight ? `RU · ${inFlight}…` : errors ? 'RU · ошибка' : 'RU';
    main.title = (errors ? lastError + '\n' : '') + 'Клик — перевод/оригинал (Alt+Shift+T). Shift+клик — настройки.';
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
  api.runtime.sendMessage({ type: 'settings' }).then((s) => {
    enabled = s?.autoTranslate !== false;
    render();
    if (enabled) scan();
  });
})();
