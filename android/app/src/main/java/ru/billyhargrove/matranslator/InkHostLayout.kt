package ru.billyhargrove.matranslator

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.graphics.Rect
import android.os.Build
import android.os.SystemClock
import android.util.AttributeSet
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.widget.FrameLayout
import androidx.input.motionprediction.MotionEventPredictor
import org.json.JSONArray
import org.json.JSONObject
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.WebExtension
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.sqrt

/**
 * Unified input router + palm rejection + zero-alloc 144Hz stylus ink controller wrapping MathGeckoView.
 *
 * GeckoView 141 Architecture:
 * - Zero evaluateJavascript: all stylus/eraser/hitTest commands flow over dedicated GeckoPortChannel("matInk")
 *   using flat 1D Double JSONArrays (avoiding GeckoBundle.fromJSONValue 2D/mixed-type crashes).
 * - Zero-shift 144Hz coordinate mapping fusing GeckoSession.CompositorScrollDelegate (scrollX, scrollY, zoom,
 *   surfaceBounds.top) with JS document-space SVG origin (svgDocLeft, svgDocTop, epoch).
 * - Preserves (rawX - x, rawY - y) via offsetLocation(-rawOffX, -rawOffY) and consistent downTime on all
 *   synthetic MotionEvents so Gecko PanZoomController never corrupts screen origin or drops events.
 * - Zero-flicker wet->dry handoff: 2x rAF for pen + one-shot CompositorController.addDrawCallback (with
 *   deferred post{ removeDrawCallback }) for translucent highlighter.
 */
