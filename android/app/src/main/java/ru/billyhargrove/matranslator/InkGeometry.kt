package ru.billyhargrove.matranslator

import android.graphics.Path
import android.graphics.RectF
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.ceil
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sqrt

/**
 * Exact Kotlin port of draw.js's variable-width tangent-capsule ink brush:
 * - Velocity + physical M-Pencil pressure radius modulation in CSS pixels
 * - Adaptive midpoint quadratic Bezier subdivision (flatness error < 0.08 CSS px)
 * - 2-pass radius smoothing (0.25 / 0.5 / 0.25)
 * - Convex CCW bitangent capsule union with Path.FillType.WINDING (zero concave bites or corner notches)
 */
object InkGeometry {

    data class Sample(
        val xPx: Float,
        val yPx: Float,
        val rPx: Float,
        val xCss: Float,
        val yCss: Float,
        val rCss: Float
    )

    private data class SmoothPt(val x: Float, val y: Float, val r: Float)

    fun computeCssRadius(
        baseWidthCss: Float,
        velocityCssPxPerMs: Float,
        pressure: Float,
        hasPhysicalPressure: Boolean
    ): Float {
        val normV = ((velocityCssPxPerMs - 0.10f) / 1.15f).coerceIn(0f, 1f)
        val speedMul = 0.68f + 1.17f * normV.pow(0.72f)
        val pressMul = if (hasPhysicalPressure && pressure > 0.005f) {
            0.72f + 0.56f * pressure.coerceIn(0.05f, 1.0f)
        } else {
            1.0f
        }
        return max(0.55f, baseWidthCss * 0.5f * speedMul * pressMul)
    }

    private fun sampleSmoothPoints(raw: List<Sample>, predicted: Sample?): List<SmoothPt> {
        val total = raw.size + if (predicted != null) 1 else 0
        if (total == 0) return emptyList()
        if (total <= 2) {
            val out = ArrayList<SmoothPt>(total)
            for (p in raw) out.add(SmoothPt(p.xPx, p.yPx, p.rPx))
            if (predicted != null) out.add(SmoothPt(predicted.xPx, predicted.yPx, predicted.rPx))
            return out
        }

        fun getX(i: Int) = if (i < raw.size) raw[i].xPx else predicted!!.xPx
        fun getY(i: Int) = if (i < raw.size) raw[i].yPx else predicted!!.yPx
        fun getR(i: Int) = if (i < raw.size) raw[i].rPx else predicted!!.rPx

        val out = ArrayList<SmoothPt>(total * 2)
        out.add(SmoothPt(getX(0), getY(0), getR(0)))

        for (i in 1 until total - 1) {
            val p0x: Float
            val p0y: Float
            val p0r: Float
            if (i == 1) {
                p0x = getX(0); p0y = getY(0); p0r = getR(0)
            } else {
                p0x = (getX(i - 1) + getX(i)) * 0.5f
                p0y = (getY(i - 1) + getY(i)) * 0.5f
                p0r = (getR(i - 1) + getR(i)) * 0.5f
            }

            val cx = getX(i); val cy = getY(i); val cr = getR(i)

            val p2x: Float
            val p2y: Float
            val p2r: Float
            if (i == total - 2) {
                p2x = getX(total - 1); p2y = getY(total - 1); p2r = getR(total - 1)
            } else {
                p2x = (getX(i) + getX(i + 1)) * 0.5f
                p2y = (getY(i) + getY(i + 1)) * 0.5f
                p2r = (getR(i) + getR(i + 1)) * 0.5f
            }

            val midX = (p0x + p2x) * 0.5f
            val midY = (p0y + p2y) * 0.5f
            val sagitta = hypot((cx - midX).toDouble(), (cy - midY).toDouble()).toFloat()
            val subCurve = ceil(sqrt((sagitta / 0.28f).toDouble())).toInt()
            val dr = abs(p2r - p0r)
            val subRadius = if (dr > 0.6f) ceil((dr / 0.6f).toDouble()).toInt() else 1
            val sub = max(1, min(16, max(subCurve, subRadius)))

            for (s in 1..sub) {
                val t = s.toFloat() / sub.toFloat()
                val mt = 1f - t
                val x = mt * mt * p0x + 2f * mt * t * cx + t * t * p2x
                val y = mt * mt * p0y + 2f * mt * t * cy + t * t * p2y
                val r = mt * mt * p0r + 2f * mt * t * cr + t * t * p2r
                out.add(SmoothPt(x, y, r))
            }
        }
        return out
    }

