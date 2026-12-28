package ru.billyhargrove.matranslator

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.PorterDuff
import android.os.Build
import android.util.AttributeSet
import android.view.Surface
import android.view.SurfaceControl
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.widget.FrameLayout
import androidx.graphics.lowlatency.CanvasFrontBufferedRenderer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Low-latency wet-stroke overlay sitting on top of WebView.
 *
 * Optimizations vs v1:
 * - Parameterizes CanvasFrontBufferedRenderer<Unit> (0 O(N^2) per-move heap retention in mParams).
 * - Coalesces 240Hz bursts with AtomicBoolean so render thread always draws the newest snapshot.
 * - Strict layer separation: front buffer draws ONLY the active wet stroke; multi-buffered layer
 *   draws ONLY pre-baked pending strokes (eliminates triple-compositing highlighter flash).
 * - Always syncs multi-buffered layer on clearPendingStroke even while a next stroke is active.
 * - Dedicated render-thread vs UI-thread Paint/Path instances (zero data races).
 * - Propagates actual max display refresh rate (120/144Hz) onto both Surface and SurfaceControl.
 */
class NativeInkOverlayView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null
) : FrameLayout(context, attrs) {

    data class StrokeStyle(
        val isHighlighter: Boolean,
        val colorInt: Int,
        val strokeWidthPx: Float
    )

    data class WetFrame(
        val strokeId: Long,
        val style: StrokeStyle,
        val samples: List<InkGeometry.Sample>,
        val predicted: InkGeometry.Sample?
    )

    private data class BakedPendingStroke(
        val strokeId: Long,
        val style: StrokeStyle,
        val path: Path
    )

    private val surfaceView: SurfaceView = SurfaceView(context).apply {
        setZOrderOnTop(true)
        holder.setFormat(PixelFormat.TRANSLUCENT)
        isClickable = false
        isFocusable = false
    }

    private val fallbackView: FallbackCanvasView = FallbackCanvasView(context).apply {
        isClickable = false
        isFocusable = false
    }

    private var frontRenderer: CanvasFrontBufferedRenderer<Unit>? = null
    private var useFrontBuffer: Boolean = true
    private var surfaceReady: Boolean = false
    private val frontRenderQueued = AtomicBoolean(false)

    @Volatile
    private var activeFrame: WetFrame? = null

    private val pendingStrokes = ConcurrentHashMap<Long, BakedPendingStroke>()
    private val pendingOrder = ArrayList<Long>()
    private val pendingLock = Any()

    // Dedicated render-thread Paints/Path (used ONLY inside CanvasFrontBufferedRenderer callbacks)
    private val renderPenPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val renderHlPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val renderActivePath = Path()

    // Dedicated UI-thread Paints/Path (used ONLY inside FallbackCanvasView.onDraw & bakePath)
    private val uiPenPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val uiHlPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val uiScratchPath = Path()

    init {
        isClickable = false
        isFocusable = false
        addView(surfaceView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        addView(fallbackView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))

        surfaceView.holder.addCallback(object : SurfaceHolder.Callback {
            override fun surfaceCreated(holder: SurfaceHolder) {
                surfaceReady = true
                requestMaxSurfaceFrameRate(holder.surface)
                if (useFrontBuffer && frontRenderer == null) {
                    initFrontRenderer()
                }
            }

            override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
                requestMaxSurfaceFrameRate(holder.surface)
            }

            override fun surfaceDestroyed(holder: SurfaceHolder) {
                surfaceReady = false
                frontRenderQueued.set(false)
                releaseFrontRenderer()
            }
        })

        setFrontBufferEnabled(true)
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
                    SurfaceControl.Transaction()
                        .setFrameRate(
                            sc,
                            maxHz,
                            Surface.FRAME_RATE_COMPATIBILITY_DEFAULT,
                            Surface.CHANGE_FRAME_RATE_ONLY_IF_SEAMLESS
                        )
                        .apply()
                }
            } catch (_: Throwable) {
            }
        }
    }

    private fun initFrontRenderer() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            useFrontBuffer = false
            updateModeVisibility()
            return
        }
        try {
            frontRenderer = CanvasFrontBufferedRenderer(
                surfaceView,
                object : CanvasFrontBufferedRenderer.Callback<Unit> {
                    override fun onDrawFrontBufferedLayer(
                        canvas: Canvas,
                        bufferWidth: Int,
                        bufferHeight: Int,
                        param: Unit
                    ) {
                        frontRenderQueued.set(false)
                        // Strict separation: front buffer renders ONLY the active wet stroke
                        canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR)
                        val frame = activeFrame ?: return
                        drawWetOnCanvas(canvas, frame, renderActivePath, renderPenPaint, renderHlPaint)
                    }

                    override fun onDrawMultiBufferedLayer(
                        canvas: Canvas,
                        bufferWidth: Int,
                        bufferHeight: Int,
                        params: Collection<Unit>
                    ) {
                        // Strict separation: multi-buffered layer renders ONLY pre-baked pending strokes
                        canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR)
                        val pendingSnapshot: List<BakedPendingStroke>
                        synchronized(pendingLock) {
                            if (pendingOrder.isEmpty()) return
                            pendingSnapshot = ArrayList(pendingOrder.size)
                            for (id in pendingOrder) {
                                pendingStrokes[id]?.let { pendingSnapshot.add(it) }
                            }
                        }
                        for (p in pendingSnapshot) {
                            drawBakedOnCanvas(canvas, p, renderPenPaint, renderHlPaint)
                        }
                    }
                }
            )
        } catch (_: Throwable) {
            frontRenderer = null
            useFrontBuffer = false
        }
        updateModeVisibility()
    }

    fun setFrontBufferEnabled(enabled: Boolean) {
        val want = enabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
        useFrontBuffer = want
        if (want && frontRenderer == null && surfaceReady) {
            initFrontRenderer()
        } else if (!want) {
            releaseFrontRenderer()
        }
        updateModeVisibility()
    }

    private fun updateModeVisibility() {
        val fbActive = useFrontBuffer && frontRenderer != null
        surfaceView.visibility = if (useFrontBuffer) View.VISIBLE else View.GONE
        fallbackView.visibility = if (fbActive) View.GONE else View.VISIBLE
        if (!fbActive) fallbackView.invalidate()
    }

    private fun drawWetOnCanvas(
        canvas: Canvas,
        frame: WetFrame,
        path: Path,
        penPaint: Paint,
        hlPaint: Paint
    ) {
        if (frame.samples.isEmpty()) return
        if (frame.style.isHighlighter) {
            InkGeometry.buildHighlighterPath(frame.samples, frame.predicted, path)
            hlPaint.color = frame.style.colorInt
            hlPaint.alpha = 82
            hlPaint.strokeWidth = frame.style.strokeWidthPx
            canvas.drawPath(path, hlPaint)
        } else {
            InkGeometry.buildPenPath(frame.samples, frame.predicted, path)
            penPaint.color = frame.style.colorInt
            penPaint.alpha = 255
            canvas.drawPath(path, penPaint)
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
            hlPaint.alpha = 82
            hlPaint.strokeWidth = baked.style.strokeWidthPx
            canvas.drawPath(baked.path, hlPaint)
        } else {
            penPaint.color = baked.style.colorInt
            penPaint.alpha = 255
            canvas.drawPath(baked.path, penPaint)
        }
    }

    fun renderWet(frame: WetFrame) {
        activeFrame = frame
        if (useFrontBuffer && surfaceReady && (frontRenderer == null || frontRenderer?.isValid() == false)) {
            releaseFrontRenderer()
            initFrontRenderer()
        }
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && fr.isValid()) {
            // Coalesce 240Hz bursts: if a front draw is already queued, it will read our updated activeFrame!
            if (frontRenderQueued.compareAndSet(false, true)) {
                try {
                    fr.renderFrontBufferedLayer(Unit)
                } catch (_: Throwable) {
                    frontRenderQueued.set(false)
                    useFrontBuffer = false
                    releaseFrontRenderer()
                    updateModeVisibility()
                    fallbackView.invalidate()
                }
            }
            return
        }
        fallbackView.invalidate()
    }

    fun moveActiveToPending(finalFrame: WetFrame) {
        // Pre-bake Path once so onDrawMultiBufferedLayer never re-tessellates this stroke
        val bakedPath = Path()
        if (finalFrame.style.isHighlighter) {
            InkGeometry.buildHighlighterPath(finalFrame.samples, null, bakedPath)
        } else {
            InkGeometry.buildPenPath(finalFrame.samples, null, bakedPath)
        }
        val baked = BakedPendingStroke(finalFrame.strokeId, finalFrame.style, bakedPath)
        synchronized(pendingLock) {
            pendingStrokes[finalFrame.strokeId] = baked
            pendingOrder.add(finalFrame.strokeId)
        }
        activeFrame = null
        frontRenderQueued.set(false)
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && fr.isValid()) {
            try {
                fr.commit()
                return
            } catch (_: Throwable) {
            }
        }
        fallbackView.invalidate()
    }

    fun cancelActive() {
        activeFrame = null
        frontRenderQueued.set(false)
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && fr.isValid()) {
            try {
                fr.cancel()
                flushPendingLayer()
                return
            } catch (_: Throwable) {
            }
        }
        fallbackView.invalidate()
    }

    fun clearPendingStroke(strokeId: Long) {
        val removed: Boolean
        synchronized(pendingLock) {
            removed = pendingStrokes.remove(strokeId) != null
            if (removed) pendingOrder.remove(strokeId)
        }
        if (removed) {
            flushPendingLayer()
        }
    }

    fun clearAll() {
        synchronized(pendingLock) {
            pendingStrokes.clear()
            pendingOrder.clear()
        }
        activeFrame = null
        frontRenderQueued.set(false)
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && fr.isValid()) {
            try {
                fr.cancel()
                fr.clear()
                return
            } catch (_: Throwable) {
            }
        }
        fallbackView.invalidate()
    }

    private fun flushPendingLayer() {
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && fr.isValid()) {
            try {
                val hasPending = synchronized(pendingLock) { pendingOrder.isNotEmpty() }
                if (!hasPending && activeFrame == null) {
                    fr.clear()
                } else {
                    // Always refresh multi-buffered layer even if a new wet stroke is already active!
                    fr.renderMultiBufferedLayer(emptyList())
                }
                return
            } catch (_: Throwable) {
            }
        }
        fallbackView.invalidate()
    }

    private fun releaseFrontRenderer() {
        frontRenderQueued.set(false)
        try {
            frontRenderer?.release(true)
        } catch (_: Throwable) {
        }
        frontRenderer = null
    }

    override fun onDetachedFromWindow() {
        clearAll()
        releaseFrontRenderer()
        super.onDetachedFromWindow()
    }

    private inner class FallbackCanvasView(context: Context) : View(context) {
        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val pendingSnapshot: List<BakedPendingStroke>
            synchronized(pendingLock) {
                pendingSnapshot = if (pendingOrder.isEmpty()) emptyList() else pendingOrder.mapNotNull { pendingStrokes[it] }
            }
            for (p in pendingSnapshot) {
                drawBakedOnCanvas(canvas, p, uiPenPaint, uiHlPaint)
            }
            activeFrame?.let { drawWetOnCanvas(canvas, it, uiScratchPath, uiPenPaint, uiHlPaint) }
        }
    }
}
