package ru.billyhargrove.matranslator

import android.os.SystemClock
import okhttp3.Call
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Process-wide OkHttp + CachingDns network stack for TranslationEngine (Gemini + arXiv).
 * (MathAcademy web assets are handled natively by GeckoView Necko + built-in WebExtension.)
 *
 * - Serializes pool eviction -> prewarm on network switch (onNetworkChanged) via maintenanceExec
 *   before chaining prewarmExec so a newly prewarmed H2 socket is never evicted mid-handshake.
 * - Uses 5-minute ConnectionPool keep-alive so 2-4 min problem-solving pauses keep a warm H2 socket on LTE.
 * - Uses pingInterval(20s) on baseClient so 3-5s WebRTC blackouts + 35% packet loss don't prematurely
 *   kill healthy H2 connections while still keeping carrier/VPN NAT conntrack alive.
 * - LTE-safe timeouts: translateClient (12s/20s/35s/42s), explainClient (12s/20s/40s/46s),
 *   prewarmClient (12s/12s/18s) fitting strictly inside TranslationEngine's 88s deadline staircase.
 * - Deduplicates prewarm() with AtomicBoolean + 30s monotonic cooldown (reset on network change),
 *   priming ONLY generativelanguage.googleapis.com when network is available.
 */
object SharedNetworkStack {

    val cachingDns: CachingDns = CachingDns()

    private val sharedPool = ConnectionPool(6, 5, TimeUnit.MINUTES)
    private val maintenanceExec = Executors.newSingleThreadExecutor { r ->
        Thread(r, "mat-net-maint").apply { isDaemon = true }
    }
    private val prewarmExec = Executors.newSingleThreadExecutor { r ->
        Thread(r, "mat-net-prewarm").apply { isDaemon = true }
    }
    private val activePrewarmCall = AtomicReference<Call?>(null)
    private val netGen = AtomicLong(0L)
    private val latestPrewarmReqGen = AtomicLong(-1L)
    private val prewarmQueued = AtomicBoolean(false)
    @Volatile var networkAvailable: Boolean = true
    @Volatile private var lastPrewarmAtMs = 0L
    @Volatile private var lastPrewarmFailAtMs = 0L

    // pingInterval(20s) on baseClient keeps carrier/VPN NAT conntrack alive on all H2 sockets
    // (including prewarmClient) without tearing down healthy sockets during 3-5s WebRTC blackouts.
    private val baseClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .dns(cachingDns)
            .connectionPool(sharedPool)
            .protocols(listOf(Protocol.HTTP_2, Protocol.HTTP_1_1))
            .pingInterval(20, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    val translateClient: OkHttpClient by lazy {
        baseClient.newBuilder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .readTimeout(35, TimeUnit.SECONDS)
            .callTimeout(42, TimeUnit.SECONDS)
            .build()
    }

    val explainClient: OkHttpClient by lazy {
        baseClient.newBuilder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .readTimeout(40, TimeUnit.SECONDS)
            .callTimeout(46, TimeUnit.SECONDS)
            .build()
    }

    private val prewarmClient: OkHttpClient by lazy {
        baseClient.newBuilder()
            .followRedirects(false)
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(12, TimeUnit.SECONDS)
            .callTimeout(18, TimeUnit.SECONDS)
            .build()
    }

    fun onNetworkChanged(prewarm: Boolean = true, onEvicted: (() -> Unit)? = null) {
        val gen = netGen.incrementAndGet()
        lastPrewarmAtMs = 0L
        lastPrewarmFailAtMs = 0L
        runCatching { activePrewarmCall.getAndSet(null)?.cancel() }
        cachingDns.onNetworkChanged()
        try {
            maintenanceExec.execute {
                runCatching { sharedPool.evictAll() }
                runCatching { onEvicted?.invoke() }
                if (prewarm && networkAvailable && netGen.get() == gen) {
                    prewarm(true)
                }
            }
        } catch (_: Throwable) {
            runCatching { onEvicted?.invoke() }
        }
    }

    fun evictIdleAsync(onEvicted: (() -> Unit)? = null) {
        try {
            maintenanceExec.execute {
                runCatching { sharedPool.evictAll() }
                runCatching { onEvicted?.invoke() }
            }
        } catch (_: Throwable) {
            runCatching { onEvicted?.invoke() }
        }
    }

    fun evictIdleAndPrewarm(onEvicted: (() -> Unit)? = null) {
        val gen = netGen.incrementAndGet()
        lastPrewarmAtMs = 0L
        lastPrewarmFailAtMs = 0L
        runCatching { activePrewarmCall.getAndSet(null)?.cancel() }
        try {
            maintenanceExec.execute {
                runCatching { sharedPool.evictAll() }
                runCatching { onEvicted?.invoke() }
                if (networkAvailable && netGen.get() == gen) {
                    prewarm(true)
                }
            }
        } catch (_: Throwable) {
            runCatching { onEvicted?.invoke() }
        }
    }

    fun prewarm(isOnline: Boolean = networkAvailable) {
        if (!isOnline) return
        val now = SystemClock.elapsedRealtime()
        if (lastPrewarmAtMs != 0L && now - lastPrewarmAtMs < 30_000L) return
        if (lastPrewarmFailAtMs != 0L && now - lastPrewarmFailAtMs < 5_000L) return
        val reqGen = netGen.get()
        latestPrewarmReqGen.accumulateAndGet(reqGen) { cur, nxt -> if (nxt > cur) nxt else cur }
        if (!prewarmQueued.compareAndSet(false, true)) return
        try {
            prewarmExec.execute {
                prewarmQueued.set(false)
                runCatching { runPrewarmSync() }
            }
        } catch (_: Throwable) {
            prewarmQueued.set(false)
        }
    }

    private fun runPrewarmSync() {
        if (!networkAvailable) return
        val startGen = netGen.get()
        if (latestPrewarmReqGen.get() != startGen) return
        val now = SystemClock.elapsedRealtime()
        if (lastPrewarmAtMs != 0L && now - lastPrewarmAtMs < 30_000L) return
        if (lastPrewarmFailAtMs != 0L && now - lastPrewarmFailAtMs < 5_000L) return
        var call: Call? = null
        try {
            cachingDns.prewarm(listOf("generativelanguage.googleapis.com"))
            if (netGen.get() != startGen || !networkAvailable) return
            // Prime HTTP/2 + TLS socket to Gemini API (bounded 12s connect / 12s read / 18s call)
            val newCall = prewarmClient.newCall(
                Request.Builder()
                    .url("https://generativelanguage.googleapis.com/generate_204")
                    .head()
                    .build()
            )
            call = newCall
            activePrewarmCall.set(newCall)
            if (netGen.get() != startGen || !networkAvailable) {
                activePrewarmCall.compareAndSet(newCall, null)
                runCatching { newCall.cancel() }
                return
            }
            newCall.execute().close()
            if (netGen.get() == startGen) {
                lastPrewarmAtMs = SystemClock.elapsedRealtime()
                lastPrewarmFailAtMs = 0L
            }
        } catch (_: Throwable) {
            if (netGen.get() == startGen) {
                lastPrewarmFailAtMs = SystemClock.elapsedRealtime()
            }
        } finally {
            call?.let { activePrewarmCall.compareAndSet(it, null) }
        }
    }
}
