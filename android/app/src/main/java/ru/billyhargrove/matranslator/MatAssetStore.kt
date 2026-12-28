package ru.billyhargrove.matranslator

import android.content.Context
import android.content.res.AssetManager
import android.os.Process
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.CRC32

/**
 * Process-wide, two-phase background asset preloader and virtual same-origin HTTP asset server.
 *
 * Hardening (Wave 1):
 * - Enforces HTTPS scheme in intercept().
 * - Guaranteed countDown() for both latches even on asset I/O failure + bounded 5s await.
 * - Wraps DOCUMENT_START_SCRIPT in top-frame-only IIFE with injected per-process bridgeToken.
 * - Style injector retries via MutationObserver if documentElement is null at document_start.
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

    fun preloadAsync(context: Context, bridgeToken: String) {
        val am = context.applicationContext.assets
        appAssets = am
        if (!started.compareAndSet(false, true)) return

        val thread = Thread({
            try {
                Process.setThreadPriority(Process.THREAD_PRIORITY_MORE_FAVORABLE)
            } catch (_: Throwable) {
            }
            try {
                try {
                    loadPhase1DocStart(am, bridgeToken)
                } catch (_: Throwable) {
                } finally {
                    docStartLatch.countDown()
                }
                try {
                    loadPhase2Bundles(am)
                } catch (_: Throwable) {
                }
            } finally {
                if (docStartLatch.count > 0) docStartLatch.countDown()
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

    fun isMathAcademyHost(host: String?): Boolean {
        val h = host?.lowercase() ?: return false
        return h == "mathacademy.com" || h.endsWith(".mathacademy.com")
    }

    fun isArxivHost(host: String?): Boolean {
        val h = host?.lowercase() ?: return false
        return h == "arxiv.org" || h.endsWith(".arxiv.org")
    }

    fun isSupportedHost(host: String?): Boolean = isMathAcademyHost(host) || isArxivHost(host)

    fun intercept(request: WebResourceRequest?): WebResourceResponse? {
        val uri = request?.url ?: return null
        if (!uri.scheme.equals("https", ignoreCase = true)) return null
        val path = uri.encodedPath ?: return null
        if (!path.startsWith(VIRTUAL_PREFIX)) return null
        val host = uri.host
        if (!isSupportedHost(host)) return null
        val method = request.method
        if (method != null && method != "GET" && method != "HEAD") return notFound()

        val afterPrefix = path.substring(VIRTUAL_PREFIX.length)
        val slash = afterPrefix.indexOf('/')
        if (slash <= 0 || slash >= afterPrefix.length - 1) return notFound()
        val relPath = afterPrefix.substring(slash + 1)

        if (relPath.startsWith("bundle-ma.") && !isMathAcademyHost(host)) return notFound()
        if (relPath.startsWith("bundle-arxiv.") && !isArxivHost(host)) return notFound()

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

    private fun loadPhase1DocStart(am: AssetManager, bridgeToken: String) {
        val bridgeJs = readText(am, "bridge.js")
        val darkCss = readText(am, "mat/dark.css")
        val winterCss = readText(am, "mat/winter.css")
        val contentCss = readText(am, "mat/content.css")
        val darkJs = readText(am, "mat/dark.js")

        val darkCssBlock = buildStyleInjector("mat-dark-css", darkCss)
        val winterCssBlock = buildStyleInjector("mat-winter-css", winterCss)
        val contentCssBlock = buildStyleInjector("mat-content-css", contentCss)

        docStartMa = buildDocStartScript(
            bridgeToken = bridgeToken,
            isMathAcademy = true,
            bridgeJs = bridgeJs,
            cssBlocks = listOf(darkCssBlock, winterCssBlock, contentCssBlock),
            darkJs = darkJs
        )
        docStartArxiv = buildDocStartScript(
            bridgeToken = bridgeToken,
            isMathAcademy = false,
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
        // Strict order: colors -> winter -> content -> cheat -> calc -> draw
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
        bridgeToken: String,
        isMathAcademy: Boolean,
        bridgeJs: String,
        cssBlocks: List<String>,
        darkJs: String
    ): String = buildString(bridgeJs.length + darkJs.length + cssBlocks.sumOf { it.length } + 1500) {
        val quotedToken = quoteJsString(bridgeToken)
        val hostCheck = if (isMathAcademy) "/(^|\\.)mathacademy\\.com\$/i" else "/(^|\\.)arxiv\\.org\$/i"
        // Top-frame + strict HTTPS host-gated IIFE: keeps __matTok & __matCfg completely private
        append("(function(){\n")
        append("if (window !== window.top) return;\n")
        append("if (location.protocol !== 'https:' || !$hostCheck.test(location.hostname)) return;\n")
        append("var __matTok = $quotedToken;\n")
        append(
            """
            (function(){
              var raw = window._MatNativeRaw;
              if (!raw || window.MatNative) return;
              window.MatNative = Object.freeze({
                getBootConfig: function(){ return raw.getBootConfig(__matTok); },
                cacheGetMem: function(s){ return raw.cacheGetMem(__matTok, s); },
                postMessage: function(id, msg){ return raw.postMessage(__matTok, id, msg); },
                onState: function(s){ return raw.onState(__matTok, s); },
                onDrawState: function(s){ return raw.onDrawState(__matTok, s); },
                onViewportMetrics: function(s){ return raw.onViewportMetrics(__matTok, s); },
                onDarkChanged: function(d){ return raw.onDarkChanged(__matTok, !!d); },
                onXpChanged: function(c, g){ return raw.onXpChanged(__matTok, c, g); },
                copyToClipboard: function(t){ return raw.copyToClipboard(__matTok, t); },
                onMathPreFocus: function(mq){ return raw.onMathPreFocus(__matTok, !!mq); },
                onMathInputFocus: function(f, mq, wantIme){ return raw.onMathInputFocus(__matTok, !!f, !!mq, !!wantIme); }
              });
            })();
            """.trimIndent()
        )
        append("\n;\n")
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
                var _rawCfg = window.MatNative.getBootConfig();
                var _p = _rawCfg ? JSON.parse(_rawCfg) : null;
                if (_p && typeof _p.theme === 'string') __matCfg = _p;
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
        append('\n')
        append(
            """
            } else if (__matCfg && window.__matDark.setTheme) {
              window.__matDark.setTheme(__matCfg.theme);
            }
            if (__matCfg) {
              if (window.__matSetPageScale) window.__matSetPageScale(__matCfg.scale, __matCfg.dpW);
              if (window.__matMqSetSystemIme) window.__matMqSetSystemIme(!!__matCfg.sysIme);
            }
            })();
            """.trimIndent()
        )
    }

    private fun buildStyleInjector(id: String, css: String): String {
        val quoted = quoteJsString(css)
        return "(function(){function ins(){if(document.getElementById('$id'))return true;var t=document.head||document.documentElement;if(!t)return false;var s=document.createElement('style');s.id='$id';s.textContent=$quoted;var ref=document.getElementById('mat-suite-css')||document.getElementById('mat-katex-css');t.insertBefore(s,ref&&ref.parentNode===t?ref:null);return true;}if(!ins()){var mo=new MutationObserver(function(){if(ins())mo.disconnect();});mo.observe(document,{childList:true,subtree:true});}document.addEventListener('DOMContentLoaded',function(){var el=document.getElementById('$id');if(el&&document.head){var ref=document.getElementById('mat-suite-css')||document.getElementById('mat-katex-css');document.head.insertBefore(el,ref&&ref.parentNode===document.head?ref:null);}else if(!el){ins();}},{once:true});})();"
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
        if (!started.get()) return
        try {
            latch.await(5, TimeUnit.SECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }
}
