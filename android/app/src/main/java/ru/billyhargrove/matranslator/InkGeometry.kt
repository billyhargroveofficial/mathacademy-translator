package ru.billyhargrove.matranslator

import android.graphics.Path
import android.graphics.RectF
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sqrt

/**
 * Exact Kotlin port of draw.js's variable-width tangent-capsule ink brush:
 * - Velocity + physical M-Pencil pressure radius modulation in CSS pixels
 * - Scale-aware adaptive midpoint quadratic Bezier subdivision
 * - 2-pass radius smoothing (0.25 / 0.5 / 0.25)
 * - Convex CCW bitangent capsule union with Path.FillType.WINDING (zero concave bites or corner notches)
 * - Zero heap allocations per 144Hz/240Hz frame via reusable Scratch + primitive FloatArray overloads.
 */
object InkGeometry {

    class Scratch(initialCapacity: Int = 512) {
        var xs = FloatArray(initialCapacity)
        var ys = FloatArray(initialCapacity)
        var rs = FloatArray(initialCapacity)
        var smoothR = FloatArray(initialCapacity)
        var tmpR = FloatArray(initialCapacity)
        val oval = RectF()
        var count = 0

        fun ensure(cap: Int) {
            if (cap <= xs.size) return
            var next = xs.size.coerceAtLeast(256)
            while (next < cap) next = next shl 1
            xs = xs.copyOf(next)
            ys = ys.copyOf(next)
            rs = rs.copyOf(next)
            if (smoothR.size < next) smoothR = FloatArray(next)
            if (tmpR.size < next) tmpR = FloatArray(next)
        }

        fun reset() {
            count = 0
        }

        fun add(x: Float, y: Float, r: Float) {
            val idx = count
            if (idx >= xs.size) ensure(idx + 1)
            xs[idx] = x
            ys[idx] = y
            rs[idx] = r
            count = idx + 1
        }
    }

    fun computeCssRadius(
        baseWidthCss: Float,
        velocityCssPxPerMs: Float,
        pressure: Float,
        hasPhysicalPressure: Boolean
    ): Float {
        val safeW = if (baseWidthCss.isFinite() && baseWidthCss > 0f) baseWidthCss else 3f
        val safeV = if (velocityCssPxPerMs.isFinite()) velocityCssPxPerMs else 0f
        val safeP = if (pressure.isFinite()) pressure else 0f
        val normV = ((safeV - 0.10f) / 1.15f).coerceIn(0f, 1f)
        val speedMul = 0.68f + 1.17f * normV.pow(0.72f)
        val pressMul = if (hasPhysicalPressure && safeP > 0.005f) {
            0.72f + 0.56f * safeP.coerceIn(0.05f, 1.0f)
        } else {
            1.0f
        }
        return max(0.55f, safeW * 0.5f * speedMul * pressMul)
    }

    private fun sampleSmoothPoints(
        xPx: FloatArray,
        yPx: FloatArray,
        rPx: FloatArray,
        count: Int,
        hasPred: Boolean,
        predX: Float,
        predY: Float,
        predR: Float,
        scaleK: Float,
        scratch: Scratch
    ) {
        scratch.reset()
        val total = count + if (hasPred) 1 else 0
        if (total <= 0) return

        if (total <= 2) {
            scratch.ensure(total)
            for (i in 0 until count) {
                scratch.add(xPx[i], yPx[i], rPx[i])
            }
            if (hasPred) {
                scratch.add(predX, predY, predR)
            }
            return
        }

        val k = scaleK.coerceAtLeast(0.5f)
        val sagittaTolPx = 0.35f * k
        val drTolPx = 0.45f * k
        val invDrTol = 1f / drTolPx

        scratch.ensure(total * 2)
        scratch.add(xPx[0], yPx[0], rPx[0])

        for (i in 1 until total - 1) {
            val p0x: Float
            val p0y: Float
            val p0r: Float
            val cx = if (i < count) xPx[i] else predX
            val cy = if (i < count) yPx[i] else predY
            val cr = if (i < count) rPx[i] else predR

            if (i == 1) {
                p0x = xPx[0]; p0y = yPx[0]; p0r = rPx[0]
            } else {
                val prevX = xPx[i - 1]
                val prevY = yPx[i - 1]
                val prevR = rPx[i - 1]
                p0x = (prevX + cx) * 0.5f
                p0y = (prevY + cy) * 0.5f
                p0r = (prevR + cr) * 0.5f
            }

            val p2x: Float
            val p2y: Float
            val p2r: Float
            if (i == total - 2) {
                val lastIdx = total - 1
                p2x = if (lastIdx < count) xPx[lastIdx] else predX
                p2y = if (lastIdx < count) yPx[lastIdx] else predY
                p2r = if (lastIdx < count) rPx[lastIdx] else predR
            } else {
                val nextIdx = i + 1
                val nextX = if (nextIdx < count) xPx[nextIdx] else predX
                val nextY = if (nextIdx < count) yPx[nextIdx] else predY
                val nextR = if (nextIdx < count) rPx[nextIdx] else predR
                p2x = (cx + nextX) * 0.5f
                p2y = (cy + nextY) * 0.5f
                p2r = (cr + nextR) * 0.5f
            }

            val midX = (p0x + p2x) * 0.5f
            val midY = (p0y + p2y) * 0.5f
            val sdx = cx - midX
            val sdy = cy - midY
            val sagitta = sqrt(sdx * sdx + sdy * sdy)
            val subCurve = if (sagitta > sagittaTolPx) ceil(sqrt(sagitta / sagittaTolPx)).toInt() else 1
            val dr = abs(p2r - p0r)
            val subRadius = if (dr > drTolPx) ceil(dr * invDrTol).toInt() else 1
            val sub = max(1, min(8, max(subCurve, subRadius)))

            val invSub = 1f / sub.toFloat()
            for (s in 1..sub) {
                val t = s * invSub
                val mt = 1f - t
                val w0 = mt * mt
                val w1 = 2f * mt * t
                val w2 = t * t
                scratch.add(
                    w0 * p0x + w1 * cx + w2 * p2x,
                    w0 * p0y + w1 * cy + w2 * p2y,
                    w0 * p0r + w1 * cr + w2 * p2r
                )
            }
        }
    }

