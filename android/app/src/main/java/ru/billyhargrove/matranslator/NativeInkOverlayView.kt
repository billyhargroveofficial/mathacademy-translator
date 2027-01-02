package ru.billyhargrove.matranslator

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.PorterDuff
import android.os.Build
import android.os.Looper
import android.os.SystemClock
import android.util.AttributeSet
import android.view.Surface
import android.view.SurfaceControl
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.widget.FrameLayout
import androidx.graphics.lowlatency.CanvasFrontBufferedRenderer
import androidx.graphics.surface.SurfaceControlCompat
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Zero-allocation 144Hz/240Hz wet-stroke overlay sitting on top of MathGeckoView.
 *
 * Wave 2 Hardening:
 * - Primitive double-buffered WetBuffer swap under a tiny lock: 0 object allocations & 0 data races per move.
 * - Reusable renderScratch / uiScratch passed into InkGeometry for zero GC pressure during rapid strokes.
 * - onMultiBufferedLayerRenderComplete re-kicks front buffer when a new wet stroke is already active,
 *   allowing urgent pending-stroke clears (highlighter / rejected strokes) without wedging frontRenderQueued.
 * - Clean fallbackToSoftwareView() on any CanvasFrontBufferedRenderer failure path.
 */
@SuppressLint("NewApi")
class NativeInkOverlayView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null
) : FrameLayout(context, attrs) {

    data class StrokeStyle(
        val isHighlighter: Boolean,
        val colorInt: Int,
        val strokeWidthPx: Float,
        val isDark: Boolean = true
    )

    private class WetBuffer(initialCap: Int = 256) {
        var strokeId: Long = 0L
        var style: StrokeStyle = DEFAULT_STYLE
        var xPx = FloatArray(initialCap)
        var yPx = FloatArray(initialCap)
        var rPx = FloatArray(initialCap)
        var count: Int = 0
        var hasPred: Boolean = false
        var predX: Float = 0f
        var predY: Float = 0f
        var predR: Float = 0f
        var scaleK: Float = 2f

        fun copyFrom(
            strokeId: Long,
            style: StrokeStyle,
            srcX: FloatArray,
            srcY: FloatArray,
            srcR: FloatArray,
            count: Int,
            hasPred: Boolean,
            predX: Float,
            predY: Float,
            predR: Float,
            scaleK: Float
        ) {
            if (count > xPx.size) {
                var next = xPx.size.coerceAtLeast(256)
                while (next < count) next = next shl 1
                xPx = FloatArray(next)
                yPx = FloatArray(next)
                rPx = FloatArray(next)
            }
            this.strokeId = strokeId
            this.style = style
            System.arraycopy(srcX, 0, xPx, 0, count)
            System.arraycopy(srcY, 0, yPx, 0, count)
            System.arraycopy(srcR, 0, rPx, 0, count)
            this.count = count
            this.hasPred = hasPred
            this.predX = predX
            this.predY = predY
            this.predR = predR
            this.scaleK = scaleK
        }

        fun trimIfLarge() {
            if (count == 0 && xPx.size > 4096) {
                xPx = FloatArray(256)
                yPx = FloatArray(256)
                rPx = FloatArray(256)
            }
        }
    }

    private data class BakedPendingStroke(
        val strokeId: Long,
        val style: StrokeStyle,
        val path: Path
    )

    private val surfaceView: SurfaceView = SurfaceView(context).apply {
        setZOrderMediaOverlay(true)
        holder.setFormat(PixelFormat.TRANSLUCENT)
        isClickable = false
        isFocusable = false
        visibility = View.GONE
    }

    private val fallbackView: FallbackCanvasView = FallbackCanvasView(context).apply {
        isClickable = false
        isFocusable = false
    }

    @Volatile
    private var frontRenderer: CanvasFrontBufferedRenderer<Unit>? = null
    @Volatile
    private var frontBufferRequested: Boolean = false
    @Volatile
    private var useFrontBuffer: Boolean = false
    @Volatile
    private var surfaceReady: Boolean = false
    @Volatile
    private var surfaceDestroyedSinceInit: Boolean = false
    @Volatile
    private var pendingMultiClearDirty: Boolean = false
    private val frontRenderQueued = AtomicBoolean(false)
    private val frontRenderQueuedAtMs = AtomicLong(0L)
    @Volatile
    private var consecutiveFrontStalls: Int = 0
    @Volatile
    private var lastFrontFallbackAtMs: Long = 0L
    private val frontBufferFailures = AtomicInteger(0)
    private val scratchResetGen = AtomicInteger(0)

    private val reKickFrontRunnable = Runnable {
        val fr = frontRenderer
        if ((hasActiveWet || hasActiveEraser) && useFrontBuffer && surfaceReady &&
            !surfaceDestroyedSinceInit && fr != null && fr.isValid()
        ) {
            if (frontRenderQueued.compareAndSet(false, true)) {
                frontRenderQueuedAtMs.set(SystemClock.uptimeMillis())
                try {
                    fr.renderFrontBufferedLayer(Unit)
                } catch (_: Throwable) {
                    frontRenderQueued.set(false)
                    frontRenderQueuedAtMs.set(0L)
                    fallbackToSoftwareView()
                }
            }
        }
    }

    // Wet stroke stage (UI writes frontStage under wetLock; each CanvasFrontBufferedRenderer callback copies into its own private WetBuffer)
    private val wetLock = Any()
    private val frontStage = WetBuffer(256)
    private var eraserActive = false
    private var eraserX = 0f
    private var eraserY = 0f
    private var eraserRadiusPx = 0f
    private var eraserDark = true

    @Volatile
    private var hasActiveWet = false
    @Volatile
    private var hasActiveEraser = false

    private val pendingStrokes = ConcurrentHashMap<Long, BakedPendingStroke>()
    private val pendingOrder = ArrayList<Long>()
    private val pendingLock = Any()

    // Dedicated UI-thread Paints/Path/Scratch (used ONLY inside FallbackCanvasView.onDraw & moveActiveToPending)
    private val uiPenPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val uiHlPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val uiEraserFillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val uiEraserStrokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val uiScratchPath = Path()
    private val uiScratch = InkGeometry.Scratch(512)

    init {
        isClickable = false
        isFocusable = false
        addView(surfaceView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        addView(fallbackView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))

        surfaceView.holder.addCallback(object : SurfaceHolder.Callback {
            override fun surfaceCreated(holder: SurfaceHolder) {
                requestMaxSurfaceFrameRate(holder.surface)
            }

            override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
                surfaceReady = width > 0 && height > 0 && holder.surface?.isValid == true
                frontRenderQueued.set(false)
                frontRenderQueuedAtMs.set(0L)
                consecutiveFrontStalls = 0
                pendingMultiClearDirty = false
                requestMaxSurfaceFrameRate(holder.surface)
                if (surfaceReady && frontBufferRequested && !useFrontBuffer &&
                    frontBufferFailures.get() < MAX_FRONT_BUFFER_RECOVERIES
                ) {
                    useFrontBuffer = true
                }
                if (surfaceReady && useFrontBuffer &&
                    (frontRenderer == null || frontRenderer?.isValid() != true || surfaceDestroyedSinceInit)
                ) {
                    releaseFrontRenderer()
                    surfaceDestroyedSinceInit = false
                    initFrontRenderer()
                }
                updateModeVisibility()
            }

            override fun surfaceDestroyed(holder: SurfaceHolder) {
                surfaceReady = false
                surfaceDestroyedSinceInit = true
                frontRenderQueued.set(false)
                frontRenderQueuedAtMs.set(0L)
                consecutiveFrontStalls = 0
                pendingMultiClearDirty = false
                removeCallbacks(reKickFrontRunnable)
                // Не вызываем releaseFrontRenderer() здесь — CanvasFrontBufferedRenderer сам управляет
                // своим mHolderCallback при surfaceDestroyed; двойной release() вызывает гонку на API 31.
                updateModeVisibility()
            }
        })

        setFrontBufferEnabled(Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
    }

    private fun resolveMaxRefreshRate(): Float {
        return try {
            val disp = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) display else null
            val cur = disp?.mode
            if (cur != null) {
                disp.supportedModes
                    .filter { it.physicalWidth == cur.physicalWidth && it.physicalHeight == cur.physicalHeight }
                    .maxOfOrNull { it.refreshRate }
                    ?: cur.refreshRate
            } else 144f
        } catch (_: Throwable) {
            144f
        }
    }

    private fun requestMaxSurfaceFrameRate(surface: Surface?) {
        val maxHz = resolveMaxRefreshRate()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (surface != null && surface.isValid) {
                try {
                    surface.setFrameRate(
                        maxHz,
                        Surface.FRAME_RATE_COMPATIBILITY_DEFAULT,
                        Surface.CHANGE_FRAME_RATE_ONLY_IF_SEAMLESS
                    )
                } catch (_: Throwable) {
                }
            }
            try {
                val sc = surfaceView.surfaceControl
                if (sc != null && sc.isValid) {
                    SurfaceControl.Transaction().use { tx ->
                        tx.setFrameRate(
                            sc,
                            maxHz,
                            Surface.FRAME_RATE_COMPATIBILITY_DEFAULT,
                            Surface.CHANGE_FRAME_RATE_ONLY_IF_SEAMLESS
                        ).apply()
                    }
                }
            } catch (_: Throwable) {
            }
        }
    }

    private fun fallbackToSoftwareView() {
        frontRenderQueued.set(false)
        frontRenderQueuedAtMs.set(0L)
        consecutiveFrontStalls = 0
        pendingMultiClearDirty = false
        lastFrontFallbackAtMs = SystemClock.uptimeMillis()
        removeCallbacks(reKickFrontRunnable)
        if (useFrontBuffer) {
            useFrontBuffer = false
            frontBufferFailures.incrementAndGet()
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            releaseFrontRenderer()
            updateModeVisibility()
            fallbackView.invalidate()
        } else {
            post {
                if (!useFrontBuffer) {
                    releaseFrontRenderer()
                    updateModeVisibility()
                    fallbackView.invalidate()
                }
            }
        }
    }

    private fun initFrontRenderer() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            useFrontBuffer = false
            updateModeVisibility()
            return
        }
        val surfaceValid = surfaceReady &&
            surfaceView.holder.surface?.isValid == true &&
            surfaceView.width > 0 &&
            surfaceView.height > 0
        if (!surfaceValid) {
            updateModeVisibility()
            return
        }
        if (frontRenderer != null) {
            releaseFrontRenderer()
        }
        try {
            frontRenderer = CanvasFrontBufferedRenderer(
                surfaceView,
                object : CanvasFrontBufferedRenderer.Callback<Unit> {
                    // Callback-private Skia state so concurrent old/new renderers after releaseFrontRenderer() never race on Path/Paint/Scratch
                    private val cbPenPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
                    private val cbHlPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                        style = Paint.Style.STROKE
                        strokeCap = Paint.Cap.ROUND
                        strokeJoin = Paint.Join.ROUND
                    }
                    private val cbEraserFillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
                    private val cbEraserStrokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
                    private val cbActivePath = Path()
                    private val cbScratch = InkGeometry.Scratch(512)
                    private val cbRenderBuf = WetBuffer(256)
                    private val cbPendingSnapshot = ArrayList<BakedPendingStroke>(8)
                    private var lastCbResetGen = scratchResetGen.get()

                    private fun syncCbScratchReset() {
                        val g = scratchResetGen.get()
                        if (g != lastCbResetGen) {
                            lastCbResetGen = g
                            cbScratch.hardReset()
                            cbActivePath.reset()
                            cbRenderBuf.count = 0
                            cbRenderBuf.trimIfLarge()
                        }
                    }

                    override fun onDrawFrontBufferedLayer(
                        canvas: Canvas,
                        bufferWidth: Int,
                        bufferHeight: Int,
                        param: Unit
                    ) {
                        frontRenderQueued.set(false)
                        frontRenderQueuedAtMs.set(0L)
                        consecutiveFrontStalls = 0
                        if (bufferWidth <= 0 || bufferHeight <= 0) return
                        try {
                            syncCbScratchReset()
                            canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR)
                            var hasData = false
                            var showEraser = false
                            var ex = 0f
                            var ey = 0f
                            var er = 0f
                            var eDark = true
                            synchronized(wetLock) {
                                if (hasActiveWet && frontStage.count > 0) {
                                    cbRenderBuf.copyFrom(
                                        frontStage.strokeId,
                                        frontStage.style,
                                        frontStage.xPx,
                                        frontStage.yPx,
                                        frontStage.rPx,
                                        frontStage.count,
                                        frontStage.hasPred,
                                        frontStage.predX,
                                        frontStage.predY,
                                        frontStage.predR,
                                        frontStage.scaleK
                                    )
                                    hasData = true
                                }
                                if (eraserActive) {
                                    showEraser = true
                                    ex = eraserX
                                    ey = eraserY
                                    er = eraserRadiusPx
                                    eDark = eraserDark
                                }
                            }
                            if (hasData) {
                                drawWetBufferOnCanvas(canvas, cbRenderBuf, cbActivePath, cbScratch, cbPenPaint, cbHlPaint)
                            }
                            if (showEraser) {
                                drawEraserRingOnCanvas(canvas, ex, ey, er, eDark, cbEraserFillPaint, cbEraserStrokePaint)
                            }
                        } catch (_: Throwable) {
                            fallbackToSoftwareView()
                        }
                    }

                    override fun onDrawMultiBufferedLayer(
                        canvas: Canvas,
                        bufferWidth: Int,
                        bufferHeight: Int,
                        params: Collection<Unit>
                    ) {
                        if (bufferWidth <= 0 || bufferHeight <= 0) return
                        try {
                            syncCbScratchReset()
                            canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR)
                            cbPendingSnapshot.clear()
                            synchronized(pendingLock) {
                                if (pendingOrder.isEmpty()) return
                                for (id in pendingOrder) {
                                    pendingStrokes[id]?.let { cbPendingSnapshot.add(it) }
                                }
                            }
                            // Two-pass z-order matching draw.js (hlLayer under penLayer)
                            for (i in 0 until cbPendingSnapshot.size) {
                                val baked = cbPendingSnapshot[i]
                                if (baked.style.isHighlighter) {
                                    drawBakedOnCanvas(canvas, baked, cbPenPaint, cbHlPaint)
                                }
                            }
                            for (i in 0 until cbPendingSnapshot.size) {
                                val baked = cbPendingSnapshot[i]
                                if (!baked.style.isHighlighter) {
                                    drawBakedOnCanvas(canvas, baked, cbPenPaint, cbHlPaint)
                                }
                            }
                            cbPendingSnapshot.clear()
                        } catch (_: Throwable) {
                            cbPendingSnapshot.clear()
                            fallbackToSoftwareView()
                        }
                    }

                    override fun onMultiBufferedLayerRenderComplete(
                        frontBufferedLayerSurfaceControl: SurfaceControlCompat,
                        multiBufferedLayerSurfaceControl: SurfaceControlCompat,
                        transaction: SurfaceControlCompat.Transaction
                    ) {
                        // Dispatch pre-allocated re-kick on UI thread AFTER transaction.commit()
                        // so clearing a pending stroke never leaves an active wet stroke or eraser ring hidden.
                        if (hasActiveWet || hasActiveEraser) {
                            removeCallbacks(reKickFrontRunnable)
                            post(reKickFrontRunnable)
                        }
                    }
                }
            )
            surfaceDestroyedSinceInit = false
        } catch (_: Throwable) {
            releaseFrontRenderer()
            lastFrontFallbackAtMs = SystemClock.uptimeMillis()
            if (useFrontBuffer) {
                useFrontBuffer = false
                frontBufferFailures.incrementAndGet()
            }
        }
        updateModeVisibility()
    }

    fun setFrontBufferEnabled(enabled: Boolean) {
        val want = enabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
        frontBufferRequested = want
        if (want) {
            frontBufferFailures.set(0)
            lastFrontFallbackAtMs = 0L
        }
        useFrontBuffer = want
        if (want && surfaceReady && (frontRenderer == null || frontRenderer?.isValid() != true || surfaceDestroyedSinceInit)) {
            releaseFrontRenderer()
            surfaceDestroyedSinceInit = false
            initFrontRenderer()
        } else if (!want) {
            releaseFrontRenderer()
        }
        updateModeVisibility()
    }

    private fun updateModeVisibility() {
        val fr = frontRenderer
        val fbActive = useFrontBuffer && surfaceReady && !surfaceDestroyedSinceInit && fr != null && fr.isValid()
        val keepSurfaceAlive = useFrontBuffer ||
            (frontBufferRequested && frontBufferFailures.get() < MAX_FRONT_BUFFER_RECOVERIES)
        surfaceView.visibility = if (keepSurfaceAlive) View.VISIBLE else View.GONE
        fallbackView.visibility = if (fbActive) View.GONE else View.VISIBLE
        if (!fbActive) fallbackView.invalidate()
    }

    private fun drawEraserRingOnCanvas(
        canvas: Canvas,
        xPx: Float,
        yPx: Float,
        radiusPx: Float,
        isDark: Boolean,
        fillPaint: Paint,
        strokePaint: Paint
    ) {
        if (!xPx.isFinite() || !yPx.isFinite() || !radiusPx.isFinite() || radiusPx <= 0.5f) return
        val d = resources.displayMetrics.density.coerceAtLeast(1f)
        fillPaint.color = if (isDark) Color.argb(34, 255, 255, 255) else Color.argb(26, 24, 26, 32)
        strokePaint.color = if (isDark) Color.argb(185, 244, 245, 247) else Color.argb(175, 24, 26, 32)
        strokePaint.strokeWidth = 1.5f * d
        canvas.drawCircle(xPx, yPx, radiusPx, fillPaint)
        canvas.drawCircle(xPx, yPx, radiusPx, strokePaint)
    }

    private fun drawWetBufferOnCanvas(
        canvas: Canvas,
        buf: WetBuffer,
        path: Path,
        scratch: InkGeometry.Scratch,
        penPaint: Paint,
        hlPaint: Paint
    ) {
        if (buf.count <= 0) return
        if (buf.style.isHighlighter) {
            InkGeometry.buildHighlighterPath(buf.xPx, buf.yPx, buf.count, buf.hasPred, buf.predX, buf.predY, path)
            hlPaint.color = buf.style.colorInt
            hlPaint.alpha = if (buf.style.isDark) 62 else 82
            hlPaint.strokeWidth = buf.style.strokeWidthPx
            canvas.drawPath(path, hlPaint)
        } else {
            val prefix = InkGeometry.buildPenPathSplit(
                buf.xPx, buf.yPx, buf.rPx, buf.count,
                buf.hasPred, buf.predX, buf.predY, buf.predR,
                buf.scaleK, scratch, path,
                strokeId = buf.strokeId
            )
            penPaint.color = buf.style.colorInt
            penPaint.alpha = 255
            if (prefix != null) {
                canvas.drawPath(prefix, penPaint)
            }
            if (!path.isEmpty) {
                canvas.drawPath(path, penPaint)
            }
        }
    }

    private fun drawBakedOnCanvas(
        canvas: Canvas,
        baked: BakedPendingStroke,
        penPaint: Paint,
        hlPaint: Paint
    ) {
        if (baked.style.isHighlighter) {
            hlPaint.color = baked.style.colorInt
            hlPaint.alpha = if (baked.style.isDark) 62 else 82
            hlPaint.strokeWidth = baked.style.strokeWidthPx
            canvas.drawPath(baked.path, hlPaint)
        } else {
            penPaint.color = baked.style.colorInt
            penPaint.alpha = 255
            canvas.drawPath(baked.path, penPaint)
        }
    }

    private fun ensureFrontRendererReady() {
        if (!useFrontBuffer && frontBufferRequested && surfaceReady &&
            frontBufferFailures.get() < MAX_FRONT_BUFFER_RECOVERIES &&
            (SystemClock.uptimeMillis() - lastFrontFallbackAtMs) >= FRONT_RECOVERY_COOLDOWN_MS &&
            synchronized(pendingLock) { pendingOrder.isEmpty() }
        ) {
            if (surfaceDestroyedSinceInit) releaseFrontRenderer()
            useFrontBuffer = true
            initFrontRenderer()
            return
        }
        if (useFrontBuffer && surfaceReady && (frontRenderer == null || surfaceDestroyedSinceInit)) {
            if (surfaceDestroyedSinceInit) releaseFrontRenderer()
            initFrontRenderer()
        } else if (useFrontBuffer && frontRenderer?.isValid() == false) {
            fallbackToSoftwareView()
        }
    }

    private fun tryQueueFrontRender(fr: CanvasFrontBufferedRenderer<Unit>): Boolean {
        val now = SystemClock.uptimeMillis()
        if (frontRenderQueued.get()) {
            val queuedAt = frontRenderQueuedAtMs.get()
            if (queuedAt > 0L && (now - queuedAt) > FRONT_RENDER_STALL_MS) {
                frontRenderQueued.set(false)
                frontRenderQueuedAtMs.set(0L)
                if (++consecutiveFrontStalls >= 3) {
                    consecutiveFrontStalls = 0
                    fallbackToSoftwareView()
                    return false
                }
            }
        }
        if (frontRenderQueued.compareAndSet(false, true)) {
            frontRenderQueuedAtMs.set(now)
            try {
                fr.renderFrontBufferedLayer(Unit)
            } catch (_: Throwable) {
                frontRenderQueued.set(false)
                frontRenderQueuedAtMs.set(0L)
                fallbackToSoftwareView()
                return false
            }
        }
        return true
    }

    fun renderWet(
        strokeId: Long,
        style: StrokeStyle,
        xPx: FloatArray,
        yPx: FloatArray,
        rPx: FloatArray,
        count: Int,
        hasPred: Boolean,
        predX: Float,
        predY: Float,
        predR: Float,
        scaleK: Float
    ) {
        if (count <= 0) return
        synchronized(wetLock) {
            frontStage.copyFrom(strokeId, style, xPx, yPx, rPx, count, hasPred, predX, predY, predR, scaleK)
            hasActiveWet = true
        }
        ensureFrontRendererReady()
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && !surfaceDestroyedSinceInit && fr.isValid()) {
            if (tryQueueFrontRender(fr)) return
        }
        fallbackView.invalidate()
    }

    fun renderEraserCursor(xPx: Float, yPx: Float, radiusPx: Float, isDark: Boolean) {
        if (!xPx.isFinite() || !yPx.isFinite() || !radiusPx.isFinite() || radiusPx <= 0.5f) return
        synchronized(wetLock) {
            eraserActive = true
            eraserX = xPx
            eraserY = yPx
            eraserRadiusPx = radiusPx
            eraserDark = isDark
            hasActiveEraser = true
        }
        ensureFrontRendererReady()
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && !surfaceDestroyedSinceInit && fr.isValid()) {
            if (tryQueueFrontRender(fr)) return
        }
        fallbackView.invalidate()
    }

    fun clearEraserCursor() {
        val wasActive: Boolean
        synchronized(wetLock) {
            wasActive = eraserActive
            eraserActive = false
            hasActiveEraser = false
        }
        if (!wasActive) return
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && !surfaceDestroyedSinceInit && fr.isValid()) {
            if (hasActiveWet) {
                if (tryQueueFrontRender(fr)) return
            } else {
                frontRenderQueued.set(false)
                frontRenderQueuedAtMs.set(0L)
                consecutiveFrontStalls = 0
                try {
                    fr.cancel()
                    if (pendingMultiClearDirty) {
                        flushPendingLayer(allowDuringActive = false)
                    }
                    return
                } catch (_: Throwable) {
                    fallbackToSoftwareView()
                    return
                }
            }
        }
        fallbackView.invalidate()
    }

    fun moveActiveToPending(
        strokeId: Long,
        style: StrokeStyle,
        xPx: FloatArray,
        yPx: FloatArray,
        rPx: FloatArray,
        count: Int,
        scaleK: Float
    ) {
        val bakedPath = Path()
        if (count > 0) {
            if (style.isHighlighter) {
                InkGeometry.buildHighlighterPath(xPx, yPx, count, false, 0f, 0f, bakedPath)
            } else {
                InkGeometry.buildPenPath(xPx, yPx, rPx, count, false, 0f, 0f, 0f, scaleK, uiScratch, bakedPath, strokeId = strokeId)
            }
        }
        val baked = BakedPendingStroke(strokeId, style, bakedPath)
        synchronized(pendingLock) {
            if (pendingStrokes.containsKey(strokeId)) {
                pendingOrder.remove(strokeId)
            } else {
                while (pendingOrder.size >= MAX_PENDING_STROKES) {
                    val oldestId = pendingOrder.removeAt(0)
                    pendingStrokes.remove(oldestId)
                }
            }
            pendingStrokes[strokeId] = baked
            pendingOrder.add(strokeId)
        }
        synchronized(wetLock) {
            if (hasActiveWet && frontStage.strokeId == strokeId) {
                hasActiveWet = false
                frontStage.count = 0
            }
        }
        pendingMultiClearDirty = false
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && !surfaceDestroyedSinceInit && fr.isValid()) {
            // Unconditionally use renderMultiBufferedLayer(emptyList()) instead of fr.commit():
            // avoids CanvasFrontBufferedRenderer.mCommitCount deadlock on surfaceDestroyed while
            // rendering pendingStrokes & hiding the front layer atomically.
            frontRenderQueued.set(false)
            frontRenderQueuedAtMs.set(0L)
            consecutiveFrontStalls = 0
            try {
                fr.renderMultiBufferedLayer(emptyList())
                return
            } catch (_: Throwable) {
                fallbackToSoftwareView()
                return
            }
        }
        fallbackView.invalidate()
    }

    fun cancelActive() {
        synchronized(wetLock) {
            hasActiveWet = false
            frontStage.count = 0
            eraserActive = false
            hasActiveEraser = false
        }
        frontRenderQueued.set(false)
        frontRenderQueuedAtMs.set(0L)
        consecutiveFrontStalls = 0
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && !surfaceDestroyedSinceInit && fr.isValid()) {
            try {
                fr.cancel()
                flushPendingLayer(allowDuringActive = false)
                return
            } catch (_: Throwable) {
                fallbackToSoftwareView()
                return
            }
        }
        pendingMultiClearDirty = false
        fallbackView.invalidate()
    }

    fun clearPendingStroke(strokeId: Long, urgent: Boolean = false) {
        val removedStroke: BakedPendingStroke?
        synchronized(pendingLock) {
            removedStroke = pendingStrokes.remove(strokeId)
            if (removedStroke != null) pendingOrder.remove(strokeId)
        }
        if (removedStroke != null) {
            // Highlighter strokes double-darken over dry SVG if left in multi-buffered layer;
            // opaque pen strokes defer flush while a new wet stroke is actively drawing on front buffer
            // so renderMultiBufferedLayer() never hides the active front buffer mid-stroke.
            // When idle (!hasActiveWet && !hasActiveEraser), flushPendingLayer() always flushes immediately.
            val mustFlush = urgent || removedStroke.style.isHighlighter
            flushPendingLayer(allowDuringActive = mustFlush)
        }
    }

    fun clearAll() {
        synchronized(pendingLock) {
            pendingStrokes.clear()
            pendingOrder.clear()
        }
        synchronized(wetLock) {
            hasActiveWet = false
            frontStage.count = 0
            frontStage.trimIfLarge()
            eraserActive = false
            hasActiveEraser = false
        }
        scratchResetGen.incrementAndGet()
        if (Looper.myLooper() == Looper.getMainLooper()) {
            uiScratch.hardReset()
            uiScratchPath.reset()
        }
        removeCallbacks(reKickFrontRunnable)
        pendingMultiClearDirty = false
        frontRenderQueued.set(false)
        frontRenderQueuedAtMs.set(0L)
        consecutiveFrontStalls = 0
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && !surfaceDestroyedSinceInit && fr.isValid()) {
            try {
                fr.cancel()
                fr.clear()
                return
            } catch (_: Throwable) {
                fallbackToSoftwareView()
                return
            }
        }
        fallbackView.invalidate()
    }

    fun hasPendingOrActiveStrokes(): Boolean {
        if (hasActiveWet) return true
        return synchronized(pendingLock) { pendingOrder.isNotEmpty() }
    }

    private fun flushPendingLayer(allowDuringActive: Boolean) {
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && !surfaceDestroyedSinceInit && fr.isValid()) {
            val frontActive = hasActiveWet || hasActiveEraser
            if (frontActive && !allowDuringActive) {
                pendingMultiClearDirty = true
                return
            }
            pendingMultiClearDirty = false
            try {
                val hasPending = synchronized(pendingLock) { pendingOrder.isNotEmpty() }
                frontRenderQueued.set(false)
                frontRenderQueuedAtMs.set(0L)
                consecutiveFrontStalls = 0
                if (!hasPending && !frontActive) {
                    fr.clear()
                } else {
                    fr.renderMultiBufferedLayer(emptyList())
                }
                return
            } catch (_: Throwable) {
                fallbackToSoftwareView()
                return
            }
        }
        pendingMultiClearDirty = false
        fallbackView.invalidate()
    }

    private fun releaseFrontRenderer() {
        removeCallbacks(reKickFrontRunnable)
        frontRenderQueued.set(false)
        frontRenderQueuedAtMs.set(0L)
        consecutiveFrontStalls = 0
        pendingMultiClearDirty = false
        try {
            frontRenderer?.release(true)
        } catch (_: Throwable) {
        }
        frontRenderer = null
    }

    override fun onDetachedFromWindow() {
        synchronized(pendingLock) {
            pendingStrokes.clear()
            pendingOrder.clear()
        }
        synchronized(wetLock) {
            hasActiveWet = false
            frontStage.count = 0
            frontStage.trimIfLarge()
            eraserActive = false
            hasActiveEraser = false
        }
        scratchResetGen.incrementAndGet()
        if (Looper.myLooper() == Looper.getMainLooper()) {
            uiScratch.hardReset()
            uiScratchPath.reset()
        }
        releaseFrontRenderer()
        super.onDetachedFromWindow()
    }

    private val uiPendingSnapshot = ArrayList<BakedPendingStroke>(8)

    private inner class FallbackCanvasView(context: Context) : View(context) {
        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            uiPendingSnapshot.clear()
            synchronized(pendingLock) {
                if (pendingOrder.isNotEmpty()) {
                    for (id in pendingOrder) {
                        pendingStrokes[id]?.let { uiPendingSnapshot.add(it) }
                    }
                }
            }
            for (i in 0 until uiPendingSnapshot.size) {
                val baked = uiPendingSnapshot[i]
                if (baked.style.isHighlighter) {
                    drawBakedOnCanvas(canvas, baked, uiPenPaint, uiHlPaint)
                }
            }
            for (i in 0 until uiPendingSnapshot.size) {
                val baked = uiPendingSnapshot[i]
                if (!baked.style.isHighlighter) {
                    drawBakedOnCanvas(canvas, baked, uiPenPaint, uiHlPaint)
                }
            }
            uiPendingSnapshot.clear()
            synchronized(wetLock) {
                if (hasActiveWet && frontStage.count > 0) {
                    drawWetBufferOnCanvas(canvas, frontStage, uiScratchPath, uiScratch, uiPenPaint, uiHlPaint)
                }
                if (eraserActive) {
                    drawEraserRingOnCanvas(
                        canvas,
                        eraserX,
                        eraserY,
                        eraserRadiusPx,
                        eraserDark,
                        uiEraserFillPaint,
                        uiEraserStrokePaint
                    )
                }
            }
        }
    }

    companion object {
        private const val MAX_PENDING_STROKES = 16
        private const val MAX_FRONT_BUFFER_RECOVERIES = 3
        private const val FRONT_RENDER_STALL_MS = 64L
        private const val FRONT_RECOVERY_COOLDOWN_MS = 3_000L
        private val DEFAULT_STYLE = StrokeStyle(false, Color.WHITE, 4f, true)
    }
}
