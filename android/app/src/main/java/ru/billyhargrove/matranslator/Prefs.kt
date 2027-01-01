package ru.billyhargrove.matranslator

import android.content.Context
import android.content.SharedPreferences
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.Locale

class Prefs(context: Context) {
    private val appContext = context.applicationContext
    private val sp: SharedPreferences =
        appContext.getSharedPreferences("mat_prefs", Context.MODE_PRIVATE)

    private val localDefaults: Map<String, String> by lazy {
        loadLocalDefaults(appContext)
    }

    var geminiKey: String
        get() {
            val saved = sp.getString("geminiKey", "")?.trim().orEmpty()
            if (saved.isNotEmpty() && isValidGeminiKey(saved)) {
                return sanitizeGeminiKey(saved)
            }
            val def = localDefaults["geminiKey"]?.trim().orEmpty()
            return if (def.isNotEmpty() && isValidGeminiKey(def)) sanitizeGeminiKey(def) else ""
        }
        set(v) {
            val trimmed = v.trim()
            if (trimmed.isEmpty()) {
                sp.edit().remove("geminiKey").apply()
                return
            }
            if (!isValidGeminiKey(trimmed)) return
            sp.edit().putString("geminiKey", trimmed).apply()
        }

    var geminiModel: String
        get() {
            val saved = sp.getString("geminiModel", "")?.let { sanitizeGeminiModel(it) }.orEmpty()
            if (saved.isNotEmpty() && isValidGeminiModel(saved)) return saved
            return defaultGeminiModelHint()
        }
        set(v) {
            val trimmed = v.trim()
            if (trimmed.isEmpty()) {
                sp.edit().remove("geminiModel").apply()
                return
            }
            val clean = sanitizeGeminiModel(trimmed)
            if (clean.isEmpty() || !isValidGeminiModel(clean)) return
            sp.edit().putString("geminiModel", clean).apply()
        }

    var geminiThinkingLevel: String
        get() {
            val saved = sp.getString("geminiThinkingLevel", "")?.trim()?.uppercase(Locale.US).orEmpty()
            if (saved in ALLOWED_THINKING) return saved
            val def = localDefaults["geminiThinkingLevel"]?.trim()?.uppercase(Locale.US).orEmpty()
            if (def in ALLOWED_THINKING) return def
            return "MINIMAL"
        }
        set(v) {
            val norm = v.trim().uppercase(Locale.US)
            val ed = sp.edit()
            when {
                norm.isEmpty() -> ed.remove("geminiThinkingLevel")
                norm in ALLOWED_THINKING -> ed.putString("geminiThinkingLevel", norm)
                else -> ed.putString("geminiThinkingLevel", "MINIMAL")
            }
            ed.apply()
        }

    var targetLang: String
        get() = sp.getString("targetLang", "русский")?.takeIf { it.isNotBlank() } ?: "русский"
        set(v) = sp.edit().putString("targetLang", v.trim()).apply()

    var autoTranslate: Boolean
        get() = sp.getBoolean("autoTranslate", true)
        set(v) = sp.edit().putBoolean("autoTranslate", v).apply()

    var darkMode: Boolean
        get() = sp.getBoolean("darkMode", true)
        set(v) = sp.edit().putBoolean("darkMode", v).apply()

    var winterMode: Boolean
        get() = sp.getBoolean("winterMode", true)
        set(v) = sp.edit().putBoolean("winterMode", v).apply()

    var geminiZoom: Int
        get() = sp.getInt("geminiZoom", 85).coerceIn(60, 115)
        set(v) = sp.edit().putInt("geminiZoom", v.coerceIn(60, 115)).apply()

    var cacheEpoch: Long
        get() = sp.getLong("cacheEpoch", 0L)
        set(v) = sp.edit().putLong("cacheEpoch", v).apply()

    var geminiWide: Boolean
        get() = sp.getBoolean("geminiWide", false)
        set(v) = sp.edit().putBoolean("geminiWide", v).apply()

    var geminiWidthDp: Int
        get() = sp.getInt("geminiWidthDp", 0)
        set(v) = sp.edit().putInt("geminiWidthDp", v.coerceIn(0, 1000)).apply()

    var geminiHeightDp: Int
        get() = sp.getInt("geminiHeightDp", 0)
        set(v) = sp.edit().putInt("geminiHeightDp", v.coerceIn(0, 1000)).apply()

