package ru.billyhargrove.matranslator

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.util.LruCache
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class TranslationCacheDb(context: Context) :
    SQLiteOpenHelper(context, "mat_cache.db", null, 1) {

    // ~4096 hot fragments in RAM (<2 MB) -> <0.1 ms lookups without touching SQLite
    private val lru = LruCache<String, String>(4096)

    private val writeExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "mat-cache-writer").apply { isDaemon = true }
    }

    init {
        setWriteAheadLoggingEnabled(true)
    }

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.enableWriteAheadLogging()
        db.rawQuery("PRAGMA synchronous = NORMAL", null).close()
        db.rawQuery("PRAGMA temp_store = MEMORY", null).close()
        db.rawQuery("PRAGMA cache_size = -4000", null).close()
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
        try {
            readableDatabase.rawQuery(
                "SELECT k, v FROM cache ORDER BY rowid DESC LIMIT ?",
                arrayOf(limit.toString())
            ).use { c ->
                while (c.moveToNext()) {
                    lru.put(c.getString(0), c.getString(1))
                }
            }
        } catch (_: Exception) {
        }
    }

    fun getMemBatch(keys: List<String>): Map<String, String> {
        if (keys.isEmpty()) return emptyMap()
        val result = HashMap<String, String>(keys.size)
        for (k in keys) {
            lru.get(k)?.let { result[k] = it }
        }
        return result
    }

    fun getBatch(keys: List<String>): Map<String, String> {
        if (keys.isEmpty()) return emptyMap()
        val result = HashMap<String, String>(keys.size)
        var missing: LinkedHashSet<String>? = null
        for (k in keys) {
            val hit = lru.get(k)
            if (hit != null) {
                result[k] = hit
            } else {
                if (missing == null) missing = LinkedHashSet()
                missing.add(k)
            }
        }
        if (missing == null || missing.isEmpty()) return result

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
                    lru.put(k, v)
                    result[k] = v
                }
            }
        }
        return result
    }

    fun putBatchAsync(entries: Map<String, String>) {
        if (entries.isEmpty()) return
        val snapshot = HashMap<String, String>(entries.size)
        for ((k, v) in entries) {
            lru.put(k, v)
            snapshot[k] = v
        }
        writeExecutor.execute { writeBatchInternal(snapshot) }
    }

    fun putBatch(entries: Map<String, String>) {
        if (entries.isEmpty()) return
        for ((k, v) in entries) lru.put(k, v)
        writeBatchInternal(entries)
    }

    private fun writeBatchInternal(entries: Map<String, String>) {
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
        } catch (_: Exception) {
        }
    }

    fun removeBatch(keys: List<String>) {
        if (keys.isEmpty()) return
        val distinct = keys.distinct()
        for (k in distinct) lru.remove(k)
        writeExecutor.execute {
            try {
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
            } catch (_: Exception) {
            }
        }
    }

    fun count(): Int {
        readableDatabase.rawQuery("SELECT COUNT(*) FROM cache", null).use { c ->
            return if (c.moveToFirst()) c.getInt(0) else 0
        }
    }

    fun clear() {
        lru.evictAll()
        try {
            writeExecutor.submit {
                writableDatabase.delete("cache", null, null)
            }.get(3, TimeUnit.SECONDS)
        } catch (_: Exception) {
        }
    }

    fun shutdown() {
        writeExecutor.shutdown()
        try {
            writeExecutor.awaitTermination(2, TimeUnit.SECONDS)
        } catch (_: InterruptedException) {
        }
        try { close() } catch (_: Exception) {}
    }
}
