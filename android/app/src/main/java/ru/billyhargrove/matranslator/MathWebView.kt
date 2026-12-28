package ru.billyhargrove.matranslator

import android.content.Context
import android.util.AttributeSet
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView

/**
 * WebView subclass that cleanly suppresses Android/HarmonyOS soft IMEs
 * (Celia, Gboard, Yandex, Huawei FreeScript handwriting toolbar) while a
 * MathQuill field is active in native-keypad mode, WITHOUT blocking physical
 * Bluetooth or Huawei Smart Magnetic keyboards (which route via dispatchKeyEvent).
 */
class MathWebView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyleAttr: Int = android.R.attr.webViewStyle
) : WebView(context, attrs, defStyleAttr) {

    @Volatile
    var suppressSoftIme: Boolean = false
        private set

    private var lastSyncedSuppress: Boolean = false

    fun hintSuppressSoftIme(suppress: Boolean) {
        suppressSoftIme = suppress
    }

    fun syncSoftImeState(suppress: Boolean) {
        suppressSoftIme = suppress
        if (lastSyncedSuppress == suppress) return
        lastSyncedSuppress = suppress
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager ?: return
        if (suppress) {
            try { imm.hideSoftInputFromWindow(windowToken, 0) } catch (_: Throwable) {}
            try { imm.restartInput(this) } catch (_: Throwable) {}
        } else {
            try { imm.restartInput(this) } catch (_: Throwable) {}
        }
    }

    override fun onCheckIsTextEditor(): Boolean {
        if (suppressSoftIme) return false
        return super.onCheckIsTextEditor()
    }

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
        if (suppressSoftIme) return null
        return super.onCreateInputConnection(outAttrs)
    }
}
