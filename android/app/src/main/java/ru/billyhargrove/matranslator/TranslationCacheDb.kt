package ru.billyhargrove.matranslator

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

class TranslationCacheDb(context: Context) :
    SQLiteOpenHelper(context, "mat_cache.db", null, 1) {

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

    @Synchronized
    fun getBatch(keys: List<String>): Map<String, String> {
        if (keys.isEmpty()) return emptyMap()
        val result = HashMap<String, String>(keys.size)
        val db = readableDatabase
        keys.chunked(400).forEach { chunk ->
            val placeholders = chunk.joinToString(",") { "?" }
            db.rawQuery(
                "SELECT k, v FROM cache WHERE k IN ($placeholders)",
                chunk.toTypedArray()
            ).use { c ->
                while (c.moveToNext()) {
                    result[c.getString(0)] = c.getString(1)
                }
            }
        }
        return result
    }

    @Synchronized
    fun putBatch(entries: Map<String, String>) {
        if (entries.isEmpty()) return
        val db = writableDatabase
        val now = System.currentTimeMillis()
        db.beginTransaction()
        try {
            val cv = ContentValues(3)
            for ((k, v) in entries) {
                cv.clear()
                cv.put("k", k)
                cv.put("v", v)
                cv.put("ts", now)
                db.insertWithOnConflict("cache", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    @Synchronized
    fun removeBatch(keys: List<String>) {
        if (keys.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            keys.chunked(400).forEach { chunk ->
                val placeholders = chunk.joinToString(",") { "?" }
                db.delete("cache", "k IN ($placeholders)", chunk.toTypedArray())
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    @Synchronized
    fun count(): Int {
        readableDatabase.rawQuery("SELECT COUNT(*) FROM cache", null).use { c ->
            return if (c.moveToFirst()) c.getInt(0) else 0
        }
    }

    @Synchronized
    fun clear() {
        writableDatabase.delete("cache", null, null)
    }
}
