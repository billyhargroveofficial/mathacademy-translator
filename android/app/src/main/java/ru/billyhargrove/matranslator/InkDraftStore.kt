package ru.billyhargrove.matranslator

import android.content.Context
import android.util.Log
import android.util.LruCache
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicLong

/**
 * Lightweight LRU disk + RAM draft store for stylus ink strokes per page key.
 *
 * Wave 1 Hardening:
 * - Zero main-thread mkdirs() — directory creation & existing filename index run on ioExec.
 * - Zero disk I/O on clean pages (knownFiles check returns "" immediately on RAM miss).
 * - Static hex encoding (zero String.format allocations) + atomic rename only + 2 MB cap.
 */
class InkDraftStore(context: Context) {

    private val dir = File(context.applicationContext.filesDir, "ink_drafts")
    private val ram = object : LruCache<String, String>(MAX_RAM_BYTES) {
        override fun sizeOf(key: String, value: String): Int = (value.length * 2).coerceAtLeast(1)
    }
    private val lock = Any()
    private val pendingWrites = HashMap<String, Pair<Long, String>>()
    private val keyGen = AtomicLong(0L)
    private val perKeyGen = LruCache<String, Long>(256)
    private val knownFiles = ConcurrentHashMap.newKeySet<String>()
    private val lastAccessMs = ConcurrentHashMap<String, Long>()
    private val sha1 = ThreadLocal.withInitial { MessageDigest.getInstance("SHA-1") }
    private val writeGen = AtomicLong(0L)
    @Volatile private var indexReady = false

    private val ioExec = Executors.newSingleThreadExecutor { r ->
        Thread(r, "mat-ink-drafts").apply { isDaemon = true }
    }

    init {
        try {
            ioExec.execute {
                try {
                    if (!dir.isDirectory) dir.mkdirs()
                    dir.listFiles()?.forEach { f ->
                        if (f.isFile) {
                            if (f.name.endsWith(".tmp")) runCatching { f.delete() }
                            else if (f.name.endsWith(".json")) knownFiles.add(f.name)
                        }
                    }
                } catch (_: Throwable) {
                } finally {
                    indexReady = true
                }
            }
        } catch (_: RejectedExecutionException) {
            indexReady = true
        }
    }

    private fun fileName(pageKey: String): String {
        val md = sha1.get()!!
        md.reset()
        val d = md.digest(pageKey.toByteArray(Charsets.UTF_8))
        val chars = CharArray(d.size * 2 + 5)
        for (i in d.indices) {
            val v = d[i].toInt() and 0xFF
            chars[i * 2] = HEX[v ushr 4]
            chars[i * 2 + 1] = HEX[v and 0x0F]
        }
        chars[d.size * 2] = '.'
        chars[d.size * 2 + 1] = 'j'
        chars[d.size * 2 + 2] = 's'
        chars[d.size * 2 + 3] = 'o'
        chars[d.size * 2 + 4] = 'n'
        return String(chars)
    }

    /** Non-blocking RAM/index fast-path for UI-thread boot replies. Returns null if disk read is required. */
    fun peekFast(pageKey: String): String? {
        if (pageKey.isBlank()) return ""
        val fn = fileName(pageKey)
        synchronized(lock) {
            pendingWrites[fn]?.let {
                if (it.second.isNotEmpty()) lastAccessMs[fn] = System.currentTimeMillis()
                return it.second
            }
            ram.get(fn)?.let {
                lastAccessMs[fn] = System.currentTimeMillis()
                return it
            }
            if (indexReady && !knownFiles.contains(fn)) return ""
        }
        return null
    }

    fun load(pageKey: String): String {
        if (pageKey.isBlank()) return ""
        val fn = fileName(pageKey)
        val fnGenBefore: Long
        val globalGenBefore: Long
        synchronized(lock) {
            pendingWrites[fn]?.let {
                if (it.second.isNotEmpty()) lastAccessMs[fn] = System.currentTimeMillis()
                return it.second
            }
            ram.get(fn)?.let {
                lastAccessMs[fn] = System.currentTimeMillis()
                return it
            }
            if (indexReady && !knownFiles.contains(fn)) return ""
            fnGenBefore = perKeyGen.get(fn) ?: 0L
            globalGenBefore = keyGen.get()
        }
        val f = File(dir, fn)
        if (!f.isFile || f.length() > MAX_ITEM_BYTES) return ""
        return try {
            val s = f.readText(Charsets.UTF_8)
            val result = synchronized(lock) {
                val pending = pendingWrites[fn]
                val res = if (pending != null) {
                    pending.second
                } else {
                    val cached = ram.get(fn)
                    if (cached != null) {
                        cached
                    } else {
                        val fnGenAfter = perKeyGen.get(fn) ?: 0L
                        val invalidated = fnGenAfter != fnGenBefore ||
                            (fnGenBefore == 0L && keyGen.get() != globalGenBefore && indexReady && !knownFiles.contains(fn))
                        if (invalidated) {
                            ""
                        } else {
                            if (pendingWrites.size <= 2) {
                                ram.put(fn, s)
                            }
                            s
                        }
                    }
                }
                if (res.isNotEmpty()) {
                    lastAccessMs[fn] = System.currentTimeMillis()
                }
                res
            }
            if (result === s) {
                val now = System.currentTimeMillis()
                val staleMtime = runCatching { now - f.lastModified() > MTIME_TOUCH_INTERVAL_MS }.getOrDefault(false)
                if (staleMtime || !knownFiles.contains(fn)) {
                    try {
                        ioExec.execute {
                            runCatching {
                                if (f.isFile) {
                                    if (now - f.lastModified() > MTIME_TOUCH_INTERVAL_MS) {
                                        f.setLastModified(now)
                                    }
                                    knownFiles.add(fn)
                                }
                            }
                        }
                    } catch (_: RejectedExecutionException) {
                    }
                }
            }
            result
        } catch (_: Throwable) {
            ""
        }
    }

