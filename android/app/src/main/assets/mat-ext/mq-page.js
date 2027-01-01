'use strict';
(() => {
  if (window.__matMqPageInstalled) return;
  try {
    Object.defineProperty(window, '__matMqPageInstalled', { value: true });
  } catch {
    window.__matMqPageInstalled = true;
  }

  // Snapshot native prototypes at document_start before page scripts run (Contract C6)
  const origDispatch = EventTarget.prototype.dispatchEvent;
  const origAddEventListener = EventTarget.prototype.addEventListener;
  const origStopImm = Event.prototype.stopImmediatePropagation;
  const origSetAttr = Element.prototype.setAttribute;
  const origRemoveAttr = Element.prototype.removeAttribute;
  const origJsonParse = JSON.parse;
  const origJsonStringify = JSON.stringify;
  const OrigCustomEvent = window.CustomEvent;

  // Per-document 128-bit nonce handshake with bridge-gecko.js (Contract C6)
  const NONCE_RE = /^[0-9a-f]{32}$/;
  function genNonceHex() {
    const buf = new Uint8Array(16);
    crypto.getRandomValues(buf);
    let hex = '';
    for (let i = 0; i < buf.length; i++) hex += buf[i].toString(16).padStart(2, '0');
    return hex;
  }
  let chTok = '';
  try {
    const seeded = window.__matSeedCh;
    if (typeof seeded === 'string' && NONCE_RE.test(seeded)) {
      chTok = seeded;
    }
    try { delete window.__matSeedCh; } catch {}
  } catch {}
  if (!chTok) {
    chTok = genNonceHex();
    let claimed = false;
    try {
      Object.defineProperty(window, '__matClaimCh', {
        configurable: true,
        enumerable: false,
        get() {
          if (claimed) return undefined;
          claimed = true;
          try { delete window.__matClaimCh; } catch {}
          return chTok;
        },
      });
    } catch {}
  }
  const EVT_MQ_EXEC = `mat:${chTok}:mq-exec`;
  const EVT_PREFOCUS = `mat:${chTok}:prefocus`;
  const EVT_ROUTE = `mat:${chTok}:route`;
  const ATTR_HANDLED = `data-mat-mq-${chTok}-handled`;
  const ATTR_OK = `data-mat-mq-${chTok}-ok`;
  const ATTR_OUT = `data-mat-mq-${chTok}-out`;

  const IGNORED_SEL = '#mat-calc-ui, #mat-cheat-ui, #mat-gem-ui, #mat-badge, #flagContentDialog';
  const isIgnored = (el) => !el || !el.closest || !!el.closest(IGNORED_SEL);

  function isUseSystemIme() {
    const root = document.documentElement;
    const attr = root && root.getAttribute('data-mat-sys-ime');
    if (attr === '1') return true;
    if (attr === '0') return false;
    try { return localStorage.getItem('mat-sys-ime') === '1'; } catch { return false; }
  }

  function stampTa(ta) {
    if (!ta) return;
    if (isUseSystemIme()) {
      if (ta.getAttribute('inputmode') === 'none') ta.removeAttribute('inputmode');
    } else {
      if (ta.getAttribute('inputmode') !== 'none') ta.setAttribute('inputmode', 'none');
    }
    if (ta.getAttribute('autocomplete') !== 'off') {
      ta.setAttribute('autocomplete', 'off');
      ta.setAttribute('autocorrect', 'off');
      ta.setAttribute('autocapitalize', 'off');
      ta.setAttribute('spellcheck', 'false');
    }
  }

  function isAnyEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest && el.closest('.mq-editable-field')) return true;
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return !/^(hidden|checkbox|radio|button|submit|reset|file|range|color)$/.test(t);
    }
    return !!(el.isContentEditable || (el.closest && el.closest('[contenteditable="true"], [contenteditable=""]')));
  }

  // 1) Page-world HTMLElement.prototype.focus interception (synchronous, zero Xray, zero IME flash!)
  try {
    const origFocus = HTMLElement.prototype.focus;
    if (origFocus && !origFocus.__matWrapped) {
      const wrappedFocus = function (...args) {
        try {
          if (this && this.tagName === 'TEXTAREA' && this.closest && this.closest('.mq-editable-field') && !isIgnored(this)) {
            stampTa(this);
            origDispatch.call(window, new OrigCustomEvent(EVT_PREFOCUS, { bubbles: false, detail: '1' }));
          } else if (this && isAnyEditable(this) && !(this.closest && this.closest('.mq-editable-field'))) {
            origDispatch.call(window, new OrigCustomEvent(EVT_PREFOCUS, { bubbles: false, detail: '0' }));
          }
        } catch {}
        return origFocus.apply(this, args);
      };
      wrappedFocus.__matWrapped = true;
      HTMLElement.prototype.focus = wrappedFocus;
    }
  } catch {}

  // 1b) SPA route change hook (pushState / replaceState -> window nonce-scoped route event, ignoring #hash-only changes)
  const hrefNoHash = () => location.href.split('#')[0];
  try {
    const origPushState = history.pushState;
    if (typeof origPushState === 'function' && !origPushState.__matWrapped) {
      const wrappedPushState = function (...args) {
        const prevHref = hrefNoHash();
        const ret = origPushState.apply(this, args);
        try {
          if (hrefNoHash() !== prevHref) {
            origDispatch.call(window, new OrigCustomEvent(EVT_ROUTE, { bubbles: false }));
          }
        } catch {}
        return ret;
      };
      wrappedPushState.__matWrapped = true;
      history.pushState = wrappedPushState;
    }
    const origReplaceState = history.replaceState;
    if (typeof origReplaceState === 'function' && !origReplaceState.__matWrapped) {
      const wrappedReplaceState = function (...args) {
        const prevHref = hrefNoHash();
        const ret = origReplaceState.apply(this, args);
        try {
          if (hrefNoHash() !== prevHref) {
            origDispatch.call(window, new OrigCustomEvent(EVT_ROUTE, { bubbles: false }));
          }
        } catch {}
        return ret;
      };
      wrappedReplaceState.__matWrapped = true;
      history.replaceState = wrappedReplaceState;
    }
  } catch {}

  // 2) Synchronous MathQuill command executor (primitive JSON detail + DOM attrs -> zero Xray errors)
  // NEVER call api.MathField(field) fallback — that runs __mathquillify() and wipes MathAcademy handlers!
  function getMqInstance(field) {
    if (!field || !field.isConnected) return null;
    const MQ = window.MathQuill || window.MQ;
    if (!MQ) return null;
    try {
      const api = typeof MQ.getInterface === 'function' ? MQ.getInterface(2) : MQ;
      return typeof api === 'function' ? api(field) : null;
    } catch {
      return null;
    }
  }

  origAddEventListener.call(window, EVT_MQ_EXEC, (e) => {
    try { origStopImm.call(e); } catch {}
    const field = e.target;
    if (!field || field.nodeType !== 1 || !field.classList || !field.classList.contains('mq-editable-field')) return;
    let cmd;
    try { cmd = origJsonParse(String(e.detail || '{}')); } catch { return; }
    try { origRemoveAttr.call(field, ATTR_OUT); } catch {}
    origSetAttr.call(field, ATTR_HANDLED, '1');
    const mf = getMqInstance(field);
    if (!mf) {
      origSetAttr.call(field, ATTR_OK, '0');
      return;
    }
    try {
      const op = cmd.op;
      const val = cmd.val == null ? '' : String(cmd.val);
      if (op === 'has') {
        origSetAttr.call(field, ATTR_OK, '1');
        return;
      }
      if (op === 'latex') {
        const out = typeof mf.latex === 'function' ? String(mf.latex() || '') : '';
        origSetAttr.call(field, ATTR_OUT, out);
        origSetAttr.call(field, ATTR_OK, '1');
        return;
      }
      if (op === 'blur') {
        if (typeof mf.blur === 'function') mf.blur();
        origSetAttr.call(field, ATTR_OK, '1');
        return;
      }
      if (op === 'focus') {
        if (typeof mf.focus === 'function') mf.focus();
        origSetAttr.call(field, ATTR_OK, '1');
        return;
      }
      const ta = field.querySelector('.mq-textarea textarea');
      if ((!ta || document.activeElement !== ta) && typeof mf.focus === 'function') {
        mf.focus();
      }
      if (op === 'keystroke') mf.keystroke(val);
      else if (op === 'cmd') mf.cmd(val);
      else if (op === 'write') mf.write(val);
      else if (op === 'fn') {
        const sel = mf.__controller && mf.__controller.cursor && mf.__controller.cursor.selection;
        const inner = sel && typeof sel.latex === 'function' ? String(sel.latex() || '') : '';
        if (inner) {
          mf.write(val + '\\left(' + inner + '\\right)');
        } else {
          mf.write(val + '\\left(\\right)');
          mf.keystroke('Left');
        }
      } else if (op === 'typed') {
        for (const ch of val) mf.typedText(ch);
      } else if (op === 'clear') {
        mf.latex('');
        if (mf.__controller) {
          try { if (mf.__controller.root && typeof mf.__controller.root.reflow === 'function') mf.__controller.root.reflow(); } catch {}
        }
        if (ta) {
          try { ta.dispatchEvent(new Event('input', { bubbles: true })); } catch {}
        }
      } else if (op === 'set-latex') {
        mf.latex(val);
        if (typeof mf.moveToRightEnd === 'function') mf.moveToRightEnd();
        if (mf.__controller) {
          try { if (!val && mf.__controller.root && typeof mf.__controller.root.reflow === 'function') mf.__controller.root.reflow(); } catch {}
          try { if (typeof mf.__controller.scrollHoriz === 'function') mf.__controller.scrollHoriz(); } catch {}
        }
        if (ta) {
          try { ta.dispatchEvent(new Event('input', { bubbles: true })); } catch {}
        }
        const out = typeof mf.latex === 'function' ? String(mf.latex() || '') : '';
        origSetAttr.call(field, ATTR_OUT, out);
      } else if (op === 'in-special') {
        const curEl = field.querySelector('.mq-cursor, .mq-selection');
        const inSpecial = !!(curEl && curEl.closest && curEl.closest('.mq-matrix-cases, .mq-latex-command-input'));
        if (inSpecial) {
          const prevLatex = typeof mf.latex === 'function' ? String(mf.latex() || '') : '';
          mf.keystroke('Enter');
          const nextLatex = typeof mf.latex === 'function' ? String(mf.latex() || '') : '';
          origSetAttr.call(field, ATTR_OUT, origJsonStringify({ handled: true, prevLatex, latex: nextLatex }));
        } else {
          origSetAttr.call(field, ATTR_OUT, origJsonStringify({ handled: false }));
        }
      } else if (op === 'enter') {
        const curEl = field.querySelector('.mq-cursor, .mq-selection');
        const inSpecial = !!(curEl && curEl.closest && curEl.closest('.mq-matrix-cases, .mq-latex-command-input'));
        if (inSpecial || typeof mf.typedText !== 'function') mf.keystroke('Enter');
        else mf.typedText('\n');
      } else if (op === 'tab') {
        const ctrl = mf.__controller;
        const cur = ctrl && ctrl.cursor;
        let moved;
        if (cur) {
          const hadSel = !!cur.selection;
          const prevL = cur[-1];
          const prevP = cur.parent;
          mf.keystroke('Tab');
          moved = (hadSel && !cur.selection) || !!(cur.parent !== prevP || cur[-1] !== prevL);
        } else {
          const hadSel = !!field.querySelector('.mq-selection');
          const curBefore = field.querySelector('.mq-cursor');
          const pBefore = curBefore ? curBefore.parentElement : null;
          const sBefore = curBefore ? curBefore.previousSibling : null;
          mf.keystroke('Tab');
          const curAfter = field.querySelector('.mq-cursor');
          moved = (hadSel && !field.querySelector('.mq-selection') && !!curAfter) || !!(curBefore && curAfter && (curAfter.parentElement !== pBefore || curAfter.previousSibling !== sBefore));
        }
        origSetAttr.call(field, ATTR_OUT, moved ? '1' : '0');
      } else {
        origSetAttr.call(field, ATTR_OK, '0');
        return;
      }
      origSetAttr.call(field, ATTR_OK, '1');
    } catch {
      origSetAttr.call(field, ATTR_OK, '0');
    }
  }, true);

  // 3) Safe LTE Network Wrapper (MathAcademy page world: auto-retry GET, non-destructive manual-retry for submit POST)
  let netToastEl = null;
  let netToastTimer = 0;
  let retryBannerEl = null;
  let bannerReqSeq = 0;
  let activeBannerSeq = 0;
  let lastSucceededSubmitSeq = 0;
  let activeSubmitPosts = 0;
  let activeSlowSubmitToasts = 0;
  let lastSubmitClickAt = 0;
  let lastRetryClickAt = 0;

  const SUBMIT_TRIGGER_SEL = 'table#buttonBar td#buttons > div[data-mat-w="quiz-submit"], table#buttonBar td#buttons > div:last-child, .questionWidget-submitButton, #confirmationDialog .button, button[type="submit"], input[type="submit"]';
  const SUBMIT_PATH_RE = /\/(?:submit|grade|finish|complete)(?:\/|$)/i;
  const CANCEL_BTN_TEXT_RE = /^(?:cancel|отмена|отменить|no|нет|stay|остаться|close|закрыть|keep\s+working|продолжить(?:\s+работу)?|return(?:\s+to\s+\w+)?|вернуться(?:\s+к\s+\S+)?|back(?:\s+to\s+\w+)?|go\s+back|назад(?:\s+к\s+\S+)?)(?=$|[\s.,!?:;()\-/])/i;
  const NON_SUBMIT_CONFIRM_RE = /(?:^|[^A-Za-zА-Яа-яЁё0-9_])(?:exit|leave|quit|skip|abandon|выйти|покинуть|пропустить)(?=$|[^A-Za-zА-Яа-яЁё0-9_])/i;
  const QUIZ_NAV_BTN_RE = /^(?:prev(?:ious)?|back|next|назад|далее|вперёд|вперед|предыдущ(?:ий|ая|ее)?|следующ(?:ий|ая|ее)?)(?:\s+(?:question|вопрос))?$/i;

  function isCancelLikeBtn(el) {
    if (!el) return false;
    if (el.matches && el.matches('#i188, #i403')) return true;
    const txt = String(el.textContent || el.value || '').trim();
    return !!txt && CANCEL_BTN_TEXT_RE.test(txt);
  }

  function isNonSubmitConfirmBtn(el) {
    if (!el) return false;
    const txt = String(el.textContent || el.value || '').trim();
    return !!txt && NON_SUBMIT_CONFIRM_RE.test(txt);
  }

  document.addEventListener('click', (e) => {
    const t = e.target;
    const hit = t && t.closest ? t.closest(SUBMIT_TRIGGER_SEL) : null;
    if (!hit) return;
    if (hit.classList.contains('questionWidget-skipButton') || isCancelLikeBtn(hit)) return;
    const txt = String(hit.textContent || hit.value || '').trim();
    if (QUIZ_NAV_BTN_RE.test(txt)) return;
    if (hit.closest('#confirmationDialog') && NON_SUBMIT_CONFIRM_RE.test(txt)) return;
    if (isRetryBtnDisabled(hit)) return;
    lastSubmitClickAt = performance.now();
  }, true);

  function parseHttpSameOrigin(rawUrl) {
    if (!rawUrl) return null;
    try {
      const u = new URL(String(rawUrl), location.href);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.origin === location.origin) {
        return u;
      }
    } catch {}
    return null;
  }
  function isClientErrorsPath(u) {
    if (!u) return false;
    const p = u.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase();
    return p === '/api/client-errors' || p.startsWith('/api/client-errors/');
  }
  function isDialogShown(el) {
    if (!el || !el.isConnected) return false;
    if (el.style.display === 'none') return false;
    try {
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.05;
    } catch {
      return true;
    }
  }
  function isElemVisible(el) {
    if (!isDialogShown(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 8 && r.height > 8;
  }
  function hideNetToast() {
    clearTimeout(netToastTimer);
    netToastTimer = 0;
    if (netToastEl) netToastEl.style.opacity = '0';
  }
  function dismissRetryBanner(seq = 0) {
    if (seq && activeBannerSeq && seq < activeBannerSeq) return;
    if (retryBannerEl) { retryBannerEl.remove(); retryBannerEl = null; }
    activeBannerSeq = 0;
  }
  origAddEventListener.call(window, EVT_ROUTE, () => dismissRetryBanner());
  origAddEventListener.call(window, 'popstate', () => dismissRetryBanner(), { passive: true });
  function showNetToast(msg, durationMs = 2600) {
    if (!document.body || retryBannerEl) return;
    if (!netToastEl || !netToastEl.isConnected) {
      netToastEl = document.createElement('div');
      netToastEl.id = 'mat-net-toast';
      netToastEl.className = 'notranslate';
      netToastEl.setAttribute('data-mat-toast', '1');
      netToastEl.style.cssText = 'position:fixed;left:50%;top:max(14px, env(safe-area-inset-top, 14px));bottom:auto;transform:translateX(-50%);max-width:calc(100vw - 96px);box-sizing:border-box;display:flex;align-items:center;justify-content:center;flex-wrap:wrap;text-align:center;z-index:2147483646;padding:8px 14px;border-radius:10px;background:rgba(24,24,27,0.94);color:#f4f4f5;border:1px solid rgba(255,255,255,0.14);font:500 13px/1.3 -apple-system,system-ui,sans-serif;pointer-events:none;box-shadow:0 8px 24px rgba(0,0,0,0.4);transition:opacity .18s;opacity:0;';
      document.body.appendChild(netToastEl);
    }
    netToastEl.textContent = msg;
    netToastEl.style.opacity = '1';
    clearTimeout(netToastTimer);
    netToastTimer = 0;
    if (durationMs > 0) {
      netToastTimer = setTimeout(() => {
        netToastTimer = 0;
        if (netToastEl) netToastEl.style.opacity = '0';
      }, durationMs);
    }
  }
  function isSubmitCurrentlyProcessing(urlStr) {
    const dlg = document.getElementById('processingDialog');
    if (isDialogShown(dlg)) return true;
    if (document.querySelector('table#buttonBar td#buttons > div.processing, .questionWidget-submitButton.processing, button[type="submit"].processing')) {
      return true;
    }
    if (lastSubmitClickAt > 0 && (performance.now() - lastSubmitClickAt) < 1800) {
      return true;
    }
    if (urlStr) {
      const u = parseHttpSameOrigin(urlStr);
      if (u && SUBMIT_PATH_RE.test(u.pathname)) return true;
    }
    return false;
  }
  function unblockProcessingDialog() {
    const dlg = document.getElementById('processingDialog');
    const wasVisible = isDialogShown(dlg);
    if (dlg && dlg.style.display !== 'none') dlg.style.display = 'none';
    document.querySelectorAll('.processing').forEach((el) => el.classList.remove('processing'));
    if (wasVisible) {
      const otherOpen = ['confirmationDialog', 'messageBox', 'flagContentDialog'].some((id) => isDialogShown(document.getElementById(id)));
      if (!otherOpen) {
        document.querySelectorAll('#overlay, #modalOverlay, #dialogBackground, .modalOverlay').forEach((el) => {
          el.style.display = 'none';
        });
      }
    }
  }
  function isRetryBtnDisabled(el) {
    if (!el) return true;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.getAttribute('data-mat-w-dis') === '1') return true;
    const cl = el.classList;
    if (cl.contains('disabled') || cl.contains('c110') || cl.contains('processing')) return true;
    try {
      const cur = getComputedStyle(el).cursor;
      if (cur === 'not-allowed' || (el.tagName !== 'BUTTON' && el.tagName !== 'INPUT' && cur === 'default')) return true;
    } catch {}
    return false;
  }
  function findRetrySubmitButton() {
    const confirmDlg = document.getElementById('confirmationDialog');
    if (isDialogShown(confirmDlg)) {
      const primaryBtns = confirmDlg.querySelectorAll('.button.enabledButton');
      for (let i = primaryBtns.length - 1; i >= 0; i--) {
        const primary = primaryBtns[i];
        if (!isCancelLikeBtn(primary) && !isNonSubmitConfirmBtn(primary) && isElemVisible(primary) && !isRetryBtnDisabled(primary)) {
          return primary;
        }
      }
      const confirmBtns = confirmDlg.querySelectorAll('.button');
      for (let i = confirmBtns.length - 1; i >= 0; i--) {
        const b = confirmBtns[i];
        if (!isCancelLikeBtn(b) && !isNonSubmitConfirmBtn(b) && isElemVisible(b) && !isRetryBtnDisabled(b)) {
          return b;
        }
      }
      return null;
    }
    // NEVER target or click the Timed Quiz #buttonBar Submit-entire-quiz button!
    const selectors = [
      '.questionWidget-submitButton.enabledButton',
      '.questionWidget-submitButton:not([disabled]):not(.disabled)',
      'button[type="submit"]:not([disabled])',
    ];
    for (const sel of selectors) {
      const candidates = document.querySelectorAll(sel);
      for (let i = candidates.length - 1; i >= 0; i--) {
        const el = candidates[i];
        if (el.closest && el.closest('#buttonBar')) continue;
        if (el.classList.contains('questionWidget-skipButton') || isCancelLikeBtn(el)) continue;
        if (isRetryBtnDisabled(el)) continue;
        if (isElemVisible(el)) return el;
      }
    }
    return null;
  }
  function showPostRetryBanner(seq, onRetry, label = 'Связь оборвалась при отправке') {
    if (!document.body) return;
    hideNetToast();
    if (activeSubmitPosts <= 0) unblockProcessingDialog();
    lastSubmitClickAt = 0;
    dismissRetryBanner();
    activeBannerSeq = seq;
    const box = document.createElement('div');
    box.id = 'mat-retry-banner';
    box.className = 'notranslate';
    box.setAttribute('data-mat-toast', '1');
    box.style.cssText = 'position:fixed;left:50%;top:max(14px, env(safe-area-inset-top, 14px));bottom:auto;transform:translateX(-50%);max-width:calc(100vw - 96px);box-sizing:border-box;z-index:2147483647;display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:10px;padding:10px 14px;border-radius:12px;background:#18181b;color:#f4f4f5;border:1px solid rgba(239,68,68,0.55);font:500 13px/1.3 -apple-system,system-ui,sans-serif;box-shadow:0 12px 32px rgba(0,0,0,0.5);';
    const txt = document.createElement('span');
    txt.textContent = label;
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '✕';
    close.style.cssText = 'padding:4px 6px;border:0;background:transparent;color:#a1a1aa;font-size:14px;cursor:pointer;';
    close.onclick = () => { dismissRetryBanner(); };
    if (typeof onRetry === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Повторить отправку';
      btn.style.cssText = 'padding:6px 12px;border-radius:8px;border:0;background:#38bdf8;color:#09090b;font:600 12.5px/1 -apple-system,system-ui,sans-serif;cursor:pointer;';
      btn.onclick = () => {
        const now = performance.now();
        if (activeSubmitPosts > 0 || isSubmitCurrentlyProcessing() || (now - lastRetryClickAt) < 1500) return;
        lastRetryClickAt = now;
        dismissRetryBanner();
        onRetry();
      };
      box.append(txt, btn, close);
    } else {
      box.append(txt, close);
    }
    document.body.appendChild(box);
    retryBannerEl = box;
  }
  function handleSubmitPostFailure(seq, statusCode) {
    if (seq < lastSucceededSubmitSeq) return;
    const isTimedQuiz = !!document.getElementById('buttonBar');
    const subNow = findRetrySubmitButton();
    if (isTimedQuiz && !subNow) {
      const msg = statusCode
        ? `Ошибка сервера (${statusCode}) при отправке — проверьте ответ и повторите вручную`
        : 'Связь оборвалась при отправке — проверьте ответ и повторите вручную';
      showPostRetryBanner(seq, null, msg);
      return;
    }
    const label = statusCode
      ? `Ошибка сервера (${statusCode}) при отправке`
      : 'Связь оборвалась при отправке';
    showPostRetryBanner(seq, () => {
      const sub = findRetrySubmitButton();
      if (sub) sub.click();
      else showNetToast('Нажмите кнопку отправки ответа ещё раз', 2800);
    }, label);
  }

  function abortableDelay(ms, sig) {
    if (!sig) return new Promise((r) => setTimeout(r, ms));
    if (sig.aborted) return Promise.reject(sig.reason || new DOMException('Aborted', 'AbortError'));
    return new Promise((resolve, reject) => {
      const tid = setTimeout(() => {
        sig.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(tid);
        reject(sig.reason || new DOMException('Aborted', 'AbortError'));
      }
      sig.addEventListener('abort', onAbort, { once: true });
    });
  }

  const origFetch = window.fetch;
  if (typeof origFetch === 'function' && !origFetch.__matWrapped) {
    const wrappedFetch = async function (input, init) {
      let urlStr = '';
      if (typeof input === 'string') {
        urlStr = input;
      } else if (input instanceof URL) {
        urlStr = input.href;
      } else if (input && typeof input === 'object' && typeof input.url === 'string') {
        urlStr = input.url;
      } else if (input != null) {
        try { urlStr = String(input); } catch { urlStr = ''; }
      }
      const method = ((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
      const sameOriginUrl = parseHttpSameOrigin(urlStr);
      const isKeepalive = !!((init && init.keepalive) || (input && typeof input === 'object' && input.keepalive));
      if (!sameOriginUrl || isKeepalive || isClientErrorsPath(sameOriginUrl)) {
        return origFetch.apply(window, arguments);
      }
      const callerSig = (init && 'signal' in init)
        ? init.signal
        : ((input && typeof input === 'object' && 'signal' in input) ? input.signal : null);
      if (method === 'GET' || method === 'HEAD') {
        const delays = [900, 2200];
        for (let attempt = 0; attempt <= delays.length; attempt++) {
          if (callerSig && callerSig.aborted) {
            throw callerSig.reason || new DOMException('Aborted', 'AbortError');
          }
          const timeoutAc = typeof AbortController === 'function' ? new AbortController() : null;
          const timeoutTid = timeoutAc
            ? setTimeout(() => {
                try { timeoutAc.abort(new DOMException('The operation timed out.', 'TimeoutError')); }
                catch { timeoutAc.abort(); }
              }, 14000)
            : 0;
          let combinedSig = timeoutAc ? timeoutAc.signal : callerSig;
          let cleanupCombo = null;
          if (callerSig && timeoutAc) {
            if (typeof AbortSignal.any === 'function') {
              combinedSig = AbortSignal.any([callerSig, timeoutAc.signal]);
            } else {
              const onCallerAbort = () => { try { timeoutAc.abort(callerSig.reason); } catch { timeoutAc.abort(); } };
              if (callerSig.aborted) onCallerAbort();
              else {
                callerSig.addEventListener('abort', onCallerAbort, { once: true });
                cleanupCombo = () => {
                  callerSig.removeEventListener('abort', onCallerAbort);
                };
              }
              combinedSig = timeoutAc.signal;
            }
          }
          try {
            const reqInit = combinedSig ? Object.assign({}, init || {}, { signal: combinedSig }) : init;
            const resp = await origFetch.call(window, input, reqInit);
            clearTimeout(timeoutTid);
            if (attempt < delays.length && (resp.status === 502 || resp.status === 503 || resp.status === 504)) {
              if (cleanupCombo) cleanupCombo();
              try { resp.body && resp.body.cancel && resp.body.cancel(); } catch {}
              await abortableDelay(delays[attempt], callerSig);
              continue;
            }
            if (cleanupCombo) cleanupCombo();
            return resp;
          } catch (err) {
            clearTimeout(timeoutTid);
            if (cleanupCombo) cleanupCombo();
            if ((callerSig && callerSig.aborted) || attempt >= delays.length) throw err;
            await abortableDelay(delays[attempt], callerSig);
          }
        }
      }
      if (!(method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')) {
        return origFetch.apply(window, arguments);
      }
      const seq = ++bannerReqSeq;
      const wasSubmit = isSubmitCurrentlyProcessing(urlStr);
      let countedSubmit = false;
      if (wasSubmit) {
        activeSubmitPosts++;
        countedSubmit = true;
      }
      let shownStickyToast = false;
      const slowTid1 = setTimeout(() => {
        if (wasSubmit || isSubmitCurrentlyProcessing(urlStr)) {
          if (!shownStickyToast) {
            shownStickyToast = true;
            activeSlowSubmitToasts++;
          }
          showNetToast('Отправка ответа… слабая сеть (LTE)', 0);
        } else {
          showNetToast('Отправка… слабая сеть (LTE)', 3500);
        }
      }, 3500);
      const slowTid2 = setTimeout(() => {
        if (wasSubmit || isSubmitCurrentlyProcessing(urlStr)) {
          if (!shownStickyToast) {
            shownStickyToast = true;
            activeSlowSubmitToasts++;
          }
          showNetToast('Всё ещё ждём ответ сервера… не закрывайте тест', 0);
        }
      }, 18000);
      const settleSlowToast = () => {
        clearTimeout(slowTid1);
        clearTimeout(slowTid2);
        if (shownStickyToast) {
          shownStickyToast = false;
          activeSlowSubmitToasts = Math.max(0, activeSlowSubmitToasts - 1);
          if (activeSlowSubmitToasts === 0) hideNetToast();
        }
      };
      const releaseSubmitCount = () => {
        if (countedSubmit) {
          countedSubmit = false;
          activeSubmitPosts = Math.max(0, activeSubmitPosts - 1);
        }
      };
      try {
        const resp = await origFetch.apply(window, arguments);
        settleSlowToast();
        releaseSubmitCount();
        const isSubmit = wasSubmit || isSubmitCurrentlyProcessing(urlStr);
        if (resp.ok) {
          if (isSubmit) {
            lastSucceededSubmitSeq = Math.max(lastSucceededSubmitSeq, seq);
            dismissRetryBanner(seq);
          }
        } else if (resp.status >= 500 && isSubmit) {
          handleSubmitPostFailure(seq, resp.status);
        }
        return resp;
      } catch (err) {
        settleSlowToast();
        releaseSubmitCount();
        const aborted = (callerSig && callerSig.aborted) || (err && err.name === 'AbortError');
        if (!aborted) {
          const isSubmit = wasSubmit || isSubmitCurrentlyProcessing(urlStr);
          if (isSubmit) {
            handleSubmitPostFailure(seq, 0);
          } else {
            showNetToast('Связь оборвалась — проверьте страницу', 2800);
          }
        }
        throw err;
      } finally {
        settleSlowToast();
        releaseSubmitCount();
      }
    };
    wrappedFetch.__matWrapped = true;
    window.fetch = wrappedFetch;
  }

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  const xhrMeta = new WeakMap();
  if (origOpen && origSend && !origSend.__matWrapped) {
    XMLHttpRequest.prototype.open = function (method, url) {
      const prev = xhrMeta.get(this);
      if (prev && typeof prev.cleanup === 'function') prev.cleanup();
      xhrMeta.set(this, {
        method: String(method || 'GET').toUpperCase(),
        url: url == null ? '' : String(url),
        cleanup: null,
      });
      return origOpen.apply(this, arguments);
    };
    const wrappedSend = function () {
      const meta = xhrMeta.get(this);
      if (meta && typeof meta.cleanup === 'function') meta.cleanup();
      const m = (meta && meta.method) || 'GET';
      const u = (meta && meta.url) || '';
      const isMutation = m === 'POST' || m === 'PUT' || m === 'PATCH' || m === 'DELETE';
      const sameOriginUrl = isMutation ? parseHttpSameOrigin(u) : null;
      if (isMutation && sameOriginUrl && !isClientErrorsPath(sameOriginUrl)) {
        const xhr = this;
        const seq = ++bannerReqSeq;
        const wasSubmit = isSubmitCurrentlyProcessing(u);
        let countedSubmit = false;
        if (wasSubmit) {
          activeSubmitPosts++;
          countedSubmit = true;
        }
        let shownStickyToast = false;
        let cleaned = false;
        const slowTid1 = setTimeout(() => {
          if (cleaned) return;
          if (wasSubmit || isSubmitCurrentlyProcessing(u)) {
            if (!shownStickyToast) {
              shownStickyToast = true;
              activeSlowSubmitToasts++;
            }
            showNetToast('Отправка ответа… слабая сеть (LTE)', 0);
          } else {
            showNetToast('Отправка… слабая сеть (LTE)', 3500);
          }
        }, 3500);
        const slowTid2 = setTimeout(() => {
          if (cleaned) return;
          if (wasSubmit || isSubmitCurrentlyProcessing(u)) {
            if (!shownStickyToast) {
              shownStickyToast = true;
              activeSlowSubmitToasts++;
            }
            showNetToast('Всё ещё ждём ответ сервера… не закрывайте тест', 0);
          }
        }, 18000);
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          clearTimeout(slowTid1);
          clearTimeout(slowTid2);
          if (shownStickyToast) {
            shownStickyToast = false;
            activeSlowSubmitToasts = Math.max(0, activeSlowSubmitToasts - 1);
            if (activeSlowSubmitToasts === 0) hideNetToast();
          }
          if (countedSubmit) {
            countedSubmit = false;
            activeSubmitPosts = Math.max(0, activeSubmitPosts - 1);
          }
          xhr.removeEventListener('load', onLoad);
          xhr.removeEventListener('abort', cleanup);
          xhr.removeEventListener('error', onFail);
          xhr.removeEventListener('timeout', onFail);
          const curMeta = xhrMeta.get(xhr);
          if (curMeta && curMeta.cleanup === cleanup) curMeta.cleanup = null;
        };
        const onLoad = () => {
          cleanup();
          const isSubmit = wasSubmit || isSubmitCurrentlyProcessing(u);
          if (xhr.status >= 200 && xhr.status < 400) {
            if (isSubmit) {
              lastSucceededSubmitSeq = Math.max(lastSucceededSubmitSeq, seq);
              dismissRetryBanner(seq);
            }
          } else if (xhr.status >= 500 && isSubmit) {
            handleSubmitPostFailure(seq, xhr.status);
          }
        };
        const onFail = () => {
          cleanup();
          const isSubmit = wasSubmit || isSubmitCurrentlyProcessing(u);
          if (isSubmit) {
            handleSubmitPostFailure(seq, 0);
          } else {
            showNetToast('Связь оборвалась — проверьте страницу', 2800);
          }
        };
        if (meta) meta.cleanup = cleanup;
        else xhrMeta.set(xhr, { method: m, url: u, cleanup });
        xhr.addEventListener('load', onLoad);
        xhr.addEventListener('abort', cleanup);
        xhr.addEventListener('error', onFail);
        xhr.addEventListener('timeout', onFail);
        try {
          return origSend.apply(this, arguments);
        } catch (err) {
          cleanup();
          throw err;
        }
      }
      return origSend.apply(this, arguments);
    };
    wrappedSend.__matWrapped = true;
    XMLHttpRequest.prototype.send = wrappedSend;
  }
})();