    fun buildPenPath(raw: List<Sample>, predicted: Sample?, outPath: Path) {
        outPath.rewind()
        outPath.fillType = Path.FillType.WINDING
        if (raw.isEmpty()) return

        val pts = sampleSmoothPoints(raw, predicted)
        val n = pts.size
        if (n == 1) {
            val p = pts[0]
            outPath.addCircle(p.x, p.y, max(1.0f, p.r), Path.Direction.CCW)
            return
        }

        val radii = FloatArray(n) { max(0.8f, pts[it].r) }
        val tmp = FloatArray(n)
        for (pass in 0 until 2) {
            tmp[0] = radii[0]
            tmp[n - 1] = radii[n - 1]
            for (i in 1 until n - 1) {
                tmp[i] = radii[i - 1] * 0.25f + radii[i] * 0.5f + radii[i + 1] * 0.25f
            }
            System.arraycopy(tmp, 0, radii, 0, n)
        }

        val oval = RectF()
        val rad2Deg = (180.0 / Math.PI).toFloat()

        for (i in 1 until n) {
            val x0 = pts[i - 1].x
            val y0 = pts[i - 1].y
            val r0 = radii[i - 1]
            val x1 = pts[i].x
            val y1 = pts[i].y
            val r1 = radii[i]
            val dx = x1 - x0
            val dy = y1 - y0
            val d = hypot(dx.toDouble(), dy.toDouble()).toFloat()

            if (d <= abs(r0 - r1) + 1e-3f) {
                if (r0 >= r1) outPath.addCircle(x0, y0, r0, Path.Direction.CCW)
                else outPath.addCircle(x1, y1, r1, Path.Direction.CCW)
                continue
            }

            val ux = dx / d
            val uy = dy / d
            val nx = -uy
            val ny = ux
            val c = ((r0 - r1) / d).coerceIn(-0.999f, 0.999f)
            val s = sqrt((1f - c * c).toDouble()).toFloat()

            // Outward tangent normals: + (left side), - (right side)
            val wpx = c * ux + s * nx
            val wpy = c * uy + s * ny
            val wmx = c * ux - s * nx
            val wmy = c * uy - s * ny

            val ax = x0 + r0 * wpx
            val ay = y0 + r0 * wpy
            val bx = x1 + r1 * wpx
            val by = y1 + r1 * wpy
            val ex = x0 + r0 * wmx
            val ey = y0 + r0 * wmy

            val angPlus = atan2(wpy.toDouble(), wpx.toDouble()).toFloat() * rad2Deg
            val angMinus = atan2(wmy.toDouble(), wmx.toDouble()).toFloat() * rad2Deg

            // In Android Y-down coords, CCW sweep is NEGATIVE degrees!
            var endSweep = angMinus - angPlus
            while (endSweep > 0f) endSweep -= 360f
            while (endSweep <= -360f) endSweep += 360f

            var startSweep = angPlus - angMinus
            while (startSweep > 0f) startSweep -= 360f
            while (startSweep <= -360f) startSweep += 360f

            outPath.moveTo(ax, ay)
            outPath.lineTo(bx, by)
            oval.set(x1 - r1, y1 - r1, x1 + r1, y1 + r1)
            outPath.arcTo(oval, angPlus, endSweep, false)
            outPath.lineTo(ex, ey)
            oval.set(x0 - r0, y0 - r0, x0 + r0, y0 + r0)
            outPath.arcTo(oval, angMinus, startSweep, false)
            outPath.close()
        }
    }

    fun buildHighlighterPath(raw: List<Sample>, predicted: Sample?, outPath: Path) {
        outPath.rewind()
        val total = raw.size + if (predicted != null) 1 else 0
        if (total == 0) return

        fun getX(i: Int) = if (i < raw.size) raw[i].xPx else predicted!!.xPx
        fun getY(i: Int) = if (i < raw.size) raw[i].yPx else predicted!!.yPx

        outPath.moveTo(getX(0), getY(0))
        if (total == 1) {
            outPath.lineTo(getX(0) + 0.1f, getY(0))
            return
        }
        for (i in 1 until total - 1) {
            val mx = (getX(i) + getX(i + 1)) * 0.5f
            val my = (getY(i) + getY(i + 1)) * 0.5f
            outPath.quadTo(getX(i), getY(i), mx, my)
        }
        outPath.lineTo(getX(total - 1), getY(total - 1))
    }
}
