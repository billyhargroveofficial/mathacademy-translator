package ru.billyhargrove.matranslator

import android.app.Application
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import androidx.webkit.Profile
import androidx.webkit.ProfileStore
import androidx.webkit.ServiceWorkerClientCompat
import androidx.webkit.ServiceWorkerControllerCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import androidx.webkit.WebViewOutcomeReceiver
import androidx.webkit.WebViewStartUpConfig
import androidx.webkit.WebViewStartUpResult
import androidx.webkit.WebViewStartupException
import java.io.ByteArrayInputStream
import java.security.SecureRandom
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class MatApplication : Application() {

    lateinit var prefs: Prefs
        private set

    lateinit var cacheDb: TranslationCacheDb
        private set

    lateinit var engine: TranslationEngine
        private set

    lateinit var assetDiskCache: StaticAssetDiskCache
        private set

    lateinit var assetInterceptor: WebAssetCacheInterceptor
        private set

    lateinit var inkDraftStore: InkDraftStore
        private set

    lateinit var bridgeToken: String
        private set

    @Volatile
    var allowGeminiNetwork: Boolean = false

    private val swWired = AtomicBoolean(false)

    override fun onCreate() {
        super.onCreate()

        val bytes = ByteArray(16)
        SecureRandom().nextBytes(bytes)
        bridgeToken = bytes.joinToString("") { "%02x".format(it) }

        prefs = Prefs(this)
        cacheDb = TranslationCacheDb(this)
        engine = TranslationEngine(prefs, cacheDb)
        assetDiskCache = StaticAssetDiskCache(this)
        assetInterceptor = WebAssetCacheInterceptor(assetDiskCache)
        inkDraftStore = InkDraftStore(this)

        MatAssetStore.preloadAsync(this, bridgeToken)

        // Warm up 6000 hottest translation fragments + DNS/H2 sockets right on app startup
        val bgWarm = Thread({
            try { cacheDb.warmUp(6000) } catch (_: Throwable) {}
            try { SharedNetworkStack.prewarm() } catch (_: Throwable) {}
        }, "mat-app-warmup")
        bgWarm.isDaemon = true
        bgWarm.start()

        val startupExec = Executors.newSingleThreadExecutor { r ->
            Thread(r, "mat-wv-startup").apply { isDaemon = true }
        }
        val completed = AtomicBoolean(false)
        fun finishStartup(runReady: Boolean) {
            if (!completed.compareAndSet(false, true)) return
            try { startupExec.shutdown() } catch (_: Throwable) {}
            if (runReady) onWebViewReady()
        }

        val safeExec = Executor { task ->
            try {
                startupExec.execute {
                    try {
                        task.run()
                    } catch (_: Throwable) {
                        finishStartup(runReady = false)
                    }
                }
            } catch (_: Throwable) {
                finishStartup(runReady = false)
            }
        }
        try {
            val cfg = WebViewStartUpConfig.Builder(safeExec).build()
            WebViewCompat.startUpWebView(
                this,
                cfg,
                object : WebViewOutcomeReceiver<WebViewStartUpResult, WebViewStartupException> {
                    override fun onResult(result: WebViewStartUpResult) {
                        finishStartup(runReady = true)
                    }

                    override fun onError(error: WebViewStartupException) {
                        finishStartup(runReady = false)
                    }
                }
            )
        } catch (_: Throwable) {
            finishStartup(runReady = false)
        }
    }

    fun ensureServiceWorkerClient() {
        if (!swWired.compareAndSet(false, true)) return
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_BASIC_USAGE) &&
                WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_SHOULD_INTERCEPT_REQUEST)
            ) {
                ServiceWorkerControllerCompat.getInstance().setServiceWorkerClient(
                    object : ServiceWorkerClientCompat() {
                        override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? {
                            val host = request.url?.host?.lowercase()
                            // Stop hidden Gemini Service Worker from draining LTE when Gemini panel is closed
                            if (!allowGeminiNetwork && host != null && isGeminiBgHost(host)) {
                                return WebResourceResponse(
                                    "text/plain",
                                    "utf-8",
                                    204,
                                    "No Content",
                                    mapOf("Cache-Control" to "no-store"),
                                    ByteArrayInputStream(ByteArray(0))
                                )
                            }
                            return MatAssetStore.intercept(request) ?: assetInterceptor.intercept(request)
                        }
                    }
                )
            }
        } catch (_: Throwable) {
            swWired.set(false)
        }
    }

    private fun isGeminiBgHost(host: String): Boolean {
        return host == "gemini.google.com" ||
            host == "bard.google.com" ||
            host == "ogs.google.com" ||
            host.endsWith(".gemini.google.com")
    }

    private fun onWebViewReady() {
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                val profile = ProfileStore.getInstance().getOrCreateProfile(Profile.DEFAULT_PROFILE_NAME)
                if (WebViewFeature.isFeatureSupported(WebViewFeature.PRECONNECT)) {
                    profile.preconnect("https://www.mathacademy.com")
                }
            }
        } catch (_: Throwable) {
        }
        ensureServiceWorkerClient()
    }
}
