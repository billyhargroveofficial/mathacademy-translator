package ru.billyhargrove.matranslator

import android.net.InetAddresses
import android.os.Build
import android.os.SystemClock
import okhttp3.Dns
import java.net.Inet4Address
import java.net.InetAddress
import java.net.UnknownHostException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * LTE/WebRTC-resilient single-flight DNS cache:
 * - IPv4-only preference when IPv4 records exist (eliminates IPv6 blackholes over IPv4 WebRTC VPN,
 *   while preserving IPv6-only NAT64 carriers).
 * - Single-flight CompletableFuture dedup so concurrent lookups share one getaddrinfo() call and
 *   late results (>timeout) still warm the cache instead of being discarded.
 * - Elastic bounded thread pool (2..24) so uninterruptible bionic getaddrinfo() during 3-5s blackouts
 *   never starves subsequent lookups.
 * - Monotonic SystemClock.elapsedRealtime() TTLs (immune to LTE NITZ clock jumps).
 */
class CachingDns : Dns {

    private data class Entry(
        val addresses: List<InetAddress>,
        val fetchedAtMs: Long,
        @Volatile var staleForced: Boolean = false,
        val gen: Long = 0L
    )

    private data class InFlight(
        val fut: CompletableFuture<List<InetAddress>>,
        val startedAtMs: Long
    )

    private val cache = ConcurrentHashMap<String, Entry>()
    private val inFlight = ConcurrentHashMap<String, InFlight>()
    private val activeProbesByHost = ConcurrentHashMap<String, AtomicInteger>()
    private val activeTotalProbesByHost = ConcurrentHashMap<String, AtomicInteger>()
    private val netGen = AtomicLong(0L)

    private val lookupExec = ThreadPoolExecutor(
        2,
        24,
        30L,
        TimeUnit.SECONDS,
        SynchronousQueue()
    ) { r ->
        Thread(r, "mat-dns").apply { isDaemon = true }
    }.apply {
        allowCoreThreadTimeOut(true)
    }

