package ru.billyhargrove.matranslator

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import org.mozilla.geckoview.WebExtension
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * UI-thread-safe wrapper around a session-scoped GeckoView built-in WebExtension Port.
 * - Enforces sender.isTopLevel + ENV_TYPE_CONTENT_SCRIPT + origin allowlist on every connect.
 * - Tracks monotonic portGen so overlapping BFCache/navigation disconnects never clobber a newer port.
 * - Supports fire-and-forget postMessage AND cid-correlated RPCs with guaranteed timeouts.
 */
class GeckoPortChannel(
    private val mainHandler: Handler = Handler(Looper.getMainLooper()),
    private val allowSenderUrl: (String?) -> Boolean,
    private val onConnected: ((WebExtension.Port) -> Unit)? = null,
    private val onDisconnected: (() -> Unit)? = null,
    private val onInboundMessage: (JSONObject, WebExtension.Port) -> Unit
) {
    private data class PendingReq(
        val timeoutRunnable: Runnable,
        val onResult: (JSONObject?) -> Unit
    )

    private val portLock = Any()

    @Volatile
    var activePort: WebExtension.Port? = null
        private set

    @Volatile
    private var portGen: Long = 0L

    private val reqSeq = AtomicLong(0L)
    private val lastPostErrLogAt = AtomicLong(0L)
    private val pending = ConcurrentHashMap<String, PendingReq>()

    val isConnected: Boolean
        get() = activePort != null

    private val portDelegate = object : WebExtension.PortDelegate {
        override fun onPortMessage(message: Any, port: WebExtension.Port) {
            if (port !== activePort) return
            val obj = message as? JSONObject ?: return
            val kind = obj.optString("kind")
            if (kind == "res") {
                val cid = obj.optString("cid")
                if (cid.isNotEmpty()) {
                    if (cid.length <= MAX_CORRELATION_ID_LEN) {
                        val req = pending.remove(cid)
                        if (req != null) {
                            mainHandler.removeCallbacks(req.timeoutRunnable)
                            runCatching { req.onResult(obj) }
                        }
                    }
                    return
                }
            }
            if (obj.optString("op") == "reply") {
                val reqId = obj.optString("reqId")
                if (reqId.isNotEmpty()) {
                    if (reqId.length <= MAX_CORRELATION_ID_LEN) {
                        val req = pending.remove(reqId)
                        if (req != null) {
                            mainHandler.removeCallbacks(req.timeoutRunnable)
                            runCatching { req.onResult(obj) }
                        }
                    }
                    return
                }
            }
            onInboundMessage(obj, port)
        }

        override fun onDisconnect(port: WebExtension.Port) {
            val matched = synchronized(portLock) {
                if (port !== activePort) {
                    false
                } else {
                    activePort = null
                    portGen++
                    true
                }
            }
            if (!matched) return
            failAllPending()
            onDisconnected?.invoke()
        }
    }

    val messageDelegate: WebExtension.MessageDelegate = object : WebExtension.MessageDelegate {
        override fun onConnect(port: WebExtension.Port) {
            val sender = port.sender
            if (!sender.isTopLevel ||
                sender.environmentType != WebExtension.MessageSender.ENV_TYPE_CONTENT_SCRIPT ||
                !allowSenderUrl(sender.url)
            ) {
                runCatching { port.disconnect() }
                return
            }
            val prev = synchronized(portLock) {
                val old = activePort
                activePort = null
                if (old != null) portGen++
                old
            }
            if (prev != null && prev !== port) {
                runCatching { prev.setDelegate(null) }
                runCatching { prev.disconnect() }
            }
            failAllPending()
            synchronized(portLock) {
                portGen++
                activePort = port
            }
            // MUST register synchronously inside onConnect before Gecko resumes port delivery
            port.setDelegate(portDelegate)
            onConnected?.invoke(port)
        }
    }

    fun post(msg: JSONObject): Boolean {
        val port = activePort ?: return false
        return if (Looper.myLooper() == Looper.getMainLooper()) {
            try {
                port.postMessage(msg)
                true
            } catch (t: Throwable) {
                logPostFailure(t)
                false
            }
        } else {
            mainHandler.post {
                val cur = activePort
                if (cur === port) {
                    runCatching { cur.postMessage(msg) }.onFailure(::logPostFailure)
                }
            }
            true
        }
    }

    fun postToPort(port: WebExtension.Port, msg: JSONObject) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            if (port === activePort) {
                runCatching { port.postMessage(msg) }.onFailure(::logPostFailure)
            }
        } else {
            mainHandler.post {
                if (port === activePort) {
                    runCatching { port.postMessage(msg) }.onFailure(::logPostFailure)
                }
            }
        }
    }

    fun sendRequest(
        msg: JSONObject,
        idField: String = "cid",
        timeoutMs: Long = 1500L,
        onResult: (JSONObject?) -> Unit
    ): Boolean {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            val expectedPort = activePort ?: run {
                mainHandler.post { onResult(null) }
                return false
            }
            mainHandler.post {
                if (activePort !== expectedPort) {
                    onResult(null)
                } else {
                    sendRequestOnUi(expectedPort, msg, idField, timeoutMs, onResult)
                }
            }
            return true
        }
        val port = activePort ?: run {
            onResult(null)
            return false
        }
        return sendRequestOnUi(port, msg, idField, timeoutMs, onResult)
    }

    private fun sendRequestOnUi(
        port: WebExtension.Port,
        msg: JSONObject,
        idField: String,
        timeoutMs: Long,
        onResult: (JSONObject?) -> Unit
    ): Boolean {
        if (pending.size >= MAX_PENDING_REQS) {
            runCatching { onResult(null) }
            return false
        }
        val gen = portGen
        val id = "$gen:${reqSeq.incrementAndGet()}"
        msg.put(idField, id)
        val timeout = Runnable {
            val req = pending.remove(id)
            if (req != null) runCatching { req.onResult(null) }
        }
        pending[id] = PendingReq(timeout, onResult)
        mainHandler.postDelayed(timeout, timeoutMs)
        val sent = try {
            port.postMessage(msg)
            true
        } catch (t: Throwable) {
            logPostFailure(t)
            false
        }
        if (!sent) {
            val req = pending.remove(id)
            if (req != null) {
                mainHandler.removeCallbacks(req.timeoutRunnable)
                runCatching { req.onResult(null) }
            }
        }
        return sent
    }

    fun disconnect() {
        val port = synchronized(portLock) {
            val cur = activePort
            activePort = null
            portGen++
            cur
        }
        failAllPending()
        if (port != null) {
            if (Looper.myLooper() == Looper.getMainLooper()) {
                runCatching { port.setDelegate(null) }
                runCatching { port.disconnect() }
            } else {
                mainHandler.post {
                    runCatching { port.setDelegate(null) }
                    runCatching { port.disconnect() }
                }
            }
        }
    }

    private fun failAllPending() {
        val isMain = Looper.myLooper() == Looper.getMainLooper()
        val keys = pending.keys().toList()
        for (k in keys) {
            val req = pending.remove(k) ?: continue
            mainHandler.removeCallbacks(req.timeoutRunnable)
            if (isMain) {
                runCatching { req.onResult(null) }
            } else {
                mainHandler.post { runCatching { req.onResult(null) } }
            }
        }
    }

    private fun logPostFailure(t: Throwable) {
        val now = SystemClock.elapsedRealtime()
        val prev = lastPostErrLogAt.get()
        if ((prev == 0L || now - prev >= POST_ERR_LOG_INTERVAL_MS) &&
            lastPostErrLogAt.compareAndSet(prev, now)
        ) {
            Log.w(TAG, "postMessage failed", t)
        }
    }

    companion object {
        private const val TAG = "MATPort"
        private const val POST_ERR_LOG_INTERVAL_MS = 2000L
        private const val MAX_PENDING_REQS = 256
        private const val MAX_CORRELATION_ID_LEN = 64

        /**
         * GeckoBundle.fromJSONValue crashes with IllegalArgumentException on mixed Int/Double
         * or 2D nested JSONArrays. Always pack numeric coordinates into a flat 1D JSONArray
         * of strictly finite Double values.
         */
        fun putSafeDouble(arr: JSONArray, v: Double) {
            val safe = if (v.isFinite()) Math.round(v * 100.0) / 100.0 else 0.0
            arr.put(safe)
        }
    }
}
