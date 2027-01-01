package ru.billyhargrove.matranslator

import android.annotation.SuppressLint
import android.app.Dialog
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
import android.graphics.drawable.LayerDrawable
import android.graphics.drawable.RippleDrawable
import android.graphics.drawable.StateListDrawable
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.SystemClock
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
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.Window
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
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
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDialog
import androidx.appcompat.view.ContextThemeWrapper
import androidx.appcompat.widget.SwitchCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicLong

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
        val chipActiveRipple: Int,
        val dotOk: Int,
        val dotBusy: Int,
        val dotErr: Int,
        val dotOff: Int,
        val trackBg: Int,
        val switchOffThumb: Int,
        val ripple: Int
    )

    private lateinit var prefs: Prefs
    private lateinit var cacheDb: TranslationCacheDb
    private lateinit var engine: TranslationEngine
    private lateinit var assetDiskCache: StaticAssetDiskCache
    private lateinit var assetInterceptor: WebAssetCacheInterceptor
    private lateinit var inkDraftStore: InkDraftStore
    private lateinit var bridgeTokenBytes: ByteArray

    private val cacheExecutor = Executors.newFixedThreadPool(2) { r ->
        Thread(r, "mat-cache-read").apply { isDaemon = true }
    }
    private val fastExecutor = Executors.newFixedThreadPool(4) { r ->
        Thread(r, "mat-fast").apply { isDaemon = true }
    }
    private val netExecutor = Executors.newFixedThreadPool(12) { r ->
        Thread(r, "mat-net").apply { isDaemon = true }
    }

    @Volatile private var activityDestroyed = false
    @Volatile private var mainFrameUrl: String? = null
    @Volatile private var cachedWebViewWidthPx = 0
    @Volatile private var mathPadSystemIme = false
    private val pageNavGen = AtomicLong(0L)
    private var docStartInstalled = false
    private var lastDocStartNavGen = -1L
    private var docStartPendingGen = -1L
    private var stripeCheckoutFlow = false

    private var rendererCrashCount = 0
    private var rendererCrashWindowStart = 0L
    @Volatile private var mainWebViewDead = false
    private var savedWebViewIdx = 0
    private var savedWebViewLp: ViewGroup.LayoutParams? = null
    private var pendingDeferredReloadUrl: String? = null
    private var manualRecoveryUrl: String? = null
    private var pendingManualRecoveryToast = false
    private var lastUserNavGestureAt = 0L
    private var lastGeminiNavGestureAt = 0L
    private var geminiCrashCount = 0
    private var geminiCrashWindowStart = 0L
    private var pendingGeminiReload = false
    private val pendingDestroyPopups = LinkedHashSet<WebView>()
    private var settingsResizeCallback: (() -> Unit)? = null
    private var imeToggleSeq = 0L

    private lateinit var rootLayout: View
    private lateinit var topBar: View
    private lateinit var navCluster: LinearLayout
    private lateinit var navSep1: View
    private lateinit var navSep2: View
    private lateinit var divider: View
    private lateinit var progressBar: ProgressBar
    private lateinit var inkHost: InkHostLayout
    private lateinit var inkOverlay: NativeInkOverlayView
    @Volatile private lateinit var webView: MathWebView
    private lateinit var btnBack: ImageButton
    private lateinit var btnReload: ImageButton
    private lateinit var btnHome: ImageButton
    private lateinit var tvTitle: TextView
    private lateinit var btnNetStatus: LinearLayout
    private lateinit var viewNetDot: View
    private lateinit var tvNetLabel: TextView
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
    private lateinit var netErrorOverlay: FrameLayout
    private lateinit var netErrorCard: LinearLayout
    private lateinit var tvNetErrorTitle: TextView
    private lateinit var tvNetErrorDetail: TextView
    private lateinit var btnNetErrorBack: TextView
    private lateinit var btnNetErrorRetry: TextView

    @Volatile private var networkOnline = true
    @Volatile private var networkHasVpn = false
    @Volatile private var networkIsCellular = false
    private var connectivityManager: ConnectivityManager? = null
    private var networkCallbackRegistered = false
    private var failedMainFrameUrl: String? = null
    private var mainErrorRetryAttempt = 0
    private var mainErrorRetryRunnable: Runnable? = null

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
    private var lastMathPadBucket = -1
    private var lastMathPadHeight = 0

    private var geminiPanelOpen = false
    private var geminiLoaded = false
    private var geminiWide = false
    private var geminiShotBusy = false
    private var geminiShotFeedbackActive = false
    private var geminiShotGen = 0L
    private var geminiShotWatchdog: Runnable? = null
    private var geminiShotRestoreOverlays: (() -> Unit)? = null
    private var gemShotResetRunnable: Runnable? = null
    private var scalePopup: PopupWindow? = null
    private var activeDialog: Dialog? = null
    private var lastCanvasW = 0
    private var lastCanvasH = 0
    private var lastTopBarW = 0

    @Volatile private var translateEnabled = true
    @Volatile private var inFlightCount = 0
    @Volatile private var lastError = ""

    private var penReceiverRegistered = false
    private var lastDoubleTapAt = 0L

    private val webViewLayoutListener = View.OnLayoutChangeListener { _, left, _, right, _, _, _, _, _ ->
        if (mainWebViewDead) return@OnLayoutChangeListener
        val w = right - left
        if (w > 0 && w != cachedWebViewWidthPx) {
            cachedWebViewWidthPx = w
            if (isSupportedUrl(webView.url)) {
                applyPageScale(prefs.pageScale)
            }
            val newBucket = currentMathPadBucket()
            if (mathPadBuilt && newBucket != lastMathPadBucket) {
                rebuildMathPadKeys()
            }
        }
    }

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
            if (intent.action != HUAWEI_PEN_DOUBLE_TAP || !hasWindowFocus() || !inkHost.inkEnabledForPage) return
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
        val app = application as MatApplication
        prefs = app.prefs
        cacheDb = app.cacheDb
        engine = app.engine
        assetDiskCache = app.assetDiskCache
        assetInterceptor = app.assetInterceptor
        inkDraftStore = app.inkDraftStore
        bridgeTokenBytes = app.bridgeToken.toByteArray(Charsets.UTF_8)
        MatAssetStore.preloadAsync(this, app.bridgeToken)
        translateEnabled = prefs.autoTranslate

        safeExecute(fastExecutor) { cacheDb.warmUp(6000) }
        safeExecute(netExecutor) { engine.prewarm() }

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
        btnNetStatus = findViewById(R.id.btnNetStatus)
        viewNetDot = findViewById(R.id.viewNetDot)
        tvNetLabel = findViewById(R.id.tvNetLabel)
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
        netErrorOverlay = findViewById(R.id.netErrorOverlay)
        netErrorCard = findViewById(R.id.netErrorCard)
        tvNetErrorTitle = findViewById(R.id.tvNetErrorTitle)
        tvNetErrorDetail = findViewById(R.id.tvNetErrorDetail)
        btnNetErrorBack = findViewById(R.id.btnNetErrorBack)
        btnNetErrorRetry = findViewById(R.id.btnNetErrorRetry)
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
            settingsResizeCallback?.let { cb -> v.post { if (!activityDestroyed) cb() } }
            insets
        }

        inkHost.attach(webView, inkOverlay)
        inkHost.stylusOnlyMode = prefs.stylusOnlyMode
        inkOverlay.setFrontBufferEnabled(prefs.frontBufferInk)

        setupWebView()
        setupGeminiPanelChrome()
        setupToolbar()
        setupNetworkMonitoring()
        applyChromeTheme(prefs.darkMode)
        applyImmersiveMode(prefs.immersiveMode)
        applyResponsiveTopBar(resources.displayMetrics.widthPixels)
        btnScale.text = "${prefs.pageScale}%"
        updateTranslateButton()
        updateNetworkStatusIndicator()

        topBar.addOnLayoutChangeListener { _, left, _, right, _, _, _, _, _ ->
            val w = right - left
            if (w > 0 && w != lastTopBarW) {
                lastTopBarW = w
                topBar.post { if (!activityDestroyed) applyResponsiveTopBar(w) }
            }
        }

        // Track canvasContainer width + height (IME open/close, rotation, MathPad, fullscreen) for Gemini panel
        canvasContainer.addOnLayoutChangeListener { _, left, top, right, bottom, _, _, _, _ ->
            val cw = right - left
            val ch = bottom - top
            if (cw > 0 && ch > 0 && (cw != lastCanvasW || ch != lastCanvasH)) {
                lastCanvasW = cw
                lastCanvasH = ch
                if (geminiPanelOpen) {
                    canvasContainer.post { if (!activityDestroyed && geminiPanelOpen) updateGeminiPanelSize() }
                }
            }
        }
        // Clamp Gemini translation strictly POST-layout when actual left/top/right/bottom are committed
        geminiPanel.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
            if (geminiPanel.visibility == View.VISIBLE) {
                clampGeminiTranslation()
            }
        }

        // Sync WebView metrics & scroll active MathQuill field into view whenever keypad height changes
        mathPadContainer.addOnLayoutChangeListener { _, _, top, _, bottom, _, _, _, _ ->
            val h = bottom - top
            if (h != lastMathPadHeight) {
                lastMathPadHeight = h
                if (!mainWebViewDead && isSupportedUrl(webView.url)) {
                    mainHandler.post {
                        if (!activityDestroyed && !mainWebViewDead) {
                            webView.evaluateJavascript(
                                "window.__matDraw && window.__matDraw.pushMetrics && window.__matDraw.pushMetrics(true);" +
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
                        val pop = geminiPopupWebView
                        if (pop != null && pop.canGoBack()) pop.goBack()
                        else closeGeminiPopup()
                    }
                    mathPadVisible -> {
                        sendMathAction("blur", "")
                        setMathPadVisible(false, false, false)
                    }
                    geminiPanelOpen -> {
                        val gwv = geminiWebView
                        if (gwv != null && gwv.canGoBack()) gwv.goBack()
                        else toggleGeminiPanel(false)
                    }
                    prefs.immersiveMode -> {
                        prefs.immersiveMode = false
                        applyImmersiveMode(false)
                    }
                    !mainWebViewDead && webView.canGoBack() -> {
                        setMathPadVisible(false, false, false)
                        inkHost.clearOverlayForRouteChange()
                        webView.goBack()
                        schedulePostNavigationSync()
                    }
                    else -> moveTaskToBack(true)
                }
            }
        })

        val launchedFromHistory = (intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
        val savedWebState = savedInstanceState?.getBundle("mat_webview_state")
        val savedUrl = savedInstanceState?.getString("mat_last_url")?.takeIf { isSupportedUrl(it) }
        val restored = if (savedWebState != null) {
            runCatching { webView.restoreState(savedWebState) != null }.getOrDefault(false)
        } else false

        if (restored) {
            mainFrameUrl = savedUrl ?: runCatching { webView.url }.getOrNull() ?: prefs.lastUrl
        } else {
            // Restrict external-intent startUrl strictly to supported HTTPS MathAcademy/arXiv URLs
            val intentUrl = if (launchedFromHistory) null else intent?.dataString?.takeIf { isSupportedUrl(it) }
            val startUrl = savedUrl
                ?: intentUrl
                ?: prefs.lastUrl.takeIf { isSupportedUrl(it) }
                ?: Prefs.HOME_URL
            mainFrameUrl = startUrl
            webView.loadUrl(startUrl)
        }
        if (savedInstanceState != null) {
            geminiWide = savedInstanceState.getBoolean("mat_gemini_wide", false)
            // Do NOT auto-restore mat_gemini_open on cold/config restore so hidden Gemini never drains LTE!
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (!mainWebViewDead) {
            val webBundle = Bundle()
            runCatching { webView.saveState(webBundle) }
            outState.putBundle("mat_webview_state", webBundle)
            val cur = runCatching { webView.url }.getOrNull() ?: mainFrameUrl
            if (isSupportedUrl(cur)) {
                outState.putString("mat_last_url", cur)
                if (cur != null) prefs.lastUrl = cur
            }
        } else if (isSupportedUrl(mainFrameUrl)) {
            outState.putString("mat_last_url", mainFrameUrl)
        }
        outState.putBoolean("mat_gemini_open", geminiPanelOpen)
        outState.putBoolean("mat_gemini_wide", geminiWide)
    }

    @Suppress("DEPRECATION")
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= TRIM_MEMORY_RUNNING_LOW) {
            assetDiskCache.trimMemory()
        }
        if (!geminiPanelOpen && geminiWebView != null && level >= TRIM_MEMORY_UI_HIDDEN) {
            destroyGeminiWebView()
        }
    }

    @Suppress("DEPRECATION")
    override fun onLowMemory() {
        super.onLowMemory()
        assetDiskCache.trimMemory()
        if (!geminiPanelOpen && geminiWebView != null) {
            destroyGeminiWebView()
        }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        requestMaxRefreshRate()
    }

    override fun onResume() {
        super.onResume()
        requestMaxRefreshRate()
        pendingDeferredReloadUrl?.let { url ->
            pendingDeferredReloadUrl = null
            if (mainWebViewDead) ensureLiveMainWebView()
            webView.onResume()
            webView.loadUrl(url)
        } ?: run {
            if (!mainWebViewDead) webView.onResume()
        }
        if (geminiPanelOpen) {
            geminiWebView?.onResume()
            geminiPopupWebView?.onResume()
        }
        if (pendingGeminiReload) {
            pendingGeminiReload = false
            if (geminiPanelOpen) {
                val fresh = ensureGeminiWebView()
                geminiLoaded = true
                fresh.loadUrl(GEMINI_URL)
            }
        }
        if (pendingManualRecoveryToast && manualRecoveryUrl != null) {
            pendingManualRecoveryToast = false
            Toast.makeText(this, "WebView перезапущен — нажмите Обновить", Toast.LENGTH_LONG).show()
        }
    }

    override fun onPause() {
        cancelKeyRepeat()
        if (geminiShotBusy) cancelInFlightGeminiShot()
        // Never call pauseTimers() — it is process-global and would freeze MathAcademy!
        geminiPopupWebView?.onPause()
        geminiWebView?.onPause()
        if (!mainWebViewDead) webView.onPause()
        super.onPause()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        requestMaxRefreshRate()
        if (geminiShotBusy) cancelInFlightGeminiShot()
        runCatching { scalePopup?.dismiss() }
        scalePopup = null
        lastTopBarW = 0
        lastCanvasW = 0
        lastCanvasH = 0
        cachedWebViewWidthPx = 0
        applyChromeTheme(prefs.darkMode)
        val bucket = currentMathPadBucket()
        if (mathPadBuilt && bucket != lastMathPadBucket) {
            rebuildMathPadKeys()
        }
        rootLayout.post {
            if (activityDestroyed) return@post
            applyResponsiveTopBar(topBar.width.takeIf { it > 0 } ?: resources.displayMetrics.widthPixels)
            if (geminiPanelOpen) updateGeminiPanelSize()
            if (!mainWebViewDead && isSupportedUrl(webView.url)) applyPageScale(prefs.pageScale)
            settingsResizeCallback?.invoke()
        }
    }

    private fun safeExecute(exec: ExecutorService, block: () -> Unit) {
        if (activityDestroyed || exec.isShutdown) return
        try {
            exec.execute(block)
        } catch (_: RejectedExecutionException) {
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
            cancelKeyRepeat()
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
        safeExecute(fastExecutor) {
            try { CookieManager.getInstance().flush() } catch (_: Throwable) {}
        }
    }

    private fun openExternalSafe(uri: Uri) {
        val scheme = uri.scheme?.lowercase() ?: return
        if (scheme != "https" && scheme != "http" && scheme != "mailto" && scheme != "tel") return
        try {
            val ext = Intent(Intent.ACTION_VIEW, uri).apply {
                addCategory(Intent.CATEGORY_BROWSABLE)
                component = null
                selector = null
            }
            startActivity(ext)
        } catch (_: Throwable) {
        }
    }

    // ==================== MAIN WEBVIEW ====================

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        configureMainWebView(webView)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureMainWebView(wv: MathWebView) {
        (application as MatApplication).ensureServiceWorkerClient()
        val ws = wv.settings
        ws.javaScriptEnabled = true
        ws.domStorageEnabled = true
        ws.loadWithOverviewMode = true
        ws.useWideViewPort = true
        ws.builtInZoomControls = true
        ws.displayZoomControls = false
        ws.setSupportZoom(true)
        ws.setSupportMultipleWindows(false)
        ws.javaScriptCanOpenWindowsAutomatically = true
        ws.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        ws.allowFileAccess = false
        ws.allowContentAccess = false
        ws.cacheMode = WebSettings.LOAD_DEFAULT
        ws.safeBrowsingEnabled = false
        ws.textZoom = prefs.textZoom
        ws.userAgentString = ws.userAgentString.replace("; wv", "")

        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.BACK_FORWARD_CACHE)) {
                // Отключаем BFCache: в одном рендерере Chromium на HarmonyOS замороженные DOM-деревья ускоряют LMKD-убийство
                WebSettingsCompat.setBackForwardCacheEnabled(ws, false)
            }
        } catch (_: Throwable) {
        }

        wv.setLayerType(View.LAYER_TYPE_NONE, null)
        // waivedWhenNotVisible = false: не роняем рендерер до WAIVED при выключении экрана / смене окна
        wv.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        wv.setBackgroundColor(chromePalette(prefs.darkMode).bg)
        wv.addOnLayoutChangeListener(webViewLayoutListener)

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(wv, true)

        // Expose under private raw name; top-frame DOCUMENT_START_SCRIPT wraps it with per-process secret token!
        wv.addJavascriptInterface(NativeBridge(), "_MatNativeRaw")
        installDocumentStartScripts(wv)

        wv.setDownloadListener { url, _, _, _, _ ->
            // Uncommitted downloads (e.g. arxiv.org/pdf/...) keep the previous document active -> restore state & open externally
            val activeUrl = runCatching { wv.url }.getOrNull()
            if (!activeUrl.isNullOrBlank()) {
                mainFrameUrl = activeUrl
                inkHost.inkEnabledForPage = isSupportedUrl(activeUrl)
            }
            if (!url.isNullOrBlank()) openExternalSafe(Uri.parse(url))
        }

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
                if (!title.isNullOrBlank() && !(translateEnabled && lastError.isNotBlank())) {
                    tvTitle.text = title
                }
            }
        }

        wv.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?
            ): WebResourceResponse? {
                return MatAssetStore.intercept(request)
                    ?: assetInterceptor.intercept(request)
                    ?: super.shouldInterceptRequest(view, request)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val req = request ?: return false
                if (!req.isForMainFrame) return false
                val now = SystemClock.uptimeMillis()
                if (req.hasGesture()) lastUserNavGestureAt = now
                val recentGesture = req.hasGesture() || (now - lastUserNavGestureAt in 0L..2500L)
                val uri = req.url ?: return false
                val scheme = uri.scheme?.lowercase() ?: return true
                if (scheme == "about" || scheme == "blob") return false
                if (scheme == "data" || scheme == "javascript") return true
                if (scheme != "http" && scheme != "https") {
                    if (recentGesture) openExternalSafe(uri)
                    return true
                }
                val host = uri.host?.lowercase() ?: return true
                if (isInAppHost(host)) {
                    if (host == "mathacademy.com" || host.endsWith(".mathacademy.com") || host == "arxiv.org" || host.endsWith(".arxiv.org")) {
                        stripeCheckoutFlow = false
                    }
                    if (scheme == "http") {
                        view?.loadUrl(uri.buildUpon().scheme("https").build().toString())
                        return true
                    }
                    return false
                }
                // Allow bounded Stripe 3DS1/ACS HTTPS redirects initiated from stripe.com (across multi-hop ACS challenges)
                val curHost = Uri.parse(view?.url ?: "").host?.lowercase()
                if (scheme == "https" && (stripeCheckoutFlow || (curHost != null && (curHost == "stripe.com" || curHost.endsWith(".stripe.com"))))) {
                    stripeCheckoutFlow = true
                    return false
                }
                if (recentGesture) openExternalSafe(uri)
                // Always block untrusted external hosts from loading inside main WebView; restore active page URL if redirect was intercepted
                val curUrl = view?.url
                if (!curUrl.isNullOrBlank()) {
                    mainFrameUrl = curUrl
                    inkHost.inkEnabledForPage = isSupportedUrl(curUrl)
                }
                return true
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                pageNavGen.incrementAndGet()
                docStartPendingGen = -1L
                mainFrameUrl = url
                manualRecoveryUrl = null
                pendingDeferredReloadUrl = null
                pendingManualRecoveryToast = false
                inFlightCount = 0
                lastError = ""
                setMathPadVisible(false, false, false)
                // Keep ink overlay visible during slow LTE navigation until new page actually commits!
                inkHost.resetForNavigation(clearOverlay = false)
                inkHost.inkEnabledForPage = isSupportedUrl(url)
                updateTranslateButton()
                if (url != null && isMathAcademyUrl(url)) {
                    prefs.lastUrl = url
                }
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true && view != null) {
                    val failedUrl = request.url?.toString()
                    val code = error?.errorCode ?: WebViewClient.ERROR_UNKNOWN
                    val desc = error?.description?.toString().orEmpty()
                    if (!failedUrl.isNullOrBlank() && isSupportedUrl(failedUrl) && isTransientWebError(code)) {
                        showNetErrorOverlay(failedUrl, desc)
                        return
                    }
                    val activeUrl = view.url
                    mainFrameUrl = activeUrl
                    inkHost.inkEnabledForPage = isSupportedUrl(activeUrl)
                }
            }

            override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
                handler?.cancel()
                if (view != null) {
                    val activeUrl = view.url
                    mainFrameUrl = activeUrl
                    inkHost.inkEnabledForPage = isSupportedUrl(activeUrl)
                }
            }

            override fun onPageCommitVisible(view: WebView?, url: String?) {
                val targetUrl = url ?: view?.url
                mainFrameUrl = targetUrl
                if (isSupportedUrl(targetUrl)) {
                    stripeCheckoutFlow = false
                    hideNetErrorOverlay()
                }
                // Clear previous page's wet/pending ink only once the new document actually commits
                inkOverlay.clearAll()
                if (view != null && isSupportedUrl(targetUrl)) {
                    applyPageScale(prefs.pageScale, view)
                    injectSharedSuite(view, targetUrl)
                }
            }

            override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
                super.doUpdateVisitedHistory(view, url, isReload)
                if (view == null) return
                val targetUrl = url ?: view.url
                mainFrameUrl = targetUrl
                if (isSupportedUrl(targetUrl)) stripeCheckoutFlow = false
                updateBackButton(view.canGoBack())
                val supported = isSupportedUrl(targetUrl)
                inkHost.inkEnabledForPage = supported
                inkHost.clearOverlayForRouteChange()
                if (supported) {
                    if (targetUrl != null) prefs.lastUrl = targetUrl
                    // Sync theme, scale, sysIme, XP & suite on SPA route changes
                    injectSharedSuite(view, targetUrl)
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                flushCookiesAsync()
                if (view == null) return
                val targetUrl = url ?: view.url
                mainFrameUrl = targetUrl
                if (isSupportedUrl(targetUrl)) stripeCheckoutFlow = false
                updateBackButton(view.canGoBack())
                val supported = isSupportedUrl(targetUrl)
                inkHost.inkEnabledForPage = supported
                if (supported) {
                    injectSharedSuite(view, targetUrl)
                }
            }

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                if (mainWebViewDead || view !== webView || activityDestroyed || isFinishing) return true
                recoverMainWebView(didCrash = detail?.didCrash() == true)
                return true
            }
        }
    }

    private fun ensureLiveMainWebView() {
        if (!mainWebViewDead) return
        val idx = savedWebViewIdx.coerceIn(0, inkHost.childCount)
        val lp = savedWebViewLp ?: FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        )
        val fresh = MathWebView(this).apply {
            id = R.id.webView
            isFocusable = true
            isFocusableInTouchMode = true
        }
        inkHost.addView(fresh, idx, lp)
        webView = fresh
        mainWebViewDead = false
        inkHost.attach(webView, inkOverlay)
        configureMainWebView(webView)
        updateTranslateButton()
    }

    private fun recoverMainWebView(didCrash: Boolean) {
        val now = SystemClock.uptimeMillis()
        if (now - rendererCrashWindowStart > 30_000L) {
            rendererCrashWindowStart = now
            rendererCrashCount = 0
        }
        val active = lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
        if (didCrash || active) {
            rendererCrashCount++
        }

        val lastUrl = listOf(
            runCatching { webView.url }.getOrNull(),
            pendingDeferredReloadUrl,
            manualRecoveryUrl,
            mainFrameUrl,
            prefs.lastUrl
        ).firstOrNull { isSupportedUrl(it) } ?: Prefs.HOME_URL

        cancelInFlightGeminiShot()
        // Общий рендерер умер — сразу выгружаем Gemini и сворачиваем панель, чтобы не словить двойной OOM при рестарте
        if (geminiPanelOpen) {
            geminiPanelOpen = false
            geminiPanel.visibility = View.GONE
            updateGeminiToggleStyle()
        }
        pendingGeminiReload = false
        destroyGeminiWebView()

        docStartPendingGen = -1L
        stripeCheckoutFlow = false
        pageNavGen.incrementAndGet()
        mainFrameUrl = lastUrl
        inFlightCount = 0
        lastError = ""
        pendingDeferredReloadUrl = null
        cachedWebViewWidthPx = 0
        progressBar.visibility = View.GONE
        inkHost.detachWebView()
        inkHost.inkEnabledForPage = false
        setMathPadVisible(false, false, false)
        updateBackButton(false)

        val parent = webView.parent as? ViewGroup ?: inkHost
        val idx = parent.indexOfChild(webView)
        if (idx >= 0) savedWebViewIdx = idx
        savedWebViewLp = webView.layoutParams
        val oldWebView = webView
        mainWebViewDead = true
        runCatching { oldWebView.removeOnLayoutChangeListener(webViewLayoutListener) }
        runCatching { oldWebView.removeJavascriptInterface("_MatNativeRaw") }
        runCatching { oldWebView.webChromeClient = null }
        runCatching { oldWebView.webViewClient = WebViewClient() }
        runCatching { parent.removeView(oldWebView) }
        runCatching { oldWebView.destroy() }

        if (rendererCrashCount > 3) {
            manualRecoveryUrl = lastUrl
            updateTranslateButton()
            if (active) {
                pendingManualRecoveryToast = false
                Toast.makeText(this, "WebView перезапущен — нажмите Обновить", Toast.LENGTH_LONG).show()
            } else {
                pendingManualRecoveryToast = true
            }
            return
        }
        manualRecoveryUrl = null
        pendingManualRecoveryToast = false
        if (active) {
            // Создаём новый WebView асинхронно после возврата из onRenderProcessGone (все мёртвые WebView уже уничтожены)
            mainHandler.post {
                if (activityDestroyed || isFinishing || !mainWebViewDead) return@post
                ensureLiveMainWebView()
                webView.loadUrl(lastUrl)
            }
        } else {
            // Defer WebView instantiation until onResume() to prevent background OOM recreation loops
            pendingDeferredReloadUrl = lastUrl
            updateTranslateButton()
        }
    }

    private fun installDocumentStartScripts(wv: WebView) {
        docStartInstalled = false
        try {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
            val maScript = MatAssetStore.getDocStartScriptMathAcademy()
            val arxivScript = MatAssetStore.getDocStartScriptArxiv()
            if (maScript.isNotEmpty()) {
                WebViewCompat.addDocumentStartJavaScript(
                    wv,
                    maScript,
                    setOf("https://mathacademy.com", "https://www.mathacademy.com", "https://*.mathacademy.com")
                )
            }
            if (arxivScript.isNotEmpty()) {
                WebViewCompat.addDocumentStartJavaScript(
                    wv,
                    arxivScript,
                    setOf("https://arxiv.org", "https://www.arxiv.org", "https://*.arxiv.org")
                )
            }
            docStartInstalled = maScript.isNotEmpty() && arxivScript.isNotEmpty()
        } catch (_: Throwable) {
            docStartInstalled = false
        }
    }

    private fun injectSharedSuite(view: WebView, url: String?) {
        val isArxiv = isArxivUrl(url)
        val isMathAcademy = isMathAcademyUrl(url)
        if (!isMathAcademy && !isArxiv) return

        val ver = MatAssetStore.getAssetVersionTag()
        val hasSavedXp = prefs.hasSavedXp()
        val xpCount = prefs.xpCount
        val xpGoal = prefs.xpGoal
        val scale = prefs.pageScale
        val dpW = webViewDpWidth()
        val sysIme = prefs.mathPadSystemIme
        val themeName = prefs.currentThemeName()
        val darkVal = if (prefs.darkMode) "1" else "0"
        val autoVal = if (prefs.autoTranslate) "1" else "0"
        val langQuoted = JSONObject.quote(prefs.targetLang)
        val lowNet = prefs.lowNetworkMode

        val hostCheck = if (isMathAcademy) "/(^|\\.)mathacademy\\.com\$/i" else "/(^|\\.)arxiv\\.org\$/i"
        val loader = """
            (function(){
              if (location.protocol !== 'https:' || !$hostCheck.test(location.hostname)) return;
              try {
                localStorage.setItem('mat-theme', '$themeName');
                localStorage.setItem('mat-dark', '$darkVal');
                localStorage.setItem('mat-auto', '$autoVal');
                localStorage.setItem('mat-lang', $langQuoted);
              } catch(e) {}
              window.__matLowNet = $lowNet;
              window.__matAssetVer = '$ver';
              if (document.documentElement) document.documentElement.classList.toggle('mat-low-net', $lowNet);
              if (window.__matDark && window.__matDark.setTheme) window.__matDark.setTheme('$themeName');
              if (window.__matSetPageScale) window.__matSetPageScale($scale, $dpW);
              if (window.__matMqSetSystemIme) window.__matMqSetSystemIme($sysIme);
              if (window.__matAutoMountSuite) {
                window.__matAutoMountSuite({
                  assetVer: '$ver',
                  hasXp: $hasSavedXp,
                  xpCount: $xpCount,
                  xpGoal: $xpGoal
                });
              }
              if (window.__matDraw && window.__matDraw.syncNative) window.__matDraw.syncNative();
              if (window.__matPushState) window.__matPushState(true);
            })();
        """.trimIndent()
        // Fallback for older HarmonyOS WebViews without DOCUMENT_START_SCRIPT: serialize probe so onPageFinished never races loader before bridge.js
        val curGen = pageNavGen.get()
        if (!docStartInstalled && lastDocStartNavGen != curGen) {
            if (docStartPendingGen == curGen) return
            val docStart = if (isMathAcademy) {
                MatAssetStore.getDocStartScriptMathAcademy()
            } else {
                MatAssetStore.getDocStartScriptArxiv()
            }
            if (docStart.isNotEmpty()) {
                docStartPendingGen = curGen
                view.evaluateJavascript("window.__matBridge ? '1' : '0'") { raw ->
                    if (docStartPendingGen == curGen) docStartPendingGen = -1L
                    if (activityDestroyed || mainWebViewDead || view !== webView || pageNavGen.get() != curGen) return@evaluateJavascript
                    lastDocStartNavGen = curGen
                    if (raw != "\"1\"") {
                        view.evaluateJavascript(docStart, null)
                    }
                    view.evaluateJavascript(loader, null)
                }
                return
            }
        }
        view.evaluateJavascript(loader, null)
    }

    // ==================== GEMINI FLOATING PORTAL ====================

    @SuppressLint("ClickableViewAccessibility")
    private fun setupGeminiPanelChrome() {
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
            if (geminiShotBusy) cancelInFlightGeminiShot()
            pendingGeminiReload = false
            geminiCrashCount = 0
            closeGeminiPopup()
            val gwv = ensureGeminiWebView()
            geminiLoaded = true
            gwv.loadUrl(GEMINI_URL)
        }
        btnGemClose.setOnClickListener { toggleGeminiPanel(false) }
        btnGemWide.setOnClickListener {
            geminiWide = !geminiWide
            btnGemWide.setImageResource(if (geminiWide) R.drawable.ic_minimize else R.drawable.ic_expand)
            btnGemWide.contentDescription = if (geminiWide) "Уменьшить окно Gemini" else "Развернуть окно Gemini"
            updateGeminiPanelSize()
        }

        // Multi-touch-safe single-pointer drag on Gemini header
        var dragPtrId = MotionEvent.INVALID_POINTER_ID
        var lastRawX = 0f
        var lastRawY = 0f
        val hdrLoc = IntArray(2)
        fun pointerRawX(ev: MotionEvent, idx: Int): Float {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return ev.getRawX(idx)
            geminiHeader.getLocationOnScreen(hdrLoc)
            return ev.getX(idx) + hdrLoc[0]
        }
        fun pointerRawY(ev: MotionEvent, idx: Int): Float {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return ev.getRawY(idx)
            geminiHeader.getLocationOnScreen(hdrLoc)
            return ev.getY(idx) + hdrLoc[1]
        }
        geminiHeader.setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    dragPtrId = ev.getPointerId(0)
                    lastRawX = pointerRawX(ev, 0)
                    lastRawY = pointerRawY(ev, 0)
                    true
                }
                MotionEvent.ACTION_POINTER_DOWN -> true
                MotionEvent.ACTION_MOVE -> {
                    if (dragPtrId == MotionEvent.INVALID_POINTER_ID) return@setOnTouchListener false
                    val idx = ev.findPointerIndex(dragPtrId)
                    if (idx < 0) return@setOnTouchListener false
                    val rx = pointerRawX(ev, idx)
                    val ry = pointerRawY(ev, idx)
                    geminiPanel.translationX += (rx - lastRawX)
                    geminiPanel.translationY += (ry - lastRawY)
                    lastRawX = rx
                    lastRawY = ry
                    clampGeminiTranslation()
                    true
                }
                MotionEvent.ACTION_POINTER_UP -> {
                    val upIdx = ev.actionIndex
                    if (ev.getPointerId(upIdx) == dragPtrId) {
                        val nextIdx = if (upIdx == 0 && ev.pointerCount > 1) 1 else 0
                        if (nextIdx != upIdx && nextIdx < ev.pointerCount) {
                            dragPtrId = ev.getPointerId(nextIdx)
                            lastRawX = pointerRawX(ev, nextIdx)
                            lastRawY = pointerRawY(ev, nextIdx)
                        } else {
                            dragPtrId = MotionEvent.INVALID_POINTER_ID
                        }
                    }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    dragPtrId = MotionEvent.INVALID_POINTER_ID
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
        configureGeminiSettings(wv, allowMultipleWindows = true)
        wv.setOnFocusChangeListener { _, hasFocus ->
            if (hasFocus && mathPadVisible) {
                sendMathAction("blur", "")
                setMathPadVisible(false, false, false)
            }
        }
        wv.webChromeClient = createGeminiChromeClient(isPopup = false)
        wv.webViewClient = createGeminiWebViewClient(isPopup = false)

        geminiWebViewContainer.addView(wv, 0)
        geminiWebView = wv
        return wv
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureGeminiSettings(wv: WebView, allowMultipleWindows: Boolean) {
        val ws = wv.settings
        ws.javaScriptEnabled = true
        ws.domStorageEnabled = true
        ws.loadWithOverviewMode = true
        ws.useWideViewPort = true
        ws.setSupportZoom(false)
        ws.builtInZoomControls = false
        ws.displayZoomControls = false
        ws.setSupportMultipleWindows(allowMultipleWindows)
        ws.javaScriptCanOpenWindowsAutomatically = allowMultipleWindows
        ws.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        ws.allowFileAccess = false
        ws.allowContentAccess = false
        ws.cacheMode = WebSettings.LOAD_DEFAULT
        ws.safeBrowsingEnabled = false
        ws.textZoom = 100
        ws.userAgentString = ws.userAgentString
            .replace("; wv", "")
            .replace(Regex("""Version/\d+\.\d+\s*"""), "")

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(wv, true)
    }

    private fun createGeminiChromeClient(isPopup: Boolean): WebChromeClient = object : WebChromeClient() {
        override fun onProgressChanged(view: WebView?, newProgress: Int) {
            if (isPopup && view !== geminiPopupWebView) return
            val showingPopup = geminiPopupWebView != null
            if (showingPopup != isPopup) return
            if (newProgress in 1..99) {
                geminiProgress.visibility = View.VISIBLE
                geminiProgress.progress = newProgress
            } else {
                geminiProgress.visibility = View.GONE
            }
        }

        override fun onGeolocationPermissionsShowPrompt(
            origin: String?,
            callback: GeolocationPermissions.Callback?
        ) {
            // Immediately decline so Google's "Set a home address" geolocation button never hangs
            callback?.invoke(origin, false, false)
        }

        override fun onCreateWindow(
            view: WebView?,
            isDialog: Boolean,
            isUserGesture: Boolean,
            resultMsg: Message?
        ): Boolean {
            if (isPopup || !geminiPanelOpen || activityDestroyed) return false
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
            configureGeminiSettings(popup, allowMultipleWindows = false)
            popup.setOnFocusChangeListener { _, hasFocus ->
                if (hasFocus && mathPadVisible) {
                    sendMathAction("blur", "")
                    setMathPadVisible(false, false, false)
                }
            }
            popup.webChromeClient = createGeminiChromeClient(isPopup = true)
            popup.webViewClient = createGeminiWebViewClient(isPopup = true, openedByGesture = isUserGesture)
            geminiPopupWebView = popup
            val insertIdx = (geminiWebViewContainer.childCount - 1).coerceAtLeast(0)
            geminiWebViewContainer.addView(popup, insertIdx)
            transport.webView = popup
            resultMsg.sendToTarget()
            return true
        }

        override fun onCloseWindow(window: WebView?) {
            if (isPopup || window === geminiPopupWebView) {
                flushCookiesAsync()
                closeGeminiPopupDeferred(window ?: geminiPopupWebView)
                geminiWebView?.requestFocus()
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

    private fun createGeminiWebViewClient(isPopup: Boolean, openedByGesture: Boolean = false): WebViewClient = object : WebViewClient() {
        private fun isBlankOrRedirectorUrl(rawUrl: String?): Boolean {
            if (rawUrl.isNullOrBlank() || rawUrl == "about:blank") return true
            val u = Uri.parse(rawUrl)
            val h = u.host?.lowercase() ?: return true
            if (h == "g.co" || h == "goo.gl") return true
            if (h == "vertexaisearch.cloud.google.com" && u.path?.startsWith("/grounding-api-redirect") == true) return true
            return GOOGLE_TLD_REGEX.matches(h) && (u.path == "/url" || u.path == "/imgres")
        }

        override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
            if (isPopup && view !== geminiPopupWebView) return true
            val req = request ?: return false
            if (!req.isForMainFrame) return false
            val uri = req.url ?: return false
            val scheme = uri.scheme?.lowercase() ?: return true

            if (scheme == "about" || scheme == "blob") return false
            if (scheme == "data" || scheme == "javascript") return true

            val now = SystemClock.uptimeMillis()
            if (req.hasGesture()) lastGeminiNavGestureAt = now
            val recentGesture = req.hasGesture() || (now - lastGeminiNavGestureAt in 0L..2500L)
            val currentIsRedirector = isBlankOrRedirectorUrl(view?.url)
            val blankOrRedirector = isPopup && currentIsRedirector
            val allowExternal = recentGesture || (isPopup && openedByGesture && (blankOrRedirector || req.isRedirect))

            if (scheme == "intent") {
                try {
                    val parsed = Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
                    val fallback = parsed.getStringExtra("browser_fallback_url")
                    if (!fallback.isNullOrBlank()) {
                        val fbUri = Uri.parse(fallback)
                        val fbScheme = fbUri.scheme?.lowercase()
                        val fbHost = fbUri.host?.lowercase()
                        if (fbScheme == "https" && fbHost != null && isAllowedGoogleOrGeminiHost(fbHost)) {
                            view?.loadUrl(fbUri.toString())
                            return true
                        }
                    }
                } catch (_: Throwable) {
                }
                if (isPopup && (blankOrRedirector || req.isRedirect)) closeGeminiPopupDeferred(view)
                return true
            }

            if (scheme != "http" && scheme != "https") {
                if (allowExternal) openExternalSafe(uri)
                if (isPopup && (blankOrRedirector || req.isRedirect)) closeGeminiPopupDeferred(view)
                return true
            }

            val host = uri.host?.lowercase() ?: return true
            val httpsUriStr = if (scheme == "http") uri.buildUpon().scheme("https").build().toString() else uri.toString()

            // If OAuth popup finished by redirecting back into Gemini app, hand back to main Gemini WebView
            if (isPopup && isGeminiAppUrl(httpsUriStr)) {
                flushCookiesAsync()
                closeGeminiPopupDeferred(view)
                geminiWebView?.loadUrl(httpsUriStr)
                return true
            }

            if (isAllowedGoogleOrGeminiHost(host)) {
                if (scheme == "http") {
                    view?.loadUrl(httpsUriStr)
                    return true
                }
                return false
            }

            if (allowExternal) {
                openExternalSafe(uri)
                if (!isPopup && currentIsRedirector && view?.canGoBack() == true) {
                    view.goBack()
                }
            }
            if (isPopup && (blankOrRedirector || req.isRedirect)) closeGeminiPopupDeferred(view)
            return true
        }

        override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
            if (isPopup && view !== geminiPopupWebView) return
            if (isPopup && isGeminiAppUrl(url)) {
                flushCookiesAsync()
                closeGeminiPopupDeferred(view)
                if (url != null) geminiWebView?.loadUrl(url)
            }
        }

        override fun onPageCommitVisible(view: WebView?, url: String?) {
            if (!isPopup && view != null) {
                applyGeminiZoomToView(view, url, prefs.geminiZoom)
            }
        }

        override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
            super.doUpdateVisitedHistory(view, url, isReload)
            if (!isPopup && view != null) {
                applyGeminiZoomToView(view, url ?: view.url, prefs.geminiZoom)
            }
        }

        override fun onPageFinished(view: WebView?, url: String?) {
            flushCookiesAsync()
            if (!isPopup && view != null) {
                applyGeminiZoomToView(view, url ?: view.url, prefs.geminiZoom)
            }
        }

        override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
            if (activityDestroyed || isFinishing) return true
            if (isPopup || view === geminiPopupWebView) {
                closeGeminiPopupDeferred(view)
                return true
            }
            if (view !== geminiWebView) return true
            val now = SystemClock.uptimeMillis()
            if (now - geminiCrashWindowStart > 30_000L) {
                geminiCrashWindowStart = now
                geminiCrashCount = 0
            }
            geminiCrashCount++
            cancelInFlightGeminiShot()
            destroyGeminiWebView()
            // Если главный WebView тоже умер в этом цикле — не грузим Gemini параллельно, сворачиваем его
            if (mainWebViewDead) {
                geminiPanelOpen = false
                geminiPanel.visibility = View.GONE
                pendingGeminiReload = false
                updateGeminiToggleStyle()
                return true
            }
            if (geminiPanelOpen && geminiCrashCount <= 3) {
                if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
                    mainHandler.post {
                        if (activityDestroyed || isFinishing || !geminiPanelOpen || mainWebViewDead || geminiWebView != null) return@post
                        val fresh = ensureGeminiWebView()
                        geminiLoaded = true
                        fresh.loadUrl(GEMINI_URL)
                    }
                } else {
                    pendingGeminiReload = true
                }
            }
            return true
        }
    }

    private fun closeGeminiPopupDeferred(target: WebView?) {
        val popup = target ?: geminiPopupWebView ?: return
        if (geminiPopupWebView === popup) {
            geminiPopupWebView = null
            geminiProgress.visibility = View.GONE
        }
        popup.visibility = View.GONE
        if (!pendingDestroyPopups.add(popup)) return
        mainHandler.post { destroyPopupInstance(popup) }
    }

    private fun destroyPopupInstance(popup: WebView) {
        pendingDestroyPopups.remove(popup)
        runCatching { popup.stopLoading() }
        runCatching { popup.webChromeClient = null }
        runCatching { popup.webViewClient = WebViewClient() }
        runCatching { (popup.parent as? ViewGroup)?.removeView(popup) }
        runCatching { popup.destroy() }
    }

    private fun closeGeminiPopup() {
        val popup = geminiPopupWebView ?: return
        geminiPopupWebView = null
        geminiProgress.visibility = View.GONE
        pendingDestroyPopups.remove(popup)
        destroyPopupInstance(popup)
    }

    private fun destroyGeminiWebView() {
        closeGeminiPopup()
        val deferred = pendingDestroyPopups.toList()
        pendingDestroyPopups.clear()
        for (p in deferred) destroyPopupInstance(p)
        geminiFileUploadCallback?.onReceiveValue(null)
        geminiFileUploadCallback = null
        val gwv = geminiWebView ?: return
        geminiWebView = null
        geminiLoaded = false
        try {
            gwv.stopLoading()
            gwv.webChromeClient = null
            gwv.webViewClient = WebViewClient()
            geminiWebViewContainer.removeView(gwv)
            gwv.destroy()
        } catch (_: Throwable) {
        }
    }

    private fun clampGeminiTranslation() {
        val cw = canvasContainer.width.toFloat()
        val ch = canvasContainer.height.toFloat()
        if (cw <= 0f || ch <= 0f || geminiPanel.width <= 0 || geminiPanel.height <= 0) return
        val marginPx = 8f * resources.displayMetrics.density
        val minTx = -(geminiPanel.left - marginPx)
        val maxTx = cw - geminiPanel.right - marginPx
        val minTy = -(geminiPanel.top - marginPx)
        val maxTy = ch - geminiPanel.bottom - marginPx
        geminiPanel.translationX = if (minTx <= maxTx) geminiPanel.translationX.coerceIn(minTx, maxTx) else (minTx + maxTx) * 0.5f
        geminiPanel.translationY = if (minTy <= maxTy) geminiPanel.translationY.coerceIn(minTy, maxTy) else (minTy + maxTy) * 0.5f
    }

    private fun updateGeminiPanelSize() {
        val d = resources.displayMetrics.density
        val cw = canvasContainer.width.takeIf { it > 0 } ?: resources.displayMetrics.widthPixels
        val ch = canvasContainer.height.takeIf { it > 0 } ?: resources.displayMetrics.heightPixels
        val targetW = ((if (geminiWide) 560 else 420) * d).toInt().coerceAtMost((cw * 0.92f).toInt())
        val targetH = ((if (geminiWide) 680 else 560) * d).toInt().coerceAtMost((ch * 0.88f).toInt())
        val lp = geminiPanel.layoutParams as? FrameLayout.LayoutParams ?: return
        val desiredMarginEnd = if (cw >= (targetW + (72 * d).toInt())) (62 * d).toInt() else (10 * d).toInt()
        val desiredMarginBottom = (12 * d).toInt().coerceAtMost((ch - targetH).coerceAtLeast(0))
        if (lp.width != targetW || lp.height != targetH || lp.marginEnd != desiredMarginEnd || lp.bottomMargin != desiredMarginBottom) {
            lp.width = targetW
            lp.height = targetH
            lp.marginEnd = desiredMarginEnd
            lp.bottomMargin = desiredMarginBottom
            geminiPanel.layoutParams = lp
        }
        sbGemZoom.visibility = if (targetW < (360 * d).toInt()) View.GONE else View.VISIBLE
        tvGemTitle.visibility = if (targetW < (310 * d).toInt()) View.GONE else View.VISIBLE
    }

    private fun isGeminiAppUrl(url: String?): Boolean {
        val uri = Uri.parse(url ?: return false)
        if (!uri.scheme.equals("https", ignoreCase = true)) return false
        val host = uri.host?.lowercase() ?: return false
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
        if (!isGeminiAppUrl(url) || pct == 100) {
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

    private fun toggleGeminiPanel(show: Boolean = !geminiPanelOpen) {
        pendingGeminiReload = false
        val app = application as MatApplication
        if (show) {
            if (!mainWebViewDead && isSupportedUrl(webView.url)) sendMathAction("blur", "")
            if (mathPadVisible) setMathPadVisible(false, false, false)
            app.allowGeminiNetwork = true
            geminiPanelOpen = true
            val gwv = ensureGeminiWebView()
            gwv.settings.blockNetworkLoads = false
            gwv.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
            gwv.onResume()
            geminiPopupWebView?.onResume()
            if (!geminiLoaded) {
                geminiLoaded = true
                gwv.loadUrl(prefs.lastGeminiUrl)
            }
            updateGeminiPanelSize()
            if (!geminiShotBusy) {
                geminiPanel.visibility = View.VISIBLE
                geminiPanel.bringToFront()
            }
        } else {
            geminiPanelOpen = false
            cancelInFlightGeminiShot()
            closeGeminiPopup()
            geminiPanel.visibility = View.GONE
            // Persist current chat URL & completely tear down Gemini WebView so it cannot drain LTE in background!
            geminiWebView?.let { gwv ->
                val curUrl = runCatching { gwv.url }.getOrNull()
                if (isGeminiAppUrl(curUrl) && curUrl != null) {
                    prefs.lastGeminiUrl = curUrl
                }
                gwv.settings.blockNetworkLoads = true
                gwv.stopLoading()
            }
            app.allowGeminiNetwork = false
            destroyGeminiWebView()
        }
        updateGeminiToggleStyle()
    }

    private val cleanupGeminiPendingJs = """
        (function(){
          try {
            var z = document.querySelector('input-area-v2, .input-area-container, rich-textarea, [role="textbox"][contenteditable="true"]') || document.body;
            z && z.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true }));
          } catch (e) {}
          delete window.__matPendingGemFile;
        })();
    """.trimIndent()

    private fun cancelInFlightGeminiShot() {
        geminiShotGen++
        geminiShotWatchdog?.let { mainHandler.removeCallbacks(it) }
        geminiShotWatchdog = null
        gemShotResetRunnable?.let { mainHandler.removeCallbacks(it) }
        gemShotResetRunnable = null
        geminiShotBusy = false
        geminiShotFeedbackActive = false
        val restore = geminiShotRestoreOverlays
        geminiShotRestoreOverlays = null
        restore?.invoke()
        if (!activityDestroyed) {
            runCatching { geminiWebView?.evaluateJavascript(cleanupGeminiPendingJs, null) }
            btnGemShot.setImageResource(R.drawable.ic_camera)
            btnGemShot.imageTintList = ColorStateList.valueOf(chromePalette(prefs.darkMode).accent)
        }
        btnGemShot.alpha = 1f
    }

    private fun captureTaskIntoGemini() {
        val gwv = geminiWebView ?: return
        if (mainWebViewDead || geminiShotBusy || !geminiPanelOpen || geminiPopupWebView != null || !isGeminiAppUrl(gwv.url)) {
            if (!geminiShotBusy) finishGemShot(false)
            return
        }
        gemShotResetRunnable?.let { mainHandler.removeCallbacks(it) }
        gemShotResetRunnable = null
        geminiShotFeedbackActive = false
        btnGemShot.setImageResource(R.drawable.ic_camera)
        btnGemShot.imageTintList = ColorStateList.valueOf(chromePalette(prefs.darkMode).accent)
        geminiShotBusy = true
        val shotGen = ++geminiShotGen
        btnGemShot.alpha = 0.45f

        val findCropJs = """
            (function(){
              var vv = window.visualViewport;
              var vw = (vv && vv.width) || window.innerWidth || 1;
              var vh = (vv && vv.height) || window.innerHeight || 1;
              var ox = (vv && vv.offsetLeft) || 0;
              var oy = (vv && vv.offsetTop) || 0;
              var toVis = function(r){
                return { left: r.left - ox, right: r.right - ox, top: r.top - oy, bottom: r.bottom - oy, width: r.width, height: r.height };
              };
              var vis = function(el){
                if (!el) return false;
                var r = toVis(el.getBoundingClientRect());
                if (r.width < 80 || r.height < 40) return false;
                var cs = getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
                return r.bottom > 40 && r.top < vh - 20 && r.right > 20 && r.left < vw - 20;
              };
              var pick = function(sel){
                var arr = Array.prototype.slice.call(document.querySelectorAll(sel)).filter(vis);
                return arr.length ? arr[arr.length - 1] : null;
              };
              var fallbackEl = document.querySelector('#stepsFrame') || document.querySelector('#content');
              var target = pick('#stepsFrame div.step') || pick('div.step') || pick('div.questionWidget') || pick('div.question') || (vis(fallbackEl) ? fallbackEl : null);
              var left = 0, top = 0, right = vw, bottom = vh;
              if (target) {
                var tr = toVis(target.getBoundingClientRect());
                left = Math.max(0, Math.min(vw, tr.left));
                top = Math.max(0, Math.min(vh, tr.top));
                right = Math.max(0, Math.min(vw, tr.right));
                bottom = Math.max(0, Math.min(vh, tr.bottom));
                var strokes = document.querySelectorAll('#mat-draw-pen-layer path, #mat-draw-hl-layer path');
                for (var i = 0; i < strokes.length; i++) {
                  var sr = toVis(strokes[i].getBoundingClientRect());
                  if ((sr.width <= 0 && sr.height <= 0) || sr.bottom < 0 || sr.top > vh || sr.right < 0 || sr.left > vw) continue;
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
                if (right - left < 40 || bottom - top < 40) {
                  left = 0; top = 0; right = vw; bottom = vh;
                }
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

        val wasExitFsVisible = btnExitFullscreen.visibility == View.VISIBLE
        var overlaysRestored = false
        val restoreOverlaysOnce: () -> Unit = {
            if (!overlaysRestored) {
                overlaysRestored = true
                if (!activityDestroyed && !mainWebViewDead) {
                    runCatching { webView.evaluateJavascript(restoreUiJs, null) }
                }
                geminiPanel.visibility = if (geminiPanelOpen) View.VISIBLE else View.GONE
                if (geminiPanelOpen) clampGeminiTranslation()
                if (wasExitFsVisible && prefs.immersiveMode) {
                    btnExitFullscreen.visibility = View.VISIBLE
                }
            }
        }
        geminiShotRestoreOverlays = restoreOverlaysOnce

        geminiPanel.visibility = View.INVISIBLE
        if (wasExitFsVisible) btnExitFullscreen.visibility = View.INVISIBLE

        geminiShotWatchdog?.let { mainHandler.removeCallbacks(it) }
        val watchdog = Runnable {
            if (geminiShotBusy && shotGen == geminiShotGen && !activityDestroyed) {
                geminiShotGen++
                geminiShotRestoreOverlays = null
                restoreOverlaysOnce()
                runCatching { gwv.evaluateJavascript("delete window.__matPendingGemFile;", null) }
                finishGemShot(false)
            }
        }
        geminiShotWatchdog = watchdog
        mainHandler.postDelayed(watchdog, 4500L)

        webView.evaluateJavascript(findCropJs) { rawCrop ->
            if (activityDestroyed || shotGen != geminiShotGen || !geminiShotBusy) {
                return@evaluateJavascript
            }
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

            fun runPixelCopy() {
                if (activityDestroyed || shotGen != geminiShotGen || !geminiShotBusy) {
                    return
                }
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
                    geminiShotRestoreOverlays = null
                    restoreOverlaysOnce()
                    finishGemShot(false)
                    return
                }

                val maxSide = 1150
                val dstScale = minOf(1f, maxSide.toFloat() / maxOf(srcRect.width(), srcRect.height()).coerceAtLeast(1))
                val dstW = (srcRect.width() * dstScale).toInt().coerceAtLeast(2)
                val dstH = (srcRect.height() * dstScale).toInt().coerceAtLeast(2)
                var bmp: Bitmap? = null
                try {
                    bmp = Bitmap.createBitmap(dstW, dstH, Bitmap.Config.ARGB_8888)
                    val targetBmp = bmp
                    PixelCopy.request(window, srcRect, targetBmp, { copyResult ->
                        if (activityDestroyed || isFinishing || shotGen != geminiShotGen || !geminiShotBusy) {
                            runCatching { targetBmp.recycle() }
                            return@request
                        }
                        geminiShotRestoreOverlays = null
                        restoreOverlaysOnce()
                        if (copyResult != PixelCopy.SUCCESS) {
                            runCatching { targetBmp.recycle() }
                            finishGemShot(false)
                            return@request
                        }
                        try {
                            fastExecutor.execute {
                                try {
                                    if (activityDestroyed || shotGen != geminiShotGen) {
                                        runCatching { targetBmp.recycle() }
                                        return@execute
                                    }
                                    val baos = ByteArrayOutputStream()
                                    val useWebp = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                                    if (useWebp) {
                                        targetBmp.compress(Bitmap.CompressFormat.WEBP_LOSSY, 74, baos)
                                    } else {
                                        targetBmp.compress(Bitmap.CompressFormat.JPEG, 80, baos)
                                    }
                                    runCatching { targetBmp.recycle() }
                                    val b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
                                    val quoted = JSONObject.quote(b64)
                                    val mime = if (useWebp) "image/webp" else "image/jpeg"
                                    val fileName = if (useWebp) "mathacademy-task.webp" else "mathacademy-task.jpg"
                                    runOnUiThread {
                                        if (!activityDestroyed && geminiShotBusy && shotGen == geminiShotGen) {
                                            attachBase64PngToGemini(gwv, quoted, mime, fileName, shotGen)
                                        }
                                    }
                                } catch (_: Throwable) {
                                    runCatching { targetBmp.recycle() }
                                    runOnUiThread {
                                        if (!activityDestroyed && geminiShotBusy && shotGen == geminiShotGen) finishGemShot(false)
                                    }
                                }
                            }
                        } catch (_: RejectedExecutionException) {
                            runCatching { targetBmp.recycle() }
                            finishGemShot(false)
                        }
                    }, mainHandler)
                } catch (_: Throwable) {
                    geminiShotRestoreOverlays = null
                    restoreOverlaysOnce()
                    runCatching { bmp?.recycle() }
                    finishGemShot(false)
                }
            }

            val scheduleCapture = Runnable {
                if (activityDestroyed || mainWebViewDead || shotGen != geminiShotGen || !geminiShotBusy) return@Runnable
                webView.postVisualStateCallback(shotGen, object : WebView.VisualStateCallback() {
                    override fun onComplete(requestId: Long) {
                        if (activityDestroyed || requestId != geminiShotGen || !geminiShotBusy) return
                        // Double postOnAnimation guarantees CALLBACK_TRAVERSAL + RenderThread buffer swap completed
                        rootLayout.invalidate()
                        rootLayout.postOnAnimation {
                            rootLayout.postOnAnimation { runPixelCopy() }
                        }
                    }
                })
            }
            if (inkOverlay.hasPendingOrActiveStrokes()) {
                mainHandler.postDelayed(scheduleCapture, 140L)
            } else {
                scheduleCapture.run()
            }
        }
    }

    private fun attachBase64PngToGemini(
        gwv: WebView,
        quoted: String,
        mime: String,
        fileName: String,
        shotGen: Long
    ) {
        if (gwv !== geminiWebView || geminiPopupWebView != null || !geminiPanelOpen || !isGeminiAppUrl(gwv.url)) {
            finishGemShot(false)
            return
        }
        // Reset watchdog deadline for the multi-stage attach polling phase
        geminiShotWatchdog?.let { mainHandler.removeCallbacks(it) }
        val attachWatchdog = Runnable {
            if (geminiShotBusy && shotGen == geminiShotGen && !activityDestroyed) {
                geminiShotGen++
                runCatching { gwv.evaluateJavascript(cleanupGeminiPendingJs, null) }
                finishGemShot(false)
            }
        }
        geminiShotWatchdog = attachWatchdog
        mainHandler.postDelayed(attachWatchdog, 4500L)

        val countJs = "document.querySelectorAll('img[src^=\"blob:\"], img[src^=\"data:image/\"], [class*=\"file-preview\"], [class*=\"image-preview\"], uploader-file-preview').length"
        val step1Js = try {
            """
            (function(){
              try {
                var bin = atob($quoted);
                var u8 = new Uint8Array(bin.length);
                for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
                var file = new File([new Blob([u8], { type: '$mime' })], '$fileName', { type: '$mime' });
                window.__matPendingGemFile = file;
                var before = $countJs;
                var ed = document.querySelector('rich-textarea .ql-editor[contenteditable="true"]')
                  || document.querySelector('div.ql-editor[contenteditable="true"]')
                  || document.querySelector('[role="textbox"][contenteditable="true"]')
                  || document.querySelector('[contenteditable="true"]');
                if (ed) {
                  var dt = new DataTransfer();
                  dt.items.add(file);
                  ed.focus();
                  var pasteEv = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
                  ed.dispatchEvent(pasteEv);
                }
                return JSON.stringify({ ok: true, before: before });
              } catch (e) { return JSON.stringify({ ok: false }); }
            })();
        """.trimIndent()
        } catch (_: Throwable) {
            finishGemShot(false)
            return
        }

        val step2DropJs = """
            (function(){
              try {
                var file = window.__matPendingGemFile;
                if (!file) return 'none';
                var zone = document.querySelector('input-area-v2, .input-area-container, rich-textarea, [role="textbox"][contenteditable="true"]') || document.body;
                var dt = new DataTransfer();
                dt.items.add(file);
                zone.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
                zone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
                zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
                return 'dropped';
              } catch (e) { return 'err'; }
            })()
        """.trimIndent()

        val step3InputJs = """
            (function(){
              try {
                var zone = document.querySelector('input-area-v2, .input-area-container, rich-textarea, [role="textbox"][contenteditable="true"]') || document.body;
                try { zone.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true })); } catch (e) {}
                var file = window.__matPendingGemFile;
                delete window.__matPendingGemFile;
                if (!file) return 'none';
                var inp = document.querySelector('input[type="file"]');
                if (inp) {
                  var dt = new DataTransfer();
                  dt.items.add(file);
                  inp.files = dt.files;
                  inp.dispatchEvent(new Event('input', { bubbles: true }));
                  inp.dispatchEvent(new Event('change', { bubbles: true }));
                  return 'input';
                }
                return 'none';
              } catch (e) { return 'err'; }
            })()
        """.trimIndent()

        fun pollPreviewIncreased(before: Int, checksLeft: Int, onResult: (Boolean) -> Unit) {
            mainHandler.postDelayed({
                if (activityDestroyed || shotGen != geminiShotGen || !geminiShotBusy || gwv !== geminiWebView) return@postDelayed
                gwv.evaluateJavascript("($countJs) > $before") { raw ->
                    if (activityDestroyed || shotGen != geminiShotGen || !geminiShotBusy || gwv !== geminiWebView) return@evaluateJavascript
                    if (raw == "true") {
                        gwv.evaluateJavascript("delete window.__matPendingGemFile;", null)
                        onResult(true)
                    } else if (checksLeft > 1) {
                        pollPreviewIncreased(before, checksLeft - 1, onResult)
                    } else {
                        onResult(false)
                    }
                }
            }, 220L)
        }

        gwv.evaluateJavascript(step1Js) { raw1 ->
            if (activityDestroyed || shotGen != geminiShotGen || !geminiShotBusy) return@evaluateJavascript
            var ok1 = false
            var before = 0
            try {
                val j = JSONObject(JSONTokenerUnquote.unquote(raw1 ?: ""))
                ok1 = j.optBoolean("ok", false)
                before = j.optInt("before", 0)
            } catch (_: Exception) {
            }
            if (!ok1) {
                finishGemShot(false)
                return@evaluateJavascript
            }
            // Poll up to 3 * 220ms = 660ms after paste before escalating to drop
            pollPreviewIncreased(before, 3) { pasted ->
                if (pasted) {
                    finishGemShot(true)
                    return@pollPreviewIncreased
                }
                gwv.evaluateJavascript(step2DropJs) {
                    if (activityDestroyed || shotGen != geminiShotGen || !geminiShotBusy) return@evaluateJavascript
                    pollPreviewIncreased(before, 3) { dropped ->
                        if (dropped) {
                            finishGemShot(true)
                            return@pollPreviewIncreased
                        }
                        gwv.evaluateJavascript(step3InputJs) { raw3 ->
                            if (activityDestroyed || shotGen != geminiShotGen || !geminiShotBusy) return@evaluateJavascript
                            if (raw3 != "\"input\"") {
                                finishGemShot(false)
                                return@evaluateJavascript
                            }
                            pollPreviewIncreased(before, 3) { uploaded ->
                                finishGemShot(uploaded)
                            }
                        }
                    }
                }
            }
        }
    }

    private fun finishGemShot(ok: Boolean) {
        geminiShotWatchdog?.let { mainHandler.removeCallbacks(it) }
        geminiShotWatchdog = null
        geminiShotBusy = false
        btnGemShot.alpha = 1f
        val p = chromePalette(prefs.darkMode)
        geminiShotFeedbackActive = true
        btnGemShot.setImageResource(if (ok) R.drawable.ic_check else R.drawable.ic_alert)
        btnGemShot.imageTintList = ColorStateList.valueOf(if (ok) p.dotOk else p.dotErr)

        gemShotResetRunnable?.let { mainHandler.removeCallbacks(it) }
        val reset = Runnable {
            gemShotResetRunnable = null
            geminiShotFeedbackActive = false
            if (!activityDestroyed) {
                btnGemShot.setImageResource(R.drawable.ic_camera)
                btnGemShot.imageTintList = ColorStateList.valueOf(chromePalette(prefs.darkMode).accent)
            }
        }
        gemShotResetRunnable = reset
        mainHandler.postDelayed(reset, 1200L)
    }

    // ==================== TOOLBAR & MONOCHROME CHROME ====================

    @SuppressLint("ClickableViewAccessibility")
    private fun setupToolbar() {
        btnExitFullscreen.setOnHoverListener { _, _ -> true }
        run {
            val touchSlop = ViewConfiguration.get(this).scaledTouchSlop.toFloat()
            var startRawX = 0f
            var startRawY = 0f
            var startTx = 0f
            var startTy = 0f
            var dragged = false
            btnExitFullscreen.setOnTouchListener { v, ev ->
                when (ev.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        startRawX = ev.rawX
                        startRawY = ev.rawY
                        startTx = v.translationX
                        startTy = v.translationY
                        dragged = false
                        true
                    }
                    MotionEvent.ACTION_MOVE -> {
                        val dx = ev.rawX - startRawX
                        val dy = ev.rawY - startRawY
                        if (!dragged && (dx * dx + dy * dy) > touchSlop * touchSlop) {
                            dragged = true
                        }
                        if (dragged) {
                            val cw = canvasContainer.width.toFloat()
                            val ch = canvasContainer.height.toFloat()
                            val m = 4f * resources.displayMetrics.density
                            val minTx = -(v.left - m)
                            val maxTx = (cw - v.right - m).coerceAtLeast(minTx)
                            val minTy = -(v.top - m)
                            val maxTy = (ch - v.bottom - m).coerceAtLeast(minTy)
                            v.translationX = (startTx + dx).coerceIn(minTx, maxTx)
                            v.translationY = (startTy + dy).coerceIn(minTy, maxTy)
                        }
                        true
                    }
                    MotionEvent.ACTION_UP -> {
                        if (!dragged) v.performClick()
                        true
                    }
                    MotionEvent.ACTION_CANCEL -> true
                    else -> false
                }
            }
        }

        btnBack.setOnClickListener {
            if (!mainWebViewDead && webView.canGoBack()) {
                setMathPadVisible(false, false, false)
                inkHost.clearOverlayForRouteChange()
                webView.goBack()
                schedulePostNavigationSync()
            }
        }
        btnReload.setOnClickListener {
            if (netErrorOverlay.visibility == View.VISIBLE) {
                retryMainFrameNow()
                return@setOnClickListener
            }
            inkHost.resetForNavigation(clearOverlay = false)
            val recovery = manualRecoveryUrl
            if (mainWebViewDead || recovery != null) {
                val targetUrl = recovery ?: mainFrameUrl ?: Prefs.HOME_URL
                manualRecoveryUrl = null
                pendingDeferredReloadUrl = null
                pendingManualRecoveryToast = false
                rendererCrashCount = 0
                ensureLiveMainWebView()
                webView.loadUrl(targetUrl)
            } else {
                webView.reload()
            }
        }
        btnHome.setOnClickListener {
            manualRecoveryUrl = null
            pendingDeferredReloadUrl = null
            pendingManualRecoveryToast = false
            rendererCrashCount = 0
            stripeCheckoutFlow = false
            inkHost.resetForNavigation()
            if (mainWebViewDead) ensureLiveMainWebView()
            webView.loadUrl(Prefs.HOME_URL)
        }
        tvTitle.setOnClickListener {
            if (translateEnabled && lastError.isNotBlank()) showErrorDialog()
        }
        btnNetStatus.setOnClickListener {
            if (!networkOnline) {
                Toast.makeText(this, "Нет сети — жду восстановления связи", Toast.LENGTH_SHORT).show()
            } else {
                val next = !prefs.lowNetworkMode
                prefs.lowNetworkMode = next
                syncLowNetworkMode()
                Toast.makeText(
                    this,
                    if (next) "Режим слабой сети (LTE) включён" else "Режим слабой сети выключен",
                    Toast.LENGTH_SHORT
                ).show()
            }
        }
        btnNetErrorRetry.setOnClickListener { retryMainFrameNow() }
        btnNetErrorBack.setOnClickListener {
            hideNetErrorOverlay()
            if (!mainWebViewDead && webView.canGoBack()) {
                webView.goBack()
                schedulePostNavigationSync()
            } else {
                if (mainWebViewDead) ensureLiveMainWebView()
                webView.loadUrl(Prefs.HOME_URL)
            }
        }
        btnGemini.setOnClickListener { toggleGeminiPanel() }
        btnScale.setOnClickListener { showScalePopup() }
        btnTranslate.setOnClickListener {
            // 1-tap instant retry when RU! error is showing!
            if (translateEnabled && lastError.isNotBlank()) {
                lastError = ""
                updateTranslateButton()
                if (!mainWebViewDead && isSupportedUrl(webView.url)) {
                    dispatchToPage(JSONObject().put("type", "retry"))
                }
                return@setOnClickListener
            }
            if (!mainWebViewDead && isSupportedUrl(webView.url)) {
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
            if (!mainWebViewDead && isSupportedUrl(webView.url)) {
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

    private fun updateBackButton(canGoBack: Boolean) {
        btnBack.isEnabled = canGoBack
        btnBack.alpha = if (canGoBack) 1.0f else 0.32f
    }

    private fun applyResponsiveTopBar(widthPx: Int) {
        val d = resources.displayMetrics.density.coerceAtLeast(1f)
        val dpW = widthPx / d
        tvGeminiLabel.visibility = if (dpW < 540f) View.GONE else View.VISIBLE
        tvNetLabel.visibility = if (dpW < 460f) View.GONE else View.VISIBLE
        // Keep INVISIBLE (not GONE) so tvTitle's layout_weight=1 spacer preserves left/right anchoring!
        tvTitle.visibility = if (dpW < 420f) View.INVISIBLE else View.VISIBLE
        val ultraNarrow = dpW < 325f
        val veryNarrow = dpW < 385f
        val narrow = dpW < 400f
        val compact = dpW < 440f

        btnHome.visibility = if (ultraNarrow) View.GONE else View.VISIBLE
        navSep2.visibility = if (ultraNarrow) View.GONE else View.VISIBLE
        btnFullscreen.visibility = if (ultraNarrow) View.GONE else View.VISIBLE
        topBarSep.visibility = if (narrow) View.GONE else View.VISIBLE

        val barPad = ((if (veryNarrow) 4 else if (narrow) 6 else 10) * d).toInt()
        topBar.setPadding(barPad, 0, barPad, 0)

        val iconW = ((if (veryNarrow) 26 else 32) * d).toInt()
        for (ib in listOf(btnBack, btnReload, btnHome, btnDark, btnFullscreen, btnSettings)) {
            val lp = ib.layoutParams
            if (lp != null && lp.width != iconW) {
                lp.width = iconW
                ib.layoutParams = lp
            }
        }

        val chipGap = ((if (veryNarrow) 3 else 6) * d).toInt()
        (btnGemini.layoutParams as? ViewGroup.MarginLayoutParams)?.let {
            if (it.marginEnd != chipGap) { it.marginEnd = chipGap; btnGemini.layoutParams = it }
        }
        (btnScale.layoutParams as? ViewGroup.MarginLayoutParams)?.let {
            if (it.marginEnd != chipGap) { it.marginEnd = chipGap; btnScale.layoutParams = it }
        }
        val transEnd = if (narrow) chipGap else 0
        (btnTranslate.layoutParams as? ViewGroup.MarginLayoutParams)?.let {
            if (it.marginEnd != transEnd) { it.marginEnd = transEnd; btnTranslate.layoutParams = it }
        }

        val chipPad = ((if (veryNarrow) 4 else if (narrow) 5 else if (compact) 6 else 9) * d).toInt()
        btnGemini.setPadding(chipPad, 0, chipPad, 0)
        btnScale.setPadding(chipPad, 0, chipPad, 0)
        val scaleMinW = ((if (veryNarrow) 32 else if (narrow) 36 else 46) * d).toInt()
        btnScale.minWidth = scaleMinW
        btnScale.minimumWidth = scaleMinW
        btnTranslate.setPadding(chipPad, 0, chipPad, 0)
        btnTranslate.minimumWidth = ((if (veryNarrow) 34 else if (narrow) 38 else 48) * d).toInt()
        updateTranslateButton()
    }

    private fun showErrorDialog() {
        if (isFinishing || isDestroyed || activityDestroyed || window?.decorView?.windowToken == null) return
        if (!mainWebViewDead && isSupportedUrl(webView.url)) sendMathAction("blur", "")
        if (mathPadVisible) setMathPadVisible(false, false, false)
        runCatching { activeDialog?.dismiss() }
        val themeRes = if (prefs.darkMode) R.style.Theme_MathAcademy_Dialog_Alert_Dark else R.style.Theme_MathAcademy_Dialog_Alert_Light
        val dlg = AlertDialog.Builder(ContextThemeWrapper(this, themeRes))
            .setTitle("Ошибка перевода")
            .setMessage(lastError)
            .setPositiveButton("Повторить перевод") { _, _ ->
                lastError = ""
                updateTranslateButton()
                if (!mainWebViewDead && isSupportedUrl(webView.url)) {
                    dispatchToPage(JSONObject().put("type", "retry"))
                }
            }
            .setNeutralButton("Настройки") { _, _ -> showSettingsDialog() }
            .setNegativeButton("Выкл. перевод") { _, _ ->
                lastError = ""
                if (!mainWebViewDead && isSupportedUrl(webView.url)) {
                    dispatchToPage(JSONObject().put("type", "setTranslate").put("on", false))
                } else {
                    translateEnabled = false
                    prefs.autoTranslate = false
                    updateTranslateButton()
                }
            }
            .create()
        dlg.setOnDismissListener { if (activeDialog === dlg) activeDialog = null }
        activeDialog = dlg
        runCatching { dlg.show() }.onFailure { if (activeDialog === dlg) activeDialog = null }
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
                chipActiveRipple = Color.parseColor("#26000000"),
                dotOk = Color.parseColor("#22C55E"),
                dotBusy = Color.parseColor("#38BDF8"),
                dotErr = Color.parseColor("#EF4444"),
                dotOff = Color.parseColor("#52525B"),
                trackBg = Color.parseColor("#3F3F46"),
                switchOffThumb = Color.parseColor("#A1A1AA"),
                ripple = Color.parseColor("#33FFFFFF")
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
                chipActiveRipple = Color.parseColor("#33FFFFFF"),
                dotOk = Color.parseColor("#16A34A"),
                dotBusy = Color.parseColor("#2563EB"),
                dotErr = Color.parseColor("#DC2626"),
                dotOff = Color.parseColor("#A1A1AA"),
                trackBg = Color.parseColor("#D4D4D8"),
                switchOffThumb = Color.parseColor("#FFFFFF"),
                ripple = Color.parseColor("#1F000000")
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
                chipActiveRipple = Color.parseColor("#33FFFFFF"),
                dotOk = Color.parseColor("#22C55E"),
                dotBusy = Color.parseColor("#60A5FA"),
                dotErr = Color.parseColor("#F87171"),
                dotOff = Color.parseColor("#6B7280"),
                trackBg = Color.parseColor("#4B5563"),
                switchOffThumb = Color.parseColor("#D1D5DB"),
                ripple = Color.parseColor("#33FFFFFF")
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
                chipActiveRipple = Color.parseColor("#33FFFFFF"),
                dotOk = Color.parseColor("#16A34A"),
                dotBusy = Color.parseColor("#2563EB"),
                dotErr = Color.parseColor("#DC2626"),
                dotOff = Color.parseColor("#9CA3AF"),
                trackBg = Color.parseColor("#CBD5E1"),
                switchOffThumb = Color.parseColor("#FFFFFF"),
                ripple = Color.parseColor("#1F000000")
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

    private fun makeRippleBox(fill: Int, stroke: Int, radiusDp: Float, rippleColor: Int): RippleDrawable {
        val d = resources.displayMetrics.density
        val content = makeBorderedBox(fill, stroke, radiusDp)
        val mask = GradientDrawable().apply {
            setColor(Color.WHITE)
            cornerRadius = radiusDp * d
        }
        return RippleDrawable(ColorStateList.valueOf(rippleColor), content, mask)
    }

    private fun applyChromeTheme(dark: Boolean) {
        scalePopup?.dismiss()
        scalePopup = null
        val p = chromePalette(dark)
        val iconTint = ColorStateList.valueOf(p.icon)

        rootLayout.setBackgroundColor(p.bg)
        topBar.setBackgroundColor(p.bg)
        divider.setBackgroundColor(p.border)
        if (!mainWebViewDead) webView.setBackgroundColor(p.bg)
        progressBar.progressTintList = ColorStateList.valueOf(p.accent)

        navCluster.background = makeBorderedBox(p.surface, p.border, 8f)
        navSep1.setBackgroundColor(p.border)
        navSep2.setBackgroundColor(p.border)
        btnBack.imageTintList = iconTint
        btnReload.imageTintList = iconTint
        btnHome.imageTintList = iconTint
        updateBackButton(!mainWebViewDead && webView.canGoBack())

        btnScale.background = makeRippleBox(p.surface, p.border, 8f, p.ripple)
        btnScale.setTextColor(p.fg)
        btnTranslate.background = makeRippleBox(p.surface, p.border, 8f, p.ripple)
        tvTranslateLabel.setTextColor(p.fg)
        btnNetStatus.background = makeRippleBox(p.surface, p.border, 8f, p.ripple)
        tvNetLabel.setTextColor(p.fg)
        topBarSep.setBackgroundColor(p.border)

        netErrorOverlay.setBackgroundColor(p.bg)
        netErrorCard.background = makeBorderedBox(p.surface, p.borderStrong, 14f)
        tvNetErrorTitle.setTextColor(p.fg)
        tvNetErrorDetail.setTextColor(p.fgMuted)
        btnNetErrorBack.background = makeRippleBox(p.surfaceAlt, p.border, 8f, p.ripple)
        btnNetErrorBack.setTextColor(p.fg)
        btnNetErrorRetry.background = makeRippleBox(p.chipActiveBg, p.chipActiveBg, 8f, p.chipActiveRipple)
        btnNetErrorRetry.setTextColor(p.chipActiveFg)

        updateNetworkStatusIndicator()

        btnDark.setImageResource(if (dark) R.drawable.ic_sun else R.drawable.ic_moon)
        btnDark.imageTintList = iconTint
        btnFullscreen.imageTintList = iconTint
        btnSettings.imageTintList = iconTint

        btnExitFullscreen.background = makeRippleBox(p.surface, p.borderStrong, 12f, p.ripple)
        btnExitFullscreen.imageTintList = iconTint

        updateGeminiToggleStyle()
        updateTranslateButton()

        geminiPanel.background = makeBorderedBox(p.surface, p.borderStrong, 14f)
        geminiDivider.setBackgroundColor(p.border)
        geminiHeaderSep.setBackgroundColor(p.border)
        ivGemTitleIcon.imageTintList = ColorStateList.valueOf(p.accent)
        tvGemTitle.setTextColor(p.fg)
        tvGemZoom.setTextColor(p.fgMuted)
        if (!geminiShotFeedbackActive) {
            btnGemShot.imageTintList = ColorStateList.valueOf(p.accent)
        }
        btnGemWide.imageTintList = iconTint
        btnGemReload.imageTintList = iconTint
        btnGemClose.imageTintList = iconTint
        sbGemZoom.thumbTintList = ColorStateList.valueOf(p.fg)
        sbGemZoom.progressTintList = ColorStateList.valueOf(p.accent)
        sbGemZoom.progressBackgroundTintList = ColorStateList.valueOf(p.trackBg)
        geminiProgress.progressTintList = ColorStateList.valueOf(p.accent)
        geminiWebView?.setBackgroundColor(p.surface)
        geminiPopupWebView?.setBackgroundColor(p.surface)

        mathPadContainer.setBackgroundColor(p.surface)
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
        if (geminiPanelOpen) {
            btnGemini.background = makeRippleBox(p.chipActiveBg, p.chipActiveBg, 8f, p.chipActiveRipple)
            ivGeminiIcon.imageTintList = ColorStateList.valueOf(p.chipActiveFg)
            tvGeminiLabel.setTextColor(p.chipActiveFg)
        } else {
            btnGemini.background = makeRippleBox(p.surface, p.border, 8f, p.ripple)
            ivGeminiIcon.imageTintList = ColorStateList.valueOf(p.accent)
            tvGeminiLabel.setTextColor(p.fg)
        }
    }

    private fun updateTranslateButton() {
        val p = chromePalette(prefs.darkMode)
        val showErr = translateEnabled && lastError.isNotBlank()
        val dotColor = when {
            !translateEnabled -> p.dotOff
            showErr -> p.dotErr
            inFlightCount > 0 -> p.dotBusy
            else -> p.dotOk
        }
        viewTranslateDot.backgroundTintList = ColorStateList.valueOf(dotColor)
        val compactLabel = (topBar.width.takeIf { it > 0 } ?: lastTopBarW.takeIf { it > 0 } ?: resources.displayMetrics.widthPixels) /
            resources.displayMetrics.density.coerceAtLeast(1f) < 385f
        tvTranslateLabel.text = when {
            !translateEnabled -> "EN"
            showErr -> "RU!"
            inFlightCount > 0 && !compactLabel -> "RU·$inFlightCount"
            else -> "RU"
        }
        tvTranslateLabel.setTextColor(if (translateEnabled) p.fg else p.fgMuted)
        if (showErr) {
            tvTitle.text = "Ошибка: $lastError"
            tvTitle.setTextColor(p.dotErr)
            tvTitle.isClickable = true
            tvTitle.setBackgroundResource(R.drawable.bg_chrome_icon_btn)
        } else {
            tvTitle.setTextColor(p.fgMuted)
            tvTitle.isClickable = false
            tvTitle.background = null
            tvTitle.text = (if (!mainWebViewDead) webView.title else null)?.takeIf { it.isNotBlank() } ?: "MathAcademy"
        }
    }

    private fun schedulePostNavigationSync() {
        if (!mainWebViewDead && isSupportedUrl(webView.url)) {
            webView.evaluateJavascript(
                "window.__matDraw && window.__matDraw.syncNative && window.__matDraw.syncNative();",
                null
            )
        }
        mainHandler.postDelayed({
            if (activityDestroyed || mainWebViewDead) return@postDelayed
            updateBackButton(webView.canGoBack())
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
        val px = cachedWebViewWidthPx.takeIf { it > 0 } ?: resources.displayMetrics.widthPixels
        val density = resources.displayMetrics.density.coerceAtLeast(1f)
        return px / density
    }

    private fun applyPageScale(scalePercent: Int, target: WebView = webView) {
        val clamped = scalePercent.coerceIn(55, 140)
        btnScale.text = "$clamped%"
        if (mainWebViewDead && target === webView) return
        val dpW = webViewDpWidth()
        target.evaluateJavascript(
            "window.__matSetPageScale && window.__matSetPageScale($clamped, $dpW);",
            null
        )
    }

    private fun showScalePopup() {
        if (isFinishing || isDestroyed || activityDestroyed || window?.decorView?.windowToken == null) return
        if (!mainWebViewDead && isSupportedUrl(webView.url)) sendMathAction("blur", "")
        if (mathPadVisible) setMathPadVisible(false, false, false)
        scalePopup?.let {
            if (it.isShowing) {
                runCatching { it.dismiss() }
                scalePopup = null
                return
            }
        }

        val p = chromePalette(prefs.darkMode)
        val density = resources.displayMetrics.density
        fun dp(v: Int): Int = (v * density + 0.5f).toInt()
        val rootW = rootLayout.width.takeIf { it > 0 } ?: resources.displayMetrics.widthPixels
        val availW = (rootW - rootLayout.paddingLeft - rootLayout.paddingRight).coerceAtLeast(dp(180))
        val popupW = minOf(dp(280), (availW - dp(16)).coerceAtLeast(dp(180)))

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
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
            layoutParams = LinearLayout.LayoutParams(0, dp(28), 1f)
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

        val popup = PopupWindow(container, popupW, ViewGroup.LayoutParams.WRAP_CONTENT, true).apply {
            setBackgroundDrawable(makeBorderedBox(p.surface, p.borderStrong, 12f))
            isOutsideTouchable = true
            elevation = dp(14).toFloat()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) setIsLaidOutInScreen(true)
            setOnDismissListener { scalePopup = null }
        }
        scalePopup = popup

        // Position explicitly in screen coordinates on API 29+ (matching setIsLaidOutInScreen(true)) or window coordinates on API < 29
        val anchorLoc = IntArray(2)
        val rootLoc = IntArray(2)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            btnScale.getLocationOnScreen(anchorLoc)
            rootLayout.getLocationOnScreen(rootLoc)
        } else {
            btnScale.getLocationInWindow(anchorLoc)
            rootLayout.getLocationInWindow(rootLoc)
        }
        val minLeft = rootLoc[0] + rootLayout.paddingLeft + dp(8)
        val maxLeft = (rootLoc[0] + rootW - rootLayout.paddingRight - popupW - dp(8)).coerceAtLeast(minLeft)
        val idealLeft = anchorLoc[0] + btnScale.width / 2 - popupW / 2
        val clampedLeft = idealLeft.coerceIn(minLeft, maxLeft)
        val topY = anchorLoc[1] + btnScale.height + dp(6)
        runCatching { popup.showAtLocation(rootLayout, Gravity.TOP or Gravity.LEFT, clampedLeft, topY) }
            .onFailure { scalePopup = null }
    }

    private fun dispatchToPage(msg: JSONObject) {
        if (mainWebViewDead) return
        val arg = JSONObject.quote(msg.toString())
        webView.evaluateJavascript(
            "window.__matDispatch ? window.__matDispatch($arg) : '{}'"
        ) { raw ->
            if (raw != null && raw != "null" && !activityDestroyed) {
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
        if (isFinishing || activityDestroyed) return
        if (!mainWebViewDead && isSupportedUrl(webView.url)) sendMathAction("blur", "")
        if (mathPadVisible) setMathPadVisible(false, false, false)
        activeDialog?.dismiss()
        val dark = prefs.darkMode
        val p = chromePalette(dark)
        val themeRes = if (dark) R.style.Theme_MathAcademy_Dialog_Sheet_Dark else R.style.Theme_MathAcademy_Dialog_Sheet_Light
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
        val tDiv4 = view.findViewById<View>(R.id.toggleDiv4)

        val cbAuto = view.findViewById<SwitchCompat>(R.id.cbAutoTranslate)
        val cbWinter = view.findViewById<SwitchCompat>(R.id.cbWinterTheme)
        val cbFrontBuffer = view.findViewById<SwitchCompat>(R.id.cbFrontBufferInk)
        val cbStylusOnly = view.findViewById<SwitchCompat>(R.id.cbStylusOnly)
        val cbLowNet = view.findViewById<SwitchCompat>(R.id.cbLowNetworkMode)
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

        root.background = makeBorderedBox(p.surface, p.borderStrong, 16f)
        tvTitleDlg.setTextColor(p.fg)
        btnClose.imageTintList = ColorStateList.valueOf(p.icon)
        headerDiv.setBackgroundColor(p.border)
        footerDiv.setBackgroundColor(p.border)
        tDiv1.setBackgroundColor(p.border)
        tDiv2.setBackgroundColor(p.border)
        tDiv3.setBackgroundColor(p.border)
        tDiv4.setBackgroundColor(p.border)

        listOf(lblGeneral, lblScale, lblApi, lblDsKey, lblDsModel, tvCache).forEach { it.setTextColor(p.fgMuted) }
        listOf(cardToggles, cardScale, cardApi).forEach { it.background = makeBorderedBox(p.surfaceAlt, p.border, 12f) }

        fun makeSwitchThumbDrawable(): StateListDrawable {
            val d = resources.displayMetrics.density
            val sz = (22 * d + 0.5f).toInt()
            val inset = (2 * d + 0.5f).toInt()
            fun ovalLayer(color: Int): LayerDrawable {
                val oval = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(color)
                    setSize(sz - inset * 2, sz - inset * 2)
                }
                return LayerDrawable(arrayOf(oval)).apply {
                    setLayerInset(0, inset, inset, inset, inset)
                }
            }
            return StateListDrawable().apply {
                addState(intArrayOf(android.R.attr.state_checked), ovalLayer(Color.WHITE))
                addState(intArrayOf(), ovalLayer(p.switchOffThumb))
            }
        }
        val trackTint = ColorStateList(
            arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()),
            intArrayOf(p.accent, p.trackBg)
        )
        listOf(cbAuto, cbWinter, cbFrontBuffer, cbStylusOnly, cbLowNet).forEach { sw ->
            sw.setTextColor(p.fg)
            sw.thumbTintList = null
            sw.thumbDrawable = makeSwitchThumbDrawable()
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

        btnClear.background = makeRippleBox(p.surface, p.borderStrong, 8f, p.ripple)
        btnClear.setTextColor(p.fg)
        btnCancel.background = makeRippleBox(p.surfaceAlt, p.border, 8f, p.ripple)
        btnCancel.setTextColor(p.fgMuted)
        btnSave.background = makeRippleBox(p.chipActiveBg, p.chipActiveBg, 8f, p.chipActiveRipple)
        btnSave.setTextColor(p.chipActiveFg)

        cbAuto.isChecked = prefs.autoTranslate
        cbWinter.isChecked = prefs.winterMode
        cbFrontBuffer.isChecked = prefs.frontBufferInk
        cbStylusOnly.isChecked = prefs.stylusOnlyMode
        cbLowNet.isChecked = prefs.lowNetworkMode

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
                if (fromUser && !mainWebViewDead) webView.settings.textZoom = z
            }
            override fun onStartTrackingTouch(seekBar: SeekBar?) = Unit
            override fun onStopTrackingTouch(seekBar: SeekBar?) = Unit
        })

        if (prefs.hasCustomGeminiKey()) etDsKey.setText(prefs.geminiKey)
        else if (prefs.geminiKey.isNotBlank()) etDsKey.hint = "Встроенный ключ активен"

        etDsModel.setText(prefs.geminiModel)

        tvCache.text = "Кэш: …"
        safeExecute(fastExecutor) {
            val count = cacheDb.count()
            runOnUiThread { if (!activityDestroyed) tvCache.text = "Кэш: $count фрагментов" }
        }
        btnClear.setOnClickListener {
            safeExecute(fastExecutor) {
                cacheDb.clear()
                runOnUiThread {
                    if (!activityDestroyed) {
                        tvCache.text = "Кэш: 0 фрагментов"
                        if (!mainWebViewDead && isSupportedUrl(webView.url)) {
                            dispatchToPage(JSONObject().put("type", "clearCache"))
                        }
                        Toast.makeText(this, "Кэш переводов очищен", Toast.LENGTH_SHORT).show()
                    }
                }
            }
        }

        val dialog = AppCompatDialog(themedCtx, themeRes).apply {
            supportRequestWindowFeature(Window.FEATURE_NO_TITLE)
            setContentView(view)
            setCanceledOnTouchOutside(true)
        }
        dialog.window?.let { win ->
            win.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            @Suppress("DEPRECATION")
            win.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        }

        val scroll = view.findViewById<ScrollView>(R.id.settingsScroll)
        val origScrollPadTop = scroll.paddingTop
        val origScrollPadBottom = scroll.paddingBottom
        val visFrame = Rect()
        var dlgImeBottom = 0
        fun resizeSettingsWindow() {
            if (!dialog.isShowing || activityDestroyed) return
            val win = dialog.window ?: return
            val d = resources.displayMetrics.density
            val availW: Int
            val availH: Int
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val wm = windowManager.currentWindowMetrics
                val b = wm.bounds
                val sysIns = wm.windowInsets.getInsets(
                    android.view.WindowInsets.Type.systemBars() or
                        android.view.WindowInsets.Type.displayCutout()
                )
                val actImeBottom = wm.windowInsets.getInsets(android.view.WindowInsets.Type.ime()).bottom
                val bottomInset = maxOf(sysIns.bottom, actImeBottom, dlgImeBottom)
                availW = (b.width() - sysIns.left - sysIns.right).coerceAtLeast((200 * d).toInt())
                availH = (b.height() - sysIns.top - bottomInset).coerceAtLeast((140 * d).toInt())
            } else {
                win.decorView.getWindowVisibleDisplayFrame(visFrame)
                if (visFrame.width() <= 0 || visFrame.height() <= 0) {
                    window.decorView.getWindowVisibleDisplayFrame(visFrame)
                }
                val baseW = visFrame.width().takeIf { it > 0 } ?: resources.displayMetrics.widthPixels
                val baseH = visFrame.height().takeIf { it > 0 } ?: resources.displayMetrics.heightPixels
                availW = baseW.coerceAtLeast((200 * d).toInt())
                availH = baseH.coerceAtLeast((140 * d).toInt())
            }
            val tightH = availH < (280 * d).toInt()
            val desiredPadV = if (tightH) (4 * d).toInt() else origScrollPadTop
            val desiredPadB = if (tightH) (4 * d).toInt() else origScrollPadBottom
            if (scroll.paddingTop != desiredPadV || scroll.paddingBottom != desiredPadB) {
                scroll.setPadding(scroll.paddingLeft, desiredPadV, scroll.paddingRight, desiredPadB)
            }
            val maxW = (460 * d).toInt().coerceAtMost((availW * 0.92f).toInt())
            val maxH = if (tightH) {
                (availH - (8 * d).toInt()).coerceAtLeast((140 * d).toInt())
            } else {
                minOf((availH * 0.90f).toInt(), (availH - (16 * d).toInt()).coerceAtLeast((140 * d).toInt()))
            }.coerceAtMost(availH)
            val contentChild = scroll.getChildAt(0)
            var desiredH = maxH
            if (contentChild != null) {
                val innerW = (maxW - scroll.paddingLeft - scroll.paddingRight).coerceAtLeast(0)
                contentChild.measure(
                    View.MeasureSpec.makeMeasureSpec(innerW, View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
                )
                val chromeH = (104 * d).toInt() + scroll.paddingTop + scroll.paddingBottom
                desiredH = minOf(maxH, contentChild.measuredHeight + chromeH)
            }
            val attrs = win.attributes
            if (attrs.width != maxW || attrs.height != desiredH) {
                runCatching { win.setLayout(maxW, desiredH) }
            }
        }

        var lastRootW = rootLayout.width
        var lastRootH = rootLayout.height
        var lastRootPadL = rootLayout.paddingLeft
        var lastRootPadT = rootLayout.paddingTop
        var lastRootPadR = rootLayout.paddingRight
        var lastRootPadB = rootLayout.paddingBottom
        val rootResizeListener = View.OnLayoutChangeListener { v, left, top, right, bottom, _, _, _, _ ->
            val w = right - left
            val h = bottom - top
            if (w != lastRootW || h != lastRootH ||
                v.paddingLeft != lastRootPadL || v.paddingTop != lastRootPadT ||
                v.paddingRight != lastRootPadR || v.paddingBottom != lastRootPadB
            ) {
                lastRootW = w
                lastRootH = h
                lastRootPadL = v.paddingLeft
                lastRootPadT = v.paddingTop
                lastRootPadR = v.paddingRight
                lastRootPadB = v.paddingBottom
                if (dialog.isShowing && !activityDestroyed) {
                    rootLayout.post { resizeSettingsWindow() }
                }
            }
        }
        rootLayout.addOnLayoutChangeListener(rootResizeListener)
        val cb = { resizeSettingsWindow() }
        settingsResizeCallback = cb

        var saved = false
        dialog.setOnDismissListener {
            rootLayout.removeOnLayoutChangeListener(rootResizeListener)
            if (settingsResizeCallback === cb) settingsResizeCallback = null
            if (activeDialog === dialog) activeDialog = null
            if (!saved && !activityDestroyed) {
                applyPageScale(prefs.pageScale)
                if (!mainWebViewDead) webView.settings.textZoom = prefs.textZoom
            }
        }
        btnClose.setOnClickListener { dialog.dismiss() }
        btnCancel.setOnClickListener { dialog.dismiss() }
        btnSave.setOnClickListener {
            saved = true
            val autoChanged = prefs.autoTranslate != cbAuto.isChecked
            prefs.autoTranslate = cbAuto.isChecked
            if (autoChanged) {
                translateEnabled = cbAuto.isChecked
                updateTranslateButton()
                if (!mainWebViewDead && isSupportedUrl(webView.url)) {
                    val autoVal = if (cbAuto.isChecked) "1" else "0"
                    webView.evaluateJavascript("try{localStorage.setItem('mat-auto','$autoVal');}catch(e){}", null)
                    dispatchToPage(JSONObject().put("type", "setTranslate").put("on", cbAuto.isChecked))
                }
            }

            val winterChanged = prefs.winterMode != cbWinter.isChecked
            val lowNetChanged = prefs.lowNetworkMode != cbLowNet.isChecked
            prefs.winterMode = cbWinter.isChecked
            prefs.frontBufferInk = cbFrontBuffer.isChecked
            prefs.stylusOnlyMode = cbStylusOnly.isChecked
            prefs.lowNetworkMode = cbLowNet.isChecked
            inkOverlay.setFrontBufferEnabled(prefs.frontBufferInk)
            inkHost.stylusOnlyMode = prefs.stylusOnlyMode
            if (lowNetChanged) syncLowNetworkMode()
            if (winterChanged) {
                applyChromeTheme(prefs.darkMode)
                if (!mainWebViewDead && isSupportedUrl(webView.url)) {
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
            if (!mainWebViewDead) webView.settings.textZoom = newZoom

            val prevKey = prefs.geminiKey
            val prevModel = prefs.geminiModel
            val gemKeyInput = etDsKey.text.toString().trim()
            if (gemKeyInput.isNotEmpty() || prefs.hasCustomGeminiKey()) {
                prefs.geminiKey = gemKeyInput
            }
            prefs.geminiModel = etDsModel.text.toString().trim().ifEmpty { "gemini-4-helium" }
            if (prefs.geminiKey != prevKey || prefs.geminiModel != prevModel) {
                engine.onConfigChanged()
            }
            dialog.dismiss()
        }

        if (isFinishing || isDestroyed || activityDestroyed || window?.decorView?.windowToken == null) return
        activeDialog = dialog
        runCatching { dialog.show() }.onFailure {
            if (activeDialog === dialog) activeDialog = null
            return
        }
        dialog.window?.decorView?.let { decor ->
            ViewCompat.setOnApplyWindowInsetsListener(decor) { _, insets ->
                val nextIme = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
                if (nextIme != dlgImeBottom) {
                    dlgImeBottom = nextIme
                    decor.post { resizeSettingsWindow() }
                }
                insets
            }
        }
        resizeSettingsWindow()
    }

    // ==================== URL ALLOWLISTS (STRICT HTTPS) ====================

    private fun isMathAcademyUrl(url: String?): Boolean {
        val uri = Uri.parse(url ?: return false)
        if (!uri.scheme.equals("https", ignoreCase = true)) return false
        val host = uri.host?.lowercase() ?: return false
        return host == "mathacademy.com" || host.endsWith(".mathacademy.com")
    }

    private fun isArxivUrl(url: String?): Boolean {
        val uri = Uri.parse(url ?: return false)
        if (!uri.scheme.equals("https", ignoreCase = true)) return false
        val host = uri.host?.lowercase() ?: return false
        return host == "arxiv.org" || host.endsWith(".arxiv.org")
    }

    private fun isSupportedUrl(url: String?): Boolean = isMathAcademyUrl(url) || isArxivUrl(url)

    private fun isAllowedGoogleOrGeminiHost(host: String): Boolean {
        if (host == "google" || host.endsWith(".google")) return true
        if (GOOGLE_TLD_REGEX.matches(host)) return true
        return GEMINI_EXTRA_HOSTS.any { host == it || host.endsWith(".$it") }
    }

    private fun isInAppHost(host: String): Boolean {
        if (host == "mathacademy.com" || host.endsWith(".mathacademy.com")) return true
        if (host == "arxiv.org" || host.endsWith(".arxiv.org")) return true
        if (GOOGLE_TLD_REGEX.matches(host)) return true
        return MAIN_AUTH_HOSTS.any { host == it || host.endsWith(".$it") }
    }

    private fun isBridgeAuthorized(token: String?): Boolean {
        if (token == null || activityDestroyed) return false
        return MessageDigest.isEqual(token.toByteArray(Charsets.UTF_8), bridgeTokenBytes)
    }

    // ==================== LTE / NETWORK RESILIENCE & ERROR OVERLAY ====================

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val wasOffline = !networkOnline
            networkOnline = true
            SharedNetworkStack.onNetworkChanged()
            refreshNetworkCapabilities()
            runOnUiThread {
                if (activityDestroyed) return@runOnUiThread
                updateNetworkStatusIndicator()
                if (netErrorOverlay.visibility == View.VISIBLE) {
                    retryMainFrameNow()
                } else if ((wasOffline || lastError.isNotBlank()) && translateEnabled && !mainWebViewDead && isSupportedUrl(webView.url)) {
                    lastError = ""
                    updateTranslateButton()
                    dispatchToPage(JSONObject().put("type", "retry"))
                }
            }
        }

        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            networkOnline = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            networkHasVpn = caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
            networkIsCellular = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
            BlindTcpProxy.syncState(prefs.lowNetworkMode && networkHasVpn)
            runOnUiThread {
                if (!activityDestroyed) updateNetworkStatusIndicator()
            }
        }

        override fun onLost(network: Network) {
            refreshNetworkCapabilities()
            runOnUiThread {
                if (!activityDestroyed) updateNetworkStatusIndicator()
            }
        }
    }

    private fun setupNetworkMonitoring() {
        BlindTcpProxy.onAutoDisabled = {
            runOnUiThread {
                if (!activityDestroyed) updateNetworkStatusIndicator()
            }
        }
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        connectivityManager = cm
        refreshNetworkCapabilities()
        try {
            cm.registerDefaultNetworkCallback(networkCallback)
            networkCallbackRegistered = true
        } catch (_: Throwable) {
            networkCallbackRegistered = false
        }
    }

    private fun refreshNetworkCapabilities() {
        val cm = connectivityManager ?: return
        try {
            val active = cm.activeNetwork
            val caps = if (active != null) cm.getNetworkCapabilities(active) else null
            networkOnline = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
            networkHasVpn = caps?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
            networkIsCellular = caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true
            BlindTcpProxy.syncState(prefs.lowNetworkMode && networkHasVpn)
        } catch (_: Throwable) {
        }
    }

    private fun syncLowNetworkMode() {
        BlindTcpProxy.syncState(prefs.lowNetworkMode && networkHasVpn)
        updateNetworkStatusIndicator()
        if (!mainWebViewDead && isSupportedUrl(webView.url)) {
            dispatchToPage(JSONObject().put("type", "setLowNet").put("on", prefs.lowNetworkMode))
        }
    }

    private fun updateNetworkStatusIndicator() {
        val p = chromePalette(prefs.darkMode)
        val showChip = !networkOnline || prefs.lowNetworkMode || networkHasVpn || networkIsCellular
        if (!showChip) {
            btnNetStatus.visibility = View.GONE
            return
        }
        btnNetStatus.visibility = View.VISIBLE
        val dotColor: Int
        val label: String
        when {
            !networkOnline -> {
                dotColor = p.dotErr
                label = "Офлайн"
            }
            prefs.lowNetworkMode && BlindTcpProxy.isActive() -> {
                dotColor = p.dotOk
                label = "LTE+"
            }
            prefs.lowNetworkMode -> {
                dotColor = p.dotBusy
                label = "LTE"
            }
            networkHasVpn -> {
                dotColor = p.dotBusy
                label = "VPN"
            }
            else -> {
                dotColor = p.dotOk
                label = "4G"
            }
        }
        viewNetDot.backgroundTintList = ColorStateList.valueOf(dotColor)
        tvNetLabel.text = label
    }

    private fun isTransientWebError(code: Int): Boolean = when (code) {
        WebViewClient.ERROR_TIMEOUT,
        WebViewClient.ERROR_HOST_LOOKUP,
        WebViewClient.ERROR_CONNECT,
        WebViewClient.ERROR_IO,
        WebViewClient.ERROR_FAILED_SSL_HANDSHAKE,
        WebViewClient.ERROR_PROXY_AUTHENTICATION,
        WebViewClient.ERROR_UNKNOWN -> true
        else -> false
    }

    private fun showNetErrorOverlay(url: String, detail: String) {
        failedMainFrameUrl = url
        mainErrorRetryRunnable?.let { mainHandler.removeCallbacks(it) }
        mainErrorRetryRunnable = null

        val delaysMs = longArrayOf(1500L, 3500L, 6000L)
        val attempt = mainErrorRetryAttempt
        val reason = detail.ifBlank { "Таймаут или обрыв соединения" }
        tvNetErrorTitle.text = if (!networkOnline) "Нет подключения к сети" else "Связь временно пропала"
        if (attempt < delaysMs.size && networkOnline) {
            val delayMs = delaysMs[attempt]
            val sec = "%.1f".format(delayMs / 1000.0)
            tvNetErrorDetail.text = "$reason\nАвтоповтор через $sec с…"
            mainErrorRetryAttempt++
            val r = Runnable {
                if (!activityDestroyed && netErrorOverlay.visibility == View.VISIBLE) {
                    retryMainFrameNow()
                }
            }
            mainErrorRetryRunnable = r
            mainHandler.postDelayed(r, delayMs)
        } else {
            tvNetErrorDetail.text = "$reason\nНажмите «Повторить» или дождитесь восстановления связи."
        }
        netErrorOverlay.visibility = View.VISIBLE
        netErrorOverlay.bringToFront()
    }

    private fun hideNetErrorOverlay() {
        mainErrorRetryRunnable?.let { mainHandler.removeCallbacks(it) }
        mainErrorRetryRunnable = null
        mainErrorRetryAttempt = 0
        failedMainFrameUrl = null
        if (netErrorOverlay.visibility != View.GONE) {
            netErrorOverlay.visibility = View.GONE
        }
    }

    private fun retryMainFrameNow() {
        mainErrorRetryRunnable?.let { mainHandler.removeCallbacks(it) }
        mainErrorRetryRunnable = null
        val target = failedMainFrameUrl ?: mainFrameUrl ?: Prefs.HOME_URL
        if (mainWebViewDead) ensureLiveMainWebView()
        tvNetErrorDetail.text = "Переподключение…"
        webView.loadUrl(target)
    }

    // ==================== NATIVE JS BRIDGE (TOKEN-AUTHENTICATED, NON-PRIVATE FOR R8) ====================

    inner class NativeBridge {
        @JavascriptInterface
        fun getBootConfig(token: String?): String {
            if (!isBridgeAuthorized(token)) return ""
            return JSONObject()
                .put("theme", prefs.currentThemeName())
                .put("dark", prefs.darkMode)
                .put("auto", prefs.autoTranslate)
                .put("lang", prefs.targetLang)
                .put("scale", prefs.pageScale)
                .put("dpW", webViewDpWidth().toDouble())
                .put("sysIme", prefs.mathPadSystemIme)
                .put("lowNet", prefs.lowNetworkMode)
                .put("assetVer", MatAssetStore.getAssetVersionTag())
                .put("hasXp", prefs.hasSavedXp())
                .put("xpCount", prefs.xpCount)
                .put("xpGoal", prefs.xpGoal)
                .toString()
        }

        @JavascriptInterface
        fun savePageInk(token: String?, pageKey: String, json: String) {
            if (!isBridgeAuthorized(token) || !isSupportedUrl(mainFrameUrl)) return
            inkDraftStore.save(pageKey, json)
        }

        @JavascriptInterface
        fun loadPageInk(token: String?, pageKey: String): String {
            if (!isBridgeAuthorized(token) || !isSupportedUrl(mainFrameUrl)) return ""
            return inkDraftStore.load(pageKey)
        }

        @JavascriptInterface
        fun cacheGetMem(token: String?, sourcesJson: String): String {
            if (!isBridgeAuthorized(token)) return "[]"
            return try {
                val arr = JSONArray(sourcesJson)
                val sources = List(arr.length()) { arr.optString(it) }
                engine.cacheGetMem(sources).toString()
            } catch (_: Exception) {
                "[]"
            }
        }

        @JavascriptInterface
        fun postMessage(token: String?, id: String, msgJson: String) {
            if (!isBridgeAuthorized(token) || !isSupportedUrl(mainFrameUrl)) return
            val navGen = pageNavGen.get()
            val type = try {
                JSONObject(msgJson).optString("type")
            } catch (_: Exception) {
                ""
            }
            val exec = when (type) {
                "translate", "explain" -> netExecutor
                "cacheGet" -> cacheExecutor
                else -> fastExecutor
            }
            safeExecute(exec) {
                val reply: JSONObject = try {
                    handleBridgeMessage(JSONObject(msgJson))
                } catch (e: Throwable) {
                    JSONObject().put("ok", false).put("error", e.message ?: e.toString())
                }
                val safeJson = reply.toString()
                    .replace("\u2028", "\\u2028")
                    .replace("\u2029", "\\u2029")
                val quotedId = JSONObject.quote(id)
                runOnUiThread {
                    if (!activityDestroyed && !mainWebViewDead && pageNavGen.get() == navGen && isSupportedUrl(mainFrameUrl) && isSupportedUrl(webView.url)) {
                        webView.evaluateJavascript(
                            "window.__matResolveObj && window.__matResolveObj($quotedId, $safeJson);",
                            null
                        )
                    }
                }
            }
        }

        @JavascriptInterface
        fun onState(token: String?, stateJson: String) {
            if (!isBridgeAuthorized(token) || !isSupportedUrl(mainFrameUrl)) return
            val navGen = pageNavGen.get()
            runOnUiThread {
                if (activityDestroyed || mainWebViewDead || pageNavGen.get() != navGen || !isSupportedUrl(mainFrameUrl) || !isSupportedUrl(webView.url)) return@runOnUiThread
                try { applyPageState(JSONObject(stateJson)) } catch (_: Exception) {}
            }
        }

        @JavascriptInterface
        fun onDrawState(token: String?, stateJson: String) {
            if (!isBridgeAuthorized(token) || !isSupportedUrl(mainFrameUrl)) return
            val navGen = pageNavGen.get()
            runOnUiThread {
                if (activityDestroyed || mainWebViewDead || pageNavGen.get() != navGen || !isSupportedUrl(mainFrameUrl) || !isSupportedUrl(webView.url)) return@runOnUiThread
                try { inkHost.updateDrawState(JSONObject(stateJson)) } catch (_: Exception) {}
            }
        }

        @JavascriptInterface
        fun onViewportMetrics(token: String?, metricsJson: String) {
            if (!isBridgeAuthorized(token) || !isSupportedUrl(mainFrameUrl)) return
            val navGen = pageNavGen.get()
            val obj = try { JSONObject(metricsJson) } catch (_: Exception) { return }
            runOnUiThread {
                if (activityDestroyed || mainWebViewDead || pageNavGen.get() != navGen || !isSupportedUrl(mainFrameUrl) || !isSupportedUrl(webView.url)) return@runOnUiThread
                inkHost.updateViewportMetrics(obj)
            }
        }

        @JavascriptInterface
        fun onDarkChanged(token: String?, dark: Boolean) {
            if (!isBridgeAuthorized(token) || !isSupportedUrl(mainFrameUrl)) return
            val navGen = pageNavGen.get()
            runOnUiThread {
                if (activityDestroyed || mainWebViewDead || pageNavGen.get() != navGen || !isSupportedUrl(mainFrameUrl) || !isSupportedUrl(webView.url)) return@runOnUiThread
                if (prefs.darkMode != dark) {
                    prefs.darkMode = dark
                    applyChromeTheme(dark)
                }
            }
        }

        @JavascriptInterface
        fun onXpChanged(token: String?, count: Int, goal: Int) {
            if (!isBridgeAuthorized(token)) return
            prefs.xpCount = count
            if (goal > 0) prefs.xpGoal = goal
        }

        @JavascriptInterface
        fun copyToClipboard(token: String?, text: String) {
            if (!isBridgeAuthorized(token)) return
            runOnUiThread {
                if (activityDestroyed || mainWebViewDead || !isSupportedUrl(webView.url)) return@runOnUiThread
                try {
                    val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    cm.setPrimaryClip(ClipData.newPlainText("MathAcademy Calc", text))
                } catch (_: Throwable) {
                }
            }
        }

        @JavascriptInterface
        fun onMathPreFocus(token: String?, isMathQuill: Boolean) {
            if (!isBridgeAuthorized(token) || !isSupportedUrl(mainFrameUrl)) return
            if (!mainWebViewDead) webView.hintSuppressSoftIme(isMathQuill && !mathPadSystemIme)
        }

        @JavascriptInterface
        fun onMathInputFocus(token: String?, focused: Boolean, isMathQuill: Boolean, wantSystemIme: Boolean) {
            if (!isBridgeAuthorized(token) || !isSupportedUrl(mainFrameUrl)) return
            val navGen = pageNavGen.get()
            runOnUiThread {
                if (activityDestroyed || mainWebViewDead || pageNavGen.get() != navGen || !isSupportedUrl(mainFrameUrl) || !isSupportedUrl(webView.url)) return@runOnUiThread
                if (focused && (
                    !hasWindowFocus() ||
                        scalePopup?.isShowing == true ||
                        activeDialog?.isShowing == true ||
                        geminiWebView?.hasFocus() == true ||
                        geminiPopupWebView?.hasFocus() == true
                    )
                ) {
                    return@runOnUiThread
                }
                setMathPadVisible(focused, isMathQuill, wantSystemIme)
            }
        }
    }

    // ==================== ADAPTIVE NATIVE MATH KEYPAD ====================

    private data class MathKeySpec(
        val label: CharSequence,
        val kind: String,
        val value: String,
        val weight: Float = 1f,
        val style: Int = 0, // 0=normal, 1=subtle/op, 2=accent, 3=cta
        val repeatable: Boolean = false
    )

    // 2 = landscape (>=980dp, 2 rows), 1 = portrait (560..979dp, 3 rows), 0 = compact (<560dp, 3 rows fewer keys)
    private fun currentMathPadBucket(): Int {
        val w = webViewDpWidth()
        return when {
            w >= 980f -> 2
            w >= 560f -> 1
            else -> 0
        }
    }

    private fun cancelKeyRepeat() {
        activeKeyRepeat?.let { mainHandler.removeCallbacks(it) }
        activeKeyRepeat = null
    }

    private fun setMathPadVisible(visible: Boolean, isMathQuill: Boolean, wantSystemIme: Boolean) {
        val wasMq = mathPadIsMq
        mathPadVisible = visible
        mathPadIsMq = isMathQuill
        val suppress = visible && isMathQuill && !mathPadSystemIme
        if (!mainWebViewDead) {
            webView.syncSoftImeState(suppress = suppress, requestShowIme = !suppress && wantSystemIme)
        }

        if (!visible) {
            cancelKeyRepeat()
            val wasVisible = mathPadContainer.visibility == View.VISIBLE
            mathPadContainer.visibility = View.GONE
            if (!wantSystemIme && wasVisible && !mainWebViewDead && webView.hasFocus()) {
                hideSoftKeyboard()
            }
            if (wasVisible || lastMathPadHeight != 0) {
                lastMathPadHeight = 0
                if (!mainWebViewDead && isSupportedUrl(webView.url)) {
                    mainHandler.post {
                        if (!activityDestroyed && !mainWebViewDead) {
                            webView.evaluateJavascript(
                                "window.__matDraw && window.__matDraw.pushMetrics && window.__matDraw.pushMetrics(true);",
                                null
                            )
                        }
                    }
                }
            }
            return
        }

        if (!mathPadBuilt || wasMq != isMathQuill || currentMathPadBucket() != lastMathPadBucket) {
            rebuildMathPadKeys()
        } else {
            syncMathPadRowVisibility()
        }
        mathPadContainer.visibility = View.VISIBLE
        if (suppress) {
            hideSoftKeyboard()
        }
    }

    private fun syncMathPadRowVisibility() {
        val showFull = !mathPadSystemIme && mathPadIsMq
        val isMultiRow = currentMathPadBucket() < 2
        mathPadRow2.visibility = if (showFull) View.VISIBLE else View.GONE
        mathPadRow3.visibility = if (showFull && isMultiRow) View.VISIBLE else View.GONE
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
                val useSys = mathPadSystemIme
                val navGen = pageNavGen.get()
                val toggleSeq = ++imeToggleSeq
                rebuildMathPadKeys()
                if (mainWebViewDead) return
                webView.hintSuppressSoftIme(mathPadVisible && mathPadIsMq && !useSys)
                webView.evaluateJavascript("window.__matMqSetSystemIme && window.__matMqSetSystemIme($useSys);") {
                    if (activityDestroyed || mainWebViewDead || pageNavGen.get() != navGen || toggleSeq != imeToggleSeq || useSys != mathPadSystemIme) return@evaluateJavascript
                    webView.syncSoftImeState(
                        suppress = mathPadVisible && mathPadIsMq && !useSys,
                        requestShowIme = useSys && mathPadVisible && mathPadIsMq,
                        forceRestart = true
                    )
                }
                return
            }
        }
        if (mainWebViewDead) return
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
        val isLandscape = (bucket == 2)
        val isCompact = (bucket == 0)

        val d = resources.displayMetrics.density
        fun dp(v: Float): Int = (v * d + 0.5f).toInt()
        val dark = prefs.darkMode
        val p = chromePalette(dark)
        val winter = prefs.winterMode

        val bgNormal = if (winter) (if (dark) Color.parseColor("#18181B") else Color.parseColor("#FFFFFF"))
        else (if (dark) Color.parseColor("#252932") else Color.parseColor("#FFFFFF"))
        val bgNormalPress = if (winter) (if (dark) Color.parseColor("#27272A") else Color.parseColor("#E4E4E7"))
        else (if (dark) Color.parseColor("#323846") else Color.parseColor("#E5E7EB"))
        val bdNormal = p.borderStrong
        val fgNormal = p.fg

        val bgSubtle = p.surfaceAlt
        val bgSubtlePress = if (winter) (if (dark) Color.parseColor("#1F1F23") else Color.parseColor("#E4E4E7"))
        else (if (dark) Color.parseColor("#2E3340") else Color.parseColor("#DCE0E6"))
        val bdSubtle = p.border
        val fgSubtle = if (dark) Color.parseColor("#D4D4D8") else Color.parseColor("#27272A")

        val bgAccent = if (dark) Color.parseColor("#0C2233") else Color.parseColor("#EFF6FF")
        val bgAccentPress = if (dark) Color.parseColor("#12344D") else Color.parseColor("#DBEAFE")
        val bdAccent = p.accent
        val fgAccent = if (dark) Color.parseColor("#7DD3FC") else Color.parseColor("#1D4ED8")

        val bgCta = p.chipActiveBg
        val bgCtaPress = if (winter) (if (dark) Color.parseColor("#D4D4D8") else Color.parseColor("#3F3F46"))
        else (if (dark) Color.parseColor("#2563EB") else Color.parseColor("#1D4ED8"))
        val bdCta = bgCta
        val fgCta = p.chipActiveFg

        val xnSup = makePowerSpan("x", "n", isSub = false)
        val xnSub = makePowerSpan("x", "n", isSub = true)

        val row1Keys: List<MathKeySpec>
        val row2Keys: List<MathKeySpec>
        val row3Keys: List<MathKeySpec>

        if (isLandscape) {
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
                    add(MathKeySpec(if (mathPadFxPage) "123" else "fx", "toggle_fx", "", weight = 1.15f, style = if (mathPadFxPage) 2 else 1))
                }
                if (mathPadIsMq) {
                    add(MathKeySpec(if (mathPadSystemIme) "123" else "ABC", "toggle_ime", "", weight = 1.2f, style = if (mathPadSystemIme) 2 else 1))
                }
                add(MathKeySpec("▾", "blur", "", weight = 0.9f, style = 1))
            }

            row2Keys = if (!mathPadFxPage) {
                listOf(
                    MathKeySpec("1", "typed", "1"), MathKeySpec("2", "typed", "2"), MathKeySpec("3", "typed", "3"),
                    MathKeySpec("4", "typed", "4"), MathKeySpec("5", "typed", "5"), MathKeySpec("6", "typed", "6"),
                    MathKeySpec("7", "typed", "7"), MathKeySpec("8", "typed", "8"), MathKeySpec("9", "typed", "9"),
                    MathKeySpec("0", "typed", "0"),
                    MathKeySpec(".", "typed", ".", weight = 0.85f), MathKeySpec(",", "typed", ",", weight = 0.85f),
                    MathKeySpec("−", "typed", "-", style = 1), MathKeySpec("+", "typed", "+", style = 1),
                    MathKeySpec("=", "typed", "=", style = 1), MathKeySpec("x", "typed", "x", style = 1),
                    MathKeySpec("y", "typed", "y", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.35f, style = 1, repeatable = true),
                    MathKeySpec("↵", "key", "Enter", weight = 1.45f, style = 3)
                )
            } else {
                listOf(
                    MathKeySpec("sin", "fn", "\\sin", weight = 1.15f, style = 1),
                    MathKeySpec("cos", "fn", "\\cos", weight = 1.15f, style = 1),
                    MathKeySpec("tan", "fn", "\\tan", weight = 1.15f, style = 1),
                    MathKeySpec("ln", "fn", "\\ln", weight = 1.0f, style = 1),
                    MathKeySpec("log", "fn", "\\log", weight = 1.1f, style = 1),
                    MathKeySpec("e", "typed", "e"), MathKeySpec("i", "typed", "i"),
                    MathKeySpec("t", "typed", "t"), MathKeySpec("n", "typed", "n"),
                    MathKeySpec("θ", "write", "\\theta"),
                    MathKeySpec("·", "write", "\\cdot", style = 1),
                    MathKeySpec("≤", "write", "\\le", style = 1), MathKeySpec("≥", "write", "\\ge", style = 1),
                    MathKeySpec("≠", "write", "\\ne", style = 1),
                    MathKeySpec("[ ]", "typed", "[", weight = 1.05f, style = 1),
                    MathKeySpec("°", "write", "^{\\circ}", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.3f, style = 1, repeatable = true),
                    MathKeySpec("↵", "key", "Enter", weight = 1.45f, style = 3)
                )
            }
            row3Keys = emptyList()
        } else if (!isCompact) {
            // Portrait (560..979dp): roomy 3-row layout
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
                    add(MathKeySpec(if (mathPadFxPage) "123" else "fx", "toggle_fx", "", weight = 1.15f, style = if (mathPadFxPage) 2 else 1))
                }
                if (mathPadIsMq) {
                    add(MathKeySpec(if (mathPadSystemIme) "123" else "ABC", "toggle_ime", "", weight = 1.2f, style = if (mathPadSystemIme) 2 else 1))
                }
                add(MathKeySpec("▾", "blur", "", weight = 0.9f, style = 1))
            }

            if (!mathPadFxPage) {
                row2Keys = listOf(
                    MathKeySpec("1", "typed", "1"), MathKeySpec("2", "typed", "2"), MathKeySpec("3", "typed", "3"),
                    MathKeySpec("4", "typed", "4"), MathKeySpec("5", "typed", "5"), MathKeySpec("6", "typed", "6"),
                    MathKeySpec("7", "typed", "7"), MathKeySpec("8", "typed", "8"), MathKeySpec("9", "typed", "9"),
                    MathKeySpec("0", "typed", "0"),
                    MathKeySpec(".", "typed", ".", weight = 0.9f), MathKeySpec(",", "typed", ",", weight = 0.9f)
                )
                row3Keys = listOf(
                    MathKeySpec("−", "typed", "-", style = 1), MathKeySpec("+", "typed", "+", style = 1),
                    MathKeySpec("=", "typed", "=", style = 1),
                    MathKeySpec("( )", "typed", "(", weight = 1.05f, style = 1),
                    MathKeySpec("|x|", "typed", "|", weight = 1.05f, style = 1),
                    MathKeySpec("x", "typed", "x", style = 1), MathKeySpec("y", "typed", "y", style = 1),
                    MathKeySpec("π", "write", "\\pi", style = 1), MathKeySpec("∞", "write", "\\infty", style = 1),
                    MathKeySpec("±", "write", "\\pm", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.35f, style = 1, repeatable = true),
                    MathKeySpec("↵", "key", "Enter", weight = 1.45f, style = 3)
                )
            } else {
                row2Keys = listOf(
                    MathKeySpec("sin", "fn", "\\sin", weight = 1.15f, style = 1),
                    MathKeySpec("cos", "fn", "\\cos", weight = 1.15f, style = 1),
                    MathKeySpec("tan", "fn", "\\tan", weight = 1.15f, style = 1),
                    MathKeySpec("ln", "fn", "\\ln", weight = 1.0f, style = 1),
                    MathKeySpec("log", "fn", "\\log", weight = 1.1f, style = 1),
                    MathKeySpec("e", "typed", "e"), MathKeySpec("i", "typed", "i"),
                    MathKeySpec("t", "typed", "t"), MathKeySpec("n", "typed", "n"),
                    MathKeySpec("θ", "write", "\\theta")
                )
                row3Keys = listOf(
                    MathKeySpec("·", "write", "\\cdot", style = 1),
                    MathKeySpec("≤", "write", "\\le", style = 1), MathKeySpec("≥", "write", "\\ge", style = 1),
                    MathKeySpec("≠", "write", "\\ne", style = 1),
                    MathKeySpec("[ ]", "typed", "[", weight = 1.05f, style = 1),
                    MathKeySpec("°", "write", "^{\\circ}", style = 1),
                    MathKeySpec("π", "write", "\\pi", style = 1), MathKeySpec("∞", "write", "\\infty", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.35f, style = 1, repeatable = true),
                    MathKeySpec("↵", "key", "Enter", weight = 1.45f, style = 3)
                )
            }
        } else {
            // Compact split-screen / floating window (<560dp): <=10 keys/row so every key stays tappable
            row1Keys = buildList {
                add(MathKeySpec("⇥", "key", "Tab", weight = 1.35f, style = 2))
                add(MathKeySpec("←", "key", "Left", weight = 1.0f, style = 1, repeatable = true))
                add(MathKeySpec("→", "key", "Right", weight = 1.0f, style = 1, repeatable = true))
                add(MathKeySpec("a/b", "typed", "/", weight = 1.1f, style = 1))
                add(MathKeySpec("√", "cmd", "\\sqrt", weight = 1.0f, style = 1))
                add(MathKeySpec(xnSup, "cmd", "^", weight = 1.0f, style = 1))
                add(MathKeySpec(xnSub, "cmd", "_", weight = 1.0f, style = 1))
                if (!mathPadSystemIme && mathPadIsMq) {
                    add(MathKeySpec(if (mathPadFxPage) "123" else "fx", "toggle_fx", "", weight = 1.1f, style = if (mathPadFxPage) 2 else 1))
                }
                if (mathPadIsMq) {
                    add(MathKeySpec(if (mathPadSystemIme) "123" else "ABC", "toggle_ime", "", weight = 1.15f, style = if (mathPadSystemIme) 2 else 1))
                }
                add(MathKeySpec("▾", "blur", "", weight = 0.9f, style = 1))
            }
            if (!mathPadFxPage) {
                row2Keys = listOf(
                    MathKeySpec("1", "typed", "1"), MathKeySpec("2", "typed", "2"), MathKeySpec("3", "typed", "3"),
                    MathKeySpec("4", "typed", "4"), MathKeySpec("5", "typed", "5"), MathKeySpec("6", "typed", "6"),
                    MathKeySpec("7", "typed", "7"), MathKeySpec("8", "typed", "8"), MathKeySpec("9", "typed", "9"),
                    MathKeySpec("0", "typed", "0")
                )
                row3Keys = listOf(
                    MathKeySpec(".", "typed", ".", weight = 0.85f),
                    MathKeySpec("−", "typed", "-", style = 1), MathKeySpec("+", "typed", "+", style = 1),
                    MathKeySpec("=", "typed", "=", style = 1), MathKeySpec("( )", "typed", "(", style = 1),
                    MathKeySpec("x", "typed", "x", style = 1), MathKeySpec("y", "typed", "y", style = 1),
                    MathKeySpec("π", "write", "\\pi", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.3f, style = 1, repeatable = true),
                    MathKeySpec("↵", "key", "Enter", weight = 1.35f, style = 3)
                )
            } else {
                row2Keys = listOf(
                    MathKeySpec("sin", "fn", "\\sin", style = 1), MathKeySpec("cos", "fn", "\\cos", style = 1),
                    MathKeySpec("tan", "fn", "\\tan", style = 1), MathKeySpec("ln", "fn", "\\ln", style = 1),
                    MathKeySpec("log", "fn", "\\log", style = 1), MathKeySpec("e", "typed", "e"),
                    MathKeySpec("i", "typed", "i"), MathKeySpec("n", "typed", "n"), MathKeySpec("θ", "write", "\\theta")
                )
                row3Keys = listOf(
                    MathKeySpec("↑", "key", "Up", style = 1), MathKeySpec("↓", "key", "Down", style = 1),
                    MathKeySpec("∞", "write", "\\infty", style = 1), MathKeySpec("±", "write", "\\pm", style = 1),
                    MathKeySpec("|x|", "typed", "|", style = 1), MathKeySpec(",", "typed", ","),
                    MathKeySpec("≤", "write", "\\le", style = 1), MathKeySpec("≥", "write", "\\ge", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.3f, style = 1, repeatable = true),
                    MathKeySpec("↵", "key", "Enter", weight = 1.35f, style = 3)
                )
            }
        }

        val rowPadH = dp(if (isCompact) 4f else 8f)
        mathPadRow1.setPadding(rowPadH, dp(5f), rowPadH, dp(3f))
        mathPadRow2.setPadding(rowPadH, dp(2f), rowPadH, dp(5f))
        mathPadRow3.setPadding(rowPadH, dp(2f), rowPadH, dp(6f))

        fun populateRow(row: LinearLayout, keys: List<MathKeySpec>, textDip: Float) {
            row.removeAllViews()
            val gap = dp(if (isCompact) 1.5f else 2.5f)
            val rad = dp(8f).toFloat()
            val strokePx = dp(1f).coerceAtLeast(1)
            val slopPx = dp(8f).toFloat()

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
                val btnSize = when {
                    spec.label.length >= 4 -> textDip - 2.0f
                    spec.label.length == 3 -> textDip - 1.5f
                    else -> textDip
                }
                val btn = TextView(this).apply {
                    text = spec.label
                    setTextSize(TypedValue.COMPLEX_UNIT_DIP, btnSize)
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
                                        if (!activityDestroyed && v.isPressed) {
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
                        MotionEvent.ACTION_MOVE -> {
                            val inside = ev.x >= -slopPx && ev.x <= v.width + slopPx &&
                                ev.y >= -slopPx && ev.y <= v.height + slopPx
                            if (!inside && v.isPressed) {
                                v.isPressed = false
                                cancelKeyRepeat()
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

        populateRow(mathPadRow1, row1Keys, if (isCompact) 12.5f else 13.5f)
        populateRow(mathPadRow2, row2Keys, if (isCompact) 13.5f else 14.5f)
        if (!isLandscape) populateRow(mathPadRow3, row3Keys, if (isCompact) 13.0f else 14.5f) else mathPadRow3.removeAllViews()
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
                runOnUiThread { if (!activityDestroyed && !isFinishing) showSettingsDialog() }
                JSONObject().put("ok", true)
            }
            else -> JSONObject().put("ok", false).put("error", "Unknown message type")
        }
    }

    override fun onDestroy() {
        activityDestroyed = true
        pageNavGen.incrementAndGet()
        cancelKeyRepeat()
        cancelInFlightGeminiShot()
        mainHandler.removeCallbacksAndMessages(null)
        runCatching { activeDialog?.dismiss() }
        activeDialog = null
        runCatching { scalePopup?.dismiss() }
        scalePopup = null
        unregisterPenReceiver()
        if (networkCallbackRegistered) {
            runCatching { connectivityManager?.unregisterNetworkCallback(networkCallback) }
            networkCallbackRegistered = false
        }
        BlindTcpProxy.onAutoDisabled = null
        BlindTcpProxy.disableAndClear()
        (application as MatApplication).allowGeminiNetwork = false
        inkHost.detachWebView()

        // Detach & destroy WebViews BEFORE shutting down executors (prevents RejectedExecutionException & attached-WebView crash)
        destroyGeminiWebView()
        if (!mainWebViewDead) {
            try {
                webView.removeOnLayoutChangeListener(webViewLayoutListener)
                webView.stopLoading()
                webView.removeJavascriptInterface("_MatNativeRaw")
                webView.webChromeClient = null
                webView.webViewClient = WebViewClient()
                (webView.parent as? ViewGroup)?.removeView(webView)
                webView.destroy()
            } catch (_: Throwable) {
            }
        }

        cacheExecutor.shutdownNow()
        fastExecutor.shutdownNow()
        netExecutor.shutdownNow()
        super.onDestroy()
    }

    companion object {
        private const val HUAWEI_PEN_DOUBLE_TAP = "com.huawei.stylus.action.BUTTON_DOUBLE_PRESSED"
        private const val GEMINI_URL = "https://gemini.google.com/app"

        // Complete official Google ccTLD allowlist (blocks spoofed domains like google.xyz / google.io)
        private val GOOGLE_TLD_REGEX = Regex(
            """^(?:[a-z0-9-]+\.)*google\.(?:com|ac|ad|ae|al|am|as|at|az|ba|be|bf|bg|bi|bj|bs|bt|by|ca|cat|cd|cf|cg|ch|ci|cl|cm|cn|cv|cz|de|dj|dk|dm|dz|ee|es|fi|fm|fr|ga|ge|gg|gl|gm|gp|gr|gy|hn|hr|ht|hu|ie|im|iq|is|it|je|jo|kg|ki|kz|la|li|lk|lt|lu|lv|md|me|mg|mk|ml|mn|ms|mu|mv|mw|ne|nl|no|nr|nu|pl|pn|ps|pt|ro|rs|ru|rw|sc|se|sh|si|sk|sm|sn|so|sr|st|td|tg|tk|tl|tm|tn|to|tt|vg|vu|ws|co\.(?:ao|bw|ck|cr|id|il|in|jp|ke|kr|ls|ma|mz|nz|th|tz|ug|uk|uz|ve|vi|za|zm|zw)|com\.(?:af|ag|ai|ar|au|bd|bh|bn|bo|br|bz|co|cu|cy|do|ec|eg|et|fj|gh|gi|gt|hk|jm|kh|kw|lb|ly|mm|mt|mx|my|na|ng|ni|np|om|pa|pe|pg|ph|pk|pr|py|qa|sa|sb|sg|sl|sv|tj|tr|tw|ua|uy|vc|vn))$"""
        )

        private val GEMINI_EXTRA_HOSTS = listOf(
            "g.co",
            "goo.gl",
            "accounts.youtube.com",
            "gstatic.com",
            "googleapis.com",
            "ggpht.com",
            "gvt1.com",
            "gvt2.com",
            "withgoogle.com",
            "recaptcha.net"
        )

        private val MAIN_AUTH_HOSTS = listOf(
            "accounts.youtube.com",
            "gstatic.com",
            "googleapis.com",
            "recaptcha.net",
            "appleid.apple.com",
            "stripe.com",
            "link.com",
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
