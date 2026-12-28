package ru.billyhargrove.matranslator

import android.content.Context
import android.graphics.Color
import android.os.Build
import android.os.SystemClock
import android.util.AttributeSet
import android.view.MotionEvent
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.input.motionprediction.MotionEventPredictor
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.max
import kotlin.math.sqrt

/**
 * Unified input router + palm rejection + low-latency 144Hz stylus ink controller wrapping WebView.
 *
 * Optimizations (v2.0):
 * - Zero MotionEvent.obtain() per finger scroll frame (4 primitive fields instead of JNI clone).
 * - Hover hit-test gated by !penDown, 10px movement deadzone, 75ms throttle, and 250ms watchdog.
 * - Pre-allocated PointerProperties/PointerCoords arrays and StringBuilder for stroke commit.
 * - Zero premature erase during PENDING_HIT; proper snapshot on quick-tap erase.
 * - Direct VisualStateCallback handoff (no extra post{}) + 450ms pending-stroke safety watchdog.
 */
class InkHostLayout @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null
) : FrameLayout(context, attrs) {

    data class ViewportMetrics(
        val epoch: Int = 1,
        val dpr: Float = 2f,
        val vvScale: Float = 1f,
        val k: Float = 2f,
        val vvLeft: Float = 0f,
        val vvTop: Float = 0f,
        val svgLeft: Float = 0f,
        val svgTop: Float = 0f,
        val vw: Float = 1000f,
        val vh: Float = 600f
    )

    data class DrawState(
        val visible: Boolean = true,
        val tool: String = "pen",        // cursor | pen | highlighter | eraser
        val colorId: String = "auto",
        val colorHex: String = "#f4f5f7",
        val widthIdx: Int = 0,
        val widthPx: Float = 2.0f,
        val dark: Boolean = true,
        val epoch: Int = 1
    )

    private var webView: WebView? = null
    private var inkOverlay: NativeInkOverlayView? = null
    private var predictor: MotionEventPredictor? = null

    @Volatile
    var inkEnabledForPage: Boolean = false

    @Volatile
    var stylusOnlyMode: Boolean = false

    @Volatile
    private var metrics = ViewportMetrics()

    @Volatile
    private var drawState = DrawState()

    // Last non-cursor stylus tool (so M-Pencil always writes even if finger is in cursor mode)
    private var lastStylusInkTool: String = "pen"
    private var previousNonEraserTool: String = "pen"
    private var pendingDoubleTapToggle: Boolean = false

    // Palm rejection state (API 31 safe, zero JNI MotionEvent clones per scroll frame)
    private var penDown = false
    private var hoverActive = false
    private var lastHoverAt = -1L
    private var rejectFingersUntil = -1L
    private var fingerStreamActive = false
    private var rejectedFingerStream = false
    private var fingerDownTime = 0L
    private var lastFingerX = 0f
    private var lastFingerY = 0f
    private var lastFingerSource = 0

    // Hover interactive hit-test cache (so stylus taps on buttons pass straight to WebView)
    private var hoverHitInFlight = false
    private var lastHoverHitAt = 0L
    private var lastHoverQueryX = -1000f
    private var lastHoverQueryY = -1000f
    private var hoverCachedInteractive = false
    private var hoverCachedX = -1000f
    private var hoverCachedY = -1000f
    private var hoverCachedAt = 0L
    private var hitTestSeq = 0L
    private val hoverHitWatchdog = Runnable { hoverHitInFlight = false }

    // Pre-allocated single-pointer scratch structures & JS builder (UI-thread only)
    private val tmpPtrProps = arrayOf(MotionEvent.PointerProperties())
    private val tmpPtrCoords = arrayOf(MotionEvent.PointerCoords())
    private val strokeJsBuilder = StringBuilder(2048)

    // Active stylus gesture state
    private enum class PenMode { DRAWING, ERASING, PASS_TO_WEB, PENDING_HIT }

    private var activePenDeviceId = -1
    private var activePenPointerId = -1
    private var activePenMode: PenMode? = null
    private var activeStrokeId = 0L
    private var activeStrokeTool = "pen"
    private var activeStrokeColorId = "auto"
    private var activeStrokeColorInt = Color.WHITE
    private var activeStrokeWidthCss = 2.0f
    private var activeStrokeMetrics = ViewportMetrics()
    private val activeSamples = ArrayList<InkGeometry.Sample>(128)
    private var smoothVelCss = 0f
    private var lastRawTimeMs = 0L
    private var lastRawCssX = 0f
    private var lastRawCssY = 0f
    private var downStartX = 0f
    private var downStartY = 0f
    private var downStartTime = 0L
    private var maxMoveDistPx = 0f
    private val pendingHitEvents = ArrayList<MotionEvent>(16)
    private var pendingHitReqId = 0L
    private var pendingHitTimeoutRunnable: Runnable? = null
    private var lastEraseCssX = Float.NaN
    private var lastEraseCssY = Float.NaN
    private val pendingEraseSegs = ArrayList<FloatArray>(16)
    private var eraseFlushScheduled = false
    private var nativeEraseStarted = false

    private var nextStrokeId = 1L

    fun attach(webView: WebView, inkOverlay: NativeInkOverlayView) {
        this.webView = webView
        this.inkOverlay = inkOverlay
        this.predictor = try {
            MotionEventPredictor.newInstance(this)
        } catch (_: Throwable) {
            null
        }
    }

    fun updateViewportMetrics(json: JSONObject) {
        val dpr = json.optDouble("dpr", 2.0).toFloat().coerceAtLeast(0.5f)
        val vvScale = json.optDouble("vvScale", 1.0).toFloat().coerceAtLeast(0.1f)
        val k = json.optDouble("k", (dpr * vvScale).toDouble()).toFloat().coerceAtLeast(0.25f)
        metrics = ViewportMetrics(
            epoch = json.optInt("epoch", metrics.epoch),
            dpr = dpr,
            vvScale = vvScale,
            k = k,
            vvLeft = json.optDouble("vvLeft", 0.0).toFloat(),
            vvTop = json.optDouble("vvTop", 0.0).toFloat(),
            svgLeft = json.optDouble("svgLeft", 0.0).toFloat(),
            svgTop = json.optDouble("svgTop", 0.0).toFloat(),
            vw = json.optDouble("vw", width.toDouble() / k).toFloat().coerceAtLeast(1f),
            vh = json.optDouble("vh", height.toDouble() / k).toFloat().coerceAtLeast(1f)
        )
    }

    fun updateDrawState(json: JSONObject) {
        val tool = json.optString("tool", drawState.tool)
        if (tool == "pen" || tool == "highlighter" || tool == "eraser") {
            lastStylusInkTool = tool
            if (tool != "eraser") previousNonEraserTool = tool
        }
        drawState = DrawState(
            visible = json.optBoolean("visible", drawState.visible),
            tool = tool,
            colorId = json.optString("colorId", drawState.colorId),
            colorHex = json.optString("colorHex", drawState.colorHex),
            widthIdx = json.optInt("widthIdx", drawState.widthIdx),
            widthPx = json.optDouble("widthPx", drawState.widthPx.toDouble()).toFloat(),
            dark = json.optBoolean("dark", drawState.dark),
            epoch = json.optInt("epoch", drawState.epoch)
        )
    }

    fun togglePenEraserFromDoubleTap() {
        if (penDown) {
            pendingDoubleTapToggle = true
            return
        }
        performDoubleTapToggle()
    }

    private fun performDoubleTapToggle() {
        pendingDoubleTapToggle = false
        val next = if (lastStylusInkTool == "eraser") previousNonEraserTool else "eraser"
        lastStylusInkTool = next
        if (next != "eraser") previousNonEraserTool = next
        val wv = webView ?: return
        val label = if (next == "eraser") "Стёрка" else if (next == "highlighter") "Маркер" else "Карандаш"
        wv.evaluateJavascript(
            "window.__matDraw && (window.__matDraw.setTool('$next', false), window.__matDraw.showToast('$label (M-Pencil)'));",
            null
        )
    }

    fun resetForNavigation() {
        cancelActivePen(discard = true)
        cancelActiveFingerStream()
        removeCallbacks(hoverHitWatchdog)
        penDown = false
        hoverActive = false
        hoverCachedInteractive = false
        hoverHitInFlight = false
        rejectedFingerStream = false
        rejectFingersUntil = -1L
        inkOverlay?.clearAll()
    }

    fun clearOverlayForRouteChange() {
        cancelActivePen(discard = true)
        removeCallbacks(hoverHitWatchdog)
        penDown = false
        hoverActive = false
        hoverCachedInteractive = false
        hoverHitInFlight = false
        rejectedFingerStream = false
        inkOverlay?.clearAll()
    }

    fun onWindowFocusLost() {
        cancelActivePen(discard = true)
        cancelActiveFingerStream()
        removeCallbacks(hoverHitWatchdog)
        penDown = false
        hoverActive = false
        hoverHitInFlight = false
        rejectedFingerStream = false
        rejectFingersUntil = -1L
    }

    override fun onDetachedFromWindow() {
        onWindowFocusLost()
        super.onDetachedFromWindow()
    }

    private fun MotionEvent.isPenAt(index: Int): Boolean {
        if (index < 0 || index >= pointerCount) return false
        val t = getToolType(index)
        return t == MotionEvent.TOOL_TYPE_STYLUS || t == MotionEvent.TOOL_TYPE_ERASER
    }

    private fun MotionEvent.findPenIndex(): Int {
        for (i in 0 until pointerCount) {
            if (isPenAt(i)) return i
        }
        return -1
    }

    private fun MotionEvent.wasPointerCanceled(): Boolean {
        if (actionMasked == MotionEvent.ACTION_CANCEL) return true
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            actionMasked == MotionEvent.ACTION_POINTER_UP &&
            (flags and MotionEvent.FLAG_CANCELED) != 0
        ) {
            return true
        }
        return false
    }

    private fun shouldRejectFingers(nowMs: Long): Boolean {
        if (stylusOnlyMode) return true
        if (penDown) return true
        if (hoverActive && (nowMs - lastHoverAt) in 0L..500L) return true
        if (nowMs < rejectFingersUntil) return true
        return false
    }

    override fun dispatchHoverEvent(e: MotionEvent): Boolean {
        if (inkEnabledForPage && drawState.visible && !penDown) {
            val idx = e.findPenIndex()
            if (idx >= 0) {
                when (e.actionMasked) {
                    MotionEvent.ACTION_HOVER_ENTER,
                    MotionEvent.ACTION_HOVER_MOVE -> {
                        hoverActive = true
                        lastHoverAt = e.eventTime
                        cancelActiveFingerStream()
                        scheduleHoverHitTest(e.getX(idx), e.getY(idx), e.eventTime)
                    }
                    MotionEvent.ACTION_HOVER_EXIT -> {
                        hoverActive = false
                        rejectFingersUntil = max(rejectFingersUntil, e.eventTime + 100L)
                    }
                }
            }
        }
        return super.dispatchHoverEvent(e)
    }

    private fun scheduleHoverHitTest(xPx: Float, yPx: Float, nowMs: Long) {
        val wv = webView ?: return
        if (penDown || hoverHitInFlight || nowMs - lastHoverHitAt < 75L) return
        if (width <= 0 || height <= 0) return
        val dx = xPx - lastHoverQueryX
        val dy = yPx - lastHoverQueryY
        if (dx * dx + dy * dy < 100f && (nowMs - hoverCachedAt) < 280L) return

        hoverHitInFlight = true
        lastHoverHitAt = nowMs
        lastHoverQueryX = xPx
        lastHoverQueryY = yPx
        removeCallbacks(hoverHitWatchdog)
        postDelayed(hoverHitWatchdog, 250L)

        val u = (xPx / width.toFloat()).coerceIn(0f, 1f)
        val v = (yPx / height.toFloat()).coerceIn(0f, 1f)
        val seq = ++hitTestSeq
        wv.evaluateJavascript("window.__matHitTest ? !!window.__matHitTest($u, $v) : false") { raw ->
            removeCallbacks(hoverHitWatchdog)
            hoverHitInFlight = false
            if (seq != hitTestSeq) return@evaluateJavascript
            hoverCachedInteractive = (raw == "true")
            hoverCachedX = xPx
            hoverCachedY = yPx
            hoverCachedAt = SystemClock.uptimeMillis()
        }
    }

    override fun dispatchTouchEvent(e: MotionEvent): Boolean {
        if (!inkEnabledForPage || !drawState.visible || webView == null || inkOverlay == null) {
            return super.dispatchTouchEvent(e)
        }

        val action = e.actionMasked
        val actionIdx = e.actionIndex

        if (action == MotionEvent.ACTION_CANCEL) {
            if (activePenMode != null) {
                predictor?.record(e)
                cancelActivePen(discard = true)
            }
            penDown = false
            rejectedFingerStream = false
            if (fingerStreamActive) {
                clearFingerTracking()
            }
            return super.dispatchTouchEvent(e)
        }

        // 1. Stylus entering (DOWN or POINTER_DOWN)
        val entering = action == MotionEvent.ACTION_DOWN || action == MotionEvent.ACTION_POINTER_DOWN
        if (entering && e.isPenAt(actionIdx)) {
            if (activePenMode != null) {
                cancelActivePen(discard = true)
            }
            cancelActiveFingerStream()
            penDown = true
            beginPenGesture(e, actionIdx)
            return true
        }

        // 2. Active stylus gesture in progress
        if (activePenMode != null) {
            if (e.deviceId != activePenDeviceId) {
                // Separate touch screen device touching while stylus is down = resting palm -> swallow!
                if (action == MotionEvent.ACTION_DOWN) rejectedFingerStream = true
                else if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) rejectedFingerStream = false
                return true
            }
            val j = e.findPointerIndex(activePenPointerId)
            if (j < 0) {
                cancelActivePen(discard = true)
                return true
            }

            val leaving = action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_POINTER_UP
            when {
                leaving && actionIdx == j -> {
                    predictor?.record(e)
                    val canceled = e.wasPointerCanceled()
                    finishPenGesture(e, j, canceled)
                    penDown = false
                    rejectFingersUntil = max(rejectFingersUntil, e.eventTime + 140L)
                    if (pendingDoubleTapToggle) performDoubleTapToggle()
                }
                action == MotionEvent.ACTION_MOVE -> {
                    movePenGesture(e, j)
                }
                else -> {
                    // Other pointer on same device while pen is down -> ignore
                }
            }
            return true
        }

        // 3. Finger / Palm filtering when no stylus is currently down
        val toolType = e.getToolType(actionIdx)
        if (toolType == MotionEvent.TOOL_TYPE_FINGER) {
            if (action == MotionEvent.ACTION_DOWN) {
                rejectedFingerStream = shouldRejectFingers(e.eventTime)
                if (rejectedFingerStream) return true
            } else if (rejectedFingerStream) {
                if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
                    rejectedFingerStream = false
                }
                return true
            }
            trackFingerEvent(e)
            return super.dispatchTouchEvent(e)
        }

        // Mouse / trackpad / other -> normal WebView routing
        return super.dispatchTouchEvent(e)
    }

    private fun trackFingerEvent(e: MotionEvent) {
        when (e.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                fingerStreamActive = true
                fingerDownTime = e.downTime
                lastFingerX = e.x
                lastFingerY = e.y
                lastFingerSource = e.source
            }
            MotionEvent.ACTION_POINTER_DOWN,
            MotionEvent.ACTION_MOVE,
            MotionEvent.ACTION_POINTER_UP -> {
                fingerStreamActive = true
                lastFingerX = e.x
                lastFingerY = e.y
            }
            MotionEvent.ACTION_UP,
            MotionEvent.ACTION_CANCEL -> {
                clearFingerTracking()
            }
        }
    }

    private fun clearFingerTracking() {
        fingerStreamActive = false
    }

    private fun cancelActiveFingerStream() {
        if (!fingerStreamActive) return
        rejectedFingerStream = true
        val cancel = MotionEvent.obtain(
            fingerDownTime,
            SystemClock.uptimeMillis(),
            MotionEvent.ACTION_CANCEL,
            lastFingerX,
            lastFingerY,
            0
        )
        cancel.source = lastFingerSource
        clearFingerTracking()
        super.dispatchTouchEvent(cancel)
        cancel.recycle()
    }

    private fun beginPenGesture(e: MotionEvent, idx: Int) {
        activePenDeviceId = e.deviceId
        activePenPointerId = e.getPointerId(idx)
        val xPx = e.getX(idx)
        val yPx = e.getY(idx)
        downStartX = xPx
        downStartY = yPx
        downStartTime = e.eventTime
        maxMoveDistPx = 0f

        val isHardwareEraser = e.getToolType(idx) == MotionEvent.TOOL_TYPE_ERASER
        val nowUptime = SystemClock.uptimeMillis()
        val dxH = xPx - hoverCachedX
        val dyH = yPx - hoverCachedY
        val hoverFresh = (nowUptime - hoverCachedAt) <= 350L && (dxH * dxH + dyH * dyH) <= 1296f // 36px^2

        if (hoverFresh && hoverCachedInteractive) {
            activePenMode = PenMode.PASS_TO_WEB
            dispatchSinglePointerToWeb(e, idx, MotionEvent.ACTION_DOWN)
            return
        }

        activeStrokeTool = if (isHardwareEraser) "eraser" else lastStylusInkTool

        if (hoverFresh && !hoverCachedInteractive) {
            startInkOrErase(e, idx, immediate = true)
        } else {
            activePenMode = PenMode.PENDING_HIT
            clearPendingHitEvents()
            pendingHitEvents.add(obtainSinglePointerEvent(e, idx, MotionEvent.ACTION_DOWN))
            startInkOrErase(e, idx, immediate = false)
            fireAsyncDownHitTest(xPx, yPx)
        }
    }

    private fun fireAsyncDownHitTest(xPx: Float, yPx: Float) {
        val wv = webView ?: return
        if (width <= 0 || height <= 0) {
            commitPendingHitToInk()
            return
        }
        val reqId = ++pendingHitReqId
        val u = (xPx / width.toFloat()).coerceIn(0f, 1f)
        val v = (yPx / height.toFloat()).coerceIn(0f, 1f)

        cancelPendingHitTimeout()
        val timeout = Runnable {
            if (reqId == pendingHitReqId && activePenMode == PenMode.PENDING_HIT) {
                commitPendingHitToInk()
            }
        }
        pendingHitTimeoutRunnable = timeout
        postDelayed(timeout, 110L)

        wv.evaluateJavascript("window.__matHitTest ? !!window.__matHitTest($u, $v) : false") { raw ->
            if (reqId != pendingHitReqId || activePenMode != PenMode.PENDING_HIT) return@evaluateJavascript
            cancelPendingHitTimeout()
            val isInteractive = (raw == "true")
            if (isInteractive && maxMoveDistPx <= 28f) {
                inkOverlay?.cancelActive()
                if (activeStrokeTool == "eraser" && nativeEraseStarted) {
                    nativeEraseStarted = false
                    wv.evaluateJavascript("window.__matDraw && window.__matDraw.endNativeErase(false);", null)
                }
                pendingEraseSegs.clear()
                activeSamples.clear()
                activePenMode = PenMode.PASS_TO_WEB
                for (ev in pendingHitEvents) {
                    super.dispatchTouchEvent(ev)
                    ev.recycle()
                }
                pendingHitEvents.clear()
            } else {
                commitPendingHitToInk()
            }
        }
    }

    private fun commitPendingHitToInk() {
        cancelPendingHitTimeout()
        if (activePenMode != PenMode.PENDING_HIT) return
        activePenMode = if (activeStrokeTool == "eraser") PenMode.ERASING else PenMode.DRAWING
        clearPendingHitEvents()
        if (activeStrokeTool == "eraser") {
            if (!nativeEraseStarted) {
                nativeEraseStarted = true
                webView?.evaluateJavascript("window.__matDraw && window.__matDraw.beginNativeErase();", null)
            }
            flushEraseNow()
        } else if (activeSamples.isNotEmpty()) {
            renderCurrentWet(predictedSample = null)
        }
    }

    private fun cancelPendingHitTimeout() {
        pendingHitTimeoutRunnable?.let { removeCallbacks(it) }
        pendingHitTimeoutRunnable = null
    }

    private fun startInkOrErase(e: MotionEvent, idx: Int, immediate: Boolean) {
        try { requestUnbufferedDispatch(e) } catch (_: Throwable) {}
        if (immediate) {
            activePenMode = if (activeStrokeTool == "eraser") PenMode.ERASING else PenMode.DRAWING
        }
        activeStrokeMetrics = metrics
        val m = activeStrokeMetrics
        val xPx = e.getX(idx)
        val yPx = e.getY(idx)
        val cssX = pxToSvgX(xPx, m)
        val cssY = pxToSvgY(yPx, m)

        if (activeStrokeTool == "eraser") {
            lastEraseCssX = cssX
            lastEraseCssY = cssY
            pendingEraseSegs.clear()
            pendingEraseSegs.add(floatArrayOf(cssX, cssY, cssX, cssY))
            if (immediate) {
                nativeEraseStarted = true
                webView?.evaluateJavascript("window.__matDraw && window.__matDraw.beginNativeErase();", null)
                scheduleEraseFlush()
            } else {
                nativeEraseStarted = false
            }
            return
        }

        activeStrokeId = nextStrokeId++
        activeStrokeColorId = drawState.colorId
        activeStrokeColorInt = parseHexColor(drawState.colorHex, if (drawState.dark) Color.WHITE else Color.BLACK)
        activeStrokeWidthCss = drawState.widthPx
        activeSamples.clear()
        smoothVelCss = 0f
        lastRawTimeMs = e.eventTime
        lastRawCssX = cssX
        lastRawCssY = cssY

        predictor?.record(e)
        val rCss = InkGeometry.computeCssRadius(activeStrokeWidthCss, 0f, e.getPressure(idx), hasPhysicalPressure = true)
        activeSamples.add(InkGeometry.Sample(xPx, yPx, rCss * m.k, cssX, cssY, rCss))
        if (immediate) {
            renderCurrentWet(predictedSample = null)
        }
    }

    private fun movePenGesture(e: MotionEvent, idx: Int) {
        val xPx = e.getX(idx)
        val yPx = e.getY(idx)
        val dx0 = xPx - downStartX
        val dy0 = yPx - downStartY
        val dStart = sqrt(dx0 * dx0 + dy0 * dy0)
        if (dStart > maxMoveDistPx) maxMoveDistPx = dStart

        when (activePenMode) {
            PenMode.PASS_TO_WEB -> {
                dispatchSinglePointerToWeb(e, idx, MotionEvent.ACTION_MOVE)
                return
            }
            PenMode.PENDING_HIT -> {
                if (pendingHitEvents.size < 24) {
                    pendingHitEvents.add(obtainSinglePointerEvent(e, idx, MotionEvent.ACTION_MOVE))
                }
                if (maxMoveDistPx > 20f) {
                    commitPendingHitToInk()
                }
            }
            else -> Unit
        }

        val m = activeStrokeMetrics
        if (activeStrokeTool == "eraser") {
            val hist = e.historySize
            for (h in 0 until hist) {
                val hx = pxToSvgX(e.getHistoricalX(idx, h), m)
                val hy = pxToSvgY(e.getHistoricalY(idx, h), m)
                queueEraseTo(hx, hy, schedule = (activePenMode == PenMode.ERASING))
            }
            queueEraseTo(pxToSvgX(xPx, m), pxToSvgY(yPx, m), schedule = (activePenMode == PenMode.ERASING))
            return
        }

        predictor?.record(e)
        val hist = e.historySize
        for (h in 0 until hist) {
            appendPenSample(
                xPx = e.getHistoricalX(idx, h),
                yPx = e.getHistoricalY(idx, h),
                pressure = e.getHistoricalPressure(idx, h),
                timeMs = e.getHistoricalEventTime(h)
            )
        }
        appendPenSample(xPx, yPx, e.getPressure(idx), e.eventTime)

        if (activePenMode == PenMode.DRAWING) {
            val predSample = buildPredictedSample(idx)
            renderCurrentWet(predSample)
        }
    }

    private fun buildPredictedSample(penPointerIdx: Int): InkGeometry.Sample? {
        val predEvent = try { predictor?.predict() } catch (_: Throwable) { null } ?: return null
        try {
            val pi = predEvent.findPointerIndex(activePenPointerId).let {
                if (it >= 0) it else if (penPointerIdx < predEvent.pointerCount) penPointerIdx else 0
            }
            if (pi < 0 || pi >= predEvent.pointerCount) return null
            val px = predEvent.getX(pi)
            val py = predEvent.getY(pi)
            val last = activeSamples.lastOrNull() ?: return null
            val dx = px - last.xPx
            val dy = py - last.yPx
            val distSq = dx * dx + dy * dy
            if (distSq < 2.25f || distSq > 3600f) return null
            val m = activeStrokeMetrics
            return InkGeometry.Sample(
                xPx = px,
                yPx = py,
                rPx = last.rPx,
                xCss = pxToSvgX(px, m),
                yCss = pxToSvgY(py, m),
                rCss = last.rCss
            )
        } finally {
            predEvent.recycle()
        }
    }

    private fun appendPenSample(xPx: Float, yPx: Float, pressure: Float, timeMs: Long) {
        val m = activeStrokeMetrics
        val cssX = pxToSvgX(xPx, m)
        val cssY = pxToSvgY(yPx, m)
        val dt = max(1.5f, (timeMs - lastRawTimeMs).toFloat())
        val rdx = cssX - lastRawCssX
        val rdy = cssY - lastRawCssY
        val rawDistCss = sqrt(rdx * rdx + rdy * rdy)
        val instVel = rawDistCss / dt
        smoothVelCss = smoothVelCss * 0.62f + instVel * 0.38f
        lastRawTimeMs = timeMs
        lastRawCssX = cssX
        lastRawCssY = cssY

        val prev = activeSamples.lastOrNull() ?: return
        val pdx = cssX - prev.xCss
        val pdy = cssY - prev.yCss
        if (pdx * pdx + pdy * pdy < 1.3225f) return // 1.15^2

        val alpha = 0.72f
        val sxCss = prev.xCss + pdx * alpha
        val syCss = prev.yCss + pdy * alpha
        val rTarget = InkGeometry.computeCssRadius(activeStrokeWidthCss, smoothVelCss, pressure, hasPhysicalPressure = true)
        val srCss = prev.rCss * 0.35f + rTarget * 0.65f
        activeSamples.add(
            InkGeometry.Sample(
                xPx = svgToPxX(sxCss, m),
                yPx = svgToPxY(syCss, m),
                rPx = srCss * m.k,
                xCss = sxCss,
                yCss = syCss,
                rCss = srCss
            )
        )
    }

    private fun finishPenGesture(e: MotionEvent, idx: Int, canceled: Boolean) {
        if (canceled) {
            cancelActivePen(discard = true)
            return
        }

        val mode = activePenMode
        if (mode == PenMode.PASS_TO_WEB) {
            dispatchSinglePointerToWeb(e, idx, MotionEvent.ACTION_UP)
            resetActivePenVars()
            return
        }

        // Quick tap while hit-test is still pending: verify before committing dot or erase!
        if (mode == PenMode.PENDING_HIT && maxMoveDistPx <= 32f && (e.eventTime - downStartTime) <= 450L) {
            pendingHitReqId++
            cancelPendingHitTimeout()
            val upCopy = obtainSinglePointerEvent(e, idx, MotionEvent.ACTION_UP)
            val downCopy = pendingHitEvents.firstOrNull()?.let { MotionEvent.obtain(it) }
            val strokeSnapshot = ArrayList(activeSamples)
            val eraseSnapshot = ArrayList(pendingEraseSegs)
            val sId = activeStrokeId
            val sTool = activeStrokeTool
            val sColorId = activeStrokeColorId
            val sColorInt = activeStrokeColorInt
            val sWidthCss = activeStrokeWidthCss
            val sMetrics = activeStrokeMetrics
            val eraseWasStarted = nativeEraseStarted
            val u = (e.getX(idx) / max(1, width).toFloat()).coerceIn(0f, 1f)
            val v = (e.getY(idx) / max(1, height).toFloat()).coerceIn(0f, 1f)
            resetActivePenVars()

            val wv = webView
            if (wv != null) {
                wv.evaluateJavascript("window.__matHitTest ? !!window.__matHitTest($u, $v) : false") { raw ->
                    if (raw == "true") {
                        inkOverlay?.cancelActive()
                        if (sTool == "eraser" && eraseWasStarted) {
                            wv.evaluateJavascript("window.__matDraw && window.__matDraw.endNativeErase(false);", null)
                        }
                        if (downCopy != null) {
                            super.dispatchTouchEvent(downCopy)
                            downCopy.recycle()
                        }
                        super.dispatchTouchEvent(upCopy)
                        upCopy.recycle()
                    } else {
                        downCopy?.recycle()
                        upCopy.recycle()
                        if (sTool == "eraser") {
                            if (!eraseWasStarted) {
                                wv.evaluateJavascript("window.__matDraw && window.__matDraw.beginNativeErase();", null)
                            }
                            flushEraseSegments(eraseSnapshot, sMetrics)
                            wv.evaluateJavascript("window.__matDraw && window.__matDraw.endNativeErase(true);", null)
                        } else {
                            commitStrokeToWeb(sId, sTool, sColorId, sColorInt, sWidthCss, sMetrics, strokeSnapshot)
                        }
                    }
                }
                return
            } else {
                downCopy?.recycle()
                upCopy.recycle()
            }
        }

        if (activeStrokeTool == "eraser") {
            if (!nativeEraseStarted) {
                nativeEraseStarted = true
                webView?.evaluateJavascript("window.__matDraw && window.__matDraw.beginNativeErase();", null)
            }
            queueEraseTo(pxToSvgX(e.getX(idx), activeStrokeMetrics), pxToSvgY(e.getY(idx), activeStrokeMetrics), schedule = false)
            flushEraseNow()
            webView?.evaluateJavascript("window.__matDraw && window.__matDraw.endNativeErase(true);", null)
            resetActivePenVars()
            return
        }

        appendPenSample(e.getX(idx), e.getY(idx), e.getPressure(idx), e.eventTime)
        commitStrokeToWeb(
            activeStrokeId,
            activeStrokeTool,
            activeStrokeColorId,
            activeStrokeColorInt,
            activeStrokeWidthCss,
            activeStrokeMetrics,
            ArrayList(activeSamples)
        )
        resetActivePenVars()
    }

    private fun commitStrokeToWeb(
        strokeId: Long,
        tool: String,
        colorId: String,
        colorInt: Int,
        widthCss: Float,
        m: ViewportMetrics,
        samples: List<InkGeometry.Sample>
    ) {
        if (samples.isEmpty()) {
            inkOverlay?.cancelActive()
            return
        }
        val style = NativeInkOverlayView.StrokeStyle(
            isHighlighter = tool == "highlighter",
            colorInt = colorInt,
            strokeWidthPx = if (tool == "highlighter") widthCss * 5.2f * m.k else widthCss * m.k
        )
        val finalFrame = NativeInkOverlayView.WetFrame(strokeId, style, samples, predicted = null)
        inkOverlay?.moveActiveToPending(finalFrame)

        val wv = webView ?: return
        val sb = strokeJsBuilder
        sb.setLength(0)
        sb.append("(function(){if(!window.__matDraw)return false;var r=window.__matDraw.commitNativeStroke({id:")
        sb.append(strokeId)
        sb.append(",epoch:")
        sb.append(m.epoch)
        sb.append(",tool:")
        sb.append(JSONObject.quote(tool))
        sb.append(",colorId:")
        sb.append(JSONObject.quote(colorId))
        sb.append(",width:")
        appendFixed2(sb, widthCss)
        sb.append(",points:[")
        for (i in samples.indices) {
            if (i > 0) sb.append(',')
            val s = samples[i]
            sb.append('[')
            appendFixed2(sb, s.xCss)
            sb.append(',')
            appendFixed2(sb, s.yCss)
            sb.append(',')
            appendFixed2(sb, s.rCss)
            sb.append(']')
        }
        sb.append("]});return !!(r&&r.ok);})()")

        val safetyClear = Runnable { inkOverlay?.clearPendingStroke(strokeId) }
        postDelayed(safetyClear, 450L)

        wv.evaluateJavascript(sb.toString()) { raw ->
            if (raw != "true") {
                removeCallbacks(safetyClear)
                inkOverlay?.clearPendingStroke(strokeId)
                return@evaluateJavascript
            }
            wv.postVisualStateCallback(strokeId, object : WebView.VisualStateCallback() {
                override fun onComplete(requestId: Long) {
                    removeCallbacks(safetyClear)
                    inkOverlay?.clearPendingStroke(requestId)
                }
            })
        }
    }

    private fun appendFixed2(sb: StringBuilder, v: Float) {
        val scaled = Math.round(v * 100f)
        if (scaled < 0) sb.append('-')
        val absScaled = kotlin.math.abs(scaled)
        sb.append(absScaled / 100)
        val frac = absScaled % 100
        if (frac != 0) {
            sb.append('.')
            if (frac < 10) sb.append('0')
            sb.append(frac)
        }
    }

    private fun cancelActivePen(discard: Boolean) {
        val mode = activePenMode ?: return
        if (mode == PenMode.PASS_TO_WEB) {
            val cancelEv = MotionEvent.obtain(
                downStartTime,
                SystemClock.uptimeMillis(),
                MotionEvent.ACTION_CANCEL,
                downStartX,
                downStartY,
                0
            )
            super.dispatchTouchEvent(cancelEv)
            cancelEv.recycle()
        } else if (discard) {
            inkOverlay?.cancelActive()
            if (activeStrokeTool == "eraser") {
                pendingEraseSegs.clear()
                if (nativeEraseStarted) {
                    webView?.evaluateJavascript("window.__matDraw && window.__matDraw.endNativeErase(false);", null)
                }
            }
        }
        resetActivePenVars()
    }

    private fun resetActivePenVars() {
        cancelPendingHitTimeout()
        pendingHitReqId++
        penDown = false
        activePenMode = null
        activePenDeviceId = -1
        activePenPointerId = -1
        nativeEraseStarted = false
        activeSamples.clear()
        lastEraseCssX = Float.NaN
        lastEraseCssY = Float.NaN
        pendingEraseSegs.clear()
        clearPendingHitEvents()
    }

    private fun clearPendingHitEvents() {
        for (ev in pendingHitEvents) ev.recycle()
        pendingHitEvents.clear()
    }

    private fun renderCurrentWet(predictedSample: InkGeometry.Sample?) {
        val m = activeStrokeMetrics
        val style = NativeInkOverlayView.StrokeStyle(
            isHighlighter = activeStrokeTool == "highlighter",
            colorInt = activeStrokeColorInt,
            strokeWidthPx = if (activeStrokeTool == "highlighter") activeStrokeWidthCss * 5.2f * m.k else activeStrokeWidthCss * m.k
        )
        inkOverlay?.renderWet(
            NativeInkOverlayView.WetFrame(
                strokeId = activeStrokeId,
                style = style,
                samples = ArrayList(activeSamples),
                predicted = predictedSample
            )
        )
    }

    private fun queueEraseTo(cssX: Float, cssY: Float, schedule: Boolean = true) {
        if (!lastEraseCssX.isNaN()) {
            pendingEraseSegs.add(floatArrayOf(lastEraseCssX, lastEraseCssY, cssX, cssY))
            if (schedule) scheduleEraseFlush()
        }
        lastEraseCssX = cssX
        lastEraseCssY = cssY
    }

    private fun scheduleEraseFlush() {
        if (eraseFlushScheduled) return
        eraseFlushScheduled = true
        postOnAnimation {
            eraseFlushScheduled = false
            flushEraseNow()
        }
    }

    private fun flushEraseNow() {
        if (pendingEraseSegs.isEmpty()) return
        val batch = ArrayList(pendingEraseSegs)
        pendingEraseSegs.clear()
        flushEraseSegments(batch, activeStrokeMetrics)
    }

    private fun flushEraseSegments(segs: List<FloatArray>, m: ViewportMetrics) {
        if (segs.isEmpty()) return
        val arr = JSONArray()
        for (seg in segs) {
            val item = JSONArray()
            item.put(seg[0].toDouble())
            item.put(seg[1].toDouble())
            item.put(seg[2].toDouble())
            item.put(seg[3].toDouble())
            arr.put(item)
        }
        val radiusCss = max(10f, 14f / m.vvScale)
        webView?.evaluateJavascript(
            "window.__matDraw && window.__matDraw.eraseNativeSegments($arr, $radiusCss);",
            null
        )
    }

    private fun obtainSinglePointerEvent(src: MotionEvent, idx: Int, targetAction: Int): MotionEvent {
        src.getPointerProperties(idx, tmpPtrProps[0])
        src.getPointerCoords(idx, tmpPtrCoords[0])
        return MotionEvent.obtain(
            src.downTime,
            src.eventTime,
            targetAction,
            1,
            tmpPtrProps,
            tmpPtrCoords,
            src.metaState,
            src.buttonState,
            src.xPrecision,
            src.yPrecision,
            src.deviceId,
            src.edgeFlags,
            src.source,
            src.flags
        )
    }

    private fun dispatchSinglePointerToWeb(src: MotionEvent, idx: Int, targetAction: Int) {
        val ev = obtainSinglePointerEvent(src, idx, targetAction)
        super.dispatchTouchEvent(ev)
        ev.recycle()
    }

    // Exact coordinate math: q = p / k + V - R
    private fun pxToSvgX(xPx: Float, m: ViewportMetrics): Float = xPx / m.k + m.vvLeft - m.svgLeft
    private fun pxToSvgY(yPx: Float, m: ViewportMetrics): Float = yPx / m.k + m.vvTop - m.svgTop
    private fun svgToPxX(xCss: Float, m: ViewportMetrics): Float = (xCss + m.svgLeft - m.vvLeft) * m.k
    private fun svgToPxY(yCss: Float, m: ViewportMetrics): Float = (yCss + m.svgTop - m.vvTop) * m.k

    private fun parseHexColor(hex: String, fallback: Int): Int {
        return try {
            Color.parseColor(hex)
        } catch (_: Exception) {
            fallback
        }
    }
}