    fun currentThemeName(): String = when {
        winterMode && darkMode -> "winter-dark"
        winterMode && !darkMode -> "winter-light"
        darkMode -> "dark"
        else -> "light"
    }

    var textZoom: Int
        get() = sp.getInt("textZoom", 100).coerceIn(70, 160)
        set(v) = sp.edit().putInt("textZoom", v.coerceIn(70, 160)).apply()

    var pageScale: Int
        get() = sp.getInt("pageScale", 95).coerceIn(55, 140)
        set(v) = sp.edit().putInt("pageScale", v.coerceIn(55, 140)).apply()

    var lastUrl: String
        get() = sp.getString("lastUrl", HOME_URL)?.takeIf { isAllowedMainSaveUrl(it) } ?: HOME_URL
        set(v) {
            if (isAllowedMainSaveUrl(v)) {
                sp.edit().putString("lastUrl", v).apply()
            }
        }

    var immersiveMode: Boolean
        get() = sp.getBoolean("immersiveMode", false)
        set(v) = sp.edit().putBoolean("immersiveMode", v).apply()

    // На API < 33 (HarmonyOS MatePad 12X = API 31) V29 CanvasFrontBufferedRenderer держит 80-200 МБ gralloc
    // и конфликтует с Rosen при ресайзе MathPad; аппаратно ускоренный FallbackCanvasView даёт 144Hz без крэшей.
    var frontBufferInk: Boolean
        get() = sp.getBoolean("frontBufferInkV2", android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU)
        set(v) = sp.edit().putBoolean("frontBufferInkV2", v).apply()

    var stylusOnlyMode: Boolean
        get() = sp.getBoolean("stylusOnlyMode", false)
        set(v) = sp.edit().putBoolean("stylusOnlyMode", v).apply()

    var mathPadSystemIme: Boolean
        get() = sp.getBoolean("mathPadSystemIme", false)
        set(v) = sp.edit().putBoolean("mathPadSystemIme", v).apply()

    // Режим слабой сети (4G LTE / WebRTC VPN): включает компактную экономию трафика и убирает лишние CSS-анимации
    var lowNetworkMode: Boolean
        get() = sp.getBoolean("lowNetworkMode", true)
        set(v) = sp.edit().putBoolean("lowNetworkMode", v).apply()

    var lastGeminiUrl: String
        get() = sp.getString("lastGeminiUrl", "https://gemini.google.com/app")
            ?.takeIf { isAllowedGeminiSaveUrl(it) }
            ?: "https://gemini.google.com/app"
        set(v) {
            if (isAllowedGeminiSaveUrl(v)) {
                sp.edit().putString("lastGeminiUrl", v).apply()
            }
        }

    var xpCount: Int
        get() = sp.getInt("xpCount", 0).coerceIn(0, 99_999)
        set(v) = sp.edit().putInt("xpCount", v.coerceIn(0, 99_999)).apply()

    var xpGoal: Int
        get() = sp.getInt("xpGoal", 120).coerceIn(1, 99_999)
        set(v) = sp.edit().putInt("xpGoal", v.coerceIn(1, 99_999)).apply()

    var lastBuiltInExtVer: Int
        get() = sp.getInt("lastBuiltInExtVer", 0)
        set(v) = sp.edit().putInt("lastBuiltInExtVer", v).apply()

    fun hasSavedXp(): Boolean = sp.contains("xpCount") || sp.contains("xpGoal")

    fun hasCustomGeminiKey(): Boolean {
        val saved = sp.getString("geminiKey", "")?.trim().orEmpty()
        return saved.isNotEmpty() && isValidGeminiKey(saved)
    }

    fun hasBuiltInGeminiKey(): Boolean {
        val def = localDefaults["geminiKey"]?.trim().orEmpty()
        return def.isNotEmpty() && isValidGeminiKey(def)
    }

    fun hasCustomGeminiModel(): Boolean {
        val saved = sp.getString("geminiModel", "")?.let { sanitizeGeminiModel(it) }.orEmpty()
        return saved.isNotEmpty() && isValidGeminiModel(saved)
    }

    fun defaultGeminiModelHint(): String {
        val def = localDefaults["geminiModel"]?.let { sanitizeGeminiModel(it) }.orEmpty()
        return if (def.isNotEmpty() && isValidGeminiModel(def)) def else DEFAULT_GEMINI_MODEL
    }

