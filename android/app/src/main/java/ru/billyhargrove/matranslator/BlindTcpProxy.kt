package ru.billyhargrove.matranslator

import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature
import java.io.BufferedInputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * In-process blind TCP HTTP-CONNECT loopback proxy (127.0.0.1:<ephemeral>) for WebView over LTE + WebRTC VPN.
 *
 * Why this helps without ANY TLS MITM:
 * - Forces Chromium WebView onto TCP/TLS (eliminates QUIC/UDP hangs on WebRTC tunnels).
 * - Resolves DNS via SharedNetworkStack.cachingDns (IPv4-first + 6h stale fallback).
 * - Keeps 1 prewarmed raw TCP socket to www.mathacademy.com:443 to save 1 RTT on navigation.
 * - Strictly gated by Prefs.lowNetworkMode + active VPN + WebViewFeature.PROXY_OVERRIDE + self-test.
 * - Auto-clears proxy override on consecutive failures so it can never brick WebView networking.
 */
object BlindTcpProxy {

    @Volatile private var serverSocket: ServerSocket? = null
    @Volatile private var port: Int = -1
    @Volatile private var proxyApplied: Boolean = false
    private val running = AtomicBoolean(false)
    private val consecutiveFailures = AtomicInteger(0)
    @Volatile private var failureWindowStartMs = 0L

    private val workerExec = Executors.newCachedThreadPool { r ->
        Thread(r, "mat-tcp-proxy").apply { isDaemon = true }
    }
    private val proxyCtrlExec = Executors.newSingleThreadExecutor { r ->
        Thread(r, "mat-proxy-ctrl").apply { isDaemon = true }
    }

    // Single prewarmed raw TCP socket to www.mathacademy.com:443 (valid for 12s)
    private val prewarmLock = Any()
    private var prewarmSocket: Socket? = null
    private var prewarmAtMs: Long = 0L
    private val prewarming = AtomicBoolean(false)

    @Volatile var onAutoDisabled: (() -> Unit)? = null

