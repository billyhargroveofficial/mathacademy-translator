package ru.billyhargrove.matranslator

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.util.LruCache
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/**
 * Persistent L1 (RAM 8 MB) + L2 (disk 100 MB + SQLite WAL index) cache for static MathAcademy assets
 * (versioned CSS/JS, img, graphics). Survives WebView restarts & fixes max-age=0 assets on LTE.
 */
class StaticAssetDiskCache(context: Context) :
    SQLiteOpenHelper(context.applicationContext, "mat_web_assets.db", null, 1) {

    data class CachedAsset(
        val key: String,
        val bytes: ByteArray,
        val mime: String,
        val etag: String?,
        val lastModified: String?,
        val storedAt: Long
    )

    private val cacheDir = File(context.applicationContext.cacheDir, "web_assets").apply { mkdirs() }
    private val ramCache = object : LruCache<String, CachedAsset>(RAM_MAX_BYTES) {
        override fun sizeOf(key: String, value: CachedAsset): Int = value.bytes.size.coerceAtLeast(1)
    }
    private val ramLock = Any()

    private val ioExec = Executors.newSingleThreadExecutor { r ->
        Thread(r, "mat-asset-disk").apply { isDaemon = true }
    }

    @Volatile
    private var writesSincePrune = 0

    init {
        setWriteAheadLoggingEnabled(true)
    }

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.enableWriteAheadLogging()
        db.rawQuery("PRAGMA synchronous = NORMAL", null).use { it.moveToFirst() }
        db.rawQuery("PRAGMA temp_store = MEMORY", null).use { it.moveToFirst() }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS assets (
                k TEXT PRIMARY KEY,
                url TEXT NOT NULL,
                mime TEXT NOT NULL,
                etag TEXT,
                last_mod TEXT,
                size INTEGER NOT NULL,
                stored_at INTEGER NOT NULL,
                last_used INTEGER NOT NULL
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_assets_last_used ON assets(last_used)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    fun keyForUrl(url: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        val d = md.digest(url.toByteArray(Charsets.UTF_8))
        val hex = CharArray(d.size * 2)
        for (i in d.indices) {
            val v = d[i].toInt() and 0xFF
            hex[i * 2] = HEX[v ushr 4]
            hex[i * 2 + 1] = HEX[v and 0x0F]
        }
        return String(hex)
    }

    fun get(url: String): CachedAsset? {
        val key = keyForUrl(url)
        synchronized(ramLock) {
            ramCache.get(key)?.let { return it }
        }
        val file = File(cacheDir, key)
        if (!file.isFile) return null
        return try {
            var mime: String? = null
            var etag: String? = null
            var lastMod: String? = null
            var storedAt = 0L
            readableDatabase.rawQuery(
                "SELECT mime, etag, last_mod, stored_at FROM assets WHERE k = ?",
                arrayOf(key)
            ).use { c ->
                if (c.moveToFirst()) {
                    mime = c.getString(0)
                    etag = if (c.isNull(1)) null else c.getString(1)
                    lastMod = if (c.isNull(2)) null else c.getString(2)
                    storedAt = c.getLong(3)
                }
            }
            val resolvedMime = mime ?: return null
            val bytes = file.readBytes()
            if (bytes.isEmpty()) return null
            val asset = CachedAsset(key, bytes, resolvedMime, etag, lastMod, storedAt)
            if (bytes.size <= MAX_RAM_ITEM_BYTES) {
                synchronized(ramLock) { ramCache.put(key, asset) }
            }
            touchAsync(key)
            asset
        } catch (_: Throwable) {
            null
        }
    }

    fun put(url: String, bytes: ByteArray, mime: String, etag: String?, lastModified: String?) {
        if (bytes.isEmpty() || bytes.size > MAX_SINGLE_FILE_BYTES) return
        val key = keyForUrl(url)
        val now = System.currentTimeMillis()
        val asset = CachedAsset(key, bytes, mime, etag, lastModified, now)
        if (bytes.size <= MAX_RAM_ITEM_BYTES) {
            synchronized(ramLock) { ramCache.put(key, asset) }
        }
        try {
            ioExec.execute {
                writeToDisk(key, url, bytes, mime, etag, lastModified, now)
            }
        } catch (_: RejectedExecutionException) {
        }
    }

    fun refreshTimestamp(url: String, etag: String?, lastModified: String?) {
        val key = keyForUrl(url)
        val now = System.currentTimeMillis()
        synchronized(ramLock) {
            ramCache.get(key)?.let { old ->
                ramCache.put(key, old.copy(etag = etag ?: old.etag, lastModified = lastModified ?: old.lastModified, storedAt = now))
            }
        }
        try {
            ioExec.execute {
                try {
                    writableDatabase.execSQL(
                        "UPDATE assets SET stored_at = ?, last_used = ?, etag = COALESCE(?, etag), last_mod = COALESCE(?, last_mod) WHERE k = ?",
                        arrayOf<Any?>(now, now, etag, lastModified, key)
                    )
                } catch (_: Throwable) {
                }
            }
        } catch (_: RejectedExecutionException) {
        }
    }

    fun trimMemory() {
        synchronized(ramLock) {
            ramCache.evictAll()
        }
    }

    fun clearAll() {
        trimMemory()
        try {
            ioExec.execute {
                try {
                    writableDatabase.delete("assets", null, null)
                    cacheDir.listFiles()?.forEach { runCatching { it.delete() } }
                } catch (_: Throwable) {
                }
            }
        } catch (_: RejectedExecutionException) {
        }
    }

    private fun touchAsync(key: String) {
        try {
            ioExec.execute {
                try {
                    writableDatabase.execSQL(
                        "UPDATE assets SET last_used = ? WHERE k = ?",
                        arrayOf<Any>(System.currentTimeMillis(), key)
                    )
                } catch (_: Throwable) {
                }
            }
        } catch (_: RejectedExecutionException) {
        }
    }

    private fun writeToDisk(
        key: String,
        url: String,
        bytes: ByteArray,
        mime: String,
        etag: String?,
        lastModified: String?,
        now: Long
    ) {
        try {
            val tmp = File(cacheDir, "$key.tmp")
            val dst = File(cacheDir, key)
            tmp.writeBytes(bytes)
            if (!tmp.renameTo(dst)) {
                dst.writeBytes(bytes)
                tmp.delete()
            }
            val db = writableDatabase
            val stmt = db.compileStatement(
                "INSERT OR REPLACE INTO assets(k, url, mime, etag, last_mod, size, stored_at, last_used) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
            )
            try {
                stmt.bindString(1, key)
                stmt.bindString(2, url)
                stmt.bindString(3, mime)
                if (etag != null) stmt.bindString(4, etag) else stmt.bindNull(4)
                if (lastModified != null) stmt.bindString(5, lastModified) else stmt.bindNull(5)
                stmt.bindLong(6, bytes.size.toLong())
                stmt.bindLong(7, now)
                stmt.bindLong(8, now)
                stmt.executeInsert()
            } finally {
                stmt.close()
            }
            if (++writesSincePrune >= 20) {
                writesSincePrune = 0
                pruneIfOversize(db)
            }
        } catch (_: Throwable) {
        }
    }

    private fun pruneIfOversize(db: SQLiteDatabase) {
        try {
            var total = 0L
            db.rawQuery("SELECT COALESCE(SUM(size), 0) FROM assets", null).use { c ->
                if (c.moveToFirst()) total = c.getLong(0)
            }
            if (total <= DISK_MAX_BYTES) return
            val target = (DISK_MAX_BYTES * 80L) / 100L
            val toDelete = ArrayList<String>()
            db.rawQuery("SELECT k, size FROM assets ORDER BY last_used ASC", null).use { c ->
                while (c.moveToNext() && total > target) {
                    toDelete.add(c.getString(0))
                    total -= c.getLong(1)
                }
            }
            if (toDelete.isEmpty()) return
            db.beginTransactionNonExclusive()
            try {
                toDelete.chunked(200).forEach { chunk ->
                    val ph = Array(chunk.size) { "?" }.joinToString(",")
                    db.delete("assets", "k IN ($ph)", chunk.toTypedArray())
                }
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
            for (k in toDelete) {
                runCatching { File(cacheDir, k).delete() }
            }
        } catch (_: Throwable) {
        }
    }

    companion object {
        private const val RAM_MAX_BYTES = 8 * 1024 * 1024
        private const val MAX_RAM_ITEM_BYTES = 2 * 1024 * 1024
        private const val MAX_SINGLE_FILE_BYTES = 8 * 1024 * 1024
        private const val DISK_MAX_BYTES = 100L * 1024L * 1024L
        private val HEX = "0123456789abcdef".toCharArray()
    }
}
