'use strict';
(() => {
  const EMPTY_JS_URL = browser.runtime.getURL('empty.js');
  const parseStrictHttpsHost = (raw) => {
    if (!raw || typeof raw !== 'string') return '';
    let u;
    try { u = new URL(raw); } catch { return ''; }
    if (u.protocol !== 'https:' || u.username || u.password || (u.port !== '' && u.port !== '443')) {
      return '';
    }
    const host = u.hostname.toLowerCase();
    if (!host || host.startsWith('.') || host.includes('..')) return '';
    return host;
  };
  const isArxivUrl = (raw) => {
    const host = parseStrictHttpsHost(raw);
    return host === 'arxiv.org' || host.endsWith('.arxiv.org');
  };
  const isMaOrArxivUrl = (raw) => {
    const host = parseStrictHttpsHost(raw);
    return (
      host === 'mathacademy.com' ||
      host.endsWith('.mathacademy.com') ||
      host === 'arxiv.org' ||
      host.endsWith('.arxiv.org')
    );
  };

  const isMaOrArxivInitiator = (d) =>
    isMaOrArxivUrl(d.documentUrl) || isMaOrArxivUrl(d.originUrl);
  const isArxivInitiator = (d) =>
    isArxivUrl(d.documentUrl) || isArxivUrl(d.originUrl);

  const KATEX_FONT_LIST = [
    'KaTeX_AMS-Regular.woff2',
    'KaTeX_Caligraphic-Bold.woff2',
    'KaTeX_Caligraphic-Regular.woff2',
    'KaTeX_Fraktur-Bold.woff2',
    'KaTeX_Fraktur-Regular.woff2',
    'KaTeX_Main-Bold.woff2',
    'KaTeX_Main-BoldItalic.woff2',
    'KaTeX_Main-Italic.woff2',
    'KaTeX_Main-Regular.woff2',
    'KaTeX_Math-BoldItalic.woff2',
    'KaTeX_Math-Italic.woff2',
    'KaTeX_SansSerif-Bold.woff2',
    'KaTeX_SansSerif-Italic.woff2',
    'KaTeX_SansSerif-Regular.woff2',
    'KaTeX_Script-Regular.woff2',
    'KaTeX_Size1-Regular.woff2',
    'KaTeX_Size2-Regular.woff2',
    'KaTeX_Size3-Regular.woff2',
    'KaTeX_Size4-Regular.woff2',
    'KaTeX_Typewriter-Regular.woff2',
  ];

  const MATHJAX_FONT_LIST = [
    'MathJax_AMS-Regular.woff',
    'MathJax_Calligraphic-Bold.woff',
    'MathJax_Calligraphic-Regular.woff',
    'MathJax_Fraktur-Bold.woff',
    'MathJax_Fraktur-Regular.woff',
    'MathJax_Main-Bold.woff',
    'MathJax_Main-Italic.woff',
    'MathJax_Main-Regular.woff',
    'MathJax_Math-BoldItalic.woff',
    'MathJax_Math-Italic.woff',
    'MathJax_Math-Regular.woff',
    'MathJax_SansSerif-Bold.woff',
    'MathJax_SansSerif-Italic.woff',
    'MathJax_SansSerif-Regular.woff',
    'MathJax_Script-Regular.woff',
    'MathJax_Size1-Regular.woff',
    'MathJax_Size2-Regular.woff',
    'MathJax_Size3-Regular.woff',
    'MathJax_Size4-Regular.woff',
    'MathJax_Typewriter-Regular.woff',
    'MathJax_Vector-Bold.woff',
    'MathJax_Vector-Regular.woff',
    'MathJax_Zero.woff',
  ];

  const KATEX_FONT_BASE = browser.runtime.getURL('katex/fonts/');
  const MJX_MAIN_URL = browser.runtime.getURL('vendor/mathjax/tex-mml-chtml.js');
  const MJX_EXT_BASE = browser.runtime.getURL('vendor/mathjax/input/tex/extensions/');
  const MJX_FONT_BASE = browser.runtime.getURL('vendor/mathjax/output/chtml/fonts/woff-v2/');

  // Case-insensitive maps pointing to exact case-sensitive APK asset URLs
  const KATEX_FONTS = new Map(KATEX_FONT_LIST.map((fn) => [fn.toLowerCase(), KATEX_FONT_BASE + fn]));
  const MATHJAX_FONTS = new Map(MATHJAX_FONT_LIST.map((fn) => [fn.toLowerCase(), MJX_FONT_BASE + fn]));
  const MATHJAX_EXTS = new Map([
    ['bbox.js', MJX_EXT_BASE + 'bbox.js'],
    ['cancel.js', MJX_EXT_BASE + 'cancel.js'],
    ['color.js', MJX_EXT_BASE + 'color.js'],
  ]);
  const MA_VENDOR_MAP = new Map([
    ['/css/font/symbola.woff2', browser.runtime.getURL('vendor/ma/Symbola.woff2')],
    ['/js/jquery.1.11.0.min.js', browser.runtime.getURL('vendor/ma/jquery.1.11.0.min.js')],
    ['/js/mathquill.v2.1.min.js', browser.runtime.getURL('vendor/ma/mathquill.v2.1.min.js')],
    ['/js/prism.js', browser.runtime.getURL('vendor/ma/prism.js')],
  ]);

  // 1) Block GTM / GA / ads / noisy client-errors ONLY for MathAcademy & arXiv (never touch Gemini/OAuth!)
  browser.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (!isMaOrArxivInitiator(details)) return {};
      let u;
      try { u = new URL(details.url); } catch { return {}; }
      const host = u.hostname.toLowerCase();
      const normPath = u.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase();

      if (host === 'mathacademy.com' || host === 'www.mathacademy.com') {
        if (details.method === 'POST' && (normPath === '/api/client-errors' || normPath.startsWith('/api/client-errors/'))) {
          return { cancel: true };
        }
        return {};
      }
      if (details.type === 'script' || (details.type === 'other' && /\.m?js$/i.test(normPath))) {
        return { redirectUrl: EMPTY_JS_URL };
      }
      return { cancel: true };
    },
    {
      urls: [
        '*://googletagmanager.com/*',
        '*://*.googletagmanager.com/*',
        '*://google-analytics.com/*',
        '*://*.google-analytics.com/*',
        '*://analytics.google.com/*',
        '*://*.analytics.google.com/*',
        '*://static.cloudflareinsights.com/*',
        '*://*.doubleclick.net/*',
        '*://*.googleadservices.com/*',
        '*://*.googlesyndication.com/*',
        '*://adservice.google.com/*',
        'https://mathacademy.com/api/client-errors*',
        'https://www.mathacademy.com/api/client-errors*',
      ],
      types: ['script', 'xmlhttprequest', 'beacon', 'ping', 'image', 'sub_frame', 'other'],
    },
    ['blocking']
  );

  // 1b) Cancel render-blocking Adobe Typekit stylesheets/scripts/beacons on arxiv.org/html/* (content.css overrides fonts anyway)
  browser.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (!isArxivInitiator(details)) return {};
      if (details.type === 'script') return { redirectUrl: EMPTY_JS_URL };
      return { cancel: true };
    },
    {
      urls: ['https://use.typekit.net/*', 'https://p.typekit.net/*'],
      types: ['stylesheet', 'script', 'font', 'image', 'other'],
    },
    ['blocking']
  );

  // 1c) Block render-blocking Google Fonts ONLY for MathAcademy & arXiv (never touch Gemini or Google Auth!)
  browser.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (!isMaOrArxivInitiator(details)) return {};
      let u;
      try { u = new URL(details.url); } catch { return {}; }
      if (/icon|material|symbol/i.test(u.pathname + u.search)) return {};
      return { cancel: true };
    },
    {
      urls: ['https://fonts.googleapis.com/*', 'https://fonts.gstatic.com/*'],
      types: ['stylesheet', 'font', 'other'],
    },
    ['blocking']
  );

  // 2) Serve bundled immutable MathJax v3.2.2, KaTeX fonts, Symbola, jQuery, MathQuill, Prism offline (0 ms LTE!)
  // Tightly narrowed URL & type filters avoid stalling MathAcademy's CSS/app JS bundles on parent main thread.
  function resolveMathJaxTail(tailLower) {
    if (tailLower === 'tex-mml-chtml.js') return MJX_MAIN_URL;
    if (tailLower.startsWith('input/tex/extensions/')) {
      return MATHJAX_EXTS.get(tailLower.slice('input/tex/extensions/'.length)) || null;
    }
    if (tailLower.startsWith('output/chtml/fonts/woff-v2/')) {
      return MATHJAX_FONTS.get(tailLower.slice('output/chtml/fonts/woff-v2/'.length)) || null;
    }
    return null;
  }

  browser.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (details.method !== 'GET' && details.method !== 'HEAD') return {};
      let u;
      try { u = new URL(details.url); } catch { return {}; }
      const host = u.hostname.toLowerCase();
      const pathLower = u.pathname.replace(/\/{2,}/g, '/').toLowerCase();

      if (host === 'cdn.jsdelivr.net') {
        if (!isMaOrArxivInitiator(details)) return {};
        const m = pathLower.match(/^\/npm\/mathjax@3(?:\.[0-9]+(?:\.[0-9]+)?)?\/es5\/(.+)$/);
        if (m) {
          const hit = resolveMathJaxTail(m[1]);
          if (hit) return { redirectUrl: hit };
        }
        return {};
      }

      if (host === 'assets.mathacademy.com' || host === 'www.mathacademy.com' || host === 'mathacademy.com') {
        const direct = MA_VENDOR_MAP.get(pathLower);
        if (direct) return { redirectUrl: direct };

        if (pathLower.startsWith('/js/katex/fonts/')) {
          const fn = pathLower.slice('/js/katex/fonts/'.length);
          const hit = KATEX_FONTS.get(fn);
          if (hit) return { redirectUrl: hit };
        }
        const mm = pathLower.match(/^\/js\/mathjax\/(?:es5\/)?(.+)$/);
        if (mm) {
          const hit = resolveMathJaxTail(mm[1]);
          if (hit) return { redirectUrl: hit };
        }
      }
      return {};
    },
    {
      urls: [
        'https://assets.mathacademy.com/css/font/*',
        'https://assets.mathacademy.com/js/jquery.1.11.0.min.js*',
        'https://assets.mathacademy.com/js/mathquill.v2.1.min.js*',
        'https://assets.mathacademy.com/js/prism.js*',
        'https://assets.mathacademy.com/js/katex/fonts/*',
        'https://assets.mathacademy.com/js/mathjax/*',
        'https://www.mathacademy.com/css/font/*',
        'https://www.mathacademy.com/js/jquery.1.11.0.min.js*',
        'https://www.mathacademy.com/js/mathquill.v2.1.min.js*',
        'https://www.mathacademy.com/js/prism.js*',
        'https://www.mathacademy.com/js/katex/fonts/*',
        'https://www.mathacademy.com/js/mathjax/*',
        'https://mathacademy.com/css/font/*',
        'https://mathacademy.com/js/jquery.1.11.0.min.js*',
        'https://mathacademy.com/js/mathquill.v2.1.min.js*',
        'https://mathacademy.com/js/prism.js*',
        'https://mathacademy.com/js/katex/fonts/*',
        'https://mathacademy.com/js/mathjax/*',
        'https://cdn.jsdelivr.net/npm/mathjax@3*',
      ],
      types: ['script', 'font', 'other'],
    },
    ['blocking']
  );

  // 3) Override MathAcademy's short/zero TTL on static /img/*, /graphics/*, /css/*, /js/*, /fonts/* (plus static .riv on assets)
  // and strip CDN Age so Gecko Necko serves them from its 256MB disk cache (0 LTE RTT!).
  const STATIC_ASSET_CT_RE =
    /^(?:text\/css|(?:text|application)\/(?:x-)?javascript|font\/|application\/(?:x-)?font-|application\/vnd\.ms-fontobject|image\/)/i;
  const FONT_ASSET_CT_RE =
    /(?:^font\/|woff|truetype|opentype|vnd\.ms-fontobject|octet-stream)/i;

  browser.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.documentUrl && !isMaOrArxivInitiator(details)) return {};
      if (details.statusCode !== 200 && details.statusCode !== 304) return {};
      if (details.method !== 'GET' && details.method !== 'HEAD') return {};
      let u;
      try { u = new URL(details.url); } catch { return {}; }
      const host = u.hostname.toLowerCase();
      const normPath = u.pathname.replace(/\/{2,}/g, '/');
      const normPathLower = normPath.toLowerCase();
      const isImgOrGraphics =
        normPathLower.startsWith('/img/') || normPathLower.startsWith('/graphics/');
      const isStaticRiv =
        host === 'assets.mathacademy.com' &&
        normPathLower.startsWith('/img/') &&
        normPathLower.endsWith('.riv');
      const isFontPath =
        normPathLower.startsWith('/fonts/') ||
        /\.(?:woff2?|ttf|otf|eot)$/.test(normPathLower);
      const isVersioned = u.searchParams.has('v');

      const origHeaders = details.responseHeaders || [];
      let ccVal = '';
      let contentType = null;
      let hasAge = false;
      let ageSec = 0;
      for (const h of origHeaders) {
        const name = (h.name || '').toLowerCase();
        if (name === 'set-cookie') {
          if (!/^(?:AWSALB|AWSALBCORS|AWSALBTG|AWSALBTGCORS)=/i.test((h.value || '').trim())) return {};
          continue;
        }
        if (name === 'cache-control') {
          const v = h.value || '';
          ccVal = ccVal ? `${ccVal}, ${v}` : v;
        } else if (name === 'content-type') {
          contentType = (h.value || '').trim();
        } else if (name === 'age') {
          hasAge = true;
          const parsed = Number((h.value || '').trim());
          if (Number.isFinite(parsed) && parsed > 0) ageSec = parsed;
        }
      }
      if (/\b(?:no-store|private)\b/i.test(ccVal)) return {};

      let ctRe;
      if (isImgOrGraphics) {
        ctRe = isStaticRiv ? /(?:^image\/|octet-stream)/i : /^image\//i;
      } else if (isFontPath) {
        ctRe = FONT_ASSET_CT_RE;
      } else {
        ctRe = STATIC_ASSET_CT_RE;
      }
      if (details.statusCode === 200) {
        if (!contentType || /^text\/html\b/i.test(contentType) || !ctRe.test(contentType)) return {};
      } else if (contentType !== null && (/^text\/html\b/i.test(contentType) || !ctRe.test(contentType))) {
        return {};
      }

      const isLongLived =
        host === 'assets.mathacademy.com' ||
        normPathLower.startsWith('/graphics/') ||
        normPathLower.startsWith('/fonts/') ||
        isFontPath ||
        isVersioned;
      const targetMaxAge = isLongLived
        ? 2592000
        : (normPathLower.startsWith('/img/') ? 604800 : 86400);

      const m = ccVal.match(/\bmax-age=(\d+)\b/i);
      const existingMaxAge = m ? Number(m[1]) : 0;
      if (
        existingMaxAge >= targetMaxAge &&
        !/\bno-cache\b/i.test(ccVal) &&
        (!hasAge || existingMaxAge - ageSec >= targetMaxAge)
      ) {
        return {};
      }

      const cc = `public, max-age=${Math.max(targetMaxAge, existingMaxAge)}`;
      const headers = origHeaders.filter(
        (h) => !/^(cache-control|pragma|expires|age)$/i.test(h.name)
      );
      headers.push({ name: 'Cache-Control', value: cc });
      return { responseHeaders: headers };
    },
    {
      urls: [
        'https://www.mathacademy.com/img/*',
        'https://mathacademy.com/img/*',
        'https://www.mathacademy.com/graphics/*',
        'https://mathacademy.com/graphics/*',
        'https://www.mathacademy.com/css/*',
        'https://mathacademy.com/css/*',
        'https://www.mathacademy.com/js/*',
        'https://mathacademy.com/js/*',
        'https://www.mathacademy.com/fonts/*',
        'https://mathacademy.com/fonts/*',
        'https://assets.mathacademy.com/img/*',
        'https://assets.mathacademy.com/graphics/*',
        'https://assets.mathacademy.com/css/*',
        'https://assets.mathacademy.com/js/*',
        'https://assets.mathacademy.com/fonts/*',
      ],
      types: ['stylesheet', 'script', 'font', 'image', 'imageset', 'xmlhttprequest', 'other'],
    },
    ['blocking', 'responseHeaders']
  );
})();
