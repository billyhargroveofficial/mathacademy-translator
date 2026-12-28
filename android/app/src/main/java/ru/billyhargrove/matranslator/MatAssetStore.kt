package ru.billyhargrove.matranslator

import android.content.Context
import android.content.res.AssetManager
import android.os.Process
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.CRC32

/**
 * Process-wide, two-phase background asset preloader and virtual same-origin HTTP asset server.
 *
 * Phase 1 (~3-5 ms): Builds MathAcademy & arXiv DOCUMENT_START_SCRIPT strings off the UI thread.
 * Phase 2 (~5-10 ms): Builds raw UTF-8 JS/CSS ByteArray bundles for shouldInterceptRequest +
 *                     computes content-hashed assetVersionTag for immutable Chromium/V8 caching.
 * WOFF2 fonts: Loaded lazily on first font request and cached raw (never Base64-inlined).
 */
object MatAssetStore {

    const val VIRTUAL_PREFIX = "/__mat_assets__/"

    private val started = AtomicBoolean(false)
    private val docStartLatch = CountDownLatch(1)
    private val bundlesLatch = CountDownLatch(1)

    @Volatile private var appAssets: AssetManager? = null

    @Volatile private var docStartMa: String = ""
    @Volatile private var docStartArxiv: String = ""
    @Volatile private var versionTag: String = "v${BuildConfig.VERSION_CODE}"

    private val staticBundles = ConcurrentHashMap<String, AssetEntry>()
    private val fontCache = ConcurrentHashMap<String, ByteArray>()
    private val safeFontNameRegex = Regex("""^[A-Za-z0-9_-]+\.woff2$""")

    private class AssetEntry(
        val bytes: ByteArray,
        val mimeType: String,
        val encoding: String?
    )

    private val IMMUTABLE_HEADERS = mapOf(
        "Cache-Control" to "public, max-age=31536000, immutable",
        "Access-Control-Allow-Origin" to "*",
        "X-Content-Type-Options" to "nosniff"
    )

    private val NOT_FOUND_HEADERS = mapOf(
        "Cache-Control" to "no-store"
    )

    fun preloadAsync(context: Context) {
        val am = context.applicationContext.assets
        appAssets = am
        if (!started.compareAndSet(false, true)) return

        val thread = Thread({
            try {
                Process.setThreadPriority(Process.THREAD_PRIORITY_MORE_FAVORABLE)
            } catch (_: Throwable) {
            }
            try {
                loadPhase1DocStart(am)
            } finally {
                docStartLatch.countDown()
            }
            try {
                loadPhase2Bundles(am)
            } finally {
                bundlesLatch.countDown()
            }
        }, "mat-asset-preloader")
        thread.isDaemon = true
        thread.start()
    }

    fun getDocStartScriptMathAcademy(): String {
        awaitLatch(docStartLatch)
        return docStartMa
    }

    fun getDocStartScriptArxiv(): String {
        awaitLatch(docStartLatch)
        return docStartArxiv
    }

    fun getAssetVersionTag(): String {
        awaitLatch(bundlesLatch)
        return versionTag
    }

    fun isSupportedHost(host: String?): Boolean {
        val h = host?.lowercase() ?: return false
        return h == "mathacademy.com" || h.endsWith(".mathacademy.com") ||
            h == "arxiv.org" || h.endsWith(".arxiv.org")
    }

    fun intercept(request: WebResourceRequest?): WebResourceResponse? {
        val uri = request?.url ?: return null
        val path = uri.encodedPath ?: return null
        if (!path.startsWith(VIRTUAL_PREFIX)) return null
        if (!isSupportedHost(uri.host)) return null
        val method = request.method
        if (method != null && method != "GET" && method != "HEAD") return notFound()

        val afterPrefix = path.substring(VIRTUAL_PREFIX.length)
        val slash = afterPrefix.indexOf('/')
        if (slash <= 0 || slash >= afterPrefix.length - 1) return notFound()
        val relPath = afterPrefix.substring(slash + 1)

        awaitLatch(bundlesLatch)

        staticBundles[relPath]?.let { entry ->
            return WebResourceResponse(
                entry.mimeType,
                entry.encoding,
                200,
                "OK",
                IMMUTABLE_HEADERS,
                ByteArrayInputStream(entry.bytes)
            )
        }

        if (relPath.startsWith("mat/katex/fonts/")) {
            val fileName = relPath.substring("mat/katex/fonts/".length)
            if (safeFontNameRegex.matches(fileName)) {
                val bytes = loadFontBytes(fileName)
                if (bytes != null) {
                    return WebResourceResponse(
                        "font/woff2",
                        null,
                        200,
                        "OK",
                        IMMUTABLE_HEADERS,
                        ByteArrayInputStream(bytes)
                    )
                }
            }
        }

        return notFound()
    }

