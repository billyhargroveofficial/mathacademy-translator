package ru.billyhargrove.matranslator

import android.content.Context
import android.content.SharedPreferences

class Prefs(context: Context) {
    private val sp: SharedPreferences =
        context.getSharedPreferences("mat_prefs", Context.MODE_PRIVATE)

    private val localDefaults: Map<String, String> by lazy {
        loadLocalDefaults(context)
    }

    var provider: String
        get() = sp.getString("provider", "deepseek") ?: "deepseek"
        set(v) = sp.edit().putString("provider", v).apply()

    var deepseekKey: String
        get() = sp.getString("deepseekKey", "")?.takeIf { it.isNotBlank() }
            ?: localDefaults["deepseekKey"].orEmpty()
        set(v) = sp.edit().putString("deepseekKey", v.trim()).apply()

    var deepseekModel: String
        get() = sp.getString("deepseekModel", "deepseek-chat")?.takeIf { it.isNotBlank() }
            ?: "deepseek-chat"
        set(v) = sp.edit().putString("deepseekModel", v.trim()).apply()

    var anthropicKey: String
        get() = sp.getString("anthropicKey", "")?.takeIf { it.isNotBlank() }
            ?: localDefaults["anthropicKey"].orEmpty()
        set(v) = sp.edit().putString("anthropicKey", v.trim()).apply()

    var anthropicModel: String
        get() = sp.getString("anthropicModel", "claude-opus-5-5")?.takeIf { it.isNotBlank() }
            ?: "claude-opus-5-5"
        set(v) = sp.edit().putString("anthropicModel", v.trim()).apply()

    var anthropicEffort: String
        get() = sp.getString("anthropicEffort", "low")?.takeIf { it.isNotBlank() } ?: "low"
        set(v) = sp.edit().putString("anthropicEffort", v.trim()).apply()

    var targetLang: String
        get() = sp.getString("targetLang", "русский")?.takeIf { it.isNotBlank() } ?: "русский"
        set(v) = sp.edit().putString("targetLang", v.trim()).apply()

    var autoTranslate: Boolean
        get() = sp.getBoolean("autoTranslate", true)
        set(v) = sp.edit().putBoolean("autoTranslate", v).apply()

    var darkMode: Boolean
        get() = sp.getBoolean("darkMode", true)
        set(v) = sp.edit().putBoolean("darkMode", v).apply()

    var textZoom: Int
        get() = sp.getInt("textZoom", 100).coerceIn(70, 160)
        set(v) = sp.edit().putInt("textZoom", v.coerceIn(70, 160)).apply()

    var lastUrl: String
        get() = sp.getString("lastUrl", HOME_URL)?.takeIf { it.startsWith("https://") } ?: HOME_URL
        set(v) = sp.edit().putString("lastUrl", v).apply()

    fun hasCustomDeepseekKey(): Boolean = !sp.getString("deepseekKey", "").isNullOrBlank()
    fun hasCustomAnthropicKey(): Boolean = !sp.getString("anthropicKey", "").isNullOrBlank()

    companion object {
        const val HOME_URL = "https://www.mathacademy.com/"

        private fun loadLocalDefaults(context: Context): Map<String, String> {
            val out = mutableMapOf<String, String>()
            val text = try {
                context.assets.open("mat/config.local.js").bufferedReader().use { it.readText() }
            } catch (_: Exception) {
                return out
            }
            val regex = Regex("""(deepseekKey|anthropicKey)\s*:\s*['"]([^'"]+)['"]""")
            for (m in regex.findAll(text)) {
                out[m.groupValues[1]] = m.groupValues[2]
            }
            return out
        }
    }
}
