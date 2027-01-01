package ru.billyhargrove.matranslator

import okhttp3.Dns
import java.net.Inet4Address
import java.net.InetAddress
import java.net.UnknownHostException
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * LTE/WebRTC-resilient DNS cache:
 * - IPv4-first ordering (avoids IPv6 blackholes over 4G + VPN tunnels).
 * - Fresh 20m, background SWR refresh after 15m, stale fallback up to 6h.
 * - Bounded lookup timeout (1.5s when stale exists, 4s cold) so hung system resolver never stalls OkHttp.
 */
class CachingDns : Dns {

    private data class Entry(
        val addresses: List<InetAddress>,
        val fetchedAtMs: Long,
        @Volatile var staleForced: Boolean = false
    )

    private val cache = ConcurrentHashMap<String, Entry>()
    private val refreshing = ConcurrentHashMap.newKeySet<String>()
    private val lookupExec = Executors.newFixedThreadPool(4) { r ->
        Thread(r, "mat-dns").apply { isDaemon = true }
    }

    override fun lookup(hostname: String): List<InetAddress> {
        val host = hostname.lowercase().trim()
        if (host.isEmpty()) throw UnknownHostException("Empty host")
        if (host == "127.0.0.1" || host == "localhost") {
            return listOf(InetAddress.getLoopbackAddress())
        }

        val now = System.currentTimeMillis()
        val cached = cache[host]
        if (cached != null) {
            val age = now - cached.fetchedAtMs
            if (!cached.staleForced && age < FRESH_MS) {
                if (age >= SWR_MS) triggerBackgroundRefresh(host)
                return cached.addresses
            }
            if (age < MAX_STALE_MS) {
                // Return stale immediately if forced or refresh asynchronously; try quick bounded lookup only if >30m old
                if (cached.staleForced || age < STALE_SYNC_MS) {
                    triggerBackgroundRefresh(host)
                    return cached.addresses
                }
                return try {
                    resolveWithTimeout(host, STALE_LOOKUP_TIMEOUT_MS)
                } catch (_: Throwable) {
                    triggerBackgroundRefresh(host)
                    cached.addresses
                }
            }
        }

        return try {
            resolveWithTimeout(host, COLD_LOOKUP_TIMEOUT_MS)
        } catch (e: Throwable) {
            if (cached != null) {
                cached.addresses
            } else if (e is UnknownHostException) {
                throw e
            } else {
                throw UnknownHostException("DNS lookup failed for $host: ${e.message}").apply { initCause(e) }
            }
        }
    }

    fun onNetworkChanged() {
        for (entry in cache.values) {
            entry.staleForced = true
        }
    }

    fun prewarm(hosts: Collection<String>) {
        for (h in hosts) {
            triggerBackgroundRefresh(h.lowercase().trim())
        }
    }

    private fun triggerBackgroundRefresh(host: String) {
        if (host.isEmpty() || !refreshing.add(host)) return
        try {
            lookupExec.execute {
                try {
                    val addrs = sortIpv4First(Dns.SYSTEM.lookup(host))
                    if (addrs.isNotEmpty()) {
                        cache[host] = Entry(addrs, System.currentTimeMillis(), staleForced = false)
                    }
                } catch (_: Throwable) {
                } finally {
                    refreshing.remove(host)
                }
            }
        } catch (_: Throwable) {
            refreshing.remove(host)
        }
    }

    private fun resolveWithTimeout(host: String, timeoutMs: Long): List<InetAddress> {
        val fut = lookupExec.submit(Callable {
            sortIpv4First(Dns.SYSTEM.lookup(host))
        })
        val addrs = try {
            fut.get(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (te: TimeoutException) {
            fut.cancel(true)
            throw UnknownHostException("DNS timeout (${timeoutMs}ms) for $host")
        }
        if (addrs.isEmpty()) throw UnknownHostException("Empty DNS result for $host")
        cache[host] = Entry(addrs, System.currentTimeMillis(), staleForced = false)
        return addrs
    }

    private fun sortIpv4First(list: List<InetAddress>): List<InetAddress> {
        if (list.size <= 1) return list
        val v4 = ArrayList<InetAddress>(list.size)
        val other = ArrayList<InetAddress>(2)
        for (a in list) {
            if (a is Inet4Address) v4.add(a) else other.add(a)
        }
        return if (v4.isEmpty()) other else v4 + other
    }

    companion object {
        private const val SWR_MS = 15L * 60L * 1000L
        private const val FRESH_MS = 20L * 60L * 1000L
        private const val STALE_SYNC_MS = 30L * 60L * 1000L
        private const val MAX_STALE_MS = 6L * 60L * 60L * 1000L
        private const val STALE_LOOKUP_TIMEOUT_MS = 1500L
        private const val COLD_LOOKUP_TIMEOUT_MS = 4000L
    }
}