    private fun loadPhase1DocStart(am: AssetManager) {
        val bridgeJs = readText(am, "bridge.js")
        val darkCss = readText(am, "mat/dark.css")
        val winterCss = readText(am, "mat/winter.css")
        val contentCss = readText(am, "mat/content.css")
        val darkJs = readText(am, "mat/dark.js")

        val darkCssBlock = buildStyleInjector("mat-dark-css", darkCss)
        val winterCssBlock = buildStyleInjector("mat-winter-css", winterCss)
        val contentCssBlock = buildStyleInjector("mat-content-css", contentCss)

        docStartMa = buildDocStartScript(
            bridgeJs = bridgeJs,
            cssBlocks = listOf(darkCssBlock, winterCssBlock, contentCssBlock),
            darkJs = darkJs
        )
        docStartArxiv = buildDocStartScript(
            bridgeJs = bridgeJs,
            cssBlocks = listOf(darkCssBlock, contentCssBlock),
            darkJs = darkJs
        )
    }

    private fun loadPhase2Bundles(am: AssetManager) {
        val cheatCss = readBytes(am, "mat/cheat.css")
        val calcCss = readBytes(am, "mat/calc.css")
        val drawCss = readBytes(am, "mat/draw.css")
        val katexCss = readBytes(am, "mat/katex/katex.min.css")
        val katexJs = readBytes(am, "mat/katex.min.js")
        val arxivCatsJs = readBytes(am, "mat/arxiv-cats.js")
        val colorsJs = readBytes(am, "mat/colors.js")
        val winterJs = readBytes(am, "mat/winter.js")
        val contentJs = readBytes(am, "mat/content.js")
        val cheatJs = readBytes(am, "mat/cheat.js")
        val calcJs = readBytes(am, "mat/calc.js")
        val drawJs = readBytes(am, "mat/draw.js")

        val cssSep = "\n".toByteArray(Charsets.UTF_8)
        val jsSep = "\n;\n".toByteArray(Charsets.UTF_8)

        val bundleMaCss = concat(cssSep, cheatCss, calcCss, drawCss)
        val bundleArxivCss = concat(cssSep, calcCss, drawCss)
        // Strict order: colors -> winter -> content -> cheat -> calc -> draw (draw.js reads __matCheat)
        val bundleMaJs = concat(jsSep, colorsJs, winterJs, contentJs, cheatJs, calcJs, drawJs)
        val bundleArxivJs = concat(jsSep, colorsJs, contentJs, calcJs, drawJs)

        staticBundles["bundle-ma.css"] = AssetEntry(bundleMaCss, "text/css", "utf-8")
        staticBundles["bundle-arxiv.css"] = AssetEntry(bundleArxivCss, "text/css", "utf-8")
        staticBundles["mat/katex/katex.min.css"] = AssetEntry(katexCss, "text/css", "utf-8")
        staticBundles["mat/katex.min.js"] = AssetEntry(katexJs, "application/javascript", "utf-8")
        staticBundles["mat/arxiv-cats.js"] = AssetEntry(arxivCatsJs, "application/javascript", "utf-8")
        staticBundles["bundle-ma.js"] = AssetEntry(bundleMaJs, "application/javascript", "utf-8")
        staticBundles["bundle-arxiv.js"] = AssetEntry(bundleArxivJs, "application/javascript", "utf-8")

        val crc = CRC32()
        crc.update(bundleMaCss)
        crc.update(katexCss)
        crc.update(katexJs)
        crc.update(bundleMaJs)
        crc.update(arxivCatsJs)
        versionTag = "v${BuildConfig.VERSION_CODE}_${crc.value.toString(16)}"
    }

