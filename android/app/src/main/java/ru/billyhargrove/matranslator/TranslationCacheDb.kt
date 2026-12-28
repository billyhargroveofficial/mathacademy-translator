package ru.billyhargrove.matranslator

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.util.LruCache
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

class TranslationCacheDb(context: Context) :
    SQLiteOpenHelper(context.applicationContext, "mat_cache.db", null, 1) {

    // ~4096 hot fragments in RAM (<2 MB) -> <0.1 ms lookups without touching SQLite
    private val lru = LruCache<String, String>(4096)
    private val lruLock = Any()

    // Bumped ONLY on full clear() — prevents dropping unrelated write batches during targeted invalidation
    private val clearEpoch = AtomicLong(0L)
    // Bumped on clear() or removeBatch() — prevents stale SQLite reads from returning/resurrecting deleted rows
    private val invalidateEpoch = AtomicLong(0L)
    // Keys with a queued DELETE on writeExecutor (ref-counted under lruLock) so SQLite fallback never resurrects them
    private val pendingDeletes = HashMap<String, Int>()
    // In-flight full clear() count under lruLock so SQLite reads never resurrect cleared rows before DELETE commits
    private var pendingClears = 0

    @Volatile
    private var closed = false

    private val writeExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "mat-cache-writer").apply { isDaemon = true }
    }

    init {
        setWriteAheadLoggingEnabled(true)
    }

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.enableWriteAheadLogging()
        db.rawQuery("PRAGMA synchronous = NORMAL", null).use { it.moveToFirst() }
        db.rawQuery("PRAGMA temp_store = MEMORY", null).use { it.moveToFirst() }
        db.rawQuery("PRAGMA cache_size = -4000", null).use { it.moveToFirst() }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS cache (
                k TEXT PRIMARY KEY,
                v TEXT NOT NULL,
                ts INTEGER NOT NULL
            )
            """.trimIndent()
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    fun warmUp(limit: Int = 2000) {
        if (closed) return
        val invEp = invalidateEpoch.get()
        try {
            readableDatabase.rawQuery(
                "SELECT k, v FROM cache ORDER BY rowid DESC LIMIT ?",
                arrayOf(limit.toString())
            ).use { c ->
                while (c.moveToNext()) {
                    if (invalidateEpoch.get() != invEp || closed) return
                    val k = c.getString(0)
                    val v = c.getString(1)
                    synchronized(lruLock) {
                        if (pendingClears > 0) return
                        if (invalidateEpoch.get() == invEp && !pendingDeletes.containsKey(k) && lru.get(k) == null) {
                            lru.put(k, v)
                        }
                    }
                }
            }
        } catch (_: Throwable) {
        }
    }

    fun getMemBatch(keys: List<String>): Map<String, String> {
        if (keys.isEmpty() || closed) return emptyMap()
        val result = HashMap<String, String>(keys.size)
        synchronized(lruLock) {
            for (k in keys) {
                lru.get(k)?.let { result[k] = it }
            }
        }
        return result
    }

    fun getBatch(keys: List<String>): Map<String, String> {
        if (keys.isEmpty() || closed) return emptyMap()
        val invEp = invalidateEpoch.get()
        val result = HashMap<String, String>(keys.size)
        var missing: LinkedHashSet<String>? = null
        synchronized(lruLock) {
            for (k in keys) {
                // Check LRU first so fresh putBatchAsync(k->v2) after removeBatch(k) hits immediately
                val hit = lru.get(k)
                if (hit != null) {
                    result[k] = hit
                } else if (pendingClears == 0 && !pendingDeletes.containsKey(k)) {
                    if (missing == null) missing = LinkedHashSet()
                    missing.add(k)
                }
            }
        }
        if (missing == null || missing.isEmpty()) return result

        try {
            val db = readableDatabase
            missing.toList().chunked(400).forEach { chunk ->
                val placeholders = Array(chunk.size) { "?" }.joinToString(",")
                db.rawQuery(
                    "SELECT k, v FROM cache WHERE k IN ($placeholders)",
                    chunk.toTypedArray()
                ).use { c ->
                    while (c.moveToNext()) {
                        val k = c.getString(0)
                        val v = c.getString(1)
                        var skip = false
                        synchronized(lruLock) {
                            if (pendingClears > 0 || pendingDeletes.containsKey(k) || invalidateEpoch.get() != invEp) {
                                skip = true
                            } else if (lru.get(k) == null) {
                                lru.put(k, v)
                            }
                        }
                        if (!skip) result[k] = v
                    }
                }
            }
        } catch (_: Throwable) {
        }
        return result
    }

    fun currentClearEpoch(): Long = clearEpoch.get()

    fun putBatchAsync(entries: Map<String, String>, expectedClearEpoch: Long = clearEpoch.get()) {
        if (entries.isEmpty() || closed || writeExecutor.isShutdown) return
        val snapshot = HashMap<String, String>(entries.size)
        // Serialize LRU update AND writeExecutor enqueue under lruLock to prevent LRU/SQLite order inversion
        synchronized(lruLock) {
            if (closed || writeExecutor.isShutdown || clearEpoch.get() != expectedClearEpoch) return
            val epoch = expectedClearEpoch
            for ((k, v) in entries) {
                lru.put(k, v)
                snapshot[k] = v
            }
            try {
                writeExecutor.execute {
                    if (closed || clearEpoch.get() != epoch) return@execute
                    writeBatchInternal(snapshot)
                }
            } catch (_: RejectedExecutionException) {
            }
        }
    }

    private fun writeBatchInternal(entries: Map<String, String>) {
        if (closed) return
        try {
            val db = writableDatabase
            val now = System.currentTimeMillis()
            db.beginTransactionNonExclusive()
            try {
                val stmt = db.compileStatement(
                    "INSERT OR REPLACE INTO cache(k, v, ts) VALUES (?, ?, ?)"
                )
                try {
                    for ((k, v) in entries) {
                        stmt.bindString(1, k)
                        stmt.bindString(2, v)
                        stmt.bindLong(3, now)
                        stmt.executeInsert()
                    }
                } finally {
                    stmt.close()
                }
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
        } catch (_: Throwable) {
        }
    }

    fun removeBatch(keys: List<String>) {
        if (keys.isEmpty() || closed || writeExecutor.isShutdown) return
        val distinct = keys.distinct()
        synchronized(lruLock) {
            if (closed || writeExecutor.isShutdown) return
            invalidateEpoch.incrementAndGet()
            for (k in distinct) {
                lru.remove(k)
                pendingDeletes[k] = (pendingDeletes[k] ?: 0) + 1
            }
            try {
                writeExecutor.execute {
                    try {
                        if (closed) return@execute
                        val db = writableDatabase
                        db.beginTransactionNonExclusive()
                        try {
                            distinct.chunked(400).forEach { chunk ->
                                val placeholders = Array(chunk.size) { "?" }.joinToString(",")
                                db.delete("cache", "k IN ($placeholders)", chunk.toTypedArray())
                            }
                            db.setTransactionSuccessful()
                        } finally {
                            db.endTransaction()
                        }
                    } catch (_: Throwable) {
                    } finally {
                        synchronized(lruLock) {
                            for (k in distinct) {
                                val rem = (pendingDeletes[k] ?: 1) - 1
                                if (rem <= 0) pendingDeletes.remove(k) else pendingDeletes[k] = rem
                            }
                        }
                    }
                }
            } catch (_: RejectedExecutionException) {
                for (k in distinct) {
                    val rem = (pendingDeletes[k] ?: 1) - 1
                    if (rem <= 0) pendingDeletes.remove(k) else pendingDeletes[k] = rem
                }
            }
        }
    }

    fun count(): Int {
        if (closed) return 0
        return try {
            readableDatabase.rawQuery("SELECT COUNT(*) FROM cache", null).use { c ->
                if (c.moveToFirst()) c.getInt(0) else 0
            }
        } catch (_: Throwable) {
            0
        }
    }

    fun clear() {
        if (closed || writeExecutor.isShutdown) return
        val fut: Future<*>? = synchronized(lruLock) {
            if (closed || writeExecutor.isShutdown) return
            clearEpoch.incrementAndGet()
            invalidateEpoch.incrementAndGet()
            lru.evictAll()
            pendingClears++
            try {
                writeExecutor.submit {
                    try {
                        if (closed) return@submit
                        writableDatabase.delete("cache", null, null)
                    } catch (_: Throwable) {
                    } finally {
                        synchronized(lruLock) {
                            pendingClears = (pendingClears - 1).coerceAtLeast(0)
                            invalidateEpoch.incrementAndGet()
                        }
                    }
                }
            } catch (_: RejectedExecutionException) {
                pendingClears = (pendingClears - 1).coerceAtLeast(0)
                null
            }
        }
        try {
            fut?.get(3, TimeUnit.SECONDS)
        } catch (_: Throwable) {
        }
    }

    fun shutdown() {
        closed = true
        try {
            writeExecutor.execute {
                try { close() } catch (_: Throwable) {}
            }
        } catch (_: RejectedExecutionException) {
        }
        writeExecutor.shutdown()
    }
}
