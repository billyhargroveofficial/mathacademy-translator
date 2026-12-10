package ru.billyhargrove.matranslator

import android.annotation.SuppressLint
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.ProgressBar
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var prefs: Prefs
    private lateinit var cacheDb: TranslationCacheDb
    private lateinit var engine: TranslationEngine
    private val executor = Executors.newFixedThreadPool(8)

    private lateinit var rootLayout: View
    private lateinit var topBar: View
    private lateinit var divider: View
    private lateinit var progressBar: ProgressBar
    private lateinit var webView: WebView
    private lateinit var btnBack: TextView
    private lateinit var btnReload: TextView
    private lateinit var btnHome: TextView
    private lateinit var tvTitle: TextView
    private lateinit var btnTranslate: TextView
    private lateinit var btnDark: TextView
    private lateinit var btnSettings: TextView

    private val assetCache = HashMap<String, String>()

    @Volatile
    private var translateEnabled = true
    @Volatile
    private var inFlightCount = 0
    @Volatile
    private var lastError = ""

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        cacheDb = TranslationCacheDb(this)
        engine = TranslationEngine(prefs, cacheDb)
        translateEnabled = prefs.autoTranslate

        setContentView(R.layout.activity_main)

        rootLayout = findViewById(R.id.rootLayout)
        topBar = findViewById(R.id.topBar)
        divider = findViewById(R.id.divider)
        progressBar = findViewById(R.id.progressBar)
        webView = findViewById(R.id.webView)
        btnBack = findViewById(R.id.btnBack)
        btnReload = findViewById(R.id.btnReload)
        btnHome = findViewById(R.id.btnHome)
        tvTitle = findViewById(R.id.tvTitle)
        btnTranslate = findViewById(R.id.btnTranslate)
        btnDark = findViewById(R.id.btnDark)
        btnSettings = findViewById(R.id.btnSettings)

        // Respect system bars (status bar / cutouts / IME) cleanly in both fullscreen and split-screen.
        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        setupWebView()
        setupToolbar()
        applyChromeTheme(prefs.darkMode)
        updateTranslateButton()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) webView.goBack() else finish()
            }
        })

        val startUrl = intent?.dataString?.takeIf { it.startsWith("https://") } ?: prefs.lastUrl
        webView.loadUrl(startUrl)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        val ws = webView.settings
        ws.javaScriptEnabled = true
        ws.domStorageEnabled = true
        ws.databaseEnabled = true
        ws.loadWithOverviewMode = true
        ws.useWideViewPort = true
        ws.builtInZoomControls = true
        ws.displayZoomControls = false
        ws.setSupportZoom(true)
        ws.setSupportMultipleWindows(false)
        ws.javaScriptCanOpenWindowsAutomatically = true
        ws.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        ws.textZoom = prefs.textZoom
        // Remove "; wv" so OAuth/login flows and modern sites don't block embedded WebView.
        ws.userAgentString = ws.userAgentString.replace("; wv", "")

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(webView, true)

        webView.addJavascriptInterface(NativeBridge(), "MatNative")

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (newProgress in 1..99) {
                    progressBar.visibility = View.VISIBLE
                    progressBar.progress = newProgress
                } else {
                    progressBar.visibility = View.GONE
                }
            }

            override fun onReceivedTitle(view: WebView?, title: String?) {
                if (!title.isNullOrBlank() && lastError.isBlank()) {
                    tvTitle.text = title
                }
            }
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val uri = request?.url ?: return false
                val scheme = uri.scheme?.lowercase() ?: return false
                if (scheme != "http" && scheme != "https") {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    } catch (_: Exception) {
                    }
                    return true
                }
                val host = uri.host?.lowercase() ?: return false
                if (isInAppHost(host)) return false
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                } catch (_: Exception) {
                }
                return true
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                inFlightCount = 0
                lastError = ""
                updateTranslateButton()
                if (url != null && isMathAcademyUrl(url)) {
                    prefs.lastUrl = url
                }
            }

            override fun onPageCommitVisible(view: WebView?, url: String?) {
                if (view != null && isSupportedUrl(url)) {
                    injectDark(view)
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                CookieManager.getInstance().flush()
                if (view == null) return
                btnBack.alpha = if (view.canGoBack()) 1.0f else 0.35f
                if (isSupportedUrl(url)) {
                    injectDark(view)
                    injectTranslator(view, url)
                }
            }
        }
    }

    private fun setupToolbar() {
        btnBack.setOnClickListener {
            if (webView.canGoBack()) webView.goBack()
        }
        btnReload.setOnClickListener {
            webView.reload()
        }
        btnHome.setOnClickListener {
            webView.loadUrl(Prefs.HOME_URL)
        }
        tvTitle.setOnClickListener {
            if (lastError.isNotBlank()) {
                AlertDialog.Builder(this)
                    .setTitle("Ошибка перевода")
                    .setMessage(lastError)
                    .setPositiveButton("OK", null)
                    .setNeutralButton("Настройки") { _, _ -> showSettingsDialog() }
                    .show()
            }
        }
        btnTranslate.setOnClickListener {
            if (isSupportedUrl(webView.url)) {
                dispatchToPage(JSONObject().put("type", "toggle"))
            } else {
                translateEnabled = !translateEnabled
                prefs.autoTranslate = translateEnabled
                updateTranslateButton()
            }
        }
        btnDark.setOnClickListener {
            val next = !prefs.darkMode
            prefs.darkMode = next
            applyChromeTheme(next)
            if (isSupportedUrl(webView.url)) {
                dispatchToPage(JSONObject().put("type", "setDark").put("on", next))
                // Also ensure localStorage & class update even if content.js isn't ready yet
                val js = """
                    (function(){
                      try { localStorage.setItem('mat-dark', ${if (next) "'1'" else "'0'"}); } catch(e){}
                      if (window.__matDark && window.__matDark.get() !== ${next}) {
                        window.__matDark.toggle();
                      }
                    })();
                """.trimIndent()
                webView.evaluateJavascript(js, null)
            }
        }
        btnSettings.setOnClickListener {
            showSettingsDialog()
        }
    }

    private fun applyChromeTheme(dark: Boolean) {
        val bg = if (dark) Color.parseColor("#1A1A1A") else Color.parseColor("#F3F4F6")
        val fg = if (dark) Color.parseColor("#E5E7EB") else Color.parseColor("#111827")
        val muted = if (dark) Color.parseColor("#9CA3AF") else Color.parseColor("#4B5563")
        val div = if (dark) Color.parseColor("#2B2B2B") else Color.parseColor("#E5E7EB")

        rootLayout.setBackgroundColor(bg)
        topBar.setBackgroundColor(bg)
        divider.setBackgroundColor(div)
        webView.setBackgroundColor(if (dark) Color.parseColor("#1A1A1A") else Color.WHITE)

        btnBack.setTextColor(fg)
        btnReload.setTextColor(fg)
        btnHome.setTextColor(fg)
        btnSettings.setTextColor(fg)
        tvTitle.setTextColor(if (lastError.isNotBlank()) Color.parseColor("#F87171") else muted)

        btnDark.text = if (dark) "☀" else "☾"
        btnDark.setTextColor(if (dark) Color.parseColor("#FBBF24") else Color.parseColor("#374151"))

        window.statusBarColor = bg
        window.navigationBarColor = bg
        val ctrl = WindowInsetsControllerCompat(window, window.decorView)
        ctrl.isAppearanceLightStatusBars = !dark
        ctrl.isAppearanceLightNavigationBars = !dark
    }

    private fun updateTranslateButton() {
        val color = when {
            !translateEnabled -> Color.parseColor("#6B7280")
            lastError.isNotBlank() -> Color.parseColor("#B91C1C")
            inFlightCount > 0 -> Color.parseColor("#2563EB")
            else -> Color.parseColor("#15803D")
        }
        btnTranslate.backgroundTintList = ColorStateList.valueOf(color)
        btnTranslate.text = when {
            !translateEnabled -> "EN"
            inFlightCount > 0 -> "RU · $inFlightCount…"
            lastError.isNotBlank() -> "RU !"
            else -> "RU"
        }
        if (lastError.isNotBlank()) {
            tvTitle.text = "Ошибка: $lastError"
            tvTitle.setTextColor(Color.parseColor("#F87171"))
        } else {
            val muted = if (prefs.darkMode) Color.parseColor("#9CA3AF") else Color.parseColor("#4B5563")
            tvTitle.setTextColor(muted)
            val title = webView.title
            if (!title.isNullOrBlank()) tvTitle.text = title
        }
    }

    private fun readAsset(path: String): String {
        return assetCache.getOrPut(path) {
            assets.open(path).bufferedReader().use { it.readText() }
        }
    }

    private fun injectStyleJs(id: String, css: String): String {
        val quoted = JSONObject.quote(css)
        return """
            (function(){
              if (document.getElementById('$id')) return;
              var s = document.createElement('style');
              s.id = '$id';
              s.textContent = $quoted;
              (document.head || document.documentElement).appendChild(s);
            })();
        """.trimIndent()
    }

    private fun injectDark(view: WebView) {
        val darkCss = readAsset("mat/dark.css") + "\nhtml.mat-dark { min-height: 100%; }\n"
        val darkJs = readAsset("mat/dark.js")
        val darkVal = if (prefs.darkMode) "1" else "0"
        val script = buildString {
            append(injectStyleJs("mat-dark-css", darkCss))
            append("\ntry { localStorage.setItem('mat-dark', '$darkVal'); } catch(e) {}\n")
            append("if (!window.__matDark) {\n")
            append(darkJs)
            append("\n}\n")
        }
        view.evaluateJavascript(script, null)
    }

    private fun injectTranslator(view: WebView, url: String?) {
        val isArxiv = isArxivUrl(url)
        val bridgeJs = readAsset("bridge.js")
        val contentCss = readAsset("mat/content.css")
        val colorsJs = readAsset("mat/colors.js")
        val contentJs = readAsset("mat/content.js")

        val script = buildString {
            append(bridgeJs)
            append("\n")
            append(injectStyleJs("mat-content-css", contentCss))
            append("\n")
            if (isArxiv) {
                append("if (!window.katex) {\n")
                append(readAsset("mat/katex.min.js"))
                append("\n}\n")
                append("if (!window.MAT_ARXIV_CATS) {\n")
                append(readAsset("mat/arxiv-cats.js"))
                append("\n}\n")
            }
            append(colorsJs)
            append("\n")
            append(contentJs)
            append("\nsetTimeout(function(){ window.__matPushState && window.__matPushState(); }, 150);\n")
        }
        view.evaluateJavascript(script, null)
    }

    private fun dispatchToPage(msg: JSONObject) {
        val arg = JSONObject.quote(msg.toString())
        webView.evaluateJavascript(
            "window.__matDispatch ? window.__matDispatch($arg) : '{}'"
        ) { raw ->
            if (raw != null && raw != "null") {
                try {
                    // evaluateJavascript returns a JSON-encoded string literal
                    val unquoted = JSONTokenerUnquote.unquote(raw)
                    applyPageState(JSONObject(unquoted))
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun applyPageState(st: JSONObject) {
        if (st.has("translate")) translateEnabled = st.optBoolean("translate", translateEnabled)
        if (st.has("inFlight")) inFlightCount = st.optInt("inFlight", 0)
        if (st.has("error")) lastError = st.optString("error", "")
        if (st.has("dark") && !st.isNull("dark")) {
            val d = st.optBoolean("dark", prefs.darkMode)
            if (d != prefs.darkMode) {
                prefs.darkMode = d
                applyChromeTheme(d)
            }
        }
        updateTranslateButton()
    }

    private fun showSettingsDialog() {
        val view = LayoutInflater.from(this).inflate(R.layout.dialog_settings, null)
        val rgProvider = view.findViewById<RadioGroup>(R.id.rgProvider)
        val rbDeepSeek = view.findViewById<RadioButton>(R.id.rbDeepSeek)
        val rbAnthropic = view.findViewById<RadioButton>(R.id.rbAnthropic)
        val cbAuto = view.findViewById<CheckBox>(R.id.cbAutoTranslate)
        val tvZoom = view.findViewById<TextView>(R.id.tvZoomLabel)
        val sbZoom = view.findViewById<SeekBar>(R.id.sbZoom)
        val etDsKey = view.findViewById<EditText>(R.id.etDeepseekKey)
        val etDsModel = view.findViewById<EditText>(R.id.etDeepseekModel)
        val etAntKey = view.findViewById<EditText>(R.id.etAnthropicKey)
        val etAntModel = view.findViewById<EditText>(R.id.etAnthropicModel)
        val tvCache = view.findViewById<TextView>(R.id.tvCacheCount)
        val btnClear = view.findViewById<Button>(R.id.btnClearCache)

        if (prefs.provider == "anthropic") rbAnthropic.isChecked = true else rbDeepSeek.isChecked = true
        cbAuto.isChecked = prefs.autoTranslate

        // Zoom range: 70%..150% in 5% steps (16 steps)
        val curZoom = prefs.textZoom
        sbZoom.progress = ((curZoom - 70) / 5).coerceIn(0, 16)
        tvZoom.text = "Масштаб текста: $curZoom%"
        sbZoom.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) {
                val z = 70 + progress * 5
                tvZoom.text = "Масштаб текста: $z%"
                if (fromUser) webView.settings.textZoom = z
            }
            override fun onStartTrackingTouch(seekBar: SeekBar?) = Unit
            override fun onStopTrackingTouch(seekBar: SeekBar?) = Unit
        })

        if (prefs.hasCustomDeepseekKey()) etDsKey.setText(prefs.deepseekKey)
        else if (prefs.deepseekKey.isNotBlank()) etDsKey.hint = "Встроенный ключ активен (введите свой для замены)"

        etDsModel.setText(prefs.deepseekModel)

        if (prefs.hasCustomAnthropicKey()) etAntKey.setText(prefs.anthropicKey)
        else if (prefs.anthropicKey.isNotBlank()) etAntKey.hint = "Встроенный ключ активен (введите свой для замены)"

        etAntModel.setText(prefs.anthropicModel)

        val count = cacheDb.count()
        tvCache.text = "Кэш: $count фрагментов"
        btnClear.setOnClickListener {
            cacheDb.clear()
            tvCache.text = "Кэш: 0 фрагментов"
            Toast.makeText(this, "Кэш переводов очищен", Toast.LENGTH_SHORT).show()
        }

        val oldProvider = prefs.provider

        AlertDialog.Builder(this)
            .setTitle("Настройки MathAcademy")
            .setView(view)
            .setPositiveButton("Сохранить") { _, _ ->
                val newProvider = if (rgProvider.checkedRadioButtonId == R.id.rbAnthropic) "anthropic" else "deepseek"
                prefs.provider = newProvider
                prefs.autoTranslate = cbAuto.isChecked
                val newZoom = 70 + sbZoom.progress * 5
                prefs.textZoom = newZoom
                webView.settings.textZoom = newZoom

                val dsKeyInput = etDsKey.text.toString().trim()
                if (dsKeyInput.isNotEmpty() || prefs.hasCustomDeepseekKey()) {
                    prefs.deepseekKey = dsKeyInput
                }
                prefs.deepseekModel = etDsModel.text.toString().trim().ifEmpty { "deepseek-chat" }

                val antKeyInput = etAntKey.text.toString().trim()
                if (antKeyInput.isNotEmpty() || prefs.hasCustomAnthropicKey()) {
                    prefs.anthropicKey = antKeyInput
                }
                prefs.anthropicModel = etAntModel.text.toString().trim().ifEmpty { "claude-opus-5-5" }

                if (newProvider != oldProvider && isSupportedUrl(webView.url)) {
                    dispatchToPage(JSONObject().put("type", "setProvider").put("provider", newProvider))
                }
            }
            .setNegativeButton("Отмена") { _, _ ->
                webView.settings.textZoom = prefs.textZoom
            }
            .show()
    }

    private fun isMathAcademyUrl(url: String?): Boolean {
        val host = Uri.parse(url ?: return false).host?.lowercase() ?: return false
        return host == "mathacademy.com" || host.endsWith(".mathacademy.com")
    }

    private fun isArxivUrl(url: String?): Boolean {
        val host = Uri.parse(url ?: return false).host?.lowercase() ?: return false
        return host == "arxiv.org" || host.endsWith(".arxiv.org")
    }

    private fun isSupportedUrl(url: String?): Boolean = isMathAcademyUrl(url) || isArxivUrl(url)

    private fun isInAppHost(host: String): Boolean {
        if (host == "mathacademy.com" || host.endsWith(".mathacademy.com")) return true
        if (host == "arxiv.org" || host.endsWith(".arxiv.org")) return true
        val authHosts = listOf(
            "accounts.google.com",
            "accounts.youtube.com",
            "appleid.apple.com",
            "stripe.com",
            "hcaptcha.com",
            "cloudflare.com",
            "recaptcha.net",
            "gstatic.com",
        )
        return authHosts.any { host == it || host.endsWith(".$it") }
    }

    private inner class NativeBridge {
        @JavascriptInterface
        fun postMessage(id: Int, msgJson: String) {
            executor.execute {
                val reply: JSONObject = try {
                    handleBridgeMessage(JSONObject(msgJson))
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("error", e.message ?: e.toString())
                }
                val encoded = JSONObject.quote(reply.toString())
                runOnUiThread {
                    if (!isDestroyed) {
                        webView.evaluateJavascript("window.__matResolve($id, $encoded);", null)
                    }
                }
            }
        }

        @JavascriptInterface
        fun onState(stateJson: String) {
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                try {
                    applyPageState(JSONObject(stateJson))
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun handleBridgeMessage(msg: JSONObject): JSONObject {
        return when (msg.optString("type")) {
            "translate" -> {
                val arr = msg.optJSONArray("sources") ?: JSONArray()
                val sources = List(arr.length()) { arr.optString(it) }
                val res = engine.translate(sources)
                JSONObject().put("ok", true).put("t", res)
            }
            "explain" -> {
                val arr = msg.optJSONArray("ids") ?: JSONArray()
                val ids = List(arr.length()) { arr.optString(it) }
                val cacheOnly = msg.optBoolean("cacheOnly", false)
                val res = engine.explain(ids, cacheOnly)
                JSONObject().put("ok", true).put("t", res)
            }
            "settings" -> {
                JSONObject()
                    .put("provider", prefs.provider)
                    .put("targetLang", prefs.targetLang)
                    .put("autoTranslate", prefs.autoTranslate)
            }
            "setProvider" -> {
                val p = msg.optString("provider", "deepseek")
                if (p == "deepseek" || p == "anthropic") prefs.provider = p
                JSONObject().put("ok", true)
            }
            "invalidate" -> {
                val arr = msg.optJSONArray("sources") ?: JSONArray()
                val sources = List(arr.length()) { arr.optString(it) }
                engine.invalidate(sources)
                JSONObject().put("ok", true)
            }
            "openOptions" -> {
                runOnUiThread { if (!isDestroyed) showSettingsDialog() }
                JSONObject().put("ok", true)
            }
            else -> JSONObject().put("ok", false).put("error", "Unknown message type")
        }
    }

    override fun onDestroy() {
        executor.shutdownNow()
        webView.destroy()
        super.onDestroy()
    }
}

private object JSONTokenerUnquote {
    fun unquote(jsStringLiteral: String): String {
        if (jsStringLiteral.length >= 2 && jsStringLiteral.first() == '"' && jsStringLiteral.last() == '"') {
            return JSONObject("{\"v\":$jsStringLiteral}").getString("v")
        }
        return jsStringLiteral
    }
}
