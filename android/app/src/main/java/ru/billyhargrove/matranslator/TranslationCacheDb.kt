package ru.billyhargrove.matranslator

import android.content.Context
import android.database.sqlite.SQLiteCantOpenDatabaseException
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabaseCorruptException
import android.database.sqlite.SQLiteFullException
import android.database.sqlite.SQLiteOpenHelper
import android.os.Build
import android.os.SystemClock
import android.util.Log
import android.util.LruCache
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Translation cache v3 (SQLite WAL + char-weighted 4M-char / ~8MB RAM LRU).
 *
 * Wave 1 + Wave 2 Hardening:
 * - Expression index idx_cache_hot_lru ON cache((hits >= 3), last_used) eliminates 30k-row full table scans
 *   and temp B-tree sorts in both partitioned warmUp() and age-protected rowid-based eviction!
 * - Partitioned warmUp(6000) loads up to 2/3 hot + 1/3 recent cold rows oldest->newest, aborts immediately on
 *   trimMemory() via trimGen, and schedules a lazy post-warmup prune check.
 * - Non-blocking ScheduledExecutorService (5s flush) + 2-min per-key RAM touch debounce + onStop PASSIVE WAL checkpoint.
 * - Native API 30+ ON CONFLICT(k) DO UPDATE UPSERT (zero correlated subqueries).
 * - deleteGen + lastDeletedGen closes the ABA resurrection race between getBatch()/warmUp() and removeBatch().
 */