    override fun lookup(hostname: String): List<InetAddress> {
        val host = hostname.lowercase().trim()
        if (host.isEmpty()) throw UnknownHostException("Empty host")
        if (host == "127.0.0.1" || host == "localhost") {
            return listOf(InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)))
        }
        parseNumericLiteral(host)?.let { return listOf(it) }

        val now = SystemClock.elapsedRealtime()
        val cached = cache[host]
        if (cached != null) {
            val age = now - cached.fetchedAtMs
            if (age < MAX_STALE_MS) {
                if (cached.staleForced) {
                    return try {
                        awaitSingleFlight(host, STALE_FORCED_LOOKUP_TIMEOUT_MS)
                    } catch (ie: InterruptedException) {
                        Thread.currentThread().interrupt()
                        throw UnknownHostException("DNS interrupted for $host")
                    } catch (e: Throwable) {
                        if (isSafeCrossNetworkFallback(cached.addresses)) {
                            cached.addresses
                        } else if (e is UnknownHostException) {
                            throw e
                        } else {
                            throw UnknownHostException("DNS lookup failed for $host: ${e.message}").apply { initCause(e) }
                        }
                    }
                }
                if (age < FRESH_MS) {
                    if (age >= SWR_MS) startSingleFlight(host)
                    return cached.addresses
                }
                if (age < STALE_SYNC_MS) {
                    startSingleFlight(host)
                    return cached.addresses
                }
                return try {
                    awaitSingleFlight(host, STALE_LOOKUP_TIMEOUT_MS)
                } catch (ie: InterruptedException) {
                    Thread.currentThread().interrupt()
                    throw UnknownHostException("DNS interrupted for $host")
                } catch (e: Throwable) {
                    if (!cached.staleForced || isSafeCrossNetworkFallback(cached.addresses)) {
                        cached.addresses
                    } else if (e is UnknownHostException) {
                        throw e
                    } else {
                        throw UnknownHostException("DNS lookup failed for $host: ${e.message}").apply { initCause(e) }
                    }
                }
            }
        }

        return try {
            awaitSingleFlight(host, COLD_LOOKUP_TIMEOUT_MS)
        } catch (ie: InterruptedException) {
            Thread.currentThread().interrupt()
            throw UnknownHostException("DNS interrupted for $host")
        } catch (e: Throwable) {
            if (e is UnknownHostException) {
                throw e
            } else {
                throw UnknownHostException("DNS lookup failed for $host: ${e.message}").apply { initCause(e) }
            }
        }
    }

    fun onNetworkChanged() {
        netGen.incrementAndGet()
        inFlight.clear()
        for (entry in cache.values) {
            entry.staleForced = true
        }
    }

    fun prewarm(hosts: Collection<String>) {
        for (h in hosts) {
            val clean = h.lowercase().trim()
            if (clean.isNotEmpty()) startSingleFlight(clean)
        }
    }

    private fun tryAcquireProbe(
        map: ConcurrentHashMap<String, AtomicInteger>,
        key: String,
        cap: Int
    ): Boolean {
        var acquired = false
        map.compute(key) { _, cur ->
            val count = cur?.get() ?: 0
            if (count >= cap) {
                cur
            } else {
                acquired = true
                if (cur == null) AtomicInteger(1) else cur.apply { incrementAndGet() }
            }
        }
        return acquired
    }

    private fun releaseProbe(
        map: ConcurrentHashMap<String, AtomicInteger>,
        key: String
    ) {
        map.computeIfPresent(key) { _, cur ->
            if (cur.decrementAndGet() <= 0) null else cur
        }
    }

    private fun startSingleFlight(host: String): Pair<String, InFlight> {
        val startGen = netGen.get()
        val flightKey = "$startGen:$host"
        inFlight[flightKey]?.let { return flightKey to it }
        val entry = InFlight(CompletableFuture(), SystemClock.elapsedRealtime())
        val existing = inFlight.putIfAbsent(flightKey, entry)
        if (existing != null) return flightKey to existing

        if (!tryAcquireProbe(activeProbesByHost, flightKey, MAX_CONCURRENT_PROBES_PER_HOST)) {
            inFlight.remove(flightKey, entry)
            entry.fut.completeExceptionally(UnknownHostException("DNS probe cap reached for $host"))
            return flightKey to entry
        }
        if (!tryAcquireProbe(activeTotalProbesByHost, host, MAX_TOTAL_PROBES_PER_HOST)) {
            releaseProbe(activeProbesByHost, flightKey)
            inFlight.remove(flightKey, entry)
            entry.fut.completeExceptionally(UnknownHostException("DNS total probe cap reached for $host"))
            return flightKey to entry
        }

        try {
            lookupExec.execute {
                try {
                    val addrs = preferIpv4(Dns.SYSTEM.lookup(host))
                    if (addrs.isEmpty()) {
                        entry.fut.completeExceptionally(UnknownHostException("Empty DNS result for $host"))
                    } else {
                        val fetchedAt = SystemClock.elapsedRealtime()
                        var stored: Entry? = null
                        cache.compute(host) { _, cur ->
                            if (cur != null && startGen < cur.gen) {
                                cur
                            } else {
                                val next = Entry(
                                    addresses = addrs,
                                    fetchedAtMs = fetchedAt,
                                    staleForced = netGen.get() != startGen,
                                    gen = startGen
                                )
                                stored = next
                                next
                            }
                        }
                        if (stored != null && netGen.get() != startGen) {
                            stored!!.staleForced = true
                        }
                        entry.fut.complete(addrs)
                    }
                } catch (t: Throwable) {
                    entry.fut.completeExceptionally(t)
                } finally {
                    releaseProbe(activeProbesByHost, flightKey)
                    releaseProbe(activeTotalProbesByHost, host)
                    inFlight.remove(flightKey, entry)
                }
            }
        } catch (ree: RejectedExecutionException) {
            releaseProbe(activeProbesByHost, flightKey)
            releaseProbe(activeTotalProbesByHost, host)
            inFlight.remove(flightKey, entry)
            entry.fut.completeExceptionally(
                UnknownHostException("DNS pool saturated for $host").apply { initCause(ree) }
            )
        } catch (t: Throwable) {
            releaseProbe(activeProbesByHost, flightKey)
            releaseProbe(activeTotalProbesByHost, host)
            inFlight.remove(flightKey, entry)
            entry.fut.completeExceptionally(t)
        }
        return flightKey to entry
    }

    private fun awaitSingleFlight(host: String, timeoutMs: Long): List<InetAddress> {
        val (flightKey, entry) = startSingleFlight(host)
        return try {
            entry.fut.get(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            // Keep healthy 1.5s-3.5s LTE lookups alive in inFlight; only evict truly wedged lookups (>= 5s or cold timeout)
            val elapsed = SystemClock.elapsedRealtime() - entry.startedAtMs
            if (timeoutMs >= COLD_LOOKUP_TIMEOUT_MS || elapsed >= 5_000L) {
                inFlight.remove(flightKey, entry)
            }
            throw UnknownHostException("DNS timeout (${timeoutMs}ms) for $host")
        } catch (ee: ExecutionException) {
            throw ee.cause ?: ee
        }
    }

    private fun preferIpv4(list: List<InetAddress>): List<InetAddress> {
        if (list.isEmpty()) return list
        val v4 = ArrayList<InetAddress>(list.size)
        for (a in list) {
            if (a is Inet4Address) v4.add(a)
        }
        // On dual-stack LTE + IPv4 WebRTC VPN, dropping IPv6 avoids 10-16s blackhole connect stalls,
        // while still falling back to IPv6 on IPv6-only NAT64 carriers (v4.isEmpty()).
        return if (v4.isNotEmpty()) v4 else list
    }

    private fun isSafeCrossNetworkFallback(addrs: List<InetAddress>): Boolean {
        if (addrs.isEmpty()) return false
        for (a in addrs) {
            if (a.isAnyLocalAddress || a.isLoopbackAddress || a.isLinkLocalAddress ||
                a.isSiteLocalAddress || a.isMulticastAddress
            ) {
                return false
            }
            val b = a.address
            if (b.size == 4) {
                val b0 = b[0].toInt() and 0xFF
                val b1 = b[1].toInt() and 0xFF
                // RFC 1918 private networks
                if (b0 == 10 || (b0 == 172 && b1 in 16..31) || (b0 == 192 && b1 == 168)) return false
                // Benchmark / VPN FakeIP (198.18.0.0/15)
                if (b0 == 198 && (b1 and 0xFE) == 18) return false
                // CGNAT (100.64.0.0/10)
                if (b0 == 100 && (b1 and 0xC0) == 64) return false
            } else {
                // Reject IPv6 (and any non-IPv4) on cross-network stale fallback so switching from
                // IPv6 cellular to an IPv4-only WebRTC VPN never reuses stale global IPv6 blackholes.
                // Fresh lookups on IPv6-only NAT64 carriers still succeed via preferIpv4().
                return false
            }
        }
        return true
    }

    private fun parseNumericLiteral(host: String): InetAddress? {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                if (InetAddresses.isNumericAddress(host)) InetAddresses.parseNumericAddress(host) else null
            } else {
                parseIpv4Literal(host)
            }
        } catch (_: Throwable) {
            null
        }
    }

    private fun parseIpv4Literal(host: String): InetAddress? {
        if (!IPV4_LITERAL_REGEX.matches(host)) return null
        val parts = host.split('.')
        if (parts.size != 4) return null
        val bytes = ByteArray(4)
        for (i in 0 until 4) {
            val octet = parts[i].toIntOrNull() ?: return null
            if (octet !in 0..255) return null
            bytes[i] = octet.toByte()
        }
        return InetAddress.getByAddress(bytes)
    }

    companion object {
        private const val MAX_CONCURRENT_PROBES_PER_HOST = 4
        private const val MAX_TOTAL_PROBES_PER_HOST = 12
        private const val SWR_MS = 15L * 60L * 1000L
        private const val FRESH_MS = 20L * 60L * 1000L
        private const val STALE_SYNC_MS = 30L * 60L * 1000L
        private const val MAX_STALE_MS = 24L * 60L * 60L * 1000L
        private const val STALE_LOOKUP_TIMEOUT_MS = 1500L
        private const val STALE_FORCED_LOOKUP_TIMEOUT_MS = 3000L
        private const val COLD_LOOKUP_TIMEOUT_MS = 6500L
        private val IPV4_LITERAL_REGEX = Regex("""^\d{1,3}(?:\.\d{1,3}){3}$""")
    }
}
