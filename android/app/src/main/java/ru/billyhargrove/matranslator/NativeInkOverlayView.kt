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
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.widget.FrameLayout
import androidx.graphics.lowlatency.CanvasFrontBufferedRenderer
import java.util.concurrent.ConcurrentHashMap

/**
 * Low-latency wet-stroke overlay sitting on top of WebView.
 *
 * Uses AndroidX CanvasFrontBufferedRenderer on a translucent SurfaceView (API 29+, verified on API 31)
 * for minimum pen-to-photon latency at 120/144 Hz, with a seamless hardware-accelerated Canvas View
 * fallback (switchable or automatic on error).
 *
 * Dry strokes are committed into the WebView's document-space <svg> on pen-up and held here in
 * [pendingStrokes] until WebView.postVisualStateCallback confirms the SVG is ready to draw —
 * preventing any flicker or 1-frame disappearance while allowing immediate next-stroke writing.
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

    private var frontRenderer: CanvasFrontBufferedRenderer<WetFrame>? = null
    private var useFrontBuffer: Boolean = true
    private var surfaceReady: Boolean = false

    @Volatile
    private var activeFrame: WetFrame? = null

    private val pendingStrokes = ConcurrentHashMap<Long, WetFrame>()
    private val pendingOrder = ArrayList<Long>()
    private val pendingLock = Any()

    private val penPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
    }
    private val hlPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val scratchPath = Path()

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
            }
        })

        setFrontBufferEnabled(true)
    }

    private fun requestMaxSurfaceFrameRate(surface: Surface?) {
        if (surface == null || !surface.isValid) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                surface.setFrameRate(
                    144f,
                    Surface.FRAME_RATE_COMPATIBILITY_DEFAULT,
                    Surface.CHANGE_FRAME_RATE_ONLY_IF_SEAMLESS
                )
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
                object : CanvasFrontBufferedRenderer.Callback<WetFrame> {
                    override fun onDrawFrontBufferedLayer(
                        canvas: Canvas,
                        bufferWidth: Int,
                        bufferHeight: Int,
                        param: WetFrame
                    ) {
                        // Clear front buffer and redraw current active wet stroke cleanly
                        // (needed so predicted tail never leaves ghosts and alpha stays exact)
                        canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR)
                        drawPendingAndActive(canvas, param)
                    }

                    override fun onDrawMultiBufferedLayer(
                        canvas: Canvas,
                        bufferWidth: Int,
                        bufferHeight: Int,
                        params: Collection<WetFrame>
                    ) {
                        canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR)
                        drawPendingAndActive(canvas, activeFrame)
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

    private fun drawStrokeOnCanvas(canvas: Canvas, frame: WetFrame, path: Path) {
        if (frame.samples.isEmpty()) return
        if (frame.style.isHighlighter) {
            InkGeometry.buildHighlighterPath(frame.samples, frame.predicted, path)
            hlPaint.color = frame.style.colorInt
            hlPaint.alpha = 82 // ~0.32 opacity matching draw.js
            hlPaint.strokeWidth = frame.style.strokeWidthPx
            canvas.drawPath(path, hlPaint)
        } else {
            InkGeometry.buildPenPath(frame.samples, frame.predicted, path)
            penPaint.color = frame.style.colorInt
            penPaint.alpha = 255
            canvas.drawPath(path, penPaint)
        }
    }

    private fun drawPendingAndActive(canvas: Canvas, active: WetFrame?) {
        val path = Path()
        val pendingSnapshot: List<WetFrame>
        synchronized(pendingLock) {
            pendingSnapshot = pendingOrder.mapNotNull { pendingStrokes[it] }
        }
        for (p in pendingSnapshot) {
            drawStrokeOnCanvas(canvas, p, path)
        }
        if (active != null) {
            drawStrokeOnCanvas(canvas, active, path)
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
            try {
                fr.renderFrontBufferedLayer(frame)
                return
            } catch (_: Throwable) {
                // Fall back to regular hardware View if front-buffered rendering hits a driver quirk
                useFrontBuffer = false
                releaseFrontRenderer()
                updateModeVisibility()
            }
        }
        fallbackView.invalidate()
    }

    fun moveActiveToPending(finalFrame: WetFrame) {
        synchronized(pendingLock) {
            pendingStrokes[finalFrame.strokeId] = finalFrame
            pendingOrder.add(finalFrame.strokeId)
        }
        activeFrame = null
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
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && fr.isValid()) {
            try {
                fr.cancel()
                val pendingSnapshot: List<WetFrame>
                synchronized(pendingLock) {
                    pendingSnapshot = pendingOrder.mapNotNull { pendingStrokes[it] }
                }
                if (pendingSnapshot.isEmpty()) {
                    fr.clear()
                } else {
                    fr.renderMultiBufferedLayer(pendingSnapshot)
                }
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
            flushBuffers()
        }
    }

    fun clearAll() {
        synchronized(pendingLock) {
            pendingStrokes.clear()
            pendingOrder.clear()
        }
        activeFrame = null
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

    private fun flushBuffers() {
        val fr = frontRenderer
        if (useFrontBuffer && fr != null && surfaceReady && fr.isValid()) {
            try {
                val active = activeFrame
                if (active != null) {
                    fr.renderFrontBufferedLayer(active)
                } else {
                    val pendingSnapshot: List<WetFrame>
                    synchronized(pendingLock) {
                        pendingSnapshot = pendingOrder.mapNotNull { pendingStrokes[it] }
                    }
                    if (pendingSnapshot.isEmpty()) {
                        fr.clear()
                    } else {
                        fr.renderMultiBufferedLayer(pendingSnapshot)
                    }
                }
                return
            } catch (_: Throwable) {
            }
        }
        fallbackView.invalidate()
    }

    private fun releaseFrontRenderer() {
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
            val pendingSnapshot: List<WetFrame>
            synchronized(pendingLock) {
                pendingSnapshot = pendingOrder.mapNotNull { pendingStrokes[it] }
            }
            for (p in pendingSnapshot) {
                drawStrokeOnCanvas(canvas, p, scratchPath)
            }
            activeFrame?.let { drawStrokeOnCanvas(canvas, it, scratchPath) }
        }
    }
}
