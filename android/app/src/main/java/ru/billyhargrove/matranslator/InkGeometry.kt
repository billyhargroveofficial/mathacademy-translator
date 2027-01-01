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

        // Incremental immutable prefix cache for long 144Hz pen strokes (bit-identical CCW capsules)
        val bakedPrefixPath = Path()
        var bakedStrokeId: Long = 0L
        var bakedScaleK: Float = 0f
        var bakedRawCount: Int = 0
        var bakedStartX: Float = 0f
        var bakedStartY: Float = 0f
        var bakedStartR: Float = 0f
        var bakedEndX: Float = 0f
        var bakedEndY: Float = 0f
        var bakedEndR: Float = 0f
        val tailX = FloatArray(BAKE_OVERLAP)
        val tailY = FloatArray(BAKE_OVERLAP)
        val tailR = FloatArray(BAKE_OVERLAP)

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

        fun resetBake() {
            bakedPrefixPath.rewind()
            bakedStrokeId = 0L
            bakedScaleK = 0f
            bakedRawCount = 0
        }

        fun hardReset() {
            bakedPrefixPath.reset()
            bakedStrokeId = 0L
            bakedScaleK = 0f
            bakedRawCount = 0
            count = 0
            if (xs.size > 4096) {
                xs = FloatArray(512)
                ys = FloatArray(512)
                rs = FloatArray(512)
            }
            if (smoothR.size > 4096) smoothR = FloatArray(512)
            if (tmpR.size > 4096) tmpR = FloatArray(512)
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

    private const val BAKE_OVERLAP = 5
    private const val BAKE_TAIL_MARGIN = 6
    private const val BAKE_MIN_RAW = 13
    private const val BAKE_STEP_RAW = 32
    private const val RAD_TO_DEG = (180.0 / Math.PI).toFloat()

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

    private fun sampleSmoothRange(
        xPx: FloatArray,
        yPx: FloatArray,
        rPx: FloatArray,
        count: Int,
        total: Int,
        startRawIdx: Int,
        splitAfterRawIdx: Int,
        hasPred: Boolean,
        predX: Float,
        predY: Float,
        predR: Float,
        scaleK: Float,
        scratch: Scratch
    ): Int {
        val k = scaleK.coerceAtLeast(0.5f)
        val sagittaTolPx = 0.35f * k
        val drTolPx = 0.45f * k
        val invDrTol = 1f / drTolPx
        var splitSampleCount = -1

        for (i in startRawIdx until total - 1) {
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
            if (i == splitAfterRawIdx) {
                splitSampleCount = scratch.count
            }
        }
        return splitSampleCount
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
        scratch: Scratch,
        splitAfterRawIdx: Int = -1
    ): Int {
        scratch.reset()
        val total = count + if (hasPred) 1 else 0
        if (total <= 0) return -1

        if (total <= 2) {
            scratch.ensure(total)
            for (i in 0 until count) {
                scratch.add(xPx[i], yPx[i], rPx[i])
            }
            if (hasPred) {
                scratch.add(predX, predY, predR)
            }
            return -1
        }

        scratch.ensure(total * 2)
        scratch.add(xPx[0], yPx[0], rPx[0])
        return sampleSmoothRange(
            xPx, yPx, rPx, count, total,
            startRawIdx = 1,
            splitAfterRawIdx = splitAfterRawIdx,
            hasPred = hasPred,
            predX = predX,
            predY = predY,
            predR = predR,
            scaleK = scaleK,
            scratch = scratch
        )
    }

    private fun smoothRadii(scratch: Scratch, n: Int, k: Float): FloatArray {
        if (scratch.smoothR.size < n) scratch.smoothR = FloatArray(scratch.xs.size)
        if (scratch.tmpR.size < n) scratch.tmpR = FloatArray(scratch.xs.size)
        val rs = scratch.rs
        val radii = scratch.smoothR
        val tmp = scratch.tmpR

        for (i in 0 until n) {
            radii[i] = max(0.55f * k, rs[i])
        }
        for (pass in 0 until 2) {
            tmp[0] = radii[0]
            tmp[n - 1] = radii[n - 1]
            for (i in 1 until n - 1) {
                tmp[i] = radii[i - 1] * 0.25f + radii[i] * 0.5f + radii[i + 1] * 0.25f
            }
            System.arraycopy(tmp, 0, radii, 0, n)
        }
        return radii
    }

    private fun addSegmentCapsule(
        outPath: Path,
        oval: RectF,
        x0: Float,
        y0: Float,
        r0: Float,
        x1: Float,
        y1: Float,
        r1: Float
    ) {
        val dx = x1 - x0
        val dy = y1 - y0
        val d = sqrt(dx * dx + dy * dy)

        if (d <= abs(r0 - r1) + 1e-3f) {
            if (r0 >= r1) outPath.addCircle(x0, y0, r0, Path.Direction.CCW)
            else outPath.addCircle(x1, y1, r1, Path.Direction.CCW)
            return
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

        val angPlus = atan2(wpy.toDouble(), wpx.toDouble()).toFloat() * RAD_TO_DEG
        val angMinus = atan2(wmy.toDouble(), wmx.toDouble()).toFloat() * RAD_TO_DEG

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

    private fun saveBakeTail(scratch: Scratch, splitSampleCount: Int, bakedRawIdx: Int, strokeId: Long, k: Float, xPx: FloatArray, yPx: FloatArray, rPx: FloatArray) {
        val base = splitSampleCount - BAKE_OVERLAP
        for (t in 0 until BAKE_OVERLAP) {
            scratch.tailX[t] = scratch.xs[base + t]
            scratch.tailY[t] = scratch.ys[base + t]
            scratch.tailR[t] = scratch.rs[base + t]
        }
        scratch.bakedStrokeId = strokeId
        scratch.bakedScaleK = k
        scratch.bakedRawCount = bakedRawIdx
        scratch.bakedStartX = xPx[0]
        scratch.bakedStartY = yPx[0]
        scratch.bakedStartR = rPx[0]
        scratch.bakedEndX = xPx[bakedRawIdx]
        scratch.bakedEndY = yPx[bakedRawIdx]
        scratch.bakedEndR = rPx[bakedRawIdx]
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
        outPath: Path,
        strokeId: Long = 0L
    ) {
        buildPenPathCore(
            xPx, yPx, rPx, count,
            hasPred, predX, predY, predR,
            scaleK, scratch, outPath, strokeId,
            splitOutput = false
        )
    }

    /**
     * Zero-memcpy 144Hz split-path pen builder: appends newly baked capsules to [Scratch.bakedPrefixPath],
     * writes only the unbaked tail capsules into [outTailPath], and returns [Scratch.bakedPrefixPath]
     * (or null when unbaked). Avoids Skia SkPath::makeUnique() copy-on-write memcpy on every frame.
     */
    fun buildPenPathSplit(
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
        outTailPath: Path,
        strokeId: Long = 0L
    ): Path? {
        return buildPenPathCore(
            xPx, yPx, rPx, count,
            hasPred, predX, predY, predR,
            scaleK, scratch, outTailPath, strokeId,
            splitOutput = true
        )
    }

    private fun buildPenPathCore(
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
        outPath: Path,
        strokeId: Long,
        splitOutput: Boolean
    ): Path? {
        outPath.rewind()
        outPath.fillType = Path.FillType.WINDING
        if (count <= 0) return null

        val k = scaleK.coerceAtLeast(0.5f)
        val total = count + if (hasPred) 1 else 0

        // Fast incremental path for long 144Hz strokes: immutable prefix baked every 32 raw points beyond 6-pt tail stencil
        if (strokeId != 0L && count >= BAKE_MIN_RAW) {
            val prevK = scratch.bakedRawCount
            val cacheValid = prevK > 0 &&
                scratch.bakedStrokeId == strokeId &&
                scratch.bakedScaleK == k &&
                count >= prevK + BAKE_TAIL_MARGIN &&
                xPx[0] == scratch.bakedStartX &&
                yPx[0] == scratch.bakedStartY &&
                rPx[0] == scratch.bakedStartR &&
                xPx[prevK] == scratch.bakedEndX &&
                yPx[prevK] == scratch.bakedEndY &&
                rPx[prevK] == scratch.bakedEndR

            if (cacheValid) {
                val candidateK = count - BAKE_TAIL_MARGIN
                val shouldAdvance = candidateK - prevK >= BAKE_STEP_RAW
                val splitTargetRaw = if (shouldAdvance) candidateK else -1

                scratch.reset()
                scratch.ensure(BAKE_OVERLAP + (total - prevK) * 2)
                for (t in 0 until BAKE_OVERLAP) {
                    scratch.add(scratch.tailX[t], scratch.tailY[t], scratch.tailR[t])
                }
                val splitLocalCount = sampleSmoothRange(
                    xPx, yPx, rPx, count, total,
                    startRawIdx = prevK + 1,
                    splitAfterRawIdx = splitTargetRaw,
                    hasPred = hasPred,
                    predX = predX,
                    predY = predY,
                    predR = predR,
                    scaleK = k,
                    scratch = scratch
                )
                val nTail = scratch.count
                val radii = smoothRadii(scratch, nTail, k)
                val xs = scratch.xs
                val ys = scratch.ys
                val oval = scratch.oval

                // Overlap layout: local [0..4] = global [M-5..M-1]; last baked capsule ended at local index 2 (global M-3)
                var tailStartCapsule = 3
                if (shouldAdvance && splitLocalCount >= BAKE_OVERLAP && splitLocalCount - 3 >= tailStartCapsule) {
                    val splitBakeEnd = splitLocalCount - 3
                    val prefix = scratch.bakedPrefixPath
                    for (i in tailStartCapsule..splitBakeEnd) {
                        addSegmentCapsule(prefix, oval, xs[i - 1], ys[i - 1], radii[i - 1], xs[i], ys[i], radii[i])
                    }
                    saveBakeTail(scratch, splitLocalCount, candidateK, strokeId, k, xPx, yPx, rPx)
                    tailStartCapsule = splitBakeEnd + 1
                }

                if (!splitOutput) {
                    outPath.set(scratch.bakedPrefixPath)
                    outPath.fillType = Path.FillType.WINDING
                }
                for (i in tailStartCapsule until nTail) {
                    addSegmentCapsule(outPath, oval, xs[i - 1], ys[i - 1], radii[i - 1], xs[i], ys[i], radii[i])
                }
                return if (splitOutput) scratch.bakedPrefixPath else null
            }

            // First bake for this stroke (or cache invalidated by rebase / new stroke)
            scratch.resetBake()
            val newK = count - BAKE_TAIL_MARGIN
            val splitCount = sampleSmoothPoints(
                xPx, yPx, rPx, count, hasPred, predX, predY, predR, k, scratch,
                splitAfterRawIdx = newK
            )
            val n = scratch.count
            if (n <= 0) return null
            val radii = smoothRadii(scratch, n, k)
            val xs = scratch.xs
            val ys = scratch.ys
            val oval = scratch.oval

            if (splitCount >= BAKE_OVERLAP && splitCount - 3 >= 1) {
                val splitBakeEnd = splitCount - 3
                val prefix = scratch.bakedPrefixPath
                prefix.rewind()
                prefix.fillType = Path.FillType.WINDING
                for (i in 1..splitBakeEnd) {
                    addSegmentCapsule(prefix, oval, xs[i - 1], ys[i - 1], radii[i - 1], xs[i], ys[i], radii[i])
                }
                saveBakeTail(scratch, splitCount, newK, strokeId, k, xPx, yPx, rPx)
                if (!splitOutput) {
                    outPath.set(prefix)
                    outPath.fillType = Path.FillType.WINDING
                }
                for (i in (splitBakeEnd + 1) until n) {
                    addSegmentCapsule(outPath, oval, xs[i - 1], ys[i - 1], radii[i - 1], xs[i], ys[i], radii[i])
                }
                return if (splitOutput) prefix else null
            }

            for (i in 1 until n) {
                addSegmentCapsule(outPath, oval, xs[i - 1], ys[i - 1], radii[i - 1], xs[i], ys[i], radii[i])
            }
            return null
        }

        sampleSmoothPoints(xPx, yPx, rPx, count, hasPred, predX, predY, predR, k, scratch)
        val n = scratch.count
        if (n <= 0) return null

        val xs = scratch.xs
        val ys = scratch.ys
        val rs = scratch.rs

        if (n == 1) {
            outPath.addCircle(xs[0], ys[0], max(0.7f * k, rs[0]), Path.Direction.CCW)
            return null
        }

        val radii = smoothRadii(scratch, n, k)
        val oval = scratch.oval

        for (i in 1 until n) {
            addSegmentCapsule(outPath, oval, xs[i - 1], ys[i - 1], radii[i - 1], xs[i], ys[i], radii[i])
        }
        return null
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
