package ru.billyhargrove.matranslator

import android.content.Context
import org.mozilla.geckoview.ContentBlocking
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoRuntimeSettings
import org.mozilla.geckoview.GeckoStartupPrefs

internal object GeckoRuntimeFactory {

    fun create(appContext: Context, prefs: Prefs): GeckoRuntime {
        val contentBlocking = ContentBlocking.Settings.Builder()
            .antiTracking(ContentBlocking.AntiTracking.NONE)
            .safeBrowsing(ContentBlocking.SafeBrowsing.NONE)
            .safeBrowsingProviders()
            .enhancedTrackingProtectionLevel(ContentBlocking.EtpLevel.NONE)
            .cookieBehavior(ContentBlocking.CookieBehavior.ACCEPT_ALL)
            .cookieBannerHandlingMode(ContentBlocking.CookieBannerMode.COOKIE_BANNER_MODE_DISABLED)
            .build()

        val colorScheme = if (prefs.darkMode) {
            GeckoRuntimeSettings.COLOR_SCHEME_DARK
        } else {
            GeckoRuntimeSettings.COLOR_SCHEME_LIGHT
        }

        val settings = GeckoRuntimeSettings.Builder()
            .javaScriptEnabled(true)
            .webFontsEnabled(true)
            .extensionsProcessEnabled(false)
            .extensionsWebAPIEnabled(false)
            .fissionEnabled(false)
            .contentBlocking(contentBlocking)
            .preferredColorScheme(colorScheme)
            .consoleOutput(false)
            .debugLogging(BuildConfig.DEBUG)
            .remoteDebuggingEnabled(BuildConfig.DEBUG)
            .aboutConfigEnabled(false)
            .doubleTapZoomingEnabled(false)
            .inputAutoZoomEnabled(false)
            .forceUserScalableEnabled(false)
            .fontInflation(false)
            .automaticFontSizeAdjustment(false)
            .fontSizeFactor(1.0f)
            .lowMemoryDetection(true)
            .trustedRecursiveResolverMode(GeckoRuntimeSettings.TRR_MODE_DISABLED)
            .largeKeepaliveFactor(3)
            .translationsOfferPopup(false)
            .loginAutofillEnabled(false)
            .glMsaaLevel(0)
            .useMaxScreenDepth(false)
            .build()
            .apply {
                setFetchPriorityEnabled(true)
                setPostQuantumKeyExchangeEnabled(false)
                setParallelMarkingEnabled(true)
                setDohAutoselectEnabled(false)
                GeckoStartupPrefs.setProcessCount(this, 2)
                applyLteAndHarmonyPrefs(this)
            }

        return GeckoRuntime.create(appContext, settings)
    }