class InkHostLayout @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null
) : FrameLayout(context, attrs) {

    data class ViewportMetrics(
        val epoch: Int = 0,
        val routeKey: String = "",
        val dpr: Float = 2f,
        val vvScale: Float = 1f,
        val k: Float = 2f,
        val pageLeft: Float = 0f,
        val pageTop: Float = 0f,
        val svgDocLeft: Float = 0f,
        val svgDocTop: Float = 0f,
        val surfaceOffsetX: Float = 0f,
        val surfaceOffsetY: Float = 0f,
        val fromCompositor: Boolean = false,
        val vw: Float = 1000f,
        val vh: Float = 600f
    )

    private data class JsViewportMetrics(
        val epoch: Int = 0,
        val routeKey: String = "",
        val dpr: Float = 2f,
        val vvScale: Float = 1f,
        val k: Float = 2f,
        val scrollX: Float = 0f,
        val scrollY: Float = 0f,
        val vvLeft: Float = 0f,
        val vvTop: Float = 0f,
        val svgDocLeft: Float = 0f,
        val svgDocTop: Float = 0f,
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
        val epoch: Int = 0
    )

    private class RetrySnapshot(
        val xPx: FloatArray,
        val yPx: FloatArray,
        val rCss: FloatArray,
        val count: Int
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

        fun trimIfLarge() {
            if (size == 0 && xPx.size > 1024) {
                xPx = FloatArray(256)
                yPx = FloatArray(256)
                rPx = FloatArray(256)
                xCss = FloatArray(256)
                yCss = FloatArray(256)
                rCss = FloatArray(256)
            }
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

        fun snapshotForRetry(): RetrySnapshot {
            val n = size
            val xp = FloatArray(n)
            val yp = FloatArray(n)
            val rc = FloatArray(n)
            if (n > 0) {
                System.arraycopy(xPx, 0, xp, 0, n)
                System.arraycopy(yPx, 0, yp, 0, n)
                System.arraycopy(rCss, 0, rc, 0, n)
            }
            return RetrySnapshot(xp, yp, rc, n)
        }
    }

    private var geckoView: MathGeckoView? = null
    private var geckoSession: GeckoSession? = null
    private var inkOverlay: NativeInkOverlayView? = null
    private var inkPort: GeckoPortChannel? = null
    private var predictor: MotionEventPredictor? = null

    @Volatile
    var inkEnabledForPage: Boolean = false
        set(value) {
            field = value
            if (!value) {
                navSeq++
                pendingDoubleTapToggle = false
                if (activePenMode != null) cancelActivePen(discard = true)
                clearPendingQuickTaps()
            }
        }

    @Volatile
    var stylusOnlyMode: Boolean = false

    @Volatile
    var drawBridgeReady: Boolean = false

    // Live APZ CompositorScrollDelegate state fused with JS SVG doc origin
    private var compositorValid = false
    private var lastCompScrollAtMs = 0L
    private var compScrollX = 0f
    private var compScrollY = 0f
    private var compZoom = 2f
    private var compSurfaceLeft = 0f
    private var compSurfaceTop = 0f
    private var compSurfaceW = 0f
    private var compSurfaceH = 0f
    private var hasBarRect = false
    private var barRectU1 = 0f
    private var barRectV1 = 0f
    private var barRectU2 = 0f
    private var barRectV2 = 0f
    private val tmpSurfaceRect = Rect()
    private val tmpLoc = IntArray(2)
    private var jsMetrics = JsViewportMetrics()

    @Volatile
    private var metrics = ViewportMetrics()

    @Volatile
    private var drawState = DrawState()

    private var lastStylusInkTool: String = "pen"
    private var previousNonEraserTool: String = "pen"
    private var lastPenColorId: String = "auto"
    private var lastPenColorHex: String = "#f4f5f7"
    private var lastHlColorId: String = "yellow"
    private var lastHlColorHex: String = "#facc15"
    private var pendingDoubleTapToggle: Boolean = false
    private var nextToolSeq: Int = 0
    private var pendingToolSeq: Int = 0
    private var pendingToolSeqAtMs: Long = 0L
    private var pendingToolSeqPort: WebExtension.Port? = null
    private var navSeq = 0L

    // Palm rejection state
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

    // Pre-allocated single-pointer scratch structures (UI-thread only)
    private val tmpPtrProps = arrayOf(MotionEvent.PointerProperties())
    private val tmpPtrCoords = arrayOf(MotionEvent.PointerCoords())

    private enum class PenMode { DRAWING, ERASING, PASS_TO_WEB, PENDING_HIT }

    private var activePenDeviceId = -1
    private var activePenPointerId = -1
    private var activePenSource = 0
    private var activePenToolType = MotionEvent.TOOL_TYPE_STYLUS
    private var activePenDownTime = 0L
    private var activePenMode: PenMode? = null
    private var activeStrokeId = 0L
    private var activeStrokeTool = "pen"
    private var activeStrokeColorId = "auto"
    private var activeStrokeColorInt = Color.WHITE
    private var activeStrokeDark = true
    private var activeStrokeWidthCss = 2.0f
    private var activeStrokeMetrics = ViewportMetrics()
    private var activeStrokeStyle = NativeInkOverlayView.StrokeStyle(false, Color.WHITE, 4f, true)
    private val activeBuf = StrokeBuffer(256)
    private var smoothVelCss = 0f
    private var lastRawTimeMs = 0L
    private var lastRawCssX = 0f
    private var lastRawCssY = 0f
    private var downStartX = 0f
    private var downStartY = 0f
    private var downStartTime = 0L
    private var maxMoveDistPx = 0f
    private class PendingQuickTap(
        val reqId: Long,
        val capturedNav: Long,
        val downCopy: MotionEvent?,
        val upCopy: MotionEvent,
        val strokeSnapshot: StrokeBuffer,
        val eraseSnapshot: FloatArray,
        val eraseSnapshotCount: Int,
        val strokeId: Long,
        val strokeTool: String,
        val colorId: String,
        val colorInt: Int,
        val isDark: Boolean,
        val widthCss: Float,
        val strokeMetrics: ViewportMetrics
    ) {
        var timeoutRunnable: Runnable? = null
        private var recycled = false

        fun recycleEvents() {
            if (recycled) return
            recycled = true
            downCopy?.recycle()
            upCopy.recycle()
        }
    }

    private val pendingHitEvents = ArrayList<MotionEvent>(16)
    private var pendingHitReqId = 0L
    private var activeHitPromotedTapId: LongArray? = null
    private var pendingHitTimeoutRunnable: Runnable? = null
    private var quickTapReqSeq = 1_000_000L
    private val pendingQuickTaps = ArrayDeque<PendingQuickTap>(8)
    private var lastEraseCssX = Float.NaN
    private var lastEraseCssY = Float.NaN
    private var eraseSegBuf = FloatArray(128)
    private var eraseSegCount = 0
    private var eraseFlushScheduled = false
    private var lastEraseFlushAtMs = 0L
    private var nativeEraseStarted = false
    private val eraseFlushRunnable = Runnable {
        eraseFlushScheduled = false
        flushEraseNow()
    }

    private var nextStrokeId = 1L
    private var predictorStreamActive = false

    private fun safeRecordPredictor(e: MotionEvent) {
        if (e.pointerCount > 1) return
        try {
            predictor?.record(e)
        } catch (_: Throwable) {
            predictorStreamActive = false
        }
    }

    fun attach(
        geckoView: MathGeckoView,
        session: GeckoSession,
        inkOverlay: NativeInkOverlayView,
        inkPort: GeckoPortChannel
    ) {
        this.geckoView = geckoView
        this.geckoSession = session
        this.inkOverlay = inkOverlay
        this.inkPort = inkPort
        this.compositorValid = false
        this.lastCompScrollAtMs = 0L
        this.compSurfaceLeft = 0f
        this.compSurfaceTop = 0f
        this.compSurfaceW = 0f
        this.compSurfaceH = 0f
        this.hasBarRect = false
        this.pendingToolSeq = 0
        this.pendingToolSeqAtMs = 0L
        this.pendingToolSeqPort = null
        this.predictor = try {
            MotionEventPredictor.newInstance(this)
        } catch (_: Throwable) {
            null
        }
    }

    fun updateSession(session: GeckoSession) {
        clearHighlightDrawCallbacks()
        this.geckoSession = session
        this.compositorValid = false
        this.lastCompScrollAtMs = 0L
        this.compSurfaceLeft = 0f
        this.compSurfaceTop = 0f
        this.compSurfaceW = 0f
        this.compSurfaceH = 0f
        this.hasBarRect = false
        syncFusedMetrics()
    }

    fun detachGecko() {
        resetForNavigation()
        this.geckoSession = null
        this.geckoView = null
        this.inkPort = null
        this.compositorValid = false
        this.lastCompScrollAtMs = 0L
        this.compSurfaceLeft = 0f
        this.compSurfaceTop = 0f
        this.compSurfaceW = 0f
        this.compSurfaceH = 0f
        this.hasBarRect = false
    }

    private fun refreshSurfaceBounds(session: GeckoSession) {
        tmpSurfaceRect.setEmpty()
        val ok = runCatching { session.getSurfaceBounds(tmpSurfaceRect) }.isSuccess
        if (ok && !tmpSurfaceRect.isEmpty) {
            compSurfaceLeft = tmpSurfaceRect.left.toFloat()
            compSurfaceTop = tmpSurfaceRect.top.toFloat()
            compSurfaceW = tmpSurfaceRect.width().toFloat()
            compSurfaceH = tmpSurfaceRect.height().toFloat()
        }
    }

    private fun surfaceHitU(xPx: Float): Float {
        val hasSurf = compSurfaceW > 1f
        val surfLeft = if (hasSurf) compSurfaceLeft else 0f
        val surfW = if (hasSurf) compSurfaceW else max(1f, width.toFloat())
        return ((xPx - surfLeft) / surfW).coerceIn(0f, 1f)
    }

    private fun surfaceHitV(yPx: Float): Float {
        val hasSurf = compSurfaceH > 1f
        val surfTop = if (hasSurf) compSurfaceTop else 0f
        val surfH = if (hasSurf) compSurfaceH else max(1f, height.toFloat())
        return ((yPx - surfTop) / surfH).coerceIn(0f, 1f)
    }

    private fun isInsideBarRect(xPx: Float, yPx: Float): Boolean {
        if (!hasBarRect || !drawState.visible) return false
        val surfW = if (compSurfaceW > 1f) compSurfaceW else width.toFloat()
        val surfH = if (compSurfaceH > 1f) compSurfaceH else height.toFloat()
        if (surfW <= 1f || surfH <= 1f) return false
        val slopPx = 6f * resources.displayMetrics.density.coerceAtLeast(1f)
        val slopU = slopPx / surfW
        val slopV = slopPx / surfH
        val u = surfaceHitU(xPx)
        val v = surfaceHitV(yPx)
        return u >= (barRectU1 - slopU) && u <= (barRectU2 + slopU) &&
            v >= (barRectV1 - slopV) && v <= (barRectV2 + slopV)
    }

    fun onPageScaleChanging() {
        compositorValid = false
        lastCompScrollAtMs = 0L
        hasBarRect = false
        hoverCachedAt = 0L
        hoverCachedInteractive = false
        hitTestSeq++
        if (activePenMode != null) cancelActivePen(discard = true)
        clearPendingQuickTaps()
        clearHighlightDrawCallbacks()
        cancelAllSafetyClears()
        inkOverlay?.clearAll()
        geckoSession?.takeIf { it.isOpen }?.let { refreshSurfaceBounds(it) }
        syncFusedMetrics()
    }

    fun onCompositorScrollChanged(session: GeckoSession, update: GeckoSession.ScrollPositionUpdate) {
        if (session !== geckoSession) return
        if (update.zoom > 0.05f && update.zoom.isFinite() &&
            update.scrollX.isFinite() && update.scrollY.isFinite()
        ) {
            val changed = !compositorValid ||
                compScrollX != update.scrollX ||
                compScrollY != update.scrollY ||
                compZoom != update.zoom
            compScrollX = update.scrollX
            compScrollY = update.scrollY
            compZoom = update.zoom
            lastCompScrollAtMs = SystemClock.uptimeMillis()
            refreshSurfaceBounds(session)
            compositorValid = true
            if (changed) {
                hoverCachedAt = 0L
                flushCommittedOnScroll()
            }
            syncFusedMetrics()
        }
    }

    private fun syncFusedMetrics() {
        val js = jsMetrics
        val k = if (compositorValid && compZoom > 0.05f) compZoom else js.k
        val pageLeft = if (compositorValid) compScrollX else (js.scrollX + js.vvLeft)
        val pageTop = if (compositorValid) compScrollY else (js.scrollY + js.vvTop)
        val hasSurfBounds = compSurfaceW > 1f && compSurfaceH > 1f
        val surfaceOffX = if (hasSurfBounds) compSurfaceLeft else 0f
        val surfaceOffY = if (hasSurfBounds) compSurfaceTop else 0f
        val vvScale = if (compositorValid && js.dpr > 0.5f) {
            (compZoom / js.dpr).coerceAtLeast(0.1f)
        } else {
            js.vvScale
        }
        metrics = ViewportMetrics(
            epoch = js.epoch,
            routeKey = js.routeKey,
            dpr = js.dpr,
            vvScale = vvScale,
            k = k.coerceAtLeast(0.25f),
            pageLeft = pageLeft,
            pageTop = pageTop,
            svgDocLeft = js.svgDocLeft,
            svgDocTop = js.svgDocTop,
            surfaceOffsetX = surfaceOffX,
            surfaceOffsetY = surfaceOffY,
            fromCompositor = compositorValid,
            vw = js.vw,
            vh = js.vh
        )
    }

    fun updateViewportMetrics(json: JSONObject) {
        val dpr = json.optDouble("dpr", 2.0).toFloat().coerceAtLeast(0.5f)
        val vvScale = json.optDouble("vvScale", 1.0).toFloat().coerceAtLeast(0.1f)
        val k = json.optDouble("k", (dpr * vvScale).toDouble()).toFloat().coerceAtLeast(0.25f)
        val scrollX = json.optDouble("scrollX", 0.0).toFloat()
        val scrollY = json.optDouble("scrollY", 0.0).toFloat()
        val svgLeft = json.optDouble("svgLeft", 0.0).toFloat()
        val svgTop = json.optDouble("svgTop", 0.0).toFloat()
        val svgDocLeft = if (json.has("svgDocLeft")) json.optDouble("svgDocLeft", 0.0).toFloat() else (svgLeft + scrollX)
        val svgDocTop = if (json.has("svgDocTop")) json.optDouble("svgDocTop", 0.0).toFloat() else (svgTop + scrollY)
        jsMetrics = JsViewportMetrics(
            epoch = json.optInt("epoch", jsMetrics.epoch),
            routeKey = json.optString("routeKey", jsMetrics.routeKey),
            dpr = dpr,
            vvScale = vvScale,
            k = k,
            scrollX = scrollX,
            scrollY = scrollY,
            vvLeft = json.optDouble("vvLeft", 0.0).toFloat(),
            vvTop = json.optDouble("vvTop", 0.0).toFloat(),
            svgDocLeft = svgDocLeft,
            svgDocTop = svgDocTop,
            vw = json.optDouble("vw", width.toDouble() / k).toFloat().coerceAtLeast(1f),
            vh = json.optDouble("vh", height.toDouble() / k).toFloat().coerceAtLeast(1f)
        )
        val barArr = json.optJSONArray("barRect")
        if (barArr != null && barArr.length() >= 4) {
            val u1 = barArr.optDouble(0, Double.NaN).toFloat()
            val v1 = barArr.optDouble(1, Double.NaN).toFloat()
            val u2 = barArr.optDouble(2, Double.NaN).toFloat()
            val v2 = barArr.optDouble(3, Double.NaN).toFloat()
            if (u1.isFinite() && v1.isFinite() && u2.isFinite() && v2.isFinite() && u2 > u1 && v2 > v1) {
                barRectU1 = u1
                barRectV1 = v1
                barRectU2 = u2
                barRectV2 = v2
                hasBarRect = true
            } else {
                hasBarRect = false
            }
        } else {
            hasBarRect = false
        }
        if (compSurfaceW <= 1f || compSurfaceH <= 1f) {
            geckoSession?.takeIf { it.isOpen }?.let { refreshSurfaceBounds(it) }
        }
        if (compositorValid &&
            (SystemClock.uptimeMillis() - lastCompScrollAtMs) > 120L &&
            abs(k - compZoom) / max(0.1f, compZoom) > 0.03f
        ) {
            compositorValid = false
        }
        syncFusedMetrics()
        drawBridgeReady = drawState.epoch > 0 && jsMetrics.epoch > 0
    }

    fun updateDrawState(json: JSONObject) {
        val visible = json.optBoolean("visible", drawState.visible)
        val epoch = json.optInt("epoch", drawState.epoch)
        val sameEpoch = epoch > 0 && epoch == drawState.epoch
        if (!sameEpoch) {
            pendingToolSeq = 0
            pendingToolSeqAtMs = 0L
            pendingToolSeqPort = null
        } else if (pendingToolSeq > 0) {
            val portChanged = inkPort?.activePort !== pendingToolSeqPort
            val timedOut = (SystemClock.uptimeMillis() - pendingToolSeqAtMs) > PENDING_TOOL_SEQ_TIMEOUT_MS
            if (portChanged || timedOut) {
                pendingToolSeq = 0
                pendingToolSeqAtMs = 0L
                pendingToolSeqPort = null
            }
        }
        val incomingSeq = json.optInt("toolSeq", 0)
        val incomingTool = json.optString("tool", drawState.tool)
        val staleTool = sameEpoch && pendingToolSeq > 0 && incomingSeq < pendingToolSeq
        val effectiveTool = if (staleTool) drawState.tool else incomingTool
        if (!staleTool) {
            if (incomingSeq >= pendingToolSeq) {
                pendingToolSeq = 0
                pendingToolSeqAtMs = 0L
                pendingToolSeqPort = null
            }
            if (effectiveTool == "pen" || effectiveTool == "highlighter" || effectiveTool == "eraser") {
                lastStylusInkTool = effectiveTool
                if (effectiveTool != "eraser") previousNonEraserTool = effectiveTool
            }
        }
        val incomingColorId = json.optString("colorId", drawState.colorId)
        val incomingColorHex = json.optString("colorHex", drawState.colorHex)
        val penColorId = json.optString("penColorId", "")
        val penColorHex = json.optString("penColorHex", "")
        if (penColorId.isNotEmpty()) lastPenColorId = penColorId
        if (penColorHex.isNotEmpty()) lastPenColorHex = penColorHex
        if (incomingTool == "pen") {
            if (penColorId.isEmpty() && incomingColorId.isNotEmpty()) lastPenColorId = incomingColorId
            if (penColorHex.isEmpty() && incomingColorHex.isNotEmpty()) lastPenColorHex = incomingColorHex
        }
        val hlColorId = json.optString("hlColorId", "")
        val hlColorHex = json.optString("hlColorHex", "")
        if (hlColorId.isNotEmpty()) lastHlColorId = hlColorId
        if (hlColorHex.isNotEmpty()) lastHlColorHex = hlColorHex
        if (incomingTool == "highlighter") {
            if (hlColorId.isEmpty() && incomingColorId.isNotEmpty()) lastHlColorId = incomingColorId
            if (hlColorHex.isEmpty() && incomingColorHex.isNotEmpty()) lastHlColorHex = incomingColorHex
        }
        val effectiveColorId = when {
            !staleTool -> incomingColorId
            effectiveTool == "highlighter" -> lastHlColorId
            effectiveTool == "pen" -> lastPenColorId
            else -> drawState.colorId
        }
        val effectiveColorHex = when {
            !staleTool -> incomingColorHex
            effectiveTool == "highlighter" -> lastHlColorHex
            effectiveTool == "pen" -> lastPenColorHex
            else -> drawState.colorHex
        }
        drawState = DrawState(
            visible = visible,
            tool = effectiveTool,
            colorId = effectiveColorId,
            colorHex = effectiveColorHex,
            widthIdx = json.optInt("widthIdx", drawState.widthIdx),
            widthPx = json.optDouble("widthPx", drawState.widthPx.toDouble()).toFloat(),
            dark = json.optBoolean("dark", drawState.dark),
            epoch = epoch
        )
        drawBridgeReady = drawState.epoch > 0 && jsMetrics.epoch > 0
        if (!visible) {
            navSeq++
            hasBarRect = false
            pendingDoubleTapToggle = false
            pendingToolSeq = 0
            pendingToolSeqAtMs = 0L
            pendingToolSeqPort = null
            hoverCachedAt = 0L
            hoverCachedInteractive = false
            hitTestSeq++
            clearHighlightDrawCallbacks()
            cancelAllSafetyClears()
            if (activePenMode != null) cancelActivePen(discard = true)
            clearPendingQuickTaps()
            inkOverlay?.clearAll()
            trimIdleBuffers()
        } else if (!sameEpoch && epoch > 0) {
            pendingDoubleTapToggle = false
            hoverCachedAt = 0L
            hoverCachedInteractive = false
            hitTestSeq++
            clearHighlightDrawCallbacks()
            cancelAllSafetyClears()
            clearPendingQuickTaps()
            if (activePenMode != null) cancelActivePen(discard = true)
            inkOverlay?.clearAll()
            trimIdleBuffers()
        }
    }

    fun togglePenEraserFromDoubleTap() {
        if (!inkEnabledForPage || !drawState.visible || !drawBridgeReady || inkPort?.isConnected != true) {
            return
        }
        if (penDown) {
            pendingDoubleTapToggle = !pendingDoubleTapToggle
            return
        }
        performDoubleTapToggle()
    }

    private fun performDoubleTapToggle() {
        pendingDoubleTapToggle = false
        val port = inkPort
        if (!inkEnabledForPage || !drawState.visible || !drawBridgeReady || port == null || !port.isConnected) {
            return
        }
        val next = if (lastStylusInkTool == "eraser") previousNonEraserTool else "eraser"
        val seq = ++nextToolSeq
        val label = if (next == "eraser") "Стёрка" else if (next == "highlighter") "Маркер" else "Карандаш"
        val activePortSnapshot = port.activePort
        val posted = port.post(
            JSONObject()
                .put("op", "setTool")
                .put("tool", next)
                .put("notify", false)
                .put("toast", "$label (M-Pencil)")
                .put("toolSeq", seq)
        )
        if (posted) {
            pendingToolSeq = seq
            pendingToolSeqAtMs = SystemClock.uptimeMillis()
            pendingToolSeqPort = port.activePort ?: activePortSnapshot
            lastStylusInkTool = next
            if (next != "eraser") previousNonEraserTool = next
            drawState = when (next) {
                "highlighter" -> drawState.copy(
                    tool = next,
                    colorId = lastHlColorId,
                    colorHex = lastHlColorHex
                )
                "pen" -> drawState.copy(
                    tool = next,
                    colorId = lastPenColorId,
                    colorHex = lastPenColorHex
                )
                else -> drawState.copy(tool = next)
            }
            performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
        }
    }

    private val activeHighlightDrawCbs = ArrayList<() -> Unit>(4)
    private val committedScrollClearCbs = ArrayList<() -> Unit>(4)
    private val activeSafetyClears = HashMap<Long, Runnable>()

    private fun clearHighlightDrawCallbacks() {
        val cbs = ArrayList(activeHighlightDrawCbs)
        activeHighlightDrawCbs.clear()
        committedScrollClearCbs.clear()
        for (cancel in cbs) {
            runCatching { cancel() }
        }
    }

    private fun flushCommittedOnScroll() {
        if (committedScrollClearCbs.isEmpty()) return
        val cbs = ArrayList(committedScrollClearCbs)
        committedScrollClearCbs.clear()
        for (flush in cbs) {
            runCatching { flush() }
        }
    }

    private fun cancelSafetyClear(strokeId: Long) {
        activeSafetyClears.remove(strokeId)?.let { removeCallbacks(it) }
    }

    private fun cancelAllSafetyClears() {
        if (activeSafetyClears.isEmpty()) return
        val list = ArrayList(activeSafetyClears.values)
        activeSafetyClears.clear()
        for (r in list) removeCallbacks(r)
    }

    private fun trimIdleBuffers() {
        if (activePenMode == null) {
            activeBuf.trimIfLarge()
            if (eraseSegCount == 0 && eraseSegBuf.size > 512) {
                eraseSegBuf = FloatArray(128)
            }
        }
    }

    fun clearOverlayForResizeOrStop() {
        compositorValid = false
        lastCompScrollAtMs = 0L
        hasBarRect = false
        hoverCachedAt = 0L
        hoverCachedInteractive = false
        hitTestSeq++
        if (activePenMode != null) cancelActivePen(discard = true)
        clearPendingQuickTaps()
        clearHighlightDrawCallbacks()
        cancelAllSafetyClears()
        inkOverlay?.clearAll()
        trimIdleBuffers()
        syncFusedMetrics()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        hoverCachedAt = 0L
        if ((oldw > 0 || oldh > 0) && (w != oldw || h != oldh)) {
            clearOverlayForResizeOrStop()
            inkPort?.post(JSONObject().put("op", "pushMetrics").put("immediate", true))
        }
        post {
            geckoSession?.takeIf { it.isOpen }?.let { sess ->
                refreshSurfaceBounds(sess)
                syncFusedMetrics()
            }
        }
    }

    fun resetForNavigation(clearOverlay: Boolean = true) {
        navSeq++
        drawBridgeReady = false
        compositorValid = false
        lastCompScrollAtMs = 0L
        compSurfaceLeft = 0f
        compSurfaceTop = 0f
        compSurfaceW = 0f
        compSurfaceH = 0f
        hasBarRect = false
        pendingDoubleTapToggle = false
        pendingToolSeq = 0
        pendingToolSeqAtMs = 0L
        pendingToolSeqPort = null
        clearHighlightDrawCallbacks()
        cancelAllSafetyClears()
        cancelActivePen(discard = true)
        clearPendingQuickTaps()
        val wasFinger = fingerStreamActive
        cancelActiveFingerStream()
        removeCallbacks(hoverHitWatchdog)
        removeCallbacks(routeSyncProbeRunnable)
        hitTestSeq++
        drawState = drawState.copy(epoch = 0)
        jsMetrics = jsMetrics.copy(epoch = 0, routeKey = "")
        syncFusedMetrics()
        penDown = false
        hoverActive = false
        hoverCachedInteractive = false
        hoverCachedAt = 0L
        hoverHitInFlight = false
        if (!wasFinger) rejectedFingerStream = false
        rejectFingersUntil = -1L
        if (clearOverlay) inkOverlay?.clearAll()
        trimIdleBuffers()
    }

    private var lastSyncProbeAt = 0L
    private val routeSyncProbeRunnable = Runnable {
        if (inkEnabledForPage && !drawBridgeReady) {
            inkPort?.post(JSONObject().put("op", "syncNative"))
        }
    }

    private fun probeDrawBridgeSync() {
        val now = SystemClock.uptimeMillis()
        if (now - lastSyncProbeAt < 500L) return
        lastSyncProbeAt = now
        inkPort?.post(JSONObject().put("op", "syncNative"))
    }

    fun clearOverlayForRouteChange() {
        navSeq++
        drawBridgeReady = false
        compositorValid = false
        lastCompScrollAtMs = 0L
        compSurfaceLeft = 0f
        compSurfaceTop = 0f
        compSurfaceW = 0f
        compSurfaceH = 0f
        hasBarRect = false
        pendingDoubleTapToggle = false
        pendingToolSeq = 0
        pendingToolSeqAtMs = 0L
        pendingToolSeqPort = null
        clearHighlightDrawCallbacks()
        cancelAllSafetyClears()
        cancelActivePen(discard = true)
        clearPendingQuickTaps()
        removeCallbacks(hoverHitWatchdog)
        removeCallbacks(routeSyncProbeRunnable)
        hitTestSeq++
        drawState = drawState.copy(epoch = 0)
        jsMetrics = jsMetrics.copy(epoch = 0, routeKey = "")
        syncFusedMetrics()
        penDown = false
        hoverActive = false
        hoverCachedInteractive = false
        hoverCachedAt = 0L
        hoverHitInFlight = false
        inkOverlay?.clearAll()
        trimIdleBuffers()
        postDelayed(routeSyncProbeRunnable, 600L)
    }

    fun onWindowFocusLost() {
        navSeq++
        pendingDoubleTapToggle = false
        clearHighlightDrawCallbacks()
        cancelAllSafetyClears()
        cancelActivePen(discard = true)
        clearPendingQuickTaps()
        val wasFinger = fingerStreamActive
        cancelActiveFingerStream()
        removeCallbacks(hoverHitWatchdog)
        removeCallbacks(routeSyncProbeRunnable)
        hitTestSeq++
        penDown = false
        hoverActive = false
        hoverCachedAt = 0L
        hoverHitInFlight = false
        if (!wasFinger) rejectedFingerStream = false
        rejectFingersUntil = -1L
        inkOverlay?.clearAll()
        trimIdleBuffers()
    }

    override fun onDetachedFromWindow() {
        clearHighlightDrawCallbacks()
        cancelAllSafetyClears()
        onWindowFocusLost()
        super.onDetachedFromWindow()
    }

    @SuppressLint("WrongConstant")
    private fun isPalmTool(e: MotionEvent, i: Int): Boolean =
        e.getToolType(i) == TOOL_TYPE_PALM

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

    private fun isStylusEvent(e: MotionEvent): Boolean = e.findPenIndex() >= 0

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
        if (inkEnabledForPage && !drawBridgeReady && e.findPenIndex() >= 0) {
            probeDrawBridgeSync()
        }
        if (inkEnabledForPage && drawBridgeReady && drawState.visible) {
            val idx = e.findPenIndex()
            if (idx >= 0) {
                when (e.actionMasked) {
                    MotionEvent.ACTION_HOVER_ENTER,
                    MotionEvent.ACTION_HOVER_MOVE -> {
                        if (!penDown) {
                            hoverActive = true
                            lastHoverAt = e.eventTime
                            cancelActiveFingerStream()
                            scheduleHoverHitTest(e.getX(idx), e.getY(idx), e.eventTime)
                        }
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
        val port = inkPort ?: return
        if (!port.isConnected || penDown || hoverHitInFlight || nowMs - lastHoverHitAt < 35L) return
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

        val u = surfaceHitU(xPx)
        val v = surfaceHitV(yPx)
        val seq = ++hitTestSeq
        port.sendRequest(
            JSONObject()
                .put("op", "hitTest")
                .put("u", u.toDouble())
                .put("v", v.toDouble()),
            idField = "reqId",
            timeoutMs = 250L
        ) { resp ->
            if (seq != hitTestSeq) return@sendRequest
            removeCallbacks(hoverHitWatchdog)
            hoverHitInFlight = false
            if (resp != null) {
                hoverCachedInteractive = resp.optBoolean("hit", true)
                hoverCachedX = xPx
                hoverCachedY = yPx
                hoverCachedAt = SystemClock.uptimeMillis()
            }
        }
    }

    override fun dispatchTouchEvent(e: MotionEvent): Boolean {
        if (inkEnabledForPage && !drawBridgeReady && e.actionMasked == MotionEvent.ACTION_DOWN && e.findPenIndex() >= 0) {
            probeDrawBridgeSync()
        }
        if (!inkEnabledForPage || !drawBridgeReady || !drawState.visible || geckoView == null || inkOverlay == null) {
            if (activePenMode != null) {
                cancelActivePen(discard = true)
                return true
            }
            if (e.pointerCount > 0 && !isStylusEvent(e)) {
                trackFingerEvent(e)
            }
            return super.dispatchTouchEvent(e)
        }

        if (e.pointerCount <= 0) return super.dispatchTouchEvent(e)
        val action = e.actionMasked
        val actionIdx = e.actionIndex.coerceIn(0, e.pointerCount - 1)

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
            if (e.deviceId != activePenDeviceId || (action == MotionEvent.ACTION_DOWN && !e.isPenAt(actionIdx))) {
                if (action == MotionEvent.ACTION_DOWN) rejectedFingerStream = true
                else if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) rejectedFingerStream = false
                return true
            }
            val j = e.findPointerIndex(activePenPointerId)
            if (j < 0) {
                if (!e.isPenAt(actionIdx)) {
                    if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
                        rejectedFingerStream = false
                    } else {
                        rejectedFingerStream = true
                    }
                    return true
                }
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
                    if (!canceled && pendingDoubleTapToggle) {
                        performDoubleTapToggle()
                    } else {
                        pendingDoubleTapToggle = false
                    }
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
            if (isPalmTool(e, i)) {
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
        getLocationOnScreen(tmpLoc)
        val offX = tmpLoc[0].toFloat()
        val offY = tmpLoc[1].toFloat()
        tmpPtrProps[0].clear()
        tmpPtrProps[0].id = lastFingerPointerId
        tmpPtrProps[0].toolType = lastFingerToolType
        tmpPtrCoords[0].clear()
        tmpPtrCoords[0].x = lastFingerX + offX
        tmpPtrCoords[0].y = lastFingerY + offY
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
        // Preserve screen origin (rawX - x == offX, rawY - y == offY) for Gecko PanZoomController!
        cancel.offsetLocation(-offX, -offY)
        clearFingerTracking()
        super.dispatchTouchEvent(cancel)
        cancel.recycle()
    }

    private fun beginPenGesture(e: MotionEvent, idx: Int) {
        hoverActive = false
        activePenDeviceId = e.deviceId
        activePenPointerId = e.getPointerId(idx)
        activePenSource = e.source
        activePenToolType = e.getToolType(idx)
        // Consistent downTime across synthetic DOWN/MOVE/UP/CANCEL for Gecko PanZoomController.mLastDownTime
        activePenDownTime = if (e.actionMasked == MotionEvent.ACTION_POINTER_DOWN) e.eventTime else e.downTime
        val xPx = e.getX(idx)
        val yPx = e.getY(idx)
        downStartX = xPx
        downStartY = yPx
        downStartTime = e.eventTime
        maxMoveDistPx = 0f

        if (isInsideBarRect(xPx, yPx)) {
            activePenMode = PenMode.PASS_TO_WEB
            dispatchSinglePointerToWeb(e, idx, MotionEvent.ACTION_DOWN)
            return
        }

        val isHardwareEraser = activePenToolType == MotionEvent.TOOL_TYPE_ERASER
        val nowUptime = SystemClock.uptimeMillis()
        val d = resources.displayMetrics.density.coerceAtLeast(1f)
        val hoverRadPx = 18f * d
        val dxH = xPx - hoverCachedX
        val dyH = yPx - hoverCachedY
        val hoverFresh = (nowUptime - hoverCachedAt) <= 350L && (dxH * dxH + dyH * dyH) <= hoverRadPx * hoverRadPx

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
        val port = inkPort
        if (port == null || !port.isConnected || width <= 0 || height <= 0) {
            commitPendingHitToInk()
            return
        }
        val reqId = ++pendingHitReqId
        val promotedTapId = LongArray(1)
        activeHitPromotedTapId = promotedTapId
        val u = surfaceHitU(xPx)
        val v = surfaceHitV(yPx)

        val d = resources.displayMetrics.density.coerceAtLeast(1f)
        val tapSlopPx = 12f * d
        cancelPendingHitTimeout()
        val timeout = Runnable {
            if (reqId != pendingHitReqId) return@Runnable
            pendingHitTimeoutRunnable = null
            if (activeHitPromotedTapId === promotedTapId) {
                activeHitPromotedTapId = null
            }
            if (activePenMode == PenMode.PENDING_HIT) {
                commitPendingHitToInk()
            }
        }
        pendingHitTimeoutRunnable = timeout
        postDelayed(timeout, 140L)

        port.sendRequest(
            JSONObject()
                .put("op", "hitTest")
                .put("u", u.toDouble())
                .put("v", v.toDouble()),
            idField = "reqId",
            timeoutMs = 140L
        ) { resp ->
            val tapId = promotedTapId[0]
            if (tapId != 0L) {
                val qt = removePendingQuickTap(tapId) ?: return@sendRequest
                // Fail-open to web tap if timed out (resp == null) or hit == true!
                val isInteractive = resp?.optBoolean("hit", true) ?: true
                resolvePendingQuickTap(qt, isInteractive)
                return@sendRequest
            }
            if (reqId != pendingHitReqId) return@sendRequest
            cancelPendingHitTimeout()
            if (activeHitPromotedTapId === promotedTapId) {
                activeHitPromotedTapId = null
            }
            if (activePenMode != PenMode.PENDING_HIT) return@sendRequest
            val isInteractive = resp?.optBoolean("hit", false) ?: false
            if (isInteractive && maxMoveDistPx <= tapSlopPx) {
                replayPendingHitToWeb()
            } else {
                commitPendingHitToInk()
            }
        }
    }

    private fun resolvePendingQuickTap(qt: PendingQuickTap, isInteractive: Boolean) {
        if (qt.capturedNav != navSeq || !inkEnabledForPage || !drawState.visible) {
            qt.recycleEvents()
            return
        }
        if (isInteractive) {
            if (activePenMode != null || fingerStreamActive) {
                qt.recycleEvents()
                return
            }
            try {
                if (qt.downCopy != null) {
                    super.dispatchTouchEvent(qt.downCopy)
                    super.dispatchTouchEvent(qt.upCopy)
                }
            } finally {
                qt.recycleEvents()
            }
        } else {
            qt.recycleEvents()
            val fresh = metrics
            val sMetrics = qt.strokeMetrics
            if (sMetrics.epoch > 0 && fresh.epoch > 0 && fresh.epoch != sMetrics.epoch) {
                return
            }
            val useMetrics = if (fresh.epoch > 0) fresh else sMetrics
            val needsRebase = useMetrics != sMetrics && shouldRebaseMetrics(sMetrics, useMetrics)
            if (qt.strokeTool == "eraser") {
                if (needsRebase) {
                    rebaseEraseArray(qt.eraseSnapshot, qt.eraseSnapshotCount, sMetrics, useMetrics)
                }
                flushEraseTap(qt.eraseSnapshot, qt.eraseSnapshotCount, useMetrics)
            } else {
                if (needsRebase) {
                    rebaseBufferToMetrics(qt.strokeSnapshot, useMetrics)
                }
                val style = NativeInkOverlayView.StrokeStyle(
                    isHighlighter = qt.strokeTool == "highlighter",
                    colorInt = qt.colorInt,
                    strokeWidthPx = if (qt.strokeTool == "highlighter") qt.widthCss * 5.2f * useMetrics.k else qt.widthCss * useMetrics.k,
                    isDark = qt.isDark
                )
                commitStrokeToWeb(
                    qt.strokeId,
                    qt.strokeTool,
                    qt.colorId,
                    style,
                    qt.widthCss,
                    useMetrics,
                    qt.strokeSnapshot
                )
            }
        }
    }

    private fun replayPendingHitToWeb() {
        predictorStreamActive = false
        inkOverlay?.clearEraserCursor()
        if (activeStrokeTool == "eraser" && nativeEraseStarted) {
            nativeEraseStarted = false
            inkPort?.post(
                JSONObject()
                    .put("op", "endNativeErase")
                    .put("commit", false)
                    .put("epoch", activeStrokeMetrics.epoch)
            )
        }
        eraseSegCount = 0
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

    private fun shouldRebaseMetrics(oldM: ViewportMetrics, fresh: ViewportMetrics): Boolean =
        oldM.epoch <= 0 ||
            (!oldM.fromCompositor && fresh.fromCompositor) ||
            oldM.pageLeft != fresh.pageLeft ||
            oldM.pageTop != fresh.pageTop ||
            oldM.surfaceOffsetX != fresh.surfaceOffsetX ||
            oldM.surfaceOffsetY != fresh.surfaceOffsetY ||
            oldM.svgDocLeft != fresh.svgDocLeft ||
            oldM.svgDocTop != fresh.svgDocTop ||
            oldM.k != fresh.k

    private fun rebaseEraseArray(
        buf: FloatArray,
        floatCount: Int,
        oldM: ViewportMetrics,
        fresh: ViewportMetrics
    ) {
        var i = 0
        while (i + 3 < floatCount) {
            val x0Px = svgToPxX(buf[i], oldM)
            val y0Px = svgToPxY(buf[i + 1], oldM)
            val x1Px = svgToPxX(buf[i + 2], oldM)
            val y1Px = svgToPxY(buf[i + 3], oldM)
            buf[i] = pxToSvgX(x0Px, fresh)
            buf[i + 1] = pxToSvgY(y0Px, fresh)
            buf[i + 2] = pxToSvgX(x1Px, fresh)
            buf[i + 3] = pxToSvgY(y1Px, fresh)
            i += 4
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
        val oldM = activeStrokeMetrics
        val oldEpoch = oldM.epoch
        if (oldEpoch > 0 && fresh.epoch != oldEpoch) return false
        if (oldM == fresh) return true
        if (!shouldRebaseMetrics(oldM, fresh)) {
            activeStrokeMetrics = fresh
            return true
        }
        if (activeStrokeTool == "eraser") {
            rebaseEraseArray(eraseSegBuf, eraseSegCount, oldM, fresh)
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
                strokeWidthPx = if (activeStrokeTool == "highlighter") activeStrokeWidthCss * 5.2f * fresh.k else activeStrokeWidthCss * fresh.k,
                isDark = activeStrokeDark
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
                inkPort?.post(
                    JSONObject()
                        .put("op", "beginNativeErase")
                        .put("epoch", activeStrokeMetrics.epoch)
                )
            }
            if (!lastEraseCssX.isNaN() && !lastEraseCssY.isNaN()) {
                val em = activeStrokeMetrics
                inkOverlay?.renderEraserCursor(
                    svgToPxX(lastEraseCssX, em),
                    svgToPxY(lastEraseCssY, em),
                    eraserRadiusCss(em) * em.k,
                    drawState.dark
                )
            }
            removeCallbacks(eraseFlushRunnable)
            eraseFlushScheduled = false
            flushEraseNow()
        } else if (activeBuf.size > 0) {
            renderCurrentWet(hasPred = false, predX = 0f, predY = 0f, predR = 0f)
        }
    }

    private fun cancelPendingHitTimeout() {
        pendingHitTimeoutRunnable?.let { removeCallbacks(it) }
        pendingHitTimeoutRunnable = null
    }

    private fun removePendingQuickTap(tapId: Long): PendingQuickTap? {
        val iter = pendingQuickTaps.iterator()
        while (iter.hasNext()) {
            val qt = iter.next()
            if (qt.reqId == tapId) {
                iter.remove()
                qt.timeoutRunnable?.let { removeCallbacks(it) }
                qt.timeoutRunnable = null
                return qt
            }
        }
        return null
    }

    private fun clearPendingQuickTaps() {
        while (pendingQuickTaps.isNotEmpty()) {
            val qt = pendingQuickTaps.removeFirst()
            qt.timeoutRunnable?.let { removeCallbacks(it) }
            qt.timeoutRunnable = null
            qt.recycleEvents()
        }
        cancelPendingHitTimeout()
        activeHitPromotedTapId = null
        pendingHitReqId++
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
            eraseSegCount = 0
            addEraseSeg(cssX, cssY, cssX, cssY)
            if (immediate) {
                nativeEraseStarted = true
                inkPort?.post(
                    JSONObject()
                        .put("op", "beginNativeErase")
                        .put("epoch", m.epoch)
                )
                inkOverlay?.renderEraserCursor(xPx, yPx, eraserRadiusCss(m) * m.k, drawState.dark)
                scheduleEraseFlush()
            } else {
                nativeEraseStarted = false
            }
            return
        }

        activeStrokeId = nextStrokeId++
        activeStrokeColorId = drawState.colorId
        activeStrokeDark = drawState.dark
        activeStrokeColorInt = parseHexColor(drawState.colorHex, if (activeStrokeDark) Color.WHITE else Color.BLACK)
        activeStrokeWidthCss = drawState.widthPx
        activeStrokeStyle = NativeInkOverlayView.StrokeStyle(
            isHighlighter = activeStrokeTool == "highlighter",
            colorInt = activeStrokeColorInt,
            strokeWidthPx = if (activeStrokeTool == "highlighter") activeStrokeWidthCss * 5.2f * m.k else activeStrokeWidthCss * m.k,
            isDark = activeStrokeDark
        )
        activeBuf.clear()
        smoothVelCss = 0f
        lastRawTimeMs = e.eventTime
        lastRawCssX = cssX
        lastRawCssY = cssY

        if (e.pointerCount == 1) {
            predictorStreamActive = true
            safeRecordPredictor(e)
        } else {
            predictorStreamActive = false
        }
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
                if (maxMoveDistPx > 10f * resources.displayMetrics.density.coerceAtLeast(1f)) {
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
                if (activePenMode == null) return
            }
            queueEraseTo(pxToSvgX(xPx, m), pxToSvgY(yPx, m), schedule = (activePenMode == PenMode.ERASING))
            if (activePenMode == PenMode.ERASING) {
                inkOverlay?.renderEraserCursor(xPx, yPx, eraserRadiusCss(m) * m.k, drawState.dark)
            }
            return
        }

        if (e.pointerCount > 1) {
            predictorStreamActive = false
        } else if (predictorStreamActive) {
            safeRecordPredictor(e)
        }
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
            renderCurrentWetWithPrediction()
        }
    }

    private fun renderCurrentWetWithPrediction() {
        var hasPred = false
        var predX = 0f
        var predY = 0f
        var predR = 0f
        val predEvent = if (predictorStreamActive) {
            try { predictor?.predict() } catch (_: Throwable) { null }
        } else {
            null
        }
        if (predEvent != null) {
            try {
                val n = activeBuf.size
                if (n > 0 && activePenPointerId >= 0) {
                    val pi = predEvent.findPointerIndex(activePenPointerId)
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

    private fun splitActiveStrokeChunk() {
        if (activePenMode != PenMode.DRAWING || activeBuf.size < 2) return
        if (!rebaseActiveStrokeToMetrics(metrics)) {
            cancelActivePen(discard = true)
            return
        }
        val n = activeBuf.size
        val x0p = activeBuf.xPx[n - 2]; val y0p = activeBuf.yPx[n - 2]; val r0p = activeBuf.rPx[n - 2]
        val x0c = activeBuf.xCss[n - 2]; val y0c = activeBuf.yCss[n - 2]; val r0c = activeBuf.rCss[n - 2]
        val x1p = activeBuf.xPx[n - 1]; val y1p = activeBuf.yPx[n - 1]; val r1p = activeBuf.rPx[n - 1]
        val x1c = activeBuf.xCss[n - 1]; val y1c = activeBuf.yCss[n - 1]; val r1c = activeBuf.rCss[n - 1]

        commitStrokeToWeb(
            activeStrokeId,
            activeStrokeTool,
            activeStrokeColorId,
            activeStrokeStyle,
            activeStrokeWidthCss,
            activeStrokeMetrics,
            activeBuf
        )

        activeStrokeId = nextStrokeId++
        activeBuf.clear()
        activeBuf.add(x0p, y0p, r0p, x0c, y0c, r0c)
        activeBuf.add(x1p, y1p, r1p, x1c, y1c, r1c)
    }

    private fun appendPenSample(
        xPx: Float,
        yPx: Float,
        pressure: Float,
        timeMs: Long,
        forceFinal: Boolean = false
    ) {
        if (activeBuf.size >= MAX_ACTIVE_STROKE_POINTS) {
            if (activePenMode == PenMode.DRAWING && !forceFinal) {
                splitActiveStrokeChunk()
                if (activePenMode != PenMode.DRAWING) return
            } else {
                return
            }
        }
        val m = activeStrokeMetrics
        val cssX = pxToSvgX(xPx, m)
        val cssY = pxToSvgY(yPx, m)
        val dt = max(1.5f, (timeMs - lastRawTimeMs).toFloat())
        val rdx = cssX - lastRawCssX
        val rdy = cssY - lastRawCssY
        val rawDistCss = sqrt(rdx * rdx + rdy * rdy)
        val instVel = (rawDistCss * m.vvScale) / dt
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
        val minStepCss = ((if (forceFinal) 0.8f else 2.2f) / m.k)
            .coerceIn(if (forceFinal) 0.08f else 0.22f, if (forceFinal) 0.5f else 1.15f)
        val minSq = minStepCss * minStepCss
        if (pdx * pdx + pdy * pdy < minSq) return

        val alpha = if (forceFinal) 1.0f else 0.72f
        val sxCss = prevCssX + pdx * alpha
        val syCss = prevCssY + pdy * alpha
        val srCss = if (forceFinal && pressure <= 0.005f) {
            prevRCss
        } else {
            val rTarget = InkGeometry.computeCssRadius(activeStrokeWidthCss, smoothVelCss, pressure, hasPhysicalPressure = true)
            prevRCss * 0.35f + rTarget * 0.65f
        }
        activeBuf.add(
            svgToPxX(sxCss, m),
            svgToPxY(syCss, m),
            srCss * m.k,
            sxCss,
            syCss,
            srCss
        )
        if (!forceFinal && activeBuf.size >= MAX_ACTIVE_STROKE_POINTS && activePenMode == PenMode.DRAWING) {
            splitActiveStrokeChunk()
        }
    }

    private fun finishPenGesture(e: MotionEvent, idx: Int, canceled: Boolean) {
        if (canceled) {
            cancelActivePen(discard = true)
            return
        }

        val mode = activePenMode
        if (mode == PenMode.PASS_TO_WEB) {
            dispatchSinglePointerToWeb(e, idx, MotionEvent.ACTION_UP)
            resetActivePenVars(clearDoubleTap = false)
            return
        }

        val endDx = e.getX(idx) - downStartX
        val endDy = e.getY(idx) - downStartY
        val dEnd = sqrt(endDx * endDx + endDy * endDy)
        if (dEnd > maxMoveDistPx) maxMoveDistPx = dEnd

        // Quick tap / tiny dash while hit-test is still pending: promote the in-flight hitTest into bounded queue
        val tapSlopPx = 12f * resources.displayMetrics.density.coerceAtLeast(1f)
        if (mode == PenMode.PENDING_HIT && maxMoveDistPx <= tapSlopPx && (e.eventTime - downStartTime) <= 450L) {
            if (activeStrokeTool != "eraser") {
                appendPenSample(e.getX(idx), e.getY(idx), e.getPressure(idx), e.eventTime, forceFinal = true)
            } else {
                queueEraseTo(
                    pxToSvgX(e.getX(idx), activeStrokeMetrics),
                    pxToSvgY(e.getY(idx), activeStrokeMetrics),
                    schedule = false,
                    forceFinal = true
                )
            }
            val capturedNav = navSeq
            val downCopy = pendingHitEvents.firstOrNull()?.let { MotionEvent.obtain(it) }
            // Clamp replayed upCopy timestamp so Gecko APZ always sees a crisp click, never a long-press
            val clampedUpTime = if (downCopy != null) {
                downCopy.eventTime + (e.eventTime - downCopy.eventTime).coerceIn(1L, 120L)
            } else {
                e.eventTime
            }
            val upCopy = obtainSinglePointerEvent(e, idx, MotionEvent.ACTION_UP, overrideEventTime = clampedUpTime)
            val port = inkPort
            val promotedHolder = activeHitPromotedTapId
            if (port != null && port.isConnected && promotedHolder != null) {
                val tapId = ++quickTapReqSeq
                promotedHolder[0] = tapId
                activeHitPromotedTapId = null
                cancelPendingHitTimeout()
                val eraseSnapCount = eraseSegCount
                val eraseSnap = if (eraseSnapCount > 0) eraseSegBuf.copyOf(eraseSnapCount) else FloatArray(0)
                val qt = PendingQuickTap(
                    reqId = tapId,
                    capturedNav = capturedNav,
                    downCopy = downCopy,
                    upCopy = upCopy,
                    strokeSnapshot = activeBuf.snapshot(),
                    eraseSnapshot = eraseSnap,
                    eraseSnapshotCount = eraseSnapCount,
                    strokeId = activeStrokeId,
                    strokeTool = activeStrokeTool,
                    colorId = activeStrokeColorId,
                    colorInt = activeStrokeColorInt,
                    isDark = activeStrokeDark,
                    widthCss = activeStrokeWidthCss,
                    strokeMetrics = activeStrokeMetrics
                )
                while (pendingQuickTaps.size >= MAX_PENDING_QUICK_TAPS) {
                    val dropped = pendingQuickTaps.removeFirst()
                    dropped.timeoutRunnable?.let { removeCallbacks(it) }
                    dropped.timeoutRunnable = null
                    dropped.recycleEvents()
                }
                val tapFallback = Runnable {
                    val expired = removePendingQuickTap(tapId) ?: return@Runnable
                    resolvePendingQuickTap(expired, isInteractive = true)
                }
                qt.timeoutRunnable = tapFallback
                pendingQuickTaps.addLast(qt)
                postDelayed(tapFallback, 220L)
                resetActivePenVars(clearDoubleTap = false)
                return
            } else {
                // Port disconnected during quick tap -> fail-open replay to web
                resetActivePenVars(clearDoubleTap = false)
                try {
                    if (downCopy != null) {
                        super.dispatchTouchEvent(downCopy)
                        super.dispatchTouchEvent(upCopy)
                    }
                } finally {
                    downCopy?.recycle()
                    upCopy.recycle()
                }
                return
            }
        }

        if (activeStrokeTool == "eraser") {
            if (!rebaseActiveStrokeToMetrics(metrics)) {
                cancelActivePen(discard = true)
                return
            }
            if (!nativeEraseStarted) {
                nativeEraseStarted = true
                inkPort?.post(
                    JSONObject()
                        .put("op", "beginNativeErase")
                        .put("epoch", activeStrokeMetrics.epoch)
                )
            }
            activePenMode = PenMode.ERASING
            queueEraseTo(
                pxToSvgX(e.getX(idx), activeStrokeMetrics),
                pxToSvgY(e.getY(idx), activeStrokeMetrics),
                schedule = false,
                forceFinal = true
            )
            removeCallbacks(eraseFlushRunnable)
            eraseFlushScheduled = false
            flushEraseNow()
            inkPort?.post(
                JSONObject()
                    .put("op", "endNativeErase")
                    .put("commit", true)
                    .put("epoch", activeStrokeMetrics.epoch)
            )
            resetActivePenVars(clearDoubleTap = false)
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
        resetActivePenVars(clearDoubleTap = false)
    }

    private fun commitStrokeToWeb(
        strokeId: Long,
        tool: String,
        colorId: String,
        style: NativeInkOverlayView.StrokeStyle,
        widthCss: Float,
        m: ViewportMetrics,
        buf: StrokeBuffer,
        capturedNav: Long = navSeq
    ) {
        val n = buf.size
        if (n <= 0) {
            inkOverlay?.cancelActive()
            return
        }
        inkOverlay?.moveActiveToPending(strokeId, style, buf.xPx, buf.yPx, buf.rPx, n, m.k)
        val retrySnapshot = buf.snapshotForRetry()
        sendStrokeCommitToWeb(
            strokeId, tool, colorId, style, widthCss, m,
            buf.xCss, buf.yCss, buf.rCss, n,
            retrySnapshot = retrySnapshot,
            capturedNav = capturedNav
        )
    }

    private fun sendStrokeCommitToWeb(
        strokeId: Long,
        tool: String,
        colorId: String,
        style: NativeInkOverlayView.StrokeStyle,
        widthCss: Float,
        m: ViewportMetrics,
        xCss: FloatArray,
        yCss: FloatArray,
        rCss: FloatArray,
        n: Int,
        retrySnapshot: RetrySnapshot?,
        capturedNav: Long
    ) {
        val port = inkPort
        if (port == null || !port.isConnected || m.epoch <= 0) {
            cancelSafetyClear(strokeId)
            inkOverlay?.clearPendingStroke(strokeId, urgent = true)
            return
        }

        // CRITICAL: Pack into flat 1D Double JSONArray (stride 3) to avoid GeckoBundle 2D/mixed-type crash!
        val pts = JSONArray()
        for (i in 0 until n) {
            GeckoPortChannel.putSafeDouble(pts, xCss[i].toDouble())
            GeckoPortChannel.putSafeDouble(pts, yCss[i].toDouble())
            GeckoPortChannel.putSafeDouble(pts, rCss[i].toDouble())
        }
        val payload = JSONObject()
            .put("op", "commitNativeStroke")
            .put("id", strokeId.toDouble())
            .put("epoch", m.epoch)
            .put("tool", tool)
            .put("colorId", colorId)
            .put("width", Math.round(widthCss.toDouble() * 100.0) / 100.0)
            .put("pts", pts)

        cancelSafetyClear(strokeId)
        lateinit var safetyClear: Runnable
        safetyClear = Runnable {
            if (activeSafetyClears[strokeId] === safetyClear) {
                activeSafetyClears.remove(strokeId)
            }
            inkOverlay?.clearPendingStroke(strokeId, urgent = true)
        }
        val clearSafety = {
            if (activeSafetyClears[strokeId] === safetyClear) {
                activeSafetyClears.remove(strokeId)
            }
            removeCallbacks(safetyClear)
        }
        activeSafetyClears[strokeId] = safetyClear
        postDelayed(safetyClear, 480L)

        port.sendRequest(payload, idField = "reqId", timeoutMs = 450L) { resp ->
            if (resp != null && resp.optBoolean("ok", false)) {
                val session = geckoSession
                if (session != null && session.isOpen) {
                    // Synchronize native pending clear with GeckoView WebRender GPU presentation
                    // for BOTH pen and highlighter so the wet/pending stroke never disappears
                    // 1-3 frames before WebRender swaps the dry SVG onto SurfaceFlinger (zero pen-lift blink!).
                    // - Pen (opaque): overlap with identical dry SVG is visually invisible; wait for 2 WebRender
                    //   compositor frames (or 110ms idle fallback / immediate scroll clear) + 1 Choreographer frame.
                    // - Highlighter (translucent): wait for 1 WebRender frame (after JS 1-rAF) or 55ms fallback.
                    // CRITICAL: Never call removeDrawCallback synchronously inside cb.run() (ConcurrentModificationException)!
                    val isHl = tool == "highlighter"
                    val requiredDraws = if (isHl) 1 else 2
                    val fallbackDelayMs = if (isHl) 55L else 110L
                    var drawCount = 0
                    var cleared = false
                    lateinit var drawCb: Runnable
                    lateinit var cancelHandle: () -> Unit
                    lateinit var scrollFlushHandle: () -> Unit
                    val finishClear: (Boolean) -> Unit = { useNextAnimFrame ->
                        if (!cleared) {
                            cleared = true
                            clearSafety()
                            activeHighlightDrawCbs.remove(cancelHandle)
                            committedScrollClearCbs.remove(scrollFlushHandle)
                            post {
                                runCatching { session.compositorController.removeDrawCallback(drawCb) }
                            }
                            if (useNextAnimFrame) {
                                postOnAnimation { inkOverlay?.clearPendingStroke(strokeId, urgent = false) }
                            } else {
                                inkOverlay?.clearPendingStroke(strokeId, urgent = false)
                            }
                        }
                    }
                    val fallbackClear = Runnable {
                        finishClear(false)
                    }
                    drawCb = Runnable {
                        if (cleared) return@Runnable
                        if (++drawCount < requiredDraws) return@Runnable
                        removeCallbacks(fallbackClear)
                        finishClear(!isHl)
                    }
                    cancelHandle = {
                        if (!cleared) {
                            cleared = true
                            removeCallbacks(fallbackClear)
                            clearSafety()
                            committedScrollClearCbs.remove(scrollFlushHandle)
                            runCatching { session.compositorController.removeDrawCallback(drawCb) }
                        }
                    }
                    scrollFlushHandle = {
                        removeCallbacks(fallbackClear)
                        finishClear(false)
                    }
                    activeHighlightDrawCbs.add(cancelHandle)
                    committedScrollClearCbs.add(scrollFlushHandle)
                    postDelayed(fallbackClear, fallbackDelayMs)
                    runCatching { session.compositorController.addDrawCallback(drawCb) }.onFailure {
                        removeCallbacks(fallbackClear)
                        activeHighlightDrawCbs.remove(cancelHandle)
                        committedScrollClearCbs.remove(scrollFlushHandle)
                        cancelHandle()
                        inkOverlay?.clearPendingStroke(strokeId, urgent = false)
                    }
                } else {
                    clearSafety()
                    postDelayed({ inkOverlay?.clearPendingStroke(strokeId, urgent = false) }, if (tool == "highlighter") 32L else 64L)
                }
                return@sendRequest
            }

            clearSafety()
            if (retrySnapshot != null && capturedNav == navSeq && inkEnabledForPage && drawState.visible) {
                val freshMetricsObj = resp?.optJSONObject("metrics")
                if (freshMetricsObj != null) {
                    updateViewportMetrics(freshMetricsObj)
                }
                val fresh = metrics
                if (fresh.epoch > 0 && fresh.epoch != m.epoch &&
                    (m.epoch <= 0 || m.routeKey.isEmpty() || fresh.routeKey.isEmpty() || fresh.routeKey == m.routeKey)
                ) {
                    val rn = retrySnapshot.count
                    val rebasedXCss = FloatArray(rn)
                    val rebasedYCss = FloatArray(rn)
                    for (i in 0 until rn) {
                        rebasedXCss[i] = pxToSvgX(retrySnapshot.xPx[i], fresh)
                        rebasedYCss[i] = pxToSvgY(retrySnapshot.yPx[i], fresh)
                    }
                    val freshStyle = NativeInkOverlayView.StrokeStyle(
                        isHighlighter = style.isHighlighter,
                        colorInt = style.colorInt,
                        strokeWidthPx = if (style.isHighlighter) widthCss * 5.2f * fresh.k else widthCss * fresh.k,
                        isDark = style.isDark
                    )
                    sendStrokeCommitToWeb(
                        strokeId, tool, colorId, freshStyle, widthCss, fresh,
                        rebasedXCss, rebasedYCss, retrySnapshot.rCss, rn,
                        retrySnapshot = null,
                        capturedNav = capturedNav
                    )
                    return@sendRequest
                }
            }
            inkOverlay?.clearPendingStroke(strokeId, urgent = true)
        }
    }

    private fun cancelActivePen(discard: Boolean) {
        val mode = activePenMode ?: return
        if (mode == PenMode.PASS_TO_WEB) {
            getLocationOnScreen(tmpLoc)
            val offX = tmpLoc[0].toFloat()
            val offY = tmpLoc[1].toFloat()
            tmpPtrProps[0].clear()
            tmpPtrProps[0].id = activePenPointerId.coerceAtLeast(0)
            tmpPtrProps[0].toolType = activePenToolType
            tmpPtrCoords[0].clear()
            tmpPtrCoords[0].x = downStartX + offX
            tmpPtrCoords[0].y = downStartY + offY
            val cancelEv = MotionEvent.obtain(
                activePenDownTime,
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
            cancelEv.offsetLocation(-offX, -offY)
            super.dispatchTouchEvent(cancelEv)
            cancelEv.recycle()
        } else if (discard) {
            inkOverlay?.cancelActive()
            if (activeStrokeTool == "eraser") {
                eraseSegCount = 0
                if (nativeEraseStarted) {
                    inkPort?.post(
                        JSONObject()
                            .put("op", "endNativeErase")
                            .put("commit", false)
                            .put("epoch", activeStrokeMetrics.epoch)
                    )
                }
            }
        }
        resetActivePenVars()
    }

    private fun resetActivePenVars(clearDoubleTap: Boolean = true) {
        cancelPendingHitTimeout()
        activeHitPromotedTapId = null
        pendingHitReqId++
        if (clearDoubleTap) {
            pendingDoubleTapToggle = false
        }
        removeCallbacks(eraseFlushRunnable)
        eraseFlushScheduled = false
        inkOverlay?.clearEraserCursor()
        penDown = false
        hoverActive = false
        predictorStreamActive = false
        activePenMode = null
        activePenDeviceId = -1
        activePenPointerId = -1
        activePenDownTime = 0L
        nativeEraseStarted = false
        activeBuf.clear()
        activeBuf.trimIfLarge()
        lastEraseCssX = Float.NaN
        lastEraseCssY = Float.NaN
        eraseSegCount = 0
        if (eraseSegBuf.size > 512) {
            eraseSegBuf = FloatArray(128)
        }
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

    private fun addEraseSeg(x0: Float, y0: Float, x1: Float, y1: Float) {
        if (eraseSegCount + 4 > MAX_ERASE_SEG_FLOATS) {
            if (activePenMode == PenMode.ERASING && nativeEraseStarted) {
                removeCallbacks(eraseFlushRunnable)
                eraseFlushScheduled = false
                flushEraseNow()
                if (activePenMode != PenMode.ERASING) return
            }
            if (eraseSegCount + 4 > MAX_ERASE_SEG_FLOATS) return
        }
        val i = eraseSegCount
        if (i + 4 > eraseSegBuf.size) {
            var next = eraseSegBuf.size shl 1
            while (next < i + 4) next = next shl 1
            eraseSegBuf = eraseSegBuf.copyOf(next.coerceAtMost(MAX_ERASE_SEG_FLOATS))
        }
        eraseSegBuf[i] = x0
        eraseSegBuf[i + 1] = y0
        eraseSegBuf[i + 2] = x1
        eraseSegBuf[i + 3] = y1
        eraseSegCount = i + 4
    }

    private fun queueEraseTo(cssX: Float, cssY: Float, schedule: Boolean = true, forceFinal: Boolean = false) {
        if (!lastEraseCssX.isNaN()) {
            val dx = cssX - lastEraseCssX
            val dy = cssY - lastEraseCssY
            if (!forceFinal && dx * dx + dy * dy < 0.2025f) return
            addEraseSeg(lastEraseCssX, lastEraseCssY, cssX, cssY)
            if (activePenMode == null) return
            if (schedule) scheduleEraseFlush()
        }
        lastEraseCssX = cssX
        lastEraseCssY = cssY
    }

    private fun scheduleEraseFlush() {
        if (eraseFlushScheduled) return
        eraseFlushScheduled = true
        val elapsed = SystemClock.uptimeMillis() - lastEraseFlushAtMs
        val delay = (ERASE_FLUSH_INTERVAL_MS - elapsed).coerceAtLeast(0L)
        if (delay == 0L) {
            postOnAnimation(eraseFlushRunnable)
        } else {
            postDelayed(eraseFlushRunnable, delay)
        }
    }

    private fun flushEraseNow() {
        if (activePenMode != PenMode.ERASING || !nativeEraseStarted || eraseSegCount <= 0) return
        if (!rebaseActiveStrokeToMetrics(metrics)) {
            cancelActivePen(discard = true)
            return
        }
        lastEraseFlushAtMs = SystemClock.uptimeMillis()
        val count = eraseSegCount
        eraseSegCount = 0
        flushEraseSegments(eraseSegBuf, count, activeStrokeMetrics)
    }

    // Flat 1D Double JSONArray (stride 4) -> safe for GeckoBundle.fromJSONValue
    private fun buildFlatEraseArray(buf: FloatArray, floatCount: Int): JSONArray {
        val arr = JSONArray()
        var i = 0
        while (i + 3 < floatCount) {
            val x0 = buf[i]
            val y0 = buf[i + 1]
            val x1 = buf[i + 2]
            val y1 = buf[i + 3]
            if (x0.isFinite() && y0.isFinite() && x1.isFinite() && y1.isFinite()) {
                GeckoPortChannel.putSafeDouble(arr, x0.toDouble())
                GeckoPortChannel.putSafeDouble(arr, y0.toDouble())
                GeckoPortChannel.putSafeDouble(arr, x1.toDouble())
                GeckoPortChannel.putSafeDouble(arr, y1.toDouble())
            }
            i += 4
        }
        return arr
    }

    private fun eraserRadiusCss(m: ViewportMetrics): Float =
        (11f / m.vvScale).coerceIn(2.0f, 22f)

    private fun flushEraseSegments(buf: FloatArray, floatCount: Int, m: ViewportMetrics) {
        if (floatCount < 4) return
        val arr = buildFlatEraseArray(buf, floatCount)
        if (arr.length() == 0) return
        val radiusCss = eraserRadiusCss(m)
        inkPort?.post(
            JSONObject()
                .put("op", "eraseNativeSegments")
                .put("segs", arr)
                .put("radiusCss", radiusCss.toDouble())
                .put("epoch", m.epoch)
        )
    }

    private fun flushEraseTap(buf: FloatArray, floatCount: Int, m: ViewportMetrics) {
        if (floatCount < 4) return
        val arr = buildFlatEraseArray(buf, floatCount)
        if (arr.length() == 0) return
        val radiusCss = eraserRadiusCss(m)
        inkPort?.post(
            JSONObject()
                .put("op", "eraseNativeTap")
                .put("segs", arr)
                .put("radiusCss", radiusCss.toDouble())
                .put("epoch", m.epoch)
        )
    }

    private fun obtainSinglePointerEvent(
        src: MotionEvent,
        idx: Int,
        targetAction: Int,
        overrideEventTime: Long = src.eventTime
    ): MotionEvent {
        val rawOffX = src.rawX - src.x
        val rawOffY = src.rawY - src.y
        src.getPointerProperties(idx, tmpPtrProps[0])
        src.getPointerCoords(idx, tmpPtrCoords[0])
        tmpPtrCoords[0].x += rawOffX
        tmpPtrCoords[0].y += rawOffY
        val ev = MotionEvent.obtain(
            activePenDownTime,
            overrideEventTime,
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
        // Restores local (x, y) while keeping exact screen origin (rawX - x == rawOffX, rawY - y == rawOffY)
        ev.offsetLocation(-rawOffX, -rawOffY)
        return ev
    }

    private fun dispatchSinglePointerToWeb(src: MotionEvent, idx: Int, targetAction: Int) {
        val ev = obtainSinglePointerEvent(src, idx, targetAction)
        super.dispatchTouchEvent(ev)
        ev.recycle()
    }

    private fun pxToSvgX(xPx: Float, m: ViewportMetrics): Float =
        (xPx - m.surfaceOffsetX) / m.k + m.pageLeft - m.svgDocLeft

    private fun pxToSvgY(yPx: Float, m: ViewportMetrics): Float =
        (yPx - m.surfaceOffsetY) / m.k + m.pageTop - m.svgDocTop

    private fun svgToPxX(xCss: Float, m: ViewportMetrics): Float =
        (xCss + m.svgDocLeft - m.pageLeft) * m.k + m.surfaceOffsetX

    private fun svgToPxY(yCss: Float, m: ViewportMetrics): Float =
        (yCss + m.svgDocTop - m.pageTop) * m.k + m.surfaceOffsetY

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
        private const val MAX_PENDING_QUICK_TAPS = 6
        private const val MAX_ACTIVE_STROKE_POINTS = 2400
        private const val MAX_ERASE_SEG_FLOATS = 2048
        private const val ERASE_FLUSH_INTERVAL_MS = 16L
        private const val PENDING_TOOL_SEQ_TIMEOUT_MS = 1_200L
    }
}
