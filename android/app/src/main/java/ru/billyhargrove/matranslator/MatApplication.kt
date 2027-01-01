package ru.billyhargrove.matranslator

import android.app.ActivityManager
import android.app.Application
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Log
import androidx.appcompat.app.AppCompatDelegate
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.StorageController
import org.mozilla.geckoview.WebExtension
import java.io.File
import java.net.InetAddress
import java.util.concurrent.atomic.AtomicBoolean

class MatApplication : Application() {

    companion object {
        const val BUILTIN_EXT_URI = "resource://android/assets/mat-ext/"
        const val BUILTIN_EXT_ID = "mat-android@billyhargrove.ru"
    }

    @Volatile
    var isMainAppProcess: Boolean = false
        private set

    lateinit var prefs: Prefs
        private set

    lateinit var cacheDb: TranslationCacheDb
        private set

    lateinit var engine: TranslationEngine
        private set

    lateinit var inkDraftStore: InkDraftStore
        private set

    lateinit var geckoRuntime: GeckoRuntime
        private set

    @Volatile
    var startupError: Throwable? = null
        private set

    @Volatile
    var builtInExt: WebExtension? = null
        private set

    @Volatile
    var extError: Throwable? = null
        private set

    val isExtTerminalFailure: Boolean
        get() = synchronized(extLock) { extTerminalFailure }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val extLock = Any()
    private val extListeners = mutableListOf<(WebExtension) -> Unit>()
    private val extSettledListeners = mutableListOf<(WebExtension?) -> Unit>()
    private var extFailed = false
    private var extTerminalFailure = false
    @Volatile
    private var extInstallStartMs = 0L

    override fun onCreate() {
        super.onCreate()
        val procName = currentProcessName()
        isMainAppProcess = (procName == packageName)
        if (!isMainAppProcess) {
            // CRITICAL: GeckoView spawns :tab0..N, :gpu, :socket, :utility, :crashhelper in this APK.
            // Never init GeckoRuntime, SQLite, or OkHttp prewarm inside child processes!
            return
        }
        CrashReporter.install(this, procName)

        try {
            prefs = Prefs(this)
            runCatching {
                val mode = if (prefs.darkMode) {
                    AppCompatDelegate.MODE_NIGHT_YES
                } else {
                    AppCompatDelegate.MODE_NIGHT_NO
                }
                if (AppCompatDelegate.getDefaultNightMode() != mode) {
                    AppCompatDelegate.setDefaultNightMode(mode)
                }
            }
            cacheDb = TranslationCacheDb(this)
            engine = TranslationEngine(prefs, cacheDb)
            inkDraftStore = InkDraftStore(this)
            geckoRuntime = GeckoRuntimeFactory.create(this, prefs)
            geckoRuntime.delegate = GeckoRuntime.Delegate {
                CrashReporter.recordException(
                    this@MatApplication,
                    packageName,
                    "GeckoRuntime.onShutdown",
                    IllegalStateException("GeckoRuntime exited unexpectedly")
                )
                Process.killProcess(Process.myPid())
            }
            installBuiltInExtension()
        } catch (t: Throwable) {
            startupError = t
            CrashReporter.recordException(this, procName, "MatApplication.onCreate", t)
            return
        }

        Thread({
            Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
            try { prefs.geminiModel } catch (_: Throwable) {}
            val cm = getSystemService(ConnectivityManager::class.java)
            val online = runCatching {
                cm?.getNetworkCapabilities(cm.activeNetwork)
                    ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
            }.getOrDefault(false)
            SharedNetworkStack.networkAvailable = online
            if (online) {
                try { SharedNetworkStack.prewarm(true) } catch (_: Throwable) {}
                // Warm Android netd OS DNS cache during GeckoRuntime/WebExtension startup gate
                // so mainSession.loadUri() avoids a cold DNS RTT over lossy LTE/VPN.
                runCatching { InetAddress.getAllByName("www.mathacademy.com") }
                runCatching { InetAddress.getAllByName("assets.mathacademy.com") }
            }
            cleanupLegacyWebViewCachesOnce()
        }, "mat-net-prewarm").apply { isDaemon = true }.start()

        Thread({
            Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
            try { cacheDb.warmUp(6000) } catch (_: Throwable) {}
        }, "mat-db-warmup").apply { isDaemon = true }.start()
    }