    fun syncState(enable: Boolean) {
        if (!enable) {
            disableAndClear()
            return
        }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) return
        if (proxyApplied && running.get() && port > 0) {
            schedulePrewarm()
            return
        }
        proxyCtrlExec.execute {
            try {
                if (!startServerIfNeeded()) return@execute
                val p = port
                if (p <= 0 || !selfTestLoopback(p)) {
                    stopServer()
                    return@execute
                }
                val cfg = ProxyConfig.Builder()
                    .addProxyRule("http://127.0.0.1:$p")
                    .addBypassRule("127.0.0.1")
                    .addBypassRule("localhost")
                    .addBypassRule("<local>")
                    .build()
                ProxyController.getInstance().setProxyOverride(cfg, proxyCtrlExec) {
                    proxyApplied = true
                    consecutiveFailures.set(0)
                    schedulePrewarm()
                }
            } catch (_: Throwable) {
                disableAndClear()
            }
        }
    }

    fun disableAndClear() {
        val wasApplied = proxyApplied
        proxyApplied = false
        closePrewarmSocket()
        stopServer()
        if (wasApplied && WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
            try {
                ProxyController.getInstance().clearProxyOverride(proxyCtrlExec) {}
            } catch (_: Throwable) {
            }
        }
    }

    fun isActive(): Boolean = proxyApplied && running.get()

    private fun startServerIfNeeded(): Boolean {
        if (running.get() && serverSocket?.isClosed == false && port > 0) return true
        return try {
            val ss = ServerSocket(0, 64, InetAddress.getLoopbackAddress())
            serverSocket = ss
            port = ss.localPort
            running.set(true)
            workerExec.execute { acceptLoop(ss) }
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun stopServer() {
        running.set(false)
        val ss = serverSocket
        serverSocket = null
        port = -1
        runCatching { ss?.close() }
    }

    private fun selfTestLoopback(p: Int): Boolean {
        return try {
            Socket().use { s ->
                s.connect(InetSocketAddress(InetAddress.getLoopbackAddress(), p), 600)
                s.soTimeout = 600
                s.getOutputStream().write("GET /__health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".toByteArray())
                s.getOutputStream().flush()
                val buf = ByteArray(64)
                val n = s.getInputStream().read(buf)
                n > 0 && String(buf, 0, n, Charsets.ISO_8859_1).contains("200 OK")
            }
        } catch (_: Throwable) {
            false
        }
    }

    private fun acceptLoop(ss: ServerSocket) {
        while (running.get() && !ss.isClosed) {
            val client = try {
                ss.accept()
            } catch (_: Throwable) {
                break
            }
            try {
                workerExec.execute { handleClient(client) }
            } catch (_: Throwable) {
                runCatching { client.close() }
            }
        }
    }

    private fun handleClient(client: Socket) {
        var upstream: Socket? = null
        try {
            client.tcpNoDelay = true
            client.soTimeout = 15_000
            val inp = BufferedInputStream(client.getInputStream(), 4096)
            val out = client.getOutputStream()

            val header = readHttpHeader(inp) ?: return
            val firstLine = header.substringBefore("\r\n")
            if (firstLine.startsWith("GET /__health ")) {
                out.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK".toByteArray())
                out.flush()
                return
            }
            if (!firstLine.startsWith("CONNECT ")) {
                out.write("HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                out.flush()
                return
            }
            val target = firstLine.removePrefix("CONNECT ").substringBefore(' ').trim()
            val colon = target.lastIndexOf(':')
            if (colon <= 0 || colon >= target.length - 1) {
                out.write("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n".toByteArray())
                out.flush()
                return
            }
            val host = target.substring(0, colon).removePrefix("[").removeSuffix("]")
            val dstPort = target.substring(colon + 1).toIntOrNull() ?: 443
            if (dstPort != 443 && dstPort != 80 && dstPort != 8443) {
                out.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n".toByteArray())
                out.flush()
                return
            }

            upstream = connectUpstream(host, dstPort)
            if (upstream == null) {
                recordFailure()
                out.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                out.flush()
                return
            }
            consecutiveFailures.set(0)
            client.soTimeout = 0
            upstream.soTimeout = 0

            out.write("HTTP/1.1 200 Connection Established\r\n\r\n".toByteArray())
            out.flush()

            val up = upstream
            val upIn = up.getInputStream()
            val upOut = up.getOutputStream()

            val t = workerExec.submit {
                pump(inp, upOut)
                runCatching { up.shutdownOutput() }
            }
            pump(upIn, out)
            runCatching { client.shutdownOutput() }
            runCatching { t.get() }
        } catch (_: Throwable) {
        } finally {
            runCatching { upstream?.close() }
            runCatching { client.close() }
        }
    }

    private fun connectUpstream(host: String, dstPort: Int): Socket? {
        if (dstPort == 443 && host.equals("www.mathacademy.com", ignoreCase = true)) {
            takePrewarmSocket()?.let { s ->
                schedulePrewarm()
                return s
            }
        }
        val addrs = try {
            SharedNetworkStack.cachingDns.lookup(host)
        } catch (_: Throwable) {
            return null
        }
        for (addr in addrs.take(3)) {
            val s = Socket()
            try {
                s.tcpNoDelay = true
                s.connect(InetSocketAddress(addr, dstPort), 8_000)
                return s
            } catch (_: Throwable) {
                runCatching { s.close() }
            }
        }
        return null
    }

    private fun takePrewarmSocket(): Socket? {
        synchronized(prewarmLock) {
            val s = prewarmSocket ?: return null
            prewarmSocket = null
            val age = System.currentTimeMillis() - prewarmAtMs
            if (age > PREWARM_MAX_AGE_MS || s.isClosed || !s.isConnected) {
                runCatching { s.close() }
                return null
            }
            return s
        }
    }

    private fun closePrewarmSocket() {
        synchronized(prewarmLock) {
            runCatching { prewarmSocket?.close() }
            prewarmSocket = null
            prewarmAtMs = 0L
        }
    }

    private fun schedulePrewarm() {
        if (!running.get() || !proxyApplied) return
        if (!prewarming.compareAndSet(false, true)) return
        try {
            workerExec.execute {
                try {
                    synchronized(prewarmLock) {
                        val cur = prewarmSocket
                        if (cur != null && !cur.isClosed && System.currentTimeMillis() - prewarmAtMs < PREWARM_MAX_AGE_MS) {
                            return@execute
                        }
                    }
                    val addrs = SharedNetworkStack.cachingDns.lookup("www.mathacademy.com")
                    val addr = addrs.firstOrNull() ?: return@execute
                    val s = Socket()
                    s.tcpNoDelay = true
                    s.connect(InetSocketAddress(addr, 443), 6_000)
                    synchronized(prewarmLock) {
                        runCatching { prewarmSocket?.close() }
                        if (running.get() && proxyApplied) {
                            prewarmSocket = s
                            prewarmAtMs = System.currentTimeMillis()
                        } else {
                            runCatching { s.close() }
                        }
                    }
                } catch (_: Throwable) {
                } finally {
                    prewarming.set(false)
                }
            }
        } catch (_: Throwable) {
            prewarming.set(false)
        }
    }

    private fun recordFailure() {
        val now = System.currentTimeMillis()
        if (now - failureWindowStartMs > 15_000L) {
            failureWindowStartMs = now
            consecutiveFailures.set(1)
            return
        }
        if (consecutiveFailures.incrementAndGet() >= 4) {
            disableAndClear()
            onAutoDisabled?.invoke()
        }
    }

    private fun readHttpHeader(inp: InputStream): String? {
        val buf = ByteArray(4096)
        var pos = 0
        while (pos < buf.size) {
            val b = inp.read()
            if (b < 0) return null
            buf[pos++] = b.toByte()
            if (pos >= 4 &&
                buf[pos - 4] == '\r'.code.toByte() &&
                buf[pos - 3] == '\n'.code.toByte() &&
                buf[pos - 2] == '\r'.code.toByte() &&
                buf[pos - 1] == '\n'.code.toByte()
            ) {
                return String(buf, 0, pos, Charsets.ISO_8859_1)
            }
        }
        return null
    }

    private fun pump(inp: InputStream, out: OutputStream) {
        val buf = ByteArray(16384)
        try {
            while (true) {
                val n = inp.read(buf)
                if (n < 0) break
                out.write(buf, 0, n)
                out.flush()
            }
        } catch (_: Throwable) {
        }
    }

    private const val PREWARM_MAX_AGE_MS = 12_000L
}