    private fun loadFontBytes(fileName: String): ByteArray? {
        fontCache[fileName]?.let { return it }
        val am = appAssets ?: return null
        return try {
            val bytes = am.open("mat/katex/fonts/$fileName").use { it.readBytes() }
            fontCache.putIfAbsent(fileName, bytes) ?: bytes
        } catch (_: Throwable) {
            null
        }
    }

    private fun buildDocStartScript(
        bridgeJs: String,
        cssBlocks: List<String>,
        darkJs: String
    ): String = buildString(bridgeJs.length + darkJs.length + cssBlocks.sumOf { it.length } + 900) {
        append(bridgeJs)
        append("\n;\n")
        for (block in cssBlocks) {
            append(block)
            append('\n')
        }
        append(
            """
            var __matCfg = null;
            try {
              if (window.MatNative && window.MatNative.getBootConfig) {
                __matCfg = JSON.parse(window.MatNative.getBootConfig());
              }
            } catch(e) {}
            if (__matCfg) {
              try {
                localStorage.setItem('mat-theme', __matCfg.theme);
                localStorage.setItem('mat-dark', __matCfg.dark ? '1' : '0');
                localStorage.setItem('mat-auto', __matCfg.auto ? '1' : '0');
                localStorage.setItem('mat-lang', __matCfg.lang || 'русский');
                window.__matInitSettings = { autoTranslate: !!__matCfg.auto, targetLang: __matCfg.lang || 'русский' };
              } catch(e) {}
            }
            if (!window.__matDark) {
            """.trimIndent()
        )
        append('\n')
        append(darkJs)
        append(
            """
            } else if (__matCfg && window.__matDark.setTheme) {
              window.__matDark.setTheme(__matCfg.theme);
            }
            if (__matCfg) {
              if (window.__matSetPageScale) window.__matSetPageScale(__matCfg.scale, __matCfg.dpW);
              if (window.__matMqSetSystemIme) window.__matMqSetSystemIme(!!__matCfg.sysIme);
            }
            """.trimIndent()
        )
    }

    private fun buildStyleInjector(id: String, css: String): String {
        val quoted = quoteJsString(css)
        return "(function(){if(document.getElementById('$id'))return;var t=document.head||document.documentElement;if(!t)return;var s=document.createElement('style');s.id='$id';s.textContent=$quoted;t.appendChild(s);})();"
    }

    private fun quoteJsString(s: String): String {
        val sb = StringBuilder(s.length + 32)
        sb.append('"')
        for (i in 0 until s.length) {
            when (val c = s[i]) {
                '\\' -> sb.append("\\\\")
                '"' -> sb.append("\\\"")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                '\u2028' -> sb.append("\\u2028")
                '\u2029' -> sb.append("\\u2029")
                else -> {
                    if (c.code < 0x20) {
                        sb.append("\\u")
                        sb.append(c.code.toString(16).padStart(4, '0'))
                    } else {
                        sb.append(c)
                    }
                }
            }
        }
        sb.append('"')
        return sb.toString()
    }

    private fun readText(am: AssetManager, path: String): String =
        am.open(path).bufferedReader(Charsets.UTF_8).use { it.readText() }

    private fun readBytes(am: AssetManager, path: String): ByteArray =
        am.open(path).use { it.readBytes() }

    private fun concat(sep: ByteArray, vararg parts: ByteArray): ByteArray {
        val total = parts.sumOf { it.size } + sep.size * (parts.size - 1).coerceAtLeast(0)
        val out = ByteArray(total)
        var pos = 0
        for (i in parts.indices) {
            if (i > 0) {
                System.arraycopy(sep, 0, out, pos, sep.size)
                pos += sep.size
            }
            System.arraycopy(parts[i], 0, out, pos, parts[i].size)
            pos += parts[i].size
        }
        return out
    }

    private fun notFound(): WebResourceResponse = WebResourceResponse(
        "text/plain",
        "utf-8",
        404,
        "Not Found",
        NOT_FOUND_HEADERS,
        ByteArrayInputStream(ByteArray(0))
    )

    private fun awaitLatch(latch: CountDownLatch) {
        try {
            latch.await()
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }
}