    fun save(pageKey: String, json: String) {
        if (pageKey.isBlank()) return
        val fn = fileName(pageKey)
        val empty = json.isBlank() || json == "[]"
        if (!empty) {
            if (json.length > MAX_ITEM_BYTES) {
                val utf8ByteLen = if (json.length <= MAX_ITEM_BYTES * 4) utf8ByteLength(json) else json.length
                Log.w("MATInkDraft", "Draft exceeds 2MB cap ($utf8ByteLen B) for fn=$fn")
                return
            }
            if (json.length > MAX_ITEM_BYTES / 3) {
                val utf8ByteLen = utf8ByteLength(json)
                if (utf8ByteLen > MAX_ITEM_BYTES) {
                    Log.w("MATInkDraft", "Draft exceeds 2MB cap ($utf8ByteLen B) for fn=$fn")
                    return
                }
            }
        }
        val seq: Long
        synchronized(lock) {
            seq = writeGen.incrementAndGet()
            perKeyGen.put(fn, keyGen.incrementAndGet())
            if (empty) {
                ram.remove(fn)
                lastAccessMs.remove(fn)
                pendingWrites[fn] = seq to ""
            } else {
                lastAccessMs[fn] = System.currentTimeMillis()
                pendingWrites[fn] = seq to json
                if (pendingWrites.size > 2) {
                    ram.evictAll()
                } else {
                    ram.put(fn, json)
                }
            }
            if (pendingWrites.size > 2) {
                ram.evictAll()
            }
            while (pendingWrites.size > MAX_PENDING_WRITES) {
                val oldestKey = pendingWrites.entries
                    .filter { it.key != fn }
                    .minByOrNull { it.value.first }
                    ?.key ?: break
                pendingWrites.remove(oldestKey)
            }
        }
        try {
            ioExec.execute {
                val superseded = synchronized(lock) { pendingWrites[fn]?.first != seq }
                if (superseded) return@execute
                try {
                    if (!dir.isDirectory) dir.mkdirs()
                    val f = File(dir, fn)
                    if (empty) {
                        runCatching { f.delete() }
                        knownFiles.remove(fn)
                    } else {
                        val tmp = File(dir, "$fn.tmp")
                        tmp.writeText(json, Charsets.UTF_8)
                        if (!tmp.renameTo(f)) {
                            runCatching { tmp.delete() }
                        } else {
                            knownFiles.add(fn)
                            pruneIfNeeded(protectedFn = fn)
                        }
                    }
                } catch (_: Throwable) {
                } finally {
                    synchronized(lock) {
                        if (pendingWrites[fn]?.first == seq) pendingWrites.remove(fn)
                    }
                }
            }
        } catch (_: RejectedExecutionException) {
            synchronized(lock) {
                if (pendingWrites[fn]?.first == seq) pendingWrites.remove(fn)
            }
        }
    }

    fun trimMemory() {
        synchronized(lock) {
            ram.evictAll()
        }
    }

    private fun utf8ByteLength(s: String): Int {
        var bytes = 0
        var i = 0
        val n = s.length
        while (i < n) {
            val c = s[i].code
            when {
                c < 0x80 -> bytes += 1
                c < 0x800 -> bytes += 2
                c in 0xD800..0xDBFF && i + 1 < n && s[i + 1].code in 0xDC00..0xDFFF -> {
                    bytes += 4
                    i++
                }
                c in 0xD800..0xDFFF -> bytes += 1
                else -> bytes += 3
            }
            i++
        }
        return bytes
    }

    private fun pruneIfNeeded(protectedFn: String?) {
        val files = dir.listFiles()?.filter { it.isFile && it.name.endsWith(".json") } ?: return
        if (files.size <= MAX_PAGES) return
        val activePending = synchronized(lock) { HashSet(pendingWrites.keys) }
        files.filter { it.name != protectedFn && it.name !in activePending }
            .sortedBy { f -> maxOf(f.lastModified(), lastAccessMs[f.name] ?: 0L) }
            .take((files.size - MAX_PAGES).coerceAtLeast(0))
            .forEach { f ->
                val shouldDelete = synchronized(lock) {
                    if (pendingWrites.containsKey(f.name)) {
                        false
                    } else {
                        perKeyGen.put(f.name, keyGen.incrementAndGet())
                        ram.remove(f.name)
                        lastAccessMs.remove(f.name)
                        knownFiles.remove(f.name)
                        true
                    }
                }
                if (shouldDelete) runCatching { f.delete() }
            }
    }

    companion object {
        private const val MAX_PAGES = 40
        private const val MAX_ITEM_BYTES = 2 * 1024 * 1024
        private const val MAX_RAM_BYTES = 8 * 1024 * 1024
        private const val MAX_PENDING_WRITES = 16
        private const val MTIME_TOUCH_INTERVAL_MS = 300_000L
        private val HEX = "0123456789abcdef".toCharArray()
    }
}
