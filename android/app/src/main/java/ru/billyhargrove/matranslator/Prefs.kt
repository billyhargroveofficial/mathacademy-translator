package ru.billyhargrove.matranslator

import android.content.Context
import android.content.SharedPreferences

class Prefs(context: Context) {
    private val appContext = context.applicationContext
    private val sp: SharedPreferences =
        appContext.getSharedPreferences("mat_prefs", Context.MODE_PRIVATE)

    private val localDefaults: Map<String, String> by lazy {
        loadLocalDefaults(appContext)
    }

    var deepseekKey: String
        get() = sp.getString("deepseekKey", "")?.takeIf { it.isNotBlank() }
            ?: localDefaults["deepseekKey"].orEmpty()
        set(v) = sp.edit().putString("deepseekKey", v.trim()).apply()

    var deepseekModel: String
        get() = sp.getString("deepseekModel", "deepseek-chat")?.takeIf { it.isNotBlank() }
            ?: "deepseek-chat"
        set(v) = sp.edit().putString("deepseekModel", v.trim()).apply()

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
        get() = sp.getString("lastUrl", HOME_URL)?.takeIf { it.startsWith("https://") } ?: HOME_URL
        set(v) = sp.edit().putString("lastUrl", v).apply()

    var immersiveMode: Boolean
        get() = sp.getBoolean("immersiveMode", false)
        set(v) = sp.edit().putBoolean("immersiveMode", v).apply()

    var frontBufferInk: Boolean
        get() = sp.getBoolean("frontBufferInk", true)
        set(v) = sp.edit().putBoolean("frontBufferInk", v).apply()

    var stylusOnlyMode: Boolean
        get() = sp.getBoolean("stylusOnlyMode", false)
        set(v) = sp.edit().putBoolean("stylusOnlyMode", v).apply()

    var mathPadSystemIme: Boolean
        get() = sp.getBoolean("mathPadSystemIme", false)
        set(v) = sp.edit().putBoolean("mathPadSystemIme", v).apply()

    var xpCount: Int
        get() = sp.getInt("xpCount", 0)
        set(v) = sp.edit().putInt("xpCount", v).apply()

    var xpGoal: Int
        get() = sp.getInt("xpGoal", 120).coerceAtLeast(1)
        set(v) = sp.edit().putInt("xpGoal", v.coerceAtLeast(1)).apply()

    fun hasSavedXp(): Boolean = sp.contains("xpCount") || sp.contains("xpGoal")

    fun hasCustomDeepseekKey(): Boolean = !sp.getString("deepseekKey", "").isNullOrBlank()

    companion object {
        const val HOME_URL = "https://www.mathacademy.com/"

        private fun loadLocalDefaults(context: Context): Map<String, String> {
            val out = mutableMapOf<String, String>()
            val text = try {
                context.assets.open("mat/config.local.js").bufferedReader().use { it.readText() }
            } catch (_: Exception) {
                return out
            }
            val regex = Regex("""(deepseekKey)\s*:\s*['"]([^'"]+)['"]""")
            for (m in regex.findAll(text)) {
                out[m.groupValues[1]] = m.groupValues[2]
            }
            return out
        }
    }
}
