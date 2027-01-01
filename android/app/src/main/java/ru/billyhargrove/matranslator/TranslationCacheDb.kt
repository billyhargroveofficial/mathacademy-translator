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

/**
 * Translation cache v2 (SQLite WAL + 8192-entry RAM LRU).
 *
 * Fixes (v2.1.0 LTE audit):
 * - getBatch() and warmUp() guard against clearEpoch (not global invalidateEpoch) while checking
 *   per-key pendingDeletes under lruLock, so a single targeted invalidation never wipes warm-up or
 *   concurrent cache reads.
 * - Tracks hits & last_used with warmUp(6000) ordered by (hits >= 3) DESC, last_used DESC.
 * - Evicts cold rows above 30,000 entries to keep DB compact and queries sub-millisecond.
 */
class TranslationCacheDb(context: Context) :
    SQLiteOpenHelper(context.applicationContext, "mat_cache.db", null, 2) {

    private val lru = LruCache<String, String>(8192)
    private val lruLock = Any()

    private val clearEpoch = AtomicLong(0L)
    private val pendingDeletes = HashMap<String, Int>()
    private var pendingClears = 0
    private val pendingTouches = LinkedHashSet<String>()
    private var touchFlushScheduled = false
    private var writesSincePrune = 0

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
        db.rawQuery("PRAGMA cache_size = -6000", null).use { it.moveToFirst() }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS cache (
                k TEXT PRIMARY KEY,
                v TEXT NOT NULL,
                ts INTEGER NOT NULL,
                hits INTEGER NOT NULL DEFAULT 1,
                last_used INTEGER NOT NULL DEFAULT 0
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_cache_last_used ON cache(last_used)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) {
            runCatching { db.execSQL("ALTER TABLE cache ADD COLUMN hits INTEGER NOT NULL DEFAULT 1") }
            runCatching { db.execSQL("ALTER TABLE cache ADD COLUMN last_used INTEGER NOT NULL DEFAULT 0") }
            runCatching { db.execSQL("UPDATE cache SET last_used = ts WHERE last_used = 0") }
            runCatching { db.execSQL("CREATE INDEX IF NOT EXISTS idx_cache_last_used ON cache(last_used)") }
        }
    }

    fun warmUp(limit: Int = 6000) {
        if (closed) return
        val clrEp = clearEpoch.get()
        try {
            readableDatabase.rawQuery(
                "SELECT k, v FROM cache ORDER BY (hits >= 3) DESC, last_used DESC, rowid DESC LIMIT ?",
                arrayOf(limit.toString())
            ).use { c ->
                while (c.moveToNext()) {
                    if (clearEpoch.get() != clrEp || closed) return
                    val k = c.getString(0)
                    val v = c.getString(1)
                    synchronized(lruLock) {
                        if (pendingClears > 0 || clearEpoch.get() != clrEp) return
                        if (!pendingDeletes.containsKey(k) && lru.get(k) == null) {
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
        if (result.isNotEmpty()) scheduleTouch(result.keys)
        return result
    }

    fun getBatch(keys: List<String>): Map<String, String> {
        if (keys.isEmpty() || closed) return emptyMap()
        val clrEp = clearEpoch.get()
        val result = HashMap<String, String>(keys.size)
        var missing: LinkedHashSet<String>? = null
        synchronized(lruLock) {
            for (k in keys) {
                val hit = lru.get(k)
                if (hit != null) {
                    result[k] = hit
                } else if (pendingClears == 0 && !pendingDeletes.containsKey(k)) {
                    if (missing == null) missing = LinkedHashSet()
                    missing!!.add(k)
                }
            }
        }
        if (missing == null || missing!!.isEmpty()) {
            if (result.isNotEmpty()) scheduleTouch(result.keys)
            return result
        }

        val dbHits = ArrayList<String>()
        try {
            val db = readableDatabase
            missing!!.toList().chunked(400).forEach { chunk ->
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
                            if (pendingClears > 0 || pendingDeletes.containsKey(k) || clearEpoch.get() != clrEp) {
                                skip = true
                            } else if (lru.get(k) == null) {
                                lru.put(k, v)
                            }
                        }
                        if (!skip) {
                            result[k] = v
                            dbHits.add(k)
                        }
                    }
                }
            }
        } catch (_: Throwable) {
        }
        if (dbHits.isNotEmpty()) scheduleTouch(dbHits)
        return result
    }

    private fun scheduleTouch(keys: Collection<String>) {
        if (closed || writeExecutor.isShutdown || keys.isEmpty()) return
        synchronized(lruLock) {
            if (pendingTouches.size < 1000) {
                pendingTouches.addAll(keys)
            }
            if (touchFlushScheduled) return
            touchFlushScheduled = true
        }
        try {
            writeExecutor.execute {
                try {
                    Thread.sleep(250L)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    return@execute
                }
                val batch: List<String>
                synchronized(lruLock) {
                    touchFlushScheduled = false
                    if (closed || pendingTouches.isEmpty()) return@execute
                    batch = ArrayList(pendingTouches)
                    pendingTouches.clear()
                }
                try {
                    val db = writableDatabase
                    val now = System.currentTimeMillis()
                    db.beginTransactionNonExclusive()
                    try {
                        val stmt = db.compileStatement(
                            "UPDATE cache SET hits = hits + 1, last_used = ? WHERE k = ?"
                        )
                        try {
                            for (k in batch) {
                                stmt.bindLong(1, now)
                                stmt.bindString(2, k)
                                stmt.executeUpdateDelete()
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
        } catch (_: RejectedExecutionException) {
            synchronized(lruLock) { touchFlushScheduled = false }
        }
    }

    fun currentClearEpoch(): Long = clearEpoch.get()

    fun putBatchAsync(entries: Map<String, String>, expectedClearEpoch: Long = clearEpoch.get()) {
        if (entries.isEmpty() || closed || writeExecutor.isShutdown) return
        val snapshot = HashMap<String, String>(entries.size)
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
                    "INSERT OR REPLACE INTO cache(k, v, ts, hits, last_used) VALUES (?, ?, ?, COALESCE((SELECT hits FROM cache WHERE k = ?) + 1, 1), ?)"
                )
                try {
                    for ((k, v) in entries) {
                        stmt.bindString(1, k)
                        stmt.bindString(2, v)
                        stmt.bindLong(3, now)
                        stmt.bindString(4, k)
                        stmt.bindLong(5, now)
                        stmt.executeInsert()
                    }
                } finally {
                    stmt.close()
                }
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
            if (++writesSincePrune >= 50) {
                writesSincePrune = 0
                evictExcessRows(db)
            }
        } catch (_: Throwable) {
        }
    }

    private fun evictExcessRows(db: SQLiteDatabase) {
        try {
            var total = 0
            db.rawQuery("SELECT COUNT(*) FROM cache", null).use { c ->
                if (c.moveToFirst()) total = c.getInt(0)
            }
            if (total <= MAX_ROWS) return
            val drop = (total - TARGET_ROWS_AFTER_PRUNE).coerceAtLeast(1)
            db.execSQL(
                "DELETE FROM cache WHERE k IN (SELECT k FROM cache ORDER BY (hits >= 3) ASC, last_used ASC LIMIT ?)",
                arrayOf<Any>(drop)
            )
        } catch (_: Throwable) {
        }
    }

    fun removeBatch(keys: List<String>) {
        if (keys.isEmpty() || closed || writeExecutor.isShutdown) return
        val distinct = keys.distinct()
        synchronized(lruLock) {
            if (closed || writeExecutor.isShutdown) return
            for (k in distinct) {
                lru.remove(k)
                pendingTouches.remove(k)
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
            lru.evictAll()
            pendingTouches.clear()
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

    companion object {
        private const val MAX_ROWS = 30_000
        private const val TARGET_ROWS_AFTER_PRUNE = 25_000
    }
}