    companion object {
        const val HOME_URL = "https://www.mathacademy.com/"
        const val DEFAULT_GEMINI_MODEL = "gemini-4-helium"

        private val MODEL_REGEX = Regex("^[A-Za-z0-9._-]+$")
        private val ALLOWED_THINKING = setOf("MINIMAL", "LOW", "MEDIUM", "HIGH", "OFF", "NONE")
        private val MULTI_SLASH_REGEX = Regex("/+")
        private val EXCLUDED_ARXIV_HOSTS = setOf(
            "export.arxiv.org",
            "static.arxiv.org",
            "info.arxiv.org"
        )

        private fun parseStrictWebUrl(raw: String?): HttpUrl? {
            if (raw.isNullOrBlank()) return null
            if (raw.any { it == '\\' || it.code <= 0x20 || it.code == 0x7F }) return null
            val parsed = raw.toHttpUrlOrNull() ?: return null
            if (parsed.scheme != "https") return null
            if (parsed.port != 443) return null
            if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) return null
            return parsed
        }

        fun sanitizeGeminiKey(raw: String): String =
            raw.filter { it.code in 0x21..0x7E }

        fun isValidGeminiKey(raw: String): Boolean {
            val t = raw.trim()
            return t.isEmpty() || (t.length >= 12 && t.all { it.code in 0x21..0x7E })
        }

        fun sanitizeGeminiModel(raw: String): String =
            raw.trim().removePrefix("models/").trim()

        fun isValidGeminiModel(raw: String): Boolean {
            val s = sanitizeGeminiModel(raw)
            return s.isEmpty() || MODEL_REGEX.matches(s)
        }

        fun isAllowedMainSaveUrl(url: String?): Boolean {
            val parsed = parseStrictWebUrl(url) ?: return false
            if (parsed.queryParameter("code") != null || parsed.queryParameter("token") != null) return false
            val host = parsed.host.lowercase(Locale.US).trimEnd('.')
            val path = parsed.encodedPath.replace(MULTI_SLASH_REGEX, "/").lowercase(Locale.US)
            if (host == "mathacademy.com" || host.endsWith(".mathacademy.com")) {
                if (host == "assets.mathacademy.com") return false
                return !(path == "/api" || path.startsWith("/api/") ||
                    path == "/img" || path.startsWith("/img/") ||
                    path == "/graphics" || path.startsWith("/graphics/") ||
                    path == "/login" || path.startsWith("/login/") ||
                    path == "/signin" || path.startsWith("/signin/") ||
                    path == "/signup" || path.startsWith("/signup/") ||
                    path == "/register" || path.startsWith("/register/") ||
                    path == "/reset-password" || path.startsWith("/reset-password/") ||
                    path == "/forgot-password" || path.startsWith("/forgot-password/") ||
                    path == "/change-password" || path.startsWith("/change-password/"))
            }
            if (host == "arxiv.org" || host.endsWith(".arxiv.org")) {
                if (host in EXCLUDED_ARXIV_HOSTS) return false
                return !(path == "/pdf" || path.startsWith("/pdf/") ||
                    path == "/src" || path.startsWith("/src/") ||
                    path == "/ps" || path.startsWith("/ps/") ||
                    path == "/e-print" || path.startsWith("/e-print/"))
            }
            return false
        }

        fun isAllowedGeminiSaveUrl(url: String?): Boolean {
            val parsed = parseStrictWebUrl(url) ?: return false
            val host = parsed.host.lowercase(Locale.US).trimEnd('.')
            if (host != "gemini.google.com" && host != "bard.google.com") return false
            val path = parsed.encodedPath.replace(MULTI_SLASH_REGEX, "/").lowercase(Locale.US)
            if (path == "/_/auth" || path.startsWith("/_/auth/") ||
                path == "/signin" || path.startsWith("/signin/") ||
                path.contains("/servicelogin") ||
                path.contains("/rotatecookies") ||
                path.contains("/checkcookie") ||
                path.contains("/setsid")
            ) return false
            if (parsed.queryParameter("code") != null || parsed.queryParameter("token") != null) return false
            return true
        }

        private fun loadLocalDefaults(context: Context): Map<String, String> {
            val out = mutableMapOf<String, String>()
            val text = try {
                context.assets.open("mat-ext/config.local.js").bufferedReader().use { it.readText() }
            } catch (_: Exception) {
                return out
            }
            val regex = Regex("""(geminiKey|geminiModel|geminiThinkingLevel)\s*:\s*['"]([^'"]+)['"]""")
            for (m in regex.findAll(text)) {
                out[m.groupValues[1]] = m.groupValues[2]
            }
            return out
        }
    }
}
