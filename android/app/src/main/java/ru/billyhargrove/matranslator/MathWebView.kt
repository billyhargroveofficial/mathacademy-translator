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
 * keyboards or normal text inputs (#mat-calc-input, #mat-xp-input, login/search).
 */
class MathWebView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyleAttr: Int = android.R.attr.webViewStyle
) : WebView(context, attrs, defStyleAttr) {

    @Volatile
    var suppressSoftIme: Boolean = false
        private set

    @Volatile
    private var blockedInputConnection: Boolean = false

    @Volatile
    private var lastSyncedSuppress: Boolean = false

    private var pendingShowIme: Boolean = false

    private val preFocusExpireRunnable = Runnable {
        suppressSoftIme = lastSyncedSuppress
    }

    private val pendingShowImeRunnable = Runnable {
        pendingShowIme = false
        if (!suppressSoftIme && isAttachedToWindow && hasWindowFocus() && hasFocus()) {
            val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager ?: return@Runnable
            try { imm.restartInput(this) } catch (_: Throwable) {}
            try { imm.showSoftInput(this, InputMethodManager.SHOW_IMPLICIT) } catch (_: Throwable) {}
        }
    }

    fun hintSuppressSoftIme(suppress: Boolean) {
        suppressSoftIme = suppress
        removeCallbacks(preFocusExpireRunnable)
        if (suppress != lastSyncedSuppress) {
            postDelayed(preFocusExpireRunnable, 350L)
        }
    }

    fun syncSoftImeState(
        suppress: Boolean,
        requestShowIme: Boolean = false,
        forceRestart: Boolean = false
    ) {
        removeCallbacks(preFocusExpireRunnable)
        val hadPendingShow = pendingShowIme
        if (!suppress && requestShowIme && hadPendingShow && !forceRestart) {
            suppressSoftIme = false
            lastSyncedSuppress = false
            blockedInputConnection = false
            return
        }
        removeCallbacks(pendingShowImeRunnable)
        pendingShowIme = false
        suppressSoftIme = suppress
        val wasSuppressed = lastSyncedSuppress
        val wasBlocked = blockedInputConnection
        lastSyncedSuppress = suppress

        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager ?: return
        val needAction = wasSuppressed || wasBlocked || forceRestart || hadPendingShow
        if (suppress) {
            if (!wasSuppressed || wasBlocked || forceRestart) {
                blockedInputConnection = false
                try { imm.hideSoftInputFromWindow(windowToken, 0) } catch (_: Throwable) {}
                try { imm.restartInput(this) } catch (_: Throwable) {}
            }
        } else {
            blockedInputConnection = false
            if (requestShowIme && needAction) {
                // Single coalesced restart+show after Blink's async UpdateTextInputState settles (zero flicker)
                pendingShowIme = true
                postDelayed(pendingShowImeRunnable, 60L)
            } else if (needAction) {
                try { imm.restartInput(this) } catch (_: Throwable) {}
            }
        }
    }

    override fun onCheckIsTextEditor(): Boolean {
        if (suppressSoftIme) return false
        return super.onCheckIsTextEditor()
    }

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
        if (suppressSoftIme) {
            blockedInputConnection = true
            return null
        }
        return super.onCreateInputConnection(outAttrs)
    }

    override fun onFocusChanged(focused: Boolean, direction: Int, previouslyFocusedRect: android.graphics.Rect?) {
        if (!focused) {
            pendingShowIme = false
            removeCallbacks(pendingShowImeRunnable)
        }
        super.onFocusChanged(focused, direction, previouslyFocusedRect)
    }

    override fun onDetachedFromWindow() {
        pendingShowIme = false
        removeCallbacks(preFocusExpireRunnable)
        removeCallbacks(pendingShowImeRunnable)
        super.onDetachedFromWindow()
    }
}
