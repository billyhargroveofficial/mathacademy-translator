package ru.billyhargrove.matranslator

import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.provider.Settings
import android.text.SpannableString
import android.text.Spanned
import android.text.style.RelativeSizeSpan
import android.text.style.SubscriptSpan
import android.text.style.SuperscriptSpan
import android.util.Base64
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.LayoutInflater
import android.view.MotionEvent
import android.view.PixelCopy
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.PopupWindow
import android.widget.ProgressBar
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.view.ContextThemeWrapper
import androidx.appcompat.widget.SwitchCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private data class ChromePalette(
        val bg: Int,
        val surface: Int,
        val surfaceAlt: Int,
        val border: Int,
        val borderStrong: Int,
        val fg: Int,
        val fgMuted: Int,
        val icon: Int,
        val accent: Int,
        val chipActiveBg: Int,
        val chipActiveFg: Int,
        val dotOk: Int,
        val dotBusy: Int,
        val dotErr: Int,
        val dotOff: Int,
        val trackBg: Int
    )

    private lateinit var prefs: Prefs
    private lateinit var cacheDb: TranslationCacheDb
    private lateinit var engine: TranslationEngine

    // Split pools so fast cache/cookie ops never starve behind DeepSeek HTTP calls
    private val fastExecutor = Executors.newFixedThreadPool(4) { r ->
        Thread(r, "mat-fast").apply { isDaemon = true }
    }
    private val netExecutor = Executors.newFixedThreadPool(12) { r ->
        Thread(r, "mat-net").apply { isDaemon = true }
    }

    private lateinit var rootLayout: View
    private lateinit var topBar: View
    private lateinit var navCluster: LinearLayout
    private lateinit var navSep1: View
    private lateinit var navSep2: View
    private lateinit var divider: View
    private lateinit var progressBar: ProgressBar
    private lateinit var inkHost: InkHostLayout
    private lateinit var inkOverlay: NativeInkOverlayView
    private lateinit var webView: MathWebView
    private lateinit var btnBack: ImageButton
    private lateinit var btnReload: ImageButton
    private lateinit var btnHome: ImageButton
    private lateinit var tvTitle: TextView
    private lateinit var btnGemini: LinearLayout
    private lateinit var ivGeminiIcon: ImageView
    private lateinit var tvGeminiLabel: TextView
    private lateinit var btnScale: TextView
    private lateinit var btnTranslate: LinearLayout
    private lateinit var viewTranslateDot: View
    private lateinit var tvTranslateLabel: TextView
    private lateinit var topBarSep: View
    private lateinit var btnDark: ImageButton
    private lateinit var btnFullscreen: ImageButton
    private lateinit var btnExitFullscreen: ImageButton
    private lateinit var btnSettings: ImageButton
    private lateinit var canvasContainer: FrameLayout

    private lateinit var geminiPanel: LinearLayout
    private lateinit var geminiHeader: LinearLayout
    private lateinit var geminiDivider: View
    private lateinit var ivGemTitleIcon: ImageView
    private lateinit var tvGemTitle: TextView
    private lateinit var sbGemZoom: SeekBar
    private lateinit var tvGemZoom: TextView
    private lateinit var geminiHeaderSep: View
    private lateinit var btnGemShot: ImageButton
    private lateinit var btnGemWide: ImageButton
    private lateinit var btnGemReload: ImageButton
    private lateinit var btnGemClose: ImageButton
    private lateinit var geminiWebViewContainer: FrameLayout
    private lateinit var geminiProgress: ProgressBar
    private var geminiWebView: WebView? = null
    private var geminiPopupWebView: WebView? = null
    private var geminiFileUploadCallback: ValueCallback<Array<Uri>>? = null

    private lateinit var mathPadContainer: LinearLayout
    private lateinit var mathPadDivider: View
    private lateinit var mathPadRow1: LinearLayout
    private lateinit var mathPadRow2: LinearLayout
    private lateinit var mathPadRow3: LinearLayout

    private val mainHandler = Handler(Looper.getMainLooper())
    private var activeKeyRepeat: Runnable? = null
    private var mathPadVisible = false
    private var mathPadBuilt = false
    private var mathPadIsMq = false
    private var mathPadFxPage = false
    private var mathPadSystemIme = false
    private var lastMathPadBucket = -1
    private var lastMathPadHeight = 0

    private var geminiLoaded = false
    private var geminiWide = false
    private var geminiShotBusy = false
    private var geminiShotWatchdog: Runnable? = null
    private var scalePopup: PopupWindow? = null
    private var lastWebViewWidthPx = 0

    @Volatile
    private var translateEnabled = true
    @Volatile
    private var inFlightCount = 0
    @Volatile
    private var lastError = ""

    private var penReceiverRegistered = false
    private var lastDoubleTapAt = 0L

    private val geminiFilePickerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val cb = geminiFileUploadCallback
        geminiFileUploadCallback = null
        if (cb == null) return@registerForActivityResult
        val uris = WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
        cb.onReceiveValue(uris)
    }

    private val penDoubleTapReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action != HUAWEI_PEN_DOUBLE_TAP || !hasWindowFocus()) return
            val now = System.currentTimeMillis()
            if (now - lastDoubleTapAt < 280L) return
            lastDoubleTapAt = now
            val mode = try {
                Settings.Global.getInt(contentResolver, "double_click_switch_mode", 0)
            } catch (_: Exception) {
                0
            }
            if (mode == 0 || mode == 1) {
                inkHost.togglePenEraserFromDoubleTap()
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        MatAssetStore.preloadAsync(this)
        prefs = Prefs(this)
        cacheDb = TranslationCacheDb(this)
        engine = TranslationEngine(prefs, cacheDb)
        translateEnabled = prefs.autoTranslate

        // Background warm-up: hydrate 2000 SQLite LRU entries + pre-resolve DeepSeek DNS
        fastExecutor.execute { cacheDb.warmUp(2000) }
        netExecutor.execute { engine.prewarm() }

        requestMaxRefreshRate()
        setContentView(R.layout.activity_main)

        rootLayout = findViewById(R.id.rootLayout)
        topBar = findViewById(R.id.topBar)
        navCluster = findViewById(R.id.navCluster)
        navSep1 = findViewById(R.id.navSep1)
        navSep2 = findViewById(R.id.navSep2)
        divider = findViewById(R.id.divider)
        progressBar = findViewById(R.id.progressBar)
        inkHost = findViewById(R.id.inkHost)
        inkOverlay = findViewById(R.id.inkOverlay)
        webView = findViewById(R.id.webView)
        btnBack = findViewById(R.id.btnBack)
        btnReload = findViewById(R.id.btnReload)
        btnHome = findViewById(R.id.btnHome)
        tvTitle = findViewById(R.id.tvTitle)
        btnGemini = findViewById(R.id.btnGemini)
        ivGeminiIcon = findViewById(R.id.ivGeminiIcon)
        tvGeminiLabel = findViewById(R.id.tvGeminiLabel)
        btnScale = findViewById(R.id.btnScale)
        btnTranslate = findViewById(R.id.btnTranslate)
        viewTranslateDot = findViewById(R.id.viewTranslateDot)
        tvTranslateLabel = findViewById(R.id.tvTranslateLabel)
        topBarSep = findViewById(R.id.topBarSep)
        btnDark = findViewById(R.id.btnDark)
        btnFullscreen = findViewById(R.id.btnFullscreen)
        btnExitFullscreen = findViewById(R.id.btnExitFullscreen)
        btnSettings = findViewById(R.id.btnSettings)
        canvasContainer = findViewById(R.id.canvasContainer)
        geminiPanel = findViewById(R.id.geminiPanel)
        geminiHeader = findViewById(R.id.geminiHeader)
        geminiDivider = findViewById(R.id.geminiDivider)
        ivGemTitleIcon = findViewById(R.id.ivGemTitleIcon)
        tvGemTitle = findViewById(R.id.tvGemTitle)
        sbGemZoom = findViewById(R.id.sbGemZoom)
        tvGemZoom = findViewById(R.id.tvGemZoom)
        geminiHeaderSep = findViewById(R.id.geminiHeaderSep)
        btnGemShot = findViewById(R.id.btnGemShot)
        btnGemWide = findViewById(R.id.btnGemWide)
        btnGemReload = findViewById(R.id.btnGemReload)
        btnGemClose = findViewById(R.id.btnGemClose)
        geminiWebViewContainer = findViewById(R.id.geminiWebViewContainer)
        geminiProgress = findViewById(R.id.geminiProgress)
        mathPadContainer = findViewById(R.id.mathPadContainer)
        mathPadDivider = findViewById(R.id.mathPadDivider)
        mathPadRow1 = findViewById(R.id.mathPadRow1)
        mathPadRow2 = findViewById(R.id.mathPadRow2)
        mathPadRow3 = findViewById(R.id.mathPadRow3)
        mathPadSystemIme = prefs.mathPadSystemIme

        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { v, insets ->
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val bars = if (prefs.immersiveMode) {
                insets.getInsets(WindowInsetsCompat.Type.displayCutout())
            } else {
                insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            }
            v.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            insets
        }

        inkHost.attach(webView, inkOverlay)
        inkHost.stylusOnlyMode = prefs.stylusOnlyMode
        inkOverlay.setFrontBufferEnabled(prefs.frontBufferInk)

        setupWebView()
        setupGeminiPanelChrome()
        setupToolbar()
        applyChromeTheme(prefs.darkMode)
        applyImmersiveMode(prefs.immersiveMode)
        btnScale.text = "${prefs.pageScale}%"
        updateTranslateButton()

        // Track WebView width changes (orientation / split-screen) for viewport scale & adaptive keypad
        webView.addOnLayoutChangeListener { _, left, _, right, _, _, _, _, _ ->
            val w = right - left
            if (w > 0 && w != lastWebViewWidthPx) {
                lastWebViewWidthPx = w
                if (isSupportedUrl(webView.url)) {
                    applyPageScale(prefs.pageScale)
                }
                if (geminiPanel.visibility == View.VISIBLE) {
                    updateGeminiPanelSize()
                    clampGeminiTranslation()
                }
                val newBucket = currentMathPadBucket()
                if (mathPadBuilt && newBucket != lastMathPadBucket) {
                    rebuildMathPadKeys()
                }
            }
        }

        // Sync WebView metrics & scroll active MathQuill field into view whenever keypad height changes
        mathPadContainer.addOnLayoutChangeListener { _, _, top, _, bottom, _, _, _, _ ->
            val h = bottom - top
            if (h != lastMathPadHeight) {
                lastMathPadHeight = h
                if (isSupportedUrl(webView.url)) {
                    webView.post {
                        if (!isDestroyed) {
                            webView.evaluateJavascript(
                                "window.__matDraw && window.__matDraw.pushMetrics && window.__matDraw.pushMetrics();" +
                                    if (mathPadVisible) "window.__matMqEnsureVisible && window.__matMqEnsureVisible();" else "",
                                null
                            )
                        }
                    }
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    geminiPopupWebView != null -> {
                        closeGeminiPopup()
                    }
                    mathPadVisible -> {
                        sendMathAction("blur", "")
                        setMathPadVisible(false, false)
                    }
                    geminiPanel.visibility == View.VISIBLE -> {
                        val gwv = geminiWebView
                        if (gwv != null && gwv.canGoBack()) gwv.goBack()
                        else toggleGeminiPanel(false)
                    }
                    prefs.immersiveMode -> {
                        prefs.immersiveMode = false
                        applyImmersiveMode(false)
                    }
                    webView.canGoBack() -> {
                        inkHost.clearOverlayForRouteChange()
                        webView.goBack()
                        schedulePostNavigationSync()
                    }
                    else -> finish()
                }
            }
        })

        val startUrl = intent?.dataString?.takeIf { it.startsWith("https://") } ?: prefs.lastUrl
        webView.loadUrl(startUrl)
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        requestMaxRefreshRate()
    }

    override fun onResume() {
        super.onResume()
        requestMaxRefreshRate()
        webView.onResume()
        if (geminiPanel.visibility == View.VISIBLE) {
            geminiWebView?.onResume()
        }
    }

    override fun onPause() {
        cancelKeyRepeat()
        // Never call pauseTimers() — it's process-global and would freeze MathAcademy!
        geminiWebView?.onPause()
        webView.onPause()
        super.onPause()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        requestMaxRefreshRate()
        if (geminiPanel.visibility == View.VISIBLE) {
            canvasContainer.post {
                if (!isDestroyed) {
                    updateGeminiPanelSize()
                    clampGeminiTranslation()
                }
            }
        }
        val bucket = currentMathPadBucket()
        if (mathPadBuilt && bucket != lastMathPadBucket) {
            rebuildMathPadKeys()
        }
    }

    private fun requestMaxRefreshRate() {
        try {
            val disp = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) display else @Suppress("DEPRECATION") windowManager.defaultDisplay
            val current = disp?.mode ?: return
            val best = disp.supportedModes
                .filter { it.physicalWidth == current.physicalWidth && it.physicalHeight == current.physicalHeight }
                .maxByOrNull { it.refreshRate }
                ?: return
            val lp = window.attributes
            if (lp.preferredDisplayModeId != best.modeId || lp.preferredRefreshRate != best.refreshRate) {
                lp.preferredDisplayModeId = best.modeId
                lp.preferredRefreshRate = best.refreshRate
                window.attributes = lp
            }
        } catch (_: Throwable) {
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            registerPenReceiver()
            if (prefs.immersiveMode) applyImmersiveMode(true)
        } else {
            unregisterPenReceiver()
            inkHost.onWindowFocusLost()
        }
    }

    private fun registerPenReceiver() {
        if (penReceiverRegistered) return
        try {
            ContextCompat.registerReceiver(
                this,
                penDoubleTapReceiver,
                IntentFilter(HUAWEI_PEN_DOUBLE_TAP),
                ContextCompat.RECEIVER_EXPORTED
            )
            penReceiverRegistered = true
        } catch (_: Throwable) {
        }
    }

    private fun unregisterPenReceiver() {
        if (!penReceiverRegistered) return
        try {
            unregisterReceiver(penDoubleTapReceiver)
        } catch (_: Throwable) {
        }
        penReceiverRegistered = false
    }

    private fun flushCookiesAsync() {
        fastExecutor.execute {
            try { CookieManager.getInstance().flush() } catch (_: Throwable) {}
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        configureMainWebView(webView)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureMainWebView(wv: MathWebView) {
        val ws = wv.settings
        ws.javaScriptEnabled = true
        ws.domStorageEnabled = true
        ws.databaseEnabled = true
        ws.loadWithOverviewMode = true
        ws.useWideViewPort = true
        ws.builtInZoomControls = true
        ws.displayZoomControls = false
        ws.setSupportZoom(true)
        ws.setSupportMultipleWindows(false)
        ws.javaScriptCanOpenWindowsAutomatically = true
        ws.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        ws.cacheMode = WebSettings.LOAD_DEFAULT
        ws.safeBrowsingEnabled = false
        ws.textZoom = prefs.textZoom
        ws.userAgentString = ws.userAgentString.replace("; wv", "")

        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.BACK_FORWARD_CACHE)) {
                WebSettingsCompat.setBackForwardCacheEnabled(ws, true)
            }
        } catch (_: Throwable) {
        }

        // Keep WebView on Chromium's native GPU tile compositor (LAYER_TYPE_NONE)
        wv.setLayerType(View.LAYER_TYPE_NONE, null)
        wv.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(wv, true)

        wv.addJavascriptInterface(NativeBridge(), "MatNative")
        installDocumentStartScripts(wv)

        wv.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (newProgress in 1..99) {
                    progressBar.visibility = View.VISIBLE
                    progressBar.progress = newProgress
                } else {
                    progressBar.visibility = View.GONE
                }
            }

            override fun onReceivedTitle(view: WebView?, title: String?) {
                if (!title.isNullOrBlank() && lastError.isBlank()) {
                    tvTitle.text = title
                }
            }
        }

        wv.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?
            ): WebResourceResponse? {
                return MatAssetStore.intercept(request) ?: super.shouldInterceptRequest(view, request)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val req = request ?: return false
                if (!req.isForMainFrame) return false
                val uri = req.url ?: return false
                val scheme = uri.scheme?.lowercase() ?: return false
                if (scheme == "about" || scheme == "javascript" || scheme == "blob" || scheme == "data") {
                    return false
                }
                if (scheme != "http" && scheme != "https") {
                    if (req.hasGesture()) {
                        try { startActivity(Intent(Intent.ACTION_VIEW, uri)) } catch (_: Exception) {}
                    }
                    return true
                }
                val host = uri.host?.lowercase() ?: return false
                if (isInAppHost(host)) return false
                if (req.hasGesture()) {
                    try { startActivity(Intent(Intent.ACTION_VIEW, uri)) } catch (_: Exception) {}
                    return true
                }
                return false
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                inFlightCount = 0
                lastError = ""
                setMathPadVisible(false, false)
                inkHost.resetForNavigation()
                inkHost.inkEnabledForPage = isSupportedUrl(url)
                updateTranslateButton()
                if (url != null && isMathAcademyUrl(url)) {
                    prefs.lastUrl = url
                }
            }

            override fun onPageCommitVisible(view: WebView?, url: String?) {
                if (view != null && isSupportedUrl(url)) {
                    applyPageScale(prefs.pageScale, view)
                }
            }

            override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
                super.doUpdateVisitedHistory(view, url, isReload)
                if (view == null) return
                btnBack.alpha = if (view.canGoBack()) 1.0f else 0.32f
                val targetUrl = url ?: view.url
                val supported = isSupportedUrl(targetUrl)
                inkHost.inkEnabledForPage = supported
                inkHost.clearOverlayForRouteChange()
                if (supported) {
                    applyPageScale(prefs.pageScale, view)
                    view.evaluateJavascript(
                        "window.__matDraw && window.__matDraw.syncNative && window.__matDraw.syncNative();",
                        null
                    )
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                flushCookiesAsync()
                if (view == null) return
                btnBack.alpha = if (view.canGoBack()) 1.0f else 0.32f
                val targetUrl = url ?: view.url
                val supported = isSupportedUrl(targetUrl)
                inkHost.inkEnabledForPage = supported
                if (supported) {
                    applyPageScale(prefs.pageScale, view)
                    injectSharedSuite(view, targetUrl)
                }
            }

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                if (view !== webView || isDestroyed) return true
                recoverMainWebView()
                return true
            }
        }
    }

    private fun recoverMainWebView() {
        val lastUrl = webView.url?.takeIf { it.startsWith("https://") } ?: prefs.lastUrl
        val parent = webView.parent as? ViewGroup ?: return
        val idx = parent.indexOfChild(webView)
        val lp = webView.layoutParams
        try {
            parent.removeView(webView)
            webView.destroy()
        } catch (_: Throwable) {
        }
        val fresh = MathWebView(this).apply {
            id = R.id.webView
            isFocusable = true
            isFocusableInTouchMode = true
            setBackgroundColor(chromePalette(prefs.darkMode).bg)
        }
        parent.addView(fresh, idx, lp)
        webView = fresh
        inkHost.attach(webView, inkOverlay)
        configureMainWebView(webView)
        webView.loadUrl(lastUrl)
    }

    private fun installDocumentStartScripts(wv: WebView) {
        try {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
            val maScript = MatAssetStore.getDocStartScriptMathAcademy()
            val arxivScript = MatAssetStore.getDocStartScriptArxiv()
            if (maScript.isNotEmpty()) {
                WebViewCompat.addDocumentStartJavaScript(
                    wv,
                    maScript,
                    setOf("https://mathacademy.com", "https://www.mathacademy.com")
                )
            }
            if (arxivScript.isNotEmpty()) {
                WebViewCompat.addDocumentStartJavaScript(
                    wv,
                    arxivScript,
                    setOf("https://arxiv.org", "https://www.arxiv.org")
                )
            }
        } catch (_: Throwable) {
        }
    }

    /**
     * Tiny (~750 byte) virtual-URL loader: Chromium serves pre-bundled CSS/JS from RAM via
     * shouldInterceptRequest with Cache-Control: immutable -> V8 bytecode cache hits on reload!
     */
    private fun injectSharedSuite(view: WebView, url: String?) {
        val isArxiv = isArxivUrl(url)
        val isMathAcademy = isMathAcademyUrl(url)
        if (!isMathAcademy && !isArxiv) return

        val ver = MatAssetStore.getAssetVersionTag()
        val base = "${MatAssetStore.VIRTUAL_PREFIX}$ver/"
        val cssBundle = if (isMathAcademy) "bundle-ma.css" else "bundle-arxiv.css"
        val jsBundle = if (isMathAcademy) "bundle-ma.js" else "bundle-arxiv.js"
        val xpCount = prefs.xpCount
        val xpGoal = prefs.xpGoal
        val scale = prefs.pageScale
        val dpW = webViewDpWidth()
        val sysIme = prefs.mathPadSystemIme
        val themeName = prefs.currentThemeName()
        val darkVal = if (prefs.darkMode) "1" else "0"

        val loader = """
            (function(){
              var head = document.head || document.documentElement;
              if (!head) return;
              try {
                localStorage.setItem('mat-theme', '$themeName');
                localStorage.setItem('mat-dark', '$darkVal');
              } catch(e) {}
              if (window.__matDark && window.__matDark.setTheme) window.__matDark.setTheme('$themeName');
              if (window.__matSetPageScale) window.__matSetPageScale($scale, $dpW);
              if (window.__matMqSetSystemIme) window.__matMqSetSystemIme($sysIme);
              var base = '$base';
              function addCss(id, path) {
                if (document.getElementById(id)) return;
                var l = document.createElement('link');
                l.id = id; l.rel = 'stylesheet'; l.href = base + path;
                head.appendChild(l);
              }
              function addJs(id, path, onload) {
                var ex = document.getElementById(id);
                if (ex) { if (onload && ex.dataset.loaded === '1') onload(); return; }
                var s = document.createElement('script');
                s.id = id; s.async = false; s.src = base + path;
                s.onload = function(){ s.dataset.loaded = '1'; if (onload) onload(); };
                head.appendChild(s);
              }
              addCss('mat-suite-css', '$cssBundle');
              addCss('mat-katex-css', 'mat/katex/katex.min.css');
              addJs('mat-katex-js', 'mat/katex.min.js');
              ${if (isArxiv) "addJs('mat-arxiv-cats-js', 'mat/arxiv-cats.js');" else ""}
              addJs('mat-suite-js', '$jsBundle', function(){
                ${if (isMathAcademy) "if (window.__matCheat && window.__matCheat.syncXpFromNative) window.__matCheat.syncXpFromNative($xpCount, $xpGoal);" else ""}
                if (window.__matDraw && window.__matDraw.syncNative) window.__matDraw.syncNative();
                if (window.__matPushState) window.__matPushState();
              });
            })();
        """.trimIndent()
        view.evaluateJavascript(loader, null)
    }

    // ==================== GEMINI FLOATING PORTAL (LAZY + FULL GOOGLE OAUTH FIX) ====================

    @SuppressLint("ClickableViewAccessibility")
    private fun setupGeminiPanelChrome() {
        // Prevent M-Pencil hover events over Gemini panel from leaking to InkHostLayout underneath
        geminiPanel.setOnHoverListener { _, _ -> true }

        sbGemZoom.max = 11
        sbGemZoom.progress = ((prefs.geminiZoom - 60) / 5).coerceIn(0, 11)
        tvGemZoom.text = "${prefs.geminiZoom}%"
        sbGemZoom.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) {
                if (fromUser) applyGeminiZoom(60 + progress * 5)
            }
            override fun onStartTrackingTouch(seekBar: SeekBar?) = Unit
            override fun onStopTrackingTouch(seekBar: SeekBar?) = Unit
        })
        tvGemZoom.setOnClickListener {
            applyGeminiZoom(if (prefs.geminiZoom == 100) 85 else 100)
        }

        btnGemShot.setOnClickListener { captureTaskIntoGemini() }
        btnGemReload.setOnClickListener {
            val gwv = ensureGeminiWebView()
            geminiLoaded = true
            gwv.loadUrl(GEMINI_URL)
        }
        btnGemClose.setOnClickListener { toggleGeminiPanel(false) }
        btnGemWide.setOnClickListener {
            geminiWide = !geminiWide
            btnGemWide.setImageResource(if (geminiWide) R.drawable.ic_minimize else R.drawable.ic_expand)
            updateGeminiPanelSize()
            canvasContainer.post { if (!isDestroyed) clampGeminiTranslation() }
        }

        // Drag Gemini window by header bar
        var downRawX = 0f
        var downRawY = 0f
        var startTx = 0f
        var startTy = 0f
        geminiHeader.setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downRawX = ev.rawX
                    downRawY = ev.rawY
                    startTx = geminiPanel.translationX
                    startTy = geminiPanel.translationY
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    geminiPanel.translationX = startTx + (ev.rawX - downRawX)
                    geminiPanel.translationY = startTy + (ev.rawY - downRawY)
                    clampGeminiTranslation()
                    true
                }
                else -> false
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun ensureGeminiWebView(): WebView {
        geminiWebView?.let { return it }
        val wv = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            isFocusable = true
            isFocusableInTouchMode = true
            setBackgroundColor(chromePalette(prefs.darkMode).surface)
            setLayerType(View.LAYER_TYPE_NONE, null)
            setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        }
        configureGeminiSettings(wv)
        wv.webChromeClient = createGeminiChromeClient(isPopup = false)
        wv.webViewClient = createGeminiWebViewClient(isPopup = false)

        // Add at index 0 so geminiProgress stays on top
        geminiWebViewContainer.addView(wv, 0)
        geminiWebView = wv
        return wv
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureGeminiSettings(wv: WebView) {
        val ws = wv.settings
        ws.javaScriptEnabled = true
        ws.domStorageEnabled = true
        ws.databaseEnabled = true
        ws.loadWithOverviewMode = true
        ws.useWideViewPort = true
        ws.setSupportZoom(false)
        ws.builtInZoomControls = false
        ws.displayZoomControls = false
        ws.setSupportMultipleWindows(true)
        ws.javaScriptCanOpenWindowsAutomatically = true
        ws.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        ws.cacheMode = WebSettings.LOAD_DEFAULT
        ws.safeBrowsingEnabled = false
        // Always keep WebView textZoom at 100 — CSS zoom handles Gemini scaling without breaking auth hit-targets!
        ws.textZoom = 100
        // Clean Chrome UA (strip "; wv" & "Version/x.y") so Google OAuth & Wiz dialogs work reliably
        ws.userAgentString = ws.userAgentString
            .replace("; wv", "")
            .replace(Regex("""Version/\d+\.\d+\s*"""), "")

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(wv, true)
    }

    private fun createGeminiChromeClient(isPopup: Boolean): WebChromeClient = object : WebChromeClient() {
        override fun onProgressChanged(view: WebView?, newProgress: Int) {
            if (newProgress in 1..99) {
                geminiProgress.visibility = View.VISIBLE
                geminiProgress.progress = newProgress
            } else {
                geminiProgress.visibility = View.GONE
            }
        }

        override fun onCreateWindow(
            view: WebView?,
            isDialog: Boolean,
            isUserGesture: Boolean,
            resultMsg: Message?
        ): Boolean {
            val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
            closeGeminiPopup()
            val popup = WebView(this@MainActivity).apply {
                layoutParams = FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
                )
                isFocusable = true
                isFocusableInTouchMode = true
                setBackgroundColor(chromePalette(prefs.darkMode).surface)
            }
            configureGeminiSettings(popup)
            popup.webChromeClient = createGeminiChromeClient(isPopup = true)
            popup.webViewClient = createGeminiWebViewClient(isPopup = true)
            geminiPopupWebView = popup
            // Insert just below geminiProgress
            val insertIdx = (geminiWebViewContainer.childCount - 1).coerceAtLeast(0)
            geminiWebViewContainer.addView(popup, insertIdx)
            transport.webView = popup
            resultMsg.sendToTarget()
            return true
        }

        override fun onCloseWindow(window: WebView?) {
            if (isPopup || window === geminiPopupWebView) {
                closeGeminiPopup()
            }
        }

        override fun onShowFileChooser(
            webView: WebView?,
            filePathCallback: ValueCallback<Array<Uri>>?,
            fileChooserParams: FileChooserParams?
        ): Boolean {
            geminiFileUploadCallback?.onReceiveValue(null)
            geminiFileUploadCallback = filePathCallback
            return try {
                val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                }
                geminiFilePickerLauncher.launch(intent)
                true
            } catch (_: Throwable) {
                geminiFileUploadCallback = null
                false
            }
        }
    }

    private fun createGeminiWebViewClient(isPopup: Boolean): WebViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
            val req = request ?: return false
            // Never intercept subframes (Google auth / consent / reCAPTCHA iframes)
            if (!req.isForMainFrame) return false
            val uri = req.url ?: return false
            val scheme = uri.scheme?.lowercase() ?: return false

            if (scheme == "about" || scheme == "javascript" || scheme == "blob" || scheme == "data") {
                return false
            }

            if (scheme == "intent") {
                try {
                    val parsed = Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
                    val fallback = parsed.getStringExtra("browser_fallback_url")
                    if (!fallback.isNullOrBlank()) {
                        val fbHost = Uri.parse(fallback).host?.lowercase()
                        if (fbHost != null && isAllowedGoogleOrGeminiHost(fbHost)) {
                            view?.loadUrl(fallback)
                            return true
                        }
                    }
                } catch (_: Throwable) {
                }
                return true
            }

            if (scheme != "http" && scheme != "https") {
                if (req.hasGesture()) {
                    try { startActivity(Intent(Intent.ACTION_VIEW, uri)) } catch (_: Exception) {}
                }
                return true
            }

            val host = uri.host?.lowercase() ?: return false
            if (isAllowedGoogleOrGeminiHost(host)) return false

            // Only leave the app on explicit user tap — never hijack programmatic OAuth/onboarding hops!
            if (req.hasGesture()) {
                try { startActivity(Intent(Intent.ACTION_VIEW, uri)) } catch (_: Exception) {}
                return true
            }
            return false
        }

        override fun onPageFinished(view: WebView?, url: String?) {
            flushCookiesAsync()
            if (!isPopup && view != null) {
                applyGeminiZoomToView(view, url, prefs.geminiZoom)
            }
        }

        override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
            if (isDestroyed) return true
            if (isPopup || view === geminiPopupWebView) {
                closeGeminiPopup()
                return true
            }
            destroyGeminiWebView()
            if (geminiPanel.visibility == View.VISIBLE) {
                val fresh = ensureGeminiWebView()
                geminiLoaded = true
                fresh.loadUrl(GEMINI_URL)
            }
            return true
        }
    }

    private fun closeGeminiPopup() {
        val popup = geminiPopupWebView ?: return
        geminiPopupWebView = null
        try {
            geminiWebViewContainer.removeView(popup)
            popup.destroy()
        } catch (_: Throwable) {
        }
    }

    private fun destroyGeminiWebView() {
        closeGeminiPopup()
        val gwv = geminiWebView ?: return
        geminiWebView = null
        geminiLoaded = false
        try {
            geminiWebViewContainer.removeView(gwv)
            gwv.destroy()
        } catch (_: Throwable) {
        }
    }

    private fun clampGeminiTranslation() {
        val cw = canvasContainer.width.toFloat()
        val ch = canvasContainer.height.toFloat()
        if (cw <= 0f || ch <= 0f || geminiPanel.width <= 0 || geminiPanel.height <= 0) return
        val minTx = -(geminiPanel.left - 12f)
        val maxTx = cw - geminiPanel.right - 12f
        val minTy = -(geminiPanel.top - 12f)
        val maxTy = ch - geminiPanel.bottom - 12f
        geminiPanel.translationX = if (minTx <= maxTx) geminiPanel.translationX.coerceIn(minTx, maxTx) else 0f
        geminiPanel.translationY = if (minTy <= maxTy) geminiPanel.translationY.coerceIn(minTy, maxTy) else 0f
    }

    private fun updateGeminiPanelSize() {
        val d = resources.displayMetrics.density
        val cw = canvasContainer.width.takeIf { it > 0 } ?: resources.displayMetrics.widthPixels
        val ch = canvasContainer.height.takeIf { it > 0 } ?: resources.displayMetrics.heightPixels
        val targetW = ((if (geminiWide) 560 else 420) * d).toInt().coerceAtMost((cw * 0.92f).toInt())
        val targetH = ((if (geminiWide) 680 else 560) * d).toInt().coerceAtMost((ch * 0.88f).toInt())
        val lp = geminiPanel.layoutParams
        lp.width = targetW
        lp.height = targetH
        geminiPanel.layoutParams = lp
    }

    private fun isGeminiAppUrl(url: String?): Boolean {
        val host = Uri.parse(url ?: return false).host?.lowercase() ?: return false
        return host == "gemini.google.com" || host == "bard.google.com"
    }

    private fun applyGeminiZoom(pct: Int) {
        val clamped = pct.coerceIn(60, 115)
        prefs.geminiZoom = clamped
        tvGemZoom.text = "$clamped%"
        val p = ((clamped - 60) / 5).coerceIn(0, 11)
        if (sbGemZoom.progress != p) sbGemZoom.progress = p
        val gwv = geminiWebView ?: return
        applyGeminiZoomToView(gwv, gwv.url, clamped)
    }

    private fun applyGeminiZoomToView(wv: WebView, url: String?, pct: Int) {
        wv.settings.textZoom = 100
        if (!isGeminiAppUrl(url)) {
            // Never zoom Google OAuth / Set-a-home-address onboarding pages (preserves touch hit-testing)
            wv.evaluateJavascript("var s=document.getElementById('mat-gem-android-zoom');if(s)s.remove();", null)
            return
        }
        val z = pct / 100.0
        wv.evaluateJavascript(
            """
            (function(){
              var s = document.getElementById('mat-gem-android-zoom');
              if (!s) {
                s = document.createElement('style');
                s.id = 'mat-gem-android-zoom';
                (document.head || document.documentElement).appendChild(s);
              }
              s.textContent = 'html { zoom: ' + $z + ' !important; } .cdk-overlay-container { zoom: ' + (1 / $z) + ' !important; }';
            })();
            """.trimIndent(),
            null
        )
    }

    private fun toggleGeminiPanel(show: Boolean = geminiPanel.visibility != View.VISIBLE) {
        if (show) {
            val gwv = ensureGeminiWebView()
            gwv.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
            gwv.onResume()
            if (!geminiLoaded) {
                geminiLoaded = true
                gwv.loadUrl(GEMINI_URL)
            }
            updateGeminiPanelSize()
            geminiPanel.visibility = View.VISIBLE
            geminiPanel.bringToFront()
            canvasContainer.post { if (!isDestroyed) clampGeminiTranslation() }
        } else {
            closeGeminiPopup()
            geminiPanel.visibility = View.GONE
            geminiWebView?.let { gwv ->
                gwv.onPause()
                gwv.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_BOUND, true)
            }
        }
        updateGeminiToggleStyle()
    }

    private fun captureTaskIntoGemini() {
        val gwv = geminiWebView ?: return
        if (geminiShotBusy) return
        geminiShotBusy = true
        btnGemShot.alpha = 0.45f

        val findCropJs = """
            (function(){
              var vv = window.visualViewport;
              var vw = (vv && vv.width) || window.innerWidth || 1;
              var vh = (vv && vv.height) || window.innerHeight || 1;
              var vis = function(el){
                var r = el.getBoundingClientRect();
                if (r.width < 80 || r.height < 40) return false;
                var cs = getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
                return r.bottom > 40 && r.top < vh - 20;
              };
              var pick = function(sel){
                var arr = Array.prototype.slice.call(document.querySelectorAll(sel)).filter(vis);
                return arr.length ? arr[arr.length - 1] : null;
              };
              var target = pick('#stepsFrame div.step') || pick('div.step') || pick('div.questionWidget') || pick('div.question') || document.querySelector('#stepsFrame') || document.querySelector('#content');
              var left = 0, top = 0, right = vw, bottom = vh;
              if (target) {
                var tr = target.getBoundingClientRect();
                left = tr.left; top = Math.max(0, tr.top); right = tr.right; bottom = Math.min(vh, tr.bottom);
                var strokes = document.querySelectorAll('#mat-draw-pen-layer path, #mat-draw-hl-layer path');
                for (var i = 0; i < strokes.length; i++) {
                  var sr = strokes[i].getBoundingClientRect();
                  if ((sr.width <= 0 && sr.height <= 0) || sr.bottom < 0 || sr.top > vh) continue;
                  if (sr.bottom >= top - 160 && sr.top <= bottom + 220) {
                    if (sr.left < left) left = sr.left;
                    if (sr.right > right) right = sr.right;
                    if (sr.top < top) top = sr.top;
                    if (sr.bottom > bottom) bottom = sr.bottom;
                  }
                }
                left = Math.max(0, left - 20);
                top = Math.max(0, top - 20);
                right = Math.min(vw, right + 20);
                bottom = Math.min(vh, bottom + 20);
              }
              ['#mat-draw-ui', '#mat-calc-ui', '#mat-cheat-ui', '#mat-badge'].forEach(function(s){
                var el = document.querySelector(s);
                if (el) { el.dataset.matPrevVis = el.style.visibility || ''; el.style.visibility = 'hidden'; }
              });
              return JSON.stringify({ x: left / vw, y: top / vh, w: Math.max(0.1, (right - left) / vw), h: Math.max(0.1, (bottom - top) / vh) });
            })();
        """.trimIndent()

        val restoreUiJs = """
            ['#mat-draw-ui', '#mat-calc-ui', '#mat-cheat-ui', '#mat-badge'].forEach(function(s){
              var el = document.querySelector(s);
              if (el && 'matPrevVis' in el.dataset) { el.style.visibility = el.dataset.matPrevVis; delete el.dataset.matPrevVis; }
            });
        """.trimIndent()

        val wasGemVisible = geminiPanel.visibility == View.VISIBLE
        geminiPanel.visibility = View.INVISIBLE

        geminiShotWatchdog?.let { mainHandler.removeCallbacks(it) }
        val watchdog = Runnable {
            if (geminiShotBusy && !isDestroyed) {
                webView.evaluateJavascript(restoreUiJs, null)
                geminiPanel.visibility = if (wasGemVisible) View.VISIBLE else View.GONE
                finishGemShot(false)
            }
        }
        geminiShotWatchdog = watchdog
        mainHandler.postDelayed(watchdog, 4000L)

        webView.evaluateJavascript(findCropJs) { rawCrop ->
            var nx = 0f; var ny = 0f; var nw = 1f; var nh = 1f
            try {
                if (rawCrop != null && rawCrop != "null") {
                    val j = JSONObject(JSONTokenerUnquote.unquote(rawCrop))
                    nx = j.optDouble("x", 0.0).toFloat().coerceIn(0f, 0.9f)
                    ny = j.optDouble("y", 0.0).toFloat().coerceIn(0f, 0.9f)
                    nw = j.optDouble("w", 1.0).toFloat().coerceIn(0.1f, 1f - nx)
                    nh = j.optDouble("h", 1.0).toFloat().coerceIn(0.1f, 1f - ny)
                }
            } catch (_: Exception) {
            }

            webView.postDelayed({
                if (isDestroyed || !geminiShotBusy) return@postDelayed
                val loc = IntArray(2)
                inkHost.getLocationInWindow(loc)
                val fullW = inkHost.width.coerceAtLeast(1)
                val fullH = inkHost.height.coerceAtLeast(1)
                val cx = (nx * fullW).toInt().coerceIn(0, fullW - 1)
                val cy = (ny * fullH).toInt().coerceIn(0, fullH - 1)
                val cw = (nw * fullW).toInt().coerceIn(1, fullW - cx)
                val ch = (nh * fullH).toInt().coerceIn(1, fullH - cy)

                val winW = window.decorView.width.coerceAtLeast(1)
                val winH = window.decorView.height.coerceAtLeast(1)
                val srcRect = Rect(loc[0] + cx, loc[1] + cy, loc[0] + cx + cw, loc[1] + cy + ch)
                val clamped = srcRect.intersect(0, 0, winW, winH)
                if (!clamped || srcRect.width() < 2 || srcRect.height() < 2) {
                    webView.evaluateJavascript(restoreUiJs, null)
                    geminiPanel.visibility = if (wasGemVisible) View.VISIBLE else View.GONE
                    finishGemShot(false)
                    return@postDelayed
                }

                val bmp = Bitmap.createBitmap(srcRect.width(), srcRect.height(), Bitmap.Config.ARGB_8888)
                try {
                    PixelCopy.request(window, srcRect, bmp, { copyResult ->
                        webView.evaluateJavascript(restoreUiJs, null)
                        geminiPanel.visibility = if (wasGemVisible) View.VISIBLE else View.GONE
                        if (copyResult != PixelCopy.SUCCESS) {
                            bmp.recycle()
                            finishGemShot(false)
                            return@request
                        }
                        netExecutor.execute {
                            try {
                                val maxSide = 1800
                                val scale = minOf(1f, maxSide.toFloat() / maxOf(bmp.width, bmp.height).coerceAtLeast(1))
                                val outBmp = if (scale < 0.999f) {
                                    Bitmap.createScaledBitmap(
                                        bmp,
                                        (bmp.width * scale).toInt().coerceAtLeast(1),
                                        (bmp.height * scale).toInt().coerceAtLeast(1),
                                        true
                                    )
                                } else bmp
                                val baos = ByteArrayOutputStream()
                                outBmp.compress(Bitmap.CompressFormat.PNG, 100, baos)
                                if (outBmp !== bmp) outBmp.recycle()
                                bmp.recycle()
                                val b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
                                runOnUiThread {
                                    if (!isDestroyed) attachBase64PngToGemini(gwv, b64)
                                }
                            } catch (_: Throwable) {
                                try { bmp.recycle() } catch (_: Throwable) {}
                                runOnUiThread { if (!isDestroyed) finishGemShot(false) }
                            }
                        }
                    }, mainHandler)
                } catch (_: Throwable) {
                    webView.evaluateJavascript(restoreUiJs, null)
                    geminiPanel.visibility = if (wasGemVisible) View.VISIBLE else View.GONE
                    try { bmp.recycle() } catch (_: Throwable) {}
                    finishGemShot(false)
                }
            }, 60L)
        }
    }

    private fun attachBase64PngToGemini(gwv: WebView, b64: String) {
        val quoted = JSONObject.quote(b64)
        val js = """
            (function(){
              try {
                var bin = atob($quoted);
                var u8 = new Uint8Array(bin.length);
                for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
                var file = new File([new Blob([u8], { type: 'image/png' })], 'mathacademy-task.png', { type: 'image/png' });
                var dt = new DataTransfer();
                dt.items.add(file);
                var ed = document.querySelector('rich-textarea .ql-editor[contenteditable="true"]')
                  || document.querySelector('div.ql-editor[contenteditable="true"]')
                  || document.querySelector('[role="textbox"][contenteditable="true"]')
                  || document.querySelector('[contenteditable="true"]');
                if (ed) {
                  ed.focus();
                  ed.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
                  try { ed.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); } catch(e) {}
                  return 'paste';
                }
                var inp = document.querySelector('input[type="file"]');
                if (inp) {
                  inp.files = dt.files;
                  inp.dispatchEvent(new Event('change', { bubbles: true }));
                  return 'input';
                }
                return 'none';
              } catch (e) { return 'err:' + e; }
            })();
        """.trimIndent()
        gwv.evaluateJavascript(js) { res ->
            val ok = res != null && (res.contains("paste") || res.contains("input"))
            finishGemShot(ok)
        }
    }

    private fun finishGemShot(ok: Boolean) {
        geminiShotWatchdog?.let { mainHandler.removeCallbacks(it) }
        geminiShotWatchdog = null
        geminiShotBusy = false
        btnGemShot.alpha = 1f
        val p = chromePalette(prefs.darkMode)
        btnGemShot.setImageResource(if (ok) R.drawable.ic_check else R.drawable.ic_alert)
        btnGemShot.imageTintList = ColorStateList.valueOf(if (ok) p.dotOk else p.dotErr)
        btnGemShot.postDelayed({
            if (!isDestroyed) {
                btnGemShot.setImageResource(R.drawable.ic_camera)
                btnGemShot.imageTintList = ColorStateList.valueOf(chromePalette(prefs.darkMode).accent)
            }
        }, 1200L)
    }

    // ==================== TOOLBAR & MONOCHROME CHROME THEME ====================

    private fun setupToolbar() {
        btnBack.setOnClickListener {
            if (webView.canGoBack()) {
                inkHost.clearOverlayForRouteChange()
                webView.goBack()
                schedulePostNavigationSync()
            }
        }
        btnReload.setOnClickListener {
            inkHost.resetForNavigation()
            webView.reload()
        }
        btnHome.setOnClickListener {
            inkHost.resetForNavigation()
            webView.loadUrl(Prefs.HOME_URL)
        }
        tvTitle.setOnClickListener {
            if (lastError.isNotBlank()) {
                val themeRes = if (prefs.darkMode) R.style.ThemeOverlay_MathAcademy_Dialog_Dark else R.style.ThemeOverlay_MathAcademy_Dialog_Light
                AlertDialog.Builder(ContextThemeWrapper(this, themeRes))
                    .setTitle("Ошибка перевода")
                    .setMessage(lastError)
                    .setPositiveButton("OK", null)
                    .setNeutralButton("Настройки") { _, _ -> showSettingsDialog() }
                    .show()
            }
        }
        btnGemini.setOnClickListener { toggleGeminiPanel() }
        btnScale.setOnClickListener { showScalePopup() }
        btnTranslate.setOnClickListener {
            if (isSupportedUrl(webView.url)) {
                dispatchToPage(JSONObject().put("type", "toggle"))
            } else {
                translateEnabled = !translateEnabled
                prefs.autoTranslate = translateEnabled
                updateTranslateButton()
            }
        }
        btnDark.setOnClickListener {
            val next = !prefs.darkMode
            prefs.darkMode = next
            applyChromeTheme(next)
            if (isSupportedUrl(webView.url)) {
                dispatchToPage(JSONObject().put("type", "setDark").put("on", next))
                webView.evaluateJavascript(
                    "window.__matDark && window.__matDark.set ? window.__matDark.set($next) : null;",
                    null
                )
            }
        }
        btnFullscreen.setOnClickListener {
            val next = !prefs.immersiveMode
            prefs.immersiveMode = next
            applyImmersiveMode(next)
        }
        btnExitFullscreen.setOnClickListener {
            prefs.immersiveMode = false
            applyImmersiveMode(false)
        }
        btnSettings.setOnClickListener { showSettingsDialog() }
    }

    private fun applyImmersiveMode(immersive: Boolean) {
        topBar.visibility = if (immersive) View.GONE else View.VISIBLE
        divider.visibility = if (immersive) View.GONE else View.VISIBLE
        btnExitFullscreen.visibility = if (immersive) View.VISIBLE else View.GONE

        val ctrl = WindowInsetsControllerCompat(window, window.decorView)
        ctrl.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (immersive) {
            ctrl.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            ctrl.show(WindowInsetsCompat.Type.systemBars())
        }
        ViewCompat.requestApplyInsets(rootLayout)
    }

    private fun chromePalette(dark: Boolean): ChromePalette {
        val winter = prefs.winterMode
        return when {
            winter && dark -> ChromePalette(
                bg = Color.parseColor("#000000"),
                surface = Color.parseColor("#0E0E10"),
                surfaceAlt = Color.parseColor("#161618"),
                border = Color.parseColor("#1F1F22"),
                borderStrong = Color.parseColor("#2E2E32"),
                fg = Color.parseColor("#F4F4F5"),
                fgMuted = Color.parseColor("#8E8E93"),
                icon = Color.parseColor("#C7C7CC"),
                accent = Color.parseColor("#38BDF8"),
                chipActiveBg = Color.parseColor("#F4F4F5"),
                chipActiveFg = Color.parseColor("#09090B"),
                dotOk = Color.parseColor("#22C55E"),
                dotBusy = Color.parseColor("#38BDF8"),
                dotErr = Color.parseColor("#EF4444"),
                dotOff = Color.parseColor("#52525B"),
                trackBg = Color.parseColor("#27272A")
            )
            winter && !dark -> ChromePalette(
                bg = Color.parseColor("#FCFCFC"),
                surface = Color.parseColor("#FFFFFF"),
                surfaceAlt = Color.parseColor("#F4F4F5"),
                border = Color.parseColor("#E4E4E7"),
                borderStrong = Color.parseColor("#D4D4D8"),
                fg = Color.parseColor("#18181B"),
                fgMuted = Color.parseColor("#71717A"),
                icon = Color.parseColor("#3F3F46"),
                accent = Color.parseColor("#2563EB"),
                chipActiveBg = Color.parseColor("#18181B"),
                chipActiveFg = Color.parseColor("#FFFFFF"),
                dotOk = Color.parseColor("#16A34A"),
                dotBusy = Color.parseColor("#2563EB"),
                dotErr = Color.parseColor("#DC2626"),
                dotOff = Color.parseColor("#A1A1AA"),
                trackBg = Color.parseColor("#E4E4E7")
            )
            dark -> ChromePalette(
                bg = Color.parseColor("#111216"),
                surface = Color.parseColor("#191B21"),
                surfaceAlt = Color.parseColor("#22252D"),
                border = Color.parseColor("#2B2F3A"),
                borderStrong = Color.parseColor("#3A3F4E"),
                fg = Color.parseColor("#F3F4F6"),
                fgMuted = Color.parseColor("#9CA3AF"),
                icon = Color.parseColor("#D1D5DB"),
                accent = Color.parseColor("#60A5FA"),
                chipActiveBg = Color.parseColor("#3B82F6"),
                chipActiveFg = Color.parseColor("#FFFFFF"),
                dotOk = Color.parseColor("#22C55E"),
                dotBusy = Color.parseColor("#60A5FA"),
                dotErr = Color.parseColor("#F87171"),
                dotOff = Color.parseColor("#6B7280"),
                trackBg = Color.parseColor("#374151")
            )
            else -> ChromePalette(
                bg = Color.parseColor("#F4F5F7"),
                surface = Color.parseColor("#FFFFFF"),
                surfaceAlt = Color.parseColor("#EBEDF0"),
                border = Color.parseColor("#DDE1E6"),
                borderStrong = Color.parseColor("#C7CDD6"),
                fg = Color.parseColor("#111827"),
                fgMuted = Color.parseColor("#6B7280"),
                icon = Color.parseColor("#374151"),
                accent = Color.parseColor("#2563EB"),
                chipActiveBg = Color.parseColor("#2563EB"),
                chipActiveFg = Color.parseColor("#FFFFFF"),
                dotOk = Color.parseColor("#16A34A"),
                dotBusy = Color.parseColor("#2563EB"),
                dotErr = Color.parseColor("#DC2626"),
                dotOff = Color.parseColor("#9CA3AF"),
                trackBg = Color.parseColor("#D1D5DB")
            )
        }
    }

    private fun makeBorderedBox(fill: Int, stroke: Int, radiusDp: Float): GradientDrawable {
        val d = resources.displayMetrics.density
        return GradientDrawable().apply {
            setColor(fill)
            cornerRadius = radiusDp * d
            setStroke((1f * d).toInt().coerceAtLeast(1), stroke)
        }
    }

    private fun applyChromeTheme(dark: Boolean) {
        val p = chromePalette(dark)
        val iconTint = ColorStateList.valueOf(p.icon)

        rootLayout.setBackgroundColor(p.bg)
        topBar.setBackgroundColor(p.bg)
        divider.setBackgroundColor(p.border)
        webView.setBackgroundColor(p.bg)
        progressBar.progressTintList = ColorStateList.valueOf(p.accent)

        // Left segmented nav capsule
        navCluster.background = makeBorderedBox(p.surface, p.border, 8f)
        navSep1.setBackgroundColor(p.border)
        navSep2.setBackgroundColor(p.border)
        btnBack.imageTintList = iconTint
        btnReload.imageTintList = iconTint
        btnHome.imageTintList = iconTint
        btnBack.alpha = if (webView.canGoBack()) 1.0f else 0.32f

        // Center title
        tvTitle.setTextColor(if (lastError.isNotBlank()) p.dotErr else p.fgMuted)

        // Monochrome chips
        btnScale.background = makeBorderedBox(p.surface, p.border, 8f)
        btnScale.setTextColor(p.fg)
        btnTranslate.background = makeBorderedBox(p.surface, p.border, 8f)
        tvTranslateLabel.setTextColor(p.fg)
        topBarSep.setBackgroundColor(p.border)

        // Utility chrome buttons
        btnDark.setImageResource(if (dark) R.drawable.ic_sun else R.drawable.ic_moon)
        btnDark.imageTintList = iconTint
        btnFullscreen.imageTintList = iconTint
        btnSettings.imageTintList = iconTint

        // Floating exit-fullscreen button
        btnExitFullscreen.background = makeBorderedBox(p.surface, p.borderStrong, 9f)
        btnExitFullscreen.imageTintList = iconTint

        updateGeminiToggleStyle()
        updateTranslateButton()

        // Floating Gemini portal panel
        geminiPanel.background = makeBorderedBox(p.surface, p.borderStrong, 14f)
        geminiDivider.setBackgroundColor(p.border)
        geminiHeaderSep.setBackgroundColor(p.border)
        ivGemTitleIcon.imageTintList = ColorStateList.valueOf(p.accent)
        tvGemTitle.setTextColor(p.fg)
        tvGemZoom.setTextColor(p.fgMuted)
        btnGemShot.imageTintList = ColorStateList.valueOf(p.accent)
        btnGemWide.imageTintList = iconTint
        btnGemReload.imageTintList = iconTint
        btnGemClose.imageTintList = iconTint
        sbGemZoom.thumbTintList = ColorStateList.valueOf(p.fg)
        sbGemZoom.progressTintList = ColorStateList.valueOf(p.accent)
        sbGemZoom.progressBackgroundTintList = ColorStateList.valueOf(p.trackBg)
        geminiProgress.progressTintList = ColorStateList.valueOf(p.accent)
        geminiWebView?.setBackgroundColor(p.surface)

        // Native MathQuill keypad theme
        mathPadContainer.setBackgroundColor(if (dark) Color.parseColor("#070709") else Color.parseColor("#F4F4F5"))
        mathPadDivider.setBackgroundColor(p.border)
        if (mathPadBuilt) rebuildMathPadKeys()

        @Suppress("DEPRECATION")
        window.statusBarColor = p.bg
        @Suppress("DEPRECATION")
        window.navigationBarColor = p.bg
        val ctrl = WindowInsetsControllerCompat(window, window.decorView)
        ctrl.isAppearanceLightStatusBars = !dark
        ctrl.isAppearanceLightNavigationBars = !dark
    }

    private fun updateGeminiToggleStyle() {
        val p = chromePalette(prefs.darkMode)
        val open = geminiPanel.visibility == View.VISIBLE
        if (open) {
            btnGemini.background = makeBorderedBox(p.chipActiveBg, p.chipActiveBg, 8f)
            ivGeminiIcon.imageTintList = ColorStateList.valueOf(p.chipActiveFg)
            tvGeminiLabel.setTextColor(p.chipActiveFg)
        } else {
            btnGemini.background = makeBorderedBox(p.surface, p.border, 8f)
            ivGeminiIcon.imageTintList = ColorStateList.valueOf(p.accent)
            tvGeminiLabel.setTextColor(p.fg)
        }
    }

    private fun updateTranslateButton() {
        val p = chromePalette(prefs.darkMode)
        val dotColor = when {
            !translateEnabled -> p.dotOff
            lastError.isNotBlank() -> p.dotErr
            inFlightCount > 0 -> p.dotBusy
            else -> p.dotOk
        }
        viewTranslateDot.backgroundTintList = ColorStateList.valueOf(dotColor)
        tvTranslateLabel.text = when {
            !translateEnabled -> "EN"
            inFlightCount > 0 -> "RU · $inFlightCount"
            lastError.isNotBlank() -> "RU !"
            else -> "RU"
        }
        tvTranslateLabel.setTextColor(if (translateEnabled) p.fg else p.fgMuted)
        if (lastError.isNotBlank()) {
            tvTitle.text = "Ошибка: $lastError"
            tvTitle.setTextColor(p.dotErr)
        } else {
            tvTitle.setTextColor(p.fgMuted)
            val title = webView.title
            if (!title.isNullOrBlank()) tvTitle.text = title
        }
    }

    private fun schedulePostNavigationSync() {
        webView.postDelayed({
            if (isDestroyed) return@postDelayed
            btnBack.alpha = if (webView.canGoBack()) 1.0f else 0.32f
            val u = webView.url
            val supported = isSupportedUrl(u)
            inkHost.inkEnabledForPage = supported
            if (supported) {
                applyPageScale(prefs.pageScale, webView)
                webView.evaluateJavascript(
                    "window.__matDraw && window.__matDraw.syncNative && window.__matDraw.syncNative();",
                    null
                )
            }
        }, 320L)
    }

    private fun webViewDpWidth(): Float {
        val px = if (webView.width > 0) webView.width else resources.displayMetrics.widthPixels
        val density = resources.displayMetrics.density.coerceAtLeast(1f)
        return px / density
    }

    private fun applyPageScale(scalePercent: Int, target: WebView = webView) {
        val clamped = scalePercent.coerceIn(55, 140)
        btnScale.text = "$clamped%"
        val dpW = webViewDpWidth()
        target.evaluateJavascript(
            "window.__matSetPageScale && window.__matSetPageScale($clamped, $dpW);",
            null
        )
    }

    private fun showScalePopup() {
        scalePopup?.let {
            if (it.isShowing) {
                it.dismiss()
                scalePopup = null
                return
            }
        }

        val p = chromePalette(prefs.darkMode)
        val density = resources.displayMetrics.density
        fun dp(v: Int): Int = (v * density + 0.5f).toInt()

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = makeBorderedBox(p.surface, p.borderStrong, 12f)
            elevation = dp(12).toFloat()
            setPadding(dp(14), dp(11), dp(14), dp(11))
        }

        val headerRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val tvTitleLbl = TextView(this).apply {
            text = "Масштаб"
            setTextColor(p.fgMuted)
            textSize = 12f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val tvVal = TextView(this).apply {
            text = "${prefs.pageScale}%"
            setTextColor(p.fg)
            textSize = 12.5f
            fontFeatureSettings = "tnum"
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setPadding(dp(8), 0, dp(8), 0)
        }
        val btnReset = TextView(this).apply {
            text = "100%"
            setTextColor(p.accent)
            textSize = 12f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setBackgroundResource(R.drawable.bg_chrome_icon_btn)
            setPadding(dp(8), dp(4), dp(8), dp(4))
        }
        headerRow.addView(tvTitleLbl)
        headerRow.addView(tvVal)
        headerRow.addView(btnReset)

        val ctrlRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(8), 0, 0)
        }
        val btnMinus = ImageButton(this).apply {
            setImageResource(R.drawable.ic_minus)
            imageTintList = ColorStateList.valueOf(p.fg)
            setBackgroundResource(R.drawable.bg_chrome_icon_btn)
            scaleType = ImageView.ScaleType.CENTER
            contentDescription = "Уменьшить"
            layoutParams = LinearLayout.LayoutParams(dp(32), dp(32))
        }
        val sb = SeekBar(this).apply {
            max = 17
            progress = ((prefs.pageScale - 55) / 5).coerceIn(0, 17)
            progressDrawable = ContextCompat.getDrawable(this@MainActivity, R.drawable.bg_seekbar_track)
            thumb = ContextCompat.getDrawable(this@MainActivity, R.drawable.bg_seekbar_thumb)
            splitTrack = false
            thumbTintList = ColorStateList.valueOf(p.fg)
            progressTintList = ColorStateList.valueOf(p.accent)
            progressBackgroundTintList = ColorStateList.valueOf(p.trackBg)
            setPadding(dp(10), 0, dp(10), 0)
            layoutParams = LinearLayout.LayoutParams(dp(188), dp(28))
        }
        val btnPlus = ImageButton(this).apply {
            setImageResource(R.drawable.ic_plus)
            imageTintList = ColorStateList.valueOf(p.fg)
            setBackgroundResource(R.drawable.bg_chrome_icon_btn)
            scaleType = ImageView.ScaleType.CENTER
            contentDescription = "Увеличить"
            layoutParams = LinearLayout.LayoutParams(dp(32), dp(32))
        }

        fun setLiveScale(nextPct: Int) {
            val c = nextPct.coerceIn(55, 140)
            prefs.pageScale = c
            tvVal.text = "$c%"
            val prog = ((c - 55) / 5).coerceIn(0, 17)
            if (sb.progress != prog) sb.progress = prog
            applyPageScale(c)
        }

        sb.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) {
                if (fromUser) setLiveScale(55 + progress * 5)
            }
            override fun onStartTrackingTouch(seekBar: SeekBar?) = Unit
            override fun onStopTrackingTouch(seekBar: SeekBar?) = Unit
        })
        btnMinus.setOnClickListener { setLiveScale(prefs.pageScale - 5) }
        btnPlus.setOnClickListener { setLiveScale(prefs.pageScale + 5) }
        btnReset.setOnClickListener { setLiveScale(100) }

        ctrlRow.addView(btnMinus)
        ctrlRow.addView(sb)
        ctrlRow.addView(btnPlus)

        container.addView(headerRow)
        container.addView(ctrlRow)

        val popup = PopupWindow(
            container,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            true
        ).apply {
            isOutsideTouchable = true
            elevation = dp(14).toFloat()
            setOnDismissListener { scalePopup = null }
        }
        scalePopup = popup
        popup.showAsDropDown(btnScale, -dp(120), dp(6))
    }

    private fun dispatchToPage(msg: JSONObject) {
        val arg = JSONObject.quote(msg.toString())
        webView.evaluateJavascript(
            "window.__matDispatch ? window.__matDispatch($arg) : '{}'"
        ) { raw ->
            if (raw != null && raw != "null") {
                try {
                    val unquoted = JSONTokenerUnquote.unquote(raw)
                    applyPageState(JSONObject(unquoted))
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun applyPageState(st: JSONObject) {
        if (st.has("translate")) translateEnabled = st.optBoolean("translate", translateEnabled)
        if (st.has("inFlight")) inFlightCount = st.optInt("inFlight", 0)
        if (st.has("error")) lastError = st.optString("error", "")
        if (st.has("dark") && !st.isNull("dark")) {
            val d = st.optBoolean("dark", prefs.darkMode)
            if (d != prefs.darkMode) {
                prefs.darkMode = d
                applyChromeTheme(d)
            }
        }
        updateTranslateButton()
    }

    private fun showSettingsDialog() {
        val dark = prefs.darkMode
        val p = chromePalette(dark)
        val themeRes = if (dark) R.style.ThemeOverlay_MathAcademy_Dialog_Dark else R.style.ThemeOverlay_MathAcademy_Dialog_Light
        val themedCtx = ContextThemeWrapper(this, themeRes)
        val view = LayoutInflater.from(themedCtx).inflate(R.layout.dialog_settings, null)

        val root = view.findViewById<View>(R.id.settingsRoot)
        val tvTitleDlg = view.findViewById<TextView>(R.id.tvSettingsTitle)
        val btnClose = view.findViewById<ImageButton>(R.id.btnSettingsClose)
        val headerDiv = view.findViewById<View>(R.id.settingsHeaderDiv)
        val footerDiv = view.findViewById<View>(R.id.settingsFooterDiv)
        val lblGeneral = view.findViewById<TextView>(R.id.lblSecGeneral)
        val lblScale = view.findViewById<TextView>(R.id.lblSecScale)
        val lblApi = view.findViewById<TextView>(R.id.lblSecApi)
        val cardToggles = view.findViewById<View>(R.id.cardToggles)
        val cardScale = view.findViewById<View>(R.id.cardScale)
        val cardApi = view.findViewById<View>(R.id.cardApi)
        val tDiv1 = view.findViewById<View>(R.id.toggleDiv1)
        val tDiv2 = view.findViewById<View>(R.id.toggleDiv2)
        val tDiv3 = view.findViewById<View>(R.id.toggleDiv3)

        val cbAuto = view.findViewById<SwitchCompat>(R.id.cbAutoTranslate)
        val cbWinter = view.findViewById<SwitchCompat>(R.id.cbWinterTheme)
        val cbFrontBuffer = view.findViewById<SwitchCompat>(R.id.cbFrontBufferInk)
        val cbStylusOnly = view.findViewById<SwitchCompat>(R.id.cbStylusOnly)
        val tvPageScale = view.findViewById<TextView>(R.id.tvPageScaleLabel)
        val sbPageScale = view.findViewById<SeekBar>(R.id.sbPageScale)
        val tvZoom = view.findViewById<TextView>(R.id.tvZoomLabel)
        val sbZoom = view.findViewById<SeekBar>(R.id.sbZoom)
        val lblDsKey = view.findViewById<TextView>(R.id.lblDsKey)
        val etDsKey = view.findViewById<EditText>(R.id.etDeepseekKey)
        val lblDsModel = view.findViewById<TextView>(R.id.lblDsModel)
        val etDsModel = view.findViewById<EditText>(R.id.etDeepseekModel)
        val tvCache = view.findViewById<TextView>(R.id.tvCacheCount)
        val btnClear = view.findViewById<TextView>(R.id.btnClearCache)
        val btnCancel = view.findViewById<TextView>(R.id.btnSettingsCancel)
        val btnSave = view.findViewById<TextView>(R.id.btnSettingsSave)

        // Monochrome styling matching T3 OLED / Light palette
        root.background = makeBorderedBox(p.surface, p.borderStrong, 16f)
        tvTitleDlg.setTextColor(p.fg)
        btnClose.imageTintList = ColorStateList.valueOf(p.icon)
        headerDiv.setBackgroundColor(p.border)
        footerDiv.setBackgroundColor(p.border)
        tDiv1.setBackgroundColor(p.border)
        tDiv2.setBackgroundColor(p.border)
        tDiv3.setBackgroundColor(p.border)

        listOf(lblGeneral, lblScale, lblApi, lblDsKey, lblDsModel, tvCache).forEach { it.setTextColor(p.fgMuted) }
        listOf(cardToggles, cardScale, cardApi).forEach { it.background = makeBorderedBox(p.surfaceAlt, p.border, 12f) }

        val thumbTint = ColorStateList(
            arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()),
            intArrayOf(Color.WHITE, if (dark) Color.parseColor("#A1A1AA") else Color.WHITE)
        )
        val trackTint = ColorStateList(
            arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()),
            intArrayOf(p.accent, p.trackBg)
        )
        listOf(cbAuto, cbWinter, cbFrontBuffer, cbStylusOnly).forEach { sw ->
            sw.setTextColor(p.fg)
            sw.thumbTintList = thumbTint
            sw.trackTintList = trackTint
        }

        tvPageScale.setTextColor(p.fg)
        tvZoom.setTextColor(p.fg)
        listOf(sbPageScale, sbZoom).forEach { sb ->
            sb.thumbTintList = ColorStateList.valueOf(p.fg)
            sb.progressTintList = ColorStateList.valueOf(p.accent)
            sb.progressBackgroundTintList = ColorStateList.valueOf(p.trackBg)
        }

        listOf(etDsKey, etDsModel).forEach { et ->
            et.background = makeBorderedBox(p.surface, p.borderStrong, 8f)
            et.setTextColor(p.fg)
            et.setHintTextColor(p.fgMuted)
        }

        btnClear.background = makeBorderedBox(p.surface, p.borderStrong, 8f)
        btnClear.setTextColor(p.fg)
        btnCancel.background = makeBorderedBox(p.surfaceAlt, p.border, 8f)
        btnCancel.setTextColor(p.fgMuted)
        btnSave.background = makeBorderedBox(p.chipActiveBg, p.chipActiveBg, 8f)
        btnSave.setTextColor(p.chipActiveFg)

        cbAuto.isChecked = prefs.autoTranslate
        cbWinter.isChecked = prefs.winterMode
        cbFrontBuffer.isChecked = prefs.frontBufferInk
        cbStylusOnly.isChecked = prefs.stylusOnlyMode

        val curPageScale = prefs.pageScale
        sbPageScale.progress = ((curPageScale - 55) / 5).coerceIn(0, 17)
        tvPageScale.text = "Масштаб интерфейса: $curPageScale%"
        sbPageScale.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) {
                val s = 55 + progress * 5
                tvPageScale.text = "Масштаб интерфейса: $s%"
                if (fromUser) applyPageScale(s)
            }
            override fun onStartTrackingTouch(seekBar: SeekBar?) = Unit
            override fun onStopTrackingTouch(seekBar: SeekBar?) = Unit
        })

        val curZoom = prefs.textZoom
        sbZoom.progress = ((curZoom - 70) / 5).coerceIn(0, 18)
        tvZoom.text = "Масштаб текста: $curZoom%"
        sbZoom.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) {
                val z = 70 + progress * 5
                tvZoom.text = "Масштаб текста: $z%"
                if (fromUser) webView.settings.textZoom = z
            }
            override fun onStartTrackingTouch(seekBar: SeekBar?) = Unit
            override fun onStopTrackingTouch(seekBar: SeekBar?) = Unit
        })

        if (prefs.hasCustomDeepseekKey()) etDsKey.setText(prefs.deepseekKey)
        else if (prefs.deepseekKey.isNotBlank()) etDsKey.hint = "Встроенный ключ активен"

        etDsModel.setText(prefs.deepseekModel)

        tvCache.text = "Кэш: …"
        fastExecutor.execute {
            val count = cacheDb.count()
            runOnUiThread { if (!isDestroyed) tvCache.text = "Кэш: $count фрагментов" }
        }
        btnClear.setOnClickListener {
            fastExecutor.execute {
                cacheDb.clear()
                runOnUiThread {
                    if (!isDestroyed) {
                        tvCache.text = "Кэш: 0 фрагментов"
                        Toast.makeText(this, "Кэш переводов очищен", Toast.LENGTH_SHORT).show()
                    }
                }
            }
        }

        val dialog = AlertDialog.Builder(themedCtx)
            .setView(view)
            .create()

        var saved = false
        dialog.setOnDismissListener {
            if (!saved && !isDestroyed) {
                applyPageScale(prefs.pageScale)
                webView.settings.textZoom = prefs.textZoom
            }
        }
        btnClose.setOnClickListener { dialog.dismiss() }
        btnCancel.setOnClickListener { dialog.dismiss() }
        btnSave.setOnClickListener {
            saved = true
            prefs.autoTranslate = cbAuto.isChecked
            val winterChanged = prefs.winterMode != cbWinter.isChecked
            prefs.winterMode = cbWinter.isChecked
            prefs.frontBufferInk = cbFrontBuffer.isChecked
            prefs.stylusOnlyMode = cbStylusOnly.isChecked
            inkOverlay.setFrontBufferEnabled(prefs.frontBufferInk)
            inkHost.stylusOnlyMode = prefs.stylusOnlyMode
            if (winterChanged) {
                applyChromeTheme(prefs.darkMode)
                if (isSupportedUrl(webView.url)) {
                    val tn = prefs.currentThemeName()
                    webView.evaluateJavascript(
                        "window.__matDark && window.__matDark.setTheme ? window.__matDark.setTheme('$tn') : null;",
                        null
                    )
                }
            }

            val newPageScale = 55 + sbPageScale.progress * 5
            prefs.pageScale = newPageScale
            applyPageScale(newPageScale)

            val newZoom = 70 + sbZoom.progress * 5
            prefs.textZoom = newZoom
            webView.settings.textZoom = newZoom

            val dsKeyInput = etDsKey.text.toString().trim()
            if (dsKeyInput.isNotEmpty() || prefs.hasCustomDeepseekKey()) {
                prefs.deepseekKey = dsKeyInput
            }
            prefs.deepseekModel = etDsModel.text.toString().trim().ifEmpty { "deepseek-chat" }
            dialog.dismiss()
        }

        dialog.show()
        dialog.window?.let { win ->
            win.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            val d = resources.displayMetrics.density
            val maxW = (460 * d).toInt().coerceAtMost((resources.displayMetrics.widthPixels * 0.92f).toInt())
            win.setLayout(maxW, ViewGroup.LayoutParams.WRAP_CONTENT)
        }
    }

    // ==================== URL ALLOWLISTS ====================

    private fun isMathAcademyUrl(url: String?): Boolean {
        val host = Uri.parse(url ?: return false).host?.lowercase() ?: return false
        return host == "mathacademy.com" || host.endsWith(".mathacademy.com")
    }

    private fun isArxivUrl(url: String?): Boolean {
        val host = Uri.parse(url ?: return false).host?.lowercase() ?: return false
        return host == "arxiv.org" || host.endsWith(".arxiv.org")
    }

    private fun isSupportedUrl(url: String?): Boolean = isMathAcademyUrl(url) || isArxivUrl(url)

    private fun isAllowedGoogleOrGeminiHost(host: String): Boolean {
        if (GOOGLE_TLD_REGEX.matches(host)) return true
        return GEMINI_EXTRA_HOSTS.any { host == it || host.endsWith(".$it") }
    }

    private fun isInAppHost(host: String): Boolean {
        if (host == "mathacademy.com" || host.endsWith(".mathacademy.com")) return true
        if (host == "arxiv.org" || host.endsWith(".arxiv.org")) return true
        if (isAllowedGoogleOrGeminiHost(host)) return true
        return MAIN_AUTH_HOSTS.any { host == it || host.endsWith(".$it") }
    }

    // ==================== NATIVE JS BRIDGE (NON-PRIVATE FOR R8 FULL MODE) ====================

    inner class NativeBridge {
        @JavascriptInterface
        fun getBootConfig(): String {
            return JSONObject()
                .put("theme", prefs.currentThemeName())
                .put("dark", prefs.darkMode)
                .put("auto", prefs.autoTranslate)
                .put("lang", prefs.targetLang)
                .put("scale", prefs.pageScale)
                .put("dpW", webViewDpWidth().toDouble())
                .put("sysIme", prefs.mathPadSystemIme)
                .toString()
        }

        @JavascriptInterface
        fun cacheGetMem(sourcesJson: String): String {
            return try {
                val arr = JSONArray(sourcesJson)
                val sources = List(arr.length()) { arr.optString(it) }
                engine.cacheGetMem(sources).toString()
            } catch (_: Exception) {
                "[]"
            }
        }

        @JavascriptInterface
        fun postMessage(id: Int, msgJson: String) {
            val type = try {
                JSONObject(msgJson).optString("type")
            } catch (_: Exception) {
                ""
            }
            val exec = if (type == "translate" || type == "explain") netExecutor else fastExecutor
            exec.execute {
                val reply: JSONObject = try {
                    handleBridgeMessage(JSONObject(msgJson))
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("error", e.message ?: e.toString())
                }
                val rawJson = reply.toString()
                runOnUiThread {
                    if (!isDestroyed) {
                        // Direct JS object literal avoids double JSON.parse overhead on every batch!
                        webView.evaluateJavascript("window.__matResolveObj($id, $rawJson);", null)
                    }
                }
            }
        }

        @JavascriptInterface
        fun onState(stateJson: String) {
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                try { applyPageState(JSONObject(stateJson)) } catch (_: Exception) {}
            }
        }

        @JavascriptInterface
        fun onDrawState(stateJson: String) {
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                try { inkHost.updateDrawState(JSONObject(stateJson)) } catch (_: Exception) {}
            }
        }

        @JavascriptInterface
        fun onViewportMetrics(metricsJson: String) {
            try { inkHost.updateViewportMetrics(JSONObject(metricsJson)) } catch (_: Exception) {}
        }

        @JavascriptInterface
        fun onDarkChanged(dark: Boolean) {
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                if (prefs.darkMode != dark) {
                    prefs.darkMode = dark
                    applyChromeTheme(dark)
                }
            }
        }

        @JavascriptInterface
        fun onXpChanged(count: Int, goal: Int) {
            prefs.xpCount = count
            if (goal > 0) prefs.xpGoal = goal
        }

        @JavascriptInterface
        fun copyToClipboard(text: String) {
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                try {
                    val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    cm.setPrimaryClip(ClipData.newPlainText("MathAcademy Calc", text))
                } catch (_: Throwable) {
                }
            }
        }

        @JavascriptInterface
        fun onMathPreFocus(isMathQuill: Boolean) {
            // Immediate volatile hint before Chromium calls onCreateInputConnection()
            webView.hintSuppressSoftIme(isMathQuill && !mathPadSystemIme)
        }

        @JavascriptInterface
        fun onMathInputFocus(focused: Boolean, isMathQuill: Boolean) {
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                setMathPadVisible(focused, isMathQuill)
            }
        }
    }

    // ==================== ADAPTIVE NATIVE MATH KEYPAD (2-ROW LANDSCAPE / 3-ROW PORTRAIT) ====================

    private data class MathKeySpec(
        val label: CharSequence,
        val kind: String,
        val value: String,
        val weight: Float = 1f,
        val style: Int = 0, // 0=normal, 1=subtle/op, 2=accent(Tab/Active), 3=cta(Enter)
        val repeatable: Boolean = false
    )

    private fun currentMathPadBucket(): Int = if (webViewDpWidth() >= 860f) 1 else 0

    private fun cancelKeyRepeat() {
        activeKeyRepeat?.let { mainHandler.removeCallbacks(it) }
        activeKeyRepeat = null
    }

    private fun setMathPadVisible(visible: Boolean, isMathQuill: Boolean) {
        val wasMq = mathPadIsMq
        mathPadVisible = visible
        mathPadIsMq = isMathQuill
        webView.syncSoftImeState(visible && isMathQuill && !mathPadSystemIme)

        if (!visible) {
            cancelKeyRepeat()
            mathPadContainer.visibility = View.GONE
            return
        }

        if (!mathPadBuilt || wasMq != isMathQuill || currentMathPadBucket() != lastMathPadBucket) {
            rebuildMathPadKeys()
        } else {
            syncMathPadRowVisibility()
        }
        mathPadContainer.visibility = View.VISIBLE
        if (!mathPadSystemIme && isMathQuill) {
            hideSoftKeyboard()
        }
    }

    private fun syncMathPadRowVisibility() {
        val showFull = !mathPadSystemIme && mathPadIsMq
        val isPortrait = currentMathPadBucket() == 0
        mathPadRow2.visibility = if (showFull) View.VISIBLE else View.GONE
        mathPadRow3.visibility = if (showFull && isPortrait) View.VISIBLE else View.GONE
    }

    private fun hideSoftKeyboard() {
        try {
            val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
            imm.hideSoftInputFromWindow(webView.windowToken, 0)
        } catch (_: Throwable) {
        }
    }

    private fun showSoftKeyboard() {
        try {
            webView.requestFocus()
            val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
            imm.showSoftInput(webView, InputMethodManager.SHOW_IMPLICIT)
        } catch (_: Throwable) {
        }
    }

    private fun sendMathAction(kind: String, value: String) {
        when (kind) {
            "toggle_fx" -> {
                mathPadFxPage = !mathPadFxPage
                rebuildMathPadKeys()
                return
            }
            "toggle_ime" -> {
                mathPadSystemIme = !mathPadSystemIme
                prefs.mathPadSystemIme = mathPadSystemIme
                webView.syncSoftImeState(mathPadVisible && mathPadIsMq && !mathPadSystemIme)
                rebuildMathPadKeys()
                webView.evaluateJavascript("window.__matMqSetSystemIme && window.__matMqSetSystemIme($mathPadSystemIme);", null)
                if (mathPadSystemIme) {
                    webView.postDelayed({ if (!isDestroyed) showSoftKeyboard() }, 40L)
                } else {
                    hideSoftKeyboard()
                }
                return
            }
        }
        val kq = JSONObject.quote(kind)
        val vq = JSONObject.quote(value)
        webView.evaluateJavascript("window.__matMqAction && window.__matMqAction($kq, $vq);", null)
    }

    private fun makePowerSpan(base: String, exp: String, isSub: Boolean): CharSequence {
        val sp = SpannableString(base + exp)
        val start = base.length
        val end = sp.length
        sp.setSpan(if (isSub) SubscriptSpan() else SuperscriptSpan(), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        sp.setSpan(RelativeSizeSpan(0.72f), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        return sp
    }

    private fun makeKeyBackground(normalFill: Int, pressedFill: Int, stroke: Int, radPx: Float, strokePx: Int): StateListDrawable {
        val normal = GradientDrawable().apply {
            setColor(normalFill)
            cornerRadius = radPx
            setStroke(strokePx, stroke)
        }
        val pressed = GradientDrawable().apply {
            setColor(pressedFill)
            cornerRadius = radPx
            setStroke(strokePx, stroke)
        }
        return StateListDrawable().apply {
            addState(intArrayOf(android.R.attr.state_pressed), pressed)
            addState(intArrayOf(), normal)
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun rebuildMathPadKeys() {
        cancelKeyRepeat()
        mathPadBuilt = true
        val bucket = currentMathPadBucket()
        lastMathPadBucket = bucket
        val isPortrait = (bucket == 0)

        val d = resources.displayMetrics.density
        fun dp(v: Float): Int = (v * d + 0.5f).toInt()
        val dark = prefs.darkMode

        val bgNormal = if (dark) Color.parseColor("#18181B") else Color.parseColor("#FFFFFF")
        val bgNormalPress = if (dark) Color.parseColor("#27272A") else Color.parseColor("#E4E4E7")
        val bdNormal = if (dark) Color.parseColor("#2A2A2E") else Color.parseColor("#D4D4D8")
        val fgNormal = if (dark) Color.parseColor("#F4F4F5") else Color.parseColor("#18181B")

        val bgSubtle = if (dark) Color.parseColor("#111113") else Color.parseColor("#FAFAFA")
        val bgSubtlePress = if (dark) Color.parseColor("#1F1F23") else Color.parseColor("#E4E4E7")
        val bdSubtle = if (dark) Color.parseColor("#232327") else Color.parseColor("#E4E4E7")
        val fgSubtle = if (dark) Color.parseColor("#D4D4D8") else Color.parseColor("#27272A")

        val bgAccent = if (dark) Color.parseColor("#0C2233") else Color.parseColor("#EFF6FF")
        val bgAccentPress = if (dark) Color.parseColor("#12344D") else Color.parseColor("#DBEAFE")
        val bdAccent = if (dark) Color.parseColor("#38BDF8") else Color.parseColor("#2563EB")
        val fgAccent = if (dark) Color.parseColor("#7DD3FC") else Color.parseColor("#1D4ED8")

        val bgCta = if (dark) Color.parseColor("#F4F4F5") else Color.parseColor("#18181B")
        val bgCtaPress = if (dark) Color.parseColor("#D4D4D8") else Color.parseColor("#3F3F46")
        val bdCta = bgCta
        val fgCta = if (dark) Color.parseColor("#09090B") else Color.parseColor("#FFFFFF")

        val xnSup = makePowerSpan("x", "n", isSub = false)
        val xnSub = makePowerSpan("x", "n", isSub = true)

        val row1Keys: List<MathKeySpec>
        val row2Keys: List<MathKeySpec>
        val row3Keys: List<MathKeySpec>

        if (!isPortrait) {
            // Landscape (>= 860dp): crisp 2-row tablet deck
            row1Keys = buildList {
                add(MathKeySpec("⇥ Tab", "key", "Tab", weight = 1.75f, style = 2))
                add(MathKeySpec("←", "key", "Left", weight = 1.0f, style = 1, repeatable = true))
                add(MathKeySpec("→", "key", "Right", weight = 1.0f, style = 1, repeatable = true))
                add(MathKeySpec("↑", "key", "Up", weight = 0.9f, style = 1))
                add(MathKeySpec("↓", "key", "Down", weight = 0.9f, style = 1))
                add(MathKeySpec("a/b", "typed", "/", weight = 1.15f, style = 1))
                add(MathKeySpec("√", "cmd", "\\sqrt", weight = 1.0f, style = 1))
                add(MathKeySpec(xnSup, "cmd", "^", weight = 1.0f, style = 1))
                add(MathKeySpec(xnSub, "cmd", "_", weight = 1.0f, style = 1))
                add(MathKeySpec("( )", "typed", "(", weight = 1.05f, style = 1))
                add(MathKeySpec("|x|", "typed", "|", weight = 1.05f, style = 1))
                add(MathKeySpec("π", "write", "\\pi", weight = 0.95f, style = 1))
                add(MathKeySpec("∞", "write", "\\infty", weight = 0.95f, style = 1))
                add(MathKeySpec("±", "write", "\\pm", weight = 0.95f, style = 1))
                if (!mathPadSystemIme && mathPadIsMq) {
                    add(
                        MathKeySpec(
                            if (mathPadFxPage) "123" else "fx",
                            "toggle_fx",
                            "",
                            weight = 1.15f,
                            style = if (mathPadFxPage) 2 else 1
                        )
                    )
                }
                if (mathPadIsMq) {
                    add(
                        MathKeySpec(
                            if (mathPadSystemIme) "123" else "ABC",
                            "toggle_ime",
                            "",
                            weight = 1.2f,
                            style = if (mathPadSystemIme) 2 else 1
                        )
                    )
                }
                add(MathKeySpec("▾", "blur", "", weight = 0.9f, style = 1))
            }

            row2Keys = if (!mathPadFxPage) {
                listOf(
                    MathKeySpec("1", "typed", "1"),
                    MathKeySpec("2", "typed", "2"),
                    MathKeySpec("3", "typed", "3"),
                    MathKeySpec("4", "typed", "4"),
                    MathKeySpec("5", "typed", "5"),
                    MathKeySpec("6", "typed", "6"),
                    MathKeySpec("7", "typed", "7"),
                    MathKeySpec("8", "typed", "8"),
                    MathKeySpec("9", "typed", "9"),
                    MathKeySpec("0", "typed", "0"),
                    MathKeySpec(".", "typed", ".", weight = 0.85f),
                    MathKeySpec(",", "typed", ",", weight = 0.85f),
                    MathKeySpec("−", "typed", "-", style = 1),
                    MathKeySpec("+", "typed", "+", style = 1),
                    MathKeySpec("=", "typed", "=", style = 1),
                    MathKeySpec("x", "typed", "x", style = 1),
                    MathKeySpec("y", "typed", "y", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.35f, style = 1, repeatable = true),
                    MathKeySpec("↵", "key", "Enter", weight = 1.45f, style = 3)
                )
            } else {
                listOf(
                    MathKeySpec("sin", "typed", "sin(", weight = 1.15f, style = 1),
                    MathKeySpec("cos", "typed", "cos(", weight = 1.15f, style = 1),
                    MathKeySpec("tan", "typed", "tan(", weight = 1.15f, style = 1),
                    MathKeySpec("ln", "typed", "ln(", weight = 1.0f, style = 1),
                    MathKeySpec("log", "typed", "log(", weight = 1.1f, style = 1),
                    MathKeySpec("e", "typed", "e"),
                    MathKeySpec("i", "typed", "i"),
                    MathKeySpec("t", "typed", "t"),
                    MathKeySpec("n", "typed", "n"),
                    MathKeySpec("θ", "write", "\\theta"),
                    MathKeySpec("·", "write", "\\cdot", style = 1),
                    MathKeySpec("≤", "write", "\\le", style = 1),
                    MathKeySpec("≥", "write", "\\ge", style = 1),
                    MathKeySpec("≠", "write", "\\ne", style = 1),
                    MathKeySpec("[ ]", "typed", "[", weight = 1.05f, style = 1),
                    MathKeySpec("°", "write", "^{\\circ}", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.3f, style = 1, repeatable = true),
                    MathKeySpec("↵", "key", "Enter", weight = 1.45f, style = 3)
                )
            }
            row3Keys = emptyList()
        } else {
            // Portrait / split-screen (< 860dp): roomy 3-row layout (~10-12 keys/row, >= 48dp hit targets)
            row1Keys = buildList {
                add(MathKeySpec("⇥ Tab", "key", "Tab", weight = 1.6f, style = 2))
                add(MathKeySpec("←", "key", "Left", weight = 1.0f, style = 1, repeatable = true))
                add(MathKeySpec("→", "key", "Right", weight = 1.0f, style = 1, repeatable = true))
                add(MathKeySpec("↑", "key", "Up", weight = 0.9f, style = 1))
                add(MathKeySpec("↓", "key", "Down", weight = 0.9f, style = 1))
                add(MathKeySpec("a/b", "typed", "/", weight = 1.1f, style = 1))
                add(MathKeySpec("√", "cmd", "\\sqrt", weight = 1.0f, style = 1))
                add(MathKeySpec(xnSup, "cmd", "^", weight = 1.0f, style = 1))
                add(MathKeySpec(xnSub, "cmd", "_", weight = 1.0f, style = 1))
                if (!mathPadSystemIme && mathPadIsMq) {
                    add(
                        MathKeySpec(
                            if (mathPadFxPage) "123" else "fx",
                            "toggle_fx",
                            "",
                            weight = 1.15f,
                            style = if (mathPadFxPage) 2 else 1
                        )
                    )
                }
                if (mathPadIsMq) {
                    add(
                        MathKeySpec(
                            if (mathPadSystemIme) "123" else "ABC",
                            "toggle_ime",
                            "",
                            weight = 1.2f,
                            style = if (mathPadSystemIme) 2 else 1
                        )
                    )
                }
                add(MathKeySpec("▾", "blur", "", weight = 0.9f, style = 1))
            }

            if (!mathPadFxPage) {
                row2Keys = listOf(
                    MathKeySpec("1", "typed", "1"),
                    MathKeySpec("2", "typed", "2"),
                    MathKeySpec("3", "typed", "3"),
                    MathKeySpec("4", "typed", "4"),
                    MathKeySpec("5", "typed", "5"),
                    MathKeySpec("6", "typed", "6"),
                    MathKeySpec("7", "typed", "7"),
                    MathKeySpec("8", "typed", "8"),
                    MathKeySpec("9", "typed", "9"),
                    MathKeySpec("0", "typed", "0"),
                    MathKeySpec(".", "typed", ".", weight = 0.9f),
                    MathKeySpec(",", "typed", ",", weight = 0.9f)
                )
                row3Keys = listOf(
                    MathKeySpec("−", "typed", "-", style = 1),
                    MathKeySpec("+", "typed", "+", style = 1),
                    MathKeySpec("=", "typed", "=", style = 1),
                    MathKeySpec("( )", "typed", "(", weight = 1.05f, style = 1),
                    MathKeySpec("|x|", "typed", "|", weight = 1.05f, style = 1),
                    MathKeySpec("x", "typed", "x", style = 1),
                    MathKeySpec("y", "typed", "y", style = 1),
                    MathKeySpec("π", "write", "\\pi", style = 1),
                    MathKeySpec("∞", "write", "\\infty", style = 1),
                    MathKeySpec("±", "write", "\\pm", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.35f, style = 1, repeatable = true),
                    MathKeySpec("↵", "key", "Enter", weight = 1.45f, style = 3)
                )
            } else {
                row2Keys = listOf(
                    MathKeySpec("sin", "typed", "sin(", weight = 1.15f, style = 1),
                    MathKeySpec("cos", "typed", "cos(", weight = 1.15f, style = 1),
                    MathKeySpec("tan", "typed", "tan(", weight = 1.15f, style = 1),
                    MathKeySpec("ln", "typed", "ln(", weight = 1.0f, style = 1),
                    MathKeySpec("log", "typed", "log(", weight = 1.1f, style = 1),
                    MathKeySpec("e", "typed", "e"),
                    MathKeySpec("i", "typed", "i"),
                    MathKeySpec("t", "typed", "t"),
                    MathKeySpec("n", "typed", "n"),
                    MathKeySpec("θ", "write", "\\theta")
                )
                row3Keys = listOf(
                    MathKeySpec("·", "write", "\\cdot", style = 1),
                    MathKeySpec("≤", "write", "\\le", style = 1),
                    MathKeySpec("≥", "write", "\\ge", style = 1),
                    MathKeySpec("≠", "write", "\\ne", style = 1),
                    MathKeySpec("[ ]", "typed", "[", weight = 1.05f, style = 1),
                    MathKeySpec("°", "write", "^{\\circ}", style = 1),
                    MathKeySpec("π", "write", "\\pi", style = 1),
                    MathKeySpec("∞", "write", "\\infty", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.35f, style = 1, repeatable = true),
                    MathKeySpec("↵", "key", "Enter", weight = 1.45f, style = 3)
                )
            }
        }

        fun populateRow(row: LinearLayout, keys: List<MathKeySpec>, textDip: Float) {
            row.removeAllViews()
            val gap = dp(2.5f)
            val rad = dp(8f).toFloat()
            val strokePx = dp(1f).coerceAtLeast(1)

            for (spec in keys) {
                val bgC: Int
                val pressC: Int
                val bdC: Int
                val fgC: Int
                when (spec.style) {
                    2 -> { bgC = bgAccent; pressC = bgAccentPress; bdC = bdAccent; fgC = fgAccent }
                    3 -> { bgC = bgCta; pressC = bgCtaPress; bdC = bdCta; fgC = fgCta }
                    1 -> { bgC = bgSubtle; pressC = bgSubtlePress; bdC = bdSubtle; fgC = fgSubtle }
                    else -> { bgC = bgNormal; pressC = bgNormalPress; bdC = bdNormal; fgC = fgNormal }
                }
                val btn = TextView(this).apply {
                    text = spec.label
                    setTextSize(TypedValue.COMPLEX_UNIT_DIP, if (spec.label.length >= 4) textDip - 1.5f else textDip)
                    setTextColor(fgC)
                    gravity = Gravity.CENTER
                    includeFontPadding = false
                    maxLines = 1
                    isFocusable = false
                    isFocusableInTouchMode = false
                    if (spec.style == 2 || spec.style == 3 || (spec.label.length == 1 && spec.label[0].isDigit())) {
                        typeface = Typeface.DEFAULT_BOLD
                    }
                    background = makeKeyBackground(bgC, pressC, bdC, rad, strokePx)
                    layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, spec.weight).apply {
                        setMargins(gap, 0, gap, 0)
                    }
                }

                btn.setOnTouchListener { v, ev ->
                    when (ev.actionMasked) {
                        MotionEvent.ACTION_DOWN -> {
                            v.isPressed = true
                            v.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
                            cancelKeyRepeat()
                            sendMathAction(spec.kind, spec.value)
                            if (spec.repeatable) {
                                val r = object : Runnable {
                                    override fun run() {
                                        if (!isDestroyed && v.isPressed) {
                                            sendMathAction(spec.kind, spec.value)
                                            mainHandler.postDelayed(this, 65L)
                                        }
                                    }
                                }
                                activeKeyRepeat = r
                                mainHandler.postDelayed(r, 340L)
                            }
                            true
                        }
                        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                            v.isPressed = false
                            cancelKeyRepeat()
                            true
                        }
                        else -> true
                    }
                }
                row.addView(btn)
            }
        }

        populateRow(mathPadRow1, row1Keys, 13.5f)
        populateRow(mathPadRow2, row2Keys, 14.5f)
        if (isPortrait) populateRow(mathPadRow3, row3Keys, 14.5f) else mathPadRow3.removeAllViews()
        syncMathPadRowVisibility()
    }

    // ==================== TRANSLATION BRIDGE HANDLER ====================

    private fun handleBridgeMessage(msg: JSONObject): JSONObject {
        return when (msg.optString("type")) {
            "translate" -> {
                val arr = msg.optJSONArray("sources") ?: JSONArray()
                val sources = List(arr.length()) { arr.optString(it) }
                val res = engine.translate(sources)
                JSONObject().put("ok", true).put("t", res)
            }
            "cacheGet" -> {
                val arr = msg.optJSONArray("sources") ?: JSONArray()
                val sources = List(arr.length()) { arr.optString(it) }
                val res = engine.cacheGet(sources)
                JSONObject().put("ok", true).put("t", res)
            }
            "explain" -> {
                val arr = msg.optJSONArray("ids") ?: JSONArray()
                val ids = List(arr.length()) { arr.optString(it) }
                val cacheOnly = msg.optBoolean("cacheOnly", false)
                val res = engine.explain(ids, cacheOnly)
                JSONObject().put("ok", true).put("t", res)
            }
            "settings" -> {
                JSONObject()
                    .put("targetLang", prefs.targetLang)
                    .put("autoTranslate", prefs.autoTranslate)
            }
            "invalidate" -> {
                val arr = msg.optJSONArray("sources") ?: JSONArray()
                val sources = List(arr.length()) { arr.optString(it) }
                engine.invalidate(sources)
                JSONObject().put("ok", true)
            }
            "openOptions" -> {
                runOnUiThread { if (!isDestroyed) showSettingsDialog() }
                JSONObject().put("ok", true)
            }
            else -> JSONObject().put("ok", false).put("error", "Unknown message type")
        }
    }

    override fun onDestroy() {
        cancelKeyRepeat()
        geminiShotWatchdog?.let { mainHandler.removeCallbacks(it) }
        geminiShotWatchdog = null
        geminiFileUploadCallback?.onReceiveValue(null)
        geminiFileUploadCallback = null
        scalePopup?.dismiss()
        scalePopup = null
        unregisterPenReceiver()
        fastExecutor.shutdownNow()
        netExecutor.shutdownNow()
        cacheDb.shutdown()
        destroyGeminiWebView()
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        private const val HUAWEI_PEN_DOUBLE_TAP = "com.huawei.stylus.action.BUTTON_DOUBLE_PRESSED"
        private const val GEMINI_URL = "https://gemini.google.com/app"

        // Matches google.com, accounts.google.ru, myaccount.google.nl, gemini.google.com, etc.
        private val GOOGLE_TLD_REGEX = Regex("""^(?:[a-z0-9-]+\.)*google(?:\.[a-z]{2,3}){1,2}$""")

        private val GEMINI_EXTRA_HOSTS = listOf(
            "accounts.youtube.com",
            "youtube.com",
            "gstatic.com",
            "googleusercontent.com",
            "googleapis.com",
            "ggpht.com",
            "gvt1.com",
            "gvt2.com",
            "withgoogle.com",
            "deepmind.google",
            "labs.google",
            "recaptcha.net"
        )

        private val MAIN_AUTH_HOSTS = listOf(
            "appleid.apple.com",
            "stripe.com",
            "hcaptcha.com",
            "cloudflare.com"
        )
    }
}

private object JSONTokenerUnquote {
    fun unquote(jsStringLiteral: String): String {
        if (jsStringLiteral.length >= 2 && jsStringLiteral.first() == '"' && jsStringLiteral.last() == '"') {
            return JSONObject("{\"v\":$jsStringLiteral}").getString("v")
        }
        return jsStringLiteral
    }
}
