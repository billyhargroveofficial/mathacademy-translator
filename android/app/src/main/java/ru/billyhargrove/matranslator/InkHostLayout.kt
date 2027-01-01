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
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.sqrt

/**
 * Unified input router + palm rejection + zero-alloc 144Hz stylus ink controller wrapping WebView.
 *
 * Wave 2 Hardening:
 * - Primitive FloatArray StrokeBuffer (0 per-sample boxing, 0 O(N^2) ArrayList copies per move).
 * - Cached StrokeStyle once per stroke.
 * - Synthetic ACTION_CANCEL (deviceId == 0) properly cancels activePenMode (prevents touch wedge).
 * - resetForNavigation() resets metrics.epoch = 0; rebaseActiveStrokeToMetrics(fresh) prevents stale-epoch drop.
 * - trackFingerEvent excludes departing actionIndex on ACTION_POINTER_UP.
 * - navSeq guards async quick-tap hit-test against cross-navigation leaks.
 * - Explicitly swallows TOOL_TYPE_PALM on Android 14+ (API 34+).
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
        val tool: String = "pen",
        val colorId: String = "auto",
        val colorHex: String = "#f4f5f7",
        val widthIdx: Int = 0,
        val widthPx: Float = 2.0f,
        val dark: Boolean = true,
        val epoch: Int = 1
    )

    private class StrokeBuffer(initialCap: Int = 256) {
        var xPx = FloatArray(initialCap)
        var yPx = FloatArray(initialCap)
        var rPx = FloatArray(initialCap)
        var xCss = FloatArray(initialCap)
        var yCss = FloatArray(initialCap)
        var rCss = FloatArray(initialCap)
        var size = 0

        fun clear() {
            size = 0
        }

        fun add(xp: Float, yp: Float, rp: Float, xc: Float, yc: Float, rc: Float) {
            val i = size
            if (i >= xPx.size) {
                val next = xPx.size shl 1
                xPx = xPx.copyOf(next)
                yPx = yPx.copyOf(next)
                rPx = rPx.copyOf(next)
                xCss = xCss.copyOf(next)
                yCss = yCss.copyOf(next)
                rCss = rCss.copyOf(next)
            }
            xPx[i] = xp
            yPx[i] = yp
            rPx[i] = rp
            xCss[i] = xc
            yCss[i] = yc
            rCss[i] = rc
            size = i + 1
        }

        fun snapshot(): StrokeBuffer {
            val n = size
            val copy = StrokeBuffer(max(1, n))
            if (n > 0) {
                System.arraycopy(xPx, 0, copy.xPx, 0, n)
                System.arraycopy(yPx, 0, copy.yPx, 0, n)
                System.arraycopy(rPx, 0, copy.rPx, 0, n)
                System.arraycopy(xCss, 0, copy.xCss, 0, n)
                System.arraycopy(yCss, 0, copy.yCss, 0, n)
                System.arraycopy(rCss, 0, copy.rCss, 0, n)
                copy.size = n
            }
            return copy
        }
    }

    private var webView: WebView? = null
    private var inkOverlay: NativeInkOverlayView? = null
    private var predictor: MotionEventPredictor? = null

    @Volatile
    var inkEnabledForPage: Boolean = false
        set(value) {
            field = value
            if (!value) {
                navSeq++
                if (activePenMode != null) cancelActivePen(discard = true)
            }
        }

    @Volatile
    var stylusOnlyMode: Boolean = false

    @Volatile
    var drawBridgeReady: Boolean = false

    @Volatile
    private var metrics = ViewportMetrics()

    @Volatile
    private var drawState = DrawState()

    private var lastStylusInkTool: String = "pen"
    private var previousNonEraserTool: String = "pen"
    private var pendingDoubleTapToggle: Boolean = false
    private var navSeq = 0L

    // Palm rejection state (zero JNI MotionEvent clones per scroll frame)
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
    private var lastFingerDeviceId = 0
    private var lastFingerPointerId = 0
    private var lastFingerToolType = MotionEvent.TOOL_TYPE_FINGER

    // Hover interactive hit-test cache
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

    private enum class PenMode { DRAWING, ERASING, PASS_TO_WEB, PENDING_HIT }

    private var activePenDeviceId = -1
    private var activePenPointerId = -1
    private var activePenSource = 0
    private var activePenToolType = MotionEvent.TOOL_TYPE_STYLUS
    private var activePenMode: PenMode? = null
    private var activeStrokeId = 0L
    private var activeStrokeTool = "pen"
    private var activeStrokeColorId = "auto"
    private var activeStrokeColorInt = Color.WHITE
    private var activeStrokeWidthCss = 2.0f
    private var activeStrokeMetrics = ViewportMetrics()
    private var activeStrokeStyle = NativeInkOverlayView.StrokeStyle(false, Color.WHITE, 4f)
    private val activeBuf = StrokeBuffer(256)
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
    private val eraseFlushRunnable = Runnable {
        eraseFlushScheduled = false
        flushEraseNow()
    }

    private var nextStrokeId = 1L
    private var predictorStreamActive = false

    private fun safeRecordPredictor(e: MotionEvent) {
        try {
            predictor?.record(e)
        } catch (_: Throwable) {
            predictorStreamActive = false
        }
    }

    fun attach(webView: WebView, inkOverlay: NativeInkOverlayView) {
        this.webView = webView
        this.inkOverlay = inkOverlay
        this.predictor = try {
            MotionEventPredictor.newInstance(this)
        } catch (_: Throwable) {
            null
        }
    }

    fun detachWebView() {
        resetForNavigation()
        this.webView = null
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
        val visible = json.optBoolean("visible", drawState.visible)
        val epoch = json.optInt("epoch", drawState.epoch)
        drawState = DrawState(
            visible = visible,
            tool = tool,
            colorId = json.optString("colorId", drawState.colorId),
            colorHex = json.optString("colorHex", drawState.colorHex),
            widthIdx = json.optInt("widthIdx", drawState.widthIdx),
            widthPx = json.optDouble("widthPx", drawState.widthPx.toDouble()).toFloat(),
            dark = json.optBoolean("dark", drawState.dark),
            epoch = epoch
        )
        if (epoch > 0) drawBridgeReady = true
        if (!visible) {
            navSeq++
            if (activePenMode != null) cancelActivePen(discard = true)
            inkOverlay?.clearAll()
        }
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

    fun resetForNavigation(clearOverlay: Boolean = true) {
        navSeq++
        drawBridgeReady = false
        cancelActivePen(discard = true)
        val wasFinger = fingerStreamActive
        cancelActiveFingerStream()
        removeCallbacks(hoverHitWatchdog)
        hitTestSeq++
        metrics = metrics.copy(epoch = 0)
        penDown = false
        hoverActive = false
        hoverCachedInteractive = false
        hoverHitInFlight = false
        if (!wasFinger) rejectedFingerStream = false
        rejectFingersUntil = -1L
        if (clearOverlay) inkOverlay?.clearAll()
    }

    fun clearOverlayForRouteChange() {
        navSeq++
        drawBridgeReady = false
        cancelActivePen(discard = true)
        removeCallbacks(hoverHitWatchdog)
        hitTestSeq++
        metrics = metrics.copy(epoch = 0)
        penDown = false
        hoverActive = false
        hoverCachedInteractive = false
        hoverHitInFlight = false
        inkOverlay?.clearAll()
    }

    fun onWindowFocusLost() {
        navSeq++
        cancelActivePen(discard = true)
        val wasFinger = fingerStreamActive
        cancelActiveFingerStream()
        removeCallbacks(hoverHitWatchdog)
        hitTestSeq++
        penDown = false
        hoverActive = false
        hoverHitInFlight = false
        if (!wasFinger) rejectedFingerStream = false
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
        wv.evaluateJavascript("window.__matHitTest ? !!window.__matHitTest($u, $v) : true") { raw ->
            if (seq != hitTestSeq) return@evaluateJavascript
            removeCallbacks(hoverHitWatchdog)
            hoverHitInFlight = false
            hoverCachedInteractive = (raw == "true")
            hoverCachedX = xPx
            hoverCachedY = yPx
            hoverCachedAt = SystemClock.uptimeMillis()
        }
    }

    override fun dispatchTouchEvent(e: MotionEvent): Boolean {
        if (!inkEnabledForPage || !drawBridgeReady || !drawState.visible || webView == null || inkOverlay == null) {
            if (activePenMode != null) {
                cancelActivePen(discard = true)
                return true
            }
            return super.dispatchTouchEvent(e)
        }

        if (e.pointerCount <= 0) return super.dispatchTouchEvent(e)
        val action = e.actionMasked
        val actionIdx = e.actionIndex.coerceIn(0, e.pointerCount - 1)

        // Device-scoped ACTION_CANCEL: ignore touchscreen hardware palm-rejection (deviceId > 0 != activePen),
        // but ALWAYS honor synthetic framework ACTION_CANCEL (deviceId <= 0) or matching pen device!
        if (action == MotionEvent.ACTION_CANCEL) {
            if (activePenMode != null) {
                if (e.deviceId > 0 && e.deviceId != activePenDeviceId && !e.isPenAt(0)) {
                    rejectedFingerStream = false
                    if (fingerStreamActive) {
                        clearFingerTracking()
                        return super.dispatchTouchEvent(e)
                    }
                    return true
                }
                if (predictorStreamActive && e.deviceId == activePenDeviceId) safeRecordPredictor(e)
                predictorStreamActive = false
                cancelActivePen(discard = true)
                return true
            }
            if (rejectedFingerStream) {
                rejectedFingerStream = false
                return true
            }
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
                    if (predictorStreamActive) safeRecordPredictor(e)
                    predictorStreamActive = false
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
                    if (action == MotionEvent.ACTION_POINTER_DOWN) rejectedFingerStream = true
                }
            }
            return true
        }

        // 3. Finger / Palm filtering when no stylus is currently down
        var hasPalm = false
        for (i in 0 until e.pointerCount) {
            if (e.getToolType(i) == TOOL_TYPE_PALM) {
                hasPalm = true
                break
            }
        }
        if (hasPalm) {
            if (fingerStreamActive) cancelActiveFingerStream()
            if (action == MotionEvent.ACTION_DOWN || action == MotionEvent.ACTION_POINTER_DOWN) rejectedFingerStream = true
            else if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) rejectedFingerStream = false
            return true
        }
        val toolType = e.getToolType(actionIdx)
        val isFingerTouch = toolType == MotionEvent.TOOL_TYPE_FINGER ||
            (toolType == MotionEvent.TOOL_TYPE_UNKNOWN &&
                (e.source and android.view.InputDevice.SOURCE_TOUCHSCREEN) == android.view.InputDevice.SOURCE_TOUCHSCREEN)
        if (isFingerTouch) {
            if (action == MotionEvent.ACTION_DOWN) {
                rejectedFingerStream = shouldRejectFingers(e.eventTime)
                if (rejectedFingerStream) return true
            } else if (rejectedFingerStream || !fingerStreamActive) {
                if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
                    rejectedFingerStream = false
                } else {
                    rejectedFingerStream = true
                }
                return true
            }
            trackFingerEvent(e)
            return super.dispatchTouchEvent(e)
        }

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
                lastFingerDeviceId = e.deviceId
                lastFingerPointerId = e.getPointerId(0)
                lastFingerToolType = e.getToolType(0)
            }
            MotionEvent.ACTION_POINTER_DOWN,
            MotionEvent.ACTION_MOVE -> {
                fingerStreamActive = true
                val idx = e.findPointerIndex(lastFingerPointerId).takeIf { it >= 0 } ?: 0
                lastFingerX = e.getX(idx)
                lastFingerY = e.getY(idx)
                lastFingerPointerId = e.getPointerId(idx)
                lastFingerToolType = e.getToolType(idx)
            }
            MotionEvent.ACTION_POINTER_UP -> {
                val upIdx = e.actionIndex
                fun isTrackedTouchTool(t: Int): Boolean =
                    t == MotionEvent.TOOL_TYPE_FINGER || t == MotionEvent.TOOL_TYPE_UNKNOWN
                var idx = e.findPointerIndex(lastFingerPointerId)
                if (idx < 0 || idx == upIdx || !isTrackedTouchTool(e.getToolType(idx))) {
                    idx = -1
                    for (i in 0 until e.pointerCount) {
                        if (i != upIdx && isTrackedTouchTool(e.getToolType(i))) {
                            idx = i
                            break
                        }
                    }
                }
                if (idx >= 0) {
                    fingerStreamActive = true
                    lastFingerX = e.getX(idx)
                    lastFingerY = e.getY(idx)
                    lastFingerPointerId = e.getPointerId(idx)
                    lastFingerToolType = e.getToolType(idx)
                } else {
                    clearFingerTracking()
                }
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
        tmpPtrProps[0].clear()
        tmpPtrProps[0].id = lastFingerPointerId
        tmpPtrProps[0].toolType = lastFingerToolType
        tmpPtrCoords[0].clear()
        tmpPtrCoords[0].x = lastFingerX
        tmpPtrCoords[0].y = lastFingerY
        val cancel = MotionEvent.obtain(
            fingerDownTime,
            SystemClock.uptimeMillis(),
            MotionEvent.ACTION_CANCEL,
            1,
            tmpPtrProps,
            tmpPtrCoords,
            0,
            0,
            1f,
            1f,
            lastFingerDeviceId,
            0,
            lastFingerSource,
            0
        )
        clearFingerTracking()
        super.dispatchTouchEvent(cancel)
        cancel.recycle()
    }

    private fun beginPenGesture(e: MotionEvent, idx: Int) {
        activePenDeviceId = e.deviceId
        activePenPointerId = e.getPointerId(idx)
        activePenSource = e.source
        activePenToolType = e.getToolType(idx)
        val xPx = e.getX(idx)
        val yPx = e.getY(idx)
        downStartX = xPx
        downStartY = yPx
        downStartTime = e.eventTime
        maxMoveDistPx = 0f

        val isHardwareEraser = activePenToolType == MotionEvent.TOOL_TYPE_ERASER
        val nowUptime = SystemClock.uptimeMillis()
        val dxH = xPx - hoverCachedX
        val dyH = yPx - hoverCachedY
        val hoverFresh = (nowUptime - hoverCachedAt) <= 350L && (dxH * dxH + dyH * dyH) <= 1296f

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
                // Fail-OPEN to click on small movement (<=16px) so slow JS never swallows stylus taps on buttons!
                if (maxMoveDistPx <= 16f) {
                    replayPendingHitToWeb()
                } else {
                    commitPendingHitToInk()
                }
            }
        }
        pendingHitTimeoutRunnable = timeout
        postDelayed(timeout, 110L)

        wv.evaluateJavascript("window.__matHitTest ? !!window.__matHitTest($u, $v) : true") { raw ->
            if (reqId != pendingHitReqId || activePenMode != PenMode.PENDING_HIT) return@evaluateJavascript
            cancelPendingHitTimeout()
            val isInteractive = (raw == "true")
            if (isInteractive && maxMoveDistPx <= 28f) {
                replayPendingHitToWeb()
            } else {
                commitPendingHitToInk()
            }
        }
    }

    private fun replayPendingHitToWeb() {
        val wv = webView
        if (activeStrokeTool == "eraser" && nativeEraseStarted) {
            nativeEraseStarted = false
            wv?.evaluateJavascript("window.__matDraw && window.__matDraw.endNativeErase(false);", null)
        }
        pendingEraseSegs.clear()
        activeBuf.clear()
        activePenMode = PenMode.PASS_TO_WEB
        val replay = ArrayList(pendingHitEvents)
        pendingHitEvents.clear()
        for (ev in replay) {
            try {
                if (activePenMode == PenMode.PASS_TO_WEB) super.dispatchTouchEvent(ev)
            } finally {
                ev.recycle()
            }
        }
    }

    private fun rebaseBufferToMetrics(buf: StrokeBuffer, fresh: ViewportMetrics) {
        val n = buf.size
        for (i in 0 until n) {
            buf.xCss[i] = pxToSvgX(buf.xPx[i], fresh)
            buf.yCss[i] = pxToSvgY(buf.yPx[i], fresh)
            buf.rPx[i] = buf.rCss[i] * fresh.k
        }
    }

    private fun rebaseActiveStrokeToMetrics(fresh: ViewportMetrics): Boolean {
        if (fresh.epoch <= 0) return true
        val oldEpoch = activeStrokeMetrics.epoch
        if (oldEpoch > 0 && fresh.epoch != oldEpoch) return false
        if (activeStrokeMetrics == fresh) return true
        if (activeStrokeTool == "eraser") {
            val oldM = activeStrokeMetrics
            for (seg in pendingEraseSegs) {
                val x0Px = svgToPxX(seg[0], oldM)
                val y0Px = svgToPxY(seg[1], oldM)
                val x1Px = svgToPxX(seg[2], oldM)
                val y1Px = svgToPxY(seg[3], oldM)
                seg[0] = pxToSvgX(x0Px, fresh)
                seg[1] = pxToSvgY(y0Px, fresh)
                seg[2] = pxToSvgX(x1Px, fresh)
                seg[3] = pxToSvgY(y1Px, fresh)
            }
            if (!lastEraseCssX.isNaN()) {
                val px = svgToPxX(lastEraseCssX, oldM)
                val py = svgToPxY(lastEraseCssY, oldM)
                lastEraseCssX = pxToSvgX(px, fresh)
                lastEraseCssY = pxToSvgY(py, fresh)
            }
        } else {
            rebaseBufferToMetrics(activeBuf, fresh)
            if (activeBuf.size > 0) {
                val last = activeBuf.size - 1
                lastRawCssX = activeBuf.xCss[last]
                lastRawCssY = activeBuf.yCss[last]
            }
            activeStrokeStyle = NativeInkOverlayView.StrokeStyle(
                isHighlighter = activeStrokeTool == "highlighter",
                colorInt = activeStrokeColorInt,
                strokeWidthPx = if (activeStrokeTool == "highlighter") activeStrokeWidthCss * 5.2f * fresh.k else activeStrokeWidthCss * fresh.k
            )
        }
        activeStrokeMetrics = fresh
        return true
    }

    private fun commitPendingHitToInk() {
        cancelPendingHitTimeout()
        if (activePenMode != PenMode.PENDING_HIT) return
        if (!rebaseActiveStrokeToMetrics(metrics)) {
            cancelActivePen(discard = true)
            return
        }
        activePenMode = if (activeStrokeTool == "eraser") PenMode.ERASING else PenMode.DRAWING
        clearPendingHitEvents()
        if (activeStrokeTool == "eraser") {
            if (!nativeEraseStarted) {
                nativeEraseStarted = true
                webView?.evaluateJavascript("window.__matDraw && window.__matDraw.beginNativeErase();", null)
            }
            flushEraseNow()
        } else if (activeBuf.size > 0) {
            renderCurrentWet(hasPred = false, predX = 0f, predY = 0f, predR = 0f)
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
        activeStrokeStyle = NativeInkOverlayView.StrokeStyle(
            isHighlighter = activeStrokeTool == "highlighter",
            colorInt = activeStrokeColorInt,
            strokeWidthPx = if (activeStrokeTool == "highlighter") activeStrokeWidthCss * 5.2f * m.k else activeStrokeWidthCss * m.k
        )
        activeBuf.clear()
        smoothVelCss = 0f
        lastRawTimeMs = e.eventTime
        lastRawCssX = cssX
        lastRawCssY = cssY

        predictorStreamActive = true
        safeRecordPredictor(e)
        val rCss = InkGeometry.computeCssRadius(activeStrokeWidthCss, 0f, e.getPressure(idx), hasPhysicalPressure = true)
        activeBuf.add(xPx, yPx, rCss * m.k, cssX, cssY, rCss)
        if (immediate) {
            renderCurrentWet(hasPred = false, predX = 0f, predY = 0f, predR = 0f)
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
                    if (activePenMode == null) return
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

        if (predictorStreamActive) safeRecordPredictor(e)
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
            renderCurrentWetWithPrediction(idx)
        }
    }

    private fun renderCurrentWetWithPrediction(penPointerIdx: Int) {
        var hasPred = false
        var predX = 0f
        var predY = 0f
        var predR = 0f
        val predEvent = try { predictor?.predict() } catch (_: Throwable) { null }
        if (predEvent != null) {
            try {
                val n = activeBuf.size
                if (n > 0) {
                    val pi = predEvent.findPointerIndex(activePenPointerId).let {
                        if (it >= 0) it else if (penPointerIdx < predEvent.pointerCount) penPointerIdx else 0
                    }
                    if (pi >= 0 && pi < predEvent.pointerCount) {
                        val px = predEvent.getX(pi)
                        val py = predEvent.getY(pi)
                        val lastIdx = n - 1
                        val dx = px - activeBuf.xPx[lastIdx]
                        val dy = py - activeBuf.yPx[lastIdx]
                        val distSq = dx * dx + dy * dy
                        if (distSq >= 2.25f && distSq <= 3600f) {
                            hasPred = true
                            predX = px
                            predY = py
                            predR = activeBuf.rPx[lastIdx]
                        }
                    }
                }
            } finally {
                predEvent.recycle()
            }
        }
        renderCurrentWet(hasPred, predX, predY, predR)
    }

    private fun appendPenSample(
        xPx: Float,
        yPx: Float,
        pressure: Float,
        timeMs: Long,
        forceFinal: Boolean = false
    ) {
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

        val n = activeBuf.size
        if (n <= 0) return
        val prevCssX = activeBuf.xCss[n - 1]
        val prevCssY = activeBuf.yCss[n - 1]
        val prevRCss = activeBuf.rCss[n - 1]
        val pdx = cssX - prevCssX
        val pdy = cssY - prevCssY
        val minSq = if (forceFinal) 0.25f else 1.3225f
        if (pdx * pdx + pdy * pdy < minSq) return

        val alpha = if (forceFinal) 1.0f else 0.72f
        val sxCss = prevCssX + pdx * alpha
        val syCss = prevCssY + pdy * alpha
        val rTarget = InkGeometry.computeCssRadius(activeStrokeWidthCss, smoothVelCss, pressure, hasPhysicalPressure = true)
        val srCss = prevRCss * 0.35f + rTarget * 0.65f
        activeBuf.add(
            svgToPxX(sxCss, m),
            svgToPxY(syCss, m),
            srCss * m.k,
            sxCss,
            syCss,
            srCss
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

        val endDx = e.getX(idx) - downStartX
        val endDy = e.getY(idx) - downStartY
        val dEnd = sqrt(endDx * endDx + endDy * endDy)
        if (dEnd > maxMoveDistPx) maxMoveDistPx = dEnd

        // Quick tap / tiny dash while hit-test is still pending
        if (mode == PenMode.PENDING_HIT && maxMoveDistPx <= 32f && (e.eventTime - downStartTime) <= 450L) {
            pendingHitReqId++
            cancelPendingHitTimeout()
            if (activeStrokeTool != "eraser") {
                appendPenSample(e.getX(idx), e.getY(idx), e.getPressure(idx), e.eventTime, forceFinal = true)
            } else {
                queueEraseTo(pxToSvgX(e.getX(idx), activeStrokeMetrics), pxToSvgY(e.getY(idx), activeStrokeMetrics), schedule = false)
            }
            val capturedNav = navSeq
            val upCopy = obtainSinglePointerEvent(e, idx, MotionEvent.ACTION_UP)
            val downCopy = pendingHitEvents.firstOrNull()?.let { MotionEvent.obtain(it) }
            val strokeSnapshot = activeBuf.snapshot()
            val eraseSnapshot = ArrayList(pendingEraseSegs)
            val sId = activeStrokeId
            val sTool = activeStrokeTool
            val sColorId = activeStrokeColorId
            val sColorInt = activeStrokeColorInt
            val sWidthCss = activeStrokeWidthCss
            val sMetrics = activeStrokeMetrics
            val u = (e.getX(idx) / max(1, width).toFloat()).coerceIn(0f, 1f)
            val v = (e.getY(idx) / max(1, height).toFloat()).coerceIn(0f, 1f)
            resetActivePenVars()

            val wv = webView
            if (wv != null) {
                wv.evaluateJavascript("window.__matHitTest ? !!window.__matHitTest($u, $v) : true") { raw ->
                    if (capturedNav != navSeq || !inkEnabledForPage || !drawState.visible) {
                        downCopy?.recycle()
                        upCopy.recycle()
                        return@evaluateJavascript
                    }
                    if (raw == "true") {
                        if (activePenMode == PenMode.PASS_TO_WEB || fingerStreamActive) {
                            downCopy?.recycle()
                            upCopy.recycle()
                            return@evaluateJavascript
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
                        val fresh = metrics
                        if (sMetrics.epoch > 0 && fresh.epoch > 0 && fresh.epoch != sMetrics.epoch) {
                            return@evaluateJavascript
                        }
                        val useMetrics = if (fresh.epoch > 0) fresh else sMetrics
                        if (sTool == "eraser") {
                            if (useMetrics != sMetrics) {
                                for (seg in eraseSnapshot) {
                                    val x0Px = svgToPxX(seg[0], sMetrics)
                                    val y0Px = svgToPxY(seg[1], sMetrics)
                                    val x1Px = svgToPxX(seg[2], sMetrics)
                                    val y1Px = svgToPxY(seg[3], sMetrics)
                                    seg[0] = pxToSvgX(x0Px, useMetrics)
                                    seg[1] = pxToSvgY(y0Px, useMetrics)
                                    seg[2] = pxToSvgX(x1Px, useMetrics)
                                    seg[3] = pxToSvgY(y1Px, useMetrics)
                                }
                            }
                            flushEraseTap(eraseSnapshot, useMetrics)
                        } else {
                            if (useMetrics != sMetrics) {
                                rebaseBufferToMetrics(strokeSnapshot, useMetrics)
                            }
                            val style = NativeInkOverlayView.StrokeStyle(
                                isHighlighter = sTool == "highlighter",
                                colorInt = sColorInt,
                                strokeWidthPx = if (sTool == "highlighter") sWidthCss * 5.2f * useMetrics.k else sWidthCss * useMetrics.k
                            )
                            commitStrokeToWeb(sId, sTool, sColorId, style, sWidthCss, useMetrics, strokeSnapshot)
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
            if (!rebaseActiveStrokeToMetrics(metrics)) {
                cancelActivePen(discard = true)
                return
            }
            if (!nativeEraseStarted) {
                nativeEraseStarted = true
                webView?.evaluateJavascript("window.__matDraw && window.__matDraw.beginNativeErase();", null)
            }
            activePenMode = PenMode.ERASING
            queueEraseTo(pxToSvgX(e.getX(idx), activeStrokeMetrics), pxToSvgY(e.getY(idx), activeStrokeMetrics), schedule = false)
            flushEraseNow()
            webView?.evaluateJavascript("window.__matDraw && window.__matDraw.endNativeErase(true);", null)
            resetActivePenVars()
            return
        }

        appendPenSample(e.getX(idx), e.getY(idx), e.getPressure(idx), e.eventTime, forceFinal = true)
        if (!rebaseActiveStrokeToMetrics(metrics)) {
            cancelActivePen(discard = true)
            return
        }
        commitStrokeToWeb(
            activeStrokeId,
            activeStrokeTool,
            activeStrokeColorId,
            activeStrokeStyle,
            activeStrokeWidthCss,
            activeStrokeMetrics,
            activeBuf
        )
        resetActivePenVars()
    }

    private fun commitStrokeToWeb(
        strokeId: Long,
        tool: String,
        colorId: String,
        style: NativeInkOverlayView.StrokeStyle,
        widthCss: Float,
        m: ViewportMetrics,
        buf: StrokeBuffer,
        retried: Boolean = false,
        capturedNav: Long = navSeq
    ) {
        val n = buf.size
        if (n <= 0) {
            inkOverlay?.cancelActive()
            return
        }
        if (!retried) {
            inkOverlay?.moveActiveToPending(strokeId, style, buf.xPx, buf.yPx, buf.rPx, n, m.k)
        }
        val retrySnapshot = if (m.epoch == 0 && !retried) buf.snapshot() else null

        val wv = webView ?: return
        val sb = strokeJsBuilder
        sb.setLength(0)
        sb.append("(function(){if(!window.__matDraw)return 'err';var r=window.__matDraw.commitNativeStroke({id:")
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
        for (i in 0 until n) {
            if (i > 0) sb.append(',')
            sb.append('[')
            appendFixed2(sb, buf.xCss[i])
            sb.append(',')
            appendFixed2(sb, buf.yCss[i])
            sb.append(',')
            appendFixed2(sb, buf.rCss[i])
            sb.append(']')
        }
        sb.append("]});return r?(r.ok?'ok':(r.reason||'err')):'err';})()")

        val safetyClear = Runnable { inkOverlay?.clearPendingStroke(strokeId, urgent = true) }
        postDelayed(safetyClear, 450L)

        wv.evaluateJavascript(sb.toString()) { raw ->
            if (raw == "\"ok\"") {
                wv.postVisualStateCallback(strokeId, object : WebView.VisualStateCallback() {
                    override fun onComplete(requestId: Long) {
                        removeCallbacks(safetyClear)
                        inkOverlay?.clearPendingStroke(requestId, urgent = false)
                    }
                })
                return@evaluateJavascript
            }
            removeCallbacks(safetyClear)
            val fresh = metrics
            if (raw == "\"stale_epoch\"" && retrySnapshot != null && capturedNav == navSeq &&
                inkEnabledForPage && drawState.visible && fresh.epoch > 0
            ) {
                rebaseBufferToMetrics(retrySnapshot, fresh)
                val freshStyle = NativeInkOverlayView.StrokeStyle(
                    isHighlighter = style.isHighlighter,
                    colorInt = style.colorInt,
                    strokeWidthPx = if (style.isHighlighter) widthCss * 5.2f * fresh.k else widthCss * fresh.k
                )
                commitStrokeToWeb(strokeId, tool, colorId, freshStyle, widthCss, fresh, retrySnapshot, retried = true, capturedNav = capturedNav)
                return@evaluateJavascript
            }
            inkOverlay?.clearPendingStroke(strokeId, urgent = true)
        }
    }

    private fun appendFixed2(sb: StringBuilder, v: Float) {
        if (!v.isFinite()) {
            sb.append('0')
            return
        }
        val scaled = Math.round(v.toDouble() * 100.0)
        if (scaled < 0L) sb.append('-')
        val absScaled = abs(scaled)
        sb.append(absScaled / 100L)
        val frac = absScaled % 100L
        if (frac != 0L) {
            sb.append('.')
            if (frac < 10L) sb.append('0')
            sb.append(frac)
        }
    }

    private fun cancelActivePen(discard: Boolean) {
        val mode = activePenMode ?: return
        if (mode == PenMode.PASS_TO_WEB) {
            tmpPtrProps[0].clear()
            tmpPtrProps[0].id = activePenPointerId.coerceAtLeast(0)
            tmpPtrProps[0].toolType = activePenToolType
            tmpPtrCoords[0].clear()
            tmpPtrCoords[0].x = downStartX
            tmpPtrCoords[0].y = downStartY
            val cancelEv = MotionEvent.obtain(
                downStartTime,
                SystemClock.uptimeMillis(),
                MotionEvent.ACTION_CANCEL,
                1,
                tmpPtrProps,
                tmpPtrCoords,
                0,
                0,
                1f,
                1f,
                activePenDeviceId.coerceAtLeast(0),
                0,
                activePenSource,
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
        removeCallbacks(eraseFlushRunnable)
        eraseFlushScheduled = false
        pendingHitReqId++
        penDown = false
        predictorStreamActive = false
        activePenMode = null
        activePenDeviceId = -1
        activePenPointerId = -1
        nativeEraseStarted = false
        activeBuf.clear()
        lastEraseCssX = Float.NaN
        lastEraseCssY = Float.NaN
        pendingEraseSegs.clear()
        clearPendingHitEvents()
    }

    private fun clearPendingHitEvents() {
        for (ev in pendingHitEvents) ev.recycle()
        pendingHitEvents.clear()
    }

    private fun renderCurrentWet(hasPred: Boolean, predX: Float, predY: Float, predR: Float) {
        val n = activeBuf.size
        if (n <= 0) return
        inkOverlay?.renderWet(
            strokeId = activeStrokeId,
            style = activeStrokeStyle,
            xPx = activeBuf.xPx,
            yPx = activeBuf.yPx,
            rPx = activeBuf.rPx,
            count = n,
            hasPred = hasPred,
            predX = predX,
            predY = predY,
            predR = predR,
            scaleK = activeStrokeMetrics.k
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
        postOnAnimation(eraseFlushRunnable)
    }

    private fun flushEraseNow() {
        if (activePenMode != PenMode.ERASING || !nativeEraseStarted || pendingEraseSegs.isEmpty()) return
        if (!rebaseActiveStrokeToMetrics(metrics)) {
            cancelActivePen(discard = true)
            return
        }
        val batch = ArrayList(pendingEraseSegs)
        pendingEraseSegs.clear()
        flushEraseSegments(batch, activeStrokeMetrics)
    }

    private fun buildEraseArray(segs: List<FloatArray>): JSONArray {
        val arr = JSONArray()
        for (seg in segs) {
            if (seg.size < 4 || !seg[0].isFinite() || !seg[1].isFinite() || !seg[2].isFinite() || !seg[3].isFinite()) continue
            val item = JSONArray()
            item.put(seg[0].toDouble())
            item.put(seg[1].toDouble())
            item.put(seg[2].toDouble())
            item.put(seg[3].toDouble())
            arr.put(item)
        }
        return arr
    }

    private fun flushEraseSegments(segs: List<FloatArray>, m: ViewportMetrics) {
        if (segs.isEmpty()) return
        val arr = buildEraseArray(segs)
        val radiusCss = max(10f, 14f / m.vvScale)
        webView?.evaluateJavascript(
            "window.__matDraw && window.__matDraw.eraseNativeSegments($arr, $radiusCss);",
            null
        )
    }

    private fun flushEraseTap(segs: List<FloatArray>, m: ViewportMetrics) {
        if (segs.isEmpty()) return
        val arr = buildEraseArray(segs)
        val radiusCss = max(10f, 14f / m.vvScale)
        webView?.evaluateJavascript(
            "window.__matDraw && window.__matDraw.eraseNativeTap && window.__matDraw.eraseNativeTap($arr, $radiusCss);",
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

    companion object {
        // Android MotionEvent.TOOL_TYPE_PALM (5)
        private const val TOOL_TYPE_PALM = 5
    }
}