    private fun completeBuiltInExt(ext: WebExtension) {
        prefs.lastBuiltInExtVer = BuildConfig.VERSION_CODE
        val pendingReady: List<(WebExtension) -> Unit>
        val pendingSettled: List<(WebExtension?) -> Unit>
        val hadRetry: Boolean
        synchronized(extLock) {
            builtInExt = ext
            extError = null
            hadRetry = extFailed
            pendingReady = extListeners.toList()
            pendingSettled = extSettledListeners.toList()
            extListeners.clear()
            extSettledListeners.clear()
        }
        if (BuildConfig.DEBUG) {
            val elapsedMs = (SystemClock.elapsedRealtime() - extInstallStartMs).coerceAtLeast(0L)
            Log.d("MATExt", "Built-in extension ready in ${elapsedMs}ms (retry=$hadRetry)")
        }
        val deliver = {
            pendingReady.forEach { cb -> runCatching { cb(ext) } }
            pendingSettled.forEach { cb -> runCatching { cb(ext) } }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            deliver()
        } else {
            mainHandler.post(deliver)
        }
    }

    private fun failBuiltInExtTerminal(err: Throwable?) {
        val resolvedErr = err ?: IllegalStateException("null WebExtension")
        val pendingSettled: List<(WebExtension?) -> Unit>
        synchronized(extLock) {
            if (builtInExt != null || extTerminalFailure) return
            extError = resolvedErr
            extTerminalFailure = true
            extListeners.clear()
            pendingSettled = extSettledListeners.toList()
            extSettledListeners.clear()
        }
        Log.e("MATExt", "Built-in extension install failed permanently", resolvedErr)
        CrashReporter.recordException(this, packageName, "MatApplication.installBuiltInExtension", resolvedErr)
        if (pendingSettled.isNotEmpty()) {
            if (Looper.myLooper() == Looper.getMainLooper()) {
                pendingSettled.forEach { cb -> runCatching { cb(null) } }
            } else {
                mainHandler.post { pendingSettled.forEach { cb -> runCatching { cb(null) } } }
            }
        }
    }

    private fun installBuiltInExtension() {
        extInstallStartMs = SystemClock.elapsedRealtime()
        val forceReinstall = BuildConfig.DEBUG || prefs.lastBuiltInExtVer != BuildConfig.VERSION_CODE
        val result: GeckoResult<WebExtension> = if (forceReinstall) {
            geckoRuntime.webExtensionController.installBuiltIn(BUILTIN_EXT_URI)
        } else {
            geckoRuntime.webExtensionController.ensureBuiltIn(BUILTIN_EXT_URI, BUILTIN_EXT_ID)
        }
        val onError: (Throwable?) -> Unit = { err ->
            Log.e("MATExt", "Built-in extension install failed", err)
            val shouldRetry = synchronized(extLock) {
                if (extFailed) false else { extFailed = true; true }
            }
            if (shouldRetry) {
                mainHandler.postDelayed({
                    runCatching {
                        geckoRuntime.webExtensionController.installBuiltIn(BUILTIN_EXT_URI).accept(
                            { ext ->
                                when {
                                    ext == null -> failBuiltInExtTerminal(IllegalStateException("null WebExtension on retry"))
                                    ext.metaData?.enabled == false -> failBuiltInExtTerminal(IllegalStateException("Built-in extension disabled after retry"))
                                    else -> completeBuiltInExt(ext)
                                }
                            },
                            { retryErr -> failBuiltInExtTerminal(retryErr) }
                        )
                    }.onFailure { t ->
                        failBuiltInExtTerminal(t)
                    }
                }, 180L)
            } else {
                failBuiltInExtTerminal(err)
            }
        }
        result.accept(
            { ext ->
                when {
                    ext == null -> onError(IllegalStateException("null WebExtension"))
                    ext.metaData?.enabled == false -> onError(IllegalStateException("Built-in extension disabled"))
                    else -> completeBuiltInExt(ext)
                }
            },
            { err -> onError(err) }
        )
    }

    fun whenBuiltInExtReady(onReady: (WebExtension) -> Unit): () -> Unit {
        val cancelled = AtomicBoolean(false)
        val wrapped: (WebExtension) -> Unit = { ext ->
            if (!cancelled.get()) onReady(ext)
        }
        val existing: WebExtension? = synchronized(extLock) {
            val cur = builtInExt
            if (cur != null) {
                cur
            } else {
                if (!extTerminalFailure) extListeners.add(wrapped)
                null
            }
        }
        if (existing != null) {
            if (Looper.myLooper() == Looper.getMainLooper()) {
                wrapped(existing)
            } else {
                mainHandler.post { wrapped(existing) }
            }
        }
        return {
            if (cancelled.compareAndSet(false, true)) {
                synchronized(extLock) { extListeners.remove(wrapped) }
            }
        }
    }