    /**
     * Populates all LTE/VPN/cache/WebRender/HarmonyOS startup prefs directly into
     * GeckoRuntimeSettings.mPrefs (via GeckoStartupPrefs -> RuntimeSettings$Pref),
     * completely avoiding configFilePath() / DebugConfig.fromFile() / SnakeYAML.
     */
    private fun applyLteAndHarmonyPrefs(s: GeckoRuntimeSettings) {
        // Kill HTTP/3 QUIC (verified pref name in libxul.so: NO trailing 'd')
        GeckoStartupPrefs.putBoolean(s, "network.http.http3.enable", false)
        GeckoStartupPrefs.putBoolean(s, "network.http.http3.enable_0rtt", false)
        GeckoStartupPrefs.putBoolean(s, "network.dns.http3_echconfig.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "network.http.altsvc.enabled", false)

        // IPv4-first & resilient DNS cache; disable API 29+ TYPE 65 HTTPS-RR/ECH over lossy VPN.
        // Intentionally disable IPv6 to prevent IPv6 blackholes over IPv4-only WebRTC VPN tunnels.
        GeckoStartupPrefs.putBoolean(s, "network.dns.disableIPv6", true)
        GeckoStartupPrefs.putBoolean(s, "network.http.fast-fallback-to-IPv4", true)
        GeckoStartupPrefs.putBoolean(s, "network.dns.echconfig.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "network.dns.native_https_query", false)
        GeckoStartupPrefs.putBoolean(s, "network.dns.upgrade_with_https_rr", false)
        GeckoStartupPrefs.putBoolean(s, "network.dns.use_https_rr_as_altsvc", false)
        GeckoStartupPrefs.putInt(s, "network.dnsCacheEntries", 400)
        GeckoStartupPrefs.putInt(s, "network.dnsCacheExpiration", 600)
        GeckoStartupPrefs.putInt(s, "network.dnsCacheExpirationGracePeriod", 3600)
        GeckoStartupPrefs.putBoolean(s, "network.dns.disablePrefetch", true)
        GeckoStartupPrefs.putBoolean(s, "network.dns.disablePrefetchFromHTTPS", true)

        // HTTP/2 over TCP + keepalive tuned for 30-40% loss & 3-5s blackouts
        GeckoStartupPrefs.putInt(s, "network.buffer.cache.size", 65536)
        GeckoStartupPrefs.putInt(s, "network.buffer.cache.count", 32)
        GeckoStartupPrefs.putBoolean(s, "network.http.http2.enabled", true)
        GeckoStartupPrefs.putInt(s, "network.http.http2.ping-threshold", 30)
        GeckoStartupPrefs.putInt(s, "network.http.http2.ping-timeout", 18)
        GeckoStartupPrefs.putInt(s, "network.http.http2.default-hpack-buffer", 16384)
        GeckoStartupPrefs.putBoolean(s, "network.http.pacing.requests.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "network.http.tailing.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "network.http.rcwn.enabled", false)
        GeckoStartupPrefs.putInt(s, "network.http.max-connections", 48)
        GeckoStartupPrefs.putInt(s, "network.http.max-persistent-connections-per-server", 4)
        GeckoStartupPrefs.putInt(s, "network.http.max-urgent-start-excessive-connections-per-host", 2)
        GeckoStartupPrefs.putInt(s, "network.http.keep-alive.timeout", 180)
        GeckoStartupPrefs.putInt(s, "network.http.connection-timeout", 45)
        GeckoStartupPrefs.putInt(s, "network.http.connection-retry-timeout", 1500)
        GeckoStartupPrefs.putInt(s, "network.http.response.timeout", 90)
        GeckoStartupPrefs.putInt(s, "network.http.speculative-parallel-limit", 0)
        GeckoStartupPrefs.putBoolean(s, "network.prefetch-next", false)
        GeckoStartupPrefs.putBoolean(s, "network.predictor.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "network.predictor.enable-prefetch", false)
        GeckoStartupPrefs.putBoolean(s, "network.tcp.keepalive.enabled", true)
        GeckoStartupPrefs.putInt(s, "network.tcp.keepalive.idle_time", 45)
        GeckoStartupPrefs.putInt(s, "network.tcp.keepalive.retry_interval", 5)
        GeckoStartupPrefs.putInt(s, "network.tcp.keepalive.probe_count", 4)
        GeckoStartupPrefs.putInt(s, "network.http.tcp_keepalive.short_lived_idle_time", 20)
        GeckoStartupPrefs.putInt(s, "network.http.tcp_keepalive.long_lived_idle_time", 45)
        GeckoStartupPrefs.putInt(s, "security.OCSP.enabled", 0)
        GeckoStartupPrefs.putBoolean(s, "security.OCSP.require", false)

        // 256 MiB persistent HTTP disk cache + 2 MiB metadata RAM + 32 MiB bounded RAM cache
        GeckoStartupPrefs.putBoolean(s, "browser.cache.disk.enable", true)
        GeckoStartupPrefs.putBoolean(s, "browser.cache.disk.smart_size.enabled", false)
        GeckoStartupPrefs.putInt(s, "browser.cache.disk.capacity", 262144)
        GeckoStartupPrefs.putInt(s, "browser.cache.disk.max_entry_size", 51200)
        GeckoStartupPrefs.putInt(s, "browser.cache.disk.metadata_memory_limit", 2048)
        GeckoStartupPrefs.putInt(s, "browser.cache.disk.free_space_soft_limit", 65536)
        GeckoStartupPrefs.putInt(s, "browser.cache.disk.free_space_hard_limit", 16384)
        GeckoStartupPrefs.putBoolean(s, "browser.cache.disk_cache_ssl", true)
        GeckoStartupPrefs.putBoolean(s, "browser.cache.memory.enable", true)
        GeckoStartupPrefs.putInt(s, "browser.cache.memory.capacity", 32768)
        GeckoStartupPrefs.putInt(s, "browser.cache.memory.max_entry_size", 4096)

        // Zero background Mozilla telemetry / SafeBrowsing / captive-portal traffic
        GeckoStartupPrefs.putBoolean(s, "toolkit.telemetry.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "toolkit.telemetry.unified", false)
        GeckoStartupPrefs.putBoolean(s, "toolkit.telemetry.archive.enabled", false)
        GeckoStartupPrefs.putString(s, "toolkit.telemetry.server", "")
        GeckoStartupPrefs.putBoolean(s, "datareporting.healthreport.uploadEnabled", false)
        GeckoStartupPrefs.putBoolean(s, "datareporting.policy.dataSubmissionEnabled", false)
        GeckoStartupPrefs.putBoolean(s, "network.captive-portal-service.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "network.connectivity-service.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "network.tickle-wifi.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "browser.safebrowsing.downloads.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "browser.safebrowsing.downloads.remote.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "browser.safebrowsing.features.malware.update", false)
        GeckoStartupPrefs.putBoolean(s, "browser.safebrowsing.features.phishing.update", false)
        GeckoStartupPrefs.putBoolean(s, "browser.safebrowsing.features.cryptomining.update", false)
        GeckoStartupPrefs.putBoolean(s, "browser.safebrowsing.features.fingerprinting.update", false)
        GeckoStartupPrefs.putBoolean(s, "browser.safebrowsing.features.trackingAnnotation.update", false)
        GeckoStartupPrefs.putBoolean(s, "browser.safebrowsing.features.trackingProtection.update", false)
        GeckoStartupPrefs.putString(s, "browser.safebrowsing.provider.mozilla.updateURL", "")
        GeckoStartupPrefs.putString(s, "browser.safebrowsing.provider.mozilla.gethashURL", "")
        GeckoStartupPrefs.putBoolean(s, "extensions.update.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "extensions.systemAddon.update.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "extensions.getAddons.cache.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "browser.translations.enable", false)
        GeckoStartupPrefs.putBoolean(s, "browser.send_pings", false)
        GeckoStartupPrefs.putBoolean(s, "beacon.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "geo.enabled", false)
        GeckoStartupPrefs.putBoolean(s, "security.remote_settings.intermediates.enabled", false)
        // UpdateTimerManager clamps to maxInterval = 86400
        GeckoStartupPrefs.putInt(s, "services.settings.poll_interval", 86400)

        // HarmonyOS MatePad 12X process & memory tuning (<= 2 web content processes, no Fission)
        GeckoStartupPrefs.putInt(s, "dom.ipc.keepProcessesAlive.web", 0)
        GeckoStartupPrefs.putBoolean(s, "dom.ipc.processPrelaunch.enabled", false)
        GeckoStartupPrefs.putInt(s, "dom.min_background_timeout_value", 1000)
        GeckoStartupPrefs.putBoolean(s, "dom.timeout.enable_budget_timer_throttling", true)
        GeckoStartupPrefs.putInt(s, "browser.sessionhistory.max_total_viewers", 1)
        GeckoStartupPrefs.putInt(s, "browser.sessionhistory.max_entries", 25)
        GeckoStartupPrefs.putInt(s, "image.mem.surfacecache.max_size_kb", 65536)
        GeckoStartupPrefs.putInt(s, "media.memory_cache_max_size", 8192)
        GeckoStartupPrefs.putInt(s, "media.memory_caches_combined_limit_kb", 16384)
        GeckoStartupPrefs.putInt(s, "javascript.options.mem.gc_incremental_slice_ms", 4)

        // Hardware WebRender + native 144Hz Choreographer vsync (lazy shader disk cache)
        GeckoStartupPrefs.putBoolean(s, "gfx.webrender.all", true)
        GeckoStartupPrefs.putBoolean(s, "gfx.webrender.multithreading", true)
        GeckoStartupPrefs.putBoolean(s, "gfx.webrender.pbo-uploads", true)
        GeckoStartupPrefs.putBoolean(s, "gfx.webrender.precache-shaders", false)
        GeckoStartupPrefs.putBoolean(s, "gfx.webrender.program-binary-disk", true)
        GeckoStartupPrefs.putInt(s, "layout.frame_rate", -1)
    }
}
