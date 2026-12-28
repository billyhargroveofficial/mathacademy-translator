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
import androidx.webkit.WebViewStartUpConfig
import java.util.concurrent.Executors

class MatApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        // 1. Warm SharedPreferences XML asynchronously before MainActivity.onCreate()
        getSharedPreferences("mat_prefs", MODE_PRIVATE)
        // 2. Kick off two-phase asset preload off UI thread immediately
        MatAssetStore.preloadAsync(this)

        // 3. Async WebView Chromium startup + renderer warm-up + preconnect
        try {
            val startupExec = Executors.newSingleThreadExecutor { r ->
                Thread(r, "mat-wv-startup").apply { isDaemon = true }
            }
            val cfg = WebViewStartUpConfig.Builder(startupExec).build()
            WebViewCompat.startUpWebView(
                this,
                cfg,
                WebViewCompat.WebViewStartUpCallback {
                    startupExec.shutdown()
                    try {
                        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                            val profile = ProfileStore.getInstance().getOrCreateProfile(Profile.DEFAULT_PROFILE_NAME)
                            if (WebViewFeature.isFeatureSupported(WebViewFeature.WARM_UP_RENDERER_PROCESS)) {
                                profile.warmUpRendererProcess()
                            }
                            if (WebViewFeature.isFeatureSupported(WebViewFeature.PRECONNECT)) {
                                profile.preconnect("https://www.mathacademy.com")
                            }
                        }
                    } catch (_: Throwable) {
                    }
                }
            )
        } catch (_: Throwable) {
        }

        // 4. Intercept /__mat_assets__/ even if a site installs a ServiceWorker
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_BASIC_USAGE) &&
                WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_SHOULD_INTERCEPT_REQUEST)
            ) {
                ServiceWorkerControllerCompat.getInstance().setServiceWorkerClient(
                    object : ServiceWorkerClientCompat() {
                        override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? {
                            return MatAssetStore.intercept(request)
                        }
                    }
                )
            }
        } catch (_: Throwable) {
        }
    }
}
