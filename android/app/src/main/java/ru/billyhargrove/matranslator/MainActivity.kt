package ru.billyhargrove.matranslator

import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Base64
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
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
import android.widget.LinearLayout
import android.widget.PopupWindow
import android.widget.ProgressBar
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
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
    private lateinit var btnScale: TextView
    private lateinit var btnTranslate: TextView
    private lateinit var btnDark: TextView
    private lateinit var btnFullscreen: TextView
    private lateinit var btnExitFullscreen: TextView
    private lateinit var btnSettings: TextView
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
        btnScale = findViewById(R.id.btnScale)
        btnTranslate = findViewById(R.id.btnTranslate)
        btnDark = findViewById(R.id.btnDark)
        btnFullscreen = findViewById(R.id.btnFullscreen)
        btnExitFullscreen = findViewById(R.id.btnExitFullscreen)
        btnSettings = findViewById(R.id.btnSettings)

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
        setupToolbar()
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
            val darkJs = readAsset("mat/dark.js")
            val bridgeJs = readAsset("bridge.js")
            val dpW = webViewDpWidth()
            val initScale = prefs.pageScale
            val script = buildString {
                append(bridgeJs)
                append("\n")
                append(injectStyleJs("mat-dark-css", darkCss))
                append("\nif (!window.__matDark) {\n")
                append(darkJs)
                append("\n}\n")
                append("if (window.__matSetPageScale) { window.__matSetPageScale($initScale, $dpW); }\n")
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
        val bg = if (dark) Color.parseColor("#1A1A1A") else Color.parseColor("#F3F4F6")
        val fg = if (dark) Color.parseColor("#E5E7EB") else Color.parseColor("#111827")
        val muted = if (dark) Color.parseColor("#9CA3AF") else Color.parseColor("#4B5563")
        val div = if (dark) Color.parseColor("#2B2B2B") else Color.parseColor("#E5E7EB")

        rootLayout.setBackgroundColor(bg)
        topBar.setBackgroundColor(bg)
        divider.setBackgroundColor(div)
        webView.setBackgroundColor(if (dark) Color.parseColor("#1A1A1A") else Color.WHITE)

        btnBack.setTextColor(fg)
        btnReload.setTextColor(fg)
        btnHome.setTextColor(fg)
        btnFullscreen.setTextColor(fg)
        btnSettings.setTextColor(fg)
        btnScale.setTextColor(fg)
        btnScale.backgroundTintList = ColorStateList.valueOf(
            if (dark) Color.parseColor("#2B2D35") else Color.parseColor("#E5E7EB")
        )
        tvTitle.setTextColor(if (lastError.isNotBlank()) Color.parseColor("#F87171") else muted)

        btnDark.text = if (dark) "☀" else "☾"
        btnDark.setTextColor(if (dark) Color.parseColor("#FBBF24") else Color.parseColor("#374151"))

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
        val darkJs = readAsset("mat/dark.js")
        val darkVal = if (prefs.darkMode) "1" else "0"
        val script = buildString {
            append(injectStyleJs("mat-dark-css", darkCss))
            append("\ntry { localStorage.setItem('mat-dark', '$darkVal'); } catch(e) {}\n")
            append("if (!window.__matDark) {\n")
            append(darkJs)
            append("\n} else if (window.__matDark.set) { window.__matDark.set(${prefs.darkMode}); }\n")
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
            append(injectStyleJs("mat-draw-css", readAsset("mat/draw.css")))
            append("\n")
            append("if (window.__matSetPageScale) { window.__matSetPageScale(${prefs.pageScale}, ${webViewDpWidth()}); }\n")
        }
        view.evaluateJavascript(chunk1, null)

        // Chunk 2: Pre-inlined KaTeX CSS with Computer Modern WOFF2 fonts
        view.evaluateJavascript(injectStyleJs("mat-katex-css", ensureKatexCssInlined()), null)

        // Chunk 3: KaTeX JS runtime
        view.evaluateJavascript("if (!window.katex) {\n${readAsset("mat/katex.min.js")}\n}", null)

        // Chunk 4: Translator + colors
        val chunk4 = buildString {
            if (isArxiv) {
                append("if (!window.MAT_ARXIV_CATS) {\n")
                append(readAsset("mat/arxiv-cats.js"))
                append("\n}\n")
            }
            append(readAsset("mat/colors.js"))
            append("\n")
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

        // Chunk 6: Drawing overlay + hybrid native stylus sync (always re-sync even on BFCache restore!)
        val chunk6 = buildString {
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
        val rgProvider = view.findViewById<RadioGroup>(R.id.rgProvider)
        val rbDeepSeek = view.findViewById<RadioButton>(R.id.rbDeepSeek)
        val rbAnthropic = view.findViewById<RadioButton>(R.id.rbAnthropic)
        val cbAuto = view.findViewById<CheckBox>(R.id.cbAutoTranslate)
        val cbFrontBuffer = view.findViewById<CheckBox>(R.id.cbFrontBufferInk)
        val cbStylusOnly = view.findViewById<CheckBox>(R.id.cbStylusOnly)
        val tvPageScale = view.findViewById<TextView>(R.id.tvPageScaleLabel)
        val sbPageScale = view.findViewById<SeekBar>(R.id.sbPageScale)
        val tvZoom = view.findViewById<TextView>(R.id.tvZoomLabel)
        val sbZoom = view.findViewById<SeekBar>(R.id.sbZoom)
        val etDsKey = view.findViewById<EditText>(R.id.etDeepseekKey)
        val etDsModel = view.findViewById<EditText>(R.id.etDeepseekModel)
        val etAntKey = view.findViewById<EditText>(R.id.etAnthropicKey)
        val etAntModel = view.findViewById<EditText>(R.id.etAnthropicModel)
        val tvCache = view.findViewById<TextView>(R.id.tvCacheCount)
        val btnClear = view.findViewById<Button>(R.id.btnClearCache)

        if (prefs.provider == "anthropic") rbAnthropic.isChecked = true else rbDeepSeek.isChecked = true
        cbAuto.isChecked = prefs.autoTranslate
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

        if (prefs.hasCustomAnthropicKey()) etAntKey.setText(prefs.anthropicKey)
        else if (prefs.anthropicKey.isNotBlank()) etAntKey.hint = "Встроенный ключ активен (введите свой для замены)"

        etAntModel.setText(prefs.anthropicModel)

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

        val oldProvider = prefs.provider

        AlertDialog.Builder(this)
            .setTitle("Настройки MathAcademy")
            .setView(view)
            .setPositiveButton("Сохранить") { _, _ ->
                val newProvider = if (rgProvider.checkedRadioButtonId == R.id.rbAnthropic) "anthropic" else "deepseek"
                prefs.provider = newProvider
                prefs.autoTranslate = cbAuto.isChecked
                prefs.frontBufferInk = cbFrontBuffer.isChecked
                prefs.stylusOnlyMode = cbStylusOnly.isChecked
                inkOverlay.setFrontBufferEnabled(prefs.frontBufferInk)
                inkHost.stylusOnlyMode = prefs.stylusOnlyMode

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

                val antKeyInput = etAntKey.text.toString().trim()
                if (antKeyInput.isNotEmpty() || prefs.hasCustomAnthropicKey()) {
                    prefs.anthropicKey = antKeyInput
                }
                prefs.anthropicModel = etAntModel.text.toString().trim().ifEmpty { "claude-opus-5-5" }

                if (newProvider != oldProvider && isSupportedUrl(webView.url)) {
                    dispatchToPage(JSONObject().put("type", "setProvider").put("provider", newProvider))
                }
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
    }

    private fun handleBridgeMessage(msg: JSONObject): JSONObject {
        return when (msg.optString("type")) {
            "translate" -> {
                val arr = msg.optJSONArray("sources") ?: JSONArray()
                val sources = List(arr.length()) { arr.optString(it) }
                val res = engine.translate(sources)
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
                    .put("provider", prefs.provider)
                    .put("targetLang", prefs.targetLang)
                    .put("autoTranslate", prefs.autoTranslate)
            }
            "setProvider" -> {
                val p = msg.optString("provider", "deepseek")
                if (p == "deepseek" || p == "anthropic") prefs.provider = p
                JSONObject().put("ok", true)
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
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        private const val HUAWEI_PEN_DOUBLE_TAP = "com.huawei.stylus.action.BUTTON_DOUBLE_PRESSED"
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