    fun buildPenPath(
        xPx: FloatArray,
        yPx: FloatArray,
        rPx: FloatArray,
        count: Int,
        hasPred: Boolean,
        predX: Float,
        predY: Float,
        predR: Float,
        scaleK: Float,
        scratch: Scratch,
        outPath: Path
    ) {
        outPath.rewind()
        outPath.fillType = Path.FillType.WINDING
        if (count <= 0) return

        sampleSmoothPoints(xPx, yPx, rPx, count, hasPred, predX, predY, predR, scaleK, scratch)
        val n = scratch.count
        if (n <= 0) return

        val xs = scratch.xs
        val ys = scratch.ys
        val rs = scratch.rs

        if (n == 1) {
            outPath.addCircle(xs[0], ys[0], max(1.0f, rs[0]), Path.Direction.CCW)
            return
        }

        if (scratch.smoothR.size < n) scratch.smoothR = FloatArray(xs.size)
        if (scratch.tmpR.size < n) scratch.tmpR = FloatArray(xs.size)
        val radii = scratch.smoothR
        val tmp = scratch.tmpR

        for (i in 0 until n) {
            radii[i] = max(0.8f, rs[i])
        }
        for (pass in 0 until 2) {
            tmp[0] = radii[0]
            tmp[n - 1] = radii[n - 1]
            for (i in 1 until n - 1) {
                tmp[i] = radii[i - 1] * 0.25f + radii[i] * 0.5f + radii[i + 1] * 0.25f
            }
            System.arraycopy(tmp, 0, radii, 0, n)
        }

        val oval = scratch.oval
        val rad2Deg = (180.0 / Math.PI).toFloat()

        for (i in 1 until n) {
            val x0 = xs[i - 1]
            val y0 = ys[i - 1]
            val r0 = radii[i - 1]
            val x1 = xs[i]
            val y1 = ys[i]
            val r1 = radii[i]
            val dx = x1 - x0
            val dy = y1 - y0
            val d = sqrt(dx * dx + dy * dy)

            if (d <= abs(r0 - r1) + 1e-3f) {
                if (r0 >= r1) outPath.addCircle(x0, y0, r0, Path.Direction.CCW)
                else outPath.addCircle(x1, y1, r1, Path.Direction.CCW)
                continue
            }

            val invD = 1f / d
            val ux = dx * invD
            val uy = dy * invD
            val nx = -uy
            val ny = ux
            val c = ((r0 - r1) * invD).coerceIn(-0.999f, 0.999f)
            val s = sqrt(max(0f, 1f - c * c))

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

    fun buildHighlighterPath(
        xPx: FloatArray,
        yPx: FloatArray,
        count: Int,
        hasPred: Boolean,
        predX: Float,
        predY: Float,
        outPath: Path
    ) {
        outPath.rewind()
        val total = count + if (hasPred) 1 else 0
        if (total <= 0) return

        outPath.moveTo(xPx[0], yPx[0])
        if (total == 1) {
            outPath.lineTo(xPx[0] + 0.1f, yPx[0])
            return
        }
        for (i in 1 until total - 1) {
            val ix = if (i < count) xPx[i] else predX
            val iy = if (i < count) yPx[i] else predY
            val nx = if (i + 1 < count) xPx[i + 1] else predX
            val ny = if (i + 1 < count) yPx[i + 1] else predY
            outPath.quadTo(ix, iy, (ix + nx) * 0.5f, (iy + ny) * 0.5f)
        }
        val lastIdx = total - 1
        val lx = if (lastIdx < count) xPx[lastIdx] else predX
        val ly = if (lastIdx < count) yPx[lastIdx] else predY
        outPath.lineTo(lx, ly)
    }
}
