'use strict';
// Инженерный калькулятор поверх MathAcademy и arXiv:
// - Кнопка слева снизу (можно скрыть/открыть в любой момент, хоткей Alt+Shift+K)
// - Живой ввод формул с клавиатуры (sin, cos, tan, asin, ln, log, log(b,x), sqrt, cbrt, root, n!, nCr, nPr, pi, e, ans, неявное умножение 2pi / 3(4+5))
// - Мгновенный подсчёт ответа без eval()/Function (100% CSP-безопасный парсер для Chrome, Safari, Firefox и Android)
// - Подсказка точной дроби / радикала / кратного π и копирование по клику.
(() => {
  if (window.__matCalcInstalled) return;
  window.__matCalcInstalled = true;

  const OPEN_KEY = 'mat-calc-open';
  const ANGLE_KEY = 'mat-calc-angle';
  const PAD_KEY = 'mat-calc-pad';
  const POS_KEY = 'mat-calc-pos';
  const HIST_KEY = 'mat-calc-hist';
  const EXPR_KEY = 'mat-calc-expr';

  let isOpen = false;
  let angleMode = 'RAD'; // 'RAD' | 'DEG'
  let showPad = true;
  let pos = null;
  let history = []; // [{ expr, val, text }]
  let lastAns = 0;

  try {
    isOpen = localStorage.getItem(OPEN_KEY) === '1';
    const am = localStorage.getItem(ANGLE_KEY);
    if (am === 'DEG' || am === 'RAD') angleMode = am;
    const sp = localStorage.getItem(PAD_KEY);
    if (sp === '0' || sp === '1') showPad = sp === '1';
    const p = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
    if (p && typeof p.x === 'number' && typeof p.y === 'number') pos = p;
    const h = JSON.parse(localStorage.getItem(HIST_KEY) || 'null');
    if (Array.isArray(h)) {
      history = h.slice(0, 8).filter((x) => x && typeof x.expr === 'string' && typeof x.text === 'string');
      if (history.length && Number.isFinite(history[0].val)) lastAns = history[0].val;
    }
  } catch {}

  const isDarkTheme = () => (
    document.documentElement.classList.contains('mat-dark')
    || document.documentElement.classList.contains('mat-feed-dark')
    || document.documentElement.getAttribute('data-darkreader-scheme') === 'dark'
  );

  // =========================================================================
  // CSP-безопасный инженерный математический парсер (recursive descent)
  // =========================================================================
  function gamma(z) {
    // Приближение Ланцоша для вещественного факториала (x! = Gamma(x+1))
    if (z < 0.5) return Math.PI / (Math.sin(Math.PI * z) * gamma(1 - z));
    z -= 1;
    const p = [
      676.5203681218851, -1259.1392167224028, 771.32342877765313,
      -176.61502916214059, 12.507343278686905, -0.13857109526572012,
      9.9843695780195716e-6, 1.5056327351493116e-7,
    ];
    let x = 0.99999999999980993;
    for (let i = 0; i < p.length; i++) x += p[i] / (z + i + 1);
    const t = z + p.length - 0.5;
    return Math.sqrt(2 * Math.PI) * Math.exp((z + 0.5) * Math.log(t) - t) * x;
  }

  function factorial(n) {
    if (!Number.isFinite(n)) return NaN;
    if (n < 0 && Math.abs(n - Math.round(n)) < 1e-12) return NaN;
    if (n >= 0 && n <= 170 && Math.abs(n - Math.round(n)) < 1e-12) {
      let r = 1;
      for (let i = 2; i <= Math.round(n); i++) r *= i;
      return r;
    }
    if (n > 170) return Infinity;
    return gamma(n + 1);
  }

  function gcd(a, b) {
    let x = Math.abs(Math.round(a)), y = Math.abs(Math.round(b));
    if (!Number.isFinite(x) || !Number.isFinite(y)) return NaN;
    while (y) { const t = x % y; x = y; y = t; }
    return x;
  }

  function lcm(a, b) {
    const g = gcd(a, b);
    if (!Number.isFinite(g)) return NaN;
    return g ? (Math.abs(Math.round(a)) / g) * Math.abs(Math.round(b)) : 0;
  }

  function nCr(n, r) {
    n = Math.round(n); r = Math.round(r);
    if (!Number.isFinite(n) || !Number.isFinite(r)) return NaN;
    if (r < 0 || n < 0 || r > n) return 0;
    r = Math.min(r, n - r);
    let res = 1;
    for (let i = 1; i <= r; i++) {
      res = (res * (n - r + i)) / i;
      if (!Number.isFinite(res)) return Infinity;
    }
    return Math.round(res);
  }

  function nPr(n, r) {
    n = Math.round(n); r = Math.round(r);
    if (!Number.isFinite(n) || !Number.isFinite(r)) return NaN;
    if (r < 0 || n < 0 || r > n) return 0;
    let res = 1;
    for (let i = 0; i < r; i++) {
      res *= (n - i);
      if (!Number.isFinite(res)) return Infinity;
    }
    return res;
  }

  function tokenize(raw) {
    // Нормализуем типографику и юникодные символы
    let s = raw
      .replace(/[×·∙]/g, '*')
      .replace(/[÷]/g, '/')
      .replace(/[−–—]/g, '-')
      .replace(/\*\*/g, '^')
      .replace(/π/gi, 'pi')
      .replace(/τ/gi, 'tau')
      .replace(/φ/gi, 'phi')
      .replace(/∞/g, 'inf')
      .replace(/√/g, ' sqrt ')
      .replace(/²/g, '^2')
      .replace(/³/g, '^3');

    // Запятая верхнего уровня (вне скобок функций log(2,8)/nCr(5,2)) -> десятичная точка (RU-раскладка: 1,5 -> 1.5)
    if (s.includes(',')) {
      let depth = 0;
      let norm = '';
      for (let idx = 0; idx < s.length; idx++) {
        const c = s[idx];
        if (c === '(') depth++;
        else if (c === ')') depth = Math.max(0, depth - 1);
        norm += (c === ',' && depth === 0) ? '.' : c;
      }
      s = norm;
    }

    const tokens = [];
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (/\s/.test(ch)) { i++; continue; }

      // Числа (научная запись [eE][+-]?\d+: 1.5e-7, 1e+5, 2e3; при этом 2e, 2e + 1, 2*e+1, e-1 оставляют e константой)
      if (/[0-9.]/.test(ch)) {
        let start = i;
        let hasDot = ch === '.';
        i++;
        while (i < s.length && (/[0-9]/.test(s[i]) || (!hasDot && s[i] === '.'))) {
          if (s[i] === '.') hasDot = true;
          i++;
        }
        if (i < s.length && (s[i] === 'e' || s[i] === 'E')) {
          const next = s[i + 1];
          const next2 = s[i + 2];
          if ((next >= '0' && next <= '9') || ((next === '+' || next === '-') && next2 >= '0' && next2 <= '9')) {
            i++;
            if (s[i] === '+' || s[i] === '-') i++;
            while (i < s.length && s[i] >= '0' && s[i] <= '9') i++;
          }
        }
        const rawNum = s.slice(start, i);
        const val = Number(rawNum);
        if (!Number.isFinite(val)) throw new Error('Число');
        tokens.push({ t: 'num', v: val });
        continue;
      }

      // Идентификаторы (функции / константы, включая log_<base>)
      if (/[a-zA-Z_]/.test(ch)) {
        let start = i;
        i++;
        while (i < s.length && /[a-zA-Z0-9_]/.test(s[i])) i++;
        if (
          /^log_\d+$/i.test(s.slice(start, i))
          && s[i] === '.'
          && s[i + 1] >= '0' && s[i + 1] <= '9'
        ) {
          i++;
          while (i < s.length && s[i] >= '0' && s[i] <= '9') i++;
        }
        tokens.push({ t: 'id', v: s.slice(start, i).toLowerCase() });
        continue;
      }

      if ('+-*/^%!°(),|'.includes(ch)) {
        tokens.push({ t: 'op', v: ch });
        i++;
        continue;
      }

      throw new Error(`Символ «${ch}»`);
    }

    // Преобразуем |...| в abs(...) там, где это возможно, или считаем простым обрамлением
    const withAbs = [];
    let absDepth = 0;
    for (let k = 0; k < tokens.length; k++) {
      const tok = tokens[k];
      if (tok.t === 'op' && tok.v === '|') {
        const prev = withAbs[withAbs.length - 1];
        const canClose = absDepth > 0 && prev && (
          prev.t === 'num' || (prev.t === 'id' && !isFnName(prev.v))
          || (prev.t === 'op' && (prev.v === ')' || prev.v === '!' || prev.v === '%' || prev.v === '°'))
        );
        if (canClose) {
          withAbs.push({ t: 'op', v: ')' });
          absDepth--;
        } else {
          withAbs.push({ t: 'id', v: 'abs' }, { t: 'op', v: '(' });
          absDepth++;
        }
      } else {
        withAbs.push(tok);
      }
    }

    // Неявное умножение: 2pi -> 2*pi, 2(3+4) -> 2*(3+4), (1+2)(3+4) -> (1+2)*(3+4), 2sin(x) -> 2*sin(x), 5!2 -> 5!*2
    const out = [];
    for (let k = 0; k < withAbs.length; k++) {
      const cur = withAbs[k];
      const prev = out[out.length - 1];
      if (prev) {
        const prevEndsVal = (
          prev.t === 'num'
          || (prev.t === 'id' && !isFnName(prev.v))
          || (prev.t === 'op' && (prev.v === ')' || prev.v === '!' || prev.v === '%' || prev.v === '°'))
        );
        const curStartsVal = (
          cur.t === 'num'
          || cur.t === 'id'
          || (cur.t === 'op' && cur.v === '(')
        );
        if (prevEndsVal && curStartsVal && !(prev.t === 'num' && cur.t === 'num')) {
          out.push({ t: 'op', v: '*' });
        }
      }
      out.push(cur);
    }

    return out;
  }

  const CONSTS = {
    pi: () => Math.PI,
    e: () => Math.E,
    tau: () => Math.PI * 2,
    phi: () => (1 + Math.sqrt(5)) / 2,
    ans: () => lastAns,
    inf: () => Infinity,
  };

  function getFuncs(deg) {
    const toRad = (x) => (deg ? (x * Math.PI) / 180 : x);
    const fromRad = (x) => (deg ? (x * 180) / Math.PI : x);
    const snapTrig = (v) => (Math.abs(v) < 1e-15 ? 0 : v);
    const sinVal = (x) => snapTrig(Math.sin(toRad(x)));
    const cosVal = (x) => snapTrig(Math.cos(toRad(x)));
    return {
      sin: (x) => sinVal(x),
      cos: (x) => cosVal(x),
      tan: (x) => { const c = cosVal(x); return c === 0 ? NaN : sinVal(x) / c; },
      tg: (x) => { const c = cosVal(x); return c === 0 ? NaN : sinVal(x) / c; },
      cot: (x) => { const s = sinVal(x); return s === 0 ? NaN : cosVal(x) / s; },
      ctg: (x) => { const s = sinVal(x); return s === 0 ? NaN : cosVal(x) / s; },
      sec: (x) => { const c = cosVal(x); return c === 0 ? NaN : 1 / c; },
      csc: (x) => { const s = sinVal(x); return s === 0 ? NaN : 1 / s; },
      asin: (x) => fromRad(Math.asin(x)),
      arcsin: (x) => fromRad(Math.asin(x)),
      acos: (x) => fromRad(Math.acos(x)),
      arccos: (x) => fromRad(Math.acos(x)),
      atan: (x) => fromRad(Math.atan(x)),
      arctan: (x) => fromRad(Math.atan(x)),
      atan2: (y, x) => fromRad(Math.atan2(y, x)),
      sinh: (x) => Math.sinh(x),
      cosh: (x) => Math.cosh(x),
      tanh: (x) => Math.tanh(x),
      asinh: (x) => Math.asinh(x),
      acosh: (x) => Math.acosh(x),
      atanh: (x) => Math.atanh(x),
      ln: (x) => Math.log(x),
      log: (...a) => (a.length >= 2
        ? (!(a[0] > 0 && a[0] !== 1 && a[1] > 0) ? NaN : Math.log(a[1]) / Math.log(a[0]))
        : Math.log10(a[0])),
      log10: (x) => Math.log10(x),
      log2: (x) => Math.log2(x),
      lg: (x) => Math.log10(x),
      exp: (x) => Math.exp(x),
      sqrt: (x) => Math.sqrt(x),
      cbrt: (x) => Math.cbrt(x),
      root: (n, x) => (x < 0 && Math.abs(n % 2) === 1 ? -Math.pow(-x, 1 / n) : Math.pow(x, 1 / n)),
      pow: (a, b) => Math.pow(a, b),
      abs: (x) => Math.abs(x),
      sign: (x) => Math.sign(x),
      floor: (x) => Math.floor(x),
      ceil: (x) => Math.ceil(x),
      round: (x, d = 0) => {
        if (!d) return Math.round(x);
        const f = Math.pow(10, Math.round(d));
        return Math.round(x * f) / f;
      },
      min: (...a) => Math.min(...a),
      max: (...a) => Math.max(...a),
      avg: (...a) => a.reduce((s, v) => s + v, 0) / a.length,
      mean: (...a) => a.reduce((s, v) => s + v, 0) / a.length,
      hypot: (...a) => Math.hypot(...a),
      gcd: (a, b) => gcd(a, b),
      lcm: (a, b) => lcm(a, b),
      fact: (x) => factorial(x),
      ncr: (n, r) => nCr(n, r),
      c: (n, r) => nCr(n, r),
      comb: (n, r) => nCr(n, r),
      npr: (n, r) => nPr(n, r),
      p: (n, r) => nPr(n, r),
      perm: (n, r) => nPr(n, r),
      deg: (x) => (x * 180) / Math.PI,
      rad: (x) => (x * Math.PI) / 180,
      mod: (a, b) => ((a % b) + b) % b,
    };
  }

  const FUNCS_RAD = getFuncs(false);
  const FUNCS_DEG = getFuncs(true);
  const FN_NAMES = new Set(Object.keys(FUNCS_RAD));
  const LOG_BASE_RE = /^log_(\d+(?:\.\d+)?|e|pi)$/i;
  function parseLogBaseFn(name) {
    const m = LOG_BASE_RE.exec(name);
    if (!m) return null;
    const bStr = m[1].toLowerCase();
    const base = bStr === 'e' ? Math.E : bStr === 'pi' ? Math.PI : Number(bStr);
    return (x) => (!(base > 0 && base !== 1 && x > 0) ? NaN : Math.log(x) / Math.log(base));
  }
  function isFnName(name) {
    return FN_NAMES.has(name) || LOG_BASE_RE.test(name);
  }

  function evaluateExpr(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return { empty: true };

    const tokens = tokenize(trimmed);
    if (!tokens.length) return { empty: true };

    // Мягко дозакрываем незакрытые скобки при живом вводе (например `sin(pi/6`)
    let openParens = 0;
    for (const t of tokens) {
      if (t.t === 'op' && t.v === '(') openParens++;
      else if (t.t === 'op' && t.v === ')') openParens--;
    }
    while (openParens > 0) {
      tokens.push({ t: 'op', v: ')' });
      openParens--;
    }

    const funcs = angleMode === 'DEG' ? FUNCS_DEG : FUNCS_RAD;
    let posIdx = 0;
    const peek = () => tokens[posIdx];
    const next = () => tokens[posIdx++];

    function parseAdd() {
      let left = parseMul();
      while (peek() && peek().t === 'op' && (peek().v === '+' || peek().v === '-')) {
        const op = next().v;
        const right = parseMul();
        left = op === '+' ? left + right : left - right;
      }
      return left;
    }

    function parseMul() {
      let left = parseUnary();
      while (peek() && peek().t === 'op' && (peek().v === '*' || peek().v === '/')) {
        const op = next().v;
        const right = parseUnary();
        left = op === '*' ? left * right : left / right;
      }
      return left;
    }

    function parseUnary() {
      if (peek() && peek().t === 'op' && (peek().v === '+' || peek().v === '-')) {
        const op = next().v;
        const val = parseUnary();
        return op === '-' ? -val : val;
      }
      return parsePow();
    }

    function parsePow() {
      let base = parsePostfix();
      if (peek() && peek().t === 'op' && peek().v === '^') {
        next();
        const exp = parseUnary(); // правоассоциативность: 2^3^2 = 2^(3^2), 2^-3 = 2^(-3)
        return Math.pow(base, exp);
      }
      return base;
    }

    function parsePostfix() {
      let val = parsePrimary();
      while (peek() && peek().t === 'op' && (peek().v === '!' || peek().v === '%' || peek().v === '°')) {
        const op = next().v;
        if (op === '!') val = factorial(val);
        else if (op === '%') val = val / 100;
        else if (op === '°') val = angleMode === 'RAD' ? (val * Math.PI) / 180 : val;
      }
      return val;
    }

    function parsePrimary() {
      const tok = peek();
      if (!tok) throw new Error('Неполная формула');

      if (tok.t === 'num') {
        next();
        return tok.v;
      }

      if (tok.t === 'op' && tok.v === '(') {
        next();
        const val = parseAdd();
        if (!peek() || peek().t !== 'op' || peek().v !== ')') throw new Error('Нет )');
        next();
        return val;
      }

      if (tok.t === 'id') {
        const name = next().v;
        // Функция (включая log_<base>)
        const fn = funcs[name] || parseLogBaseFn(name);
        if (fn) {
          if (peek() && peek().t === 'op' && peek().v === '(') {
            next();
            const args = [];
            if (!peek() || peek().t !== 'op' || peek().v !== ')') {
              args.push(parseAdd());
              while (peek() && peek().t === 'op' && peek().v === ',') {
                next();
                args.push(parseAdd());
              }
            }
            if (!peek() || peek().t !== 'op' || peek().v !== ')') throw new Error('Нет )');
            next();
            if (!args.length) throw new Error('Нужен аргумент');
            return fn(...args);
          }
          // Поддержка короткой записи без скобок: sin pi, sqrt 2, ln e (sin 30 * 2 = (sin 30) * 2)
          const arg = parseUnary();
          return fn(arg);
        }
        if (CONSTS[name]) return CONSTS[name]();
        throw new Error(`Неизвестно: ${name}`);
      }

      throw new Error('Неполная формула');
    }

    const val = parseAdd();
    if (posIdx < tokens.length) throw new Error('Лишний символ');
    if (Number.isNaN(val)) throw new Error('Не определено');
    return { val };
  }

  function cleanZero(n) {
    return n === 0 ? 0 : n;
  }

  function formatNumber(n) {
    if (!Number.isFinite(n)) return n > 0 ? '∞' : '-∞';
    n = cleanZero(n);
    if (n === 0) return '0';
    const abs = Math.abs(n);
    if (abs >= 1e12 || abs < 1e-6) {
      return n.toExponential(8).replace(/\.?0+e/, 'e').replace('e+', ' × 10^').replace('e', ' × 10^');
    }
    // Убираем погрешность float (0.1 + 0.2 -> 0.3, 12 значащих цифр)
    const rounded = Number(n.toPrecision(12));
    return String(rounded);
  }

  // Поиск красивого точного вида: p/q, pπ/q, p√k/q (для быстрой проверки в MathAcademy!)
  function approxRational(x, maxDen = 500, eps = 1e-11, maxNum = 10000) {
    if (!Number.isFinite(x)) return null;
    const sign = x < 0 ? -1 : 1;
    const ax = Math.abs(x);
    if (ax < eps || ax > maxNum + 1) return null;
    let h1 = 1, h2 = 0, k1 = 0, k2 = 1;
    let b = ax;
    for (let iter = 0; iter < 16; iter++) {
      const a = Math.floor(b);
      const h = a * h1 + h2;
      const k = a * k1 + k2;
      if (k > maxDen || h > maxNum) break;
      h2 = h1; h1 = h;
      k2 = k1; k1 = k;
      if (Math.abs(ax - h1 / k1) <= eps * Math.max(1, ax)) {
        return { p: sign * h1, q: k1 };
      }
      const rem = b - a;
      if (rem < 1e-12) break;
      b = 1 / rem;
    }
    return null;
  }

  function findExactForm(n) {
    if (!Number.isFinite(n)) return '';
    n = cleanZero(n);
    if (n === 0 || Math.abs(n - Math.round(n)) < 1e-11) return '';

    // 1. Обыкновенная дробь p/q
    const r = approxRational(n, 500, 1e-11, 10000);
    if (r && r.q > 1) return `${r.p}/${r.q}`;

    // 2. Кратное π: pπ/q
    const rp = approxRational(n / Math.PI, 48, 1e-11, 100);
    if (rp && rp.p !== 0) {
      const sign = rp.p < 0 ? '-' : '';
      const ap = Math.abs(rp.p);
      const num = ap === 1 ? 'π' : `${ap}π`;
      return rp.q === 1 ? `${sign}${num}` : `${sign}${num}/${rp.q}`;
    }

    // 2b. Кратное π²: pπ²/q
    const rp2 = approxRational(n / (Math.PI * Math.PI), 24, 1e-11, 100);
    if (rp2 && rp2.p !== 0) {
      const sign = rp2.p < 0 ? '-' : '';
      const ap = Math.abs(rp2.p);
      const num = ap === 1 ? 'π²' : `${ap}π²`;
      return rp2.q === 1 ? `${sign}${num}` : `${sign}${num}/${rp2.q}`;
    }

    // 3. Бесквадратные радикалы p√k / q (k ∈ [2..30])
    for (const k of [2, 3, 5, 6, 7, 10, 11, 13, 14, 15, 17, 19, 21, 22, 23, 26, 29, 30]) {
      const rk = approxRational(n / Math.sqrt(k), 24, 1e-11, 100);
      if (rk && rk.p !== 0) {
        const sign = rk.p < 0 ? '-' : '';
        const ap = Math.abs(rk.p);
        const num = ap === 1 ? `√${k}` : `${ap}√${k}`;
        return rk.q === 1 ? `${sign}${num}` : `${sign}${num}/${rk.q}`;
      }
    }
    return '';
  }

  function exactToLatex(exactText) {
    let sign = '';
    let body = exactText;
    if (body.startsWith('-')) {
      sign = '-';
      body = body.slice(1);
    }
    const conv = (s) => s.replace(/π²/g, '\\pi^2').replace(/π/g, '\\pi').replace(/√(\d+)/g, '\\sqrt{$1}');
    if (body.includes('/')) {
      const [num, den] = body.split('/');
      return `${sign}\\frac{${conv(num)}}{${conv(den)}}`;
    }
    return `${sign}${conv(body)}`;
  }

  function toMathQuillLatex(val, exactText = '') {
    if (exactText) return exactToLatex(exactText);
    if (!Number.isFinite(val)) return val > 0 ? '\\infty' : '-\\infty';
    const formatted = formatNumber(val);
    const m = formatted.match(/^(-?\d+(?:\.\d+)?)\s*×\s*10\^(-?\d+)$/);
    if (m) return `${m[1]}\\cdot 10^{${m[2]}}`;
    return formatted;
  }

  function toPlainInsertValue(val, exactText = '') {
    if (exactText) {
      return exactText.replace(/π²/g, 'pi^2').replace(/π/g, 'pi').replace(/√(\d+)/g, 'sqrt($1)');
    }
    if (!Number.isFinite(val)) return val > 0 ? 'infinity' : '-infinity';
    const formatted = formatNumber(val);
    const m = formatted.match(/^(-?\d+(?:\.\d+)?)\s*×\s*10\^(-?\d+)$/);
    if (m) return `${m[1]}e${m[2]}`;
    return formatted;
  }

  window.__matBumpWidget = window.__matBumpWidget || ((activeEl) => {
    for (const id of ['mat-calc-ui', 'mat-gem-ui']) {
      const n = document.getElementById(id);
      if (n) n.style.zIndex = (n === activeEl) ? '2147483643' : '2147483642';
    }
  });

  // =========================================================================
  // DOM-интерфейс калькулятора
  // =========================================================================
  const ui = document.createElement('div');
  ui.id = 'mat-calc-ui';
  ui.className = 'notranslate' + (isOpen ? '' : ' mat-calc-hidden');
  ui.setAttribute('data-mat-calc', '1');

  const toggleBtn = document.createElement('button');
  toggleBtn.id = 'mat-calc-toggle';
  toggleBtn.type = 'button';
  toggleBtn.title = 'Инженерный калькулятор (Alt+Shift+K)';
  toggleBtn.className = isOpen ? 'active' : '';
  toggleBtn.innerHTML =
    '<svg viewBox="0 0 24 24"><rect x="4" y="2.5" width="16" height="19" rx="2.5"/><path d="M8 7h8"/><path d="M8 12h1.5M11.25 12h1.5M14.5 12H16"/><path d="M8 15.5h1.5M11.25 15.5h1.5M14.5 15.5H16"/><path d="M8 18.5h4.75M14.5 18.5H16"/></svg><span>Calc</span>';

  const panel = document.createElement('div');
  panel.id = 'mat-calc-panel';
  panel.tabIndex = -1;
  panel.style.outline = 'none';
  if (!showPad) panel.classList.add('mcalc-compact');

  // Шапка
  const head = document.createElement('div');
  head.id = 'mat-calc-head';

  const grip = document.createElement('span');
  grip.className = 'mcalc-grip';
  grip.title = 'Перетащить калькулятор (двойной клик — сбросить)';

  const title = document.createElement('span');
  title.className = 'mcalc-title';
  title.textContent = 'Калькулятор';

  const btnUndo = document.createElement('button');
  btnUndo.type = 'button';
  btnUndo.id = 'mat-calc-undo';
  btnUndo.className = 'mcalc-pill-btn';
  btnUndo.textContent = '↶';
  btnUndo.title = 'Отменить (⌘Z / Ctrl+Z)';
  btnUndo.disabled = true;

  const btnAngle = document.createElement('button');
  btnAngle.type = 'button';
  btnAngle.id = 'mat-calc-angle';
  btnAngle.className = 'mcalc-pill-btn' + (angleMode === 'DEG' ? ' active is-deg' : '');
  btnAngle.textContent = angleMode;
  btnAngle.title = 'Переключить радианы / градусы';

  const btnPad = document.createElement('button');
  btnPad.type = 'button';
  btnPad.className = 'mcalc-pill-btn' + (showPad ? ' active' : '');
  btnPad.textContent = '⌨';
  btnPad.title = 'Показать / скрыть кнопки';

  const btnClose = document.createElement('button');
  btnClose.type = 'button';
  btnClose.className = 'mcalc-close';
  btnClose.textContent = '×';
  btnClose.title = 'Скрыть калькулятор (Esc / Alt+Shift+K)';

  head.append(grip, title, btnUndo, btnAngle, btnPad, btnClose);

  // История
  const histEl = document.createElement('div');
  histEl.id = 'mat-calc-hist';

  // Экран формулы + живой результат
  const display = document.createElement('div');
  display.className = 'mcalc-display';

  const input = document.createElement('input');
  input.id = 'mat-calc-input';
  input.type = 'text';
  input.autocomplete = 'off';
  input.autocapitalize = 'none';
  input.autocorrect = 'off';
  input.enterKeyHint = 'done';
  input.spellcheck = false;
  input.placeholder = 'sin(pi/6) + sqrt(3)^2 ...';
  try { input.value = localStorage.getItem(EXPR_KEY) || ''; } catch {}

  const resRow = document.createElement('div');
  resRow.className = 'mcalc-res-row';

  const exactEl = document.createElement('span');
  exactEl.id = 'mat-calc-exact';
  exactEl.title = 'Нажми, чтобы скопировать точный вид';

  const resultEl = document.createElement('div');
  resultEl.id = 'mat-calc-result';
  resultEl.className = 'muted';
  resultEl.textContent = '= 0';
  resultEl.title = 'Нажми, чтобы скопировать ответ';

  const insertBtn = document.createElement('button');
  insertBtn.id = 'mat-calc-insert';
  insertBtn.type = 'button';
  insertBtn.textContent = '→';
  insertBtn.title = 'Вставить в поле ответа';

  resRow.append(exactEl, resultEl, insertBtn);
  display.append(input, resRow);

  // Инженерная клавиатура (6 колонок × 5 рядов)
  const pad = document.createElement('div');
  pad.id = 'mat-calc-pad';

  const KEYS = [
    { lbl: 'sin', ins: 'sin(', cls: 'fn' },
    { lbl: 'cos', ins: 'cos(', cls: 'fn' },
    { lbl: 'tan', ins: 'tan(', cls: 'fn' },
    { lbl: 'ln', ins: 'ln(', cls: 'fn' },
    { lbl: 'log', ins: 'log(', cls: 'fn' },
    { lbl: '√', ins: 'sqrt(', cls: 'fn' },

    { lbl: 'asin', ins: 'asin(', cls: 'fn' },
    { lbl: 'acos', ins: 'acos(', cls: 'fn' },
    { lbl: 'atan', ins: 'atan(', cls: 'fn' },
    { lbl: 'xʸ', ins: '^', cls: 'fn' },
    { lbl: 'π', ins: 'pi', cls: 'fn' },
    { lbl: 'e', ins: 'e', cls: 'fn' },

    { lbl: '7', ins: '7' },
    { lbl: '8', ins: '8' },
    { lbl: '9', ins: '9' },
    { lbl: '÷', ins: '/', cls: 'op' },
    { lbl: '(', ins: '(', cls: 'fn' },
    { lbl: ')', ins: ')', cls: 'fn' },

    { lbl: '4', ins: '4' },
    { lbl: '5', ins: '5' },
    { lbl: '6', ins: '6' },
    { lbl: '×', ins: '*', cls: 'op' },
    { lbl: 'n!', ins: '!', cls: 'fn' },
    { lbl: '⌫', act: 'back', cls: 'danger' },

    { lbl: '1', ins: '1' },
    { lbl: '2', ins: '2' },
    { lbl: '3', ins: '3' },
    { lbl: '−', ins: '-', cls: 'op' },
    { lbl: 'ans', ins: 'ans', cls: 'fn' },
    { lbl: 'C', act: 'clear', cls: 'danger' },

    { lbl: '0', ins: '0' },
    { lbl: '.', ins: '.' },
    { lbl: ',', ins: ', ', cls: 'fn' },
    { lbl: '+', ins: '+', cls: 'op' },
    { lbl: 'nCr', ins: 'nCr(', cls: 'fn' },
    { lbl: '=', act: 'enter', cls: 'eq' },
  ];

  let savedCaret = null;
  let lastInteractionInCalc = false;
  const MAX_UNDO = 64;
  const undoStack = [];
  const redoStack = [];
  let isApplyingUndoRedo = false;
  let lastEditKind = '';
  let lastInputAt = 0;
  let lastSnap = { value: input.value, start: input.value.length, end: input.value.length };

  function syncUndoBtn() {
    btnUndo.disabled = undoStack.length === 0;
  }

  function currentCaretRange() {
    const useCaret = document.activeElement === input || savedCaret === null;
    const start = useCaret ? (input.selectionStart ?? input.value.length) : Math.min(savedCaret, input.value.length);
    const end = useCaret ? (input.selectionEnd ?? input.value.length) : start;
    return { start, end };
  }

  function pushUndoBeforeProgrammaticEdit() {
    const cur = currentCaretRange();
    lastSnap = { value: input.value, start: cur.start, end: cur.end };
    undoStack.push({ ...lastSnap });
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    redoStack.length = 0;
    lastEditKind = 'prog';
    lastInputAt = 0;
    syncUndoBtn();
  }

  function syncSnapAfterProgrammaticEdit(caretPos) {
    const posClamped = Math.max(0, Math.min(caretPos ?? input.value.length, input.value.length));
    lastSnap = { value: input.value, start: posClamped, end: posClamped };
  }

  function recordTypedEdit(e) {
    if (isApplyingUndoRedo) return;
    const curVal = input.value;
    const s = input.selectionStart ?? curVal.length;
    const en = input.selectionEnd ?? s;
    if (curVal === lastSnap.value) {
      lastSnap = { value: curVal, start: s, end: en };
      return;
    }
    const now = Date.now();
    const inputType = e?.inputType || '';
    const inserted = typeof e?.data === 'string' ? e.data : '';
    const isSimpleCharInsert = inputType === 'insertText'
      && inserted.length === 1
      && !/[\s+\-*/^(),=!]/.test(inserted)
      && curVal.length === lastSnap.value.length + 1;
    const shouldCoalesce = isSimpleCharInsert
      && lastEditKind === 'type-insert'
      && undoStack.length > 0
      && (now - lastInputAt) < 450;

    if (!shouldCoalesce) {
      undoStack.push({ ...lastSnap });
      if (undoStack.length > MAX_UNDO) undoStack.shift();
      redoStack.length = 0;
    }
    lastEditKind = isSimpleCharInsert ? 'type-insert' : 'type-other';
    lastInputAt = now;
    lastSnap = { value: curVal, start: s, end: en };
    syncUndoBtn();
  }

  function applySnapshot(snap) {
    isApplyingUndoRedo = true;
    try {
      input.value = snap.value;
      const s = Math.max(0, Math.min(snap.start ?? snap.value.length, snap.value.length));
      const en = Math.max(s, Math.min(snap.end ?? s, snap.value.length));
      savedCaret = en;
      if (!isTouchLike() || document.activeElement === input) {
        try { input.setSelectionRange(s, en); } catch {}
      }
      lastSnap = { value: snap.value, start: s, end: en };
      lastEditKind = '';
      lastInputAt = 0;
      evaluateAndRender();
      syncUndoBtn();
    } finally {
      isApplyingUndoRedo = false;
    }
  }

  function calcUndo() {
    if (!undoStack.length) return false;
    const cur = currentCaretRange();
    redoStack.push({ value: input.value, start: cur.start, end: cur.end });
    if (redoStack.length > MAX_UNDO) redoStack.shift();
    applySnapshot(undoStack.pop());
    return true;
  }

  function calcRedo() {
    if (!redoStack.length) return false;
    const cur = currentCaretRange();
    undoStack.push({ value: input.value, start: cur.start, end: cur.end });
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    applySnapshot(redoStack.pop());
    return true;
  }

  function isAndroidApp() { return !!window.__matAndroidInk; }
  function isTouchLike() {
    return !!(
      window.__matAndroidInk
      || (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches)
    );
  }
  function syncInputMode(allowIme = false) {
    if (window.__matAndroidInk) {
      input.inputMode = showPad ? 'none' : 'text';
      return;
    }
    input.inputMode = (showPad && isTouchLike() && !allowIme) ? 'none' : 'text';
  }
  syncInputMode(false);

  function focusInputDesktop() {
    if (!isTouchLike()) input.focus();
  }

  function insertText(str) {
    syncInputMode(false);
    const { start, end } = currentCaretRange();
    pushUndoBeforeProgrammaticEdit();
    input.value = input.value.slice(0, start) + str + input.value.slice(end);
    const caret = start + str.length;
    savedCaret = caret;
    syncSnapAfterProgrammaticEdit(caret);
    if (!isTouchLike() || document.activeElement === input) {
      if (!isTouchLike()) input.focus();
      try { input.setSelectionRange(caret, caret); } catch {}
    } else if (caret === input.value.length) {
      input.scrollLeft = input.scrollWidth;
    }
    evaluateAndRender();
  }

  let padBuilt = false;
  function ensurePadBuilt() {
    if (padBuilt) return;
    padBuilt = true;
    const frag = document.createDocumentFragment();
    for (let idx = 0; idx < KEYS.length; idx++) {
      const k = KEYS[idx];
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mcalc-key' + (k.cls ? ` ${k.cls}` : '');
      b.textContent = k.lbl;
      b.dataset.k = String(idx);
      frag.append(b);
    }
    pad.append(frag);
  }

  function doBackspace() {
    syncInputMode(false);
    const { start: s, end: en } = currentCaretRange();
    if (s !== en) {
      pushUndoBeforeProgrammaticEdit();
      input.value = input.value.slice(0, s) + input.value.slice(en);
      savedCaret = s;
      syncSnapAfterProgrammaticEdit(s);
      if (!isTouchLike() || document.activeElement === input) {
        try { input.setSelectionRange(s, s); } catch {}
      }
    } else if (s > 0) {
      pushUndoBeforeProgrammaticEdit();
      input.value = input.value.slice(0, s - 1) + input.value.slice(s);
      savedCaret = s - 1;
      syncSnapAfterProgrammaticEdit(s - 1);
      if (!isTouchLike() || document.activeElement === input) {
        try { input.setSelectionRange(s - 1, s - 1); } catch {}
      }
    }
    focusInputDesktop();
    evaluateAndRender();
  }

  let backRepeatDelayTid = 0;
  let backRepeatIntTid = 0;
  let backRepeatPid = null;
  let backRepeatDidRepeat = false;
  let backRepeatBtn = null;

  function stopBackRepeat() {
    clearTimeout(backRepeatDelayTid);
    clearInterval(backRepeatIntTid);
    backRepeatDelayTid = 0;
    backRepeatIntTid = 0;
    backRepeatPid = null;
    backRepeatBtn = null;
  }

  pad.addEventListener('pointerdown', (e) => {
    const btn = e.target.closest('.mcalc-key');
    if (!btn) return;
    e.stopPropagation();
    e.preventDefault(); // Не теряем фокус с input (и не вызываем лишнюю системную клавиатуру)
    syncInputMode(false);
    lastInteractionInCalc = true;
    const k = KEYS[Number(btn.dataset.k)];
    if (k && k.act === 'back') {
      stopBackRepeat();
      backRepeatPid = e.pointerId;
      backRepeatBtn = btn;
      backRepeatDidRepeat = false;
      try { btn.setPointerCapture(e.pointerId); } catch {}
      backRepeatDelayTid = setTimeout(() => {
        backRepeatDelayTid = 0;
        if (!isOpen || !btn.isConnected) {
          stopBackRepeat();
          return;
        }
        backRepeatDidRepeat = true;
        doBackspace();
        backRepeatIntTid = setInterval(() => {
          if (!isOpen || !btn.isConnected || !input.value) {
            stopBackRepeat();
            return;
          }
          doBackspace();
        }, 70);
      }, 340);
    }
  });
  pad.addEventListener('pointermove', (e) => {
    if (backRepeatPid === null || e.pointerId !== backRepeatPid || !backRepeatBtn) return;
    const r = backRepeatBtn.getBoundingClientRect();
    if (e.clientX < r.left - 12 || e.clientX > r.right + 12 || e.clientY < r.top - 12 || e.clientY > r.bottom + 12) {
      stopBackRepeat();
    }
  });
  const onBackPointerEnd = (e) => {
    if (backRepeatPid !== null && e.pointerId === backRepeatPid) stopBackRepeat();
  };
  pad.addEventListener('pointerup', onBackPointerEnd);
  pad.addEventListener('pointercancel', onBackPointerEnd);
  pad.addEventListener('lostpointercapture', onBackPointerEnd);
  pad.addEventListener('click', (e) => {
    const btn = e.target.closest('.mcalc-key');
    if (!btn) return;
    e.stopPropagation();
    lastInteractionInCalc = true;
    const k = KEYS[Number(btn.dataset.k)];
    if (!k) return;
    if (k.act === 'clear') {
      syncInputMode(false);
      if (input.value) pushUndoBeforeProgrammaticEdit();
      input.value = '';
      savedCaret = 0;
      syncSnapAfterProgrammaticEdit(0);
      focusInputDesktop();
      evaluateAndRender();
    } else if (k.act === 'back') {
      if (backRepeatDidRepeat) {
        backRepeatDidRepeat = false;
        return;
      }
      doBackspace();
    } else if (k.act === 'enter') {
      commitCurrent();
    } else {
      insertText(k.ins);
    }
  });

  const hint = document.createElement('div');
  hint.className = 'mcalc-hint';
  hint.innerHTML = isAndroidApp()
    ? '<span>= — в историю · → — вставить · тап — копия</span><span>стилус / палец</span>'
    : '<span>Enter — в историю · клик по ответу — копия</span><span>Alt+⇧K</span>';

  panel.append(head, histEl, display, pad, hint);
  ui.append(panel, toggleBtn);

  // =========================================================================
  // Вычисление, история, копирование, перетаскивание
  // =========================================================================
  let currentResultText = '';
  let currentExactText = '';
  let currentVal = null;
  let evalSeq = 0;
  let histNavIdx = -1;
  let histDraft = '';

  const ANSWER_INPUT_SEL =
    '.mq-editable-field, #questions input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="range"]), #stepsFrame input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="range"]), .questionWidget input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="range"]), .question input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="range"])';
  const WIDGET_ROOT_SEL = '#mat-calc-ui, #mat-cheat-ui, #mat-gem-ui, #mat-draw-ui';
  let lastAnswerTarget = null;

  function isVisibleTarget(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden';
  }

  function hasAnswerInputsOnPage() {
    if (typeof window.__matInsertFromCalc === 'function') return true;
    if (isVisibleTarget(lastAnswerTarget)) return true;
    const list = document.querySelectorAll(ANSWER_INPUT_SEL);
    for (let i = 0; i < list.length; i++) {
      if (!list[i].closest(WIDGET_ROOT_SEL) && isVisibleTarget(list[i])) return true;
    }
    return false;
  }

  function desktopInsertIntoAnswer(latex, plain, decPlain) {
    let target = isVisibleTarget(lastAnswerTarget) ? lastAnswerTarget : null;
    if (!target) {
      const list = document.querySelectorAll(ANSWER_INPUT_SEL);
      for (let i = 0; i < list.length; i++) {
        if (!list[i].closest(WIDGET_ROOT_SEL) && isVisibleTarget(list[i])) {
          target = list[i];
          break;
        }
      }
    }
    if (!target) return false;
    try {
      const mqField = target.classList?.contains('mq-editable-field')
        ? target
        : target.closest?.('.mq-editable-field');
      if (mqField) {
        const ta = mqField.querySelector('.mq-textarea textarea, textarea');
        const mqLatex = String(latex || plain || '');
        if (!ta || !mqLatex) return false;
        ta.focus({ preventScroll: true });
        ta.value = '';
        ta.dispatchEvent(new Event('paste', { bubbles: true }));
        ta.value = mqLatex;
        setTimeout(() => {
          if (ta.value === mqLatex) {
            ta.value = '';
            const fb = String(plain || mqLatex);
            for (const ch of fb) {
              if (!document.execCommand('insertText', false, ch)) {
                ta.value = ch;
                ta.dispatchEvent(new InputEvent('input', { bubbles: true, data: ch, inputType: 'insertText' }));
              }
            }
          }
        }, 0);
        return true;
      }
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
        const isNum = target.tagName === 'INPUT' && String(target.type || '').toLowerCase() === 'number';
        const ins = isNum ? String(decPlain ?? '').trim() : String(plain ?? '');
        if (!ins) return false;
        if (isNum && !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(ins)) return false;
        target.focus({ preventScroll: true });
        if (!isNum && document.execCommand('insertText', false, ins)) return true;
        let start = target.value.length;
        let end = start;
        if (!isNum) {
          try {
            if (typeof target.selectionStart === 'number') start = target.selectionStart;
            if (typeof target.selectionEnd === 'number') end = target.selectionEnd;
          } catch {}
        }
        const nextVal = isNum ? ins : (target.value.slice(0, start) + ins + target.value.slice(end));
        const proto = target.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(target, nextVal);
        else target.value = nextVal;
        if (!isNum) {
          const posC = start + ins.length;
          try { target.setSelectionRange(posC, posC); } catch {}
        }
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
    } catch {}
    return false;
  }

  function renderHistory() {
    histEl.innerHTML = '';
    histEl.classList.toggle('has-items', history.length > 0);
    if (history.length > 0) {
      const hHead = document.createElement('div');
      hHead.className = 'mcalc-hist-head';
      const hLbl = document.createElement('span');
      hLbl.textContent = 'История';
      const hClr = document.createElement('button');
      hClr.type = 'button';
      hClr.className = 'mcalc-hist-clear';
      hClr.textContent = 'Очистить';
      hClr.addEventListener('pointerdown', (e) => { e.stopPropagation(); e.preventDefault(); });
      hClr.addEventListener('click', (e) => {
        e.stopPropagation();
        history = [];
        histNavIdx = -1;
        try { localStorage.removeItem(HIST_KEY); } catch {}
        renderHistory();
        focusInputDesktop();
      });
      hHead.append(hLbl, hClr);
      histEl.append(hHead);
    }
    for (const item of history) {
      const row = document.createElement('div');
      row.className = 'mcalc-hrow';
      const ex = document.createElement('span');
      ex.className = 'mcalc-hexpr';
      ex.textContent = item.expr;
      ex.title = 'Вставить выражение';
      ex.addEventListener('click', () => {
        if (input.value !== item.expr) pushUndoBeforeProgrammaticEdit();
        histNavIdx = -1;
        input.value = item.expr;
        savedCaret = input.value.length;
        syncSnapAfterProgrammaticEdit(savedCaret);
        focusInputDesktop();
        evaluateAndRender();
      });
      const rs = document.createElement('span');
      rs.className = 'mcalc-hres';
      rs.textContent = `= ${item.text}`;
      rs.title = 'Вставить значение';
      rs.addEventListener('click', () => insertText(wrapInsertValue(item.text)));
      row.append(ex, rs);
      histEl.append(row);
    }
    if (isOpen) applyPos();
  }

  function wrapInsertValue(txt) {
    return /[×^]/.test(txt) ? `(${txt})` : txt;
  }

  function evaluateAndRender() {
    evalSeq++;
    clearTimeout(resultEl._matCopyTid);
    clearTimeout(exactEl._matCopyTid);
    const raw = input.value;
    try { localStorage.setItem(EXPR_KEY, raw); } catch {}
    currentResultText = '';
    currentExactText = '';
    currentVal = null;
    delete resultEl.dataset.matOrigText;
    delete exactEl.dataset.matOrigText;
    exactEl.classList.remove('show');
    insertBtn.classList.remove('show');
    resultEl.title = 'Нажми, чтобы скопировать ответ';
    exactEl.title = 'Точный вид';
    insertBtn.title = 'Вставить в поле ответа';

    if (!raw.trim()) {
      resultEl.className = 'muted';
      resultEl.textContent = '= 0';
      return;
    }

    try {
      const out = evaluateExpr(raw);
      if (out.empty) {
        resultEl.className = 'muted';
        resultEl.textContent = '= 0';
        return;
      }
      currentVal = out.val;
      currentResultText = formatNumber(out.val);
      resultEl.className = '';
      resultEl.textContent = `= ${currentResultText}`;
      resultEl.title = `${currentResultText} — нажми, чтобы скопировать`;
      if (hasAnswerInputsOnPage()) insertBtn.classList.add('show');

      const exact = findExactForm(out.val);
      if (exact) {
        currentExactText = exact;
        exactEl.textContent = exact;
        exactEl.classList.add('show');
        const plainExact = toPlainInsertValue(out.val, exact);
        exactEl.title = isAndroidApp()
          ? `${exact} — нажми, чтобы вставить`
          : `${exact} — клик: копировать (${plainExact}), Shift+клик: вставить`;
        insertBtn.title = `Вставить точный вид (${exact}) · Shift+клик — десятичный`;
      }
    } catch (err) {
      const msg = String(err.message || '');
      // Пока пользователь допечатывает (например «2+» или «sin(»), показываем мягкое «…» без красного мигания
      if (msg === 'Неполная формула' || /[+\-*/^(,]\s*$/.test(raw.trim())) {
        resultEl.className = 'muted';
        resultEl.textContent = '…';
      } else {
        resultEl.className = 'err';
        resultEl.textContent = msg;
      }
    }
  }

  function commitCurrent() {
    const raw = input.value.trim();
    if (!raw || currentVal === null || !currentResultText) return;
    pushUndoBeforeProgrammaticEdit();
    histNavIdx = -1;
    lastAns = currentVal;
    history.unshift({ expr: raw, val: currentVal, text: currentResultText });
    if (history.length > 8) history = history.slice(0, 8);
    try { localStorage.setItem(HIST_KEY, JSON.stringify(history)); } catch {}
    renderHistory();
    input.value = wrapInsertValue(currentResultText);
    savedCaret = input.value.length;
    syncSnapAfterProgrammaticEdit(savedCaret);
    if (!isTouchLike() || document.activeElement === input) {
      try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
    }
    evaluateAndRender();
    applyPos();
  }

  function flashFeedback(el, label) {
    const origText = el.dataset.matOrigText || el.textContent;
    const mySeq = evalSeq;
    el.dataset.matOrigText = origText;
    clearTimeout(el._matCopyTid);
    el.textContent = label;
    el._matCopyTid = setTimeout(() => {
      if (mySeq === evalSeq && el.textContent === label) el.textContent = origText;
      if (mySeq === evalSeq) delete el.dataset.matOrigText;
    }, 900);
  }

  async function copyValue(el, text) {
    if (!text) return;
    const mySeq = evalSeq;
    let copied = false;
    if (window.MatNative && typeof window.MatNative.copyToClipboard === 'function') {
      try {
        const res = window.MatNative.copyToClipboard(text);
        if (res !== false) copied = true;
      } catch {}
    }
    if (!copied && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch {}
    }
    if (!copied) {
      const prevActive = document.activeElement;
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none;';
      document.body.append(ta);
      try {
        ta.focus({ preventScroll: true });
        ta.select();
        ta.setSelectionRange(0, text.length);
        if (document.execCommand('copy')) copied = true;
      } catch {}
      ta.remove();
      if (prevActive && prevActive !== ta && typeof prevActive.focus === 'function') {
        try { prevActive.focus({ preventScroll: true }); } catch {}
      }
    }
    if (!copied || mySeq !== evalSeq) return;
    flashFeedback(el, 'Скопировано');
  }

  resultEl.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    e.preventDefault();
    lastInteractionInCalc = true;
  });
  exactEl.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    e.preventDefault();
    lastInteractionInCalc = true;
  });
  insertBtn.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    e.preventDefault();
    lastInteractionInCalc = true;
  });
  resultEl.addEventListener('click', (e) => {
    e.stopPropagation();
    if (currentVal !== null && currentResultText) copyValue(resultEl, toPlainInsertValue(currentVal, ''));
  });
  exactEl.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!currentExactText || currentVal === null) return;
    const latex = toMathQuillLatex(currentVal, currentExactText);
    const plain = toPlainInsertValue(currentVal, currentExactText);
    const decPlain = toPlainInsertValue(currentVal, '');
    if (isAndroidApp() || e.shiftKey) {
      if (typeof window.__matInsertFromCalc === 'function' && window.__matInsertFromCalc(latex, plain, decPlain)) {
        flashFeedback(exactEl, 'Вставлено');
        return;
      }
      if (!isAndroidApp() && desktopInsertIntoAnswer(latex, plain, decPlain)) {
        flashFeedback(exactEl, 'Вставлено');
        return;
      }
    }
    copyValue(exactEl, plain);
  });
  insertBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (currentVal === null || !currentResultText) return;
    const useExact = !!currentExactText && !e.shiftKey;
    const latex = toMathQuillLatex(currentVal, useExact ? currentExactText : '');
    const plain = toPlainInsertValue(currentVal, useExact ? currentExactText : '');
    const decPlain = toPlainInsertValue(currentVal, '');
    if (typeof window.__matInsertFromCalc === 'function' && window.__matInsertFromCalc(latex, plain, decPlain)) {
      flashFeedback(resultEl, 'Вставлено');
      return;
    }
    if (!isAndroidApp() && desktopInsertIntoAnswer(latex, plain, decPlain)) {
      flashFeedback(resultEl, 'Вставлено');
      return;
    }
    copyValue(resultEl, plain);
  });

  function syncCaretSelection() {
    const s = input.selectionStart ?? input.value.length;
    const en = input.selectionEnd ?? s;
    savedCaret = en;
    if (input.value === lastSnap.value) {
      lastSnap = { value: input.value, start: s, end: en };
    }
  }

  input.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    lastInteractionInCalc = true;
    if (!window.__matAndroidInk && isTouchLike()) {
      syncInputMode(true);
    }
  });
  input.addEventListener('input', (e) => {
    lastInteractionInCalc = true;
    histNavIdx = -1;
    savedCaret = input.selectionStart ?? input.value.length;
    recordTypedEdit(e);
    evaluateAndRender();
  });
  input.addEventListener('focus', () => {
    lastInteractionInCalc = true;
    window.__matBumpWidget(ui);
  });
  input.addEventListener('keyup', syncCaretSelection);
  input.addEventListener('pointerup', syncCaretSelection);
  input.addEventListener('select', syncCaretSelection);
  input.addEventListener('blur', () => {
    savedCaret = input.selectionStart ?? input.value.length;
    syncInputMode(false);
  });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' || (e.key === '=' && !e.ctrlKey && !e.metaKey && !e.altKey)) {
      e.preventDefault();
      commitCurrent();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === 'ArrowUp' && history.length) {
      e.preventDefault();
      if (histNavIdx === -1) histDraft = input.value;
      histNavIdx = Math.min(history.length - 1, histNavIdx + 1);
      const nextExpr = history[histNavIdx].expr;
      if (input.value !== nextExpr) pushUndoBeforeProgrammaticEdit();
      input.value = nextExpr;
      savedCaret = input.value.length;
      syncSnapAfterProgrammaticEdit(savedCaret);
      try { input.setSelectionRange(savedCaret, savedCaret); } catch {}
      evaluateAndRender();
    } else if (e.key === 'ArrowDown' && histNavIdx >= 0) {
      e.preventDefault();
      histNavIdx--;
      const nextExpr = histNavIdx === -1 ? histDraft : history[histNavIdx].expr;
      if (input.value !== nextExpr) pushUndoBeforeProgrammaticEdit();
      input.value = nextExpr;
      savedCaret = input.value.length;
      syncSnapAfterProgrammaticEdit(savedCaret);
      try { input.setSelectionRange(savedCaret, savedCaret); } catch {}
      evaluateAndRender();
    }
  });

  function getViewportDims() {
    const cw = document.documentElement.clientWidth || window.innerWidth || 1200;
    const ch = document.documentElement.clientHeight || window.innerHeight || 800;
    const vv = window.visualViewport;
    if (vv && vv.scale <= 1.05) {
      return { vw: Math.min(cw, vv.width || cw), vh: Math.min(ch, vv.height || ch) };
    }
    return { vw: cw, vh: ch };
  }

  let posRaf = 0;
  function scheduleApplyPos() {
    if (!isOpen || posRaf) return;
    posRaf = requestAnimationFrame(() => { posRaf = 0; applyPos(); });
  }

  function applyPos(cachedHeight = null) {
    if (!isOpen) return;
    const { vw, vh } = getViewportDims();
    const kp = document.documentElement.classList.contains('mat-keypad-open');
    if (!pos) {
      const defBottom = isTouchLike() ? (kp ? 46 : 60) : 56;
      panel.style.maxHeight = `${Math.max(120, vh - defBottom - 10)}px`;
      return;
    }
    if (cachedHeight == null) panel.style.maxHeight = '';
    const w = panel.offsetWidth || 316;
    const h = cachedHeight != null ? cachedHeight : (panel.offsetHeight || 280);
    const x = Math.max(8, Math.min(vw - w - 8, pos.x));
    const bottomRes = (x < 190 || x + w > vw - 135) ? (kp ? 46 : 56) : 8;
    const maxAvailH = Math.max(120, vh - bottomRes - 8);
    const maxY = Math.max(8, vh - Math.min(h, maxAvailH) - bottomRes);
    const y = Math.max(8, Math.min(maxY, pos.y));
    pos = { x, y };
    panel.style.left = `${x}px`;
    panel.style.top = `${y}px`;
    panel.style.bottom = 'auto';
    panel.style.maxHeight = `${Math.max(120, Math.min(vh - y - bottomRes, maxAvailH))}px`;
  }

  let drag = null;
  head.addEventListener('dblclick', (e) => {
    if (e.target.closest('button')) return;
    e.stopPropagation();
    e.preventDefault();
    pos = null;
    try { localStorage.removeItem(POS_KEY); } catch {}
    panel.style.left = '';
    panel.style.top = '';
    panel.style.bottom = '';
    panel.style.maxHeight = '';
    applyPos();
  });
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !e.isPrimary || drag || e.target.closest('button')) return;
    e.stopPropagation();
    e.preventDefault();
    const r = panel.getBoundingClientRect();
    drag = {
      pointerId: e.pointerId,
      dx: e.clientX - r.left,
      dy: e.clientY - r.top,
      h: panel.offsetHeight || r.height || 280,
    };
    try { head.setPointerCapture(e.pointerId); } catch {}
  });
  head.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.stopPropagation();
    pos = { x: e.clientX - drag.dx, y: e.clientY - drag.dy };
    applyPos(drag.h);
  });
  const endDrag = (e) => {
    if (!drag) return;
    if (e && typeof e.pointerId === 'number' && e.pointerId !== drag.pointerId) return;
    e?.stopPropagation?.();
    const pid = drag.pointerId;
    drag = null;
    try { head.releasePointerCapture(pid); } catch {}
    if (pos) applyPos();
    try { localStorage.setItem(POS_KEY, JSON.stringify(pos)); } catch {}
  };
  head.addEventListener('pointerup', endDrag);
  head.addEventListener('pointercancel', endDrag);
  head.addEventListener('lostpointercapture', endDrag);
  window.addEventListener('blur', () => { if (drag) endDrag(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && drag) endDrag(); });

  function setOpen(next) {
    isOpen = !!next;
    if (!isOpen) {
      stopBackRepeat();
      lastInteractionInCalc = false;
      if (document.activeElement === input) input.blur();
    }
    try { localStorage.setItem(OPEN_KEY, isOpen ? '1' : '0'); } catch {}
    if (isOpen) {
      window.__matBumpWidget(ui);
      ensurePadBuilt();
      if (!histEl.childElementCount && history.length) renderHistory();
    }
    ui.classList.toggle('mat-calc-hidden', !isOpen);
    toggleBtn.classList.toggle('active', isOpen);
    if (isOpen) {
      syncInputMode(false);
      applyPos();
      evaluateAndRender();
      if (!isTouchLike()) {
        setTimeout(() => {
          input.focus();
          try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
        }, 20);
      }
    }
  }

  for (const b of [toggleBtn, btnClose]) {
    b.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (b === toggleBtn) window.__matBumpWidget(ui);
    });
  }
  for (const b of [btnUndo, btnAngle, btnPad]) {
    b.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      lastInteractionInCalc = true;
    });
  }
  panel.addEventListener('pointerdown', (e) => {
    lastInteractionInCalc = true;
    window.__matBumpWidget(ui);
    if (e.target !== input && !e.target.closest?.('input, textarea')) {
      e.preventDefault();
    }
  }, true);
  document.addEventListener('pointerdown', (e) => {
    if (!ui.contains(e.target)) lastInteractionInCalc = false;
  }, true);
  document.addEventListener('focusin', (e) => {
    const t = e.target;
    if (!ui.contains(t)) {
      lastInteractionInCalc = false;
      if (t && t.nodeType === 1 && !t.closest?.(WIDGET_ROOT_SEL)) {
        const mq = t.closest?.('.mq-editable-field');
        if (mq) lastAnswerTarget = mq;
        else if (t.matches?.('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="range"]), textarea')) {
          lastAnswerTarget = t;
        }
      }
    }
  }, true);
  window.addEventListener('mat:native-ink-active', () => {
    lastInteractionInCalc = false;
  });

  toggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(!isOpen);
  });
  btnClose.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(false);
  });
  btnUndo.addEventListener('click', (e) => {
    e.stopPropagation();
    lastInteractionInCalc = true;
    calcUndo();
    focusInputDesktop();
  });
  btnAngle.addEventListener('click', (e) => {
    e.stopPropagation();
    angleMode = angleMode === 'RAD' ? 'DEG' : 'RAD';
    btnAngle.textContent = angleMode;
    btnAngle.classList.toggle('active', angleMode === 'DEG');
    btnAngle.classList.toggle('is-deg', angleMode === 'DEG');
    try { localStorage.setItem(ANGLE_KEY, angleMode); } catch {}
    evaluateAndRender();
    focusInputDesktop();
  });
  btnPad.addEventListener('click', (e) => {
    e.stopPropagation();
    showPad = !showPad;
    btnPad.classList.toggle('active', showPad);
    panel.classList.toggle('mcalc-compact', !showPad);
    syncInputMode(false);
    try { localStorage.setItem(PAD_KEY, showPad ? '1' : '0'); } catch {}
    applyPos();
    focusInputDesktop();
  });

  addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyK') {
      e.preventDefault();
      setOpen(!isOpen);
      return;
    }
    if (!isOpen) return;
    const inCalc = ui.contains(document.activeElement)
      || (e.target instanceof Node && ui.contains(e.target))
      || lastInteractionInCalc;
    if (inCalc && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      return;
    }
    if (inCalc && (e.metaKey || e.ctrlKey) && !e.altKey) {
      const isUndo = e.code === 'KeyZ' && !e.shiftKey;
      const isRedo = (e.code === 'KeyZ' && e.shiftKey) || (e.code === 'KeyY' && e.ctrlKey && !e.metaKey && !e.shiftKey);
      if (isUndo || isRedo) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (isRedo) calcRedo(); else calcUndo();
      }
    }
  }, true);

  addEventListener('resize', scheduleApplyPos, { passive: true });
  window.visualViewport?.addEventListener('resize', scheduleApplyPos, { passive: true });

  let lastKeypadOpen = document.documentElement.classList.contains('mat-keypad-open');
  function syncTheme() {
    ui.dataset.theme = isDarkTheme() ? 'dark' : 'light';
    const kp = document.documentElement.classList.contains('mat-keypad-open');
    if (kp !== lastKeypadOpen) {
      lastKeypadOpen = kp;
      if (isOpen) applyPos();
    }
  }
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-darkreader-scheme'],
  });

  window.__matCalc = {
    isOpen: () => isOpen,
    setOpen,
    toggle: () => { setOpen(!isOpen); return isOpen; },
    eval: (expr) => evaluateExpr(expr),
    hasRecentInteraction: () => lastInteractionInCalc,
  };

  function mount() {
    if (!document.body) return;
    document.body.append(ui);
    syncTheme();
    syncUndoBtn();
    if (isOpen) {
      ensurePadBuilt();
      renderHistory();
      evaluateAndRender();
      applyPos();
    }
  }
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });
})();
