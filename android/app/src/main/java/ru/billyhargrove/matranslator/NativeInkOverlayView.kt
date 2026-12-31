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
import androidx.graphics.surface.SurfaceControlCompat
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Zero-allocation 144Hz/240Hz wet-stroke overlay sitting on top of WebView.
 *
 * Wave 2 Hardening:
 * - Primitive double-buffered WetBuffer swap under a tiny lock: 0 object allocations & 0 data races per move.
 * - Reusable renderScratch / uiScratch passed into InkGeometry for zero GC pressure during rapid strokes.
 * - onMultiBufferedLayerRenderComplete re-kicks front buffer when a new wet stroke is already active,
 *   allowing urgent pending-stroke clears (highlighter / rejected strokes) without wedging frontRenderQueued.
 * - Clean fallbackToSoftwareView() on any CanvasFrontBufferedRenderer failure path.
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
    }

    private val fallbackView: FallbackCanvasView = FallbackCanvasView(context).apply {
        isClickable = false
        isFocusable = false
    }

    @Volatile
    private var frontRenderer: CanvasFrontBufferedRenderer<Unit>? = null
    @Volatile
    private var useFrontBuffer: Boolean = false
    @Volatile
    private var surfaceReady: Boolean = false
    private val frontRenderQueued = AtomicBoolean(false)

    // Wet stroke stage (UI writes frontStage under wetLock; each CanvasFrontBufferedRenderer callback copies into its own private WetBuffer)
    private val wetLock = Any()
    private val frontStage = WetBuffer(256)

    @Volatile
    private var hasActiveWet = false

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
    private val uiScratchPath = Path()
    private val uiScratch = InkGeometry.Scratch(512)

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
                frontRenderQueued.set(false)
                requestMaxSurfaceFrameRate(holder.surface)
            }

            override fun surfaceDestroyed(holder: SurfaceHolder) {
                surfaceReady = false
                frontRenderQueued.set(false)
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
        useFrontBuffer = false
        releaseFrontRenderer()
        post {
            updateModeVisibility()
            fallbackView.invalidate()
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
                    // Callback-private Skia state so concurrent old/new renderers after releaseFrontRenderer() never race on Path/Paint/Scratch
                    private val cbPenPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
                    private val cbHlPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                        style = Paint.Style.STROKE
                        strokeCap = Paint.Cap.ROUND
                        strokeJoin = Paint.Join.ROUND
                    }
                    private val cbActivePath = Path()
                    private val cbScratch = InkGeometry.Scratch(512)
                    private val cbRenderBuf = WetBuffer(256)

                    override fun onDrawFrontBufferedLayer(
                        canvas: Canvas,
                        bufferWidth: Int,
                        bufferHeight: Int,
                        param: Unit
                    ) {
                        frontRenderQueued.set(false)
                        if (bufferWidth <= 0 || bufferHeight <= 0) return
                        try {
                            canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR)
                            val hasData = synchronized(wetLock) {
                                if (!hasActiveWet || frontStage.count <= 0) {
                                    false
                                } else {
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
                                    true
                                }
                            }
                            if (hasData) {
                                drawWetBufferOnCanvas(canvas, cbRenderBuf, cbActivePath, cbScratch, cbPenPaint, cbHlPaint)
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
                                drawBakedOnCanvas(canvas, p, cbPenPaint, cbHlPaint)
                            }
                        } catch (_: Throwable) {
                            fallbackToSoftwareView()
                        }
                    }

                    override fun onMultiBufferedLayerRenderComplete(
                        frontBufferedLayerSurfaceControl: SurfaceControlCompat,
                        multiBufferedLayerSurfaceControl: SurfaceControlCompat,
                        transaction: SurfaceControlCompat.Transaction
                    ) {
                        // Dispatch re-kick on UI thread so it runs AFTER transaction.commit()
                        // and serialized with flushPendingLayer/renderWet (zero frontRenderQueued wedge).
                        if (hasActiveWet) {
                            post {
                                val fr = frontRenderer
                                if (hasActiveWet && useFrontBuffer && surfaceReady && fr != null && fr.isValid()) {
                                    if (frontRenderQueued.compareAndSet(false, true)) {
                                        try {
                                            fr.renderFrontBufferedLayer(Unit)
                                        } catch (_: Throwable) {
                                            frontRenderQueued.set(false)
                                        }
                                    }
                                }
                            }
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
        val fbActive = useFrontBuffer && surfaceReady && frontRenderer != null
        surfaceView.visibility = if (useFrontBuffer) View.VISIBLE else View.GONE
        fallbackView.visibility = if (fbActive) View.GONE else View.VISIBLE
        if (!fbActive) fallbackView.invalidate()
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
            hlPaint.alpha = 82
            hlPaint.strokeWidth = buf.style.strokeWidthPx
            canvas.drawPath(path, hlPaint)
        } else {
            InkGeometry.buildPenPath(
                buf.xPx, buf.yPx, buf.rPx, buf.count,
                buf.hasPred, buf.predX, buf.predY, buf.predR,
                buf.scaleK, scratch, path
            )
            penPaint.color = buf.style.colorInt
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
        if (useFrontBuffer && surfaceReady && frontRenderer == null) {
            initFrontRenderer()
        } else if (useFrontBuffer && frontRenderer?.isValid() == false) {
            fallbackToSoftwareView()
        }
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && fr.isValid()) {
            if (frontRenderQueued.compareAndSet(false, true)) {
                try {
                    fr.renderFrontBufferedLayer(Unit)
                } catch (_: Throwable) {
                    fallbackToSoftwareView()
                }
            }
            return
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
                InkGeometry.buildPenPath(xPx, yPx, rPx, count, false, 0f, 0f, 0f, scaleK, uiScratch, bakedPath)
            }
        }
        val baked = BakedPendingStroke(strokeId, style, bakedPath)
        synchronized(pendingLock) {
            pendingStrokes[strokeId] = baked
            pendingOrder.add(strokeId)
        }
        val otherWetActive: Boolean
        synchronized(wetLock) {
            val isSameStroke = hasActiveWet && frontStage.strokeId == strokeId
            if (isSameStroke) {
                hasActiveWet = false
                otherWetActive = false
            } else {
                otherWetActive = hasActiveWet
            }
        }
        if (!otherWetActive) {
            frontRenderQueued.set(false)
        }
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && fr.isValid()) {
            try {
                if (otherWetActive) {
                    fr.renderMultiBufferedLayer(emptyList())
                    frontRenderQueued.set(false)
                } else {
                    fr.commit()
                }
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
        }
        frontRenderQueued.set(false)
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && fr.isValid()) {
            try {
                fr.cancel()
                flushPendingLayer(allowDuringActive = false)
                return
            } catch (_: Throwable) {
                fallbackToSoftwareView()
                return
            }
        }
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
            // rejected/urgent clears must also flush immediately.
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
        }
        frontRenderQueued.set(false)
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && fr.isValid()) {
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
        if (useFrontBuffer && fr != null && surfaceReady && fr.isValid()) {
            if (hasActiveWet && !allowDuringActive) return
            try {
                val hasPending = synchronized(pendingLock) { pendingOrder.isNotEmpty() }
                if (!hasPending) {
                    fr.clear()
                } else {
                    fr.renderMultiBufferedLayer(emptyList())
                }
                frontRenderQueued.set(false)
                return
            } catch (_: Throwable) {
                fallbackToSoftwareView()
                return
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
        synchronized(pendingLock) {
            pendingStrokes.clear()
            pendingOrder.clear()
        }
        synchronized(wetLock) {
            hasActiveWet = false
        }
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
            synchronized(wetLock) {
                if (hasActiveWet && frontStage.count > 0) {
                    drawWetBufferOnCanvas(canvas, frontStage, uiScratchPath, uiScratch, uiPenPaint, uiHlPaint)
                }
            }
        }
    }

    companion object {
        private val DEFAULT_STYLE = StrokeStyle(false, Color.WHITE, 4f)
    }
}
