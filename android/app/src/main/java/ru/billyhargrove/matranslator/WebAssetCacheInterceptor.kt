package ru.billyhargrove.matranslator

import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import okhttp3.Request
import java.io.ByteArrayInputStream
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * Intercepts third-party telemetry (GTM/GA/ads) and serves MathAcademy static assets
 * (assets.mathacademy.com, img, graphics, MathJax fallback) through persistent SWR disk cache
 * backed by SharedNetworkStack.assetClient (IPv4-first CachingDns + HTTP/2).
 *
 * Safety invariants:
 * - Main WebView + ServiceWorker ONLY (NEVER attached to geminiWebView).
 * - Never intercepts main-frame HTML, POST/PUT/DELETE, api, auth, Stripe, or cdn-cgi.
 * - Rejects redirects and text/html responses so auth/Cloudflare walls are never cached.
 * - Always synthesizes ACAO: * and CORP: cross-origin for cross-origin fonts/scripts.
 */
class WebAssetCacheInterceptor(
    private val diskCache: StaticAssetDiskCache
) {

    private val swrExec = Executors.newFixedThreadPool(2) { r ->
        Thread(r, "mat-swr-refresh").apply { isDaemon = true }
    }
    private val swrInFlight = ConcurrentHashMap.newKeySet<String>()

    fun intercept(request: WebResourceRequest?): WebResourceResponse? {
        val req = request ?: return null
        val uri = req.url ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "https" && scheme != "http") return null
        val host = uri.host?.lowercase() ?: return null
        val path = uri.encodedPath?.lowercase().orEmpty()
        val method = req.method?.uppercase() ?: "GET"

        // 1. Block GTM / GA / ads telemetry (saves ~184 KB every 15 min + eliminates 2 TLS domains on LTE)
        if (host == "www.googletagmanager.com" || host == "googletagmanager.com") {
            return emptyOkJs()
        }
        if (ANALYTICS_DROP_HOSTS.any { host == it || host.endsWith(".$it") }) {
            return emptyNoContent()
        }
        if ((host == "www.mathacademy.com" || host == "mathacademy.com") &&
            method == "POST" && path == "/api/client-errors"
        ) {
            return emptyNoContent()
        }

        // 2. Strictly GET subresources only (never main frame, never POST/API/auth/Cloudflare)
        if (method != "GET") return null
        if (req.isForMainFrame) return null
        if (scheme != "https") return null
        if (!isCacheableStaticAsset(host, path, uri)) return null

        val urlStr = uri.toString()
        val isVersioned = !uri.getQueryParameter("v").isNullOrBlank() || host == "cdn.jsdelivr.net"
        val swrTtlMs = if (isVersioned) VERSIONED_SWR_MS else UNVERSIONED_SWR_MS

        val cached = diskCache.get(urlStr)
        if (cached != null) {
            val age = System.currentTimeMillis() - cached.storedAt
            if (age > swrTtlMs) {
                scheduleBackgroundRevalidate(urlStr, cached, sendCookies = needsCookies(host, path))
            }
            return buildResponse(cached.bytes, cached.mime)
        }

        // Cache miss -> fetch with retries on IOException over SharedNetworkStack
        val fetched = fetchUpstreamWithRetry(
            urlStr = urlStr,
            etag = null,
            lastModified = null,
            sendCookies = needsCookies(host, path),
            maxRetries = 2
        ) ?: return null

        if (fetched.notModified || fetched.bytes == null || fetched.mime == null) return null
        diskCache.put(urlStr, fetched.bytes, fetched.mime, fetched.etag, fetched.lastModified)
        return buildResponse(fetched.bytes, fetched.mime)
    }

    private fun needsCookies(host: String, path: String): Boolean {
        return (host == "www.mathacademy.com" || host == "mathacademy.com") && path.startsWith("/graphics/")
    }

    private fun isCacheableStaticAsset(host: String, path: String, uri: Uri): Boolean {
        if (path.contains("/cdn-cgi/") || path.startsWith("/api/")) return false
        if (host == "assets.mathacademy.com") {
            if (!uri.getQueryParameter("v").isNullOrBlank()) return true
            return STATIC_EXT_REGEX.containsMatchIn(path)
        }
        if (host == "www.mathacademy.com" || host == "mathacademy.com") {
            if (path.startsWith("/img/") || path.startsWith("/graphics/")) return true
            if ((path.startsWith("/css/") || path.startsWith("/js/") || path.startsWith("/fonts/")) &&
                STATIC_EXT_REGEX.containsMatchIn(path)
            ) return true
            return false
        }
        if (host == "cdn.jsdelivr.net" && path.startsWith("/npm/mathjax@3")) {
            return STATIC_EXT_REGEX.containsMatchIn(path)
        }
        return false
    }

    private data class FetchResult(
        val bytes: ByteArray? = null,
        val mime: String? = null,
        val etag: String? = null,
        val lastModified: String? = null,
        val notModified: Boolean = false
    )

    private fun scheduleBackgroundRevalidate(
        urlStr: String,
        cached: StaticAssetDiskCache.CachedAsset,
        sendCookies: Boolean
    ) {
        if (!swrInFlight.add(urlStr)) return
        try {
            swrExec.execute {
                try {
                    val res = fetchUpstreamWithRetry(
                        urlStr = urlStr,
                        etag = cached.etag,
                        lastModified = cached.lastModified,
                        sendCookies = sendCookies,
                        maxRetries = 1
                    ) ?: return@execute
                    if (res.notModified) {
                        diskCache.refreshTimestamp(urlStr, res.etag, res.lastModified)
                    } else if (res.bytes != null && res.mime != null) {
                        diskCache.put(urlStr, res.bytes, res.mime, res.etag, res.lastModified)
                    }
                } catch (_: Throwable) {
                } finally {
                    swrInFlight.remove(urlStr)
                }
            }
        } catch (_: Throwable) {
            swrInFlight.remove(urlStr)
        }
    }

    private fun fetchUpstreamWithRetry(
        urlStr: String,
        etag: String?,
        lastModified: String?,
        sendCookies: Boolean,
        maxRetries: Int
    ): FetchResult? {
        val cookie = if (sendCookies) {
            try { CookieManager.getInstance().getCookie(urlStr) } catch (_: Throwable) { null }
        } else null

        val rb = Request.Builder()
            .url(urlStr)
            .get()
            .header("Accept", "*/*")
        if (!etag.isNullOrBlank()) rb.header("If-None-Match", etag)
        if (!lastModified.isNullOrBlank()) rb.header("If-Modified-Since", lastModified)
        if (!cookie.isNullOrBlank()) rb.header("Cookie", cookie)
        val okReq = rb.build()

        val backoff = longArrayOf(1200L, 2800L)
        for (attempt in 0..maxRetries) {
            try {
                SharedNetworkStack.assetClient.newCall(okReq).execute().use { resp ->
                    if (resp.code == 304) {
                        return FetchResult(
                            etag = resp.header("ETag"),
                            lastModified = resp.header("Last-Modified"),
                            notModified = true
                        )
                    }
                    if (resp.code != 200) return null
                    val rawCt = resp.header("Content-Type")?.lowercase().orEmpty()
                    if (rawCt.startsWith("text/html")) return null
                    val mime = normalizeMime(rawCt, urlStr)
                    val bodyBytes = resp.body?.bytes() ?: return null
                    if (bodyBytes.isEmpty()) return null
                    // Guard against disguised HTML error pages
                    if (looksLikeHtml(bodyBytes)) return null
                    return FetchResult(
                        bytes = bodyBytes,
                        mime = mime,
                        etag = resp.header("ETag"),
                        lastModified = resp.header("Last-Modified")
                    )
                }
            } catch (_: IOException) {
                if (attempt < maxRetries) {
                    try {
                        Thread.sleep(backoff[attempt.coerceAtMost(backoff.lastIndex)])
                    } catch (_: InterruptedException) {
                        Thread.currentThread().interrupt()
                        return null
                    }
                }
            } catch (_: Throwable) {
                return null
            }
        }
        return null
    }

    private fun looksLikeHtml(bytes: ByteArray): Boolean {
        val len = bytes.size.coerceAtMost(64)
        val head = String(bytes, 0, len, Charsets.ISO_8859_1).trimStart().lowercase()
        return head.startsWith("<!doctype html") || head.startsWith("<html")
    }

    private fun normalizeMime(rawCt: String, url: String): String {
        val base = rawCt.substringBefore(';').trim()
        if (base.isNotEmpty() && base != "application/octet-stream") return base
        val clean = url.substringBefore('?').lowercase()
        return when {
            clean.endsWith(".js") -> "application/javascript"
            clean.endsWith(".css") -> "text/css"
            clean.endsWith(".woff2") -> "font/woff2"
            clean.endsWith(".woff") -> "font/woff"
            clean.endsWith(".ttf") -> "font/ttf"
            clean.endsWith(".svg") -> "image/svg+xml"
            clean.endsWith(".png") -> "image/png"
            clean.endsWith(".jpg") || clean.endsWith(".jpeg") -> "image/jpeg"
            clean.endsWith(".webp") -> "image/webp"
            clean.endsWith(".gif") -> "image/gif"
            clean.endsWith(".ico") -> "image/x-icon"
            else -> "application/octet-stream"
        }
    }

    private fun buildResponse(bytes: ByteArray, mime: String): WebResourceResponse {
        val isText = mime.startsWith("text/") || mime == "application/javascript" || mime == "image/svg+xml"
        return WebResourceResponse(
            mime,
            if (isText) "utf-8" else null,
            200,
            "OK",
            STATIC_HEADERS,
            ByteArrayInputStream(bytes)
        )
    }

    private fun emptyOkJs(): WebResourceResponse = WebResourceResponse(
        "application/javascript",
        "utf-8",
        200,
        "OK",
        EMPTY_JS_HEADERS,
        ByteArrayInputStream(EMPTY_JS_BYTES)
    )

    private fun emptyNoContent(): WebResourceResponse = WebResourceResponse(
        "text/plain",
        "utf-8",
        204,
        "No Content",
        NO_CONTENT_HEADERS,
        ByteArrayInputStream(ByteArray(0))
    )

    companion object {
        private const val VERSIONED_SWR_MS = 7L * 24L * 60L * 60L * 1000L
        private const val UNVERSIONED_SWR_MS = 24L * 60L * 60L * 1000L
        private val EMPTY_JS_BYTES = "/* blocked telemetry */".toByteArray(Charsets.UTF_8)
        private val STATIC_EXT_REGEX = Regex("""\.(?:js|css|woff2?|ttf|otf|svg|png|jpe?g|gif|webp|ico)$""")
        private val ANALYTICS_DROP_HOSTS = listOf(
            "google-analytics.com",
            "analytics.google.com",
            "doubleclick.net",
            "googleadservices.com",
            "googlesyndication.com",
            "adservice.google.com"
        )
        private val STATIC_HEADERS = mapOf(
            "Cache-Control" to "public, max-age=86400",
            "Access-Control-Allow-Origin" to "*",
            "Cross-Origin-Resource-Policy" to "cross-origin",
            "X-Content-Type-Options" to "nosniff"
        )
        private val EMPTY_JS_HEADERS = mapOf(
            "Cache-Control" to "public, max-age=31536000, immutable",
            "Access-Control-Allow-Origin" to "*",
            "Cross-Origin-Resource-Policy" to "cross-origin"
        )
        private val NO_CONTENT_HEADERS = mapOf(
            "Cache-Control" to "no-store",
            "Access-Control-Allow-Origin" to "*"
        )
    }
}