class TranslationCacheDb(context: Context) :
    SQLiteOpenHelper(context.applicationContext, DB_NAME, null, 3) {

    private val appContext = context.applicationContext
    private val recovering = AtomicBoolean(false)
    private val fullPrunePending = AtomicBoolean(false)
    @Volatile
    private var lastEmergencyPruneAtMs = 0L

    private val lru = object : LruCache<String, String>(MAX_LRU_CHARS) {
        override fun sizeOf(key: String, value: String): Int = key.length + value.length + 64
    }
    private val recentlyTouched = LruCache<String, Long>(4096)
    private var minEvictedDeleteGen = 0L
    private val lastDeletedGen = object : LruCache<String, Long>(2048) {
        override fun entryRemoved(evicted: Boolean, key: String?, oldValue: Long?, newValue: Long?) {
            if (evicted && oldValue != null && oldValue > minEvictedDeleteGen) {
                minEvictedDeleteGen = oldValue
            }
        }
    }
    private val lruLock = Any()

    private val clearEpoch = AtomicLong(0L)
    private val deleteGen = AtomicLong(0L)
    private val trimGen = AtomicLong(0L)
    private val lastErrorLogAtMs = AtomicLong(0L)
    private val warmedUp = AtomicBoolean(false)
    private val pendingDeletes = HashMap<String, Int>()
    private var pendingClears = 0
    private val pendingTouches = LinkedHashSet<String>()
    private var touchFlushScheduled = false
    @Volatile
    private var touchFlushFuture: ScheduledFuture<*>? = null
    private val checkpointPending = AtomicBoolean(false)
    @Volatile
    private var lastCheckpointAtMs = 0L
    private var writesSincePrune = 0

    @Volatile
    private var closed = false

    private val writeExecutor = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "mat-cache-writer").apply { isDaemon = true }
    }

    init {
        setWriteAheadLoggingEnabled(true)
    }

    private fun logDbError(op: String, e: Exception) {
        if (closed) return
        val now = SystemClock.elapsedRealtime()
        val prev = lastErrorLogAtMs.get()
        if (prev == 0L || now - prev >= 10_000L) {
            if (lastErrorLogAtMs.compareAndSet(prev, now)) {
                Log.w("MATCache", "DB $op failed", e)
            }
        }
    }

    private fun isCorruptionError(e: Throwable?): Boolean {
        var cur = e
        var depth = 0
        while (cur != null && depth++ < 4) {
            if (cur is SQLiteDatabaseCorruptException ||
                cur is SQLiteCantOpenDatabaseException ||
                cur.message?.contains("malformed", ignoreCase = true) == true
            ) {
                return true
            }
            cur = cur.cause
        }
        return false
    }

    private fun handleDbError(op: String, e: Exception) {
        logDbError(op, e)
        if (closed || writeExecutor.isShutdown) return
        if (isCorruptionError(e)) {
            scheduleCorruptRecovery(op)
        } else if (e is SQLiteFullException) {
            scheduleEmergencyPrune()
        }
    }

    private fun scheduleCorruptRecovery(op: String) {
        if (closed || writeExecutor.isShutdown || !recovering.compareAndSet(false, true)) return
        try {
            writeExecutor.execute {
                try {
                    if (closed) return@execute
                    recoverCorruptDb(op)
                } finally {
                    recovering.set(false)
                }
            }
        } catch (_: RejectedExecutionException) {
            recovering.set(false)
        }
    }

    private fun recoverCorruptDb(op: String) {
        synchronized(lruLock) {
            if (closed) return
            clearEpoch.incrementAndGet()
            lru.evictAll()
            recentlyTouched.evictAll()
            pendingTouches.clear()
            touchFlushScheduled = false
            touchFlushFuture?.cancel(false)
            touchFlushFuture = null
        }
        synchronized(this) {
            if (closed) return
            runCatching { close() }
            runCatching { appContext.deleteDatabase(DB_NAME) }
        }
        synchronized(lruLock) {
            if (closed) return
            clearEpoch.incrementAndGet()
            lru.evictAll()
            recentlyTouched.evictAll()
            writesSincePrune = 0
            lastCheckpointAtMs = 0L
        }
        Log.e("MATCache", "Recovered corrupt $DB_NAME in $op")
    }

    private fun walFileLength(): Long = runCatching {
        appContext.getDatabasePath("$DB_NAME-wal").length()
    }.getOrDefault(0L)

    private fun checkpointWal(db: SQLiteDatabase, truncate: Boolean) {
        if (!truncate) {
            db.rawQuery("PRAGMA wal_checkpoint(PASSIVE)", null).use { c ->
                if (c.moveToFirst() && c.getInt(0) == 0) {
                    lastCheckpointAtMs = SystemClock.elapsedRealtime()
                }
            }
            return
        }
        var busy = true
        db.rawQuery("PRAGMA busy_timeout = 250", null).use { it.moveToFirst() }
        try {
            db.rawQuery("PRAGMA wal_checkpoint(TRUNCATE)", null).use { c ->
                if (c.moveToFirst()) {
                    busy = c.getInt(0) != 0
                    if (!busy) {
                        lastCheckpointAtMs = SystemClock.elapsedRealtime()
                    }
                }
            }
        } finally {
            runCatching {
                db.rawQuery("PRAGMA busy_timeout = 5000", null).use { it.moveToFirst() }
            }
        }
        if (busy) {
            runCatching {
                db.rawQuery("PRAGMA wal_checkpoint(PASSIVE)", null).use { c ->
                    if (c.moveToFirst() && c.getInt(0) == 0) {
                        lastCheckpointAtMs = SystemClock.elapsedRealtime()
                    }
                }
            }
        }
    }

    private fun scheduleEmergencyPrune() {
        if (closed || writeExecutor.isShutdown) return
        val now = SystemClock.elapsedRealtime()
        val last = lastEmergencyPruneAtMs
        if (last != 0L && now - last < EMERGENCY_PRUNE_COOLDOWN_MS) return
        if (!fullPrunePending.compareAndSet(false, true)) return
        lastEmergencyPruneAtMs = now
        try {
            writeExecutor.execute {
                try {
                    if (closed) return@execute
                    val db = writableDatabase
                    runCatching { checkpointWal(db, truncate = true) }
                    var total = 0
                    db.rawQuery("SELECT COUNT(*) FROM cache", null).use { c ->
                        if (c.moveToFirst()) total = c.getInt(0)
                    }
                    if (total > 0) {
                        val target = minOf(EMERGENCY_PRUNE_TARGET_ROWS, total / 2)
                        evictExcessRows(db, forceTargetRows = target, rethrowFull = true)
                        runCatching { checkpointWal(db, truncate = true) }
                    }
                } catch (_: SQLiteFullException) {
                    recoverCorruptDb("sqliteFull")
                } catch (pe: Exception) {
                    if (isCorruptionError(pe)) {
                        scheduleCorruptRecovery("emergencyPrune")
                    } else {
                        logDbError("emergencyPrune", pe)
                    }
                } finally {
                    fullPrunePending.set(false)
                }
            }
        } catch (_: RejectedExecutionException) {
            fullPrunePending.set(false)
        }
    }

    // Must be called while holding lruLock
    private fun wasDeletedSince(key: String, snapshotDelGen: Long, curDelGen: Long): Boolean {
        if (curDelGen == snapshotDelGen) return false
        if (snapshotDelGen < minEvictedDeleteGen) return true
        return (lastDeletedGen.get(key) ?: 0L) > snapshotDelGen
    }

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.rawQuery("PRAGMA busy_timeout = 5000", null).use { it.moveToFirst() }
        db.rawQuery("PRAGMA synchronous = NORMAL", null).use { it.moveToFirst() }
        db.rawQuery("PRAGMA temp_store = MEMORY", null).use { it.moveToFirst() }
        db.rawQuery("PRAGMA cache_size = -2048", null).use { it.moveToFirst() }
        db.rawQuery("PRAGMA journal_size_limit = 4194304", null).use { it.moveToFirst() }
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
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_cache_hot_lru ON cache((hits >= 3), last_used)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) {
            val cols = HashSet<String>()
            db.rawQuery("PRAGMA table_info(cache)", null).use { c ->
                val nameIdx = c.getColumnIndex("name")
                while (c.moveToNext()) {
                    if (nameIdx >= 0) cols.add(c.getString(nameIdx))
                }
            }
            if ("hits" !in cols) db.execSQL("ALTER TABLE cache ADD COLUMN hits INTEGER NOT NULL DEFAULT 1")
            if ("last_used" !in cols) db.execSQL("ALTER TABLE cache ADD COLUMN last_used INTEGER NOT NULL DEFAULT 0")
            db.execSQL("UPDATE cache SET last_used = ts WHERE last_used = 0")
        }
        if (oldVersion < 3) {
            db.execSQL("DROP INDEX IF EXISTS idx_cache_last_used")
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_cache_hot_lru ON cache((hits >= 3), last_used)")
        }
    }

    fun warmUp(limit: Int = 6000) {
        if (closed || !warmedUp.compareAndSet(false, true)) return
        val cappedLimit = limit.coerceIn(0, 6000)
        if (cappedLimit == 0) return
        val startTrimGen = trimGen.get()
        val clrEp: Long
        val delGen: Long
        val prePendingDeletes: Set<String>
        synchronized(lruLock) {
            if (closed || pendingClears > 0 || trimGen.get() != startTrimGen) return
            clrEp = clearEpoch.get()
            delGen = deleteGen.get()
            prePendingDeletes = if (pendingDeletes.isEmpty()) emptySet() else HashSet(pendingDeletes.keys)
        }
        val hotLimit = (cappedLimit * 2) / 3
        val hotRows = ArrayList<Pair<String, String>>(hotLimit)
        val coldRows = ArrayList<Pair<String, String>>(cappedLimit - hotLimit)
        try {
            val db = readableDatabase
            if (hotLimit > 0) {
                db.rawQuery(
                    "SELECT k, v FROM cache WHERE (hits >= 3) = 1 ORDER BY last_used DESC LIMIT ?",
                    arrayOf(hotLimit.toString())
                ).use { c ->
                    while (c.moveToNext()) {
                        if (clearEpoch.get() != clrEp || trimGen.get() != startTrimGen || closed) return
                        hotRows.add(c.getString(0) to c.getString(1))
                    }
                }
            }
            val coldLimit = (cappedLimit - hotRows.size).coerceAtLeast(0)
            if (coldLimit > 0) {
                db.rawQuery(
                    "SELECT k, v FROM cache WHERE (hits >= 3) = 0 ORDER BY last_used DESC LIMIT ?",
                    arrayOf(coldLimit.toString())
                ).use { c ->
                    while (c.moveToNext()) {
                        if (clearEpoch.get() != clrEp || trimGen.get() != startTrimGen || closed) return
                        coldRows.add(c.getString(0) to c.getString(1))
                    }
                }
            }
            // Insert cold rows oldest->newest first, then hot rows oldest->newest so both active course
            // and core UI stay warm in RAM while hottest rows become MRU in LruCache.
            fun insertReverse(rows: List<Pair<String, String>>): Boolean {
                var idx = rows.lastIndex
                while (idx >= 0) {
                    val end = (idx - 511).coerceAtLeast(0)
                    synchronized(lruLock) {
                        if (pendingClears > 0 || clearEpoch.get() != clrEp || trimGen.get() != startTrimGen || closed) {
                            return false
                        }
                        val curDelGen = deleteGen.get()
                        var i = idx
                        while (i >= end) {
                            val (k, v) = rows[i]
                            val deletedDuringRead = wasDeletedSince(k, delGen, curDelGen)
                            if (k !in prePendingDeletes && !pendingDeletes.containsKey(k) && !deletedDuringRead && lru.get(k) == null) {
                                lru.put(k, v)
                            }
                            i--
                        }
                    }
                    idx = end - 1
                }
                return true
            }
            if (!insertReverse(coldRows)) return
            if (!insertReverse(hotRows)) return
        } catch (e: Exception) {
            handleDbError("warmUp", e)
        } finally {
            if (!closed && !writeExecutor.isShutdown) {
                try {
                    writeExecutor.execute {
                        if (!closed) {
                            try {
                                evictExcessRows(writableDatabase)
                            } catch (e: Exception) {
                                handleDbError("warmUpPrune", e)
                            }
                        }
                    }
                } catch (_: RejectedExecutionException) {
                }
            }
        }
    }

    fun getMem(key: String): String? {
        if (closed) return null
        return synchronized(lruLock) { lru.get(key) }
    }

    fun getBatch(keys: List<String>): Map<String, String> {
        if (keys.isEmpty() || closed) return emptyMap()
        val clrEp: Long
        val delGen: Long
        val result = HashMap<String, String>(keys.size)
        var missing: LinkedHashSet<String>? = null
        synchronized(lruLock) {
            if (closed) return emptyMap()
            clrEp = clearEpoch.get()
            delGen = deleteGen.get()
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
                        var outVal: String? = null
                        synchronized(lruLock) {
                            val deletedDuringRead = wasDeletedSince(k, delGen, deleteGen.get())
                            if (!closed && pendingClears == 0 && !pendingDeletes.containsKey(k) && clearEpoch.get() == clrEp && !deletedDuringRead) {
                                val mem = lru.get(k)
                                if (mem != null) {
                                    outVal = mem
                                } else {
                                    lru.put(k, v)
                                    outVal = v
                                }
                            }
                        }
                        if (outVal != null) result[k] = outVal!!
                    }
                }
            }
        } catch (e: Exception) {
            handleDbError("getBatch", e)
        }
        if (result.isNotEmpty()) scheduleTouch(result.keys)
        return result
    }

    private fun scheduleTouch(keys: Collection<String>) {
        if (closed || writeExecutor.isShutdown || keys.isEmpty()) return
        val now = System.currentTimeMillis()
        synchronized(lruLock) {
            if (closed || writeExecutor.isShutdown) return
            var added = false
            for (k in keys) {
                if (pendingTouches.size >= 1000) break
                val prev = recentlyTouched.get(k)
                if (prev != null && now - prev < TOUCH_DEBOUNCE_MS) continue
                recentlyTouched.put(k, now)
                pendingTouches.add(k)
                added = true
            }
            if (!added || touchFlushScheduled) return
            touchFlushScheduled = true
            try {
                touchFlushFuture = writeExecutor.schedule({ flushTouches() }, 5_000L, TimeUnit.MILLISECONDS)
            } catch (_: RejectedExecutionException) {
                touchFlushScheduled = false
                touchFlushFuture = null
            }
        }
    }

    private fun flushTouches() {
        val batch: List<String>
        synchronized(lruLock) {
            touchFlushScheduled = false
            touchFlushFuture?.cancel(false)
            touchFlushFuture = null
            if (closed || pendingTouches.isEmpty()) return
            batch = ArrayList(pendingTouches)
            pendingTouches.clear()
        }
        flushTouchesBatch(batch)
    }

    private fun flushTouchesBatch(batch: List<String>) {
        if (batch.isEmpty()) return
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
        } catch (e: Exception) {
            handleDbError("flushTouches", e)
        }
    }

    fun currentClearEpoch(): Long = clearEpoch.get()

    fun currentDeleteGen(): Long = deleteGen.get()

    fun lastDeletedGenFor(key: String): Long = synchronized(lruLock) {
        maxOf(minEvictedDeleteGen, lastDeletedGen.get(key) ?: 0L)
    }

    fun trimMemory(maxEntries: Int) {
        trimGen.incrementAndGet()
        val entries = maxEntries.coerceAtLeast(0)
        val targetChars = (entries.toLong() * 512L).coerceAtMost(MAX_LRU_CHARS.toLong()).toInt()
        synchronized(lruLock) {
            lru.trimToSize(targetChars)
            if (entries == 0) {
                recentlyTouched.evictAll()
            } else {
                recentlyTouched.trimToSize(entries.coerceAtMost(4096))
            }
        }
    }

    fun flushAndCheckpointPassive() {
        if (closed || writeExecutor.isShutdown) return
        val now = SystemClock.elapsedRealtime()
        val withinCooldown = lastCheckpointAtMs != 0L && now - lastCheckpointAtMs < CHECKPOINT_COOLDOWN_MS
        val doCheckpoint = !withinCooldown && checkpointPending.compareAndSet(false, true)
        if (!doCheckpoint) {
            val hasTouches = synchronized(lruLock) { pendingTouches.isNotEmpty() }
            if (!hasTouches) return
            try {
                writeExecutor.execute {
                    if (closed) return@execute
                    flushTouches()
                }
            } catch (_: RejectedExecutionException) {
            }
            return
        }
        try {
            writeExecutor.execute {
                try {
                    if (closed) return@execute
                    flushTouches()
                    try {
                        checkpointWal(writableDatabase, walFileLength() > WAL_TRUNCATE_THRESHOLD_BYTES)
                    } catch (e: Exception) {
                        handleDbError("walCheckpointPassive", e)
                    }
                } finally {
                    checkpointPending.set(false)
                }
            }
        } catch (_: RejectedExecutionException) {
            checkpointPending.set(false)
        }
    }

    fun putBatchAsync(
        entries: Map<String, String>,
        expectedClearEpoch: Long = clearEpoch.get(),
        expectedDeleteGen: Long = deleteGen.get()
    ) {
        if (entries.isEmpty() || closed || writeExecutor.isShutdown) return
        val snapshot = HashMap<String, String>(entries.size)
        synchronized(lruLock) {
            if (closed || writeExecutor.isShutdown || clearEpoch.get() != expectedClearEpoch) return
            val epoch = expectedClearEpoch
            val curDelGen = deleteGen.get()
            val now = System.currentTimeMillis()
            val prevLru = HashMap<String, String?>(entries.size)
            val prevTouched = HashMap<String, Long?>(entries.size)
            for ((k, v) in entries) {
                val deletedSinceSnapshot = wasDeletedSince(k, expectedDeleteGen, curDelGen)
                if (deletedSinceSnapshot) continue
                prevLru[k] = lru.get(k)
                prevTouched[k] = recentlyTouched.get(k)
                lru.put(k, v)
                recentlyTouched.put(k, now)
                snapshot[k] = v
            }
            if (snapshot.isEmpty()) return
            try {
                writeExecutor.execute {
                    if (closed || clearEpoch.get() != epoch) return@execute
                    val filtered: Map<String, String>? = synchronized(lruLock) {
                        val latestDelGen = deleteGen.get()
                        if (closed || clearEpoch.get() != epoch) {
                            null
                        } else if (latestDelGen == expectedDeleteGen) {
                            snapshot
                        } else if (expectedDeleteGen < minEvictedDeleteGen) {
                            null
                        } else {
                            val keep = HashMap<String, String>(snapshot.size)
                            for ((k, v) in snapshot) {
                                if (!wasDeletedSince(k, expectedDeleteGen, latestDelGen)) {
                                    keep[k] = v
                                }
                            }
                            keep
                        }
                    }
                    if (!filtered.isNullOrEmpty()) {
                        writeBatchInternal(filtered)
                    }
                }
            } catch (_: RejectedExecutionException) {
                for ((k, oldVal) in prevLru) {
                    if (oldVal == null) lru.remove(k) else lru.put(k, oldVal)
                }
                for ((k, oldTs) in prevTouched) {
                    if (oldTs == null) recentlyTouched.remove(k) else recentlyTouched.put(k, oldTs)
                }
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
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    val stmt = db.compileStatement(
                        "INSERT INTO cache(k, v, ts, hits, last_used) VALUES (?, ?, ?, 1, ?) " +
                            "ON CONFLICT(k) DO UPDATE SET v = excluded.v, ts = excluded.ts, hits = hits + 1, last_used = excluded.last_used"
                    )
                    try {
                        for ((k, v) in entries) {
                            stmt.bindString(1, k)
                            stmt.bindString(2, v)
                            stmt.bindLong(3, now)
                            stmt.bindLong(4, now)
                            stmt.execute()
                        }
                    } finally {
                        stmt.close()
                    }
                } else {
                    val ins = db.compileStatement(
                        "INSERT OR IGNORE INTO cache(k, v, ts, hits, last_used) VALUES (?, ?, ?, 1, ?)"
                    )
                    val upd = db.compileStatement(
                        "UPDATE cache SET v = ?, ts = ?, hits = hits + 1, last_used = ? WHERE k = ?"
                    )
                    try {
                        for ((k, v) in entries) {
                            ins.bindString(1, k)
                            ins.bindString(2, v)
                            ins.bindLong(3, now)
                            ins.bindLong(4, now)
                            if (ins.executeInsert() == -1L) {
                                upd.bindString(1, v)
                                upd.bindLong(2, now)
                                upd.bindLong(3, now)
                                upd.bindString(4, k)
                                upd.executeUpdateDelete()
                            }
                        }
                    } finally {
                        ins.close()
                        upd.close()
                    }
                }
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
            if (++writesSincePrune >= PRUNE_WRITE_INTERVAL) {
                writesSincePrune = 0
                evictExcessRows(db)
            }
        } catch (e: Exception) {
            handleDbError("writeBatch", e)
        }
    }

    private fun evictExcessRows(
        db: SQLiteDatabase,
        forceTargetRows: Int? = null,
        rethrowFull: Boolean = false
    ) {
        try {
            var total = 0
            db.rawQuery("SELECT COUNT(*) FROM cache", null).use { c ->
                if (c.moveToFirst()) total = c.getInt(0)
            }
            val limitRows = forceTargetRows ?: MAX_ROWS
            if (total <= limitRows) return
            val targetRows = forceTargetRows ?: TARGET_ROWS_AFTER_PRUNE
            var rem = (total - targetRows).coerceAtLeast(1)
            val now = System.currentTimeMillis()
            val cold7dCutoff = now - COLD_PROTECT_AGE_MS
            val cold24hCutoff = now - COLD_SHORT_PROTECT_AGE_MS
            val hot14dCutoff = now - HOT_STALE_AGE_MS
            var deletedTotal = 0

            db.beginTransactionNonExclusive()
            try {
                // 1. Delete cold rows older than 7 days (uses idx_cache_hot_lru, 0 temp B-trees)
                if (rem > 0) {
                    val s1 = db.compileStatement(
                        "DELETE FROM cache WHERE rowid IN (" +
                            "SELECT rowid FROM cache WHERE (hits >= 3) = 0 AND last_used < ? ORDER BY last_used ASC LIMIT ?" +
                            ")"
                    )
                    try {
                        s1.bindLong(1, cold7dCutoff)
                        s1.bindLong(2, rem.toLong())
                        val d = s1.executeUpdateDelete()
                        deletedTotal += d
                        rem -= d
                    } finally {
                        s1.close()
                    }
                }
                // 2. Delete cold rows older than 24h (stops multi-day arXiv binges from evicting hot MathAcademy rows)
                if (rem > 0) {
                    val s2 = db.compileStatement(
                        "DELETE FROM cache WHERE rowid IN (" +
                            "SELECT rowid FROM cache WHERE (hits >= 3) = 0 AND last_used < ? ORDER BY last_used ASC LIMIT ?" +
                            ")"
                    )
                    try {
                        s2.bindLong(1, cold24hCutoff)
                        s2.bindLong(2, rem.toLong())
                        val d = s2.executeUpdateDelete()
                        deletedTotal += d
                        rem -= d
                    } finally {
                        s2.close()
                    }
                }
                // 3. Delete stalest hot rows older than 14 days
                if (rem > 0) {
                    val s3 = db.compileStatement(
                        "DELETE FROM cache WHERE rowid IN (" +
                            "SELECT rowid FROM cache WHERE (hits >= 3) = 1 AND last_used < ? ORDER BY last_used ASC LIMIT ?" +
                            ")"
                    )
                    try {
                        s3.bindLong(1, hot14dCutoff)
                        s3.bindLong(2, rem.toLong())
                        val d = s3.executeUpdateDelete()
                        deletedTotal += d
                        rem -= d
                    } finally {
                        s3.close()
                    }
                }
                // 4. Delete oldest remaining cold rows
                if (rem > 0) {
                    val s4 = db.compileStatement(
                        "DELETE FROM cache WHERE rowid IN (" +
                            "SELECT rowid FROM cache WHERE (hits >= 3) = 0 ORDER BY last_used ASC LIMIT ?" +
                            ")"
                    )
                    try {
                        s4.bindLong(1, rem.toLong())
                        val d = s4.executeUpdateDelete()
                        deletedTotal += d
                        rem -= d
                    } finally {
                        s4.close()
                    }
                }
                // 5. Delete oldest remaining hot rows
                if (rem > 0) {
                    val s5 = db.compileStatement(
                        "DELETE FROM cache WHERE rowid IN (" +
                            "SELECT rowid FROM cache WHERE (hits >= 3) = 1 ORDER BY last_used ASC LIMIT ?" +
                            ")"
                    )
                    try {
                        s5.bindLong(1, rem.toLong())
                        deletedTotal += s5.executeUpdateDelete()
                    } finally {
                        s5.close()
                    }
                }
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
            if (deletedTotal > 0 && forceTargetRows == null) {
                runCatching {
                    checkpointWal(db, truncate = walFileLength() > WAL_TRUNCATE_THRESHOLD_BYTES)
                }
            }
        } catch (e: Exception) {
            if (rethrowFull && e is SQLiteFullException) {
                throw e
            }
            if (forceTargetRows == null) {
                handleDbError("evictExcessRows", e)
            } else if (isCorruptionError(e)) {
                scheduleCorruptRecovery("evictExcessRows")
            } else {
                logDbError("evictExcessRows", e)
            }
        }
    }

    fun removeBatch(keys: List<String>) {
        if (keys.isEmpty() || closed || writeExecutor.isShutdown) return
        val distinct = keys.distinct()
        synchronized(lruLock) {
            if (closed || writeExecutor.isShutdown) return
            val gen = deleteGen.incrementAndGet()
            for (k in distinct) {
                lru.remove(k)
                recentlyTouched.remove(k)
                pendingTouches.remove(k)
                lastDeletedGen.put(k, gen)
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
                    } catch (e: Exception) {
                        handleDbError("removeBatch", e)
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
        } catch (e: Exception) {
            handleDbError("count", e)
            0
        }
    }

    fun clear() {
        if (closed || writeExecutor.isShutdown) return
        val fut: Future<*>? = synchronized(lruLock) {
            if (closed || writeExecutor.isShutdown) return
            clearEpoch.incrementAndGet()
            lru.evictAll()
            recentlyTouched.evictAll()
            pendingTouches.clear()
            touchFlushScheduled = false
            touchFlushFuture?.cancel(false)
            touchFlushFuture = null
            pendingClears++
            try {
                writeExecutor.submit {
                    try {
                        if (closed) return@submit
                        val db = writableDatabase
                        writesSincePrune = 0
                        val deleted = db.delete("cache", null, null)
                        if (deleted > 500) {
                            runCatching { db.execSQL("VACUUM") }
                        }
                        runCatching {
                            checkpointWal(db, truncate = true)
                        }
                    } catch (e: Exception) {
                        handleDbError("clear", e)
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
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } catch (e: Exception) {
            logDbError("clearWait", e)
        }
    }

    fun shutdown() {
        val touchesToFlush: List<String>
        synchronized(lruLock) {
            if (closed) return
            closed = true
            touchesToFlush = if (pendingTouches.isEmpty()) emptyList() else ArrayList(pendingTouches)
            pendingTouches.clear()
            touchFlushScheduled = false
            touchFlushFuture?.cancel(false)
            touchFlushFuture = null
            lru.evictAll()
            recentlyTouched.evictAll()
        }
        try {
            writeExecutor.execute {
                if (touchesToFlush.isNotEmpty()) {
                    flushTouchesBatch(touchesToFlush)
                }
                try {
                    close()
                } catch (e: Exception) {
                    Log.w("MATCache", "DB close failed", e)
                }
            }
        } catch (_: RejectedExecutionException) {
            try {
                close()
            } catch (_: Exception) {
            }
        }
        writeExecutor.shutdown()
    }

    companion object {
        private const val DB_NAME = "mat_cache.db"
        private const val MAX_LRU_CHARS = 4 * 1024 * 1024
        private const val MAX_ROWS = 30_000
        private const val TARGET_ROWS_AFTER_PRUNE = 25_000
        private const val EMERGENCY_PRUNE_TARGET_ROWS = 5_000
        private const val EMERGENCY_PRUNE_COOLDOWN_MS = 30_000L
        private const val PRUNE_WRITE_INTERVAL = 25
        private const val TOUCH_DEBOUNCE_MS = 2L * 60L * 1000L
        private const val CHECKPOINT_COOLDOWN_MS = 10_000L
        private const val WAL_TRUNCATE_THRESHOLD_BYTES = 4L * 1024L * 1024L
        private const val COLD_PROTECT_AGE_MS = 7L * 24L * 60L * 60L * 1000L
        private const val COLD_SHORT_PROTECT_AGE_MS = 24L * 60L * 60L * 1000L
        private const val HOT_STALE_AGE_MS = 14L * 24L * 60L * 60L * 1000L
    }
}
