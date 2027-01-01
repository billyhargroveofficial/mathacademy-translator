package ru.billyhargrove.matranslator

import android.content.Context
import android.util.LruCache
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/**
 * Lightweight LRU disk + RAM draft store for stylus ink strokes per page/step key.
 * Prevents losing handwritten math work across reloads, LTE drops, or WebView renderer kills.
 */
class InkDraftStore(context: Context) {

    private val dir = File(context.applicationContext.filesDir, "ink_drafts").apply { mkdirs() }
    private val ram = LruCache<String, String>(MAX_PAGES)
    private val lock = Any()
    private val ioExec = Executors.newSingleThreadExecutor { r ->
        Thread(r, "mat-ink-drafts").apply { isDaemon = true }
    }

    private fun fileName(pageKey: String): String {
        val md = MessageDigest.getInstance("SHA-1")
        val d = md.digest(pageKey.toByteArray(Charsets.UTF_8))
        val sb = StringBuilder(d.size * 2)
        for (b in d) sb.append("%02x".format(b.toInt() and 0xFF))
        return sb.toString() + ".json"
    }

    fun load(pageKey: String): String {
        if (pageKey.isBlank()) return ""
        val fn = fileName(pageKey)
        synchronized(lock) {
            ram.get(fn)?.let { return it }
        }
        val f = File(dir, fn)
        if (!f.isFile || f.length() > MAX_ITEM_BYTES) return ""
        return try {
            val s = f.readText(Charsets.UTF_8)
            synchronized(lock) { ram.put(fn, s) }
            s
        } catch (_: Throwable) {
            ""
        }
    }

    fun save(pageKey: String, json: String) {
        if (pageKey.isBlank() || json.length > MAX_ITEM_BYTES) return
        val fn = fileName(pageKey)
        val empty = json.isBlank() || json == "[]"
        synchronized(lock) {
            if (empty) ram.remove(fn) else ram.put(fn, json)
        }
        try {
            ioExec.execute {
                try {
                    val f = File(dir, fn)
                    if (empty) {
                        f.delete()
                        return@execute
                    }
                    val tmp = File(dir, "$fn.tmp")
                    tmp.writeText(json, Charsets.UTF_8)
                    if (!tmp.renameTo(f)) {
                        f.writeText(json, Charsets.UTF_8)
                        tmp.delete()
                    }
                    pruneIfNeeded()
                } catch (_: Throwable) {
                }
            }
        } catch (_: RejectedExecutionException) {
        }
    }

    private fun pruneIfNeeded() {
        val files = dir.listFiles()?.filter { it.isFile && it.name.endsWith(".json") } ?: return
        if (files.size <= MAX_PAGES) return
        files.sortedBy { it.lastModified() }
            .take(files.size - MAX_PAGES)
            .forEach { runCatching { it.delete() } }
    }

    companion object {
        private const val MAX_PAGES = 20
        private const val MAX_ITEM_BYTES = 512 * 1024
    }
}
