package ru.billyhargrove.matranslator

import android.content.Context
import android.os.Build
import android.os.Process
import android.util.Log
import java.io.File
import java.net.URLEncoder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.system.exitProcess

internal object CrashReporter {
    private const val FILE_NAME = "last_crash.txt"
    private const val HISTORY_FILE_NAME = "last_crash_history.txt"
    private const val MAX_CHARS = 16_384
    private val SECRET_REGEX = Regex(
        """(AQ\.[A-Za-z0-9_\-.]{10,}|AIza[A-Za-z0-9_\-]{15,}|([?&](?:key|api_?key|token|access_token|refresh_token|code)=)[^&\s"']+|((?:x-goog-api-key|authorization)\s*[:=]\s*(?:Bearer\s+|Basic\s+)?)[^\s,;"']+|((?:set-cookie|cookie)\s*:\s*)[^\r\n]+|("(?:x-goog-api-key|geminiKey|api[_-]?key|access[_-]?token|refresh[_-]?token|token|authorization|cookie)"\s*:\s*")[^"]+)""",
        RegexOption.IGNORE_CASE
    )
    private val writeLock = Any()
    private val installed = AtomicBoolean(false)

    internal fun redact(raw: String, activeKey: String? = null): String {
        var out = SECRET_REGEX.replace(raw) { m ->
            val prefix = m.groupValues.drop(2).firstOrNull { it.isNotEmpty() }
            if (prefix != null) "${prefix}[REDACTED]" else "[REDACTED]"
        }
        val trimmed = activeKey?.trim()
        if (!trimmed.isNullOrEmpty() && trimmed.length >= 8) {
            out = out.replace(trimmed, "[REDACTED]")
            val encoded = runCatching { URLEncoder.encode(trimmed, "UTF-8") }.getOrNull()
            if (!encoded.isNullOrEmpty() && encoded != trimmed) {
                out = out.replace(encoded, "[REDACTED]")
            }
        }
        return out
    }

    private fun resolveActiveKey(appCtx: Context): String? =
        runCatching {
            (appCtx as? MatApplication)?.takeIf { it.isMainAppProcess }?.prefs?.geminiKey
        }.getOrNull()

    fun install(context: Context, processName: String) {
        val appCtx = context.applicationContext
        if (processName != appCtx.packageName) return
        if (!installed.compareAndSet(false, true)) return
        val prev = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
            try {
                val ts = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(Date())
                val raw = buildString {
                    append("Time: ").append(ts).append('\n')
                    append("App: ").append(BuildConfig.VERSION_NAME)
                        .append(" (").append(BuildConfig.VERSION_CODE).append(")\n")
                    append("Device: ").append(Build.MANUFACTURER).append(' ')
                        .append(Build.MODEL).append(" API ").append(Build.VERSION.SDK_INT).append('\n')
                    append("Process: ").append(processName).append(" / Thread: ").append(thread.name).append("\n\n")
                    append(Log.getStackTraceString(throwable))
                }
                val safe = redact(raw, resolveActiveKey(appCtx)).take(MAX_CHARS)
                writeCrashAtomically(appCtx, safe)
            } catch (_: Throwable) {
            }
            if (prev != null) {
                prev.uncaughtException(thread, throwable)
            } else {
                Process.killProcess(Process.myPid())
                exitProcess(10)
            }
        }
    }

    fun recordException(context: Context, processName: String, where: String, throwable: Throwable) {
        val appCtx = context.applicationContext
        if (processName != appCtx.packageName) return
        try {
            val ts = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(Date())
            val raw = buildString {
                append("Time: ").append(ts).append('\n')
                append("App: ").append(BuildConfig.VERSION_NAME)
                    .append(" (").append(BuildConfig.VERSION_CODE).append(")\n")
                append("Device: ").append(Build.MANUFACTURER).append(' ')
                    .append(Build.MODEL).append(" API ").append(Build.VERSION.SDK_INT).append('\n')
                append("Process: ").append(processName).append(" / Where: ").append(where).append("\n\n")
                append(Log.getStackTraceString(throwable))
            }
            val safe = redact(raw, resolveActiveKey(appCtx)).take(MAX_CHARS)
            writeCrashAtomically(appCtx, safe)
        } catch (_: Throwable) {
        }
    }

    private fun writeCrashAtomically(appCtx: Context, content: String) {
        synchronized(writeLock) {
            writeFileAtomicallyLocked(appCtx.filesDir, FILE_NAME, content)
        }
    }

    private fun writeFileAtomicallyLocked(dir: File, fileName: String, content: String) {
        val target = File(dir, fileName)
        val tmp = File(dir, "last_crash.${Process.myPid()}.${Thread.currentThread().id}.tmp")
        try {
            tmp.writeText(content, Charsets.UTF_8)
            if (!tmp.renameTo(target)) {
                target.writeText(content, Charsets.UTF_8)
                runCatching { tmp.delete() }
            }
        } catch (_: Throwable) {
            runCatching { tmp.delete() }
            runCatching { target.writeText(content, Charsets.UTF_8) }
        }
    }

    private fun readCrashFile(context: Context, fileName: String): String? {
        val f = File(context.applicationContext.filesDir, fileName)
        return synchronized(writeLock) {
            if (!f.isFile || f.length() <= 0L) return@synchronized null
            runCatching { f.readText(Charsets.UTF_8).take(MAX_CHARS) }.getOrNull()?.takeIf { it.isNotBlank() }
        }
    }

    fun readLastCrash(context: Context): String? = readCrashFile(context, FILE_NAME)

    fun clearLastCrash(context: Context) {
        val dir = context.applicationContext.filesDir
        synchronized(writeLock) {
            runCatching { File(dir, FILE_NAME).delete() }
            runCatching { File(dir, HISTORY_FILE_NAME).delete() }
            runCatching {
                dir.listFiles { _, name ->
                    name.startsWith("last_crash.") && name.endsWith(".tmp")
                }?.forEach { tmp ->
                    runCatching { tmp.delete() }
                }
            }
        }
    }
}
