package ru.billyhargrove.matranslator

import android.content.Context
import android.content.res.Configuration
import android.graphics.Rect
import android.os.Looper
import android.util.AttributeSet
import android.view.MotionEvent
import android.view.View
import android.view.inputmethod.CursorAnchorInfo
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.ExtractedText
import android.view.inputmethod.ExtractedTextRequest
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import androidx.core.view.OnApplyWindowInsetsListener
import androidx.core.view.WindowInsetsCompat
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.GeckoView
import java.lang.reflect.Field

/**
 * GeckoView subclass with:
 * 1) Native soft-IME suppression for MathQuill fields (no FreeScript/keyboard flash,
 *    race-free ABC toggle_ime completion, physical Bluetooth keyboard preserved 100%).
 * 2) Exposed `forwardDisplayWindowInsets` so MainActivity can install ONE shared
 *    OnApplyWindowInsetsListener on decorView.rootView across main + floating Gemini + OAuth popup
 *    GeckoViews (working around GeckoView 141's single-listener overwrite/wipe bug).
 */
class MathGeckoView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null
) : GeckoView(context, attrs) {

    @Volatile
    var suppressSoftIme: Boolean = false
        private set

    @Volatile
    private var blockedInputConnection: Boolean = false

    @Volatile
    private var lastSyncedSuppress: Boolean = false

    var onWindowAttachmentChanged: (() -> Unit)? = null

    private var pendingShowIme: Boolean = false
    private var softImeShownByGecko: Boolean = false
    private var lastExplicitShow: Boolean = false
    private var detaching: Boolean = false
    private var attachedDelegateSession: GeckoSession? = null

    val isDetachingFromWindow: Boolean
        get() = detaching

    fun forwardDisplayWindowInsets(v: View, insets: WindowInsetsCompat): WindowInsetsCompat {
        val listener = runCatching {
            mDisplayField?.get(this) as? androidx.core.view.OnApplyWindowInsetsListener
        }.getOrNull() ?: return insets
        return runCatching { listener.onApplyWindowInsets(v, insets) }.getOrDefault(insets)
    }

    companion object {
        // GeckoView$Display is package-private but implements public OnApplyWindowInsetsListener
        // and is kept by gv.aar's `-keep class org.mozilla.geckoview.** { *; }`.
        private val mDisplayField: Field? = runCatching {
            GeckoView::class.java.getDeclaredField("mDisplay").apply { isAccessible = true }
        }.getOrNull()

        val canForwardDisplayInsets: Boolean
            get() = mDisplayField != null
    }

    private fun imm(): InputMethodManager? =
        context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager

    private fun hasHardwareKeyboard(): Boolean =
        resources.configuration.hardKeyboardHidden == Configuration.HARDKEYBOARDHIDDEN_NO &&
            resources.configuration.keyboard != Configuration.KEYBOARD_NOKEYS

    private fun desiredShowImeFlags(explicit: Boolean = false): Int =
        if (!explicit && hasHardwareKeyboard()) InputMethodManager.SHOW_IMPLICIT else 0

    private fun canTouchInputMethod(): Boolean =
        hasFocus() && isAttachedToWindow && hasWindowFocus()

    private val preFocusExpireRunnable = Runnable {
        suppressSoftIme = lastSyncedSuppress
        if (!suppressSoftIme && blockedInputConnection) {
            blockedInputConnection = false
            if (canTouchInputMethod()) {
                try { imm()?.restartInput(this) } catch (_: Throwable) {}
            }
        }
    }

    private val immediateShowImeRunnable = Runnable {
        pendingShowIme = false
        performRestartAndShowIme(explicit = false)
    }

    private val pendingShowImeRunnable = Runnable {
        pendingShowIme = false
        performRestartAndShowIme(explicit = lastExplicitShow)
    }

    private val retryShowImeRunnable = Runnable {
        if (!suppressSoftIme && canTouchInputMethod()) {
            val imm = imm() ?: return@Runnable
            try { imm.restartInput(this) } catch (_: Throwable) {}
            val shown = try { imm.showSoftInput(this, desiredShowImeFlags(lastExplicitShow)) } catch (_: Throwable) { false }
            if (shown) softImeShownByGecko = true
        }
    }

    private fun performRestartAndShowIme(explicit: Boolean = lastExplicitShow) {
        if (suppressSoftIme || !isAttachedToWindow || !hasWindowFocus()) return
        if (!hasFocus()) requestFocus()
        if (!hasFocus()) return
        lastExplicitShow = explicit
        val imm = imm() ?: return
        try { imm.restartInput(this) } catch (_: Throwable) {}
        val shown = try { imm.showSoftInput(this, desiredShowImeFlags(explicit)) } catch (_: Throwable) { false }
        if (shown) {
            softImeShownByGecko = true
        } else if (!suppressSoftIme) {
            removeCallbacks(retryShowImeRunnable)
            postDelayed(retryShowImeRunnable, 45L)
        }
    }

    fun ensureSoftImeShownAfterToggle() {
        if (suppressSoftIme || !isAttachedToWindow || !hasWindowFocus()) return
        if (!hasFocus()) requestFocus()
        val wasExplicit = lastExplicitShow
        lastExplicitShow = true
        if (pendingShowIme || !wasExplicit || !softImeShownByGecko || imm()?.isActive(this) != true) {
            pendingShowIme = false
            removeCallbacks(pendingShowImeRunnable)
            removeCallbacks(immediateShowImeRunnable)
            performRestartAndShowIme(explicit = true)
        }
    }

    private val textInputDelegate = object : GeckoSession.TextInputDelegate {
        override fun restartInput(session: GeckoSession, reason: Int) {
            val view = session.textInput.view ?: this@MathGeckoView
            val imm = imm() ?: return
            if (suppressSoftIme) {
                blockedInputConnection = true
                softImeShownByGecko = false
                if (view.hasFocus() && view.isAttachedToWindow && view.hasWindowFocus()) {
                    try { imm.hideSoftInputFromWindow(view.windowToken, 0) } catch (_: Throwable) {}
                    try { imm.restartInput(view) } catch (_: Throwable) {}
                }
                return
            }
            if (view.hasFocus() && view.isAttachedToWindow && view.hasWindowFocus()) {
                try { imm.restartInput(view) } catch (_: Throwable) {}
            }
            // Race-free toggle_ime completion: GeckoEditable.mIMEState is now guaranteed 1
            if (pendingShowIme && reason == GeckoSession.TextInputDelegate.RESTART_REASON_FOCUS) {
                removeCallbacks(pendingShowImeRunnable)
                removeCallbacks(immediateShowImeRunnable)
                pendingShowIme = false
                if (isAttachedToWindow && hasWindowFocus()) {
                    if (!hasFocus()) requestFocus()
                    if (hasFocus()) {
                        val shown = try { imm.showSoftInput(view, desiredShowImeFlags(lastExplicitShow)) } catch (_: Throwable) { false }
                        if (shown) {
                            softImeShownByGecko = true
                        } else {
                            removeCallbacks(retryShowImeRunnable)
                            postDelayed(retryShowImeRunnable, 40L)
                        }
                    }
                }
            }
        }

        override fun showSoftInput(session: GeckoSession) {
            val view = session.textInput.view ?: this@MathGeckoView
            val imm = imm() ?: return
            if (suppressSoftIme) {
                blockedInputConnection = true
                softImeShownByGecko = false
                if (view.hasFocus() && view.isAttachedToWindow) {
                    try { imm.hideSoftInputFromWindow(view.windowToken, 0) } catch (_: Throwable) {}
                }
                return
            }
            if (!view.hasFocus() || !view.isAttachedToWindow || !view.hasWindowFocus()) return
            removeCallbacks(pendingShowImeRunnable)
            removeCallbacks(immediateShowImeRunnable)
            removeCallbacks(retryShowImeRunnable)
            pendingShowIme = false
            softImeShownByGecko = true
            // Re-bind IC without clearFocus() (which would blur Gecko content!)
            if (view.hasFocus() && !imm.isActive(view)) {
                try { imm.restartInput(view) } catch (_: Throwable) {}
            }
            try { imm.showSoftInput(view, desiredShowImeFlags(lastExplicitShow)) } catch (_: Throwable) {}
        }

        override fun hideSoftInput(session: GeckoSession) {
            softImeShownByGecko = false
            if (pendingShowIme && lastExplicitShow && hasFocus()) return
            pendingShowIme = false
            lastExplicitShow = false
            removeCallbacks(pendingShowImeRunnable)
            removeCallbacks(immediateShowImeRunnable)
            removeCallbacks(retryShowImeRunnable)
            val view = session.textInput.view ?: this@MathGeckoView
            if (view.hasFocus() && view.isAttachedToWindow) {
                try { imm()?.hideSoftInputFromWindow(view.windowToken, 0) } catch (_: Throwable) {}
            }
        }

        override fun updateSelection(
            session: GeckoSession,
            selStart: Int,
            selEnd: Int,
            compStart: Int,
            compEnd: Int
        ) {
            if (suppressSoftIme) return
            val view = session.textInput.view ?: this@MathGeckoView
            try { imm()?.updateSelection(view, selStart, selEnd, compStart, compEnd) } catch (_: Throwable) {}
        }

        override fun updateExtractedText(
            session: GeckoSession,
            request: ExtractedTextRequest,
            text: ExtractedText
        ) {
            if (suppressSoftIme) return
            val view = session.textInput.view ?: this@MathGeckoView
            try { imm()?.updateExtractedText(view, request.token, text) } catch (_: Throwable) {}
        }

        override fun updateCursorAnchorInfo(session: GeckoSession, info: CursorAnchorInfo) {
            if (suppressSoftIme) return
            val view = session.textInput.view ?: this@MathGeckoView
            try { imm()?.updateCursorAnchorInfo(view, info) } catch (_: Throwable) {}
        }
    }

    override fun setSession(session: GeckoSession) {
        attachedDelegateSession?.let { prev ->
            if (prev !== session && prev.textInput.delegate === textInputDelegate) {
                prev.textInput.setDelegate(null)
            }
        }
        super.setSession(session)
        session.textInput.setDelegate(textInputDelegate)
        attachedDelegateSession = session
    }

    override fun releaseSession(): GeckoSession? {
        val released = super.releaseSession()
        if (released != null && released.textInput.delegate === textInputDelegate) {
            released.textInput.setDelegate(null)
        }
        if (attachedDelegateSession === released) attachedDelegateSession = null
        return released
    }

    fun hintSuppressSoftIme(suppress: Boolean) {
        suppressSoftIme = suppress
        val update = {
            if (suppress) {
                pendingShowIme = false
                lastExplicitShow = false
                softImeShownByGecko = false
                removeCallbacks(pendingShowImeRunnable)
                removeCallbacks(immediateShowImeRunnable)
                removeCallbacks(retryShowImeRunnable)
                if (!lastSyncedSuppress && isAttachedToWindow) {
                    runCatching { imm()?.hideSoftInputFromWindow(windowToken, 0) }
                }
            }
            removeCallbacks(preFocusExpireRunnable)
            if (suppressSoftIme != lastSyncedSuppress) {
                postDelayed(preFocusExpireRunnable, 350L)
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            update()
        } else {
            post(update)
        }
    }

    fun syncSoftImeState(
        suppress: Boolean,
        requestShowIme: Boolean = false,
        forceRestart: Boolean = false,
        explicitShow: Boolean = false
    ) {
        removeCallbacks(preFocusExpireRunnable)
        val hadPendingShow = pendingShowIme
        if (!suppress && requestShowIme && hadPendingShow && !forceRestart && (!explicitShow || lastExplicitShow)) {
            suppressSoftIme = false
            lastSyncedSuppress = false
            blockedInputConnection = false
            return
        }
        removeCallbacks(pendingShowImeRunnable)
        removeCallbacks(immediateShowImeRunnable)
        removeCallbacks(retryShowImeRunnable)
        pendingShowIme = false
        suppressSoftIme = suppress
        val wasSuppressed = lastSyncedSuppress
        val wasBlocked = blockedInputConnection
        lastSyncedSuppress = suppress

        val imm = imm() ?: return
        val needAction = wasSuppressed || wasBlocked || forceRestart || hadPendingShow
        if (suppress) {
            lastExplicitShow = false
            softImeShownByGecko = false
            if (!wasSuppressed || wasBlocked || forceRestart) {
                blockedInputConnection = false
                if (canTouchInputMethod()) {
                    try { imm.hideSoftInputFromWindow(windowToken, 0) } catch (_: Throwable) {}
                    try { imm.restartInput(this) } catch (_: Throwable) {}
                }
            }
        } else {
            lastExplicitShow = explicitShow
            blockedInputConnection = false
            if (requestShowIme) {
                if (!forceRestart && !explicitShow && softImeShownByGecko && imm.isActive(this)) {
                    return
                }
                if (explicitShow) {
                    softImeShownByGecko = false
                    pendingShowIme = true
                    postDelayed(pendingShowImeRunnable, 260L)
                } else if (wasBlocked) {
                    pendingShowIme = true
                    postDelayed(immediateShowImeRunnable, 16L)
                } else if (needAction || !softImeShownByGecko || !imm.isActive(this)) {
                    pendingShowIme = true
                    postDelayed(immediateShowImeRunnable, 16L)
                }
            } else if (needAction) {
                if (canTouchInputMethod()) {
                    try { imm.restartInput(this) } catch (_: Throwable) {}
                }
            }
        }
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN && suppressSoftIme) {
            pendingShowIme = false
            lastExplicitShow = false
            removeCallbacks(pendingShowImeRunnable)
            removeCallbacks(immediateShowImeRunnable)
            removeCallbacks(retryShowImeRunnable)
        }
        return super.onTouchEvent(event)
    }

    override fun performClick(): Boolean = super.performClick()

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

    override fun onFocusChanged(focused: Boolean, direction: Int, previouslyFocusedRect: Rect?) {
        if (!focused) {
            pendingShowIme = false
            softImeShownByGecko = false
            lastExplicitShow = false
            suppressSoftIme = lastSyncedSuppress
            removeCallbacks(preFocusExpireRunnable)
            removeCallbacks(pendingShowImeRunnable)
            removeCallbacks(immediateShowImeRunnable)
            removeCallbacks(retryShowImeRunnable)
        }
        super.onFocusChanged(focused, direction, previouslyFocusedRect)
    }

    override fun onAttachedToWindow() {
        detaching = false
        super.onAttachedToWindow()
        onWindowAttachmentChanged?.invoke()
    }

    override fun onDetachedFromWindow() {
        detaching = true
        pendingShowIme = false
        softImeShownByGecko = false
        lastExplicitShow = false
        removeCallbacks(preFocusExpireRunnable)
        removeCallbacks(pendingShowImeRunnable)
        removeCallbacks(immediateShowImeRunnable)
        removeCallbacks(retryShowImeRunnable)
        super.onDetachedFromWindow()
        onWindowAttachmentChanged?.invoke()
    }
}
