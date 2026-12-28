package ru.billyhargrove.matranslator

import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Base64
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
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.PopupWindow
import android.widget.ProgressBar
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import java.io.ByteArrayOutputStream
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var prefs: Prefs
    private lateinit var cacheDb: TranslationCacheDb
    private lateinit var engine: TranslationEngine
    private val executor = Executors.newFixedThreadPool(8)

    private lateinit var rootLayout: View
    private lateinit var topBar: View
    private lateinit var divider: View
    private lateinit var progressBar: ProgressBar
    private lateinit var inkHost: InkHostLayout
    private lateinit var inkOverlay: NativeInkOverlayView
    private lateinit var webView: WebView
    private lateinit var btnBack: TextView
    private lateinit var btnReload: TextView
    private lateinit var btnHome: TextView
    private lateinit var tvTitle: TextView
    private lateinit var btnGemini: TextView
    private lateinit var btnScale: TextView
    private lateinit var btnTranslate: TextView
    private lateinit var btnDark: TextView
    private lateinit var btnFullscreen: TextView
    private lateinit var btnExitFullscreen: TextView
    private lateinit var btnSettings: TextView
    private lateinit var canvasContainer: FrameLayout
    private lateinit var geminiPanel: LinearLayout
    private lateinit var geminiHeader: LinearLayout
    private lateinit var geminiDivider: View
    private lateinit var tvGemTitle: TextView
    private lateinit var sbGemZoom: SeekBar
    private lateinit var tvGemZoom: TextView
    private lateinit var btnGemShot: TextView
    private lateinit var btnGemWide: TextView
    private lateinit var btnGemReload: TextView
    private lateinit var btnGemClose: TextView
    private lateinit var geminiWebView: WebView
    private lateinit var geminiProgress: ProgressBar
    private lateinit var mathPadContainer: LinearLayout
    private lateinit var mathPadDivider: View
    private lateinit var mathPadRow1: LinearLayout
    private lateinit var mathPadRow2: LinearLayout
    private val mainHandler = Handler(Looper.getMainLooper())
    private var mathPadVisible = false
    private var mathPadIsMq = false
    private var mathPadFxPage = false
    private var mathPadSystemIme = false
    private var geminiLoaded = false
    private var geminiWide = false
    private var geminiShotBusy = false
    private var scalePopup: PopupWindow? = null
    private var lastWebViewWidthPx = 0

    private val assetCache = ConcurrentHashMap<String, String>()

    @Volatile
    private var katexCssInlined: String? = null

    @Volatile
    private var translateEnabled = true
    @Volatile
    private var inFlightCount = 0
    @Volatile
    private var lastError = ""

    private var penReceiverRegistered = false
    private var lastDoubleTapAt = 0L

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
        prefs = Prefs(this)
        cacheDb = TranslationCacheDb(this)
        engine = TranslationEngine(prefs, cacheDb)
        translateEnabled = prefs.autoTranslate

        requestMaxRefreshRate()
        setContentView(R.layout.activity_main)

        rootLayout = findViewById(R.id.rootLayout)
        topBar = findViewById(R.id.topBar)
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
        btnScale = findViewById(R.id.btnScale)
        btnTranslate = findViewById(R.id.btnTranslate)
        btnDark = findViewById(R.id.btnDark)
        btnFullscreen = findViewById(R.id.btnFullscreen)
        btnExitFullscreen = findViewById(R.id.btnExitFullscreen)
        btnSettings = findViewById(R.id.btnSettings)
        canvasContainer = findViewById(R.id.canvasContainer)
        geminiPanel = findViewById(R.id.geminiPanel)
        geminiHeader = findViewById(R.id.geminiHeader)
        geminiDivider = findViewById(R.id.geminiDivider)
        tvGemTitle = findViewById(R.id.tvGemTitle)
        sbGemZoom = findViewById(R.id.sbGemZoom)
        tvGemZoom = findViewById(R.id.tvGemZoom)
        btnGemShot = findViewById(R.id.btnGemShot)
        btnGemWide = findViewById(R.id.btnGemWide)
        btnGemReload = findViewById(R.id.btnGemReload)
        btnGemClose = findViewById(R.id.btnGemClose)
        geminiWebView = findViewById(R.id.geminiWebView)
        geminiProgress = findViewById(R.id.geminiProgress)
        mathPadContainer = findViewById(R.id.mathPadContainer)
        mathPadDivider = findViewById(R.id.mathPadDivider)
        mathPadRow1 = findViewById(R.id.mathPadRow1)
        mathPadRow2 = findViewById(R.id.mathPadRow2)
        mathPadSystemIme = prefs.mathPadSystemIme

        // Pre-inline KaTeX Computer Modern WOFF2 fonts once on background thread
        executor.execute { ensureKatexCssInlined() }

        // Respect system bars, cutouts, and IME cleanly in both normal and immersive fullscreen modes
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
        setupGeminiPortal()
        setupToolbar()
        rebuildMathPadKeys()
        applyChromeTheme(prefs.darkMode)
        applyImmersiveMode(prefs.immersiveMode)
        btnScale.text = "${prefs.pageScale}%"
        updateTranslateButton()

        webView.addOnLayoutChangeListener { _, left, _, right, _, _, _, _, _ ->
            val w = right - left
            if (w > 0 && w != lastWebViewWidthPx) {
                lastWebViewWidthPx = w
                if (isSupportedUrl(webView.url)) {
                    applyPageScale(prefs.pageScale)
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    mathPadVisible -> {
                        sendMathAction("blur", "")
                        setMathPadVisible(false, false)
                    }
                    geminiPanel.visibility == View.VISIBLE -> {
                        if (geminiWebView.canGoBack()) geminiWebView.goBack()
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

    private fun requestMaxRefreshRate() {
        try {
            val disp = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) display else @Suppress("DEPRECATION") windowManager.defaultDisplay
            val current = disp?.mode ?: return
            val best = disp.supportedModes
                .filter { it.physicalWidth == current.physicalWidth && it.physicalHeight == current.physicalHeight }
                .maxByOrNull { it.refreshRate }
                ?: return
            val lp = window.attributes
            lp.preferredDisplayModeId = best.modeId
            lp.preferredRefreshRate = best.refreshRate
            window.attributes = lp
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

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        val ws = webView.settings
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
        ws.textZoom = prefs.textZoom
        ws.userAgentString = ws.userAgentString.replace("; wv", "")

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(webView, true)

        webView.addJavascriptInterface(NativeBridge(), "MatNative")
        installDocumentStartDarkScript()

        webView.webChromeClient = object : WebChromeClient() {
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

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val uri = request?.url ?: return false
                val scheme = uri.scheme?.lowercase() ?: return false
                if (scheme != "http" && scheme != "https") {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    } catch (_: Exception) {
                    }
                    return true
                }
                val host = uri.host?.lowercase() ?: return false
                if (isInAppHost(host)) return false
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                } catch (_: Exception) {
                }
                return true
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
                    injectDark(view)
                    applyPageScale(prefs.pageScale, view)
                }
            }

            override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
                super.doUpdateVisitedHistory(view, url, isReload)
                if (view == null) return
                btnBack.alpha = if (view.canGoBack()) 1.0f else 0.35f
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
                CookieManager.getInstance().flush()
                if (view == null) return
                btnBack.alpha = if (view.canGoBack()) 1.0f else 0.35f
                val supported = isSupportedUrl(url ?: view.url)
                inkHost.inkEnabledForPage = supported
                if (supported) {
                    injectDark(view)
                    applyPageScale(prefs.pageScale, view)
                    injectSharedSuite(view, url ?: view.url)
                }
            }
        }
    }

    private fun installDocumentStartDarkScript() {
        try {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
            val darkCss = readAsset("mat/dark.css")
            val winterCss = readAsset("mat/winter.css")
            val contentCss = readAsset("mat/content.css")
            val darkJs = readAsset("mat/dark.js")
            val bridgeJs = readAsset("bridge.js")
            val dpW = webViewDpWidth()
            val initScale = prefs.pageScale
            val themeName = prefs.currentThemeName()
            val darkVal = if (prefs.darkMode) "1" else "0"
            val script = buildString {
                append(bridgeJs)
                append("\n")
                append(injectStyleJs("mat-dark-css", darkCss))
                append("\n")
                append(injectStyleJs("mat-winter-css", winterCss))
                append("\n")
                append(injectStyleJs("mat-content-css", contentCss))
                append("\ntry { localStorage.setItem('mat-theme', '$themeName'); localStorage.setItem('mat-dark', '$darkVal'); } catch(e) {}\n")
                append("\nif (!window.__matDark) {\n")
                append(darkJs)
                append("\n}\n")
                append("if (window.__matSetPageScale) { window.__matSetPageScale($initScale, $dpW); }\n")
                append("if (window.__matMqSetSystemIme) { window.__matMqSetSystemIme(${prefs.mathPadSystemIme}); }\n")
            }
            WebViewCompat.addDocumentStartJavaScript(
                webView,
                script,
                setOf(
                    "https://mathacademy.com",
                    "https://www.mathacademy.com",
                    "https://arxiv.org",
                    "https://www.arxiv.org"
                )
            )
        } catch (_: Throwable) {
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
    private fun setupGeminiPortal() {
        val ws = geminiWebView.settings
        ws.javaScriptEnabled = true
        ws.domStorageEnabled = true
        ws.databaseEnabled = true
        ws.loadWithOverviewMode = true
        ws.useWideViewPort = true
        ws.setSupportZoom(false)
        ws.builtInZoomControls = false
        ws.displayZoomControls = false
        ws.setSupportMultipleWindows(false)
        ws.javaScriptCanOpenWindowsAutomatically = true
        ws.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        ws.textZoom = prefs.geminiZoom
        // Чистый Chrome UA без "; wv", чтобы Google OAuth разрешал вход
        ws.userAgentString = ws.userAgentString
            .replace("; wv", "")
            .replace(Regex("""Version/\d+\.\d+\s*"""), "")

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(geminiWebView, true)

        geminiWebView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (newProgress in 1..99) {
                    geminiProgress.visibility = View.VISIBLE
                    geminiProgress.progress = newProgress
                } else {
                    geminiProgress.visibility = View.GONE
                }
            }
        }
        geminiWebView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                val scheme = uri.scheme?.lowercase() ?: return false
                if (scheme != "http" && scheme != "https") return true
                val host = uri.host?.lowercase() ?: return false
                val allowed = listOf(
                    "gemini.google.com", "accounts.google.com", "google.com",
                    "gstatic.com", "googleusercontent.com", "ogs.google.com", "myaccount.google.com"
                ).any { host == it || host.endsWith(".$it") }
                if (allowed) return false
                try { startActivity(Intent(Intent.ACTION_VIEW, uri)) } catch (_: Exception) {}
                return true
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                CookieManager.getInstance().flush()
                applyGeminiZoom(prefs.geminiZoom)
            }
        }

        // Крутилка масштаба текста в окне Gemini (60%..115%, шаг 5%, дефолт 85%)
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
            geminiLoaded = true
            geminiWebView.loadUrl(GEMINI_URL)
        }
        btnGemClose.setOnClickListener { toggleGeminiPanel(false) }
        btnGemWide.setOnClickListener {
            geminiWide = !geminiWide
            updateGeminiPanelSize()
        }

        // Перетаскивание окна Gemini за заголовок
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
                    val dx = ev.rawX - downRawX
                    val dy = ev.rawY - downRawY
                    val cw = canvasContainer.width.toFloat().coerceAtLeast(1f)
                    val ch = canvasContainer.height.toFloat().coerceAtLeast(1f)
                    val pw = geminiPanel.width.toFloat()
                    val ph = geminiPanel.height.toFloat()
                    val minTx = -(cw - pw - geminiPanel.left) + (geminiPanel.left - cw + pw)
                    val nextTx = (startTx + dx).coerceIn(-(geminiPanel.left - 12f), cw - geminiPanel.right - 12f)
                    val nextTy = (startTy + dy).coerceIn(-(geminiPanel.top - 12f), ch - geminiPanel.bottom - 12f)
                    geminiPanel.translationX = nextTx
                    geminiPanel.translationY = nextTy
                    true
                }
                else -> false
            }
        }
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

    private fun applyGeminiZoom(pct: Int) {
        val clamped = pct.coerceIn(60, 115)
        prefs.geminiZoom = clamped
        tvGemZoom.text = "$clamped%"
        val p = ((clamped - 60) / 5).coerceIn(0, 11)
        if (sbGemZoom.progress != p) sbGemZoom.progress = p
        geminiWebView.settings.textZoom = clamped
        val z = clamped / 100.0
        geminiWebView.evaluateJavascript(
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
            if (!geminiLoaded) {
                geminiLoaded = true
                geminiWebView.loadUrl(GEMINI_URL)
            }
            updateGeminiPanelSize()
            geminiPanel.visibility = View.VISIBLE
            geminiPanel.bringToFront()
        } else {
            geminiPanel.visibility = View.GONE
        }
        updateGeminiToggleStyle()
    }

    private fun updateGeminiToggleStyle() {
        val open = geminiPanel.visibility == View.VISIBLE
        val dark = prefs.darkMode
        val winter = prefs.winterMode
        val activeBg = when {
            winter && dark -> Color.parseColor("#F5F5F5")
            winter && !dark -> Color.parseColor("#18181B")
            dark -> Color.parseColor("#3B82F6")
            else -> Color.parseColor("#2563EB")
        }
        val activeFg = if (winter && dark) Color.parseColor("#09090B") else Color.WHITE
        val idleBg = when {
            winter && dark -> Color.parseColor("#181818")
            winter && !dark -> Color.parseColor("#F4F4F5")
            dark -> Color.parseColor("#2B2D35")
            else -> Color.parseColor("#E5E7EB")
        }
        val idleFg = when {
            winter && dark -> Color.parseColor("#F5F5F5")
            winter && !dark -> Color.parseColor("#18181B")
            dark -> Color.parseColor("#E5E7EB")
            else -> Color.parseColor("#111827")
        }
        btnGemini.backgroundTintList = ColorStateList.valueOf(if (open) activeBg else idleBg)
        btnGemini.setTextColor(if (open) activeFg else idleFg)
    }

    private fun captureTaskIntoGemini() {
        if (geminiShotBusy) return
        geminiShotBusy = true
        btnGemShot.alpha = 0.45f

        val findCropJs = """
            (function(){
              var vw = window.innerWidth || 1, vh = window.innerHeight || 1;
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
            } catch (_: Exception) {}

            // Ждём 1 кадр, чтобы скрытые виджеты и панель Gemini пропали с экрана
            webView.postDelayed({
                if (isDestroyed) return@postDelayed
                val loc = IntArray(2)
                inkHost.getLocationInWindow(loc)
                val fullW = inkHost.width.coerceAtLeast(1)
                val fullH = inkHost.height.coerceAtLeast(1)
                val cx = (nx * fullW).toInt().coerceIn(0, fullW - 1)
                val cy = (ny * fullH).toInt().coerceIn(0, fullH - 1)
                val cw = (nw * fullW).toInt().coerceIn(1, fullW - cx)
                val ch = (nh * fullH).toInt().coerceIn(1, fullH - cy)

                val srcRect = Rect(loc[0] + cx, loc[1] + cy, loc[0] + cx + cw, loc[1] + cy + ch)
                val bmp = Bitmap.createBitmap(cw, ch, Bitmap.Config.ARGB_8888)
                try {
                    PixelCopy.request(window, srcRect, bmp, { copyResult ->
                        webView.evaluateJavascript(restoreUiJs, null)
                        geminiPanel.visibility = if (wasGemVisible) View.VISIBLE else View.GONE
                        if (copyResult != PixelCopy.SUCCESS) {
                            bmp.recycle()
                            finishGemShot(false)
                            return@request
                        }
                        executor.execute {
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
                                    if (!isDestroyed) attachBase64PngToGemini(b64)
                                }
                            } catch (_: Throwable) {
                                try { bmp.recycle() } catch (_: Throwable) {}
                                runOnUiThread { if (!isDestroyed) finishGemShot(false) }
                            }
                        }
                    }, Handler(Looper.getMainLooper()))
                } catch (_: Throwable) {
                    webView.evaluateJavascript(restoreUiJs, null)
                    geminiPanel.visibility = if (wasGemVisible) View.VISIBLE else View.GONE
                    try { bmp.recycle() } catch (_: Throwable) {}
                    finishGemShot(false)
                }
            }, 60L)
        }
    }

    private fun attachBase64PngToGemini(b64: String) {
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
        geminiWebView.evaluateJavascript(js) { res ->
            val ok = res != null && (res.contains("paste") || res.contains("input"))
            finishGemShot(ok)
        }
    }

    private fun finishGemShot(ok: Boolean) {
        geminiShotBusy = false
        btnGemShot.alpha = 1f
        btnGemShot.text = if (ok) "✓" else "!"
        btnGemShot.postDelayed({
            if (!isDestroyed) btnGemShot.text = "📷"
        }, 1200L)
    }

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
                AlertDialog.Builder(this)
                    .setTitle("Ошибка перевода")
                    .setMessage(lastError)
                    .setPositiveButton("OK", null)
                    .setNeutralButton("Настройки") { _, _ -> showSettingsDialog() }
                    .show()
            }
        }
        btnGemini.setOnClickListener {
            toggleGeminiPanel()
        }
        btnScale.setOnClickListener {
            showScalePopup()
        }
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
        btnSettings.setOnClickListener {
            showSettingsDialog()
        }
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

    private fun applyChromeTheme(dark: Boolean) {
        val winter = prefs.winterMode
        val bg = when {
            winter && dark -> Color.parseColor("#000000")
            winter && !dark -> Color.parseColor("#FCFCFC")
            dark -> Color.parseColor("#1A1A1A")
            else -> Color.parseColor("#F3F4F6")
        }
        val fg = when {
            winter && dark -> Color.parseColor("#F5F5F5")
            winter && !dark -> Color.parseColor("#18181B")
            dark -> Color.parseColor("#E5E7EB")
            else -> Color.parseColor("#111827")
        }
        val muted = when {
            winter && dark -> Color.parseColor("#A3A3A3")
            winter && !dark -> Color.parseColor("#71717A")
            dark -> Color.parseColor("#9CA3AF")
            else -> Color.parseColor("#4B5563")
        }
        val div = when {
            winter && dark -> Color.parseColor("#1F1F1F")
            winter && !dark -> Color.parseColor("#E4E4E7")
            dark -> Color.parseColor("#2B2B2B")
            else -> Color.parseColor("#E5E7EB")
        }
        val accent = when {
            winter && dark -> Color.parseColor("#38BDF8")
            winter && !dark -> Color.parseColor("#2563EB")
            dark -> Color.parseColor("#FBBF24")
            else -> Color.parseColor("#374151")
        }
        val pillBg = when {
            winter && dark -> Color.parseColor("#181818")
            winter && !dark -> Color.parseColor("#F4F4F5")
            dark -> Color.parseColor("#2B2D35")
            else -> Color.parseColor("#E5E7EB")
        }

        rootLayout.setBackgroundColor(bg)
        topBar.setBackgroundColor(bg)
        divider.setBackgroundColor(div)
        webView.setBackgroundColor(bg)

        btnBack.setTextColor(fg)
        btnReload.setTextColor(fg)
        btnHome.setTextColor(fg)
        btnFullscreen.setTextColor(fg)
        btnSettings.setTextColor(fg)
        btnScale.setTextColor(fg)
        btnScale.backgroundTintList = ColorStateList.valueOf(pillBg)
        tvTitle.setTextColor(if (lastError.isNotBlank()) Color.parseColor("#F87171") else muted)

        btnDark.text = if (dark) "☀" else "☾"
        btnDark.setTextColor(accent)
        updateGeminiToggleStyle()

        // Стилизация рамки плавающего портала Gemini в унисон с темой
        val d = resources.displayMetrics.density
        val panelBg = GradientDrawable().apply {
            setColor(if (dark) Color.parseColor("#111111") else Color.parseColor("#FFFFFF"))
            cornerRadius = 16f * d
            setStroke((1.1f * d).toInt().coerceAtLeast(1), if (dark) Color.parseColor("#262626") else Color.parseColor("#E4E4E7"))
        }
        geminiPanel.background = panelBg
        geminiDivider.setBackgroundColor(div)
        tvGemTitle.setTextColor(accent)
        tvGemZoom.setTextColor(muted)
        btnGemShot.setTextColor(accent)
        btnGemWide.setTextColor(fg)
        btnGemReload.setTextColor(fg)
        btnGemClose.setTextColor(fg)
        sbGemZoom.thumbTintList = ColorStateList.valueOf(accent)
        sbGemZoom.progressTintList = ColorStateList.valueOf(accent)

        // Тема нативной математической панели ввода
        mathPadContainer.setBackgroundColor(if (dark) Color.parseColor("#0B0B0B") else Color.parseColor("#F4F4F5"))
        mathPadDivider.setBackgroundColor(div)
        rebuildMathPadKeys()

        window.statusBarColor = bg
        window.navigationBarColor = bg
        val ctrl = WindowInsetsControllerCompat(window, window.decorView)
        ctrl.isAppearanceLightStatusBars = !dark
        ctrl.isAppearanceLightNavigationBars = !dark
    }

    private fun updateTranslateButton() {
        val color = when {
            !translateEnabled -> Color.parseColor("#6B7280")
            lastError.isNotBlank() -> Color.parseColor("#B91C1C")
            inFlightCount > 0 -> Color.parseColor("#2563EB")
            else -> Color.parseColor("#15803D")
        }
        btnTranslate.backgroundTintList = ColorStateList.valueOf(color)
        btnTranslate.text = when {
            !translateEnabled -> "EN"
            inFlightCount > 0 -> "RU · $inFlightCount…"
            lastError.isNotBlank() -> "RU !"
            else -> "RU"
        }
        if (lastError.isNotBlank()) {
            tvTitle.text = "Ошибка: $lastError"
            tvTitle.setTextColor(Color.parseColor("#F87171"))
        } else {
            val muted = if (prefs.darkMode) Color.parseColor("#9CA3AF") else Color.parseColor("#4B5563")
            tvTitle.setTextColor(muted)
            val title = webView.title
            if (!title.isNullOrBlank()) tvTitle.text = title
        }
    }

    private fun readAsset(path: String): String {
        return assetCache.getOrPut(path) {
            assets.open(path).bufferedReader().use { it.readText() }
        }
    }

    private fun ensureKatexCssInlined(): String {
        katexCssInlined?.let { return it }
        val raw = readAsset("mat/katex/katex.min.css")
        val pattern = Regex("""url\(\s*["']?fonts/([A-Za-z0-9_-]+\.woff2)["']?\s*\)""")
        val inlined = pattern.replace(raw) { match ->
            val fileName = match.groupValues[1]
            try {
                val bytes = assets.open("mat/katex/fonts/$fileName").use { it.readBytes() }
                val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                """url("data:font/woff2;base64,$b64")"""
            } catch (_: Exception) {
                match.value
            }
        }
        katexCssInlined = inlined
        return inlined
    }

    private fun injectStyleJs(id: String, css: String): String {
        val quoted = JSONObject.quote(css)
        return """
            (function(){
              if (document.getElementById('$id')) return;
              var target = document.head || document.documentElement;
              if (!target) return;
              var s = document.createElement('style');
              s.id = '$id';
              s.textContent = $quoted;
              target.appendChild(s);
            })();
        """.trimIndent()
    }

    private fun injectDark(view: WebView) {
        val darkCss = readAsset("mat/dark.css")
        val winterCss = readAsset("mat/winter.css")
        val contentCss = readAsset("mat/content.css")
        val darkJs = readAsset("mat/dark.js")
        val darkVal = if (prefs.darkMode) "1" else "0"
        val themeName = prefs.currentThemeName()
        val script = buildString {
            append(injectStyleJs("mat-dark-css", darkCss))
            append("\n")
            append(injectStyleJs("mat-winter-css", winterCss))
            append("\n")
            append(injectStyleJs("mat-content-css", contentCss))
            append("\ntry { localStorage.setItem('mat-theme', '$themeName'); localStorage.setItem('mat-dark', '$darkVal'); } catch(e) {}\n")
            append("if (!window.__matDark) {\n")
            append(darkJs)
            append("\n} else if (window.__matDark.setTheme) { window.__matDark.setTheme('$themeName'); }\n")
        }
        view.evaluateJavascript(script, null)
    }

    private fun schedulePostNavigationSync() {
        webView.postDelayed({
            if (isDestroyed) return@postDelayed
            btnBack.alpha = if (webView.canGoBack()) 1.0f else 0.35f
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

        val dark = prefs.darkMode
        val density = resources.displayMetrics.density
        fun dp(v: Int): Int = (v * density + 0.5f).toInt()

        val bg = GradientDrawable().apply {
            setColor(if (dark) Color.parseColor("#22252D") else Color.parseColor("#FFFFFF"))
            cornerRadius = dp(14).toFloat()
            setStroke(dp(1), if (dark) Color.parseColor("#383C47") else Color.parseColor("#D1D5DB"))
        }
        val fg = if (dark) Color.parseColor("#F3F4F6") else Color.parseColor("#111827")
        val muted = if (dark) Color.parseColor("#9CA3AF") else Color.parseColor("#4B5563")

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = bg
            elevation = dp(10).toFloat()
            setPadding(dp(14), dp(10), dp(14), dp(10))
        }

        val headerRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val tvTitleLbl = TextView(this).apply {
            text = "Масштаб интерфейса"
            setTextColor(muted)
            textSize = 12f
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val tvVal = TextView(this).apply {
            text = "${prefs.pageScale}%"
            setTextColor(fg)
            textSize = 13f
            paint.isFakeBoldText = true
            setPadding(dp(8), 0, dp(8), 0)
        }
        val btnReset = TextView(this).apply {
            text = "100%"
            setTextColor(Color.parseColor("#60A5FA"))
            textSize = 12f
            setPadding(dp(8), dp(4), dp(4), dp(4))
        }
        headerRow.addView(tvTitleLbl)
        headerRow.addView(tvVal)
        headerRow.addView(btnReset)

        val ctrlRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(6), 0, 0)
        }
        val btnMinus = TextView(this).apply {
            text = "−"
            setTextColor(fg)
            textSize = 20f
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(dp(36), dp(36))
        }
        val sb = SeekBar(this).apply {
            max = 17 // 55%..140% in 5% steps
            progress = ((prefs.pageScale - 55) / 5).coerceIn(0, 17)
            layoutParams = LinearLayout.LayoutParams(dp(190), ViewGroup.LayoutParams.WRAP_CONTENT)
        }
        val btnPlus = TextView(this).apply {
            text = "+"
            setTextColor(fg)
            textSize = 19f
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(dp(36), dp(36))
        }

        fun setLiveScale(nextPct: Int) {
            val c = nextPct.coerceIn(55, 140)
            prefs.pageScale = c
            tvVal.text = "$c%"
            val p = ((c - 55) / 5).coerceIn(0, 17)
            if (sb.progress != p) sb.progress = p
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
            elevation = dp(12).toFloat()
            setOnDismissListener { scalePopup = null }
        }
        scalePopup = popup
        popup.showAsDropDown(btnScale, -dp(130), dp(6))
    }

    private fun injectSharedSuite(view: WebView, url: String?) {
        val isArxiv = isArxivUrl(url)
        val isMathAcademy = isMathAcademyUrl(url)

        // Chunk 1: Bridge + base CSS + page scale
        val chunk1 = buildString {
            append(readAsset("bridge.js"))
            append("\n")
            append(injectStyleJs("mat-content-css", readAsset("mat/content.css")))
            append("\n")
            append(injectStyleJs("mat-cheat-css", readAsset("mat/cheat.css")))
            append("\n")
            append(injectStyleJs("mat-calc-css", readAsset("mat/calc.css")))
            append("\n")
            append(injectStyleJs("mat-draw-css", readAsset("mat/draw.css")))
            append("\n")
            append("if (window.__matSetPageScale) { window.__matSetPageScale(${prefs.pageScale}, ${webViewDpWidth()}); }\n")
            append("if (window.__matMqSetSystemIme) { window.__matMqSetSystemIme(${prefs.mathPadSystemIme}); }\n")
        }
        view.evaluateJavascript(chunk1, null)

        // Chunk 2: Pre-inlined KaTeX CSS with Computer Modern WOFF2 fonts
        view.evaluateJavascript(injectStyleJs("mat-katex-css", ensureKatexCssInlined()), null)

        // Chunk 3: KaTeX JS runtime
        view.evaluateJavascript("if (!window.katex) {\n${readAsset("mat/katex.min.js")}\n}", null)

        // Chunk 4: Translator + colors + Winter Glacier Frost engine (snow, animated forest, dynamic sync)
        val chunk4 = buildString {
            if (isArxiv) {
                append("if (!window.MAT_ARXIV_CATS) {\n")
                append(readAsset("mat/arxiv-cats.js"))
                append("\n}\n")
            }
            append(readAsset("mat/colors.js"))
            append("\n")
            if (isMathAcademy) {
                append(readAsset("mat/winter.js"))
                append("\n")
            }
            append(readAsset("mat/content.js"))
            append("\n")
        }
        view.evaluateJavascript(chunk4, null)

        // Chunk 5: Cheat sheet & XP pill (MathAcademy only)
        if (isMathAcademy) {
            val chunk5 = buildString {
                append(readAsset("mat/cheat.js"))
                append("\n")
                append("if (window.__matCheat && window.__matCheat.syncXpFromNative) { ")
                append("window.__matCheat.syncXpFromNative(${prefs.xpCount}, ${prefs.xpGoal}); }\n")
            }
            view.evaluateJavascript(chunk5, null)
        }

        // Chunk 6: Calculator + drawing overlay + hybrid native stylus sync (always re-sync even on BFCache restore!)
        val chunk6 = buildString {
            append(readAsset("mat/calc.js"))
            append("\n")
            append(readAsset("mat/draw.js"))
            append("\n")
            append("if (window.__matDraw && window.__matDraw.syncNative) { window.__matDraw.syncNative(); }\n")
            append("setTimeout(function(){ window.__matPushState && window.__matPushState(); window.__matDraw && window.__matDraw.syncNative && window.__matDraw.syncNative(); }, 180);\n")
        }
        view.evaluateJavascript(chunk6, null)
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
        val view = LayoutInflater.from(this).inflate(R.layout.dialog_settings, null)
        val cbAuto = view.findViewById<CheckBox>(R.id.cbAutoTranslate)
        val cbWinter = view.findViewById<CheckBox>(R.id.cbWinterTheme)
        val cbFrontBuffer = view.findViewById<CheckBox>(R.id.cbFrontBufferInk)
        val cbStylusOnly = view.findViewById<CheckBox>(R.id.cbStylusOnly)
        val tvPageScale = view.findViewById<TextView>(R.id.tvPageScaleLabel)
        val sbPageScale = view.findViewById<SeekBar>(R.id.sbPageScale)
        val tvZoom = view.findViewById<TextView>(R.id.tvZoomLabel)
        val sbZoom = view.findViewById<SeekBar>(R.id.sbZoom)
        val etDsKey = view.findViewById<EditText>(R.id.etDeepseekKey)
        val etDsModel = view.findViewById<EditText>(R.id.etDeepseekModel)
        val tvCache = view.findViewById<TextView>(R.id.tvCacheCount)
        val btnClear = view.findViewById<Button>(R.id.btnClearCache)

        cbAuto.isChecked = prefs.autoTranslate
        cbWinter.isChecked = prefs.winterMode
        cbFrontBuffer.isChecked = prefs.frontBufferInk
        cbStylusOnly.isChecked = prefs.stylusOnlyMode

        // Interface scale: 55%..140% in 5% steps (17 steps)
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

        // Zoom range: 70%..160% in 5% steps (18 steps)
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
        else if (prefs.deepseekKey.isNotBlank()) etDsKey.hint = "Встроенный ключ активен (введите свой для замены)"

        etDsModel.setText(prefs.deepseekModel)

        tvCache.text = "Кэш: …"
        executor.execute {
            val count = cacheDb.count()
            runOnUiThread { if (!isDestroyed) tvCache.text = "Кэш: $count фрагментов" }
        }
        btnClear.setOnClickListener {
            executor.execute {
                cacheDb.clear()
                runOnUiThread {
                    if (!isDestroyed) {
                        tvCache.text = "Кэш: 0 фрагментов"
                        Toast.makeText(this, "Кэш переводов очищен", Toast.LENGTH_SHORT).show()
                    }
                }
            }
        }

        AlertDialog.Builder(this)
            .setTitle("Настройки MathAcademy")
            .setView(view)
            .setPositiveButton("Сохранить") { _, _ ->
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
            }
            .setNegativeButton("Отмена") { _, _ ->
                applyPageScale(prefs.pageScale)
                webView.settings.textZoom = prefs.textZoom
            }
            .show()
    }

    private fun isMathAcademyUrl(url: String?): Boolean {
        val host = Uri.parse(url ?: return false).host?.lowercase() ?: return false
        return host == "mathacademy.com" || host.endsWith(".mathacademy.com")
    }

    private fun isArxivUrl(url: String?): Boolean {
        val host = Uri.parse(url ?: return false).host?.lowercase() ?: return false
        return host == "arxiv.org" || host.endsWith(".arxiv.org")
    }

    private fun isSupportedUrl(url: String?): Boolean = isMathAcademyUrl(url) || isArxivUrl(url)

    private fun isInAppHost(host: String): Boolean {
        if (host == "mathacademy.com" || host.endsWith(".mathacademy.com")) return true
        if (host == "arxiv.org" || host.endsWith(".arxiv.org")) return true
        val authHosts = listOf(
            "accounts.google.com",
            "accounts.youtube.com",
            "appleid.apple.com",
            "stripe.com",
            "hcaptcha.com",
            "cloudflare.com",
            "recaptcha.net",
            "gstatic.com",
        )
        return authHosts.any { host == it || host.endsWith(".$it") }
    }

    private inner class NativeBridge {
        @JavascriptInterface
        fun postMessage(id: Int, msgJson: String) {
            executor.execute {
                val reply: JSONObject = try {
                    handleBridgeMessage(JSONObject(msgJson))
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("error", e.message ?: e.toString())
                }
                val encoded = JSONObject.quote(reply.toString())
                runOnUiThread {
                    if (!isDestroyed) {
                        webView.evaluateJavascript("window.__matResolve($id, $encoded);", null)
                    }
                }
            }
        }

        @JavascriptInterface
        fun onState(stateJson: String) {
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                try {
                    applyPageState(JSONObject(stateJson))
                } catch (_: Exception) {
                }
            }
        }

        @JavascriptInterface
        fun onDrawState(stateJson: String) {
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                try {
                    inkHost.updateDrawState(JSONObject(stateJson))
                } catch (_: Exception) {
                }
            }
        }

        @JavascriptInterface
        fun onViewportMetrics(metricsJson: String) {
            try {
                inkHost.updateViewportMetrics(JSONObject(metricsJson))
            } catch (_: Exception) {
            }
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
        fun onMathInputFocus(focused: Boolean, isMathQuill: Boolean) {
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                setMathPadVisible(focused, isMathQuill)
            }
        }
    }

    private data class MathKeySpec(
        val label: String,
        val kind: String,
        val value: String,
        val weight: Float = 1f,
        val style: Int = 0, // 0=normal, 1=subtle/op, 2=accent(Tab), 3=cta(Enter), 4=toggleActive
        val repeatable: Boolean = false
    )

    private fun setMathPadVisible(visible: Boolean, isMathQuill: Boolean) {
        val wasVisible = mathPadVisible
        val wasMq = mathPadIsMq
        mathPadVisible = visible
        mathPadIsMq = isMathQuill
        if (!visible) {
            mathPadContainer.visibility = View.GONE
        } else {
            if (wasMq != isMathQuill) rebuildMathPadKeys()
            mathPadRow2.visibility = if (!mathPadSystemIme && isMathQuill) View.VISIBLE else View.GONE
            mathPadContainer.visibility = View.VISIBLE
            if (!mathPadSystemIme && isMathQuill) {
                hideSoftKeyboard()
            }
        }
        if (wasVisible != visible) {
            webView.postDelayed({
                if (!isDestroyed) {
                    webView.evaluateJavascript(
                        "window.__matDraw && window.__matDraw.pushMetrics && window.__matDraw.pushMetrics();",
                        null
                    )
                }
            }, 80L)
        }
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
                rebuildMathPadKeys()
                mathPadRow2.visibility = if (!mathPadSystemIme && mathPadIsMq) View.VISIBLE else View.GONE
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

    @SuppressLint("ClickableViewAccessibility")
    private fun rebuildMathPadKeys() {
        val d = resources.displayMetrics.density
        fun dp(v: Float): Int = (v * d + 0.5f).toInt()
        val dark = prefs.darkMode

        val bgNormal = if (dark) Color.parseColor("#1C1C1F") else Color.parseColor("#FFFFFF")
        val bdNormal = if (dark) Color.parseColor("#2C2C30") else Color.parseColor("#D4D4D8")
        val fgNormal = if (dark) Color.parseColor("#F5F5F5") else Color.parseColor("#18181B")

        val bgSubtle = if (dark) Color.parseColor("#141416") else Color.parseColor("#FAFAFA")
        val bdSubtle = if (dark) Color.parseColor("#262629") else Color.parseColor("#E4E4E7")
        val fgSubtle = if (dark) Color.parseColor("#E4E4E7") else Color.parseColor("#27272A")

        val bgAccent = if (dark) Color.parseColor("#0D2538") else Color.parseColor("#EFF6FF")
        val bdAccent = if (dark) Color.parseColor("#38BDF8") else Color.parseColor("#2563EB")
        val fgAccent = if (dark) Color.parseColor("#7DD3FC") else Color.parseColor("#1D4ED8")

        val bgCta = if (dark) Color.parseColor("#F5F5F5") else Color.parseColor("#18181B")
        val bdCta = bgCta
        val fgCta = if (dark) Color.parseColor("#09090B") else Color.parseColor("#FFFFFF")

        val row1Keys = buildList {
            add(MathKeySpec("⇥ Tab", "key", "Tab", weight = 1.75f, style = 2))
            add(MathKeySpec("←", "key", "Left", weight = 1.0f, style = 1, repeatable = true))
            add(MathKeySpec("→", "key", "Right", weight = 1.0f, style = 1, repeatable = true))
            add(MathKeySpec("↑", "key", "Up", weight = 0.9f, style = 1))
            add(MathKeySpec("↓", "key", "Down", weight = 0.9f, style = 1))
            add(MathKeySpec("a/b", "typed", "/", weight = 1.15f, style = 1))
            add(MathKeySpec("√", "cmd", "\\sqrt", weight = 1.0f, style = 1))
            add(MathKeySpec("xⁿ", "cmd", "^", weight = 1.0f, style = 1))
            add(MathKeySpec("xₙ", "cmd", "_", weight = 1.0f, style = 1))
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
                        if (mathPadSystemIme) "123" else "⌨",
                        "toggle_ime",
                        "",
                        weight = 1.15f,
                        style = if (mathPadSystemIme) 2 else 1
                    )
                )
            }
            add(MathKeySpec("⌄", "blur", "", weight = 0.9f, style = 1))
        }

        val row2Keys = if (!mathPadFxPage) {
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

        fun populateRow(row: LinearLayout, keys: List<MathKeySpec>, textSp: Float) {
            row.removeAllViews()
            val gap = dp(2.5f)
            val rad = dp(8f).toFloat()
            val strokePx = dp(1f).coerceAtLeast(1)

            for (spec in keys) {
                val (bgC, bdC, fgC) = when (spec.style) {
                    2 -> Triple(bgAccent, bdAccent, fgAccent)
                    3 -> Triple(bgCta, bdCta, fgCta)
                    1 -> Triple(bgSubtle, bdSubtle, fgSubtle)
                    else -> Triple(bgNormal, bdNormal, fgNormal)
                }
                val btn = TextView(this).apply {
                    text = spec.label
                    textSize = if (spec.label.length >= 4) textSp - 1.5f else textSp
                    setTextColor(fgC)
                    gravity = Gravity.CENTER
                    includeFontPadding = false
                    maxLines = 1
                    isFocusable = false
                    isFocusableInTouchMode = false
                    if (spec.style == 2 || spec.style == 3 || spec.label.length == 1 && spec.label[0].isDigit()) {
                        typeface = Typeface.DEFAULT_BOLD
                    }
                    background = GradientDrawable().apply {
                        setColor(bgC)
                        cornerRadius = rad
                        setStroke(strokePx, bdC)
                    }
                    layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, spec.weight).apply {
                        setMargins(gap, 0, gap, 0)
                    }
                }

                var repeatRun: Runnable? = null
                btn.setOnTouchListener { v, ev ->
                    when (ev.actionMasked) {
                        MotionEvent.ACTION_DOWN -> {
                            v.alpha = 0.58f
                            v.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
                            sendMathAction(spec.kind, spec.value)
                            if (spec.repeatable) {
                                val r = object : Runnable {
                                    override fun run() {
                                        if (!isDestroyed && v.alpha < 0.9f) {
                                            sendMathAction(spec.kind, spec.value)
                                            mainHandler.postDelayed(this, 65L)
                                        }
                                    }
                                }
                                repeatRun = r
                                mainHandler.postDelayed(r, 340L)
                            }
                            true
                        }
                        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                            v.alpha = 1f
                            repeatRun?.let { mainHandler.removeCallbacks(it) }
                            repeatRun = null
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
        mathPadRow2.visibility = if (!mathPadSystemIme && mathPadIsMq) View.VISIBLE else View.GONE
    }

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
        scalePopup?.dismiss()
        scalePopup = null
        unregisterPenReceiver()
        executor.shutdownNow()
        geminiWebView.destroy()
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        private const val HUAWEI_PEN_DOUBLE_TAP = "com.huawei.stylus.action.BUTTON_DOUBLE_PRESSED"
        private const val GEMINI_URL = "https://gemini.google.com/app"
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