    fun whenBuiltInExtSettled(onSettled: (WebExtension?) -> Unit): () -> Unit {
        val cancelled = AtomicBoolean(false)
        val wrapped: (WebExtension?) -> Unit = { ext ->
            if (!cancelled.get()) onSettled(ext)
        }
        var alreadySettled = false
        var existing: WebExtension? = null
        synchronized(extLock) {
            val cur = builtInExt
            when {
                cur != null -> {
                    alreadySettled = true
                    existing = cur
                }
                extTerminalFailure -> {
                    alreadySettled = true
                    existing = null
                }
                else -> {
                    extSettledListeners.add(wrapped)
                }
            }
        }
        if (alreadySettled) {
            if (Looper.myLooper() == Looper.getMainLooper()) {
                wrapped(existing)
            } else {
                mainHandler.post { wrapped(existing) }
            }
        }
        return {
            if (cancelled.compareAndSet(false, true)) {
                synchronized(extLock) { extSettledListeners.remove(wrapped) }
            }
        }
    }

    private fun cleanupLegacyWebViewCachesOnce() {
        runCatching { File(filesDir, "geckoview-config.yaml").delete() }
        val marker = File(filesDir, ".gecko_legacy_cleaned_v1")
        if (marker.exists()) return
        runCatching {
            File(cacheDir, "web_assets").deleteRecursively()
            deleteDatabase("mat_web_assets.db")
            marker.writeText("1")
        }
    }

    @Suppress("DEPRECATION")
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (!isMainAppProcess) return
        // Android trim levels: RUNNING_LOW(10) < RUNNING_CRITICAL(15) < UI_HIDDEN(20) < BACKGROUND(40) < MODERATE(60) < COMPLETE(80).
        // Do NOT wipe warmed LRU / ink drafts on routine app-switch (TRIM_MEMORY_UI_HIDDEN = 20)!
        if (level >= TRIM_MEMORY_UI_HIDDEN || level == TRIM_MEMORY_RUNNING_CRITICAL) {
            runCatching { SharedNetworkStack.evictIdleAsync() }
        }
        val critical = level == TRIM_MEMORY_RUNNING_CRITICAL || level >= TRIM_MEMORY_COMPLETE
        val moderate = level == TRIM_MEMORY_RUNNING_LOW || level >= TRIM_MEMORY_BACKGROUND
        if (critical || moderate) {
            if (::cacheDb.isInitialized) {
                runCatching { cacheDb.trimMemory(if (critical) 1024 else 2500) }
            }
            val trimInk = critical || level >= TRIM_MEMORY_BACKGROUND
            if (::inkDraftStore.isInitialized && trimInk) {
                runCatching { inkDraftStore.trimMemory() }
            }
        }
        // NEVER clear StorageController.ClearFlags.NETWORK_CACHE — the 256MB HTTP disk cache is vital on LTE!
        if ((critical || level >= TRIM_MEMORY_MODERATE) && ::geckoRuntime.isInitialized) {
            runCatching {
                geckoRuntime.storageController.clearData(StorageController.ClearFlags.IMAGE_CACHE)
            }
        }
    }

    @Suppress("DEPRECATION")
    override fun onLowMemory() {
        super.onLowMemory()
        if (!isMainAppProcess) return
        runCatching { SharedNetworkStack.evictIdleAsync() }
        if (::cacheDb.isInitialized) runCatching { cacheDb.trimMemory(1024) }
        if (::inkDraftStore.isInitialized) runCatching { inkDraftStore.trimMemory() }
        if (::geckoRuntime.isInitialized) {
            runCatching {
                geckoRuntime.storageController.clearData(StorageController.ClearFlags.IMAGE_CACHE)
            }
        }
    }

    private fun currentProcessName(): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return getProcessName()
        }
        val fromProc = runCatching {
            File("/proc/self/cmdline").readText().substringBefore('\u0000').trim()
        }.getOrNull()?.takeIf { it.isNotEmpty() }
        if (fromProc != null) return fromProc

        val procs = runCatching {
            getSystemService(ActivityManager::class.java)?.runningAppProcesses
        }.getOrNull()
        if (procs.isNullOrEmpty()) {
            return packageName
        }
        return procs.firstOrNull { it.pid == Process.myPid() }
            ?.processName
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            .orEmpty()
    }
}
