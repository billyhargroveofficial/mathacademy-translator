package ru.billyhargrove.matranslator

import android.annotation.SuppressLint
import android.app.Activity
import android.app.DatePickerDialog
import android.app.Dialog
import android.app.TimePickerDialog
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.DialogInterface
import android.content.Intent
import android.content.IntentFilter
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.graphics.drawable.LayerDrawable
import android.graphics.drawable.RippleDrawable
import android.graphics.drawable.StateListDrawable
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.os.SystemClock
import android.provider.Settings
import android.text.Editable
import android.text.InputType
import android.text.SpannableString
import android.text.Spanned
import android.text.TextWatcher
import android.text.style.RelativeSizeSpan
import android.text.style.SubscriptSpan
import android.text.style.SuperscriptSpan
import android.util.Base64
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.LayoutInflater
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.view.Window
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.webkit.MimeTypeMap
import android.widget.ArrayAdapter
import android.widget.CheckBox
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.PopupWindow
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDelegate
import androidx.appcompat.app.AppCompatDialog
import androidx.appcompat.view.ContextThemeWrapper
import androidx.appcompat.widget.SwitchCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONArray
import org.json.JSONObject
import org.mozilla.geckoview.AllowOrDeny
import org.mozilla.geckoview.BasicSelectionActionDelegate
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoRuntimeSettings
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.GeckoSessionSettings
import org.mozilla.geckoview.GeckoView
import org.mozilla.geckoview.WebExtension
import org.mozilla.geckoview.WebRequestError
import org.mozilla.geckoview.WebResponse
import java.io.ByteArrayOutputStream
import java.util.Calendar
import java.util.Locale
import java.util.concurrent.ExecutorService
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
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

    private class MatSelectionActionDelegate(
        activity: Activity,
        private val ownerSession: GeckoSession
    ) : BasicSelectionActionDelegate(activity) {
        override fun onShowActionRequest(
            session: GeckoSession,
            selection: GeckoSession.SelectionActionDelegate.Selection
        ) {
            if (mActivity.isFinishing || mActivity.isDestroyed) return
            super.onShowActionRequest(session, selection)
        }

        override fun onShowClipboardPermissionRequest(
            session: GeckoSession,
            permission: GeckoSession.SelectionActionDelegate.ClipboardPermission
        ): GeckoResult<AllowOrDeny> {
            if (mActivity.isFinishing || mActivity.isDestroyed) {
                return GeckoResult.fromValue(AllowOrDeny.DENY)
            }
            return super.onShowClipboardPermissionRequest(session, permission)
                ?: GeckoResult.fromValue(AllowOrDeny.DENY)
        }

        fun dismissActionMode() {
            runCatching { mActionMode?.finish() }
            mActionMode = null
            mSession = null
            mSelection = null
            runCatching { onDismissClipboardPermissionRequest(ownerSession) }
        }
    }

    private lateinit var prefs: Prefs
    private lateinit var cacheDb: TranslationCacheDb
    private lateinit var engine: TranslationEngine
    private lateinit var inkDraftStore: InkDraftStore
    private lateinit var geckoRuntime: GeckoRuntime

    private fun newExpiringPool(size: Int, threadName: String): ExecutorService =
        ThreadPoolExecutor(
            size,
            size,
            30L,
            TimeUnit.SECONDS,
            LinkedBlockingQueue(),
            ThreadFactory { r -> Thread(r, threadName).apply { isDaemon = true } }
        ).apply { allowCoreThreadTimeOut(true) }

    private val cacheExecutor: ExecutorService = newExpiringPool(2, "mat-cache-read")
    private val fastExecutor: ExecutorService = newExpiringPool(4, "mat-fast")
    private val netExecutor: ExecutorService = newExpiringPool(6, "mat-net")

    @Volatile private var activityDestroyed = false
    @Volatile private var fatalStartupShown = false
    @Volatile private var activityResumed = false
    @Volatile private var mainFrameUrl: String? = null
    @Volatile private var cachedWebViewWidthPx = 0
    @Volatile private var mathPadSystemIme = false
    @Volatile private var canGoBackState = false
    @Volatile private var pageTitle: String? = null
    @Volatile private var lastSessionState: GeckoSession.SessionState? = null
    private val pageNavGen = AtomicLong(0L)
    private val recentSpaRoutes = ArrayDeque<Pair<String, Long>>()
    private var lastVisitedUrl: String? = null
    private var pendingNavUrl: String? = null
    private var failedNavGen = -1L
    private var lastClearedInkNavGen = -1L
    private var stripeCheckoutFlow = false
    private var stripeCheckoutStartedAtMs = 0L
    private var domFullScreen = false
    private var geminiHiddenByFullScreen = false

    private var rendererCrashCount = 0
    private var rendererCrashWindowStart = 0L
    @Volatile private var mainSessionClosed = false
    private var pendingSessionReopen = false
    private var pendingDeferredReloadUrl: String? = null
    private var pendingSessionRestoreState = true
    private var initialLoadRanBeforeExtReady = false
    private var geminiLoadRanBeforeExtReady = false
    private var manualRecoveryUrl: String? = null
    private var mainReopenRunnable: Runnable? = null
    private var geminiReopenRunnable: Runnable? = null
    private var geminiErrorRetryRunnable: Runnable? = null
    private var geminiZoomDebounceRunnable: Runnable? = null
    private var mainExtUnsub: (() -> Unit)? = null
    private var bootGateUnsub: (() -> Unit)? = null
    private var cancelBootGate: (() -> Unit)? = null
    private var geminiExtUnsub: (() -> Unit)? = null
    private var pendingRestoreGeminiOpen = false
    private var lastScaleNavGen = -1L
    private var lastScalePct = -1
    private var lastScaleDpW = -1f
    private var lastUserNavGestureAt = 0L
    private var lastMainTouchAt = 0L
    private var lastGeminiNavGestureAt = 0L
    private var geminiCrashCount = 0
    private var geminiCrashWindowStart = 0L
    private var pendingGeminiReload = false
    private var geminiErrorAutoRetryCount = 0
    private var geminiErrorIsCrash = false
    private var mainSelectionDelegate: MatSelectionActionDelegate? = null
    private var geminiSelectionDelegate: MatSelectionActionDelegate? = null
    private var geminiPopupSelectionDelegate: MatSelectionActionDelegate? = null
    private var pendingActivityDelegateResult: GeckoResult<Intent>? = null
    private val pendingDestroyPopups = LinkedHashSet<Pair<MathGeckoView, GeckoSession>>()
    private val pendingDestroySessions = LinkedHashSet<GeckoSession>()
    private var settingsResizeCallback: (() -> Unit)? = null
    private val tmpTouchLoc = IntArray(2)

    private lateinit var rootLayout: View
    private lateinit var topBar: View
    private lateinit var navCluster: LinearLayout
    private lateinit var navSep1: View
    private lateinit var navSep2: View
    private lateinit var divider: View
    private lateinit var progressBar: ProgressBar
    private lateinit var inkHost: InkHostLayout
    private lateinit var inkOverlay: NativeInkOverlayView
    private lateinit var geckoView: MathGeckoView
    private lateinit var mainSession: GeckoSession
    private lateinit var mainChannel: GeckoPortChannel
    private lateinit var inkChannel: GeckoPortChannel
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
    private lateinit var netErrorBtnRow: LinearLayout
    private lateinit var tvNetErrorTitle: TextView
    private lateinit var tvNetErrorDetail: TextView
    private lateinit var btnNetErrorBack: TextView
    private lateinit var btnNetErrorRetry: TextView

    @Volatile private var networkOnline = true
    @Volatile private var networkHasVpn = false
    @Volatile private var networkIsCellular = false
    @Volatile private var lastConnectedNetHandle = -1L
    @Volatile private var offlineSinceMs = 0L
    @Volatile private var pendingTranslationRetryOnResume = false
    private var connectivityManager: ConnectivityManager? = null
    private var networkCallbackRegistered = false
    private var failedMainFrameUrl: String? = null
    private var isHardNetError = false
    private var mainErrorRetryAttempt = 0
    private var mainErrorRetryRunnable: Runnable? = null
    private var topBarUltraNarrow = false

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
    private var geminiView: MathGeckoView? = null
    private var geminiSession: GeckoSession? = null
    private var geminiChannel: GeckoPortChannel? = null
    @Volatile private var geminiCurrentUrl: String? = null
    @Volatile private var geminiCanGoBack = false
    private var geminiPopupView: MathGeckoView? = null
    private var geminiPopupSession: GeckoSession? = null
    @Volatile private var geminiPopupUrl: String? = null
    @Volatile private var geminiPopupCanGoBack = false
    private var geminiPopupBar: LinearLayout? = null
    private var geminiPopupBarTitle: TextView? = null
    private var geminiPopupBarBack: ImageButton? = null
    private var geminiPopupBarReload: ImageButton? = null
    private var geminiPopupBarClose: ImageButton? = null
    private var geminiErrorBanner: LinearLayout? = null
    private var geminiErrorBannerText: TextView? = null
    private var geminiErrorBannerRetry: TextView? = null
    private var geminiErrorBannerClose: ImageButton? = null
    private var geminiErrorRetryUrl: String? = null
    private var geminiResizeHandle: View? = null
    private val resizeGripPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
    }
    private var geminiUserTx = 0f
    private var geminiUserTy = 0f
    private var geminiCustomWidthDp = 0
    private var geminiCustomHeightDp = 0
    private var pendingFilePrompt: Pair<
        GeckoSession.PromptDelegate.FilePrompt,
        GeckoResult<GeckoSession.PromptDelegate.PromptResponse>
    >? = null
    private var pendingGeminiFilePrompt: Pair<
        GeckoSession.PromptDelegate.FilePrompt,
        GeckoResult<GeckoSession.PromptDelegate.PromptResponse>
    >? = null

    private lateinit var mathPadContainer: LinearLayout
    private lateinit var mathPadDivider: View
    private lateinit var mathPadRow1: LinearLayout
    private lateinit var mathPadRow2: LinearLayout
    private lateinit var mathPadRow3: LinearLayout

    private val mainHandler = Handler(Looper.getMainLooper())
    private var activeKeyRepeat: Runnable? = null
    private var activeRepeatView: View? = null
    private var mathPadVisible = false
    private var mathPadBuilt = false
    private var mathPadIsMq = false
    private var mathPadFxPage = false
    private var builtMathPadIsMq: Boolean? = null
    private var builtMathPadFxPage = false
    private var builtMathPadSystemIme = false
    private var lastMathPadBucket = -1
    private var lastMathPadHeight = 0
    private var lastImeBottom = 0
    private var imeEnsureVisibleRunnable: Runnable? = null
    private var lastGeminiImeVisible: Boolean? = null

    private var geminiPanelOpen = false
    private var geminiLoaded = false
    private var geminiWide = false
    private var geminiShotBusy = false
    private var geminiShotFeedbackActive = false
    private var geminiShotGen = 0L
    private var geminiShotWatchdog: Runnable? = null
    private var geminiInkWaitRunnable: Runnable? = null
    private var pendingGeminiShotUntilMs = 0L
    private var pendingGeminiShotExpireRunnable: Runnable? = null
    private var geminiShotRestoreOverlays: (() -> Unit)? = null
    private var gemShotResetRunnable: Runnable? = null
    private var scalePopup: PopupWindow? = null
    private var scalePopupDismissedAtMs = 0L
    private var activeDialog: Dialog? = null
    private var lastCanvasW = 0
    private var lastCanvasH = 0
    private var lastTopBarW = 0
    private var lastAppliedDensityDpi = 0

    @Volatile private var translateEnabled = true
    @Volatile private var inFlightCount = 0
    @Volatile private var lastError = ""

    private var penReceiverRegistered = false
    private var lastDoubleTapAt = 0L

    private val geckoViewLayoutListener = View.OnLayoutChangeListener { _, left, _, right, _, _, _, _, _ ->
        if (mainSessionClosed) return@OnLayoutChangeListener
        val w = right - left
        if (w > 0 && w != cachedWebViewWidthPx) {
            cachedWebViewWidthPx = w
            if (isSupportedUrl(mainFrameUrl)) {
                applyPageScale(prefs.pageScale)
            }
            val newBucket = currentMathPadBucket()
            if (mathPadBuilt && newBucket != lastMathPadBucket) {
                geckoView.post {
                    if (!activityDestroyed && !mainSessionClosed && mathPadBuilt && currentMathPadBucket() != lastMathPadBucket) {
                        rebuildMathPadKeys()
                    }
                }
            }
        }
    }

    private fun isSafePickedUri(uri: Uri): Boolean {
        if (!"content".equals(uri.scheme, ignoreCase = true)) return false
        val auth = uri.authority?.lowercase(Locale.US).orEmpty()
        if (auth.isEmpty() || auth.startsWith(packageName.lowercase(Locale.US))) return false
        return true
    }

    private fun handleFilePickerResult(
        result: androidx.activity.result.ActivityResult,
        pending: Pair<GeckoSession.PromptDelegate.FilePrompt, GeckoResult<GeckoSession.PromptDelegate.PromptResponse>>?
    ) {
        if (pending == null) return
        val (prompt, geckoResult) = pending
        runCatching { prompt.setDelegate(null) }
        if (prompt.isComplete) return
        if (result.resultCode != RESULT_OK || result.data == null) {
            geckoResult.complete(prompt.dismiss())
            return
        }
        val data = result.data!!
        val uris = buildList {
            data.data?.takeIf(::isSafePickedUri)?.let { add(it) }
            val clip = data.clipData
            if (clip != null) {
                for (i in 0 until clip.itemCount) {
                    clip.getItemAt(i)?.uri?.takeIf(::isSafePickedUri)?.let { if (!contains(it)) add(it) }
                }
            }
        }
        if (uris.isEmpty()) {
            geckoResult.complete(prompt.dismiss())
        } else {
            val resp = runCatching {
                if (prompt.type == GeckoSession.PromptDelegate.FilePrompt.Type.MULTIPLE) {
                    prompt.confirm(this, uris.toTypedArray())
                } else {
                    prompt.confirm(this, uris[0])
                }
            }.getOrElse { prompt.dismiss() }
            geckoResult.complete(resp)
        }
    }

    private val webAuthnLauncher = registerForActivityResult(
        ActivityResultContracts.StartIntentSenderForResult()
    ) { result ->
        val pending = pendingActivityDelegateResult
        pendingActivityDelegateResult = null
        if (pending != null) {
            val data = result.data
            if (result.resultCode == RESULT_OK && data != null) {
                pending.complete(data)
            } else {
                pending.completeExceptionally(
                    IllegalStateException("ActivityDelegate cancelled or empty result (resultCode=${result.resultCode})")
                )
            }
        }
    }

    private val geckoActivityDelegate = GeckoRuntime.ActivityDelegate { pendingIntent ->
        val res = GeckoResult<Intent>()
        if (activityDestroyed || isFinishing || isDestroyed) {
            res.completeExceptionally(IllegalStateException("Activity not active"))
            return@ActivityDelegate res
        }
        pendingActivityDelegateResult?.let { prev ->
            pendingActivityDelegateResult = null
            prev.completeExceptionally(IllegalStateException("Superseded by newer ActivityDelegate request"))
        }
        pendingActivityDelegateResult = res
        try {
            webAuthnLauncher.launch(IntentSenderRequest.Builder(pendingIntent).build())
        } catch (t: Throwable) {
            if (pendingActivityDelegateResult === res) pendingActivityDelegateResult = null
            res.completeExceptionally(t)
        }
        res
    }

    private val mainFilePickerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val pending = pendingFilePrompt
        pendingFilePrompt = null
        handleFilePickerResult(result, pending)
    }

    private val geminiFilePickerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val pending = pendingGeminiFilePrompt
        pendingGeminiFilePrompt = null
        handleFilePickerResult(result, pending)
    }

    private val penDoubleTapReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action != HUAWEI_PEN_DOUBLE_TAP || !hasWindowFocus() || !inkHost.inkEnabledForPage) return
            val now = SystemClock.uptimeMillis()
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

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val app = application as MatApplication
        val bootErr = app.startupError
        if (bootErr != null) {
            showFatalStartupScreen("MatApplication.onCreate", bootErr)
            return
        }
        try {
            onCreateInternal(savedInstanceState, app)
        } catch (t: Throwable) {
            CrashReporter.recordException(this, packageName, "MainActivity.onCreate", t)
            showFatalStartupScreen("MainActivity.onCreate", t)
        }
    }

    private fun newSensitivePlainTextClip(label: CharSequence, text: CharSequence): ClipData =
        ClipData.newPlainText(label, text).apply {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                description.extras = PersistableBundle().apply {
                    putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                }
            }
        }

    private fun currentWindowWidthPx(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            windowManager.currentWindowMetrics.bounds.width()
        } else {
            resources.displayMetrics.widthPixels
        }

    private fun showFatalStartupScreen(where: String, t: Throwable) {
        fatalStartupShown = true
        val rawText = buildString {
            append("Ошибка запуска (").append(where).append(")\n")
            append("v").append(BuildConfig.VERSION_NAME).append(" (").append(BuildConfig.VERSION_CODE).append(")\n\n")
            append(android.util.Log.getStackTraceString(t))
        }
        val activeKey = if (::prefs.isInitialized) prefs.geminiKey else null
        val text = CrashReporter.redact(rawText, activeKey).take(16_384)
        val d = resources.displayMetrics.density
        val pad = (16 * d).toInt()
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.BLACK)
            setPadding(pad, pad, pad, pad)
        }
        val btn = TextView(this).apply {
            this.text = "Скопировать лог ошибки"
            setTextColor(Color.BLACK)
            background = makeRippleBox(
                Color.parseColor("#38BDF8"),
                Color.parseColor("#38BDF8"),
                10f,
                Color.parseColor("#33000000")
            )
            minHeight = (48 * d).toInt()
            setPadding(pad, (12 * d).toInt(), pad, (12 * d).toInt())
            textSize = 14f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            gravity = Gravity.CENTER
            setOnClickListener {
                runCatching {
                    val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    cm.setPrimaryClip(newSensitivePlainTextClip("Startup Crash", text))
                    Toast.makeText(this@MainActivity, "Лог скопирован", Toast.LENGTH_SHORT).show()
                }
            }
        }
        val tv = TextView(this).apply {
            this.text = text
            setTextColor(Color.WHITE)
            typeface = Typeface.MONOSPACE
            textSize = 11f
            setTextIsSelectable(true)
            setPadding(0, pad, 0, pad)
        }
        val sc = ScrollView(this).apply { addView(tv) }
        box.addView(btn)
        box.addView(sc, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        ViewCompat.setOnApplyWindowInsetsListener(box) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(pad + bars.left, pad + bars.top, pad + bars.right, pad + bars.bottom)
            insets
        }
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.BLACK
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.BLACK
        val ctrl = WindowInsetsControllerCompat(window, window.decorView)
        ctrl.isAppearanceLightStatusBars = false
        ctrl.isAppearanceLightNavigationBars = false
        setContentView(box)
        ViewCompat.requestApplyInsets(box)
    }

    private fun onCreateInternal(savedInstanceState: Bundle?, app: MatApplication) {
        prefs = app.prefs
        cacheDb = app.cacheDb
        engine = app.engine
        inkDraftStore = app.inkDraftStore
        geckoRuntime = app.geckoRuntime
        geckoRuntime.activityDelegate = geckoActivityDelegate
        translateEnabled = prefs.autoTranslate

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
        geckoView = findViewById(R.id.geckoView)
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
        netErrorBtnRow = findViewById(R.id.netErrorBtnRow)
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
        geminiWide = prefs.geminiWide
        geminiCustomWidthDp = prefs.geminiWidthDp
        geminiCustomHeightDp = prefs.geminiHeightDp
        lastAppliedDensityDpi = resources.configuration.densityDpi

        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { v, insets ->
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val hideSystemBars = (prefs.immersiveMode || domFullScreen) && !isInMultiWindowMode
            val bars = if (hideSystemBars) {
                insets.getInsets(WindowInsetsCompat.Type.displayCutout())
            } else {
                insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            }
            v.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            if (ime.bottom != lastImeBottom) {
                lastImeBottom = ime.bottom
                if (mathPadVisible && !mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
                    imeEnsureVisibleRunnable?.let { mainHandler.removeCallbacks(it) }
                    val r = Runnable {
                        imeEnsureVisibleRunnable = null
                        if (!activityDestroyed && !mainSessionClosed && mathPadVisible) {
                            mainChannel.post(JSONObject().put("kind", "cmd").put("cmd", "mathEnsureVisible"))
                        }
                    }
                    imeEnsureVisibleRunnable = r
                    mainHandler.postDelayed(r, 80L)
                }
            }
            settingsResizeCallback?.let { cb -> v.post { if (!activityDestroyed) cb() } }
            insets
        }

        setupGeckoView()
        inkHost.attach(geckoView, mainSession, inkOverlay, inkChannel)
        inkHost.stylusOnlyMode = prefs.stylusOnlyMode
        inkOverlay.setFrontBufferEnabled(prefs.frontBufferInk)

        setupGeminiPanelChrome()
        setupToolbar()
        setupNetworkMonitoring()
        applyChromeTheme(prefs.darkMode)
        applyImmersiveMode(prefs.immersiveMode)
        applyResponsiveTopBar(currentWindowWidthPx())
        btnScale.text = "${prefs.pageScale}%"
        updateTranslateButton()
        updateNetworkStatusIndicator()

        topBar.addOnLayoutChangeListener { _, left, _, right, _, _, _, _, _ ->
            val w = right - left
            if (w > 0 && w != lastTopBarW) {
                lastTopBarW = w
                runCatching { scalePopup?.dismiss() }
                scalePopup = null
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
                canvasContainer.post {
                    if (activityDestroyed) return@post
                    if (geminiPanelOpen) {
                        val curIme = ViewCompat.getRootWindowInsets(rootLayout)?.isVisible(WindowInsetsCompat.Type.ime()) == true
                        val imeChanged = lastGeminiImeVisible != null && lastGeminiImeVisible != curIme
                        lastGeminiImeVisible = curIme
                        updateGeminiPanelSize(compensateImeBottom = imeChanged)
                    }
                    clampExitFullscreenTranslation()
                    updateNetErrorCardWidth()
                }
            }
        }
        // Clamp Gemini translation strictly POST-layout when actual left/top/right/bottom are committed
        geminiPanel.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
            if (geminiPanel.visibility == View.VISIBLE) {
                clampGeminiTranslation()
            }
        }

        // Sync Gecko metrics & scroll active MathQuill field into view whenever keypad height changes
        mathPadContainer.addOnLayoutChangeListener { _, _, top, _, bottom, _, _, _, _ ->
            val h = bottom - top
            if (h != lastMathPadHeight) {
                lastMathPadHeight = h
                if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
                    mainHandler.post {
                        if (!activityDestroyed && !mainSessionClosed) {
                            inkChannel.post(JSONObject().put("op", "pushMetrics").put("immediate", true))
                            if (mathPadVisible) {
                                mainChannel.post(JSONObject().put("kind", "cmd").put("cmd", "mathEnsureVisible"))
                            }
                        }
                    }
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    geminiPopupSession != null -> {
                        val pop = geminiPopupSession
                        if (pop != null && geminiPopupCanGoBack) pop.goBack()
                        else closeGeminiPopup()
                    }
                    mathPadVisible -> {
                        sendMathAction("blur", "")
                        setMathPadVisible(false, false, false)
                    }
                    geminiPanelOpen -> {
                        val gs = geminiSession
                        if (gs != null && geminiCanGoBack) gs.goBack()
                        else toggleGeminiPanel(false)
                    }
                    domFullScreen -> {
                        if (!mainSessionClosed && mainSession.isOpen) mainSession.exitFullScreen()
                    }
                    prefs.immersiveMode -> {
                        prefs.immersiveMode = false
                        applyImmersiveMode(false)
                    }
                    netErrorOverlay.visibility == View.VISIBLE -> {
                        if (hasLiveUnderlyingPageForError()) {
                            hideNetErrorOverlay()
                            schedulePostNavigationSync()
                        } else if (!mainSessionClosed && canGoBackState) {
                            hideNetErrorOverlay()
                            setMathPadVisible(false, false, false)
                            inkHost.clearOverlayForRouteChange()
                            mainSession.goBack()
                            schedulePostNavigationSync()
                        } else {
                            moveTaskToBack(true)
                        }
                    }
                    !mainSessionClosed && canGoBackState -> {
                        hideNetErrorOverlay()
                        setMathPadVisible(false, false, false)
                        inkHost.clearOverlayForRouteChange()
                        mainSession.goBack()
                        schedulePostNavigationSync()
                    }
                    else -> moveTaskToBack(true)
                }
            }
        })

        val launchedFromHistory = (intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
        val savedSessionStateStr = savedInstanceState?.getString("mat_gecko_session_state")
        val savedUrl = savedInstanceState?.getString("mat_last_url")?.takeIf { isSupportedUrl(it) }
        val restoredState = savedSessionStateStr?.let { raw ->
            runCatching { GeckoSession.SessionState.fromString(raw) }.getOrNull()
        }.takeIfRestorable()
        val restoreGeminiOpen = savedInstanceState?.getBoolean("mat_gemini_open", false) == true
        pendingRestoreGeminiOpen = restoreGeminiOpen
        if (savedInstanceState != null) {
            geminiWide = savedInstanceState.getBoolean("mat_gemini_wide", prefs.geminiWide)
            geminiUserTx = savedInstanceState.getFloat("mat_gemini_tx", 0f)
            geminiUserTy = savedInstanceState.getFloat("mat_gemini_ty", 0f)
        }
        btnGemWide.setImageResource(if (geminiWide) R.drawable.ic_minimize else R.drawable.ic_expand)
        btnGemWide.contentDescription = if (geminiWide) "Уменьшить окно Gemini" else "Развернуть окно Gemini"

        val loadInitialPage: () -> Unit = {
            if (!activityDestroyed && !mainSessionClosed && mainSession.isOpen) {
                if (app.builtInExt == null) {
                    initialLoadRanBeforeExtReady = true
                }
                if (app.isExtTerminalFailure) {
                    Toast.makeText(
                        this,
                        "Расширение переводчика не загрузилось — функции перевода ограничены",
                        Toast.LENGTH_LONG
                    ).show()
                }
                if (restoredState != null) {
                    lastSessionState = restoredState
                    mainFrameUrl = savedUrl ?: prefs.lastUrl
                    mainSession.restoreState(restoredState)
                    schedulePostNavigationSync()
                } else {
                    val intentUrl = if (launchedFromHistory || intent?.action != Intent.ACTION_VIEW) null
                    else parseStrictWebUrl(intent?.dataString)?.toString()?.takeIf { isMainPortSenderUrl(it) }
                    val startUrl = savedUrl
                        ?: intentUrl
                        ?: prefs.lastUrl.takeIf { isSupportedUrl(it) }
                        ?: Prefs.HOME_URL
                    mainFrameUrl = startUrl
                    mainSession.loadUri(startUrl)
                }
                val shouldRestoreGemini = pendingRestoreGeminiOpen
                pendingRestoreGeminiOpen = false
                if (shouldRestoreGemini && !geminiPanelOpen && !isFinishing) {
                    rootLayout.post {
                        if (!activityDestroyed && !isFinishing && !geminiPanelOpen) {
                            toggleGeminiPanel(true)
                        }
                    }
                }
            }
        }
        val needsExtGate = app.builtInExt == null && !app.isExtTerminalFailure
        if (needsExtGate) {
            var loaded = false
            var timeoutRunnable: Runnable? = null
            val cancelGate = {
                if (!loaded) {
                    loaded = true
                    timeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                    timeoutRunnable = null
                    bootGateUnsub?.invoke()
                    bootGateUnsub = null
                    cancelBootGate = null
                }
            }
            val loadOnce = {
                if (!loaded) {
                    cancelGate()
                    loadInitialPage()
                }
            }
            cancelBootGate = cancelGate
            val tr = Runnable { loadOnce() }
            timeoutRunnable = tr
            val gateTimeoutMs = if (BuildConfig.DEBUG || prefs.lastBuiltInExtVer != BuildConfig.VERSION_CODE) 5000L else 3500L
            mainHandler.postDelayed(tr, gateTimeoutMs)
            val unsub = app.whenBuiltInExtSettled { loadOnce() }
            if (loaded) unsub() else bootGateUnsub = unsub
        } else {
            loadInitialPage()
        }

        safeExecute(fastExecutor) {
            val crashLog = CrashReporter.readLastCrash(this)
            if (crashLog != null) {
                mainHandler.post {
                    if (!activityDestroyed && !isFinishing) {
                        showLastCrashDialog(crashLog)
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (fatalStartupShown || activityDestroyed || !::mainSession.isInitialized) return
        if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return
        if (intent.action != Intent.ACTION_VIEW) return
        val url = parseStrictWebUrl(intent.dataString)?.toString()?.takeIf { isMainPortSenderUrl(it) } ?: return
        cancelBootGate?.invoke()
        pendingRestoreGeminiOpen = false
        stripeCheckoutFlow = false
        stripeCheckoutStartedAtMs = 0L
        manualRecoveryUrl = null
        rendererCrashCount = 0
        cancelPendingMainReopen()
        hideNetErrorOverlay()
        if (mainSessionClosed || !mainSession.isOpen) {
            if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
                reopenMainSession(url, restoreSavedState = false)
            } else {
                lastSessionState = null
                pendingDeferredReloadUrl = url
                pendingSessionRestoreState = false
                pendingSessionReopen = true
            }
        } else {
            mainSession.loadUri(url)
        }
    }

    private fun isPointInView(v: View, rawX: Int, rawY: Int): Boolean {
        if (v.visibility != View.VISIBLE || v.width <= 0 || v.height <= 0) return false
        v.getLocationOnScreen(tmpTouchLoc)
        val l = tmpTouchLoc[0]
        val t = tmpTouchLoc[1]
        return rawX >= l && rawX < l + v.width && rawY >= t && rawY < t + v.height
    }

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        val action = ev.actionMasked
        if ((action == MotionEvent.ACTION_DOWN || action == MotionEvent.ACTION_UP) &&
            !fatalStartupShown &&
            !activityDestroyed &&
            ::canvasContainer.isInitialized &&
            ::geckoView.isInitialized &&
            activeDialog?.isShowing != true &&
            scalePopup?.isShowing != true
        ) {
            val rx = ev.rawX.toInt()
            val ry = ev.rawY.toInt()
            val inCanvas = isPointInView(canvasContainer, rx, ry)
            val inGemini = geminiPanel.visibility == View.VISIBLE && isPointInView(geminiPanel, rx, ry)
            if (inCanvas && !inGemini && netErrorOverlay.visibility != View.VISIBLE) {
                lastMainTouchAt = SystemClock.uptimeMillis()
                if (action == MotionEvent.ACTION_DOWN &&
                    (geminiView?.hasFocus() == true || geminiPopupView?.hasFocus() == true)
                ) {
                    lastGeminiNavGestureAt = 0L
                    hideSoftKeyboardFrom(if (geminiPopupView?.hasFocus() == true) geminiPopupView else geminiView)
                    geckoView.requestFocus()
                }
            }
        }
        return super.dispatchTouchEvent(ev)
    }

    private fun showLastCrashDialog(crashLog: String) {
        if (isFinishing || isDestroyed || activityDestroyed || window?.decorView?.windowToken == null) return
        val safeLog = CrashReporter.redact(crashLog, prefs.geminiKey)
        val themeRes = if (prefs.darkMode) R.style.Theme_MathAcademy_Dialog_Alert_Dark else R.style.Theme_MathAcademy_Dialog_Alert_Light
        val p = chromePalette(prefs.darkMode)
        val pad = (14 * resources.displayMetrics.density).toInt()
        val tv = TextView(this).apply {
            text = safeLog
            textSize = 11f
            typeface = Typeface.MONOSPACE
            setTextColor(p.fg)
            setTextIsSelectable(true)
            setPadding(pad, pad, pad, pad)
        }
        val sc = ScrollView(this).apply { addView(tv) }
        val dlg = AlertDialog.Builder(ContextThemeWrapper(this, themeRes))
            .setTitle("Лог прошлого вылета")
            .setView(sc)
            .setPositiveButton("Скопировать") { _, _ ->
                runCatching {
                    val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    cm.setPrimaryClip(newSensitivePlainTextClip("Crash Log", safeLog))
                    Toast.makeText(this, "Лог скопирован", Toast.LENGTH_SHORT).show()
                }
                CrashReporter.clearLastCrash(this)
            }
            .setNegativeButton("Очистить") { _, _ ->
                CrashReporter.clearLastCrash(this)
            }
            .create()
        dlg.setOnDismissListener { if (activeDialog === dlg) activeDialog = null }
        runCatching { activeDialog?.dismiss() }
        activeDialog = dlg
        runCatching {
            dlg.show()
            styleAlertDialog(dlg)
        }.onFailure { if (activeDialog === dlg) activeDialog = null }
    }

    private val sharedGeckoInsetsListener = androidx.core.view.OnApplyWindowInsetsListener { v, insets ->
        val rawApplied = insets.toWindowInsets()?.let { wi ->
            v.onApplyWindowInsets(wi)?.let { applied ->
                WindowInsetsCompat.toWindowInsetsCompat(applied, v)
            }
        } ?: insets
        // rootLayout ALREADY pads for IME, systemBars & displayCutout (adjustResize).
        // Strip them before forwarding to GeckoDisplay so Gecko never double-subtracts keyboard
        // height from floating Gemini or skews captureTaskIntoGemini() visualViewport crop!
        val zeroedBuilder = WindowInsetsCompat.Builder(rawApplied)
            .setInsets(
                WindowInsetsCompat.Type.ime() or
                    WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout(),
                androidx.core.graphics.Insets.NONE
            )
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            @Suppress("DEPRECATION")
            zeroedBuilder.setSystemWindowInsets(androidx.core.graphics.Insets.NONE)
        }
        val zeroedForGecko = zeroedBuilder.build()
        if (::geckoView.isInitialized && geckoView.isAttachedToWindow && !geckoView.isDetachingFromWindow) {
            geckoView.forwardDisplayWindowInsets(v, zeroedForGecko)
        }
        geminiView?.takeIf { it.isAttachedToWindow && !it.isDetachingFromWindow }?.let { gv ->
            gv.forwardDisplayWindowInsets(v, zeroedForGecko)
        }
        geminiPopupView?.takeIf { it.isAttachedToWindow && !it.isDetachingFromWindow }?.let { pv ->
            pv.forwardDisplayWindowInsets(v, zeroedForGecko)
        }
        rawApplied
    }

    private fun installSharedGeckoInsetsDispatcher() {
        if (activityDestroyed || isDestroyed || !MathGeckoView.canForwardDisplayInsets) return
        val decorRoot = window?.decorView?.rootView ?: return
        ViewCompat.setOnApplyWindowInsetsListener(decorRoot, sharedGeckoInsetsListener)
    }

    private fun GeckoSession.SessionState?.takeIfRestorable(): GeckoSession.SessionState? =
        this?.takeIf { st ->
            st.isNotEmpty() && st.currentIndex in 0 until st.size && isSupportedUrl(st[st.currentIndex].uri)
        }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (fatalStartupShown || !::prefs.isInitialized) return
        lastSessionState.takeIfRestorable()?.let { st ->
            runCatching {
                val raw = st.toString()
                if (raw.length <= 200_000) outState.putString("mat_gecko_session_state", raw)
            }
        }
        val cur = mainFrameUrl
        if (isSupportedUrl(cur)) {
            outState.putString("mat_last_url", cur)
            if (cur != null && Prefs.isAllowedMainSaveUrl(cur)) prefs.lastUrl = cur
        }
        outState.putBoolean("mat_gemini_open", geminiPanelOpen || pendingRestoreGeminiOpen)
        outState.putBoolean("mat_gemini_wide", geminiWide)
        outState.putFloat("mat_gemini_tx", geminiUserTx)
        outState.putFloat("mat_gemini_ty", geminiUserTy)
    }

    private fun isGeminiAuthInProgress(): Boolean =
        geminiPopupSession != null ||
            (!geminiCurrentUrl.isNullOrBlank() &&
                (!isGeminiAppUrl(geminiCurrentUrl) || isGeminiAuthCallbackUrl(geminiCurrentUrl)))

    private fun dismissAllSelectionActionModes() {
        mainSelectionDelegate?.dismissActionMode()
        geminiSelectionDelegate?.dismissActionMode()
        geminiPopupSelectionDelegate?.dismissActionMode()
    }

    @Suppress("DEPRECATION")
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW &&
            !fatalStartupShown && !activityDestroyed && !mainSessionClosed && ::inkChannel.isInitialized
        ) {
            inkChannel.post(JSONObject().put("op", "trimMemory"))
        }
        if (geminiSession == null) return
        if (isGeminiAuthInProgress() || pendingGeminiFilePrompt != null) return
        if (!geminiPanelOpen) {
            val shouldReclaim = level == TRIM_MEMORY_RUNNING_LOW ||
                level == TRIM_MEMORY_RUNNING_CRITICAL ||
                level >= TRIM_MEMORY_BACKGROUND
            if (shouldReclaim) {
                destroyGeminiSession()
            }
            return
        }
        val bgTrim = !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) &&
            (level >= TRIM_MEMORY_BACKGROUND || level == TRIM_MEMORY_RUNNING_CRITICAL)
        if (bgTrim) {
            pendingGeminiReload = true
            destroyGeminiSession()
        }
    }

    @Suppress("DEPRECATION")
    override fun onLowMemory() {
        super.onLowMemory()
        if (!fatalStartupShown && !activityDestroyed && !mainSessionClosed && ::inkChannel.isInitialized) {
            inkChannel.post(JSONObject().put("op", "trimMemory"))
        }
        if (geminiSession == null || isGeminiAuthInProgress() || pendingGeminiFilePrompt != null) return
        if (!geminiPanelOpen || !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
            if (geminiPanelOpen) pendingGeminiReload = true
            destroyGeminiSession()
        }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        if (fatalStartupShown) return
        requestMaxRefreshRate()
        installSharedGeckoInsetsDispatcher()
    }

    override fun onStart() {
        super.onStart()
        if (fatalStartupShown || !::mainSession.isInitialized) return
        val deferred = pendingDeferredReloadUrl
        if (pendingSessionReopen || (mainSessionClosed && deferred != null)) {
            val restoreState = pendingSessionRestoreState
            pendingDeferredReloadUrl = null
            pendingSessionRestoreState = true
            reopenMainSession(deferred ?: mainFrameUrl ?: prefs.lastUrl, restoreSavedState = restoreState)
        }
        if (pendingGeminiReload) {
            pendingGeminiReload = false
            if (geminiPanelOpen && !mainSessionClosed) {
                val gs = ensureGeminiSession()
                geminiLoaded = true
                loadGeminiUri(gs, prefs.lastGeminiUrl)
            }
        }
        if (!mainSessionClosed && mainSession.isOpen) {
            mainSession.setActive(true)
        }
        if (geminiPanelOpen) {
            geminiSession?.takeIf { it.isOpen }?.setActive(true)
            geminiPopupSession?.takeIf { it.isOpen }?.setActive(true)
        }
        if (networkOnline) {
            SharedNetworkStack.prewarm(true)
        }
    }

    override fun onResume() {
        super.onResume()
        activityResumed = true
        if (fatalStartupShown || !::mainSession.isInitialized) return
        requestMaxRefreshRate()
        if (netErrorOverlay.visibility == View.VISIBLE && networkOnline &&
            !isHardNetError && manualRecoveryUrl == null &&
            mainErrorRetryRunnable == null && failedMainFrameUrl != null
        ) {
            mainErrorRetryAttempt = 0
            retryMainFrameNow()
        }
        if (pendingTranslationRetryOnResume && networkOnline && translateEnabled &&
            !mainSessionClosed && isSupportedUrl(mainFrameUrl)
        ) {
            pendingTranslationRetryOnResume = false
            if (lastError.isBlank() || isRetryableLastError(lastError)) {
                lastError = ""
                updateTranslateButton()
                dispatchToPage(JSONObject().put("type", "retry"))
            }
        } else if (!translateEnabled) {
            pendingTranslationRetryOnResume = false
        }
        maybeAutoRetryGeminiBanner()
    }

    override fun onPause() {
        activityResumed = false
        if (fatalStartupShown || !::mainSession.isInitialized) {
            super.onPause()
            return
        }
        dismissAllSelectionActionModes()
        cancelKeyRepeat()
        cancelGeminiErrorRetry()
        if (geminiShotBusy || pendingGeminiShotUntilMs > 0L) cancelInFlightGeminiShot()
        mainErrorRetryRunnable?.let { mainHandler.removeCallbacks(it) }
        mainErrorRetryRunnable = null
        runCatching { scalePopup?.dismiss() }
        scalePopup = null
        val gUrl = geminiCurrentUrl
        if (Prefs.isAllowedGeminiSaveUrl(gUrl) && gUrl != null && prefs.lastGeminiUrl != gUrl) {
            prefs.lastGeminiUrl = gUrl
        }
        super.onPause()
    }

    override fun onStop() {
        if (!fatalStartupShown) {
            if (::inkHost.isInitialized) inkHost.onWindowFocusLost()
            if (::inkOverlay.isInitialized) inkOverlay.clearAll()
            if (::mainSession.isInitialized) {
                if (mainReopenRunnable != null && mainSessionClosed && manualRecoveryUrl == null) {
                    pendingSessionReopen = true
                    if (pendingDeferredReloadUrl == null) {
                        pendingDeferredReloadUrl = mainFrameUrl?.takeIf { isSupportedUrl(it) } ?: prefs.lastUrl
                    }
                }
                cancelPendingMainReopen()
                geminiPopupSession?.takeIf { it.isOpen }?.setActive(false)
                geminiSession?.takeIf { it.isOpen }?.setActive(false)
                if (!mainSessionClosed && mainSession.isOpen) mainSession.setActive(false)
            }
            SharedNetworkStack.evictIdleAsync()
            if (::cacheDb.isInitialized) {
                cacheDb.flushAndCheckpointPassive()
            }
        }
        super.onStop()
    }

    override fun onMultiWindowModeChanged(isInMultiWindowMode: Boolean, newConfig: Configuration) {
        super.onMultiWindowModeChanged(isInMultiWindowMode, newConfig)
        if (fatalStartupShown || !::rootLayout.isInitialized) return
        if (::inkHost.isInitialized) inkHost.onWindowFocusLost()
        if (::inkOverlay.isInitialized) inkOverlay.clearAll()
        applyImmersiveMode(domFullScreen || prefs.immersiveMode)
        ViewCompat.requestApplyInsets(rootLayout)
        rootLayout.post {
            if (activityDestroyed) return@post
            applyResponsiveTopBar(topBar.width.takeIf { it > 0 } ?: currentWindowWidthPx())
            clampExitFullscreenTranslation()
            if (geminiPanelOpen) updateGeminiPanelSize()
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (fatalStartupShown || !::geckoRuntime.isInitialized) return
        geckoRuntime.configurationChanged(newConfig)
        requestMaxRefreshRate()
        if (::inkHost.isInitialized) inkHost.onWindowFocusLost()
        if (::inkOverlay.isInitialized) inkOverlay.clearAll()
        if (geminiShotBusy || pendingGeminiShotUntilMs > 0L) cancelInFlightGeminiShot()
        runCatching { scalePopup?.dismiss() }
        scalePopup = null
        lastTopBarW = 0
        lastCanvasW = 0
        lastCanvasH = 0
        if (newConfig.densityDpi != lastAppliedDensityDpi) {
            lastAppliedDensityDpi = newConfig.densityDpi
            applyChromeTheme(prefs.darkMode)
        }
        rootLayout.post {
            if (activityDestroyed) return@post
            val gvW = geckoView.width
            if (gvW > 0) cachedWebViewWidthPx = gvW
            if (!mainSessionClosed && mathPadBuilt && currentMathPadBucket() != lastMathPadBucket) {
                rebuildMathPadKeys()
            }
            applyResponsiveTopBar(topBar.width.takeIf { it > 0 } ?: currentWindowWidthPx())
            if (geminiPanelOpen) updateGeminiPanelSize()
            clampExitFullscreenTranslation()
            updateNetErrorCardWidth()
            if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) applyPageScale(prefs.pageScale)
            settingsResizeCallback?.invoke()
        }
    }

    private fun safeExecute(exec: ExecutorService, block: () -> Unit): Boolean {
        if (activityDestroyed || exec.isShutdown) return false
        return try {
            exec.execute(block)
            true
        } catch (_: RejectedExecutionException) {
            false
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
        if (fatalStartupShown || !::prefs.isInitialized) return
        if (hasFocus) {
            registerPenReceiver()
            if ((prefs.immersiveMode || domFullScreen) && !isInMultiWindowMode) applyImmersiveMode(true)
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

    // ==================== MAIN GECKOVIEW & BUILT-IN EXTENSION PORTS ====================

    private fun buildMainSessionSettings(): GeckoSessionSettings =
        GeckoSessionSettings.Builder()
            .usePrivateMode(false)
            .useTrackingProtection(false)
            .userAgentMode(GeckoSessionSettings.USER_AGENT_MODE_MOBILE)
            .viewportMode(GeckoSessionSettings.VIEWPORT_MODE_MOBILE)
            .displayMode(GeckoSessionSettings.DISPLAY_MODE_BROWSER)
            .suspendMediaWhenInactive(true)
            .allowJavascript(true)
            .fullAccessibilityTree(false)
            .build()

    private fun setupGeckoView() {
        mainChannel = GeckoPortChannel(
            mainHandler = mainHandler,
            allowSenderUrl = { isMainPortSenderUrl(it) },
            onInboundMessage = { msg, port -> handleMainPortInbound(msg, port) }
        )
        inkChannel = GeckoPortChannel(
            mainHandler = mainHandler,
            allowSenderUrl = { isMainPortSenderUrl(it) },
            onDisconnected = {
                if (!activityDestroyed && !mainSessionClosed && ::inkHost.isInitialized) {
                    inkHost.resetForNavigation(clearOverlay = false)
                }
            },
            onInboundMessage = { msg, port -> handleInkPortInbound(msg, port) }
        )

        mainSession = GeckoSession(buildMainSessionSettings()).apply {
            navigationDelegate = createMainNavigationDelegate()
            progressDelegate = createMainProgressDelegate()
            contentDelegate = createMainContentDelegate()
            permissionDelegate = createMainPermissionDelegate()
            promptDelegate = createMainPromptDelegate()
            val selDel = MatSelectionActionDelegate(this@MainActivity, this)
            mainSelectionDelegate = selDel
            selectionActionDelegate = selDel
            compositorScrollDelegate = object : GeckoSession.CompositorScrollDelegate {
                override fun onScrollChanged(
                    session: GeckoSession,
                    update: GeckoSession.ScrollPositionUpdate
                ) {
                    if (session === mainSession && !activityDestroyed) {
                        if (Looper.myLooper() == Looper.getMainLooper()) {
                            inkHost.onCompositorScrollChanged(session, update)
                        } else {
                            mainHandler.post {
                                if (!activityDestroyed && session === mainSession) {
                                    inkHost.onCompositorScrollChanged(session, update)
                                }
                            }
                        }
                    }
                }
            }
        }

        mainSession.open(geckoRuntime)
        mainSessionClosed = false
        mainSession.setPriorityHint(GeckoSession.PRIORITY_HIGH)
        val bgColor = chromePalette(prefs.darkMode).bg
        geckoView.onWindowAttachmentChanged = {
            if (!activityDestroyed) installSharedGeckoInsetsDispatcher()
        }
        geckoView.setBackgroundColor(bgColor)
        geckoView.coverUntilFirstPaint(bgColor)
        geckoView.setSession(mainSession)
        mainSession.compositorController.setClearColor(bgColor)
        geckoView.addOnLayoutChangeListener(geckoViewLayoutListener)
        attachMainPortDelegates(mainSession)
        installSharedGeckoInsetsDispatcher()
    }

    private fun attachMainPortDelegates(session: GeckoSession) {
        mainExtUnsub?.invoke()
        mainExtUnsub = (application as MatApplication).whenBuiltInExtReady { ext ->
            if (activityDestroyed || session !== mainSession || !session.isOpen) return@whenBuiltInExtReady
            session.webExtensionController.setMessageDelegate(ext, mainChannel.messageDelegate, "matNative")
            session.webExtensionController.setMessageDelegate(ext, inkChannel.messageDelegate, "matInk")
            if (initialLoadRanBeforeExtReady) {
                initialLoadRanBeforeExtReady = false
                if (!mainSessionClosed && isSupportedUrl(mainFrameUrl) && !mainChannel.isConnected) {
                    mainHandler.postDelayed({
                        if (!activityDestroyed &&
                            !mainSessionClosed &&
                            session === mainSession &&
                            session.isOpen &&
                            isSupportedUrl(mainFrameUrl) &&
                            !mainChannel.isConnected
                        ) {
                            geckoView.coverUntilFirstPaint(chromePalette(prefs.darkMode).bg)
                            session.reload()
                        }
                    }, 80L)
                }
            }
        }
    }

    private fun buildBootConfigJson(url: String?, inkKey: String, inkDraft: String): JSONObject =
        JSONObject()
            .put("kind", "bootRes")
            .put("theme", prefs.currentThemeName())
            .put("dark", prefs.darkMode)
            .put("auto", prefs.autoTranslate)
            .put("lang", prefs.targetLang)
            .put("hasKey", prefs.geminiKey.isNotBlank())
            .put("scale", prefs.pageScale)
            .put("textZoom", prefs.textZoom)
            .put("dpW", webViewDpWidth().toDouble())
            .put("sysIme", prefs.mathPadSystemIme)
            .put("lowNet", prefs.lowNetworkMode)
            .put("cacheEpoch", prefs.cacheEpoch)
            .put("site", if (isArxivUrl(url)) "arxiv" else "mathacademy")
            .put("hasXp", prefs.hasSavedXp())
            .put("xpCount", prefs.xpCount)
            .put("xpGoal", prefs.xpGoal)
            .put("inkKey", inkKey)
            .put("inkDraft", inkDraft)

    private fun handleMainPortInbound(msg: JSONObject, port: WebExtension.Port) {
        if (activityDestroyed || mainSessionClosed) return
        when (msg.optString("kind")) {
            "boot" -> {
                val url = port.sender.url ?: mainFrameUrl ?: ""
                val inkKey = msg.optString("inkKey", "/")
                val fastDraft = if (isSupportedUrl(url) && inkKey.isNotEmpty()) {
                    inkDraftStore.peekFast(inkKey)
                } else ""
                if (fastDraft != null) {
                    mainChannel.postToPort(port, buildBootConfigJson(url, inkKey, fastDraft))
                } else {
                    safeExecute(fastExecutor) {
                        val draft = runCatching { inkDraftStore.load(inkKey) }.getOrDefault("")
                        mainHandler.post {
                            if (!activityDestroyed && !mainSessionClosed) {
                                mainChannel.postToPort(port, buildBootConfigJson(url, inkKey, draft))
                            }
                        }
                    }
                }
            }
            "rpc" -> {
                val rid = msg.optString("rid")
                val payload = msg.optJSONObject("msg") ?: JSONObject()
                val type = payload.optString("type")
                val senderUrl = port.sender.url
                if (type == "invalidate") {
                    val resObj = try {
                        val data = handleBridgeMessage(payload, senderUrl = senderUrl)
                        JSONObject()
                            .put("kind", "rpcRes")
                            .put("rid", rid)
                            .put("ok", true)
                            .put("data", data)
                    } catch (e: Throwable) {
                        JSONObject()
                            .put("kind", "rpcRes")
                            .put("rid", rid)
                            .put("ok", false)
                            .put("error", CrashReporter.redact(e.message ?: e.toString(), prefs.geminiKey))
                    }
                    if (!activityDestroyed && !mainSessionClosed) {
                        mainChannel.postToPort(port, resObj)
                    }
                    return
                }
                if (type == "loadPageInk") {
                    val key = payload.optString("key", "")
                    val fast = if (key.isEmpty()) "" else inkDraftStore.peekFast(key)
                    if (fast != null) {
                        if (!activityDestroyed && !mainSessionClosed) {
                            mainChannel.postToPort(
                                port,
                                JSONObject()
                                    .put("kind", "rpcRes")
                                    .put("rid", rid)
                                    .put("ok", true)
                                    .put("data", JSONObject().put("ok", true).put("raw", fast))
                            )
                        }
                        return
                    }
                }
                val exec = when (type) {
                    "translate", "explain" -> netExecutor
                    "cacheGet", "loadPageInk" -> cacheExecutor
                    else -> fastExecutor
                }
                val submitCancelGen = engine.currentCancelGen()
                safeExecute(exec) {
                    val resObj = try {
                        val data = handleBridgeMessage(payload, submitCancelGen, senderUrl = senderUrl)
                        JSONObject()
                            .put("kind", "rpcRes")
                            .put("rid", rid)
                            .put("ok", true)
                            .put("data", data)
                    } catch (e: Throwable) {
                        JSONObject()
                            .put("kind", "rpcRes")
                            .put("rid", rid)
                            .put("ok", false)
                            .put("error", CrashReporter.redact(e.message ?: e.toString(), prefs.geminiKey))
                    }
                    if (!activityDestroyed && !mainSessionClosed) {
                        mainChannel.postToPort(port, resObj)
                    }
                }
            }
            "evt" -> {
                val data = msg.optJSONObject("data") ?: JSONObject()
                when (msg.optString("name")) {
                    "onRouteChanged" -> {
                        val href = data.optString("href", "")
                        if (href.isNotBlank() && isMainPortSenderUrl(href)) {
                            val nextRoute = urlWithoutFragment(href)
                            val prevRoute = urlWithoutFragment(lastVisitedUrl)
                            if (!nextRoute.isNullOrEmpty() && nextRoute != prevRoute) {
                                val now = SystemClock.uptimeMillis()
                                recentSpaRoutes.removeAll { now - it.second > 2_000L || it.first == nextRoute }
                                while (recentSpaRoutes.size >= 8) recentSpaRoutes.removeFirst()
                                recentSpaRoutes.addLast(nextRoute to now)
                                mainFrameUrl = href
                                lastVisitedUrl = href
                                if (Prefs.isAllowedMainSaveUrl(href) && prefs.lastUrl != href) prefs.lastUrl = href
                                if (domFullScreen) {
                                    domFullScreen = false
                                    restoreGeminiAfterFullScreen()
                                    applyImmersiveMode(prefs.immersiveMode)
                                }
                                engine.cancelActiveCalls()
                                inFlightCount = 0
                                lastError = ""
                                updateTranslateButton()
                                setMathPadVisible(false, false, false)
                                inkHost.clearOverlayForRouteChange()
                                lastClearedInkNavGen = pageNavGen.get()
                            }
                        }
                    }
                    "onState" -> applyPageState(data)
                    "onDarkChanged" -> {
                        val dark = data.optBoolean("dark", prefs.darkMode)
                        if (prefs.darkMode != dark) {
                            prefs.darkMode = dark
                            applyChromeTheme(dark)
                        }
                    }
                    "onXpChanged" -> {
                        prefs.xpCount = data.optInt("count", prefs.xpCount)
                        val goal = data.optInt("goal", 0)
                        if (goal > 0) prefs.xpGoal = goal
                    }
                    "savePageInk" -> {
                        val key = data.optString("key", "")
                        val json = data.optString("json", "")
                        if (key.isNotEmpty()) {
                            inkDraftStore.save(key, json)
                        }
                    }
                    "copyToClipboard" -> {
                        if (!activityResumed) return
                        val text = data.optString("text", "").take(8192)
                        try {
                            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                            cm.setPrimaryClip(ClipData.newPlainText("MathAcademy Calc", text))
                        } catch (_: Throwable) {
                        }
                    }
                    "onMathPreFocus" -> {
                        val isMq = data.optBoolean("mq", false)
                        if (!mainSessionClosed &&
                            hasWindowFocus() &&
                            activeDialog?.isShowing != true &&
                            scalePopup?.isShowing != true &&
                            geminiView?.hasFocus() != true &&
                            geminiPopupView?.hasFocus() != true
                        ) {
                            geckoView.hintSuppressSoftIme(isMq && !mathPadSystemIme)
                        }
                    }
                    "onMathInputFocus" -> {
                        val focused = data.optBoolean("focused", false)
                        val isMq = data.optBoolean("isMq", false)
                        val wantIme = data.optBoolean("wantSystemIme", false)
                        if (focused && (
                            !hasWindowFocus() ||
                                scalePopup?.isShowing == true ||
                                activeDialog?.isShowing == true ||
                                geminiView?.hasFocus() == true ||
                                geminiPopupView?.hasFocus() == true
                            )
                        ) {
                            return
                        }
                        if (!focused && (geminiView?.hasFocus() == true || geminiPopupView?.hasFocus() == true)) {
                            cancelKeyRepeat()
                            mathPadVisible = false
                            mathPadIsMq = false
                            mathPadFxPage = false
                            val wasVisible = mathPadContainer.visibility == View.VISIBLE
                            mathPadContainer.visibility = View.GONE
                            if (wasVisible || lastMathPadHeight != 0) {
                                lastMathPadHeight = 0
                                if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
                                    mainHandler.post {
                                        if (!activityDestroyed && !mainSessionClosed) {
                                            inkChannel.post(JSONObject().put("op", "pushMetrics").put("immediate", true))
                                        }
                                    }
                                }
                            }
                            return
                        }
                        setMathPadVisible(focused, isMq, wantIme)
                    }
                }
            }
        }
    }

    private fun handleInkPortInbound(msg: JSONObject, port: WebExtension.Port) {
        if (activityDestroyed || mainSessionClosed) return
        when (msg.optString("op")) {
            "drawState" -> {
                val data = msg.optJSONObject("data") ?: return
                inkHost.updateDrawState(data)
            }
            "viewportMetrics" -> {
                val data = msg.optJSONObject("data") ?: return
                inkHost.updateViewportMetrics(data)
            }
        }
    }

    private fun urlWithoutFragment(u: String?): String? = u?.substringBefore('#')

    private fun isStripeFlowHost(host: String): Boolean =
        host == "checkout.stripe.com" ||
            host == "billing.stripe.com" ||
            host == "hooks.stripe.com" ||
            host == "link.com" || host.endsWith(".link.com") ||
            host == "hcaptcha.com" || host.endsWith(".hcaptcha.com")

    private fun isStripeFlowActive(now: Long = SystemClock.uptimeMillis()): Boolean {
        if (!stripeCheckoutFlow) return false
        if (now - stripeCheckoutStartedAtMs > 3 * 60_000L) {
            stripeCheckoutFlow = false
            stripeCheckoutStartedAtMs = 0L
            return false
        }
        return true
    }

    private fun cancelPendingMainReopen() {
        mainReopenRunnable?.let { mainHandler.removeCallbacks(it) }
        mainReopenRunnable = null
    }

    private fun createMainNavigationDelegate() = object : GeckoSession.NavigationDelegate {
        override fun onLoadRequest(
            session: GeckoSession,
            request: GeckoSession.NavigationDelegate.LoadRequest
        ): GeckoResult<AllowOrDeny> {
            if (session !== mainSession) return GeckoResult.deny()
            val now = SystemClock.uptimeMillis()
            if (request.hasUserGesture) lastUserNavGestureAt = now
            val recentGesture = request.hasUserGesture || (now - lastUserNavGestureAt in 0L..2500L)

            val rawUri = request.uri
            if (rawUri.startsWith("about:", ignoreCase = true)) {
                return if (rawUri.equals("about:blank", ignoreCase = true)) GeckoResult.allow() else GeckoResult.deny()
            }
            if (rawUri.startsWith("blob:", ignoreCase = true)) {
                val inner = parseStrictWebUrl(rawUri.substring(5))
                return if (inner != null && isInAppHost(normalizedHost(inner))) GeckoResult.allow() else GeckoResult.deny()
            }
            if (rawUri.startsWith("data:", ignoreCase = true) || rawUri.startsWith("javascript:", ignoreCase = true)) {
                return GeckoResult.deny()
            }
            if (rawUri.startsWith("mailto:", ignoreCase = true) || rawUri.startsWith("tel:", ignoreCase = true)) {
                if (recentGesture) runCatching { Uri.parse(rawUri) }.getOrNull()?.let { openExternalSafe(it) }
                return GeckoResult.deny()
            }

            val parsed = parseStrictWebUrl(rawUri, allowHttp = true) ?: return GeckoResult.deny()
            val scheme = parsed.scheme
            val host = normalizedHost(parsed)
            val targetNew = request.target == GeckoSession.NavigationDelegate.TARGET_WINDOW_NEW
            val httpsUrl = if (scheme == "http") parsed.newBuilder().scheme("https").build().toString() else parsed.toString()

            fun loadBypassingDelegate(url: String) {
                var flags = GeckoSession.LOAD_FLAGS_BYPASS_LOAD_URI_DELEGATE
                if (request.isRedirect) flags = flags or GeckoSession.LOAD_FLAGS_REPLACE_HISTORY
                session.load(GeckoSession.Loader().uri(url).flags(flags))
            }

            if (isInAppHost(host)) {
                if (!isStripeFlowHost(host)) {
                    stripeCheckoutFlow = false
                    stripeCheckoutStartedAtMs = 0L
                } else if (host == "checkout.stripe.com" || host == "billing.stripe.com" || host == "hooks.stripe.com") {
                    stripeCheckoutFlow = true
                    stripeCheckoutStartedAtMs = now
                }
                if (scheme == "http" || targetNew) {
                    loadBypassingDelegate(httpsUrl)
                    return GeckoResult.deny()
                }
                return GeckoResult.allow()
            }

            val curHost = parseStrictWebUrl(mainFrameUrl)?.let(::normalizedHost)
            val isStripeOrigin = curHost == "checkout.stripe.com" ||
                curHost == "billing.stripe.com" ||
                curHost == "hooks.stripe.com"
            val activeStripe = isStripeFlowActive(now)
            if (scheme == "https" && (activeStripe || isStripeOrigin) &&
                (request.isRedirect || (!targetNew && isStripeOrigin))
            ) {
                if (!stripeCheckoutFlow || isStripeOrigin) {
                    stripeCheckoutFlow = true
                    stripeCheckoutStartedAtMs = now
                }
                if (targetNew) {
                    if (recentGesture) openExternalSafe(Uri.parse(parsed.toString()))
                    return GeckoResult.deny()
                }
                return GeckoResult.allow()
            }
            if (!request.isRedirect && !targetNew) {
                stripeCheckoutFlow = false
                stripeCheckoutStartedAtMs = 0L
            }

            if (recentGesture) openExternalSafe(Uri.parse(parsed.toString()))
            val activeUrl = mainFrameUrl
            if (!activeUrl.isNullOrBlank()) {
                inkHost.inkEnabledForPage = isMainPortSenderUrl(activeUrl)
                schedulePostNavigationSync()
            }
            return GeckoResult.deny()
        }

        override fun onCanGoBack(session: GeckoSession, canGoBack: Boolean) {
            if (session !== mainSession) return
            canGoBackState = canGoBack
            updateBackButton(canGoBack)
        }

        override fun onLocationChange(
            session: GeckoSession,
            url: String?,
            perms: MutableList<GeckoSession.PermissionDelegate.ContentPermission>,
            hasUserGesture: Boolean
        ) {
            if (session !== mainSession) return
            pendingNavUrl = null
            val prevRoute = urlWithoutFragment(lastVisitedUrl)
            val nextRoute = urlWithoutFragment(url)
            val routeChanged = nextRoute != prevRoute
            if (!nextRoute.isNullOrEmpty()) {
                val now = SystemClock.uptimeMillis()
                recentSpaRoutes.removeAll { now - it.second > 2_000L }
                if (routeChanged) {
                    val staleIdx = recentSpaRoutes.indexOfFirst { it.first == nextRoute && now - it.second < 1_500L }
                    if (staleIdx >= 0) {
                        recentSpaRoutes.removeAt(staleIdx)
                        if (!url.isNullOrBlank() && !url.equals("about:blank", ignoreCase = true)) {
                            hideNetErrorOverlay()
                        }
                        return
                    }
                } else {
                    recentSpaRoutes.removeAll { it.first == nextRoute }
                }
            }
            mainFrameUrl = url
            lastVisitedUrl = url
            val supported = isSupportedUrl(url)
            val portEligible = isMainPortSenderUrl(url)
            if (!url.isNullOrBlank() && !url.equals("about:blank", ignoreCase = true)) {
                hideNetErrorOverlay()
            }
            if (supported) {
                stripeCheckoutFlow = false
                stripeCheckoutStartedAtMs = 0L
            }
            if (!portEligible) {
                mainChannel.disconnect()
                inkChannel.disconnect()
                setMathPadVisible(false, false, false)
            }
            inkHost.inkEnabledForPage = portEligible
            if (routeChanged) {
                if (domFullScreen) {
                    domFullScreen = false
                    restoreGeminiAfterFullScreen()
                    applyImmersiveMode(prefs.immersiveMode)
                }
                engine.cancelActiveCalls()
                inFlightCount = 0
                lastError = ""
                updateTranslateButton()
                setMathPadVisible(false, false, false)
                inkHost.clearOverlayForRouteChange()
                lastClearedInkNavGen = pageNavGen.get()
            } else if (portEligible) {
                inkChannel.post(JSONObject().put("op", "pushMetrics").put("immediate", true))
            }
            if (portEligible && url != null) {
                if (Prefs.isAllowedMainSaveUrl(url) && prefs.lastUrl != url) prefs.lastUrl = url
                applyPageScale(prefs.pageScale)
                if (routeChanged) {
                    mainChannel.post(JSONObject().put("kind", "cmd").put("cmd", "checkRoute"))
                    inkChannel.post(JSONObject().put("op", "checkRoute"))
                }
                inkChannel.post(JSONObject().put("op", "syncNative"))
            }
        }

        override fun onLoadError(
            session: GeckoSession,
            uri: String?,
            error: WebRequestError
        ): GeckoResult<String>? {
            if (session !== mainSession) return null
            if (error.code == WebRequestError.ERROR_CONTENT_CRASHED) return null
            val failedUrl = (uri?.takeIf { it.isNotBlank() } ?: pendingNavUrl)?.takeIf { it.isNotBlank() }
            if (failedUrl != null && (
                    isSupportedUrl(failedUrl) ||
                        parseStrictWebUrl(failedUrl, allowHttp = true)?.let { isInAppHost(normalizedHost(it)) } == true ||
                        isStripeFlowActive()
                )
            ) {
                failedNavGen = pageNavGen.get()
                if (isTransientGeckoError(error)) {
                    showNetErrorOverlay(failedUrl, geckoErrorDetail(error))
                } else {
                    val isCert = error.code == WebRequestError.ERROR_SECURITY_BAD_CERT ||
                        error.code == WebRequestError.ERROR_BAD_HSTS_CERT ||
                        error.code == WebRequestError.ERROR_HTTPS_ONLY
                    showHardErrorOverlay(failedUrl, geckoErrorDetail(error), isCertError = isCert)
                }
                // Return Kotlin null -> aborts Gecko's built-in about:neterror cleanly!
                return null
            }
            val activeUrl = mainFrameUrl
            inkHost.inkEnabledForPage = isMainPortSenderUrl(activeUrl)
            schedulePostNavigationSync()
            return null
        }

        override fun onNewSession(session: GeckoSession, uri: String): GeckoResult<GeckoSession> {
            if (session !== mainSession) return GeckoResult.fromValue(null)
            val parsed = parseStrictWebUrl(uri, allowHttp = true)
            if (parsed != null) {
                val host = normalizedHost(parsed)
                val httpsUrl = if (parsed.scheme == "http") parsed.newBuilder().scheme("https").build().toString() else parsed.toString()
                if (isInAppHost(host)) {
                    if (!isStripeFlowHost(host)) {
                        stripeCheckoutFlow = false
                        stripeCheckoutStartedAtMs = 0L
                    }
                    session.load(
                        GeckoSession.Loader()
                            .uri(httpsUrl)
                            .flags(GeckoSession.LOAD_FLAGS_BYPASS_LOAD_URI_DELEGATE)
                    )
                } else if (SystemClock.uptimeMillis() - lastUserNavGestureAt in 0L..2500L) {
                    openExternalSafe(Uri.parse(parsed.toString()))
                }
            }
            return GeckoResult.fromValue(null)
        }
    }

    private fun createMainProgressDelegate() = object : GeckoSession.ProgressDelegate {
        override fun onPageStart(session: GeckoSession, url: String) {
            if (session !== mainSession) return
            val prevUrl = mainFrameUrl
            pageNavGen.incrementAndGet()
            recentSpaRoutes.clear()
            failedNavGen = -1L
            mainErrorRetryRunnable?.let { mainHandler.removeCallbacks(it) }
            mainErrorRetryRunnable = null
            pendingNavUrl = url
            val docChanging = prevUrl == null || urlWithoutFragment(url) != urlWithoutFragment(prevUrl)
            if (prevUrl != null && docChanging) {
                engine.cancelActiveCalls()
            }
            manualRecoveryUrl = null
            pendingDeferredReloadUrl = null
            if (docChanging) {
                inFlightCount = 0
                lastError = ""
                setMathPadVisible(false, false, false)
                // Keep ink overlay visible during slow LTE navigation until new page actually commits / FCP
                inkHost.resetForNavigation(clearOverlay = false)
                inkHost.inkEnabledForPage = isMainPortSenderUrl(url)
                updateTranslateButton()
            }
        }

        override fun onPageStop(session: GeckoSession, success: Boolean) {
            if (session !== mainSession) return
            progressBar.visibility = View.GONE
            pendingNavUrl = null
            if (!success || failedNavGen == pageNavGen.get()) {
                if (netErrorOverlay.visibility != View.VISIBLE) {
                    val liveSup = isMainPortSenderUrl(mainFrameUrl)
                    inkHost.inkEnabledForPage = liveSup
                    if (liveSup) inkChannel.post(JSONObject().put("op", "syncNative"))
                }
                return
            }
            val targetUrl = mainFrameUrl
            val supported = isSupportedUrl(targetUrl)
            val portEligible = isMainPortSenderUrl(targetUrl)
            if (supported) {
                stripeCheckoutFlow = false
                stripeCheckoutStartedAtMs = 0L
            }
            inkHost.inkEnabledForPage = portEligible
            if (portEligible) {
                applyPageScale(prefs.pageScale)
                inkChannel.post(JSONObject().put("op", "syncNative"))
            }
        }

        override fun onProgressChange(session: GeckoSession, progress: Int) {
            if (session !== mainSession) return
            if (progress in 1..99) {
                progressBar.visibility = View.VISIBLE
                progressBar.progress = progress
            } else {
                progressBar.visibility = View.GONE
            }
        }

        override fun onSessionStateChange(
            session: GeckoSession,
            sessionState: GeckoSession.SessionState
        ) {
            if (session !== mainSession) return
            lastSessionState = sessionState
        }
    }

    private fun createMainContentDelegate() = object : GeckoSession.ContentDelegate {
        override fun onTitleChange(session: GeckoSession, title: String?) {
            if (session !== mainSession) return
            pageTitle = title
            if (!title.isNullOrBlank() && !(translateEnabled && lastError.isNotBlank())) {
                tvTitle.text = title
            }
        }

        override fun onFirstContentfulPaint(session: GeckoSession) {
            if (session !== mainSession) return
            val curGen = pageNavGen.get()
            if (failedNavGen == curGen) return
            val curUrl = mainFrameUrl
            if (!curUrl.isNullOrBlank() && !curUrl.equals("about:blank", ignoreCase = true)) {
                hideNetErrorOverlay()
            }
            if (lastClearedInkNavGen != curGen) {
                lastClearedInkNavGen = curGen
                inkOverlay.clearAll()
            }
            if (isSupportedUrl(curUrl)) {
                applyPageScale(prefs.pageScale)
                inkChannel.post(JSONObject().put("op", "syncNative"))
            }
        }

        override fun onFocusRequest(session: GeckoSession) {
            if (session === mainSession &&
                !activityDestroyed &&
                activeDialog?.isShowing != true &&
                scalePopup?.isShowing != true &&
                geminiPopupSession == null &&
                (SystemClock.uptimeMillis() - lastGeminiNavGestureAt > 1200L)
            ) {
                geckoView.requestFocus()
            }
        }

        override fun onCrash(session: GeckoSession) {
            if (session !== mainSession || activityDestroyed || isFinishing || mainSessionClosed) return
            recoverMainSession(didCrash = true)
        }

        override fun onKill(session: GeckoSession) {
            if (session !== mainSession || activityDestroyed || isFinishing || mainSessionClosed) return
            recoverMainSession(didCrash = false)
        }

        override fun onExternalResponse(session: GeckoSession, response: WebResponse) {
            if (session !== mainSession) return
            val body = response.body
            if (body != null) safeExecute(fastExecutor) { runCatching { body.close() } }
            val activeUrl = mainFrameUrl
            if (!activeUrl.isNullOrBlank()) {
                inkHost.inkEnabledForPage = isMainPortSenderUrl(activeUrl)
                schedulePostNavigationSync()
            }
            val recentGesture = (SystemClock.uptimeMillis() - maxOf(lastUserNavGestureAt, lastMainTouchAt)) in 0L..3000L
            val parsed = parseStrictWebUrl(response.uri, allowHttp = false)
            if (recentGesture && parsed != null) {
                openExternalSafe(Uri.parse(parsed.toString()))
            }
        }

        override fun onCloseRequest(session: GeckoSession) {
            if (session !== mainSession) return
            if (canGoBackState) {
                session.goBack()
            } else if (!isSupportedUrl(mainFrameUrl)) {
                session.loadUri(prefs.lastUrl.takeIf { isSupportedUrl(it) } ?: Prefs.HOME_URL)
            }
        }

        override fun onFullScreen(session: GeckoSession, fullScreen: Boolean) {
            if (session !== mainSession) return
            domFullScreen = fullScreen
            if (fullScreen) {
                if (geminiPanelOpen && geminiPanel.visibility == View.VISIBLE) {
                    geminiHiddenByFullScreen = true
                    geminiPanel.visibility = View.GONE
                    geminiSession?.takeIf { it.isOpen }?.setActive(false)
                    geminiPopupSession?.takeIf { it.isOpen }?.setActive(false)
                }
                if (mathPadVisible) setMathPadVisible(false, false, false)
            } else {
                restoreGeminiAfterFullScreen()
            }
            applyImmersiveMode(fullScreen || prefs.immersiveMode)
        }
    }

    private fun restoreGeminiAfterFullScreen() {
        if (!geminiHiddenByFullScreen) return
        geminiHiddenByFullScreen = false
        if (geminiPanelOpen) {
            geminiPanel.visibility = View.VISIBLE
            val active = lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
            geminiSession?.takeIf { it.isOpen }?.setActive(active)
            geminiPopupSession?.takeIf { it.isOpen }?.setActive(active)
        }
    }

    private fun createMainPermissionDelegate() = object : GeckoSession.PermissionDelegate {
        override fun onContentPermissionRequest(
            session: GeckoSession,
            perm: GeckoSession.PermissionDelegate.ContentPermission
        ): GeckoResult<Int> {
            if (session !== mainSession) {
                return GeckoResult.fromValue(GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY)
            }
            val decision = when (perm.permission) {
                GeckoSession.PermissionDelegate.PERMISSION_GEOLOCATION ->
                    GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY
                GeckoSession.PermissionDelegate.PERMISSION_PERSISTENT_STORAGE ->
                    if (isSupportedUrl(perm.uri)) GeckoSession.PermissionDelegate.ContentPermission.VALUE_ALLOW
                    else GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY
                GeckoSession.PermissionDelegate.PERMISSION_STORAGE_ACCESS -> {
                    val host = parseStrictWebUrl(perm.uri)?.let(::normalizedHost).orEmpty()
                    if (host in STORAGE_ACCESS_ALLOWED_HOSTS)
                        GeckoSession.PermissionDelegate.ContentPermission.VALUE_ALLOW
                    else GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY
                }
                GeckoSession.PermissionDelegate.PERMISSION_AUTOPLAY_INAUDIBLE ->
                    GeckoSession.PermissionDelegate.ContentPermission.VALUE_ALLOW
                else -> GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY
            }
            return GeckoResult.fromValue(decision)
        }

        override fun onAndroidPermissionsRequest(
            session: GeckoSession,
            permissions: Array<String>?,
            callback: GeckoSession.PermissionDelegate.Callback
        ) {
            if (session !== mainSession) {
                callback.reject()
                return
            }
            val allGranted = !permissions.isNullOrEmpty() && permissions.all {
                ContextCompat.checkSelfPermission(this@MainActivity, it) ==
                    android.content.pm.PackageManager.PERMISSION_GRANTED
            }
            if (allGranted) callback.grant() else callback.reject()
        }

        override fun onMediaPermissionRequest(
            session: GeckoSession,
            uri: String,
            video: Array<GeckoSession.PermissionDelegate.MediaSource>?,
            audio: Array<GeckoSession.PermissionDelegate.MediaSource>?,
            callback: GeckoSession.PermissionDelegate.MediaCallback
        ) {
            callback.reject()
        }
    }

    private fun themedAlertBuilder(): AlertDialog.Builder {
        val themeRes = if (prefs.darkMode)
            R.style.Theme_MathAcademy_Dialog_Alert_Dark
        else
            R.style.Theme_MathAcademy_Dialog_Alert_Light
        return AlertDialog.Builder(ContextThemeWrapper(this, themeRes))
    }

    private fun styleAlertDialog(dlg: AlertDialog) {
        val p = chromePalette(prefs.darkMode)
        dlg.window?.setBackgroundDrawable(makeBorderedBox(p.surface, p.borderStrong, 16f))
        dlg.findViewById<TextView>(androidx.appcompat.R.id.alertTitle)?.setTextColor(p.fg)
        dlg.findViewById<TextView>(android.R.id.message)?.setTextColor(p.fgMuted)
        dlg.getButton(AlertDialog.BUTTON_POSITIVE)?.setTextColor(p.accent)
        dlg.getButton(AlertDialog.BUTTON_NEUTRAL)?.setTextColor(p.fg)
        dlg.getButton(AlertDialog.BUTTON_NEGATIVE)?.setTextColor(p.fgMuted)
    }

    private fun bindPromptDialog(
        prompt: GeckoSession.PromptDelegate.BasePrompt,
        res: GeckoResult<GeckoSession.PromptDelegate.PromptResponse>,
        dlg: Dialog
    ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
        if (isFinishing || isDestroyed || activityDestroyed || window?.decorView?.windowToken == null) {
            if (!prompt.isComplete) res.complete(prompt.dismiss())
            return res
        }
        if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) sendMathAction("blur", "")
        if (mathPadVisible) setMathPadVisible(false, false, false)
        dlg.setOnDismissListener {
            runCatching { prompt.setDelegate(null) }
            if (activeDialog === dlg) activeDialog = null
            if (!prompt.isComplete) res.complete(prompt.dismiss())
        }
        prompt.setDelegate(object : GeckoSession.PromptDelegate.PromptInstanceDelegate {
            override fun onPromptDismiss(p: GeckoSession.PromptDelegate.BasePrompt) {
                runOnUiThread { runCatching { dlg.dismiss() } }
            }
        })
        runCatching { activeDialog?.dismiss() }
        activeDialog = dlg
        runCatching {
            dlg.show()
            if (dlg is AlertDialog) styleAlertDialog(dlg)
        }.onFailure {
            runCatching { prompt.setDelegate(null) }
            if (activeDialog === dlg) activeDialog = null
            if (!prompt.isComplete) res.complete(prompt.dismiss())
        }
        return res
    }

    private data class ChoiceRow(
        val id: String,
        val label: String,
        val isHeader: Boolean,
        val isSeparator: Boolean,
        val disabled: Boolean,
        val selected: Boolean,
        val indent: Int
    )

    private fun showChoicePromptDialog(
        prompt: GeckoSession.PromptDelegate.ChoicePrompt
    ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
        val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
        val rows = mutableListOf<ChoiceRow>()
        fun flatten(items: Array<GeckoSession.PromptDelegate.ChoicePrompt.Choice>?, depth: Int) {
            if (items == null) return
            for (c in items) {
                when {
                    c.separator -> rows.add(
                        ChoiceRow(c.id.orEmpty(), "", isHeader = false, isSeparator = true, disabled = true, selected = false, indent = depth)
                    )
                    c.items != null -> {
                        rows.add(
                            ChoiceRow(c.id.orEmpty(), c.label.orEmpty(), isHeader = true, isSeparator = false, disabled = true, selected = false, indent = depth)
                        )
                        flatten(c.items, depth + 1)
                    }
                    else -> rows.add(
                        ChoiceRow(c.id.orEmpty(), c.label.orEmpty(), isHeader = false, isSeparator = false, disabled = c.disabled, selected = c.selected, indent = depth)
                    )
                }
            }
        }
        flatten(prompt.choices, 0)
        if (rows.isEmpty()) {
            res.complete(prompt.dismiss())
            return res
        }

        val p = chromePalette(prefs.darkMode)
        val d = resources.displayMetrics.density
        val padH = (16 * d).toInt()
        val padV = (11 * d).toInt()
        val isMultiple = prompt.type == GeckoSession.PromptDelegate.ChoicePrompt.Type.MULTIPLE
        val selectedIds = LinkedHashSet<String>()
        if (isMultiple) {
            for (r in rows) {
                if (!r.isHeader && !r.isSeparator && !r.disabled && r.selected) {
                    selectedIds.add(r.id)
                }
            }
        }

        val adapter = object : ArrayAdapter<ChoiceRow>(this, 0, rows) {
            override fun areAllItemsEnabled(): Boolean = false

            override fun isEnabled(position: Int): Boolean {
                val r = getItem(position) ?: return false
                return !r.isHeader && !r.isSeparator && !r.disabled
            }

            override fun getView(position: Int, convertView: View?, parent: ViewGroup): View {
                val r = getItem(position)!!
                val indentPx = (r.indent * 14 * d).toInt()
                if (r.isSeparator) {
                    val wrap = FrameLayout(this@MainActivity).apply {
                        setPadding(padH, (6 * d).toInt(), padH, (6 * d).toInt())
                    }
                    val line = View(this@MainActivity).apply {
                        setBackgroundColor(p.border)
                        layoutParams = FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            (1 * d).toInt().coerceAtLeast(1)
                        )
                    }
                    wrap.addView(line)
                    return wrap
                }
                if (r.isHeader) {
                    return TextView(this@MainActivity).apply {
                        text = r.label
                        textSize = 12f
                        typeface = Typeface.DEFAULT_BOLD
                        setTextColor(p.fgMuted)
                        setPadding(padH + indentPx, (10 * d).toInt(), padH, (4 * d).toInt())
                    }
                }
                if (isMultiple) {
                    val rowView = LinearLayout(this@MainActivity).apply {
                        orientation = LinearLayout.HORIZONTAL
                        gravity = Gravity.CENTER_VERTICAL
                        setPadding(padH + indentPx, (8 * d).toInt(), padH, (8 * d).toInt())
                    }
                    val cb = CheckBox(this@MainActivity).apply {
                        isChecked = r.id in selectedIds
                        isEnabled = !r.disabled
                        isClickable = false
                        isFocusable = false
                        buttonTintList = ColorStateList(
                            arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()),
                            intArrayOf(p.accent, p.fgMuted)
                        )
                    }
                    val tv = TextView(this@MainActivity).apply {
                        text = r.label
                        textSize = 14.5f
                        setTextColor(if (r.disabled) p.fgMuted else p.fg)
                        setPadding((10 * d).toInt(), 0, 0, 0)
                        layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                    }
                    rowView.addView(cb)
                    rowView.addView(tv)
                    return rowView
                }
                return TextView(this@MainActivity).apply {
                    text = r.label
                    textSize = 14.5f
                    setPadding(padH + indentPx, padV, padH, padV)
                    when {
                        r.disabled -> {
                            setTextColor(p.fgMuted)
                            typeface = Typeface.DEFAULT
                        }
                        r.selected -> {
                            setTextColor(p.accent)
                            typeface = Typeface.DEFAULT_BOLD
                        }
                        else -> {
                            setTextColor(p.fg)
                            typeface = Typeface.DEFAULT
                        }
                    }
                }
            }
        }

        val listView = ListView(this).apply {
            this.adapter = adapter
            divider = ColorDrawable(p.border)
            dividerHeight = (1 * d).toInt().coerceAtLeast(1)
            setPadding(0, (4 * d).toInt(), 0, (4 * d).toInt())
            clipToPadding = false
        }
        val firstSelected = rows.indexOfFirst { !it.isHeader && !it.isSeparator && it.selected }
        if (firstSelected > 0) {
            listView.setSelection(firstSelected)
        }

        val builder = themedAlertBuilder()
            .setView(listView)
            .setNegativeButton("Отмена") { _, _ ->
                if (!prompt.isComplete) res.complete(prompt.dismiss())
            }
        val titleText = prompt.title?.takeIf { it.isNotBlank() }
        if (titleText != null) builder.setTitle(titleText)
        val msgText = prompt.message?.takeIf { it.isNotBlank() }
        if (msgText != null) builder.setMessage(msgText)
        if (isMultiple) {
            builder.setPositiveButton("OK") { _, _ ->
                if (!prompt.isComplete) res.complete(prompt.confirm(selectedIds.toTypedArray()))
            }
        }

        val dlg = builder.create()
        listView.setOnItemClickListener { _, _, position, _ ->
            if (!adapter.isEnabled(position)) return@setOnItemClickListener
            val row = rows[position]
            if (isMultiple) {
                if (!selectedIds.add(row.id)) selectedIds.remove(row.id)
                adapter.notifyDataSetChanged()
            } else {
                if (!prompt.isComplete) res.complete(prompt.confirm(row.id))
                runCatching { dlg.dismiss() }
            }
        }
        return bindPromptDialog(prompt, res, dlg)
    }

    private fun showDateTimePromptDialog(
        prompt: GeckoSession.PromptDelegate.DateTimePrompt
    ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
        val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
        val platformThemeRes = if (prefs.darkMode)
            android.R.style.Theme_DeviceDefault_Dialog_Alert
        else
            android.R.style.Theme_DeviceDefault_Light_Dialog_Alert
        val def = prompt.defaultValue.orEmpty().trim()
        val cal = Calendar.getInstance()

        fun parseYmd(raw: String?): Triple<Int, Int, Int>? {
            val m = DATE_YMD_REGEX.matchEntire(raw.orEmpty().trim()) ?: return null
            val y = m.groupValues[1].toIntOrNull() ?: return null
            val mo = m.groupValues[2].toIntOrNull() ?: return null
            val day = m.groupValues[3].toIntOrNull() ?: return null
            if (mo !in 1..12 || day !in 1..31) return null
            return Triple(y, mo - 1, day)
        }

        when (prompt.type) {
            GeckoSession.PromptDelegate.DateTimePrompt.Type.DATE -> {
                val (y, m, day) = parseYmd(def)
                    ?: Triple(cal.get(Calendar.YEAR), cal.get(Calendar.MONTH), cal.get(Calendar.DAY_OF_MONTH))
                val dlg = DatePickerDialog(
                    this,
                    platformThemeRes,
                    { _, year, month, dayOfMonth ->
                        if (!prompt.isComplete) {
                            res.complete(prompt.confirm(String.format(Locale.US, "%04d-%02d-%02d", year, month + 1, dayOfMonth)))
                        }
                    },
                    y, m, day
                )
                dlg.setButton(DialogInterface.BUTTON_NEUTRAL, "Очистить") { _, _ ->
                    if (!prompt.isComplete) res.complete(prompt.confirm(""))
                }
                parseYmd(prompt.minValue)?.let { (my, mm, md) ->
                    runCatching {
                        val c = Calendar.getInstance().apply { set(my, mm, md, 0, 0, 0); set(Calendar.MILLISECOND, 0) }
                        dlg.datePicker.minDate = c.timeInMillis
                    }
                }
                parseYmd(prompt.maxValue)?.let { (my, mm, md) ->
                    runCatching {
                        val c = Calendar.getInstance().apply { set(my, mm, md, 23, 59, 59); set(Calendar.MILLISECOND, 999) }
                        dlg.datePicker.maxDate = c.timeInMillis
                    }
                }
                return bindPromptDialog(prompt, res, dlg)
            }
            GeckoSession.PromptDelegate.DateTimePrompt.Type.TIME -> {
                val tm = TIME_HM_REGEX.matchEntire(def)
                val h = tm?.groupValues?.get(1)?.toIntOrNull()?.coerceIn(0, 23) ?: cal.get(Calendar.HOUR_OF_DAY)
                val min = tm?.groupValues?.get(2)?.toIntOrNull()?.coerceIn(0, 59) ?: cal.get(Calendar.MINUTE)
                val dlg = TimePickerDialog(
                    this,
                    platformThemeRes,
                    { _, hourOfDay, minute ->
                        if (!prompt.isComplete) {
                            res.complete(prompt.confirm(String.format(Locale.US, "%02d:%02d", hourOfDay, minute)))
                        }
                    },
                    h, min, true
                )
                dlg.setButton(DialogInterface.BUTTON_NEUTRAL, "Очистить") { _, _ ->
                    if (!prompt.isComplete) res.complete(prompt.confirm(""))
                }
                return bindPromptDialog(prompt, res, dlg)
            }
            else -> {
                val p = chromePalette(prefs.darkMode)
                val pad = (16 * resources.displayMetrics.density).toInt()
                val hintStr = when (prompt.type) {
                    GeckoSession.PromptDelegate.DateTimePrompt.Type.MONTH -> "YYYY-MM"
                    GeckoSession.PromptDelegate.DateTimePrompt.Type.WEEK -> "YYYY-Www"
                    else -> "YYYY-MM-DDTHH:mm"
                }
                val input = EditText(this).apply {
                    setText(def)
                    hint = hintStr
                    setSelection(text.length)
                    setTextColor(p.fg)
                    setHintTextColor(p.fgMuted)
                    background = makeBorderedBox(p.surfaceAlt, p.borderStrong, 8f)
                    setPadding(pad / 2, pad / 2, pad / 2, pad / 2)
                }
                val wrap = FrameLayout(this).apply {
                    setPadding(pad, pad / 2, pad, 0)
                    addView(input)
                }
                val dlg = themedAlertBuilder()
                    .setTitle(prompt.title?.takeIf { it.isNotBlank() } ?: "Дата и время")
                    .setView(wrap)
                    .setPositiveButton("OK") { _, _ ->
                        if (!prompt.isComplete) res.complete(prompt.confirm(input.text.toString().trim()))
                    }
                    .setNeutralButton("Очистить") { _, _ ->
                        if (!prompt.isComplete) res.complete(prompt.confirm(""))
                    }
                    .setNegativeButton("Отмена") { _, _ ->
                        if (!prompt.isComplete) res.complete(prompt.dismiss())
                    }
                    .create()
                return bindPromptDialog(prompt, res, dlg)
            }
        }
    }

    private fun showRepostConfirmPromptDialog(
        prompt: GeckoSession.PromptDelegate.RepostConfirmPrompt
    ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
        val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
        val dlg = themedAlertBuilder()
            .setTitle("Повторить отправку формы?")
            .setMessage("Чтобы показать эту страницу, потребуется повторно отправить ранее введённые данные.")
            .setPositiveButton("Повторить") { _, _ ->
                if (!prompt.isComplete) res.complete(prompt.confirm(AllowOrDeny.ALLOW))
            }
            .setNegativeButton("Отмена") { _, _ ->
                if (!prompt.isComplete) res.complete(prompt.confirm(AllowOrDeny.DENY))
            }
            .create()
        return bindPromptDialog(prompt, res, dlg)
    }

    private fun showBeforeUnloadPromptDialog(
        prompt: GeckoSession.PromptDelegate.BeforeUnloadPrompt
    ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
        val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
        val dlg = themedAlertBuilder()
            .setTitle("Покинуть страницу?")
            .setMessage("Несохранённые данные могут быть потеряны.")
            .setPositiveButton("Покинуть") { _, _ ->
                if (!prompt.isComplete) res.complete(prompt.confirm(AllowOrDeny.ALLOW))
            }
            .setNegativeButton("Остаться") { _, _ ->
                if (!prompt.isComplete) res.complete(prompt.confirm(AllowOrDeny.DENY))
            }
            .create()
        return bindPromptDialog(prompt, res, dlg)
    }

    private fun showSharePromptDialog(
        prompt: GeckoSession.PromptDelegate.SharePrompt
    ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
        val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
        val body = listOfNotNull(
            prompt.text?.takeIf { it.isNotBlank() },
            prompt.uri?.takeIf { it.isNotBlank() }
        ).joinToString("\n").ifBlank { prompt.title.orEmpty().trim() }
        if (body.isEmpty() || activityDestroyed || isFinishing) {
            res.complete(prompt.confirm(GeckoSession.PromptDelegate.SharePrompt.Result.ABORT))
            return res
        }
        val sendIntent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            prompt.title?.takeIf { it.isNotBlank() }?.let { putExtra(Intent.EXTRA_SUBJECT, it) }
            putExtra(Intent.EXTRA_TEXT, body)
        }
        try {
            startActivity(Intent.createChooser(sendIntent, prompt.title?.takeIf { it.isNotBlank() } ?: "Поделиться"))
            res.complete(prompt.confirm(GeckoSession.PromptDelegate.SharePrompt.Result.SUCCESS))
        } catch (_: Throwable) {
            res.complete(prompt.confirm(GeckoSession.PromptDelegate.SharePrompt.Result.FAILURE))
        }
        return res
    }

    private fun normalizeFilePromptMimeTypes(rawTypes: Array<String>?): List<String> {
        if (rawTypes.isNullOrEmpty()) return emptyList()
        val map = MimeTypeMap.getSingleton()
        val out = LinkedHashSet<String>()
        for (entry in rawTypes) {
            for (token in entry.split(',')) {
                val t = token.trim()
                if (t.isEmpty()) continue
                if (t.startsWith(".")) {
                    val ext = t.removePrefix(".").lowercase(Locale.US)
                    if (ext.isNotEmpty()) {
                        val mapped = map.getMimeTypeFromExtension(ext)
                        if (!mapped.isNullOrBlank()) out.add(mapped.lowercase(Locale.US))
                    }
                } else if (MIME_TYPE_REGEX.matches(t)) {
                    out.add(t.lowercase(Locale.US))
                }
            }
        }
        return out.toList()
    }

    private fun showAlertPromptDialog(
        prompt: GeckoSession.PromptDelegate.AlertPrompt,
        defaultTitle: String
    ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
        val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
        val dlg = themedAlertBuilder()
            .setTitle(prompt.title?.takeIf { it.isNotBlank() } ?: defaultTitle)
            .setMessage(prompt.message)
            .setPositiveButton("OK") { _, _ ->
                if (!prompt.isComplete) res.complete(prompt.dismiss())
            }
            .create()
        return bindPromptDialog(prompt, res, dlg)
    }

    private fun showButtonPromptDialog(
        prompt: GeckoSession.PromptDelegate.ButtonPrompt
    ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
        val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
        val dlg = themedAlertBuilder()
            .setTitle(prompt.title?.takeIf { it.isNotBlank() } ?: "Подтверждение")
            .setMessage(prompt.message)
            .setPositiveButton("OK") { _, _ ->
                if (!prompt.isComplete) res.complete(prompt.confirm(GeckoSession.PromptDelegate.ButtonPrompt.Type.POSITIVE))
            }
            .setNegativeButton("Отмена") { _, _ ->
                if (!prompt.isComplete) res.complete(prompt.confirm(GeckoSession.PromptDelegate.ButtonPrompt.Type.NEGATIVE))
            }
            .create()
        return bindPromptDialog(prompt, res, dlg)
    }

    private fun showTextPromptDialog(
        prompt: GeckoSession.PromptDelegate.TextPrompt
    ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
        val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
        val p = chromePalette(prefs.darkMode)
        val pad = (16 * resources.displayMetrics.density).toInt()
        val input = EditText(this).apply {
            setText(prompt.defaultValue ?: "")
            setSelection(text.length)
            setTextColor(p.fg)
            setHintTextColor(p.fgMuted)
            background = makeBorderedBox(p.surfaceAlt, p.borderStrong, 8f)
            setPadding(pad / 2, pad / 2, pad / 2, pad / 2)
        }
        val wrap = FrameLayout(this).apply {
            setPadding(pad, pad / 2, pad, 0)
            addView(input)
        }
        val dlg = themedAlertBuilder()
            .setTitle(prompt.title?.takeIf { it.isNotBlank() } ?: "Ввод")
            .setMessage(prompt.message)
            .setView(wrap)
            .setPositiveButton("OK") { _, _ ->
                if (!prompt.isComplete) res.complete(prompt.confirm(input.text.toString()))
            }
            .setNegativeButton("Отмена") { _, _ ->
                if (!prompt.isComplete) res.complete(prompt.dismiss())
            }
            .create()
        return bindPromptDialog(prompt, res, dlg)
    }

    private fun createMainPromptDelegate() = object : GeckoSession.PromptDelegate {
        override fun onAlertPrompt(
            session: GeckoSession,
            prompt: GeckoSession.PromptDelegate.AlertPrompt
        ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            if (session !== mainSession) return GeckoResult.fromValue(prompt.dismiss())
            return showAlertPromptDialog(prompt, "MathAcademy")
        }

        override fun onButtonPrompt(
            session: GeckoSession,
            prompt: GeckoSession.PromptDelegate.ButtonPrompt
        ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            if (session !== mainSession) return GeckoResult.fromValue(prompt.dismiss())
            return showButtonPromptDialog(prompt)
        }

        override fun onTextPrompt(
            session: GeckoSession,
            prompt: GeckoSession.PromptDelegate.TextPrompt
        ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            if (session !== mainSession) return GeckoResult.fromValue(prompt.dismiss())
            return showTextPromptDialog(prompt)
        }

        override fun onChoicePrompt(
            session: GeckoSession,
            prompt: GeckoSession.PromptDelegate.ChoicePrompt
        ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            if (session !== mainSession) return GeckoResult.fromValue(prompt.dismiss())
            return showChoicePromptDialog(prompt)
        }

        override fun onDateTimePrompt(
            session: GeckoSession,
            prompt: GeckoSession.PromptDelegate.DateTimePrompt
        ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            if (session !== mainSession) return GeckoResult.fromValue(prompt.dismiss())
            return showDateTimePromptDialog(prompt)
        }

        override fun onRepostConfirmPrompt(
            session: GeckoSession,
            prompt: GeckoSession.PromptDelegate.RepostConfirmPrompt
        ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            if (session !== mainSession) return GeckoResult.fromValue(prompt.dismiss())
            return showRepostConfirmPromptDialog(prompt)
        }

        override fun onBeforeUnloadPrompt(
            session: GeckoSession,
            prompt: GeckoSession.PromptDelegate.BeforeUnloadPrompt
        ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            if (session !== mainSession) return GeckoResult.fromValue(prompt.dismiss())
            return showBeforeUnloadPromptDialog(prompt)
        }

        override fun onSharePrompt(
            session: GeckoSession,
            prompt: GeckoSession.PromptDelegate.SharePrompt
        ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            if (session !== mainSession) return GeckoResult.fromValue(prompt.dismiss())
            return showSharePromptDialog(prompt)
        }

        override fun onFilePrompt(
            session: GeckoSession,
            prompt: GeckoSession.PromptDelegate.FilePrompt
        ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
            if (session !== mainSession) return GeckoResult.fromValue(prompt.dismiss())
            val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
            pendingFilePrompt?.let { (oldP, oldR) ->
                pendingFilePrompt = null
                runCatching { oldP.setDelegate(null) }
                if (!oldP.isComplete) oldR.complete(oldP.dismiss())
            }
            pendingFilePrompt = prompt to res
            prompt.setDelegate(object : GeckoSession.PromptDelegate.PromptInstanceDelegate {
                override fun onPromptDismiss(p: GeckoSession.PromptDelegate.BasePrompt) {
                    runOnUiThread {
                        runCatching { p.setDelegate(null) }
                        if (pendingFilePrompt?.first === p) pendingFilePrompt = null
                    }
                }
            })
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                val mimes = normalizeFilePromptMimeTypes(prompt.mimeTypes)
                val useAny = mimes.isEmpty() || mimes.contains("*/*")
                type = if (!useAny && mimes.size == 1) mimes[0] else "*/*"
                if (!useAny && mimes.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, mimes.toTypedArray())
                if (prompt.type == GeckoSession.PromptDelegate.FilePrompt.Type.MULTIPLE) {
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
            }
            try {
                mainFilePickerLauncher.launch(intent)
            } catch (_: Throwable) {
                pendingFilePrompt = null
                runCatching { prompt.setDelegate(null) }
                if (!prompt.isComplete) res.complete(prompt.dismiss())
            }
            return res
        }
    }

    private fun recoverMainSession(didCrash: Boolean) {
        cancelPendingMainReopen()
        val now = SystemClock.uptimeMillis()
        if (now - rendererCrashWindowStart > 30_000L) {
            rendererCrashWindowStart = now
            rendererCrashCount = 0
        }
        val active = lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
        if (didCrash || active) rendererCrashCount++
        val allowRestore = !didCrash && rendererCrashCount <= 1
        if (!allowRestore) {
            lastSessionState = null
        }
        pendingSessionRestoreState = allowRestore

        val fallbackUrl = listOf(pendingDeferredReloadUrl, manualRecoveryUrl, mainFrameUrl, prefs.lastUrl)
            .firstOrNull { isSupportedUrl(it) } ?: Prefs.HOME_URL

        engine.cancelActiveCalls()
        runCatching { activeDialog?.dismiss() }
        activeDialog = null
        dismissAllSelectionActionModes()
        mainExtUnsub?.invoke()
        mainExtUnsub = null
        pendingFilePrompt?.let { (p, r) ->
            pendingFilePrompt = null
            runCatching { p.setDelegate(null) }
            if (!p.isComplete) r.complete(p.dismiss())
        }
        domFullScreen = false
        geminiHiddenByFullScreen = false
        applyImmersiveMode(prefs.immersiveMode)

        cancelInFlightGeminiShot()
        if (!didCrash && !active && geminiPanelOpen) {
            // Background HarmonyOS LMK kill: preserve open Gemini panel state so onStart() reloads it
            pendingGeminiReload = true
            destroyGeminiSession()
        } else {
            if (geminiPanelOpen) {
                geminiPanelOpen = false
                geminiPanel.visibility = View.GONE
                updateGeminiToggleStyle()
            }
            pendingGeminiReload = false
            destroyGeminiSession()
        }

        setMathPadVisible(false, false, false)
        mainChannel.disconnect()
        inkChannel.disconnect()
        mainSessionClosed = true
        recentSpaRoutes.clear()
        failedNavGen = -1L
        lastClearedInkNavGen = -1L
        lastVisitedUrl = null
        pendingNavUrl = null
        stripeCheckoutFlow = false
        stripeCheckoutStartedAtMs = 0L
        hideNetErrorOverlay()
        pageNavGen.incrementAndGet()
        mainFrameUrl = fallbackUrl
        inFlightCount = 0
        lastError = ""
        progressBar.visibility = View.GONE
        inkHost.resetForNavigation(clearOverlay = true)
        inkHost.inkEnabledForPage = false
        canGoBackState = false
        updateBackButton(false)

        if (rendererCrashCount > 3) {
            CrashReporter.recordException(
                this,
                packageName,
                "MainActivity.recoverMainSession(>3)",
                IllegalStateException("Renderer crashed >3 times in 30s")
            )
            manualRecoveryUrl = fallbackUrl
            pendingSessionReopen = false
            pendingDeferredReloadUrl = null
            pendingSessionRestoreState = true
            updateTranslateButton()
            failedMainFrameUrl = fallbackUrl
            isHardNetError = false
            mainErrorRetryRunnable?.let { mainHandler.removeCallbacks(it) }
            mainErrorRetryRunnable = null
            tvNetErrorTitle.text = "Вкладка завершилась с ошибкой"
            tvNetErrorDetail.text = "Нажмите «Повторить» для перезапуска страницы."
            updateNetErrorBackButtonText()
            netErrorOverlay.visibility = View.VISIBLE
            return
        }

        manualRecoveryUrl = null
        if (active) {
            val backoffMs = when (rendererCrashCount) {
                0, 1 -> 150L
                2 -> 600L
                else -> 1800L
            }
            val r = Runnable {
                mainReopenRunnable = null
                if (activityDestroyed || isFinishing || !mainSessionClosed) return@Runnable
                if (!lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
                    pendingSessionReopen = true
                    pendingDeferredReloadUrl = fallbackUrl
                    return@Runnable
                }
                reopenMainSession(fallbackUrl, restoreSavedState = allowRestore)
            }
            mainReopenRunnable = r
            mainHandler.postDelayed(r, backoffMs)
        } else {
            pendingSessionReopen = true
            pendingDeferredReloadUrl = fallbackUrl
            updateTranslateButton()
        }
    }

    private fun reopenMainSession(fallbackUrl: String, restoreSavedState: Boolean = true) {
        cancelPendingMainReopen()
        runCatching { geckoView.releaseSession() }
        if (!mainSession.isOpen) {
            val openRes = runCatching { mainSession.open(geckoRuntime) }
            if (openRes.isFailure || !mainSession.isOpen) {
                mainSessionClosed = true
                showHardErrorOverlay(fallbackUrl, "Не удалось перезапустить вкладку.", isCertError = false)
                return
            }
        }
        mainSessionClosed = false
        pendingSessionReopen = false
        pendingDeferredReloadUrl = null
        pendingSessionRestoreState = true
        mainSession.setPriorityHint(GeckoSession.PRIORITY_HIGH)
        val bgColor = chromePalette(prefs.darkMode).bg
        geckoView.setBackgroundColor(bgColor)
        geckoView.coverUntilFirstPaint(bgColor)
        geckoView.setSession(mainSession)
        mainSession.compositorController.setClearColor(bgColor)
        inkHost.updateSession(mainSession)
        attachMainPortDelegates(mainSession)
        geckoView.syncSoftImeState(suppress = false, requestShowIme = false, forceRestart = true)
        mainSession.setActive(lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
        val state = if (restoreSavedState) lastSessionState.takeIfRestorable() else null
        if (!restoreSavedState || state == null) lastSessionState = null
        if (state != null) {
            mainSession.restoreState(state)
        } else {
            mainSession.loadUri(fallbackUrl)
        }
    }

    private fun isTransientGeckoError(error: WebRequestError): Boolean = when (error.code) {
        WebRequestError.ERROR_NET_INTERRUPT,
        WebRequestError.ERROR_NET_TIMEOUT,
        WebRequestError.ERROR_CONNECTION_REFUSED,
        WebRequestError.ERROR_UNKNOWN_SOCKET_TYPE,
        WebRequestError.ERROR_OFFLINE,
        WebRequestError.ERROR_NET_RESET,
        WebRequestError.ERROR_UNKNOWN_HOST,
        WebRequestError.ERROR_PROXY_CONNECTION_REFUSED,
        WebRequestError.ERROR_UNKNOWN_PROXY_HOST,
        WebRequestError.ERROR_SECURITY_SSL -> true
        else -> false
    }

    private fun geckoErrorDetail(error: WebRequestError): String = when (error.code) {
        WebRequestError.ERROR_OFFLINE -> "Устройство офлайн"
        WebRequestError.ERROR_NET_TIMEOUT -> "Превышено время ожидания ответа"
        WebRequestError.ERROR_UNKNOWN_HOST -> "Не удалось разрешить DNS-адрес"
        WebRequestError.ERROR_NET_RESET,
        WebRequestError.ERROR_NET_INTERRUPT -> "Соединение прервано"
        WebRequestError.ERROR_CONNECTION_REFUSED -> "Сервер отклонил соединение"
        WebRequestError.ERROR_PROXY_CONNECTION_REFUSED,
        WebRequestError.ERROR_UNKNOWN_PROXY_HOST -> "Сбой прокси/VPN-туннеля"
        WebRequestError.ERROR_SECURITY_SSL -> "Сбой TLS-рукопожатия"
        WebRequestError.ERROR_SECURITY_BAD_CERT,
        WebRequestError.ERROR_BAD_HSTS_CERT -> "Ошибка SSL-сертификата (подключение отклонено)"
        WebRequestError.ERROR_REDIRECT_LOOP -> "Циклическое перенаправление страницы"
        WebRequestError.ERROR_CORRUPTED_CONTENT -> "Повреждённый ответ сервера"
        WebRequestError.ERROR_PORT_BLOCKED -> "Порт заблокирован из соображений безопасности"
        WebRequestError.ERROR_HTTPS_ONLY -> "Требуется защищённое HTTPS-соединение"
        else -> "Ошибка загрузки (код ${error.category}/${error.code})"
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
            if (geminiShotBusy || pendingGeminiShotUntilMs > 0L) cancelInFlightGeminiShot()
            hideGeminiErrorBanner()
            cancelPendingGeminiReopen()
            pendingGeminiReload = false
            geminiCrashCount = 0
            geminiErrorAutoRetryCount = 0
            geminiErrorIsCrash = false
            closeGeminiPopup()
            val gs = ensureGeminiSession()
            geminiLoaded = true
            val cur = geminiCurrentUrl
            val target = if (isGeminiAppUrl(cur) && !isGeminiAuthCallbackUrl(cur) && cur != null) cur else prefs.lastGeminiUrl
            loadGeminiUri(gs, target)
        }
        btnGemClose.setOnClickListener { toggleGeminiPanel(false) }
        btnGemWide.setOnClickListener {
            geminiWide = !geminiWide
            prefs.geminiWide = geminiWide
            geminiCustomWidthDp = 0
            geminiCustomHeightDp = 0
            prefs.geminiWidthDp = 0
            prefs.geminiHeightDp = 0
            btnGemWide.setImageResource(if (geminiWide) R.drawable.ic_minimize else R.drawable.ic_expand)
            btnGemWide.contentDescription = if (geminiWide) "Уменьшить окно Gemini" else "Развернуть окно Gemini"
            updateGeminiPanelSize()
        }

        // Multi-touch-safe single-pointer drag on Gemini header (with touch slop + parent disallow)
        val headerTouchSlop = ViewConfiguration.get(this).scaledTouchSlop.toFloat()
        var dragPtrId = MotionEvent.INVALID_POINTER_ID
        var downRawX = 0f
        var downRawY = 0f
        var lastRawX = 0f
        var lastRawY = 0f
        var headerDragging = false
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
        geminiHeader.setOnTouchListener { v, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    dragPtrId = ev.getPointerId(0)
                    downRawX = pointerRawX(ev, 0)
                    downRawY = pointerRawY(ev, 0)
                    lastRawX = downRawX
                    lastRawY = downRawY
                    headerDragging = false
                    v.parent?.requestDisallowInterceptTouchEvent(true)
                    true
                }
                MotionEvent.ACTION_POINTER_DOWN -> true
                MotionEvent.ACTION_MOVE -> {
                    if (dragPtrId == MotionEvent.INVALID_POINTER_ID) return@setOnTouchListener false
                    val idx = ev.findPointerIndex(dragPtrId)
                    if (idx < 0) return@setOnTouchListener false
                    val rx = pointerRawX(ev, idx)
                    val ry = pointerRawY(ev, idx)
                    if (!headerDragging) {
                        val tdx = rx - downRawX
                        val tdy = ry - downRawY
                        if (tdx * tdx + tdy * tdy < headerTouchSlop * headerTouchSlop) {
                            return@setOnTouchListener true
                        }
                        headerDragging = true
                        geminiSelectionDelegate?.dismissActionMode()
                        geminiPopupSelectionDelegate?.dismissActionMode()
                        geminiUserTx = geminiPanel.translationX
                        geminiUserTy = geminiPanel.translationY
                    }
                    geminiUserTx += (rx - lastRawX)
                    geminiUserTy += (ry - lastRawY)
                    lastRawX = rx
                    lastRawY = ry
                    clampGeminiTranslation()
                    geminiUserTx = geminiPanel.translationX
                    geminiUserTy = geminiPanel.translationY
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
                    headerDragging = false
                    v.parent?.requestDisallowInterceptTouchEvent(false)
                    true
                }
                else -> false
            }
        }

        // Programmatic 22dp x 22dp bottom-left corner resize grip inside geminiWebViewContainer
        installGeminiResizeHandle()
    }

    private data class GeminiBounds(val minW: Int, val maxW: Int, val minH: Int, val maxH: Int)

    private fun computeGeminiBounds(cw: Int, ch: Int, imeVisible: Boolean): GeminiBounds {
        val d = resources.displayMetrics.density.coerceAtLeast(1f)
        val narrowFloorW = minOf((cw - (16 * d).toInt()).coerceAtLeast(1), (260 * d).toInt())
        val maxW = minOf((1000 * d).toInt(), (cw * 0.92f).toInt().coerceAtLeast(narrowFloorW))
            .coerceAtMost(cw.coerceAtLeast(1))
        val maxH = minOf(
            (1000 * d).toInt(),
            if (imeVisible) {
                (ch - (8 * d).toInt()).coerceAtLeast(minOf(ch, (180 * d).toInt()))
            } else {
                (ch * 0.88f).toInt().coerceAtLeast(minOf(ch, (240 * d).toInt()))
            }
        ).coerceAtMost(ch.coerceAtLeast(1))
        val minW = minOf((280 * d).toInt(), maxW)
        val minH = minOf((260 * d).toInt(), maxH)
        return GeminiBounds(minW, maxW, minH, maxH)
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun installGeminiResizeHandle() {
        geminiResizeHandle?.let { (it.parent as? ViewGroup)?.removeView(it) }
        val d = resources.displayMetrics.density
        val sizePx = (22 * d + 0.5f).toInt()
        val handle = object : View(this) {
            override fun onDraw(canvas: Canvas) {
                super.onDraw(canvas)
                val den = resources.displayMetrics.density
                val p = chromePalette(prefs.darkMode)
                resizeGripPaint.color = (p.fgMuted and 0x00FFFFFF) or (0x99 shl 24)
                resizeGripPaint.strokeWidth = 1.6f * den
                val h = height.toFloat()
                canvas.drawLine(4.5f * den, h - 13.5f * den, 13.5f * den, h - 4.5f * den, resizeGripPaint)
                canvas.drawLine(4.5f * den, h - 8.5f * den, 8.5f * den, h - 4.5f * den, resizeGripPaint)
            }
        }.apply {
            contentDescription = "Изменить размер окна Gemini"
            elevation = 8f * d
            isClickable = true
            isFocusable = false
            layoutParams = FrameLayout.LayoutParams(sizePx, sizePx, Gravity.BOTTOM or Gravity.START)
        }

        var resizePtrId = MotionEvent.INVALID_POINTER_ID
        var startRawX = 0f
        var startRawY = 0f
        var startW = 0
        var startH = 0
        var startTy = 0f
        var startMarginBottom = 0
        val gripLoc = IntArray(2)
        fun gripRawX(ev: MotionEvent, idx: Int): Float {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return ev.getRawX(idx)
            handle.getLocationOnScreen(gripLoc)
            return ev.getX(idx) + gripLoc[0]
        }
        fun gripRawY(ev: MotionEvent, idx: Int): Float {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return ev.getRawY(idx)
            handle.getLocationOnScreen(gripLoc)
            return ev.getY(idx) + gripLoc[1]
        }
        handle.setOnTouchListener { v, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    resizePtrId = ev.getPointerId(0)
                    startRawX = gripRawX(ev, 0)
                    startRawY = gripRawY(ev, 0)
                    startW = geminiPanel.width.takeIf { it > 0 } ?: geminiPanel.layoutParams.width
                    startH = geminiPanel.height.takeIf { it > 0 } ?: geminiPanel.layoutParams.height
                    startTy = geminiPanel.translationY
                    startMarginBottom = (geminiPanel.layoutParams as? FrameLayout.LayoutParams)?.bottomMargin ?: 0
                    geminiUserTx = geminiPanel.translationX
                    geminiUserTy = startTy
                    v.parent?.requestDisallowInterceptTouchEvent(true)
                    true
                }
                MotionEvent.ACTION_POINTER_DOWN -> true
                MotionEvent.ACTION_MOVE -> {
                    if (resizePtrId == MotionEvent.INVALID_POINTER_ID) return@setOnTouchListener false
                    val idx = ev.findPointerIndex(resizePtrId)
                    if (idx < 0) return@setOnTouchListener false
                    val den = resources.displayMetrics.density.coerceAtLeast(1f)
                    val cw = canvasContainer.width.takeIf { it > 0 } ?: currentWindowWidthPx()
                    val ch = canvasContainer.height.takeIf { it > 0 } ?: resources.displayMetrics.heightPixels
                    val dx = gripRawX(ev, idx) - startRawX
                    val dy = gripRawY(ev, idx) - startRawY
                    val imeVisible = ViewCompat.getRootWindowInsets(rootLayout)?.isVisible(WindowInsetsCompat.Type.ime()) == true
                    val bounds = computeGeminiBounds(cw, ch, imeVisible)
                    val newW = (startW - dx).toInt().coerceIn(bounds.minW, bounds.maxW)
                    val newH = (startH + dy).toInt().coerceIn(bounds.minH, bounds.maxH)
                    geminiCustomWidthDp = (newW / den + 0.5f).toInt().coerceIn(260, 1000)
                    geminiCustomHeightDp = (newH / den + 0.5f).toInt().coerceIn(180, 1000)
                    val dh = (newH - startH).toFloat()
                    updateGeminiPanelSize(compensateResize = true)
                    val curMarginBottom = (geminiPanel.layoutParams as? FrameLayout.LayoutParams)?.bottomMargin ?: startMarginBottom
                    geminiUserTy = startTy + dh + (curMarginBottom - startMarginBottom).toFloat()
                    geminiPanel.translationY = geminiUserTy
                    clampGeminiTranslation()
                    true
                }
                MotionEvent.ACTION_POINTER_UP -> {
                    val upIdx = ev.actionIndex
                    if (ev.getPointerId(upIdx) == resizePtrId) {
                        val nextIdx = if (upIdx == 0 && ev.pointerCount > 1) 1 else 0
                        if (nextIdx != upIdx && nextIdx < ev.pointerCount) {
                            resizePtrId = ev.getPointerId(nextIdx)
                            startRawX = gripRawX(ev, nextIdx)
                            startRawY = gripRawY(ev, nextIdx)
                            startW = geminiPanel.layoutParams.width.takeIf { it > 0 } ?: geminiPanel.width
                            startH = geminiPanel.layoutParams.height.takeIf { it > 0 } ?: geminiPanel.height
                            startTy = geminiUserTy
                            startMarginBottom = (geminiPanel.layoutParams as? FrameLayout.LayoutParams)?.bottomMargin ?: startMarginBottom
                        } else {
                            resizePtrId = MotionEvent.INVALID_POINTER_ID
                        }
                    }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (resizePtrId != MotionEvent.INVALID_POINTER_ID) {
                        resizePtrId = MotionEvent.INVALID_POINTER_ID
                        if (geminiCustomWidthDp > 0) prefs.geminiWidthDp = geminiCustomWidthDp
                        if (geminiCustomHeightDp > 0) prefs.geminiHeightDp = geminiCustomHeightDp
                        geminiPanel.post {
                            if (!activityDestroyed) {
                                clampGeminiTranslation()
                                geminiUserTx = geminiPanel.translationX
                                geminiUserTy = geminiPanel.translationY
                            }
                        }
                    }
                    v.parent?.requestDisallowInterceptTouchEvent(false)
                    true
                }
                else -> false
            }
        }
        geminiResizeHandle = handle
        geminiWebViewContainer.addView(handle)
        syncGeminiOverlayZOrder()
    }

    private fun syncGeminiOverlayZOrder() {
        geminiErrorBanner?.bringToFront()
        geminiPopupBar?.bringToFront()
        if (::geminiProgress.isInitialized) {
            geminiProgress.elevation = 7f * resources.displayMetrics.density
            geminiProgress.bringToFront()
        }
        geminiResizeHandle?.bringToFront()
    }

    private fun createGeminiPopupBar(popupSession: GeckoSession): LinearLayout {
        val d = resources.displayMetrics.density
        fun dp(v: Int): Int = (v * d + 0.5f).toInt()
        val p = chromePalette(prefs.darkMode)
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(p.surfaceAlt)
            setPadding(dp(4), 0, dp(4), 0)
            elevation = 4f * d
            isClickable = true
            isFocusable = false
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(42),
                Gravity.TOP
            )
        }
        val btnPopBack = ImageButton(this).apply {
            setImageResource(R.drawable.ic_back)
            imageTintList = ColorStateList.valueOf(p.icon)
            setBackgroundResource(R.drawable.bg_chrome_icon_btn)
            scaleType = ImageView.ScaleType.CENTER
            contentDescription = "Назад во входе Google"
            isEnabled = geminiPopupCanGoBack
            alpha = if (geminiPopupCanGoBack) 1.0f else 0.35f
            layoutParams = LinearLayout.LayoutParams(dp(38), dp(38))
            setOnClickListener {
                if (geminiPopupSession === popupSession && geminiPopupCanGoBack) {
                    popupSession.goBack()
                } else {
                    closeGeminiPopup()
                }
            }
        }
        val tvPopTitle = TextView(this).apply {
            text = "Вход Google"
            textSize = 12.5f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setTextColor(p.fg)
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            setPadding(dp(6), 0, dp(6), 0)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val btnPopReload = ImageButton(this).apply {
            setImageResource(R.drawable.ic_reload)
            imageTintList = ColorStateList.valueOf(p.icon)
            setBackgroundResource(R.drawable.bg_chrome_icon_btn)
            scaleType = ImageView.ScaleType.CENTER
            contentDescription = "Обновить окно входа Google"
            layoutParams = LinearLayout.LayoutParams(dp(38), dp(38))
            setOnClickListener {
                if (geminiPopupSession === popupSession && popupSession.isOpen) {
                    popupSession.reload()
                }
            }
        }
        val btnPopClose = ImageButton(this).apply {
            setImageResource(R.drawable.ic_close)
            imageTintList = ColorStateList.valueOf(p.icon)
            setBackgroundResource(R.drawable.bg_chrome_icon_btn)
            scaleType = ImageView.ScaleType.CENTER
            contentDescription = "Закрыть окно входа Google"
            layoutParams = LinearLayout.LayoutParams(dp(38), dp(38))
            setOnClickListener { closeGeminiPopup() }
        }
        bar.addView(btnPopBack)
        bar.addView(tvPopTitle)
        bar.addView(btnPopReload)
        bar.addView(btnPopClose)
        geminiPopupBarBack = btnPopBack
        geminiPopupBarTitle = tvPopTitle
        geminiPopupBarReload = btnPopReload
        geminiPopupBarClose = btnPopClose
        return bar
    }

    private fun updateGeminiPopupBarTitle(url: String?) {
        val host = parseStrictWebUrl(url)?.let(::normalizedHost)
        geminiPopupBarTitle?.text = if (!host.isNullOrBlank()) "Вход · $host" else "Вход Google"
    }

    private fun removeGeminiPopupBar() {
        geminiPopupBar?.let { (it.parent as? ViewGroup)?.removeView(it) }
        geminiPopupBar = null
        geminiPopupBarTitle = null
        geminiPopupBarBack = null
        geminiPopupBarReload = null
        geminiPopupBarClose = null
    }

    private fun cancelPendingGeminiReopen() {
        geminiReopenRunnable?.let { mainHandler.removeCallbacks(it) }
        geminiReopenRunnable = null
    }

    private fun loadGeminiUri(session: GeckoSession, url: String) {
        if ((application as MatApplication).builtInExt == null) {
            geminiLoadRanBeforeExtReady = true
        }
        session.loadUri(url)
    }

    private fun cancelGeminiErrorRetry() {
        geminiErrorRetryRunnable?.let { mainHandler.removeCallbacks(it) }
        geminiErrorRetryRunnable = null
    }

    private fun scheduleGeminiErrorRetryIfEligible() {
        cancelGeminiErrorRetry()
        if (activityDestroyed || !activityResumed || !geminiPanelOpen || !networkOnline || geminiErrorIsCrash) return
        val banner = geminiErrorBanner ?: return
        if (banner.visibility != View.VISIBLE) return
        if (geminiErrorAutoRetryCount >= 3) return
        val delayMs = if (geminiErrorAutoRetryCount == 0) 2500L else 5500L
        val r = Runnable {
            geminiErrorRetryRunnable = null
            maybeAutoRetryGeminiBanner()
        }
        geminiErrorRetryRunnable = r
        mainHandler.postDelayed(r, delayMs)
    }

    private fun maybeAutoRetryGeminiBanner() {
        if (activityDestroyed || !activityResumed || !geminiPanelOpen || !networkOnline || geminiErrorIsCrash) return
        val banner = geminiErrorBanner ?: return
        if (banner.visibility != View.VISIBLE) return
        if (geminiErrorAutoRetryCount >= 3) return
        val target = geminiErrorRetryUrl ?: prefs.lastGeminiUrl
        geminiErrorAutoRetryCount++
        hideGeminiErrorBanner()
        cancelPendingGeminiReopen()
        pendingGeminiReload = false
        val gs = ensureGeminiSession()
        geminiLoaded = true
        loadGeminiUri(gs, target)
    }

    private fun showGeminiErrorBanner(retryUrl: String?, detail: String, isCrash: Boolean = false) {
        if (activityDestroyed || !geminiPanelOpen) return
        val d = resources.displayMetrics.density
        fun dp(v: Int): Int = (v * d + 0.5f).toInt()
        val p = chromePalette(prefs.darkMode)
        geminiErrorIsCrash = isCrash
        geminiErrorRetryUrl = retryUrl?.takeIf { it.isNotBlank() } ?: geminiCurrentUrl ?: prefs.lastGeminiUrl
        val existing = geminiErrorBanner
        if (existing != null) {
            geminiErrorBannerText?.text = if (isCrash) detail else "Сеть: $detail"
            existing.visibility = View.VISIBLE
            syncGeminiOverlayZOrder()
            scheduleGeminiErrorRetryIfEligible()
            return
        }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = makeBorderedBox(p.surfaceAlt, p.borderStrong, 10f)
            setPadding(dp(10), dp(6), dp(6), dp(6))
            elevation = 6f * d
            isClickable = true
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP
            ).apply {
                setMargins(dp(8), dp(8), dp(8), 0)
            }
        }
        val tv = TextView(this).apply {
            text = if (isCrash) detail else "Сеть: $detail"
            textSize = 12f
            setTextColor(p.fg)
            maxLines = 2
            ellipsize = android.text.TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val btnRetry = TextView(this).apply {
            text = "Повторить"
            textSize = 12f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setTextColor(p.chipActiveFg)
            background = makeRippleBox(p.chipActiveBg, p.chipActiveBg, 7f, p.chipActiveRipple)
            gravity = Gravity.CENTER
            minHeight = dp(36)
            setPadding(dp(12), dp(6), dp(12), dp(6))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = dp(8) }
            setOnClickListener {
                val target = geminiErrorRetryUrl ?: prefs.lastGeminiUrl
                hideGeminiErrorBanner()
                cancelPendingGeminiReopen()
                pendingGeminiReload = false
                geminiCrashCount = 0
                geminiErrorAutoRetryCount = 0
                geminiErrorIsCrash = false
                val gs = ensureGeminiSession()
                geminiLoaded = true
                loadGeminiUri(gs, target)
            }
        }
        val btnDismiss = ImageButton(this).apply {
            setImageResource(R.drawable.ic_close)
            imageTintList = ColorStateList.valueOf(p.icon)
            setBackgroundResource(R.drawable.bg_chrome_icon_btn)
            scaleType = ImageView.ScaleType.CENTER
            contentDescription = "Скрыть"
            layoutParams = LinearLayout.LayoutParams(dp(36), dp(36)).apply { marginStart = dp(4) }
            setOnClickListener { hideGeminiErrorBanner() }
        }
        bar.addView(tv)
        bar.addView(btnRetry)
        bar.addView(btnDismiss)
        geminiErrorBanner = bar
        geminiErrorBannerText = tv
        geminiErrorBannerRetry = btnRetry
        geminiErrorBannerClose = btnDismiss
        geminiWebViewContainer.addView(bar)
        syncGeminiOverlayZOrder()
        scheduleGeminiErrorRetryIfEligible()
    }

    private fun hideGeminiErrorBanner() {
        cancelGeminiErrorRetry()
        geminiErrorBanner?.let { (it.parent as? ViewGroup)?.removeView(it) }
        geminiErrorBanner = null
        geminiErrorBannerText = null
        geminiErrorBannerRetry = null
        geminiErrorBannerClose = null
        geminiErrorRetryUrl = null
    }

    private fun buildGeminiSessionSettings(): GeckoSessionSettings =
        GeckoSessionSettings.Builder()
            .usePrivateMode(false)
            .contextId(null)
            .useTrackingProtection(false)
            .allowJavascript(true)
            .suspendMediaWhenInactive(true)
            .userAgentMode(GeckoSessionSettings.USER_AGENT_MODE_MOBILE)
            .viewportMode(GeckoSessionSettings.VIEWPORT_MODE_MOBILE)
            .build()

    private fun currentGeminiDpWidth(): Double {
        val d = resources.displayMetrics.density.coerceAtLeast(1f)
        val px = geminiView?.width?.takeIf { it > 0 }
            ?: geminiPanel.width.takeIf { it > 0 }
            ?: run {
                val cw = canvasContainer.width.takeIf { it > 0 } ?: currentWindowWidthPx()
                val baseWdp = if (geminiCustomWidthDp > 0) geminiCustomWidthDp else if (geminiWide) 560 else 420
                (baseWdp * d).toInt().coerceAtMost((cw * 0.92f).toInt())
            }
        return (px / d).toDouble()
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun ensureGeminiSession(): GeckoSession {
        geminiSession?.takeIf { it.isOpen }?.let { return it }
        destroyGeminiSession()

        val surfaceColor = chromePalette(prefs.darkMode).surface
        val channel = GeckoPortChannel(
            mainHandler = mainHandler,
            allowSenderUrl = { isGeminiPortSenderUrl(it) },
            onConnected = { port ->
                geminiLoadRanBeforeExtReady = false
                runCatching {
                    port.postMessage(
                        JSONObject()
                            .put("type", "setZoom")
                            .put("pct", prefs.geminiZoom)
                            .put("dpW", currentGeminiDpWidth())
                    )
                }
                maybeTriggerPendingGeminiShot()
            },
            onDisconnected = {
                if (!activityDestroyed && geminiShotBusy) {
                    cancelInFlightGeminiShot()
                    finishGemShot(false, "Соединение с Gemini прервалось")
                }
            },
            onInboundMessage = { msg, _ ->
                if (msg.optString("type") == "attachResult") {
                    val reqId = msg.optLong("reqId", -1L)
                    val ok = msg.optBoolean("ok", false)
                    if (!activityDestroyed && geminiShotBusy && reqId == geminiShotGen) {
                        finishGemShot(ok, if (ok) null else "Не удалось прикрепить скриншот — попробуйте ещё раз")
                    }
                }
            }
        )
        geminiChannel = channel

        val session = GeckoSession(buildGeminiSessionSettings())
        wireGeminiDelegates(session, isPopup = false, openedByGesture = false)
        val selDel = MatSelectionActionDelegate(this, session)
        geminiSelectionDelegate = selDel
        session.selectionActionDelegate = selDel
        session.open(geckoRuntime)
        session.setPriorityHint(GeckoSession.PRIORITY_HIGH)
        session.setActive(geminiPanelOpen && lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))

        var lastGvWidth = 0
        val gv = MathGeckoView(this).apply {
            // Floating rounded card over SurfaceView+ink MUST use BACKEND_TEXTURE_VIEW set once before setSession!
            setViewBackend(GeckoView.BACKEND_TEXTURE_VIEW)
            onWindowAttachmentChanged = {
                if (!activityDestroyed) installSharedGeckoInsetsDispatcher()
            }
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            isFocusable = true
            isFocusableInTouchMode = true
            setBackgroundColor(surfaceColor)
            setOnTouchListener { _, ev ->
                if (ev.actionMasked == MotionEvent.ACTION_DOWN || ev.actionMasked == MotionEvent.ACTION_UP) {
                    lastGeminiNavGestureAt = SystemClock.uptimeMillis()
                }
                false
            }
            setOnFocusChangeListener { _, hasFocus ->
                if (hasFocus && mathPadVisible) {
                    sendMathAction("blur", "")
                    setMathPadVisible(false, false, false)
                }
            }
            addOnLayoutChangeListener { _, left, _, right, _, _, _, _, _ ->
                val w = right - left
                if (w > 0 && w != lastGvWidth) {
                    lastGvWidth = w
                    if (!activityDestroyed && geminiView === this) {
                        geminiZoomDebounceRunnable?.let { mainHandler.removeCallbacks(it) }
                        val r = Runnable {
                            geminiZoomDebounceRunnable = null
                            if (!activityDestroyed && geminiView === this) {
                                geminiChannel?.post(
                                    JSONObject()
                                        .put("type", "setZoom")
                                        .put("pct", prefs.geminiZoom)
                                        .put("dpW", currentGeminiDpWidth())
                                )
                            }
                        }
                        geminiZoomDebounceRunnable = r
                        mainHandler.postDelayed(r, 110L)
                    }
                }
            }
        }

        geminiSession = session
        geminiView = gv
        geminiCurrentUrl = null
        geminiCanGoBack = false

        geminiExtUnsub?.invoke()
        geminiExtUnsub = (application as MatApplication).whenBuiltInExtReady { ext ->
            if (activityDestroyed || session !== geminiSession || !session.isOpen) return@whenBuiltInExtReady
            session.webExtensionController.setMessageDelegate(ext, channel.messageDelegate, "matGemini")
            if (geminiLoadRanBeforeExtReady) {
                val curUrl = geminiCurrentUrl
                if (curUrl != null) {
                    geminiLoadRanBeforeExtReady = false
                    if (!channel.isConnected && isGeminiAppUrl(curUrl)) {
                        mainHandler.postDelayed({
                            if (!activityDestroyed &&
                                session === geminiSession &&
                                session.isOpen &&
                                !channel.isConnected &&
                                isGeminiAppUrl(geminiCurrentUrl)
                            ) {
                                session.reload()
                            }
                        }, 80L)
                    }
                }
            }
        }

        geminiWebViewContainer.addView(gv, 0)
        syncGeminiOverlayZOrder()
        gv.coverUntilFirstPaint(surfaceColor)
        gv.setSession(session)
        session.compositorController.setClearColor(surfaceColor)
        installSharedGeckoInsetsDispatcher()
        return session
    }

    private fun isBlankOrRedirectorUrl(rawUrl: String?): Boolean {
        if (rawUrl.isNullOrBlank() || rawUrl.equals("about:blank", ignoreCase = true)) return true
        val parsed = parseStrictWebUrl(rawUrl, allowHttp = true) ?: return true
        val h = normalizedHost(parsed)
        val p = normalizedPath(parsed)
        if (h == "g.co" || h == "goo.gl") return true
        if (h == "vertexaisearch.cloud.google.com" && p.startsWith("/grounding-api-redirect")) return true
        return GOOGLE_TLD_REGEX.matches(h) && (p == "/url" || p == "/imgres")
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun wireGeminiDelegates(session: GeckoSession, isPopup: Boolean, openedByGesture: Boolean) {
        session.navigationDelegate = object : GeckoSession.NavigationDelegate {
            override fun onCanGoBack(s: GeckoSession, canGoBack: Boolean) {
                if (isPopup) {
                    if (s === geminiPopupSession) {
                        geminiPopupCanGoBack = canGoBack
                        geminiPopupBarBack?.isEnabled = canGoBack
                        geminiPopupBarBack?.alpha = if (canGoBack) 1.0f else 0.35f
                    }
                } else if (s === geminiSession) {
                    geminiCanGoBack = canGoBack
                }
            }

            override fun onLocationChange(
                s: GeckoSession,
                url: String?,
                perms: MutableList<GeckoSession.PermissionDelegate.ContentPermission>,
                hasUserGesture: Boolean
            ) {
                if (isPopup) {
                    if (s !== geminiPopupSession) return
                    geminiPopupUrl = url
                    updateGeminiPopupBarTitle(url)
                    if (isGeminiAppUrl(url) && !isGeminiAuthCallbackUrl(url) && url != null) {
                        mainHandler.postDelayed({
                            if (!activityDestroyed && geminiPopupSession === s && geminiPopupUrl == url) {
                                closeGeminiPopupDeferred(s)
                                geminiSession?.let { loadGeminiUri(it, url) }
                                if (geminiPanelOpen && !mathPadVisible) geminiView?.requestFocus()
                            }
                        }, 250L)
                    }
                } else {
                    if (s !== geminiSession) return
                    geminiCurrentUrl = url
                    hideGeminiErrorBanner()
                    geminiErrorAutoRetryCount = 0
                    geminiErrorIsCrash = false
                    if (Prefs.isAllowedGeminiSaveUrl(url) && url != null && prefs.lastGeminiUrl != url) {
                        prefs.lastGeminiUrl = url
                    }
                    maybeTriggerPendingGeminiShot()
                }
            }

            override fun onLoadError(
                s: GeckoSession,
                uri: String?,
                error: WebRequestError
            ): GeckoResult<String>? {
                val matches = if (isPopup) s === geminiPopupSession else s === geminiSession
                if (!matches || error.code == WebRequestError.ERROR_CONTENT_CRASHED) return null
                if ((geminiPopupSession != null) == isPopup) {
                    geminiProgress.visibility = View.GONE
                }
                val detail = geckoErrorDetail(error)
                if (!isPopup && isTransientGeckoError(error)) {
                    showGeminiErrorBanner(uri, detail)
                } else {
                    Toast.makeText(this@MainActivity, "Gemini: $detail", Toast.LENGTH_SHORT).show()
                }
                return null
            }

            override fun onLoadRequest(
                s: GeckoSession,
                request: GeckoSession.NavigationDelegate.LoadRequest
            ): GeckoResult<AllowOrDeny> {
                if (isPopup && s !== geminiPopupSession) return GeckoResult.deny()
                if (!isPopup && s !== geminiSession) return GeckoResult.deny()
                val rawUri = request.uri

                if (rawUri.startsWith("about:", ignoreCase = true)) {
                    return if (rawUri.equals("about:blank", ignoreCase = true)) GeckoResult.allow() else GeckoResult.deny()
                }
                if (rawUri.startsWith("blob:", ignoreCase = true)) {
                    val inner = parseStrictWebUrl(rawUri.substring(5))
                    return if (inner != null && isAllowedGoogleOrGeminiHost(normalizedHost(inner))) {
                        GeckoResult.allow()
                    } else {
                        GeckoResult.deny()
                    }
                }
                if (rawUri.startsWith("data:", ignoreCase = true) || rawUri.startsWith("javascript:", ignoreCase = true)) {
                    return GeckoResult.deny()
                }

                val now = SystemClock.uptimeMillis()
                if (request.hasUserGesture) lastGeminiNavGestureAt = now
                val recentGesture = request.hasUserGesture || (now - lastGeminiNavGestureAt in 0L..2500L)
                val curUrl = if (isPopup) geminiPopupUrl else geminiCurrentUrl
                val currentIsRedirector = isBlankOrRedirectorUrl(curUrl)
                val blankOrRedirector = isPopup && currentIsRedirector
                val allowExternal = recentGesture || (isPopup && openedByGesture && (blankOrRedirector || request.isRedirect))

                if (rawUri.startsWith("intent:", ignoreCase = true)) {
                    try {
                        val parsedIntent = Intent.parseUri(rawUri, Intent.URI_INTENT_SCHEME)
                        val fallback = parsedIntent.getStringExtra("browser_fallback_url")
                        val fbParsed = parseStrictWebUrl(fallback)
                        if (fbParsed != null && isAllowedGoogleOrGeminiHost(normalizedHost(fbParsed))) {
                            s.loadUri(fbParsed.toString())
                            return GeckoResult.deny()
                        }
                    } catch (_: Throwable) {
                    }
                    if (isPopup && (blankOrRedirector || request.isRedirect)) closeGeminiPopupDeferred(s)
                    return GeckoResult.deny()
                }

                if (rawUri.startsWith("mailto:", ignoreCase = true) || rawUri.startsWith("tel:", ignoreCase = true)) {
                    if (allowExternal) runCatching { Uri.parse(rawUri) }.getOrNull()?.let { openExternalSafe(it) }
                    if (isPopup && (blankOrRedirector || request.isRedirect)) closeGeminiPopupDeferred(s)
                    return GeckoResult.deny()
                }

                val parsed = parseStrictWebUrl(rawUri, allowHttp = true) ?: return GeckoResult.deny()
                val scheme = parsed.scheme
                val host = normalizedHost(parsed)
                val httpsUriStr = if (scheme == "http") parsed.newBuilder().scheme("https").build().toString() else parsed.toString()

                if (isAllowedGoogleOrGeminiHost(host)) {
                    if (scheme == "http") {
                        var flags = GeckoSession.LOAD_FLAGS_BYPASS_LOAD_URI_DELEGATE
                        if (request.isRedirect) flags = flags or GeckoSession.LOAD_FLAGS_REPLACE_HISTORY
                        s.load(
                            GeckoSession.Loader()
                                .uri(httpsUriStr)
                                .flags(flags)
                        )
                        return GeckoResult.deny()
                    }
                    return GeckoResult.allow()
                }

                if (allowExternal) {
                    openExternalSafe(Uri.parse(parsed.toString()))
                    if (!isPopup && currentIsRedirector && geminiCanGoBack) {
                        s.goBack()
                    }
                }
                if (isPopup && (blankOrRedirector || request.isRedirect)) closeGeminiPopupDeferred(s)
                return GeckoResult.deny()
            }

            override fun onNewSession(source: GeckoSession, uri: String): GeckoResult<GeckoSession> {
                if (isPopup || source !== geminiSession || !geminiPanelOpen || activityDestroyed || geminiSession == null) {
                    return GeckoResult.fromValue(null)
                }
                val byGesture = (SystemClock.uptimeMillis() - lastGeminiNavGestureAt) in 0L..6000L
                val isBlank = uri.isBlank() || uri.equals("about:blank", ignoreCase = true)
                val parsed = if (isBlank) null else parseStrictWebUrl(uri, allowHttp = true)
                if (!isBlank) {
                    if (parsed == null) {
                        return GeckoResult.fromValue(null)
                    }
                    val host = normalizedHost(parsed)
                    if (!isAllowedGoogleOrGeminiHost(host)) {
                        if (byGesture && !isBlankOrRedirectorUrl(parsed.toString())) {
                            openExternalSafe(Uri.parse(parsed.toString()))
                        }
                        return GeckoResult.fromValue(null)
                    }
                }
                closeGeminiPopup()
                hideGeminiErrorBanner()
                // CRITICAL: Must return an UNOPENED GeckoSession — Gecko opens it with newSessionId!
                val popupSession = GeckoSession(buildGeminiSessionSettings())
                wireGeminiDelegates(popupSession, isPopup = true, openedByGesture = byGesture)
                val popSelDel = MatSelectionActionDelegate(this@MainActivity, popupSession)
                geminiPopupSelectionDelegate = popSelDel
                popupSession.selectionActionDelegate = popSelDel

                val surfaceColor = chromePalette(prefs.darkMode).surface
                val popupBarH = (42 * resources.displayMetrics.density + 0.5f).toInt()
                val popupView = MathGeckoView(this@MainActivity).apply {
                    setViewBackend(GeckoView.BACKEND_TEXTURE_VIEW)
                    onWindowAttachmentChanged = {
                        if (!activityDestroyed) installSharedGeckoInsetsDispatcher()
                    }
                    layoutParams = FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    ).apply {
                        topMargin = popupBarH
                    }
                    isFocusable = true
                    isFocusableInTouchMode = true
                    setBackgroundColor(surfaceColor)
                    setOnTouchListener { _, ev ->
                        if (ev.actionMasked == MotionEvent.ACTION_DOWN || ev.actionMasked == MotionEvent.ACTION_UP) {
                            lastGeminiNavGestureAt = SystemClock.uptimeMillis()
                        }
                        false
                    }
                    setOnFocusChangeListener { _, hasFocus ->
                        if (hasFocus && mathPadVisible) {
                            sendMathAction("blur", "")
                            setMathPadVisible(false, false, false)
                        }
                    }
                }
                geminiPopupSession = popupSession
                geminiPopupView = popupView
                geminiPopupUrl = uri
                geminiPopupCanGoBack = false

                removeGeminiPopupBar()
                val popBar = createGeminiPopupBar(popupSession)
                geminiPopupBar = popBar
                updateGeminiPopupBarTitle(uri)

                val insertIdx = (geminiWebViewContainer.childCount - 1).coerceAtLeast(0)
                geminiWebViewContainer.addView(popupView, insertIdx)
                geminiWebViewContainer.addView(popBar)
                syncGeminiOverlayZOrder()
                popupView.coverUntilFirstPaint(surfaceColor)
                popupView.setSession(popupSession)
                popupSession.compositorController.setClearColor(surfaceColor)
                installSharedGeckoInsetsDispatcher()
                popupView.requestFocus()
                return GeckoResult.fromValue(popupSession)
            }
        }

        session.progressDelegate = object : GeckoSession.ProgressDelegate {
            override fun onPageStart(s: GeckoSession, url: String) {
                if (isPopup) {
                    if (s !== geminiPopupSession) return
                    geminiPopupUrl = url
                    updateGeminiPopupBarTitle(url)
                } else if (s === geminiSession) {
                    hideGeminiErrorBanner()
                }
            }

            override fun onPageStop(s: GeckoSession, success: Boolean) {
                val matches = if (isPopup) s === geminiPopupSession else s === geminiSession
                if (!matches) return
                if ((geminiPopupSession != null) == isPopup) {
                    geminiProgress.visibility = View.GONE
                }
                if (!isPopup && success && geminiLoadRanBeforeExtReady && (application as MatApplication).builtInExt != null) {
                    geminiLoadRanBeforeExtReady = false
                    val ch = geminiChannel
                    if ((ch == null || !ch.isConnected) && isGeminiAppUrl(geminiCurrentUrl)) {
                        mainHandler.postDelayed({
                            if (!activityDestroyed &&
                                s === geminiSession &&
                                s.isOpen &&
                                geminiChannel?.isConnected != true &&
                                isGeminiAppUrl(geminiCurrentUrl)
                            ) {
                                s.reload()
                            }
                        }, 80L)
                    }
                }
            }

            override fun onProgressChange(s: GeckoSession, progress: Int) {
                if (isPopup && s !== geminiPopupSession) return
                if (!isPopup && s !== geminiSession) return
                val showingPopup = geminiPopupSession != null
                if (showingPopup != isPopup) return
                if (progress in 1..99) {
                    geminiProgress.visibility = View.VISIBLE
                    geminiProgress.progress = progress
                } else {
                    geminiProgress.visibility = View.GONE
                }
            }
        }

        session.contentDelegate = object : GeckoSession.ContentDelegate {
            override fun onCloseRequest(s: GeckoSession) {
                if (isPopup && s === geminiPopupSession) {
                    closeGeminiPopupDeferred(s)
                    if (geminiPanelOpen && !mathPadVisible) {
                        geminiView?.requestFocus()
                    }
                }
            }

            override fun onFocusRequest(s: GeckoSession) {
                if (!geminiPanelOpen || activityDestroyed) return
                if (isPopup) {
                    if (s === geminiPopupSession) geminiPopupView?.requestFocus()
                } else {
                    if (s !== geminiSession) return
                    if ((mathPadVisible || geckoView.hasFocus()) &&
                        !geminiShotBusy &&
                        (SystemClock.uptimeMillis() - lastGeminiNavGestureAt > 1500L)
                    ) {
                        return
                    }
                    geminiView?.requestFocus()
                }
            }

            override fun onFullScreen(s: GeckoSession, fullScreen: Boolean) {
                if (fullScreen && s.isOpen) s.exitFullScreen()
            }

            override fun onCrash(s: GeckoSession) = handleGeminiSessionGone(s, isPopup, didCrash = true)
            override fun onKill(s: GeckoSession) = handleGeminiSessionGone(s, isPopup, didCrash = false)
        }

        session.permissionDelegate = object : GeckoSession.PermissionDelegate {
            override fun onContentPermissionRequest(
                s: GeckoSession,
                perm: GeckoSession.PermissionDelegate.ContentPermission
            ): GeckoResult<Int> {
                val matches = if (isPopup) s === geminiPopupSession else s === geminiSession
                if (!matches) {
                    return GeckoResult.fromValue(GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY)
                }
                val decision = when (perm.permission) {
                    GeckoSession.PermissionDelegate.PERMISSION_GEOLOCATION ->
                        GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY
                    GeckoSession.PermissionDelegate.PERMISSION_PERSISTENT_STORAGE ->
                        if (isGeminiAppUrl(perm.uri)) GeckoSession.PermissionDelegate.ContentPermission.VALUE_ALLOW
                        else GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY
                    GeckoSession.PermissionDelegate.PERMISSION_STORAGE_ACCESS -> {
                        val host = parseStrictWebUrl(perm.uri)?.let(::normalizedHost).orEmpty()
                        if (host in STORAGE_ACCESS_ALLOWED_HOSTS)
                            GeckoSession.PermissionDelegate.ContentPermission.VALUE_ALLOW
                        else GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY
                    }
                    else -> GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY
                }
                return GeckoResult.fromValue(decision)
            }

            override fun onAndroidPermissionsRequest(
                s: GeckoSession,
                permissions: Array<String>?,
                callback: GeckoSession.PermissionDelegate.Callback
            ) {
                callback.reject()
            }

            override fun onMediaPermissionRequest(
                s: GeckoSession,
                uri: String,
                video: Array<GeckoSession.PermissionDelegate.MediaSource>?,
                audio: Array<GeckoSession.PermissionDelegate.MediaSource>?,
                callback: GeckoSession.PermissionDelegate.MediaCallback
            ) {
                callback.reject()
            }
        }

        session.promptDelegate = object : GeckoSession.PromptDelegate {
            override fun onAlertPrompt(
                s: GeckoSession,
                prompt: GeckoSession.PromptDelegate.AlertPrompt
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val matches = if (isPopup) s === geminiPopupSession else s === geminiSession
                if (!matches) return GeckoResult.fromValue(prompt.dismiss())
                return showAlertPromptDialog(prompt, "Gemini")
            }

            override fun onButtonPrompt(
                s: GeckoSession,
                prompt: GeckoSession.PromptDelegate.ButtonPrompt
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val matches = if (isPopup) s === geminiPopupSession else s === geminiSession
                if (!matches) return GeckoResult.fromValue(prompt.dismiss())
                return showButtonPromptDialog(prompt)
            }

            override fun onTextPrompt(
                s: GeckoSession,
                prompt: GeckoSession.PromptDelegate.TextPrompt
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val matches = if (isPopup) s === geminiPopupSession else s === geminiSession
                if (!matches) return GeckoResult.fromValue(prompt.dismiss())
                return showTextPromptDialog(prompt)
            }

            override fun onPopupPrompt(
                s: GeckoSession,
                prompt: GeckoSession.PromptDelegate.PopupPrompt
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val recentGesture = (SystemClock.uptimeMillis() - lastGeminiNavGestureAt) in 0L..8000L
                val allow = !isPopup && s === geminiSession && geminiPanelOpen && geminiPopupSession == null && recentGesture
                return GeckoResult.fromValue(prompt.confirm(if (allow) AllowOrDeny.ALLOW else AllowOrDeny.DENY))
            }

            override fun onChoicePrompt(
                s: GeckoSession,
                prompt: GeckoSession.PromptDelegate.ChoicePrompt
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val matches = if (isPopup) s === geminiPopupSession else s === geminiSession
                if (!matches) return GeckoResult.fromValue(prompt.dismiss())
                return showChoicePromptDialog(prompt)
            }

            override fun onDateTimePrompt(
                s: GeckoSession,
                prompt: GeckoSession.PromptDelegate.DateTimePrompt
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val matches = if (isPopup) s === geminiPopupSession else s === geminiSession
                if (!matches) return GeckoResult.fromValue(prompt.dismiss())
                return showDateTimePromptDialog(prompt)
            }

            override fun onRepostConfirmPrompt(
                s: GeckoSession,
                prompt: GeckoSession.PromptDelegate.RepostConfirmPrompt
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val matches = if (isPopup) s === geminiPopupSession else s === geminiSession
                if (!matches) return GeckoResult.fromValue(prompt.dismiss())
                return showRepostConfirmPromptDialog(prompt)
            }

            override fun onBeforeUnloadPrompt(
                s: GeckoSession,
                prompt: GeckoSession.PromptDelegate.BeforeUnloadPrompt
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val matches = if (isPopup) s === geminiPopupSession else s === geminiSession
                if (!matches) return GeckoResult.fromValue(prompt.dismiss())
                return showBeforeUnloadPromptDialog(prompt)
            }

            override fun onSharePrompt(
                s: GeckoSession,
                prompt: GeckoSession.PromptDelegate.SharePrompt
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val matches = if (isPopup) s === geminiPopupSession else s === geminiSession
                if (!matches) return GeckoResult.fromValue(prompt.dismiss())
                return showSharePromptDialog(prompt)
            }

            override fun onFilePrompt(
                s: GeckoSession,
                prompt: GeckoSession.PromptDelegate.FilePrompt
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val matches = if (isPopup) s === geminiPopupSession else s === geminiSession
                if (!matches) return GeckoResult.fromValue(prompt.dismiss())
                val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
                pendingGeminiFilePrompt?.let { (oldP, oldR) ->
                    pendingGeminiFilePrompt = null
                    runCatching { oldP.setDelegate(null) }
                    if (!oldP.isComplete) oldR.complete(oldP.dismiss())
                }
                pendingGeminiFilePrompt = prompt to res
                prompt.setDelegate(object : GeckoSession.PromptDelegate.PromptInstanceDelegate {
                    override fun onPromptDismiss(p: GeckoSession.PromptDelegate.BasePrompt) {
                        runOnUiThread {
                            runCatching { p.setDelegate(null) }
                            if (pendingGeminiFilePrompt?.first === p) pendingGeminiFilePrompt = null
                        }
                    }
                })
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    val mimes = normalizeFilePromptMimeTypes(prompt.mimeTypes)
                    val useAny = mimes.isEmpty() || mimes.contains("*/*")
                    type = if (!useAny && mimes.size == 1) mimes[0] else "*/*"
                    if (!useAny && mimes.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, mimes.toTypedArray())
                    if (prompt.type == GeckoSession.PromptDelegate.FilePrompt.Type.MULTIPLE) {
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                }
                try {
                    geminiFilePickerLauncher.launch(intent)
                } catch (_: Throwable) {
                    pendingGeminiFilePrompt = null
                    runCatching { prompt.setDelegate(null) }
                    if (!prompt.isComplete) res.complete(prompt.dismiss())
                }
                return res
            }
        }
    }

    private fun handleGeminiSessionGone(s: GeckoSession, isPopup: Boolean, didCrash: Boolean) {
        if (activityDestroyed || isFinishing) return
        if (isPopup || s === geminiPopupSession) {
            closeGeminiPopupDeferred(s)
            return
        }
        if (s !== geminiSession) return
        val now = SystemClock.uptimeMillis()
        if (now - geminiCrashWindowStart > 30_000L) {
            geminiCrashWindowStart = now
            geminiCrashCount = 0
        }
        val active = lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
        if (didCrash || active) geminiCrashCount++
        cancelInFlightGeminiShot()
        destroyGeminiSession()
        if (mainSessionClosed) {
            geminiPanelOpen = false
            geminiPanel.visibility = View.GONE
            pendingGeminiReload = false
            updateGeminiToggleStyle()
            return
        }
        if (!geminiPanelOpen) return
        if (geminiCrashCount > 3) {
            showGeminiErrorBanner(prefs.lastGeminiUrl, "Вкладка Gemini завершилась с ошибкой", isCrash = true)
            return
        }
        if (active) {
            val backoffMs = when (geminiCrashCount) {
                0, 1 -> 200L
                2 -> 800L
                else -> 2000L
            }
            cancelPendingGeminiReopen()
            val r = Runnable {
                geminiReopenRunnable = null
                if (activityDestroyed || isFinishing || !geminiPanelOpen || mainSessionClosed || geminiSession != null) {
                    return@Runnable
                }
                if (!lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
                    pendingGeminiReload = true
                    return@Runnable
                }
                val gs = ensureGeminiSession()
                geminiLoaded = true
                loadGeminiUri(gs, prefs.lastGeminiUrl)
            }
            geminiReopenRunnable = r
            mainHandler.postDelayed(r, backoffMs)
        } else {
            pendingGeminiReload = true
        }
    }

    private fun closeGeminiPopupDeferred(target: GeckoSession?) {
        val sess = target ?: geminiPopupSession ?: return
        val view = if (geminiPopupSession === sess) geminiPopupView else null
        if (geminiPopupSession === sess) {
            geminiPopupSelectionDelegate?.dismissActionMode()
            geminiPopupSelectionDelegate = null
            geminiPopupSession = null
            geminiPopupView = null
            geminiPopupUrl = null
            geminiPopupCanGoBack = false
            removeGeminiPopupBar()
            if (::geminiProgress.isInitialized) geminiProgress.visibility = View.GONE
        }
        view?.visibility = View.GONE
        if (view != null) {
            val pair = view to sess
            if (!pendingDestroyPopups.add(pair)) return
            if (activityDestroyed) {
                destroyPopupInstance(pair)
            } else {
                mainHandler.post { destroyPopupInstance(pair) }
            }
        } else {
            if (activityDestroyed) {
                pendingDestroySessions.add(sess)
                destroyOrphanedSession(sess)
            } else if (pendingDestroySessions.add(sess)) {
                mainHandler.post { destroyOrphanedSession(sess) }
            }
        }
    }

    private fun destroyOrphanedSession(sess: GeckoSession) {
        if (!pendingDestroySessions.remove(sess)) return
        runCatching {
            sess.navigationDelegate = null
            sess.progressDelegate = null
            sess.contentDelegate = null
            sess.permissionDelegate = null
            sess.promptDelegate = null
            sess.selectionActionDelegate = null
            sess.setActive(false)
            sess.stop()
            if (sess.isOpen) sess.close()
        }
    }

    private fun destroyPopupInstance(pair: Pair<MathGeckoView, GeckoSession>) {
        if (!pendingDestroyPopups.remove(pair)) return
        val (view, sess) = pair
        runCatching {
            sess.navigationDelegate = null
            sess.progressDelegate = null
            sess.contentDelegate = null
            sess.permissionDelegate = null
            sess.promptDelegate = null
            sess.selectionActionDelegate = null
            sess.setActive(false)
            sess.stop()
            view.onWindowAttachmentChanged = null
            view.releaseSession()
            (view.parent as? ViewGroup)?.removeView(view)
            if (geminiPopupSession == null) removeGeminiPopupBar()
            installSharedGeckoInsetsDispatcher()
            if (sess.isOpen) sess.close()
        }
    }

    private fun closeGeminiPopup() {
        val sess = geminiPopupSession ?: return
        val view = geminiPopupView
        geminiPopupSelectionDelegate?.dismissActionMode()
        geminiPopupSelectionDelegate = null
        geminiPopupSession = null
        geminiPopupView = null
        geminiPopupUrl = null
        geminiPopupCanGoBack = false
        removeGeminiPopupBar()
        if (::geminiProgress.isInitialized) geminiProgress.visibility = View.GONE
        if (view != null) {
            val pair = view to sess
            pendingDestroyPopups.add(pair)
            destroyPopupInstance(pair)
        } else {
            pendingDestroySessions.add(sess)
            destroyOrphanedSession(sess)
        }
    }

    private fun destroyGeminiSession() {
        cancelPendingGeminiReopen()
        cancelGeminiErrorRetry()
        geminiZoomDebounceRunnable?.let { mainHandler.removeCallbacks(it) }
        geminiZoomDebounceRunnable = null
        geminiSelectionDelegate?.dismissActionMode()
        geminiSelectionDelegate = null
        geminiPopupSelectionDelegate?.dismissActionMode()
        geminiPopupSelectionDelegate = null
        if (geminiShotBusy || pendingGeminiShotUntilMs > 0L) cancelInFlightGeminiShot()
        hideGeminiErrorBanner()
        if (::geminiProgress.isInitialized) geminiProgress.visibility = View.GONE
        geminiExtUnsub?.invoke()
        geminiExtUnsub = null
        closeGeminiPopup()
        removeGeminiPopupBar()
        val deferred = pendingDestroyPopups.toList()
        for (p in deferred) destroyPopupInstance(p)
        val orphaned = pendingDestroySessions.toList()
        for (s in orphaned) destroyOrphanedSession(s)

        pendingGeminiFilePrompt?.let { (p, r) ->
            pendingGeminiFilePrompt = null
            runCatching { p.setDelegate(null) }
            if (!p.isComplete) r.complete(p.dismiss())
        }

        val curUrl = geminiCurrentUrl
        if (::prefs.isInitialized && Prefs.isAllowedGeminiSaveUrl(curUrl) && curUrl != null && prefs.lastGeminiUrl != curUrl) {
            prefs.lastGeminiUrl = curUrl
        }

        geminiChannel?.disconnect()
        geminiChannel = null

        val sess = geminiSession
        val view = geminiView
        geminiSession = null
        geminiView = null
        geminiCurrentUrl = null
        geminiCanGoBack = false
        geminiLoaded = false
        geminiLoadRanBeforeExtReady = false

        if (sess != null) {
            runCatching {
                (application as MatApplication).builtInExt?.let { ext ->
                    sess.webExtensionController.setMessageDelegate(ext, null, "matGemini")
                }
                sess.navigationDelegate = null
                sess.progressDelegate = null
                sess.contentDelegate = null
                sess.permissionDelegate = null
                sess.promptDelegate = null
                sess.selectionActionDelegate = null
                sess.setActive(false)
                sess.stop()
            }
        }
        if (view != null) {
            runCatching {
                view.onWindowAttachmentChanged = null
                view.releaseSession()
                if (::geminiWebViewContainer.isInitialized) geminiWebViewContainer.removeView(view)
                installSharedGeckoInsetsDispatcher()
            }
        }
        if (sess != null) {
            runCatching { if (sess.isOpen) sess.close() }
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
        geminiPanel.translationX = if (minTx <= maxTx) geminiUserTx.coerceIn(minTx, maxTx) else (minTx + maxTx) * 0.5f
        geminiPanel.translationY = if (minTy <= maxTy) geminiUserTy.coerceIn(minTy, maxTy) else (minTy + maxTy) * 0.5f
    }

    private fun updateGeminiPanelSize(compensateResize: Boolean = false, compensateImeBottom: Boolean = false) {
        val d = resources.displayMetrics.density
        val cw = canvasContainer.width.takeIf { it > 0 } ?: currentWindowWidthPx()
        val ch = canvasContainer.height.takeIf { it > 0 } ?: resources.displayMetrics.heightPixels
        val imeVisible = ViewCompat.getRootWindowInsets(rootLayout)?.isVisible(WindowInsetsCompat.Type.ime()) == true
        val bounds = computeGeminiBounds(cw, ch, imeVisible)
        val baseWdp = if (geminiCustomWidthDp > 0) geminiCustomWidthDp else if (geminiWide) 560 else 420
        val baseHdp = if (geminiCustomHeightDp > 0) geminiCustomHeightDp else if (geminiWide) 680 else 560
        val targetW = (baseWdp * d).toInt().coerceIn(bounds.minW, bounds.maxW)
        val targetH = (baseHdp * d).toInt().coerceIn(bounds.minH, bounds.maxH)
        val lp = geminiPanel.layoutParams as? FrameLayout.LayoutParams ?: return
        val oldMarginEnd = lp.marginEnd
        val oldMarginBottom = lp.bottomMargin
        val desiredMarginEnd = (cw - targetW - (10 * d).toInt())
            .coerceIn(0, (62 * d).toInt())
            .coerceAtMost((cw - targetW).coerceAtLeast(0))
        val desiredMarginBottom = when {
            imeVisible -> (4 * d).toInt().coerceAtMost((ch - targetH).coerceAtLeast(0))
            else -> (62 * d).toInt().coerceAtMost((ch - targetH - (8 * d).toInt()).coerceAtLeast(0))
        }
        if (lp.width != targetW || lp.height != targetH || lp.marginEnd != desiredMarginEnd || lp.bottomMargin != desiredMarginBottom) {
            if (compensateResize && desiredMarginEnd != oldMarginEnd) {
                geminiUserTx += (desiredMarginEnd - oldMarginEnd).toFloat()
            }
            if (compensateImeBottom && desiredMarginBottom != oldMarginBottom) {
                geminiUserTy += (desiredMarginBottom - oldMarginBottom).toFloat()
            }
            lp.width = targetW
            lp.height = targetH
            lp.marginEnd = desiredMarginEnd
            lp.bottomMargin = desiredMarginBottom
            geminiPanel.layoutParams = lp
        }
        sbGemZoom.visibility = if (targetW < (460 * d).toInt()) View.GONE else View.VISIBLE
        tvGemTitle.visibility = if (targetW < (320 * d).toInt()) View.GONE else View.VISIBLE
    }

    private fun isGeminiAppUrl(url: String?): Boolean {
        val parsed = parseStrictWebUrl(url) ?: return false
        if (parsed.port != 443) return false
        val host = normalizedHost(parsed)
        return host == "gemini.google.com" || host == "bard.google.com"
    }

    private fun isGeminiAuthCallbackUrl(url: String?): Boolean {
        val parsed = parseStrictWebUrl(url) ?: return false
        val path = normalizedPath(parsed).lowercase(Locale.US)
        return path.startsWith("/_/auth/") ||
            path.startsWith("/signin") ||
            path.contains("/servicelogin") ||
            path.contains("/rotatecookies") ||
            path.contains("/checkcookie") ||
            path.contains("/setsid") ||
            parsed.queryParameter("code") != null
    }

    private fun applyGeminiZoom(pct: Int) {
        val clamped = pct.coerceIn(60, 115)
        prefs.geminiZoom = clamped
        tvGemZoom.text = "$clamped%"
        val p = ((clamped - 60) / 5).coerceIn(0, 11)
        if (sbGemZoom.progress != p) sbGemZoom.progress = p
        geminiChannel?.post(
            JSONObject()
                .put("type", "setZoom")
                .put("pct", clamped)
                .put("dpW", currentGeminiDpWidth())
        )
    }

    private fun hideSoftKeyboardFrom(view: View?) {
        val token = view?.windowToken ?: currentFocus?.windowToken ?: rootLayout.windowToken ?: return
        try {
            val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
            imm.hideSoftInputFromWindow(token, 0)
        } catch (_: Throwable) {
        }
    }

    private fun clearPendingGeminiShot(restoreAlpha: Boolean = true) {
        pendingGeminiShotUntilMs = 0L
        pendingGeminiShotExpireRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingGeminiShotExpireRunnable = null
        if (restoreAlpha && !activityDestroyed && ::btnGemShot.isInitialized && !geminiShotBusy) {
            btnGemShot.alpha = 1f
        }
    }

    private fun maybeTriggerPendingGeminiShot() {
        val until = pendingGeminiShotUntilMs
        if (until <= 0L) return
        if (activityDestroyed || !activityResumed || SystemClock.uptimeMillis() > until || !geminiPanelOpen || geminiPopupSession != null || mainSessionClosed) {
            clearPendingGeminiShot()
            return
        }
        val gChan = geminiChannel
        if (gChan != null && gChan.isConnected && isGeminiAppUrl(geminiCurrentUrl) && !geminiShotBusy) {
            clearPendingGeminiShot(restoreAlpha = false)
            captureTaskIntoGemini()
        }
    }

    private fun toggleGeminiPanel(show: Boolean = !geminiPanelOpen) {
        pendingRestoreGeminiOpen = false
        pendingGeminiReload = false
        if (show) {
            if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) sendMathAction("blur", "")
            if (mathPadVisible) setMathPadVisible(false, false, false)
            geminiPanelOpen = true
            lastGeminiImeVisible = ViewCompat.getRootWindowInsets(rootLayout)?.isVisible(WindowInsetsCompat.Type.ime()) == true
            updateGeminiPanelSize()
            val gs = ensureGeminiSession()
            gs.setActive(lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
            geminiPopupSession?.takeIf { it.isOpen }?.setActive(lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
            if (!geminiLoaded || geminiCurrentUrl == null) {
                geminiLoaded = true
                loadGeminiUri(gs, prefs.lastGeminiUrl)
            }
            geminiPanel.visibility = View.VISIBLE
            geminiPanel.bringToFront()
            maybeAutoRetryGeminiBanner()
        } else {
            geminiPanelOpen = false
            geminiHiddenByFullScreen = false
            cancelPendingGeminiReopen()
            cancelGeminiErrorRetry()
            geminiSelectionDelegate?.dismissActionMode()
            geminiPopupSelectionDelegate?.dismissActionMode()
            cancelInFlightGeminiShot()
            closeGeminiPopup()
            hideSoftKeyboardFrom(geminiView)
            geminiView?.clearFocus()
            val gUrl = geminiCurrentUrl
            if (Prefs.isAllowedGeminiSaveUrl(gUrl) && gUrl != null && prefs.lastGeminiUrl != gUrl) {
                prefs.lastGeminiUrl = gUrl
            }
            geminiPanel.visibility = View.GONE
            geminiSession?.takeIf { it.isOpen }?.setActive(false)
        }
        updateGeminiToggleStyle()
    }

    private fun cancelInFlightGeminiShot() {
        clearPendingGeminiShot(restoreAlpha = false)
        geminiShotGen++
        geminiShotWatchdog?.let { mainHandler.removeCallbacks(it) }
        geminiShotWatchdog = null
        geminiInkWaitRunnable?.let { mainHandler.removeCallbacks(it) }
        geminiInkWaitRunnable = null
        gemShotResetRunnable?.let { mainHandler.removeCallbacks(it) }
        gemShotResetRunnable = null
        geminiShotBusy = false
        geminiShotFeedbackActive = false
        val restore = geminiShotRestoreOverlays
        geminiShotRestoreOverlays = null
        restore?.invoke()
        if (!activityDestroyed) {
            geminiChannel?.post(JSONObject().put("type", "cancelAttach"))
            if (::btnGemShot.isInitialized && ::prefs.isInitialized) {
                btnGemShot.setImageResource(R.drawable.ic_camera)
                btnGemShot.imageTintList = ColorStateList.valueOf(chromePalette(prefs.darkMode).accent)
                btnGemShot.alpha = 1f
            }
        }
    }

    private fun captureTaskIntoGemini() {
        val gChan = geminiChannel
        if (mainSessionClosed || geminiShotBusy || !geminiPanelOpen ||
            geminiPopupSession != null || !mainChannel.isConnected
        ) {
            if (!geminiShotBusy) finishGemShot(false)
            return
        }
        val curGemUrl = geminiCurrentUrl
        if (curGemUrl != null && !isGeminiAppUrl(curGemUrl)) {
            finishGemShot(false, "Сначала войдите в Google в окне Gemini")
            return
        }
        if (geminiSession != null && (gChan == null || !gChan.isConnected || !isGeminiAppUrl(curGemUrl))) {
            pendingGeminiShotUntilMs = SystemClock.uptimeMillis() + 20_000L
            btnGemShot.alpha = 0.55f
            pendingGeminiShotExpireRunnable?.let { mainHandler.removeCallbacks(it) }
            val expireR = Runnable {
                pendingGeminiShotExpireRunnable = null
                if (pendingGeminiShotUntilMs > 0L) {
                    clearPendingGeminiShot()
                    if (!activityDestroyed && !geminiShotBusy) {
                        finishGemShot(false, "Gemini не успел загрузиться")
                    }
                }
            }
            pendingGeminiShotExpireRunnable = expireR
            mainHandler.postDelayed(expireR, 20_050L)
            Toast.makeText(this, "Gemini загружается — снимок отправится автоматически", Toast.LENGTH_SHORT).show()
            return
        }
        if (gChan == null || !gChan.isConnected || !isGeminiAppUrl(curGemUrl)) {
            finishGemShot(false)
            return
        }
        clearPendingGeminiShot(restoreAlpha = false)
        gemShotResetRunnable?.let { mainHandler.removeCallbacks(it) }
        gemShotResetRunnable = null
        geminiShotFeedbackActive = false
        btnGemShot.setImageResource(R.drawable.ic_camera)
        btnGemShot.imageTintList = ColorStateList.valueOf(chromePalette(prefs.darkMode).accent)
        geminiShotBusy = true
        val shotGen = ++geminiShotGen
        btnGemShot.alpha = 0.45f

        var overlaysRestored = false
        val restoreOverlaysOnce: () -> Unit = {
            if (!overlaysRestored) {
                overlaysRestored = true
                if (!activityDestroyed && !mainSessionClosed) {
                    mainChannel.post(
                        JSONObject()
                            .put("kind", "cmd")
                            .put("cmd", "captureCrop")
                            .put("op", "restore")
                            .put("gen", shotGen)
                    )
                }
            }
        }
        geminiShotRestoreOverlays = restoreOverlaysOnce

        geminiShotWatchdog?.let { mainHandler.removeCallbacks(it) }
        val watchdog = Runnable {
            if (geminiShotBusy && shotGen == geminiShotGen && !activityDestroyed) {
                geminiShotGen++
                geminiShotRestoreOverlays = null
                restoreOverlaysOnce()
                geminiChannel?.post(JSONObject().put("type", "cancelAttach"))
                finishGemShot(false, "Gemini не ответил вовремя")
            }
        }
        geminiShotWatchdog = watchdog
        mainHandler.postDelayed(watchdog, 23_000L)

        fun startCropAndCapture() {
            if (activityDestroyed || mainSessionClosed || shotGen != geminiShotGen || !geminiShotBusy) return
            mainChannel.sendRequest(
                JSONObject()
                    .put("kind", "cmd")
                    .put("cmd", "captureCrop")
                    .put("op", "prepare")
                    .put("gen", shotGen),
                idField = "cid",
                timeoutMs = 2000L
            ) { resp ->
                if (activityDestroyed || mainSessionClosed || shotGen != geminiShotGen || !geminiShotBusy) {
                    restoreOverlaysOnce()
                    return@sendRequest
                }
                if (resp == null || !resp.optBoolean("ok", false)) {
                    if (geminiShotRestoreOverlays === restoreOverlaysOnce) {
                        geminiShotRestoreOverlays = null
                    }
                    restoreOverlaysOnce()
                    finishGemShot(false)
                    return@sendRequest
                }
                val nx = resp.optDouble("x", 0.0).toFloat().coerceIn(0f, 0.95f)
                val ny = resp.optDouble("y", 0.0).toFloat().coerceIn(0f, 0.95f)
                val nw = resp.optDouble("w", 1.0).toFloat().coerceIn(0.05f, 1f - nx)
                val nh = resp.optDouble("h", 1.0).toFloat().coerceIn(0.05f, 1f - ny)

                // Zero-flicker WebRender capture (no need to hide floating geminiPanel!)
                geckoView.capturePixels().accept(
                    { fullBmp ->
                        if (geminiShotRestoreOverlays === restoreOverlaysOnce) {
                            geminiShotRestoreOverlays = null
                        }
                        restoreOverlaysOnce()
                        if (fullBmp == null || activityDestroyed || isFinishing || shotGen != geminiShotGen || !geminiShotBusy) {
                            runCatching { fullBmp?.recycle() }
                            if (!activityDestroyed && geminiShotBusy && shotGen == geminiShotGen) finishGemShot(false)
                            return@accept
                        }
                        val submitted = safeExecute(fastExecutor) {
                            var dst: Bitmap? = null
                            try {
                                val fw = fullBmp.width.coerceAtLeast(1)
                                val fh = fullBmp.height.coerceAtLeast(1)
                                val cx = (nx * fw).toInt().coerceIn(0, fw - 1)
                                val cy = (ny * fh).toInt().coerceIn(0, fh - 1)
                                val cw = (nw * fw).toInt().coerceIn(1, fw - cx)
                                val ch = (nh * fh).toInt().coerceIn(1, fh - cy)
                                val srcRect = Rect(cx, cy, cx + cw, cy + ch)
                                val dstScale = minOf(1f, 1600f / maxOf(cw, ch).coerceAtLeast(1))
                                val dstW = (cw * dstScale).toInt().coerceAtLeast(2)
                                val dstH = (ch * dstScale).toInt().coerceAtLeast(2)

                                var curDst = Bitmap.createBitmap(dstW, dstH, Bitmap.Config.ARGB_8888)
                                dst = curDst
                                Canvas(curDst).drawBitmap(fullBmp, srcRect, Rect(0, 0, dstW, dstH), Paint(Paint.FILTER_BITMAP_FLAG))
                                runCatching { fullBmp.recycle() }

                                val maxBytes = 420 * 1024
                                val baos = ByteArrayOutputStream(160 * 1024)
                                val useWebp = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                                fun encodeBmp(bmp: Bitmap, q: Int): Boolean {
                                    baos.reset()
                                    return if (useWebp) {
                                        bmp.compress(Bitmap.CompressFormat.WEBP_LOSSY, q, baos)
                                    } else {
                                        bmp.compress(Bitmap.CompressFormat.JPEG, q, baos)
                                    }
                                }
                                var ok = encodeBmp(curDst, if (useWebp) 88 else 86)
                                if (ok && baos.size() > maxBytes) {
                                    ok = encodeBmp(curDst, if (useWebp) 80 else 78)
                                }
                                if (ok && baos.size() > maxBytes && maxOf(curDst.width, curDst.height) > 1280) {
                                    val s2 = 1280f / maxOf(curDst.width, curDst.height)
                                    val w2 = (curDst.width * s2).toInt().coerceAtLeast(2)
                                    val h2 = (curDst.height * s2).toInt().coerceAtLeast(2)
                                    val smaller = Bitmap.createScaledBitmap(curDst, w2, h2, true)
                                    if (smaller !== curDst) {
                                        runCatching { curDst.recycle() }
                                        curDst = smaller
                                        dst = curDst
                                    }
                                    ok = encodeBmp(curDst, if (useWebp) 78 else 74)
                                }
                                runCatching { curDst.recycle() }
                                dst = null
                                if (!ok || baos.size() <= 0) throw IllegalStateException("Compress failed")

                                val b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
                                val mime = if (useWebp) "image/webp" else "image/jpeg"
                                val fileName = if (useWebp) "mathacademy-task.webp" else "mathacademy-task.jpg"

                                runOnUiThread {
                                    if (activityDestroyed || !geminiShotBusy || shotGen != geminiShotGen) return@runOnUiThread
                                    val chNow = geminiChannel
                                    if (chNow == null || !chNow.isConnected || geminiPopupSession != null || !geminiPanelOpen || !isGeminiAppUrl(geminiCurrentUrl)) {
                                        finishGemShot(false)
                                        return@runOnUiThread
                                    }
                                    // Reset watchdog for 3-stage attach inside gemini-gecko.js (20s hydration+attach budget)
                                    geminiShotWatchdog?.let { mainHandler.removeCallbacks(it) }
                                    val attachWatchdog = Runnable {
                                        if (geminiShotBusy && shotGen == geminiShotGen && !activityDestroyed) {
                                            geminiShotGen++
                                            geminiChannel?.post(JSONObject().put("type", "cancelAttach"))
                                            finishGemShot(false, "Не удалось прикрепить скриншот вовремя")
                                        }
                                    }
                                    geminiShotWatchdog = attachWatchdog
                                    mainHandler.postDelayed(attachWatchdog, 23_000L)

                                    val sent = chNow.post(
                                        JSONObject()
                                            .put("type", "attachImage")
                                            .put("reqId", shotGen)
                                            .put("b64", b64)
                                            .put("mime", mime)
                                            .put("fileName", fileName)
                                    )
                                    if (!sent) finishGemShot(false, "Не удалось передать скриншот в Gemini")
                                }
                            } catch (_: Throwable) {
                                runCatching { dst?.let { if (!it.isRecycled) it.recycle() } }
                                runCatching { if (!fullBmp.isRecycled) fullBmp.recycle() }
                                runOnUiThread {
                                    if (!activityDestroyed && geminiShotBusy && shotGen == geminiShotGen) {
                                        finishGemShot(false, "Ошибка подготовки скриншота")
                                    }
                                }
                            }
                        }
                        if (!submitted) {
                            runCatching { fullBmp.recycle() }
                            if (!activityDestroyed && geminiShotBusy && shotGen == geminiShotGen) finishGemShot(false)
                        }
                    },
                    { _ ->
                        if (geminiShotRestoreOverlays === restoreOverlaysOnce) {
                            geminiShotRestoreOverlays = null
                        }
                        restoreOverlaysOnce()
                        if (!activityDestroyed && geminiShotBusy && shotGen == geminiShotGen) {
                            finishGemShot(false, "Не удалось снять скриншот страницы")
                        }
                    }
                )
            }
        }

        geminiInkWaitRunnable?.let { mainHandler.removeCallbacks(it) }
        geminiInkWaitRunnable = null
        if (inkOverlay.hasPendingOrActiveStrokes()) {
            val waitDeadline = SystemClock.uptimeMillis() + 1_050L
            val poll = object : Runnable {
                override fun run() {
                    if (activityDestroyed || mainSessionClosed || shotGen != geminiShotGen || !geminiShotBusy) {
                        geminiInkWaitRunnable = null
                        return
                    }
                    if (!inkOverlay.hasPendingOrActiveStrokes() || SystemClock.uptimeMillis() >= waitDeadline) {
                        geminiInkWaitRunnable = null
                        startCropAndCapture()
                    } else {
                        mainHandler.postDelayed(this, 35L)
                    }
                }
            }
            geminiInkWaitRunnable = poll
            mainHandler.postDelayed(poll, 35L)
        } else {
            startCropAndCapture()
        }
    }

    private fun finishGemShot(ok: Boolean, hint: String? = null) {
        geminiShotWatchdog?.let { mainHandler.removeCallbacks(it) }
        geminiShotWatchdog = null
        geminiInkWaitRunnable?.let { mainHandler.removeCallbacks(it) }
        geminiInkWaitRunnable = null
        geminiShotBusy = false
        btnGemShot.alpha = 1f
        val p = chromePalette(prefs.darkMode)
        geminiShotFeedbackActive = true
        btnGemShot.setImageResource(if (ok) R.drawable.ic_check else R.drawable.ic_alert)
        btnGemShot.imageTintList = ColorStateList.valueOf(if (ok) p.dotOk else p.dotErr)
        if (!ok && !hint.isNullOrBlank() && !activityDestroyed) {
            Toast.makeText(this, hint, Toast.LENGTH_SHORT).show()
        }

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
            btnExitFullscreen.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
                if (btnExitFullscreen.visibility == View.VISIBLE) updateExitFullscreenGestureExclusion()
            }
            btnExitFullscreen.setOnTouchListener { v, ev ->
                when (ev.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        startRawX = ev.rawX
                        startRawY = ev.rawY
                        startTx = v.translationX
                        startTy = v.translationY
                        dragged = false
                        v.isPressed = true
                        v.parent?.requestDisallowInterceptTouchEvent(true)
                        true
                    }
                    MotionEvent.ACTION_MOVE -> {
                        val dx = ev.rawX - startRawX
                        val dy = ev.rawY - startRawY
                        if (!dragged && (dx * dx + dy * dy) > touchSlop * touchSlop) {
                            dragged = true
                            v.isPressed = false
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
                        v.isPressed = false
                        v.parent?.requestDisallowInterceptTouchEvent(false)
                        if (dragged) updateExitFullscreenGestureExclusion()
                        else v.performClick()
                        true
                    }
                    MotionEvent.ACTION_CANCEL -> {
                        v.isPressed = false
                        v.parent?.requestDisallowInterceptTouchEvent(false)
                        if (dragged) updateExitFullscreenGestureExclusion()
                        true
                    }
                    else -> false
                }
            }
        }

        btnBack.setOnClickListener {
            if (netErrorOverlay.visibility == View.VISIBLE && hasLiveUnderlyingPageForError()) {
                hideNetErrorOverlay()
                schedulePostNavigationSync()
                return@setOnClickListener
            }
            if (!mainSessionClosed && canGoBackState) {
                hideNetErrorOverlay()
                setMathPadVisible(false, false, false)
                inkHost.clearOverlayForRouteChange()
                mainSession.goBack()
                schedulePostNavigationSync()
            }
        }
        btnReload.setOnClickListener {
            cancelBootGate?.invoke()
            cancelPendingMainReopen()
            if (netErrorOverlay.visibility == View.VISIBLE) {
                mainErrorRetryAttempt = 0
                retryMainFrameNow()
                return@setOnClickListener
            }
            inkHost.resetForNavigation(clearOverlay = false)
            val recovery = manualRecoveryUrl
            if (mainSessionClosed || recovery != null || !mainSession.isOpen) {
                val targetUrl = recovery ?: mainFrameUrl ?: Prefs.HOME_URL
                manualRecoveryUrl = null
                pendingDeferredReloadUrl = null
                rendererCrashCount = 0
                reopenMainSession(targetUrl, restoreSavedState = recovery == null)
            } else if (mainFrameUrl.isNullOrBlank()) {
                val targetUrl = prefs.lastUrl.takeIf { isSupportedUrl(it) } ?: Prefs.HOME_URL
                mainFrameUrl = targetUrl
                mainSession.loadUri(targetUrl)
            } else {
                mainSession.reload()
            }
        }
        btnHome.setOnClickListener {
            cancelBootGate?.invoke()
            cancelPendingMainReopen()
            hideNetErrorOverlay()
            manualRecoveryUrl = null
            pendingDeferredReloadUrl = null
            rendererCrashCount = 0
            stripeCheckoutFlow = false
            stripeCheckoutStartedAtMs = 0L
            inkHost.resetForNavigation()
            if (mainSessionClosed || !mainSession.isOpen) {
                reopenMainSession(Prefs.HOME_URL, restoreSavedState = false)
            } else {
                mainSession.loadUri(Prefs.HOME_URL)
            }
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
        btnNetErrorRetry.setOnClickListener {
            mainErrorRetryAttempt = 0
            retryMainFrameNow()
        }
        btnNetErrorBack.setOnClickListener {
            val liveUnderlying = hasLiveUnderlyingPageForError()
            hideNetErrorOverlay()
            if (liveUnderlying) {
                schedulePostNavigationSync()
            } else if (!mainSessionClosed && canGoBackState) {
                setMathPadVisible(false, false, false)
                inkHost.clearOverlayForRouteChange()
                mainSession.goBack()
                schedulePostNavigationSync()
            } else if (mainSessionClosed || !mainSession.isOpen) {
                manualRecoveryUrl = null
                rendererCrashCount = 0
                reopenMainSession(Prefs.HOME_URL, restoreSavedState = false)
            } else {
                mainSession.loadUri(Prefs.HOME_URL)
            }
        }
        btnGemini.setOnClickListener { toggleGeminiPanel() }
        btnScale.setOnClickListener { showScalePopup() }
        btnTranslate.setOnClickListener {
            // Open diagnostics for non-retryable or hidden-title errors; otherwise 1-tap instant retry
            if (translateEnabled && lastError.isNotBlank()) {
                if (!isRetryableLastError(lastError) || tvTitle.visibility != View.VISIBLE) {
                    showErrorDialog()
                    return@setOnClickListener
                }
                lastError = ""
                updateTranslateButton()
                if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
                    dispatchToPage(JSONObject().put("type", "retry"))
                }
                return@setOnClickListener
            }
            if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
                dispatchToPage(JSONObject().put("type", "toggle"))
            } else {
                translateEnabled = !translateEnabled
                prefs.autoTranslate = translateEnabled
                updateTranslateButton()
            }
        }
        btnTranslate.setOnLongClickListener {
            if (translateEnabled && lastError.isNotBlank()) {
                showErrorDialog()
                true
            } else {
                false
            }
        }
        btnDark.setOnClickListener {
            val next = !prefs.darkMode
            prefs.darkMode = next
            applyChromeTheme(next)
            if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
                mainChannel.post(
                    JSONObject()
                        .put("kind", "cmd")
                        .put("cmd", "setTheme")
                        .put("theme", prefs.currentThemeName())
                )
            }
        }
        btnFullscreen.setOnClickListener {
            val next = !prefs.immersiveMode
            prefs.immersiveMode = next
            applyImmersiveMode(next)
        }
        btnExitFullscreen.setOnClickListener {
            if (domFullScreen && !mainSessionClosed && mainSession.isOpen) {
                mainSession.exitFullScreen()
            }
            domFullScreen = false
            restoreGeminiAfterFullScreen()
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
        val mini = dpW < 320f
        val ultraNarrow = dpW < 360f
        val narrow = dpW < 476f
        val showTitle = dpW >= 500f
        val compact = dpW < 580f
        topBarUltraNarrow = ultraNarrow

        tvGeminiLabel.visibility = if (dpW < 660f) View.GONE else View.VISIBLE
        tvNetLabel.visibility = if (dpW < 580f) View.GONE else View.VISIBLE
        // Keep INVISIBLE (not GONE) so tvTitle's layout_weight=1 spacer preserves left/right anchoring!
        tvTitle.visibility = if (showTitle) View.VISIBLE else View.INVISIBLE
        val titlePad = if (!showTitle) 0 else ((if (dpW < 600f) 6 else 12) * d).toInt()
        if (tvTitle.paddingStart != titlePad || tvTitle.paddingEnd != titlePad) {
            tvTitle.setPaddingRelative(titlePad, 0, titlePad, 0)
        }

        btnScale.visibility = if (ultraNarrow) View.GONE else View.VISIBLE
        btnHome.visibility = if (narrow) View.GONE else View.VISIBLE
        navSep2.visibility = if (narrow) View.GONE else View.VISIBLE
        btnFullscreen.visibility = if (narrow) View.GONE else View.VISIBLE
        topBarSep.visibility = if (!showTitle) View.GONE else View.VISIBLE

        val barPad = ((if (mini) 3 else if (narrow) 5 else if (compact) 8 else 10) * d).toInt()
        topBar.setPadding(barPad, 0, barPad, 0)

        val iconW = ((if (ultraNarrow) 34 else if (narrow) 36 else 40) * d).toInt()
        for (ib in listOf(btnBack, btnReload, btnHome, btnDark, btnFullscreen, btnSettings)) {
            val lp = ib.layoutParams
            if (lp != null && lp.width != iconW) {
                lp.width = iconW
                ib.layoutParams = lp
            }
        }
        val utilGap = ((if (mini) 0 else 2) * d).toInt()
        (btnDark.layoutParams as? ViewGroup.MarginLayoutParams)?.let {
            if (it.marginEnd != utilGap) { it.marginEnd = utilGap; btnDark.layoutParams = it }
        }

        val chipGap = ((if (mini) 2 else if (narrow) 4 else 6) * d).toInt()
        (btnNetStatus.layoutParams as? ViewGroup.MarginLayoutParams)?.let {
            if (it.marginEnd != chipGap) { it.marginEnd = chipGap; btnNetStatus.layoutParams = it }
        }
        (btnGemini.layoutParams as? ViewGroup.MarginLayoutParams)?.let {
            if (it.marginEnd != chipGap) { it.marginEnd = chipGap; btnGemini.layoutParams = it }
        }
        (btnScale.layoutParams as? ViewGroup.MarginLayoutParams)?.let {
            if (it.marginEnd != chipGap) { it.marginEnd = chipGap; btnScale.layoutParams = it }
        }
        val transEnd = if (!showTitle) chipGap else 0
        (btnTranslate.layoutParams as? ViewGroup.MarginLayoutParams)?.let {
            if (it.marginEnd != transEnd) { it.marginEnd = transEnd; btnTranslate.layoutParams = it }
        }

        val chipPad = ((if (mini) 4 else if (narrow) 6 else if (compact) 7 else 9) * d).toInt()
        btnNetStatus.setPadding(chipPad, 0, chipPad, 0)
        btnNetStatus.minimumWidth = if (tvNetLabel.visibility == View.GONE) ((if (mini) 28 else 34) * d).toInt() else 0
        btnGemini.setPadding(chipPad, 0, chipPad, 0)
        btnGemini.minimumWidth = if (tvGeminiLabel.visibility == View.GONE) ((if (mini) 32 else 36) * d).toInt() else 0
        btnScale.setPadding(chipPad, 0, chipPad, 0)
        val scaleMinW = ((if (narrow) 42 else 46) * d).toInt()
        btnScale.minWidth = scaleMinW
        btnScale.minimumWidth = scaleMinW
        btnTranslate.setPadding(chipPad, 0, chipPad, 0)
        btnTranslate.minimumWidth = ((if (mini) 34 else if (narrow) 42 else 48) * d).toInt()
        updateNetworkStatusIndicator()
        updateTranslateButton()
    }

    private fun showErrorDialog() {
        if (isFinishing || isDestroyed || activityDestroyed || window?.decorView?.windowToken == null) return
        if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) sendMathAction("blur", "")
        if (mathPadVisible) setMathPadVisible(false, false, false)
        runCatching { activeDialog?.dismiss() }
        val themeRes = if (prefs.darkMode) R.style.Theme_MathAcademy_Dialog_Alert_Dark else R.style.Theme_MathAcademy_Dialog_Alert_Light
        val dlg = AlertDialog.Builder(ContextThemeWrapper(this, themeRes))
            .setTitle("Ошибка перевода")
            .setMessage(lastError)
            .setPositiveButton("Повторить перевод") { _, _ ->
                lastError = ""
                updateTranslateButton()
                if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
                    dispatchToPage(JSONObject().put("type", "retry"))
                }
            }
            .setNeutralButton("Настройки") { _, _ -> showSettingsDialog() }
            .setNegativeButton("Отключить перевод") { _, _ ->
                lastError = ""
                if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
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
        runCatching {
            dlg.show()
            styleAlertDialog(dlg)
        }.onFailure { if (activeDialog === dlg) activeDialog = null }
    }

    private fun applyImmersiveMode(immersive: Boolean) {
        topBar.visibility = if (immersive) View.GONE else View.VISIBLE
        divider.visibility = if (immersive) View.GONE else View.VISIBLE
        btnExitFullscreen.visibility = if (immersive) View.VISIBLE else View.GONE

        val ctrl = WindowInsetsControllerCompat(window, window.decorView)
        ctrl.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (immersive && !isInMultiWindowMode) {
            ctrl.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            ctrl.show(WindowInsetsCompat.Type.systemBars())
        }
        ViewCompat.requestApplyInsets(rootLayout)
        if (immersive) {
            val vto = btnExitFullscreen.viewTreeObserver
            if (vto.isAlive) {
                vto.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
                    override fun onPreDraw(): Boolean {
                        if (btnExitFullscreen.viewTreeObserver.isAlive) {
                            btnExitFullscreen.viewTreeObserver.removeOnPreDrawListener(this)
                        }
                        if (!activityDestroyed) clampExitFullscreenTranslation()
                        return true
                    }
                })
            }
            btnExitFullscreen.post { if (!activityDestroyed) clampExitFullscreenTranslation() }
        }
        updateNetErrorCardWidth()
    }

    private fun updateExitFullscreenGestureExclusion() {
        val w = btnExitFullscreen.width
        val h = btnExitFullscreen.height
        if (w > 0 && h > 0) {
            ViewCompat.setSystemGestureExclusionRects(btnExitFullscreen, listOf(Rect(0, 0, w, h)))
        }
    }

    private fun clampExitFullscreenTranslation() {
        val cw = canvasContainer.width.toFloat()
        val ch = canvasContainer.height.toFloat()
        if (cw <= 0f || ch <= 0f || btnExitFullscreen.width <= 0 || btnExitFullscreen.height <= 0) return
        val m = 4f * resources.displayMetrics.density
        val minTx = -(btnExitFullscreen.left - m)
        val maxTx = (cw - btnExitFullscreen.right - m).coerceAtLeast(minTx)
        val minTy = -(btnExitFullscreen.top - m)
        val maxTy = (ch - btnExitFullscreen.bottom - m).coerceAtLeast(minTy)
        btnExitFullscreen.translationX = btnExitFullscreen.translationX.coerceIn(minTx, maxTx)
        btnExitFullscreen.translationY = btnExitFullscreen.translationY.coerceIn(minTy, maxTy)
        updateExitFullscreenGestureExclusion()
    }

    private fun updateNetErrorCardWidth() {
        val d = resources.displayMetrics.density
        val cw = canvasContainer.width.takeIf { it > 0 } ?: currentWindowWidthPx()
        val compact = cw < (300 * d).toInt()
        val overlayPad = ((if (compact) 12 else 24) * d).toInt()
        if (netErrorOverlay.paddingLeft != overlayPad || netErrorOverlay.paddingTop != overlayPad) {
            netErrorOverlay.setPadding(overlayPad, overlayPad, overlayPad, overlayPad)
        }
        val cardPad = ((if (compact) 14 else 22) * d).toInt()
        if (netErrorCard.paddingLeft != cardPad || netErrorCard.paddingTop != cardPad) {
            netErrorCard.setPadding(cardPad, cardPad, cardPad, cardPad)
        }
        val btnBackPad = ((if (compact) 12 else 16) * d).toInt()
        val btnRetryPad = ((if (compact) 12 else 18) * d).toInt()
        btnNetErrorBack.setPadding(btnBackPad, 0, btnBackPad, 0)
        btnNetErrorRetry.setPadding(btnRetryPad, 0, btnRetryPad, 0)
        btnNetErrorBack.maxLines = 1
        btnNetErrorRetry.maxLines = 1
        val targetOrient = if (compact) LinearLayout.VERTICAL else LinearLayout.HORIZONTAL
        if (netErrorBtnRow.orientation != targetOrient) {
            netErrorBtnRow.orientation = targetOrient
            (netErrorBtnRow.layoutParams as? LinearLayout.LayoutParams)?.let { rlp ->
                rlp.width = if (compact) ViewGroup.LayoutParams.MATCH_PARENT else ViewGroup.LayoutParams.WRAP_CONTENT
                netErrorBtnRow.layoutParams = rlp
            }
            (btnNetErrorBack.layoutParams as? LinearLayout.LayoutParams)?.let { blp ->
                blp.width = if (compact) ViewGroup.LayoutParams.MATCH_PARENT else ViewGroup.LayoutParams.WRAP_CONTENT
                blp.marginEnd = if (compact) 0 else (10 * d).toInt()
                blp.bottomMargin = if (compact) (8 * d).toInt() else 0
                btnNetErrorBack.layoutParams = blp
            }
            (btnNetErrorRetry.layoutParams as? LinearLayout.LayoutParams)?.let { rlp ->
                rlp.width = if (compact) ViewGroup.LayoutParams.MATCH_PARENT else ViewGroup.LayoutParams.WRAP_CONTENT
                btnNetErrorRetry.layoutParams = rlp
            }
        }
        (netErrorCard.layoutParams as? FrameLayout.LayoutParams)?.let { lp ->
            val maxCardW = (360 * d).toInt()
            val availW = (cw - overlayPad * 2).coerceAtLeast((180 * d).toInt())
            val targetW = minOf(maxCardW, availW)
            if (lp.width != targetW) {
                lp.width = targetW
                netErrorCard.layoutParams = lp
            }
        }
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
                bg = Color.parseColor("#1A1A1A"),
                surface = Color.parseColor("#222225"),
                surfaceAlt = Color.parseColor("#2A2A2E"),
                border = Color.parseColor("#333338"),
                borderStrong = Color.parseColor("#45454C"),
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
                bg = Color.parseColor("#FAFAFA"),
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

    private fun makeInsetRippleBox(
        fill: Int,
        stroke: Int,
        radiusDp: Float,
        rippleColor: Int,
        insetVerticalDp: Float = 4f
    ): InsetDrawable {
        val iv = (insetVerticalDp * resources.displayMetrics.density + 0.5f).toInt()
        return InsetDrawable(makeRippleBox(fill, stroke, radiusDp, rippleColor), 0, iv, 0, iv)
    }

    private fun applyChromeTheme(dark: Boolean) {
        runCatching {
            val mode = if (dark) AppCompatDelegate.MODE_NIGHT_YES else AppCompatDelegate.MODE_NIGHT_NO
            if (AppCompatDelegate.getDefaultNightMode() != mode) {
                AppCompatDelegate.setDefaultNightMode(mode)
            }
        }
        runCatching { scalePopup?.dismiss() }
        scalePopup = null
        val p = chromePalette(dark)
        val iconTint = ColorStateList.valueOf(p.icon)

        rootLayout.setBackgroundColor(p.bg)
        topBar.setBackgroundColor(p.bg)
        canvasContainer.setBackgroundColor(p.bg)
        divider.setBackgroundColor(p.border)
        if (::geckoView.isInitialized) {
            geckoView.setBackgroundColor(p.bg)
        }
        if (::geckoRuntime.isInitialized) {
            geckoRuntime.settings.setPreferredColorScheme(
                if (dark) GeckoRuntimeSettings.COLOR_SCHEME_DARK else GeckoRuntimeSettings.COLOR_SCHEME_LIGHT
            )
        }
        if (::mainSession.isInitialized && !mainSessionClosed && mainSession.isOpen) {
            mainSession.compositorController.setClearColor(p.bg)
        }
        progressBar.progressTintList = ColorStateList.valueOf(p.accent)

        navCluster.background = makeBorderedBox(p.surface, p.border, 8f)
        navSep1.setBackgroundColor(p.border)
        navSep2.setBackgroundColor(p.border)
        btnBack.imageTintList = iconTint
        btnReload.imageTintList = iconTint
        btnHome.imageTintList = iconTint
        updateBackButton(!mainSessionClosed && canGoBackState)

        btnScale.background = makeInsetRippleBox(p.surface, p.border, 8f, p.ripple)
        btnScale.setTextColor(p.fg)
        btnTranslate.background = makeInsetRippleBox(p.surface, p.border, 8f, p.ripple)
        tvTranslateLabel.setTextColor(p.fg)
        btnNetStatus.background = makeInsetRippleBox(p.surface, p.border, 8f, p.ripple)
        tvNetLabel.setTextColor(p.fg)
        topBarSep.setBackgroundColor(p.border)

        netErrorOverlay.setBackgroundColor(p.bg)
        netErrorCard.background = makeBorderedBox(p.surface, p.borderStrong, 14f)
        updateNetErrorCardWidth()
        tvNetErrorTitle.setTextColor(p.fg)
        tvNetErrorDetail.setTextColor(p.fgMuted)
        btnNetErrorBack.background = makeRippleBox(p.surfaceAlt, p.border, 8f, p.ripple)
        btnNetErrorBack.setTextColor(p.fg)
        btnNetErrorRetry.background = makeRippleBox(p.chipActiveBg, p.chipActiveBg, 8f, p.chipActiveRipple)
        btnNetErrorRetry.setTextColor(p.chipActiveFg)

        updateNetworkStatusIndicator()

        btnDark.setImageResource(if (dark) R.drawable.ic_sun else R.drawable.ic_moon)
        btnDark.contentDescription = if (dark) "Включить светлую тему" else "Включить тёмную тему"
        btnDark.imageTintList = iconTint
        btnFullscreen.imageTintList = iconTint
        btnSettings.imageTintList = iconTint

        btnExitFullscreen.background = makeRippleBox(p.surface, p.borderStrong, 12f, p.ripple)
        btnExitFullscreen.imageTintList = iconTint

        updateGeminiToggleStyle()
        updateTranslateButton()

        geminiPanel.background = makeBorderedBox(p.surface, p.borderStrong, 14f)
        geminiPanel.elevation = (if (dark) 18f else 10f) * resources.displayMetrics.density
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            geminiPanel.outlineSpotShadowColor = if (dark) Color.BLACK else Color.parseColor("#33000000")
            geminiPanel.outlineAmbientShadowColor = if (dark) Color.BLACK else Color.parseColor("#18000000")
        }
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
        geminiWebViewContainer.setBackgroundColor(p.surface)
        geminiView?.setBackgroundColor(p.surface)
        geminiSession?.takeIf { it.isOpen }?.compositorController?.setClearColor(p.surface)
        geminiPopupView?.setBackgroundColor(p.surface)
        geminiPopupSession?.takeIf { it.isOpen }?.compositorController?.setClearColor(p.surface)
        geminiPopupBar?.setBackgroundColor(p.surfaceAlt)
        geminiPopupBarTitle?.setTextColor(p.fg)
        geminiPopupBarBack?.imageTintList = iconTint
        geminiPopupBarReload?.imageTintList = iconTint
        geminiPopupBarClose?.imageTintList = iconTint
        geminiErrorBanner?.background = makeBorderedBox(p.surfaceAlt, p.borderStrong, 10f)
        geminiErrorBannerText?.setTextColor(p.fg)
        geminiErrorBannerRetry?.background = makeRippleBox(p.chipActiveBg, p.chipActiveBg, 7f, p.chipActiveRipple)
        geminiErrorBannerRetry?.setTextColor(p.chipActiveFg)
        geminiErrorBannerClose?.imageTintList = iconTint
        geminiResizeHandle?.invalidate()

        mathPadContainer.setBackgroundColor(if (dark) p.surface else p.surfaceAlt)
        mathPadDivider.setBackgroundColor(p.border)
        if (mathPadBuilt) rebuildMathPadKeys()

        window.setBackgroundDrawable(ColorDrawable(p.bg))
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }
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
            btnGemini.background = makeInsetRippleBox(p.chipActiveBg, p.chipActiveBg, 8f, p.chipActiveRipple)
            ivGeminiIcon.imageTintList = ColorStateList.valueOf(p.chipActiveFg)
            tvGeminiLabel.setTextColor(p.chipActiveFg)
        } else {
            btnGemini.background = makeInsetRippleBox(p.surface, p.border, 8f, p.ripple)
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
        val compactLabel = (topBar.width.takeIf { it > 0 } ?: lastTopBarW.takeIf { it > 0 } ?: currentWindowWidthPx()) /
            resources.displayMetrics.density.coerceAtLeast(1f) < 500f
        tvTranslateLabel.text = when {
            !translateEnabled -> "EN"
            showErr -> "RU!"
            inFlightCount > 0 && !compactLabel -> "RU·$inFlightCount"
            else -> "RU"
        }
        btnTranslate.contentDescription = when {
            !translateEnabled -> "Перевод выключен (EN)"
            showErr -> "Ошибка перевода: $lastError"
            inFlightCount > 0 -> "Перевод в процессе ($inFlightCount)"
            else -> "Перевод включён (RU)"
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
            tvTitle.text = pageTitle?.takeIf { it.isNotBlank() } ?: "MathAcademy"
        }
    }

    private fun schedulePostNavigationSync() {
        if (!mainSessionClosed && isMainPortSenderUrl(mainFrameUrl)) {
            inkChannel.post(JSONObject().put("op", "syncNative"))
        }
        mainHandler.postDelayed({
            if (activityDestroyed || mainSessionClosed) return@postDelayed
            updateBackButton(canGoBackState)
            val u = mainFrameUrl
            val portEligible = isMainPortSenderUrl(u)
            inkHost.inkEnabledForPage = portEligible
            if (portEligible) {
                applyPageScale(prefs.pageScale)
                inkChannel.post(JSONObject().put("op", "syncNative"))
            }
        }, 320L)
    }

    private fun webViewDpWidth(): Float {
        val px = (if (::geckoView.isInitialized) geckoView.width else 0).takeIf { it > 0 }
            ?: cachedWebViewWidthPx.takeIf { it > 0 }
            ?: currentWindowWidthPx()
        val density = resources.displayMetrics.density.coerceAtLeast(1f)
        return px / density
    }

    private fun applyPageScale(scalePercent: Int) {
        val clamped = scalePercent.coerceIn(55, 140)
        btnScale.text = "$clamped%"
        if (mainSessionClosed) return
        val dpW = webViewDpWidth()
        val curGen = pageNavGen.get()
        val scaleChanged = curGen == lastScaleNavGen &&
            (clamped != lastScalePct || kotlin.math.abs(dpW - lastScaleDpW) >= 1f)
        lastScaleNavGen = curGen
        lastScalePct = clamped
        lastScaleDpW = dpW
        if (scaleChanged && ::inkHost.isInitialized) inkHost.onPageScaleChanging()
        mainChannel.post(
            JSONObject()
                .put("kind", "cmd")
                .put("cmd", "setScale")
                .put("scale", clamped)
                .put("dpW", dpW.toDouble())
        )
    }

    private fun applyTextZoom(zoomPercent: Int) {
        val clamped = zoomPercent.coerceIn(70, 160)
        if (mainSessionClosed) return
        if (::inkHost.isInitialized) inkHost.onPageScaleChanging()
        mainChannel.post(
            JSONObject()
                .put("kind", "cmd")
                .put("cmd", "setTextZoom")
                .put("pct", clamped)
        )
    }

    @SuppressLint("RtlHardcoded")
    private fun showScalePopup() {
        if (isFinishing || isDestroyed || activityDestroyed || window?.decorView?.windowToken == null) return
        if (SystemClock.uptimeMillis() - scalePopupDismissedAtMs < 250L) return
        if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) sendMathAction("blur", "")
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
        val rootW = rootLayout.width.takeIf { it > 0 } ?: currentWindowWidthPx()
        val availW = (rootW - rootLayout.paddingLeft - rootLayout.paddingRight).coerceAtLeast(dp(180))
        val popupW = minOf(dp(296), (availW - dp(16)).coerceAtLeast(dp(180)))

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
            text = "95%"
            setTextColor(p.accent)
            textSize = 12f
            fontFeatureSettings = "tnum"
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            gravity = Gravity.CENTER
            minHeight = dp(36)
            setBackgroundResource(R.drawable.bg_chrome_icon_btn)
            setPadding(dp(10), dp(6), dp(10), dp(6))
            contentDescription = "Сбросить масштаб на 95%"
        }
        headerRow.addView(tvTitleLbl)
        headerRow.addView(tvVal)
        headerRow.addView(btnReset)

        val ctrlRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(6), 0, 0)
        }
        val btnMinus = ImageButton(this).apply {
            setImageResource(R.drawable.ic_minus)
            imageTintList = ColorStateList.valueOf(p.fg)
            setBackgroundResource(R.drawable.bg_chrome_icon_btn)
            scaleType = ImageView.ScaleType.CENTER
            contentDescription = "Уменьшить"
            layoutParams = LinearLayout.LayoutParams(dp(40), dp(40))
        }
        val sb = SeekBar(this).apply {
            max = 17
            progress = ((prefs.pageScale - 55) / 5).coerceIn(0, 17)
            progressDrawable = ContextCompat.getDrawable(this@MainActivity, R.drawable.bg_seekbar_track)
            thumb = ContextCompat.getDrawable(this@MainActivity, R.drawable.bg_seekbar_thumb)
            thumbOffset = dp(8)
            splitTrack = false
            thumbTintList = ColorStateList.valueOf(p.fg)
            progressTintList = ColorStateList.valueOf(p.accent)
            progressBackgroundTintList = ColorStateList.valueOf(p.trackBg)
            setPadding(dp(10), 0, dp(10), 0)
            layoutParams = LinearLayout.LayoutParams(0, dp(40), 1f)
        }
        val btnPlus = ImageButton(this).apply {
            setImageResource(R.drawable.ic_plus)
            imageTintList = ColorStateList.valueOf(p.fg)
            setBackgroundResource(R.drawable.bg_chrome_icon_btn)
            scaleType = ImageView.ScaleType.CENTER
            contentDescription = "Увеличить"
            layoutParams = LinearLayout.LayoutParams(dp(40), dp(40))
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
        btnReset.setOnClickListener { setLiveScale(95) }

        ctrlRow.addView(btnMinus)
        ctrlRow.addView(sb)
        ctrlRow.addView(btnPlus)

        container.addView(headerRow)
        container.addView(ctrlRow)

        val popup = PopupWindow(container, popupW, ViewGroup.LayoutParams.WRAP_CONTENT, true).apply {
            setBackgroundDrawable(makeBorderedBox(p.surface, p.borderStrong, 12f))
            isOutsideTouchable = true
            elevation = dp(14).toFloat()
        }
        popup.setOnDismissListener {
            scalePopupDismissedAtMs = SystemClock.uptimeMillis()
            if (scalePopup === popup) scalePopup = null
        }
        scalePopup = popup

        // Position explicitly in window coordinates across all APIs (accurate in split-screen & freeform windows)
        val anchorLoc = IntArray(2)
        val rootLoc = IntArray(2)
        btnScale.getLocationInWindow(anchorLoc)
        rootLayout.getLocationInWindow(rootLoc)
        val minLeft = rootLoc[0] + rootLayout.paddingLeft + dp(8)
        val maxLeft = (rootLoc[0] + rootW - rootLayout.paddingRight - popupW - dp(8)).coerceAtLeast(minLeft)
        val idealLeft = anchorLoc[0] + btnScale.width / 2 - popupW / 2
        val clampedLeft = idealLeft.coerceIn(minLeft, maxLeft)
        val topY = anchorLoc[1] + btnScale.height + dp(6)
        runCatching { popup.showAtLocation(rootLayout, Gravity.TOP or Gravity.LEFT, clampedLeft, topY) }
            .onFailure { if (scalePopup === popup) scalePopup = null }
    }

    private fun dispatchToPage(msg: JSONObject) {
        if (mainSessionClosed) return
        mainChannel.sendRequest(
            JSONObject()
                .put("kind", "cmd")
                .put("cmd", "dispatch")
                .put("msg", msg),
            idField = "cid",
            timeoutMs = 1500L
        ) { resp ->
            if (!activityDestroyed && resp != null) {
                resp.optJSONObject("data")?.let { applyPageState(it) }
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

    private fun pluralRu(count: Int, one: String, few: String, many: String): String {
        val n = kotlin.math.abs(count) % 100
        val n1 = n % 10
        return when {
            n in 11..19 -> many
            n1 == 1 -> one
            n1 in 2..4 -> few
            else -> many
        }
    }

    @SuppressLint("InflateParams")
    private fun showSettingsDialog() {
        if (isFinishing || isDestroyed || activityDestroyed || window?.decorView?.windowToken == null) return
        dismissAllSelectionActionModes()
        if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) sendMathAction("blur", "")
        if (mathPadVisible) setMathPadVisible(false, false, false)
        runCatching { activeDialog?.dismiss() }
        val dark = prefs.darkMode
        val p = chromePalette(dark)
        val themeRes = if (dark) R.style.Theme_MathAcademy_Dialog_Sheet_Dark else R.style.Theme_MathAcademy_Dialog_Sheet_Light
        val themedCtx = ContextThemeWrapper(this, themeRes)
        val view = LayoutInflater.from(themedCtx).inflate(R.layout.dialog_settings, null)

        val root = view.findViewById<View>(R.id.settingsRoot)
        val settingsHeader = view.findViewById<View>(R.id.settingsHeader)
        val settingsFooter = view.findViewById<View>(R.id.settingsFooter)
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
        val tDivDark = view.findViewById<View>(R.id.toggleDivDark)
        val tDiv1 = view.findViewById<View>(R.id.toggleDiv1)
        val tDiv2 = view.findViewById<View>(R.id.toggleDiv2)
        val tDiv3 = view.findViewById<View>(R.id.toggleDiv3)
        val tDiv4 = view.findViewById<View>(R.id.toggleDiv4)

        val cbAuto = view.findViewById<SwitchCompat>(R.id.cbAutoTranslate)
        val cbDark = view.findViewById<SwitchCompat>(R.id.cbDarkTheme)
        val cbWinter = view.findViewById<SwitchCompat>(R.id.cbWinterTheme)
        val cbFrontBuffer = view.findViewById<SwitchCompat>(R.id.cbFrontBufferInk)
        val tvFrontBufferNote = view.findViewById<TextView>(R.id.tvFrontBufferNote)
        val cbStylusOnly = view.findViewById<SwitchCompat>(R.id.cbStylusOnly)
        val cbLowNet = view.findViewById<SwitchCompat>(R.id.cbLowNetworkMode)
        val tvPageScale = view.findViewById<TextView>(R.id.tvPageScaleLabel)
        val btnResetPageScale = view.findViewById<TextView>(R.id.btnResetPageScale)
        val sbPageScale = view.findViewById<SeekBar>(R.id.sbPageScale)
        val tvZoom = view.findViewById<TextView>(R.id.tvZoomLabel)
        val btnResetZoom = view.findViewById<TextView>(R.id.btnResetZoom)
        val sbZoom = view.findViewById<SeekBar>(R.id.sbZoom)
        val lblDsKey = view.findViewById<TextView>(R.id.lblDsKey)
        val etDsKey = view.findViewById<EditText>(R.id.etDeepseekKey)
        val btnToggleKeyVis = view.findViewById<ImageButton>(R.id.btnToggleKeyVisibility)
        val tvKeyError = view.findViewById<TextView>(R.id.tvKeyError)
        val lblDsModel = view.findViewById<TextView>(R.id.lblDsModel)
        val etDsModel = view.findViewById<EditText>(R.id.etDeepseekModel)
        val tvModelError = view.findViewById<TextView>(R.id.tvModelError)
        val cacheRow = view.findViewById<LinearLayout>(R.id.cacheRow)
        val tvCache = view.findViewById<TextView>(R.id.tvCacheCount)
        val btnClear = view.findViewById<TextView>(R.id.btnClearCache)
        val tvAppVersion = view.findViewById<TextView>(R.id.tvAppVersion)
        val btnCancel = view.findViewById<TextView>(R.id.btnSettingsCancel)
        val btnSave = view.findViewById<TextView>(R.id.btnSettingsSave)

        root.background = makeBorderedBox(p.surface, p.borderStrong, 16f)
        tvTitleDlg.setTextColor(p.fg)
        btnClose.imageTintList = ColorStateList.valueOf(p.icon)
        headerDiv.setBackgroundColor(p.border)
        footerDiv.setBackgroundColor(p.border)
        tDivDark.setBackgroundColor(p.border)
        tDiv1.setBackgroundColor(p.border)
        tDiv2.setBackgroundColor(p.border)
        tDiv3.setBackgroundColor(p.border)
        tDiv4.setBackgroundColor(p.border)

        listOf(lblGeneral, lblScale, lblApi, lblDsKey, lblDsModel, tvCache, tvFrontBufferNote, tvAppVersion)
            .forEach { it.setTextColor(p.fgMuted) }
        listOf(cardToggles, cardScale, cardApi).forEach { it.background = makeBorderedBox(p.surfaceAlt, p.border, 12f) }
        listOf(btnResetPageScale, btnResetZoom).forEach { it.setTextColor(p.accent) }
        btnToggleKeyVis.imageTintList = ColorStateList.valueOf(p.fgMuted)
        tvKeyError.setTextColor(p.dotErr)
        tvModelError.setTextColor(p.dotErr)
        tvAppVersion.text = "v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})"

        fun makeSwitchThumbDrawable(): StateListDrawable {
            val d = resources.displayMetrics.density
            val sz = (22 * d + 0.5f).toInt()
            val inset = (2 * d + 0.5f).toInt()
            val lightStrokePx = if (!dark) (0.75f * d).toInt().coerceAtLeast(1) else 0
            val lightStrokeColor = Color.parseColor("#24000000")
            fun ovalLayer(color: Int, addBorder: Boolean): LayerDrawable {
                val oval = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(color)
                    setSize(sz - inset * 2, sz - inset * 2)
                    if (addBorder && lightStrokePx > 0) setStroke(lightStrokePx, lightStrokeColor)
                }
                return LayerDrawable(arrayOf(oval)).apply {
                    setLayerInset(0, inset, inset, inset, inset)
                }
            }
            val checkedThumbColor = if (dark && prefs.winterMode) p.chipActiveFg else Color.WHITE
            return StateListDrawable().apply {
                addState(intArrayOf(android.R.attr.state_checked), ovalLayer(checkedThumbColor, addBorder = false))
                addState(intArrayOf(), ovalLayer(p.switchOffThumb, addBorder = true))
            }
        }
        val trackTint = ColorStateList(
            arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()),
            intArrayOf(p.accent, p.trackBg)
        )
        listOf(cbAuto, cbDark, cbWinter, cbFrontBuffer, cbStylusOnly, cbLowNet).forEach { sw ->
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
        cbDark.isChecked = prefs.darkMode
        cbWinter.isChecked = prefs.winterMode
        cbFrontBuffer.isChecked = prefs.frontBufferInk
        cbStylusOnly.isChecked = prefs.stylusOnlyMode
        cbLowNet.isChecked = prefs.lowNetworkMode

        fun updateWinterLabel(isDark: Boolean) {
            cbWinter.text = if (isDark) "Монохромная тема (T3 OLED)" else "Монохромная тема (T3 Светлая)"
        }
        updateWinterLabel(cbDark.isChecked)
        cbDark.setOnCheckedChangeListener { _, isChecked -> updateWinterLabel(isChecked) }

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            tvFrontBufferNote.visibility = View.VISIBLE
        }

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
        btnResetPageScale.setOnClickListener {
            sbPageScale.progress = ((95 - 55) / 5).coerceIn(0, 17)
            tvPageScale.text = "Масштаб интерфейса: 95%"
            applyPageScale(95)
        }

        val curZoom = prefs.textZoom
        sbZoom.progress = ((curZoom - 70) / 5).coerceIn(0, 18)
        tvZoom.text = "Масштаб текста: $curZoom%"
        sbZoom.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) {
                val z = 70 + progress * 5
                tvZoom.text = "Масштаб текста: $z%"
                if (fromUser && !mainSessionClosed) applyTextZoom(z)
            }
            override fun onStartTrackingTouch(seekBar: SeekBar?) = Unit
            override fun onStopTrackingTouch(seekBar: SeekBar?) = Unit
        })
        btnResetZoom.setOnClickListener {
            sbZoom.progress = ((100 - 70) / 5).coerceIn(0, 18)
            tvZoom.text = "Масштаб текста: 100%"
            if (!mainSessionClosed) applyTextZoom(100)
        }

        if (prefs.hasCustomGeminiKey()) etDsKey.setText(prefs.geminiKey)
        etDsKey.hint = if (prefs.hasBuiltInGeminiKey()) {
            "Встроенный ключ активен (оставьте пустым)"
        } else {
            "Введите ключ Gemini API"
        }

        var keyVisible = false
        var settingsDialogRef: AppCompatDialog? = null
        btnToggleKeyVis.setOnClickListener {
            keyVisible = !keyVisible
            val selStart = etDsKey.selectionStart
            val selEnd = etDsKey.selectionEnd
            val tf = etDsKey.typeface
            etDsKey.inputType = if (keyVisible) {
                InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            } else {
                InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            }
            etDsKey.typeface = tf
            if (selStart >= 0 && selEnd >= 0) {
                etDsKey.setSelection(selStart.coerceAtMost(etDsKey.text.length), selEnd.coerceAtMost(etDsKey.text.length))
            }
            btnToggleKeyVis.setImageResource(if (keyVisible) R.drawable.ic_eye_off else R.drawable.ic_eye)
            settingsDialogRef?.window?.let { win ->
                if (keyVisible) win.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
                else win.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
            }
        }

        etDsKey.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                if (tvKeyError.visibility == View.VISIBLE) tvKeyError.visibility = View.GONE
            }
            override fun afterTextChanged(s: Editable?) = Unit
        })
        etDsModel.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                if (tvModelError.visibility == View.VISIBLE) tvModelError.visibility = View.GONE
            }
            override fun afterTextChanged(s: Editable?) = Unit
        })

        if (prefs.hasCustomGeminiModel()) {
            etDsModel.setText(prefs.geminiModel)
        } else {
            etDsModel.setText("")
            etDsModel.hint = prefs.defaultGeminiModelHint()
        }

        tvCache.text = "Кэш: …"
        safeExecute(fastExecutor) {
            val count = cacheDb.count()
            runOnUiThread {
                if (!activityDestroyed) {
                    tvCache.text = "Кэш: $count ${pluralRu(count, "фрагмент", "фрагмента", "фрагментов")}"
                }
            }
        }
        var clearArmed = false
        var clearDisarmRunnable: Runnable? = null
        fun disarmClearCache() {
            clearDisarmRunnable?.let { mainHandler.removeCallbacks(it) }
            clearDisarmRunnable = null
            clearArmed = false
            btnClear.text = "Очистить кэш"
            btnClear.setTextColor(p.fg)
            btnClear.background = makeRippleBox(p.surface, p.borderStrong, 8f, p.ripple)
        }
        btnClear.setOnClickListener {
            if (!btnClear.isEnabled) return@setOnClickListener
            if (!clearArmed) {
                clearArmed = true
                btnClear.text = "Точно очистить?"
                btnClear.setTextColor(p.dotErr)
                btnClear.background = makeRippleBox(p.surface, p.dotErr, 8f, p.ripple)
                clearDisarmRunnable?.let { mainHandler.removeCallbacks(it) }
                val r = Runnable {
                    clearDisarmRunnable = null
                    if (!activityDestroyed && btnClear.isEnabled && clearArmed) disarmClearCache()
                }
                clearDisarmRunnable = r
                mainHandler.postDelayed(r, 3000L)
                return@setOnClickListener
            }
            clearDisarmRunnable?.let { mainHandler.removeCallbacks(it) }
            clearDisarmRunnable = null
            clearArmed = false
            btnClear.isEnabled = false
            btnClear.alpha = 0.55f
            btnClear.text = "Очистка…"
            engine.cancelActiveCalls()
            val ep = prefs.cacheEpoch + 1L
            prefs.cacheEpoch = ep
            val submitted = safeExecute(fastExecutor) {
                cacheDb.clear()
                runOnUiThread {
                    if (!activityDestroyed && prefs.cacheEpoch == ep) {
                        btnClear.isEnabled = true
                        btnClear.alpha = 1f
                        disarmClearCache()
                        tvCache.text = "Кэш: 0 фрагментов"
                        if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
                            dispatchToPage(JSONObject().put("type", "clearCache").put("cacheEpoch", ep))
                        }
                        Toast.makeText(this, "Кэш переводов очищен", Toast.LENGTH_SHORT).show()
                    }
                }
            }
            if (!submitted) {
                btnClear.isEnabled = true
                btnClear.alpha = 1f
                disarmClearCache()
            }
        }

        val dialog = AppCompatDialog(themedCtx, themeRes).apply {
            supportRequestWindowFeature(Window.FEATURE_NO_TITLE)
            setContentView(view)
            setCanceledOnTouchOutside(true)
        }
        settingsDialogRef = dialog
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
            val rootW = rootLayout.width - rootLayout.paddingLeft - rootLayout.paddingRight
            val rootH = rootLayout.height - rootLayout.paddingTop - rootLayout.paddingBottom
            if (rootW > 0 && rootH > 0) {
                val extraIme = if (rootLayout.paddingBottom == 0) dlgImeBottom else 0
                availW = rootW.coerceAtLeast((200 * d).toInt())
                availH = (rootH - extraIme).coerceAtLeast((140 * d).toInt())
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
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
            val desiredHeaderH = ((if (tightH) 42 else 52) * d).toInt()
            val desiredFooterH = ((if (tightH) 46 else 58) * d).toInt()
            settingsHeader.layoutParams?.let { lp ->
                if (lp.height != desiredHeaderH) {
                    lp.height = desiredHeaderH
                    settingsHeader.layoutParams = lp
                }
            }
            settingsFooter.layoutParams?.let { lp ->
                if (lp.height != desiredFooterH) {
                    lp.height = desiredFooterH
                    settingsFooter.layoutParams = lp
                }
            }
            val desiredPadV = if (tightH) (4 * d).toInt() else origScrollPadTop
            val desiredPadB = if (tightH) (4 * d).toInt() else origScrollPadBottom
            if (scroll.paddingTop != desiredPadV || scroll.paddingBottom != desiredPadB) {
                scroll.setPadding(scroll.paddingLeft, desiredPadV, scroll.paddingRight, desiredPadB)
            }
            val maxW = (460 * d).toInt().coerceAtMost((availW * 0.92f).toInt())
            val stackCache = maxW < (300 * d).toInt()
            val desiredCacheOrient = if (stackCache) LinearLayout.VERTICAL else LinearLayout.HORIZONTAL
            if (cacheRow.orientation != desiredCacheOrient) {
                cacheRow.orientation = desiredCacheOrient
                cacheRow.gravity = if (stackCache) Gravity.START else Gravity.CENTER_VERTICAL
                (tvCache.layoutParams as? LinearLayout.LayoutParams)?.let { clp ->
                    clp.width = if (stackCache) ViewGroup.LayoutParams.MATCH_PARENT else 0
                    clp.weight = if (stackCache) 0f else 1f
                    clp.bottomMargin = if (stackCache) (8 * d).toInt() else 0
                    tvCache.layoutParams = clp
                }
                (btnClear.layoutParams as? LinearLayout.LayoutParams)?.let { blp ->
                    blp.width = if (stackCache) ViewGroup.LayoutParams.MATCH_PARENT else ViewGroup.LayoutParams.WRAP_CONTENT
                    btnClear.layoutParams = blp
                }
            }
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
                val divsH = (headerDiv.layoutParams?.height?.takeIf { it > 0 } ?: (1 * d).toInt().coerceAtLeast(1)) +
                    (footerDiv.layoutParams?.height?.takeIf { it > 0 } ?: (1 * d).toInt().coerceAtLeast(1))
                val chromeH = desiredHeaderH + desiredFooterH + divsH + scroll.paddingTop + scroll.paddingBottom
                desiredH = minOf(maxH, contentChild.measuredHeight + chromeH)
            }
            val attrs = win.attributes
            if (attrs.width != maxW || attrs.height != desiredH) {
                runCatching { win.setLayout(maxW, desiredH) }
            }
            if (dlgImeBottom > 0) {
                win.decorView.post {
                    if (dialog.isShowing && !activityDestroyed) {
                        dialog.currentFocus?.let { f ->
                            f.requestRectangleOnScreen(Rect(0, 0, f.width, f.height), false)
                        }
                    }
                }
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
        val cb = { resizeSettingsWindow() }

        var saved = false
        dialog.setOnDismissListener {
            clearDisarmRunnable?.let { mainHandler.removeCallbacks(it) }
            clearDisarmRunnable = null
            dialog.window?.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
            hideSoftKeyboardFrom(dialog.window?.decorView)
            rootLayout.removeOnLayoutChangeListener(rootResizeListener)
            if (settingsResizeCallback === cb) settingsResizeCallback = null
            if (activeDialog === dialog) activeDialog = null
            if (!saved && !activityDestroyed) {
                applyPageScale(prefs.pageScale)
                if (!mainSessionClosed) applyTextZoom(prefs.textZoom)
            }
        }
        btnClose.setOnClickListener { dialog.dismiss() }
        btnCancel.setOnClickListener { dialog.dismiss() }
        btnSave.setOnClickListener {
            val gemKeyInput = etDsKey.text.toString().trim()
            val gemModelInput = etDsModel.text.toString().trim()
            if (!Prefs.isValidGeminiKey(gemKeyInput)) {
                tvKeyError.text = "Некорректный ключ (минимум 12 ASCII-символов без пробелов)"
                tvKeyError.visibility = View.VISIBLE
                etDsKey.requestFocus()
                scroll.post { etDsKey.requestRectangleOnScreen(Rect(0, 0, etDsKey.width, etDsKey.height + 64), false) }
                return@setOnClickListener
            }
            if (!Prefs.isValidGeminiModel(gemModelInput)) {
                tvModelError.text = "Некорректное имя модели (A-Z, a-z, 0-9, ., _, -)"
                tvModelError.visibility = View.VISIBLE
                etDsModel.requestFocus()
                scroll.post { etDsModel.requestRectangleOnScreen(Rect(0, 0, etDsModel.width, etDsModel.height + 64), false) }
                return@setOnClickListener
            }
            tvKeyError.visibility = View.GONE
            tvModelError.visibility = View.GONE
            saved = true
            val autoChanged = prefs.autoTranslate != cbAuto.isChecked
            prefs.autoTranslate = cbAuto.isChecked
            if (autoChanged) {
                translateEnabled = cbAuto.isChecked
                updateTranslateButton()
                if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
                    dispatchToPage(JSONObject().put("type", "setTranslate").put("on", cbAuto.isChecked))
                }
            }

            val darkChanged = prefs.darkMode != cbDark.isChecked
            val winterChanged = prefs.winterMode != cbWinter.isChecked
            val lowNetChanged = prefs.lowNetworkMode != cbLowNet.isChecked
            prefs.darkMode = cbDark.isChecked
            prefs.winterMode = cbWinter.isChecked
            prefs.frontBufferInk = cbFrontBuffer.isChecked
            prefs.stylusOnlyMode = cbStylusOnly.isChecked
            prefs.lowNetworkMode = cbLowNet.isChecked
            inkOverlay.setFrontBufferEnabled(prefs.frontBufferInk)
            inkHost.stylusOnlyMode = prefs.stylusOnlyMode
            if (lowNetChanged) syncLowNetworkMode()
            if (darkChanged || winterChanged) {
                applyChromeTheme(prefs.darkMode)
                if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
                    mainChannel.post(
                        JSONObject()
                            .put("kind", "cmd")
                            .put("cmd", "setTheme")
                            .put("theme", prefs.currentThemeName())
                    )
                }
            }

            val newPageScale = 55 + sbPageScale.progress * 5
            prefs.pageScale = newPageScale
            applyPageScale(newPageScale)

            val newZoom = 70 + sbZoom.progress * 5
            prefs.textZoom = newZoom
            if (!mainSessionClosed) applyTextZoom(newZoom)

            val prevKey = prefs.geminiKey
            val prevModel = prefs.geminiModel
            if (gemKeyInput.isNotEmpty() || prefs.hasCustomGeminiKey()) {
                prefs.geminiKey = gemKeyInput
            }
            if (gemModelInput.isNotEmpty() || prefs.hasCustomGeminiModel()) {
                prefs.geminiModel = gemModelInput
            }
            if (prefs.geminiKey != prevKey || prefs.geminiModel != prevModel) {
                engine.onConfigChanged()
                if (translateEnabled && lastError.isNotBlank()) {
                    lastError = ""
                    updateTranslateButton()
                    if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
                        dispatchToPage(JSONObject().put("type", "retry"))
                    }
                }
            }
            dialog.dismiss()
        }

        if (isFinishing || isDestroyed || activityDestroyed || window?.decorView?.windowToken == null) return
        activeDialog = dialog
        runCatching { dialog.show() }.onFailure {
            if (activeDialog === dialog) activeDialog = null
            return
        }
        rootLayout.addOnLayoutChangeListener(rootResizeListener)
        settingsResizeCallback = cb
        dialog.window?.decorView?.let { decor ->
            ViewCompat.setOnApplyWindowInsetsListener(decor) { _, insets ->
                val applied = ViewCompat.onApplyWindowInsets(decor, insets)
                val nextIme = applied.getInsets(WindowInsetsCompat.Type.ime()).bottom
                if (nextIme != dlgImeBottom) {
                    dlgImeBottom = nextIme
                    decor.post { resizeSettingsWindow() }
                }
                applied
            }
            ViewCompat.requestApplyInsets(decor)
        }
        resizeSettingsWindow()
    }

    // ==================== URL ALLOWLISTS (STRICT HTTPS / WHATWG) ====================

    private fun parseStrictWebUrl(raw: String?, allowHttp: Boolean = false): HttpUrl? {
        if (raw.isNullOrBlank()) return null
        if (raw.any { it == '\\' || it.code <= 0x20 || it.code == 0x7F }) return null
        val parsed = raw.toHttpUrlOrNull() ?: return null
        if (parsed.scheme != "https" && !(allowHttp && parsed.scheme == "http")) return null
        if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) return null
        return parsed
    }

    private fun normalizedHost(url: HttpUrl): String =
        url.host.lowercase(Locale.US).trimEnd('.')

    private fun normalizedPath(url: HttpUrl): String =
        url.encodedPath.replace(MULTI_SLASH_REGEX, "/")

    private fun isMathAcademyUrl(url: String?): Boolean {
        val parsed = parseStrictWebUrl(url) ?: return false
        val host = normalizedHost(parsed)
        return host == "mathacademy.com" || host.endsWith(".mathacademy.com")
    }

    private fun isArxivUrl(url: String?): Boolean {
        val parsed = parseStrictWebUrl(url) ?: return false
        val host = normalizedHost(parsed)
        return host == "arxiv.org" || host.endsWith(".arxiv.org")
    }

    private fun isSupportedUrl(url: String?): Boolean = isMathAcademyUrl(url) || isArxivUrl(url)

    private fun isMainPortSenderUrl(url: String?): Boolean {
        val parsed = parseStrictWebUrl(url) ?: return false
        if (parsed.port != 443) return false
        val host = normalizedHost(parsed)
        val isMa = host == "mathacademy.com" || host.endsWith(".mathacademy.com")
        val isAx = host == "arxiv.org" || host.endsWith(".arxiv.org")
        if (!isMa && !isAx) return false
        if (host == "assets.mathacademy.com" ||
            host == "export.arxiv.org" ||
            host == "static.arxiv.org" ||
            host == "info.arxiv.org"
        ) return false
        val path = normalizedPath(parsed).lowercase(Locale.US)
        if (path == "/api" || path.startsWith("/api/") ||
            path == "/img" || path.startsWith("/img/") ||
            path == "/graphics" || path.startsWith("/graphics/") ||
            path == "/pdf" || path.startsWith("/pdf/") ||
            path == "/src" || path.startsWith("/src/") ||
            path == "/ps" || path.startsWith("/ps/") ||
            path == "/e-print" || path.startsWith("/e-print/")
        ) return false
        return true
    }

    private fun isGeminiPortSenderUrl(url: String?): Boolean =
        isGeminiAppUrl(url) && !isGeminiAuthCallbackUrl(url)

    private fun isAllowedGoogleOrGeminiHost(host: String): Boolean {
        val h = host.lowercase(Locale.US).trimEnd('.')
        if (h == "storage.googleapis.com" ||
            h == "googleusercontent.com" || h.endsWith(".googleusercontent.com") ||
            h == "g.usercontent.com" || h.endsWith(".g.usercontent.com") ||
            GOOGLE_USER_CONTENT_DENY_HOSTS.any { h == it || h.endsWith(".$it") }
        ) return false
        if (h == "google" || h.endsWith(".google")) return true
        if (GOOGLE_TLD_REGEX.matches(h)) return true
        return GEMINI_EXTRA_HOSTS.any { h == it || h.endsWith(".$it") }
    }

    private fun isInAppHost(host: String): Boolean {
        val h = host.lowercase(Locale.US).trimEnd('.')
        if (h == "mathacademy.com" || h.endsWith(".mathacademy.com")) return true
        if (h == "arxiv.org" || h.endsWith(".arxiv.org")) return true
        if (h in MAIN_AUTH_HOSTS) return true
        return false
    }

    // ==================== LTE / NETWORK RESILIENCE & ERROR OVERLAY ====================

    private fun isRetryableLastError(err: String): Boolean {
        if (err.isBlank()) return false
        return !NON_RETRYABLE_ERROR_REGEX.containsMatchIn(err)
    }

    private fun handleNetworkRestoredOnUi(wasOffline: Boolean) {
        if (activityDestroyed) return
        updateNetworkStatusIndicator()
        if (!activityResumed) {
            if (wasOffline || isRetryableLastError(lastError)) {
                pendingTranslationRetryOnResume = true
            }
            return
        }
        maybeAutoRetryGeminiBanner()
        if (netErrorOverlay.visibility == View.VISIBLE) {
            if (!isHardNetError && manualRecoveryUrl == null) {
                mainErrorRetryAttempt = 0
                retryMainFrameNow()
            }
        } else if (((wasOffline && lastError.isBlank()) || isRetryableLastError(lastError)) &&
            translateEnabled && !mainSessionClosed && isSupportedUrl(mainFrameUrl)
        ) {
            pendingTranslationRetryOnResume = false
            lastError = ""
            updateTranslateButton()
            dispatchToPage(JSONObject().put("type", "retry"))
        }
    }

    private val wakeEngineIfOnline: () -> Unit = {
        if (networkOnline) {
            SharedNetworkStack.networkAvailable = true
            if (::engine.isInitialized) engine.onNetworkAvailable()
        }
    }

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val wasOffline = !networkOnline
            val prevOfflineSince = offlineSinceMs
            val blackoutMs = if (wasOffline && prevOfflineSince > 0L) {
                (SystemClock.elapsedRealtime() - prevOfflineSince).coerceAtLeast(0L)
            } else 0L
            offlineSinceMs = 0L
            val prevConnected = lastConnectedNetHandle
            val newHandle = network.networkHandle
            lastConnectedNetHandle = newHandle
            networkOnline = true
            // Evict sockets/DNS on handle change OR same-handle blackout >= 1.5s (LTE/WebRTC VPN drop)
            if ((prevConnected != -1L && prevConnected != newHandle) || (wasOffline && blackoutMs >= 1_500L)) {
                if (::engine.isInitialized) engine.onNetworkChanged()
                SharedNetworkStack.onNetworkChanged(prewarm = activityResumed, onEvicted = wakeEngineIfOnline)
            } else if (wasOffline) {
                if (activityResumed) {
                    SharedNetworkStack.evictIdleAndPrewarm(onEvicted = wakeEngineIfOnline)
                } else {
                    SharedNetworkStack.evictIdleAsync(onEvicted = wakeEngineIfOnline)
                }
            } else {
                wakeEngineIfOnline()
            }
            refreshNetworkCapabilities(syncStackAvailable = false)
            runOnUiThread { handleNetworkRestoredOnUi(wasOffline) }
        }

        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            val online = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            val vpn = caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
            val cell = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
            val vpnChanged = vpn != networkHasVpn
            val becameOnline = !networkOnline && online
            if (online == networkOnline && !vpnChanged && cell == networkIsCellular) return
            networkOnline = online
            if (!online) {
                SharedNetworkStack.networkAvailable = false
            }
            networkHasVpn = vpn
            networkIsCellular = cell
            if (!online && offlineSinceMs == 0L) {
                offlineSinceMs = SystemClock.elapsedRealtime()
            }
            if (online && vpnChanged) {
                if (!activityResumed) pendingTranslationRetryOnResume = true
                if (::engine.isInitialized) engine.onNetworkChanged()
                SharedNetworkStack.onNetworkChanged(prewarm = activityResumed, onEvicted = wakeEngineIfOnline)
            }
            if (becameOnline) {
                val prevOfflineSince = offlineSinceMs
                val blackoutMs = if (prevOfflineSince > 0L) {
                    (SystemClock.elapsedRealtime() - prevOfflineSince).coerceAtLeast(0L)
                } else 0L
                offlineSinceMs = 0L
                if (!vpnChanged) {
                    if (blackoutMs >= 1_500L) {
                        if (::engine.isInitialized) engine.onNetworkChanged()
                        SharedNetworkStack.onNetworkChanged(prewarm = activityResumed, onEvicted = wakeEngineIfOnline)
                    } else {
                        if (activityResumed) {
                            SharedNetworkStack.evictIdleAndPrewarm(onEvicted = wakeEngineIfOnline)
                        } else {
                            SharedNetworkStack.evictIdleAsync(onEvicted = wakeEngineIfOnline)
                        }
                    }
                }
                runOnUiThread { handleNetworkRestoredOnUi(wasOffline = true) }
            } else {
                if (online && !vpnChanged) {
                    SharedNetworkStack.networkAvailable = true
                }
                runOnUiThread {
                    if (!activityDestroyed) {
                        updateNetworkStatusIndicator()
                        if (online && vpnChanged) maybeAutoRetryGeminiBanner()
                    }
                }
            }
        }

        override fun onLost(network: Network) {
            val cm = connectivityManager
            val curActive = try { cm?.activeNetwork } catch (_: Throwable) { null }
            if (curActive == null || curActive == network) {
                networkOnline = false
                SharedNetworkStack.networkAvailable = false
                networkHasVpn = false
                networkIsCellular = false
                if (offlineSinceMs == 0L) offlineSinceMs = SystemClock.elapsedRealtime()
            } else {
                refreshNetworkCapabilities()
            }
            runOnUiThread {
                if (!activityDestroyed) updateNetworkStatusIndicator()
            }
        }
    }

    private fun setupNetworkMonitoring() {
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

    private fun refreshNetworkCapabilities(syncStackAvailable: Boolean = true) {
        val cm = connectivityManager ?: return
        try {
            val active = cm.activeNetwork
            val caps = if (active != null) cm.getNetworkCapabilities(active) else null
            networkOnline = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
            if (syncStackAvailable || !networkOnline) {
                SharedNetworkStack.networkAvailable = networkOnline
            }
            networkHasVpn = caps?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
            networkIsCellular = caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true
        } catch (_: Throwable) {
        }
    }

    private fun syncLowNetworkMode() {
        updateNetworkStatusIndicator()
        if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
            dispatchToPage(JSONObject().put("type", "setLowNet").put("on", prefs.lowNetworkMode))
        }
    }

    private fun updateNetworkStatusIndicator() {
        val p = chromePalette(prefs.darkMode)
        val showChip = (!networkOnline || prefs.lowNetworkMode || networkHasVpn || networkIsCellular) &&
            !(topBarUltraNarrow && networkOnline)
        if (!showChip) {
            btnNetStatus.visibility = View.GONE
            return
        }
        btnNetStatus.visibility = View.VISIBLE
        val dotColor: Int
        val label: String
        val desc: String
        when {
            !networkOnline -> {
                dotColor = p.dotErr
                label = "Офлайн"
                desc = "Нет подключения к сети"
            }
            prefs.lowNetworkMode && networkHasVpn -> {
                dotColor = p.dotBusy
                label = "LTE·VPN"
                desc = "Режим слабой сети включён (VPN)"
            }
            prefs.lowNetworkMode && networkIsCellular -> {
                dotColor = p.dotOk
                label = "LTE"
                desc = "Режим слабой сети включён (мобильная сеть)"
            }
            prefs.lowNetworkMode -> {
                dotColor = p.dotOk
                label = "Эконом"
                desc = "Режим слабой сети включён (Wi-Fi)"
            }
            networkHasVpn -> {
                dotColor = p.dotBusy
                label = "VPN"
                desc = "Подключение через VPN"
            }
            else -> {
                dotColor = p.dotOk
                label = "4G"
                desc = "Мобильная сеть"
            }
        }
        viewNetDot.backgroundTintList = ColorStateList.valueOf(dotColor)
        tvNetLabel.text = label
        btnNetStatus.contentDescription = desc
    }

    private fun hasLiveUnderlyingPageForError(): Boolean =
        !mainSessionClosed && mainSession.isOpen &&
            !mainFrameUrl.isNullOrBlank() &&
            mainFrameUrl != failedMainFrameUrl &&
            lastVisitedUrl != null

    private fun updateNetErrorBackButtonText() {
        btnNetErrorBack.text = when {
            hasLiveUnderlyingPageForError() -> "Закрыть"
            !mainSessionClosed && canGoBackState -> "Назад"
            else -> "На главную"
        }
    }

    private fun showNetErrorOverlay(url: String, detail: String) {
        failedMainFrameUrl = url
        isHardNetError = false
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
                if (!activityDestroyed && activityResumed && netErrorOverlay.visibility == View.VISIBLE) {
                    retryMainFrameNow()
                }
            }
            mainErrorRetryRunnable = r
            mainHandler.postDelayed(r, delayMs)
        } else {
            tvNetErrorDetail.text = "$reason\nНажмите «Повторить» или дождитесь восстановления связи."
        }
        updateNetErrorBackButtonText()
        netErrorOverlay.visibility = View.VISIBLE
    }

    private fun showHardErrorOverlay(url: String, detail: String, isCertError: Boolean = true) {
        failedMainFrameUrl = url
        isHardNetError = true
        mainErrorRetryRunnable?.let { mainHandler.removeCallbacks(it) }
        mainErrorRetryRunnable = null
        tvNetErrorTitle.text = if (isCertError) "Ошибка защищённого соединения" else "Ошибка загрузки страницы"
        tvNetErrorDetail.text = detail.ifBlank {
            if (isCertError) "Не удалось подтвердить подлинность сертификата."
            else "Не удалось загрузить страницу."
        }
        updateNetErrorBackButtonText()
        netErrorOverlay.visibility = View.VISIBLE
    }

    private fun hideNetErrorOverlay() {
        mainErrorRetryRunnable?.let { mainHandler.removeCallbacks(it) }
        mainErrorRetryRunnable = null
        mainErrorRetryAttempt = 0
        failedMainFrameUrl = null
        failedNavGen = -1L
        isHardNetError = false
        if (netErrorOverlay.visibility != View.GONE) {
            netErrorOverlay.visibility = View.GONE
        }
    }

    private fun retryMainFrameNow() {
        cancelPendingMainReopen()
        mainErrorRetryRunnable?.let { mainHandler.removeCallbacks(it) }
        mainErrorRetryRunnable = null
        val target = failedMainFrameUrl ?: manualRecoveryUrl ?: mainFrameUrl ?: Prefs.HOME_URL
        manualRecoveryUrl = null
        pendingDeferredReloadUrl = null
        rendererCrashCount = 0
        tvNetErrorDetail.text = "Переподключение…"
        if (mainSessionClosed || !mainSession.isOpen) {
            reopenMainSession(target, restoreSavedState = false)
        } else {
            mainSession.loadUri(target)
        }
    }

    // ==================== ADAPTIVE NATIVE MATH KEYPAD ====================

    private data class MathKeySpec(
        val label: CharSequence,
        val kind: String,
        val value: String,
        val weight: Float = 1f,
        val style: Int = 0, // 0=normal, 1=subtle/op, 2=accent, 3=cta
        val repeatable: Boolean = false,
        val contentDesc: String? = null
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
        activeRepeatView?.isPressed = false
        activeRepeatView = null
    }

    private fun setMathPadVisible(visible: Boolean, isMathQuill: Boolean, wantSystemIme: Boolean) {
        mathPadVisible = visible
        mathPadIsMq = isMathQuill
        val suppress = visible && isMathQuill && !mathPadSystemIme
        if (!visible) {
            geckoView.syncSoftImeState(suppress = false, requestShowIme = !suppress && wantSystemIme)
        } else if (!mainSessionClosed) {
            geckoView.syncSoftImeState(suppress = suppress, requestShowIme = !suppress && wantSystemIme)
        }

        if (!visible) {
            cancelKeyRepeat()
            mathPadFxPage = false
            val wasVisible = mathPadContainer.visibility == View.VISIBLE
            mathPadContainer.visibility = View.GONE
            if (!wantSystemIme && wasVisible && !mainSessionClosed && geckoView.hasFocus()) {
                hideSoftKeyboard()
            }
            if (wasVisible || lastMathPadHeight != 0) {
                lastMathPadHeight = 0
                if (!mainSessionClosed && isSupportedUrl(mainFrameUrl)) {
                    mainHandler.post {
                        if (!activityDestroyed && !mainSessionClosed) {
                            inkChannel.post(JSONObject().put("op", "pushMetrics").put("immediate", true))
                        }
                    }
                }
            }
            return
        }

        if (!mathPadBuilt ||
            builtMathPadIsMq != isMathQuill ||
            builtMathPadFxPage != mathPadFxPage ||
            builtMathPadSystemIme != mathPadSystemIme ||
            currentMathPadBucket() != lastMathPadBucket
        ) {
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
        mathPadRow3.visibility = if (showFull && (isMultiRow || mathPadFxPage)) View.VISIBLE else View.GONE
    }

    private fun hideSoftKeyboard() {
        try {
            val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
            imm.hideSoftInputFromWindow(geckoView.windowToken, 0)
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
                if (!useSys) mathPadFxPage = false
                rebuildMathPadKeys()
                if (mainSessionClosed) return
                if (useSys && mathPadVisible && mathPadIsMq) {
                    if (!geckoView.hasFocus()) geckoView.requestFocus()
                    geckoView.syncSoftImeState(
                        suppress = false,
                        requestShowIme = true,
                        forceRestart = false,
                        explicitShow = true
                    )
                    mainChannel.sendRequest(
                        JSONObject()
                            .put("kind", "cmd")
                            .put("cmd", "mathSetSystemIme")
                            .put("useSys", true),
                        idField = "cid",
                        timeoutMs = 450L
                    ) { _ ->
                        if (!activityDestroyed && !mainSessionClosed && mathPadVisible && mathPadSystemIme) {
                            geckoView.ensureSoftImeShownAfterToggle()
                        }
                    }
                } else {
                    geckoView.syncSoftImeState(
                        suppress = mathPadVisible && mathPadIsMq && !useSys,
                        requestShowIme = false,
                        forceRestart = true
                    )
                    mainChannel.post(
                        JSONObject()
                            .put("kind", "cmd")
                            .put("cmd", "mathSetSystemIme")
                            .put("useSys", useSys)
                    )
                }
                return
            }
        }
        if (mainSessionClosed) return
        mainChannel.post(
            JSONObject()
                .put("kind", "cmd")
                .put("cmd", "mathAction")
                .put("op", kind)
                .put("value", value)
        )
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
        builtMathPadIsMq = mathPadIsMq
        builtMathPadFxPage = mathPadFxPage
        builtMathPadSystemIme = mathPadSystemIme
        val bucket = currentMathPadBucket()
        lastMathPadBucket = bucket
        val isLandscape = (bucket == 2)
        val isCompact = (bucket == 0)

        val d = resources.displayMetrics.density
        fun dp(v: Float): Int = (v * d + 0.5f).toInt()
        val dark = prefs.darkMode
        val p = chromePalette(dark)
        val winter = prefs.winterMode
        mathPadContainer.setBackgroundColor(if (dark) p.surface else p.surfaceAlt)

        val bgNormal = if (winter) (if (dark) Color.parseColor("#18181B") else Color.parseColor("#FFFFFF"))
        else (if (dark) Color.parseColor("#252932") else Color.parseColor("#FFFFFF"))
        val bgNormalPress = if (winter) (if (dark) Color.parseColor("#27272A") else Color.parseColor("#E4E4E7"))
        else (if (dark) Color.parseColor("#323846") else Color.parseColor("#E5E7EB"))
        val bdNormal = p.borderStrong
        val fgNormal = p.fg

        val bgSubtle = if (dark) p.surfaceAlt
        else if (winter) Color.parseColor("#E6E7EB") else Color.parseColor("#DFE3EA")
        val bgSubtlePress = if (dark) (if (winter) Color.parseColor("#1F1F23") else Color.parseColor("#2E3340"))
        else if (winter) Color.parseColor("#D4D4D8") else Color.parseColor("#CDD3DC")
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

        if (!mathPadIsMq) {
            // Plain <input> accessory strip (no LaTeX-only keys)
            row1Keys = listOf(
                MathKeySpec(if (isCompact) "⇥" else "⇥ Tab", "key", "Tab", weight = if (isCompact) 1.25f else 1.55f, style = 2, contentDesc = "Следующее поле"),
                MathKeySpec("←", "key", "Left", weight = 1.0f, style = 1, repeatable = true, contentDesc = "Влево"),
                MathKeySpec("→", "key", "Right", weight = 1.0f, style = 1, repeatable = true, contentDesc = "Вправо"),
                MathKeySpec("↶", "undo", "", weight = 0.95f, style = 1, contentDesc = "Отменить"),
                MathKeySpec("−", "typed", "-", weight = 0.95f, style = 1),
                MathKeySpec(".", "typed", ".", weight = 0.9f),
                MathKeySpec("/", "typed", "/", weight = 0.95f, style = 1),
                MathKeySpec("(", "typed", "(", weight = 0.9f, style = 1),
                MathKeySpec(")", "typed", ")", weight = 0.9f, style = 1),
                MathKeySpec("⌫", "key", "Backspace", weight = 1.2f, style = 1, repeatable = true, contentDesc = "Удалить"),
                MathKeySpec("↵", "key", "Enter", weight = 1.25f, style = 3, contentDesc = "Ввод"),
                MathKeySpec("▾", "blur", "", weight = 0.9f, style = 1, contentDesc = "Скрыть панель")
            )
            row2Keys = emptyList()
            row3Keys = emptyList()
        } else if (isLandscape) {
            row1Keys = buildList {
                add(MathKeySpec("⇥ Tab", "key", "Tab", weight = 1.65f, style = 2, contentDesc = "Следующее поле"))
                add(MathKeySpec("←", "key", "Left", weight = 1.0f, style = 1, repeatable = true, contentDesc = "Влево"))
                add(MathKeySpec("→", "key", "Right", weight = 1.0f, style = 1, repeatable = true, contentDesc = "Вправо"))
                add(MathKeySpec("↑", "key", "Up", weight = 0.9f, style = 1, repeatable = true, contentDesc = "Вверх"))
                add(MathKeySpec("↓", "key", "Down", weight = 0.9f, style = 1, repeatable = true, contentDesc = "Вниз"))
                add(MathKeySpec("↶", "undo", "", weight = 0.95f, style = 1, contentDesc = "Отменить"))
                add(MathKeySpec("a/b", "typed", "/", weight = 1.15f, style = 1, contentDesc = "Дробь"))
                add(MathKeySpec("√", "cmd", "\\sqrt", weight = 1.0f, style = 1, contentDesc = "Квадратный корень"))
                add(MathKeySpec(xnSup, "cmd", "^", weight = 1.0f, style = 1, contentDesc = "Степень"))
                add(MathKeySpec(xnSub, "cmd", "_", weight = 1.0f, style = 1, contentDesc = "Индекс"))
                add(MathKeySpec("( )", "typed", "(", weight = 1.05f, style = 1, contentDesc = "Скобки"))
                add(MathKeySpec("|x|", "typed", "|", weight = 1.05f, style = 1, contentDesc = "Модуль"))
                add(MathKeySpec("π", "write", "\\pi", weight = 0.95f, style = 1))
                add(MathKeySpec("∞", "write", "\\infty", weight = 0.95f, style = 1))
                add(MathKeySpec("±", "write", "\\pm", weight = 0.95f, style = 1))
                if (!mathPadSystemIme && mathPadIsMq) {
                    add(MathKeySpec(if (mathPadFxPage) "123" else "fx", "toggle_fx", "", weight = 1.15f, style = if (mathPadFxPage) 2 else 1, contentDesc = if (mathPadFxPage) "Цифры" else "Функции"))
                }
                if (mathPadIsMq) {
                    add(MathKeySpec(if (mathPadSystemIme) "123" else "ABC", "toggle_ime", "", weight = 1.2f, style = if (mathPadSystemIme) 2 else 1, contentDesc = if (mathPadSystemIme) "Математическая панель" else "Системная клавиатура"))
                }
                add(MathKeySpec("▾", "blur", "", weight = 0.9f, style = 1, contentDesc = "Скрыть панель"))
            }

            if (!mathPadFxPage) {
                row2Keys = listOf(
                    MathKeySpec("1", "typed", "1"), MathKeySpec("2", "typed", "2"), MathKeySpec("3", "typed", "3"),
                    MathKeySpec("4", "typed", "4"), MathKeySpec("5", "typed", "5"), MathKeySpec("6", "typed", "6"),
                    MathKeySpec("7", "typed", "7"), MathKeySpec("8", "typed", "8"), MathKeySpec("9", "typed", "9"),
                    MathKeySpec("0", "typed", "0"),
                    MathKeySpec(".", "typed", ".", weight = 0.85f), MathKeySpec(",", "typed", ",", weight = 0.85f),
                    MathKeySpec("−", "typed", "-", style = 1), MathKeySpec("+", "typed", "+", style = 1),
                    MathKeySpec("=", "typed", "=", style = 1), MathKeySpec("x", "typed", "x", style = 1),
                    MathKeySpec("y", "typed", "y", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.35f, style = 1, repeatable = true, contentDesc = "Удалить"),
                    MathKeySpec("↵", "key", "Enter", weight = 1.45f, style = 3, contentDesc = "Ввод")
                )
                row3Keys = emptyList()
            } else {
                row2Keys = listOf(
                    MathKeySpec("sin", "fn", "\\sin", weight = 1.1f, style = 1),
                    MathKeySpec("cos", "fn", "\\cos", weight = 1.1f, style = 1),
                    MathKeySpec("tan", "fn", "\\tan", weight = 1.1f, style = 1),
                    MathKeySpec("ln", "fn", "\\ln", weight = 1.0f, style = 1),
                    MathKeySpec("log", "fn", "\\log", weight = 1.05f, style = 1),
                    MathKeySpec("ⁿ√", "cmd", "\\nthroot", weight = 1.05f, style = 1, contentDesc = "Корень n-й степени"),
                    MathKeySpec("!", "typed", "!", weight = 0.9f, style = 1, contentDesc = "Факториал"),
                    MathKeySpec("e", "typed", "e", weight = 0.9f),
                    MathKeySpec("i", "typed", "i", weight = 0.9f),
                    MathKeySpec("t", "typed", "t", weight = 0.9f),
                    MathKeySpec("n", "typed", "n", weight = 0.9f),
                    MathKeySpec("θ", "write", "\\theta", weight = 0.95f),
                    MathKeySpec("·", "write", "\\cdot", weight = 0.9f, style = 1)
                )
                row3Keys = listOf(
                    MathKeySpec("(", "typed", "(", weight = 0.9f, style = 1),
                    MathKeySpec(")", "typed", ")", weight = 0.9f, style = 1),
                    MathKeySpec("[", "typed", "[", weight = 0.9f, style = 1),
                    MathKeySpec("]", "typed", "]", weight = 0.9f, style = 1),
                    MathKeySpec("{", "typed", "{", weight = 0.9f, style = 1),
                    MathKeySpec("}", "typed", "}", weight = 0.9f, style = 1),
                    MathKeySpec("<", "typed", "<", weight = 0.95f, style = 1),
                    MathKeySpec(">", "typed", ">", weight = 0.95f, style = 1),
                    MathKeySpec("≤", "write", "\\le", weight = 0.95f, style = 1),
                    MathKeySpec("≥", "write", "\\ge", weight = 0.95f, style = 1),
                    MathKeySpec("≠", "write", "\\ne", weight = 0.95f, style = 1),
                    MathKeySpec("∪", "write", "\\cup", weight = 0.95f, style = 1),
                    MathKeySpec("∩", "write", "\\cap", weight = 0.95f, style = 1),
                    MathKeySpec("°", "cmd", "\\degree", weight = 0.95f, style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.3f, style = 1, repeatable = true, contentDesc = "Удалить"),
                    MathKeySpec("↵", "key", "Enter", weight = 1.4f, style = 3, contentDesc = "Ввод")
                )
            }
        } else if (!isCompact) {
            // Portrait (560..979dp): roomy 3-row layout
            row1Keys = buildList {
                add(MathKeySpec("⇥ Tab", "key", "Tab", weight = 1.55f, style = 2, contentDesc = "Следующее поле"))
                add(MathKeySpec("←", "key", "Left", weight = 1.0f, style = 1, repeatable = true, contentDesc = "Влево"))
                add(MathKeySpec("→", "key", "Right", weight = 1.0f, style = 1, repeatable = true, contentDesc = "Вправо"))
                add(MathKeySpec("↑", "key", "Up", weight = 0.9f, style = 1, repeatable = true, contentDesc = "Вверх"))
                add(MathKeySpec("↓", "key", "Down", weight = 0.9f, style = 1, repeatable = true, contentDesc = "Вниз"))
                add(MathKeySpec("↶", "undo", "", weight = 0.95f, style = 1, contentDesc = "Отменить"))
                add(MathKeySpec("a/b", "typed", "/", weight = 1.1f, style = 1, contentDesc = "Дробь"))
                add(MathKeySpec("√", "cmd", "\\sqrt", weight = 1.0f, style = 1, contentDesc = "Квадратный корень"))
                add(MathKeySpec(xnSup, "cmd", "^", weight = 1.0f, style = 1, contentDesc = "Степень"))
                add(MathKeySpec(xnSub, "cmd", "_", weight = 1.0f, style = 1, contentDesc = "Индекс"))
                if (!mathPadSystemIme && mathPadIsMq) {
                    add(MathKeySpec(if (mathPadFxPage) "123" else "fx", "toggle_fx", "", weight = 1.15f, style = if (mathPadFxPage) 2 else 1, contentDesc = if (mathPadFxPage) "Цифры" else "Функции"))
                }
                if (mathPadIsMq) {
                    add(MathKeySpec(if (mathPadSystemIme) "123" else "ABC", "toggle_ime", "", weight = 1.2f, style = if (mathPadSystemIme) 2 else 1, contentDesc = if (mathPadSystemIme) "Математическая панель" else "Системная клавиатура"))
                }
                add(MathKeySpec("▾", "blur", "", weight = 0.9f, style = 1, contentDesc = "Скрыть панель"))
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
                    MathKeySpec("( )", "typed", "(", weight = 1.05f, style = 1, contentDesc = "Скобки"),
                    MathKeySpec("|x|", "typed", "|", weight = 1.05f, style = 1, contentDesc = "Модуль"),
                    MathKeySpec("x", "typed", "x", style = 1), MathKeySpec("y", "typed", "y", style = 1),
                    MathKeySpec("π", "write", "\\pi", style = 1), MathKeySpec("∞", "write", "\\infty", style = 1),
                    MathKeySpec("±", "write", "\\pm", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.35f, style = 1, repeatable = true, contentDesc = "Удалить"),
                    MathKeySpec("↵", "key", "Enter", weight = 1.45f, style = 3, contentDesc = "Ввод")
                )
            } else {
                row2Keys = listOf(
                    MathKeySpec("sin", "fn", "\\sin", weight = 1.1f, style = 1),
                    MathKeySpec("cos", "fn", "\\cos", weight = 1.1f, style = 1),
                    MathKeySpec("tan", "fn", "\\tan", weight = 1.1f, style = 1),
                    MathKeySpec("ln", "fn", "\\ln", weight = 0.95f, style = 1),
                    MathKeySpec("log", "fn", "\\log", weight = 1.05f, style = 1),
                    MathKeySpec("ⁿ√", "cmd", "\\nthroot", weight = 1.05f, style = 1, contentDesc = "Корень n-й степени"),
                    MathKeySpec("!", "typed", "!", style = 1, contentDesc = "Факториал"),
                    MathKeySpec("e", "typed", "e"), MathKeySpec("i", "typed", "i"),
                    MathKeySpec("t", "typed", "t"), MathKeySpec("n", "typed", "n"),
                    MathKeySpec("θ", "write", "\\theta"),
                    MathKeySpec("·", "write", "\\cdot", style = 1),
                    MathKeySpec("°", "cmd", "\\degree", style = 1)
                )
                row3Keys = listOf(
                    MathKeySpec("(", "typed", "(", style = 1), MathKeySpec(")", "typed", ")", style = 1),
                    MathKeySpec("[", "typed", "[", style = 1), MathKeySpec("]", "typed", "]", style = 1),
                    MathKeySpec("{", "typed", "{", style = 1), MathKeySpec("}", "typed", "}", style = 1),
                    MathKeySpec("<", "typed", "<", style = 1), MathKeySpec(">", "typed", ">", style = 1),
                    MathKeySpec("≤", "write", "\\le", style = 1), MathKeySpec("≥", "write", "\\ge", style = 1),
                    MathKeySpec("≠", "write", "\\ne", style = 1),
                    MathKeySpec("∪", "write", "\\cup", style = 1),
                    MathKeySpec("∩", "write", "\\cap", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.3f, style = 1, repeatable = true, contentDesc = "Удалить"),
                    MathKeySpec("↵", "key", "Enter", weight = 1.4f, style = 3, contentDesc = "Ввод")
                )
            }
        } else {
            // Compact split-screen / floating window (<560dp)
            row1Keys = buildList {
                add(MathKeySpec("⇥", "key", "Tab", weight = 1.25f, style = 2, contentDesc = "Следующее поле"))
                add(MathKeySpec("←", "key", "Left", weight = 1.0f, style = 1, repeatable = true, contentDesc = "Влево"))
                add(MathKeySpec("→", "key", "Right", weight = 1.0f, style = 1, repeatable = true, contentDesc = "Вправо"))
                add(MathKeySpec("↑", "key", "Up", weight = 0.9f, style = 1, repeatable = true, contentDesc = "Вверх"))
                add(MathKeySpec("↓", "key", "Down", weight = 0.9f, style = 1, repeatable = true, contentDesc = "Вниз"))
                add(MathKeySpec("a/b", "typed", "/", weight = 1.05f, style = 1, contentDesc = "Дробь"))
                add(MathKeySpec("√", "cmd", "\\sqrt", weight = 0.95f, style = 1, contentDesc = "Квадратный корень"))
                add(MathKeySpec(xnSup, "cmd", "^", weight = 0.95f, style = 1, contentDesc = "Степень"))
                add(MathKeySpec(xnSub, "cmd", "_", weight = 0.95f, style = 1, contentDesc = "Индекс"))
                if (!mathPadSystemIme && mathPadIsMq) {
                    add(MathKeySpec(if (mathPadFxPage) "123" else "fx", "toggle_fx", "", weight = 1.05f, style = if (mathPadFxPage) 2 else 1, contentDesc = if (mathPadFxPage) "Цифры" else "Функции"))
                }
                if (mathPadIsMq) {
                    add(MathKeySpec(if (mathPadSystemIme) "123" else "ABC", "toggle_ime", "", weight = 1.1f, style = if (mathPadSystemIme) 2 else 1, contentDesc = if (mathPadSystemIme) "Математическая панель" else "Системная клавиатура"))
                }
                add(MathKeySpec("▾", "blur", "", weight = 0.9f, style = 1, contentDesc = "Скрыть панель"))
            }
            if (!mathPadFxPage) {
                row2Keys = listOf(
                    MathKeySpec("1", "typed", "1"), MathKeySpec("2", "typed", "2"), MathKeySpec("3", "typed", "3"),
                    MathKeySpec("4", "typed", "4"), MathKeySpec("5", "typed", "5"), MathKeySpec("6", "typed", "6"),
                    MathKeySpec("7", "typed", "7"), MathKeySpec("8", "typed", "8"), MathKeySpec("9", "typed", "9"),
                    MathKeySpec("0", "typed", "0")
                )
                row3Keys = listOf(
                    MathKeySpec(".", "typed", ".", weight = 0.8f),
                    MathKeySpec(",", "typed", ",", weight = 0.8f),
                    MathKeySpec("−", "typed", "-", style = 1), MathKeySpec("+", "typed", "+", style = 1),
                    MathKeySpec("=", "typed", "=", style = 1), MathKeySpec("( )", "typed", "(", style = 1, contentDesc = "Скобки"),
                    MathKeySpec("x", "typed", "x", style = 1), MathKeySpec("y", "typed", "y", style = 1),
                    MathKeySpec("π", "write", "\\pi", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.25f, style = 1, repeatable = true, contentDesc = "Удалить"),
                    MathKeySpec("↵", "key", "Enter", weight = 1.3f, style = 3, contentDesc = "Ввод")
                )
            } else {
                // Compact fx rows use horizontal scroll (with Backspace/Enter pinned on Row 3) so keys stay >= 34dp wide
                row2Keys = listOf(
                    MathKeySpec("↶", "undo", "", weight = 1.0f, style = 1, contentDesc = "Отменить"),
                    MathKeySpec("sin", "fn", "\\sin", weight = 1.15f, style = 1),
                    MathKeySpec("cos", "fn", "\\cos", weight = 1.15f, style = 1),
                    MathKeySpec("tan", "fn", "\\tan", weight = 1.15f, style = 1),
                    MathKeySpec("ln", "fn", "\\ln", weight = 1.0f, style = 1),
                    MathKeySpec("log", "fn", "\\log", weight = 1.1f, style = 1),
                    MathKeySpec("ⁿ√", "cmd", "\\nthroot", weight = 1.05f, style = 1, contentDesc = "Корень n-й степени"),
                    MathKeySpec("!", "typed", "!", weight = 0.95f, style = 1, contentDesc = "Факториал"),
                    MathKeySpec("e", "typed", "e"), MathKeySpec("i", "typed", "i"),
                    MathKeySpec("t", "typed", "t"), MathKeySpec("n", "typed", "n"),
                    MathKeySpec("θ", "write", "\\theta"),
                    MathKeySpec("·", "write", "\\cdot", style = 1),
                    MathKeySpec("°", "cmd", "\\degree", style = 1)
                )
                row3Keys = listOf(
                    MathKeySpec("[", "typed", "[", style = 1), MathKeySpec("]", "typed", "]", style = 1),
                    MathKeySpec("{", "typed", "{", style = 1), MathKeySpec("}", "typed", "}", style = 1),
                    MathKeySpec("|x|", "typed", "|", weight = 1.05f, style = 1, contentDesc = "Модуль"),
                    MathKeySpec("<", "typed", "<", style = 1), MathKeySpec(">", "typed", ">", style = 1),
                    MathKeySpec("≤", "write", "\\le", style = 1), MathKeySpec("≥", "write", "\\ge", style = 1),
                    MathKeySpec("≠", "write", "\\ne", style = 1),
                    MathKeySpec("∪", "write", "\\cup", style = 1), MathKeySpec("∩", "write", "\\cap", style = 1),
                    MathKeySpec("∞", "write", "\\infty", style = 1), MathKeySpec("±", "write", "\\pm", style = 1),
                    MathKeySpec("⌫", "key", "Backspace", weight = 1.25f, style = 1, repeatable = true, contentDesc = "Удалить"),
                    MathKeySpec("↵", "key", "Enter", weight = 1.3f, style = 3, contentDesc = "Ввод")
                )
            }
        }

        val rowPadH = dp(if (isCompact) 4f else 8f)
        val rowPadV = dp(3f)
        mathPadRow1.setPadding(rowPadH, rowPadV, rowPadH, rowPadV)
        mathPadRow2.setPadding(rowPadH, rowPadV, rowPadH, rowPadV)
        mathPadRow3.setPadding(rowPadH, rowPadV, rowPadH, rowPadV)

        fun populateRow(
            row: LinearLayout,
            keys: List<MathKeySpec>,
            textDip: Float,
            allowScroll: Boolean = false,
            pinTailCount: Int = 0
        ) {
            row.removeAllViews()
            val gap = dp(if (isCompact) 1.5f else 2.5f)
            val rad = dp(8f).toFloat()
            val strokePx = dp(1f).coerceAtLeast(1)
            val slopPx = dp(8f).toFloat()
            val useScroll = allowScroll && keys.size > 11

            fun buildKeyView(spec: MathKeySpec, fixedWidthPx: Int?, inScroll: Boolean): TextView {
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
                    if (spec.contentDesc != null) contentDescription = spec.contentDesc
                    if (spec.style == 2 || spec.style == 3 || (spec.label.length == 1 && spec.label[0].isDigit())) {
                        typeface = Typeface.DEFAULT_BOLD
                    }
                    background = makeKeyBackground(bgC, pressC, bdC, rad, strokePx)
                    layoutParams = if (fixedWidthPx != null) {
                        LinearLayout.LayoutParams(fixedWidthPx, ViewGroup.LayoutParams.MATCH_PARENT).apply {
                            setMargins(gap, 0, gap, 0)
                        }
                    } else {
                        LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, spec.weight).apply {
                            setMargins(gap, 0, gap, 0)
                        }
                    }
                }

                val fireOnUp = inScroll ||
                    (spec.kind == "key" && spec.value == "Enter") ||
                    spec.kind == "blur" ||
                    spec.kind == "toggle_fx" ||
                    spec.kind == "toggle_ime"
                btn.setOnTouchListener { v, ev ->
                    when (ev.actionMasked) {
                        MotionEvent.ACTION_DOWN -> {
                            v.isPressed = true
                            v.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
                            if (!fireOnUp) {
                                cancelKeyRepeat()
                                sendMathAction(spec.kind, spec.value)
                                if (spec.repeatable) {
                                    activeRepeatView = v
                                    val isBackspace = spec.kind == "key" && spec.value == "Backspace"
                                    var ticks = 0
                                    val r = object : Runnable {
                                        override fun run() {
                                            if (!activityDestroyed && v.isAttachedToWindow && mathPadVisible && v.isPressed && activeRepeatView === v) {
                                                sendMathAction(spec.kind, spec.value)
                                                v.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
                                                ticks++
                                                val nextDelay = if (isBackspace) {
                                                    if (ticks < 5) 85L else 55L
                                                } else {
                                                    65L
                                                }
                                                mainHandler.postDelayed(this, nextDelay)
                                            } else if (activeRepeatView === v) {
                                                cancelKeyRepeat()
                                            }
                                        }
                                    }
                                    activeKeyRepeat = r
                                    mainHandler.postDelayed(r, if (isBackspace) 360L else 340L)
                                }
                            }
                            true
                        }
                        MotionEvent.ACTION_MOVE -> {
                            val inside = ev.x >= -slopPx && ev.x <= v.width + slopPx &&
                                ev.y >= -slopPx && ev.y <= v.height + slopPx
                            if (!inside && v.isPressed) {
                                v.isPressed = false
                                if (v === activeRepeatView) cancelKeyRepeat()
                            }
                            true
                        }
                        MotionEvent.ACTION_UP -> {
                            val wasPressed = v.isPressed
                            v.isPressed = false
                            if (v === activeRepeatView) cancelKeyRepeat()
                            if (fireOnUp && wasPressed) {
                                sendMathAction(spec.kind, spec.value)
                            }
                            true
                        }
                        MotionEvent.ACTION_CANCEL -> {
                            v.isPressed = false
                            if (v === activeRepeatView) cancelKeyRepeat()
                            true
                        }
                        else -> true
                    }
                }
                return btn
            }

            if (useScroll) {
                val tailCount = pinTailCount.coerceIn(0, keys.size)
                val scrollKeys = keys.subList(0, keys.size - tailCount)
                val pinnedKeys = keys.subList(keys.size - tailCount, keys.size)
                val inner = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    layoutParams = FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    )
                }
                for (spec in scrollKeys) {
                    val wPx = dp((36f * spec.weight).coerceAtLeast(34f))
                    inner.addView(buildKeyView(spec, wPx, inScroll = true))
                }
                val hsv = HorizontalScrollView(this).apply {
                    isHorizontalScrollBarEnabled = false
                    overScrollMode = View.OVER_SCROLL_NEVER
                    isFocusable = false
                    isFocusableInTouchMode = false
                    layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f)
                    addView(inner)
                }
                row.addView(hsv)
                for (spec in pinnedKeys) {
                    val wPx = dp((38f * spec.weight).coerceAtLeast(38f))
                    row.addView(buildKeyView(spec, wPx, inScroll = false))
                }
            } else {
                for (spec in keys) {
                    row.addView(buildKeyView(spec, fixedWidthPx = null, inScroll = false))
                }
            }
        }

        populateRow(mathPadRow1, row1Keys, if (isCompact) 12.5f else 13.5f)
        if (row2Keys.isNotEmpty()) {
            populateRow(mathPadRow2, row2Keys, if (isCompact) 13.5f else 14.5f, allowScroll = isCompact && mathPadFxPage)
        } else {
            mathPadRow2.removeAllViews()
        }
        if (row3Keys.isNotEmpty()) {
            populateRow(
                mathPadRow3,
                row3Keys,
                if (isCompact) 13.0f else 14.5f,
                allowScroll = isCompact && mathPadFxPage,
                pinTailCount = if (isCompact && mathPadFxPage) 2 else 0
            )
        } else {
            mathPadRow3.removeAllViews()
        }
        syncMathPadRowVisibility()
    }

    // ==================== TRANSLATION BRIDGE HANDLER ====================

    private fun parseBoundedSources(arr: JSONArray?): List<String> {
        if (arr == null || arr.length() == 0) return emptyList()
        val maxItems = minOf(arr.length(), MAX_RPC_SOURCES)
        val out = ArrayList<String>(maxItems)
        var totalChars = 0
        for (i in 0 until maxItems) {
            val s = arr.optString(i, "")
            if (totalChars + s.length > MAX_RPC_SOURCE_CHARS) break
            totalChars += s.length
            out.add(s)
        }
        return out
    }

    private fun parseBoundedExplainIds(arr: JSONArray?): List<String> {
        if (arr == null || arr.length() == 0) return emptyList()
        val maxItems = minOf(arr.length(), MAX_RPC_EXPLAIN_IDS)
        val out = ArrayList<String>(maxItems)
        for (i in 0 until maxItems) {
            val id = arr.optString(i, "").trim()
            if (id.isNotEmpty() && id.length <= MAX_RPC_EXPLAIN_ID_LEN) {
                out.add(id)
            }
        }
        return out
    }

    private fun handleBridgeMessage(
        msg: JSONObject,
        submitCancelGen: Long = engine.currentCancelGen(),
        senderUrl: String? = null
    ): JSONObject {
        return when (msg.optString("type")) {
            "translate" -> {
                val sources = parseBoundedSources(msg.optJSONArray("sources"))
                val res = engine.translate(sources, submitCancelGen)
                JSONObject().put("ok", true).put("t", res)
            }
            "cacheGet" -> {
                val sources = parseBoundedSources(msg.optJSONArray("sources"))
                val res = engine.cacheGet(sources)
                JSONObject().put("ok", true).put("t", res)
            }
            "explain" -> {
                if (!isArxivUrl(senderUrl)) {
                    return JSONObject().put("ok", false).put("error", "Explain allowed only on arXiv")
                }
                val ids = parseBoundedExplainIds(msg.optJSONArray("ids"))
                val cacheOnly = msg.optBoolean("cacheOnly", false)
                val res = engine.explain(ids, cacheOnly, submitCancelGen)
                JSONObject().put("ok", true).put("t", res)
            }
            "loadPageInk" -> {
                val key = msg.optString("key", "")
                val raw = if (key.isEmpty()) "" else runCatching { inkDraftStore.load(key) }.getOrDefault("")
                JSONObject().put("ok", true).put("raw", raw)
            }
            "settings" -> {
                JSONObject()
                    .put("targetLang", prefs.targetLang)
                    .put("autoTranslate", prefs.autoTranslate)
            }
            "invalidate" -> {
                val sources = parseBoundedSources(msg.optJSONArray("sources"))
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
        mainExtUnsub?.invoke()
        mainExtUnsub = null
        cancelBootGate?.invoke()
        cancelBootGate = null
        bootGateUnsub?.invoke()
        bootGateUnsub = null
        geminiExtUnsub?.invoke()
        geminiExtUnsub = null
        cancelPendingMainReopen()
        cancelPendingGeminiReopen()
        cancelGeminiErrorRetry()
        geminiZoomDebounceRunnable?.let { mainHandler.removeCallbacks(it) }
        geminiZoomDebounceRunnable = null
        cancelKeyRepeat()
        imeEnsureVisibleRunnable = null
        mainHandler.removeCallbacksAndMessages(null)
        settingsResizeCallback = null
        window?.decorView?.rootView?.let { ViewCompat.setOnApplyWindowInsetsListener(it, null) }
        if (::engine.isInitialized) engine.cancelActiveCalls()
        pendingActivityDelegateResult?.let { pending ->
            pendingActivityDelegateResult = null
            pending.completeExceptionally(IllegalStateException("Activity destroyed"))
        }
        if (::geckoRuntime.isInitialized && geckoRuntime.activityDelegate === geckoActivityDelegate) {
            geckoRuntime.activityDelegate = null
        }

        dismissAllSelectionActionModes()
        mainSelectionDelegate = null
        cancelInFlightGeminiShot()
        pendingFilePrompt?.let { (p, r) ->
            pendingFilePrompt = null
            runCatching { p.setDelegate(null) }
            if (!p.isComplete) r.complete(p.dismiss())
        }
        runCatching { activeDialog?.dismiss() }
        activeDialog = null
        runCatching { scalePopup?.dismiss() }
        scalePopup = null
        unregisterPenReceiver()
        if (networkCallbackRegistered) {
            runCatching { connectivityManager?.unregisterNetworkCallback(networkCallback) }
            networkCallbackRegistered = false
        }
        if (::inkHost.isInitialized) inkHost.detachGecko()

        // Detach & close GeckoSessions (NEVER call geckoRuntime.shutdown() in Activity.onDestroy!)
        destroyGeminiSession()
        geminiResizeHandle = null
        if (::mainChannel.isInitialized) mainChannel.disconnect()
        if (::inkChannel.isInitialized) inkChannel.disconnect()
        if (::geckoView.isInitialized) {
            geckoView.onWindowAttachmentChanged = null
            runCatching { geckoView.removeOnLayoutChangeListener(geckoViewLayoutListener) }
            runCatching { geckoView.releaseSession() }
        }
        if (::mainSession.isInitialized) {
            runCatching {
                (application as MatApplication).builtInExt?.let { ext ->
                    mainSession.webExtensionController.setMessageDelegate(ext, null, "matNative")
                    mainSession.webExtensionController.setMessageDelegate(ext, null, "matInk")
                }
                mainSession.navigationDelegate = null
                mainSession.progressDelegate = null
                mainSession.contentDelegate = null
                mainSession.permissionDelegate = null
                mainSession.promptDelegate = null
                mainSession.selectionActionDelegate = null
                mainSession.compositorScrollDelegate = null
                mainSession.setActive(false)
                mainSession.stop()
                if (mainSession.isOpen) mainSession.close()
            }
        }

        cacheExecutor.shutdownNow()
        fastExecutor.shutdownNow()
        netExecutor.shutdownNow()
        super.onDestroy()
    }

    companion object {
        private const val HUAWEI_PEN_DOUBLE_TAP = "com.huawei.stylus.action.BUTTON_DOUBLE_PRESSED"
        private const val MAX_RPC_SOURCES = 64
        private const val MAX_RPC_SOURCE_CHARS = 48_000
        private const val MAX_RPC_EXPLAIN_IDS = 40
        private const val MAX_RPC_EXPLAIN_ID_LEN = 64
        private val MULTI_SLASH_REGEX = Regex("/+")
        private val DATE_YMD_REGEX = Regex("""^(\d{4})-(\d{2})-(\d{2})$""")
        private val TIME_HM_REGEX = Regex("""^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$""")
        private val MIME_TYPE_REGEX = Regex("""^[A-Za-z0-9.+_-]+/[A-Za-z0-9.*+_-]+$""")
        private val NON_RETRYABLE_ERROR_REGEX = Regex(
            """(?<!\d)(?:401|403)(?!\d)|Нет ключа|Некорректный ключ|API key|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT|пауза\s+\d+с""",
            RegexOption.IGNORE_CASE
        )

        // Complete official Google ccTLD allowlist (blocks spoofed domains like google.xyz / google.io)
        private val GOOGLE_TLD_REGEX = Regex(
            """^(?:[a-z0-9-]+\.)*google\.(?:com|ac|ad|ae|al|am|as|at|az|ba|be|bf|bg|bi|bj|bs|bt|by|ca|cat|cd|cf|cg|ch|ci|cl|cm|cn|cv|cz|de|dj|dk|dm|dz|ee|es|fi|fm|fr|ga|ge|gg|gl|gm|gp|gr|gy|hn|hr|ht|hu|ie|im|iq|is|it|je|jo|kg|ki|kz|la|li|lk|lt|lu|lv|md|me|mg|mk|ml|mn|ms|mu|mv|mw|ne|nl|no|nr|nu|pl|pn|ps|pt|ro|rs|ru|rw|sc|se|sh|si|sk|sm|sn|so|sr|st|td|tg|tk|tl|tm|tn|to|tt|vg|vu|ws|co\.(?:ao|bw|ck|cr|id|il|in|jp|ke|kr|ls|ma|mz|nz|th|tz|ug|uk|uz|ve|vi|za|zm|zw)|com\.(?:af|ag|ai|ar|au|bd|bh|bn|bo|br|bz|co|cu|cy|do|ec|eg|et|fj|gh|gi|gt|hk|jm|kh|kw|lb|ly|mm|mt|mx|my|na|ng|ni|np|om|pa|pe|pg|ph|pk|pr|py|qa|sa|sb|sg|sl|sv|tj|tr|tw|ua|uy|vc|vn))$"""
        )

        private val GOOGLE_USER_CONTENT_DENY_HOSTS = setOf(
            "sites.google.com",
            "script.google.com",
            "colab.research.google.com",
            "docs.google.com",
            "drive.google.com",
            "groups.google.com",
            "mail.google.com",
            "forms.gle"
        )

        private val GEMINI_EXTRA_HOSTS = listOf(
            "g.co",
            "goo.gl",
            "accounts.youtube.com",
            "gstatic.com",
            "ggpht.com",
            "gvt1.com",
            "gvt2.com",
            "withgoogle.com",
            "recaptcha.net"
        )

        private val MAIN_AUTH_HOSTS = setOf(
            "accounts.google.com",
            "consent.google.com",
            "myaccount.google.com",
            "accounts.youtube.com",
            "appleid.apple.com",
            "challenges.cloudflare.com",
            "checkout.stripe.com",
            "billing.stripe.com",
            "hooks.stripe.com",
            "app.link.com",
            "checkout.link.com",
            "hcaptcha.com"
        )

        private val STORAGE_ACCESS_ALLOWED_HOSTS = setOf(
            "accounts.google.com",
            "accounts.youtube.com",
            "consent.google.com",
            "appleid.apple.com",
            "checkout.stripe.com",
            "stripe.com",
            "app.link.com",
            "checkout.link.com",
            "gemini.google.com"
        )
    }
}
