package ru.billyhargrove.matranslator

import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.ProtocolException
import java.nio.channels.ClosedChannelException
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.ThreadLocalRandom
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock

class TranslationEngine(
    private val prefs: Prefs,
    private val cache: TranslationCacheDb,
) {
    private val http: OkHttpClient get() = SharedNetworkStack.translateClient
    private val explainHttp: OkHttpClient get() = SharedNetworkStack.explainClient

    private inner class CancelableSlotPool(private val capacity: Int) {
        private var available = capacity

        fun tryAcquire(
            permits: Int,
            timeoutMs: Long,
            expectedGen: Long,
            expectedCancelGen: Long
        ): Boolean {
            val reqPermits = permits.coerceIn(1, capacity)
            val endNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs.coerceAtLeast(0L))
            cancelLock.lock()
            try {
                while (true) {
                    throwIfCanceled(expectedGen, expectedCancelGen)
                    if (available >= reqPermits) {
                        available -= reqPermits
                        return true
                    }
                    val remNanos = endNanos - System.nanoTime()
                    if (remNanos <= 0L) return false
                    cancelCond.awaitNanos(remNanos)
                }
            } finally {
                cancelLock.unlock()
            }
        }

        fun release(permits: Int) {
            val relPermits = permits.coerceIn(1, capacity)
            cancelLock.lock()
            try {
                available = (available + relPermits).coerceAtMost(capacity)
                cancelCond.signalAll()
            } finally {
                cancelLock.unlock()
            }
        }
    }

    private val translateSlots = CancelableSlotPool(2)
    private val explainSlots = CancelableSlotPool(1)
    private val activeCalls = ConcurrentHashMap.newKeySet<Call>()

    private class MaxTokensException(msg: String = "Ответ модели обрезан (MAX_TOKENS)") : IllegalStateException(msg)

    private val jsonType = "application/json; charset=utf-8".toMediaType()
    // Repair raw LaTeX backslashes BEFORE AOSP JSONTokener (which silently drops unknown escapes!)
    private val proseSafeBfnrtCmds =
        """(?:frac|forall|fbox|flat|frown\b|footnotesize\b|beta|begin|binom|big[A-Za-z]*\b|Big[A-Za-z]*\b|bmod\b|bullet\b|boxed\b|backslash\b|bowtie\b|breve\b|blacksquare\b|blacktriangleright\b|nabla|neq\b|not(?:in)?\b|nexists\b|nmid\b|nleq\b|ngeq\b|nless\b|ngtr\b|nparallel\b|nsubseteq\b|nsupseteq\b|nwarrow\b|nearrow\b|rho|right[A-Za-z]*|Rightarrow|rangle\b|rceil\b|rfloor\b|rbrace\b|rbrack\b|rtimes\b|restriction\b|tfrac|theta|times\b|tau\b|tilde|triangle[A-Za-z]*|tanh\b|therefore\b|thicksim\b|thickapprox\b|twoheadrightarrow\b)"""
    private val mathOnlyBfnrtCmds =
        """(?:$proseSafeBfnrtCmds|bf\b|bar\b|bm\b|bot\b|between\b|ne\b|nu\b|ni\b|neg\b|natural\b|rm\b|text[A-Za-z]*|to\b|top\b|tan\b|tiny\b)"""
    private val latexEscapeRegex = Regex(
        """(?<!\\)\\(?=(?:$proseSafeBfnrtCmds|(?!(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))[A-Za-z]{2,}))"""
    )
    private val inlineLatexSegmentRegex = Regex(
        """\$\$(?:[^$"\n\\]|\\.)+?\$\$|(?<!\\)\$(?:[^$"\n\\]|\\.)+?(?<!\\)\$|(?<!\\)\\{1,2}\((?:[^"\n\\]|\\.)+?(?<!\\)\\{1,2}\)|(?<!\\)\\{1,2}\[(?:[^"\n\\]|\\.)+?(?<!\\)\\{1,2}\]"""
    )
    private val currencyProseRegex = Regex(
        """^\$\d[\d,.]*(?:(?:[\s(\[\{"'«—–-]+|\\[nrt]\s*)[A-Za-zА-Яа-яЁё]{2,}|[\s.,;:!?)\-–—/+%kMB"\\]*\$$)"""
    )
    private val nonJsonBsRegex = Regex("""(?<!\\)\\(?!(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))""")
    private val currencyAbbrevNewlineRegex = Regex("""\\(?:ne\.g\.|ni\.e\.)""", RegexOption.IGNORE_CASE)
    private val latexStructuralCharRegex = Regex("""[{}_^=]""")
    private val inlineLatexBsRegex = Regex(
        """(\\+)(?=(?:$mathOnlyBfnrtCmds|(?!u[0-9a-fA-F]{4})(?![bfnrt])[A-Za-z{},;:!| %_#&^~()\[\]]))"""
    )
    private val shortNewlineCollideRegex = Regex("""^(?:ne|ni|nu|to|bf|bm|rm|bar|bot|top)\b""")
    private val envTokenRegex = Regex("""(\\+)(begin|end)\{[^}]+\}""")
    private val rawRowBreak3Regex = Regex(
        """(?<!\\)\\\\\\(?=(?:$mathOnlyBfnrtCmds|(?!u[0-9a-fA-F]{4})(?![bfnrt])[A-Za-z{},;:!| %_#&^~()\[\]]))"""
    )
    private val rawRowBreak2Regex = Regex(
        """(?<!\\)\\\\(?:(?![\\"])|(?=\\[nrt](?!(?:$mathOnlyBfnrtCmds))))"""
    )
    private val arxivIdRegex = Regex("""^(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?/\d{7}(?:v\d+)?)$""")
    private val entryRegex = Regex("""<entry\b[^>]*>([\s\S]*?)</entry>""")
    private val idRegex = Regex("""<id\b[^>]*>[^<]*/abs/([^<\s]+?)(v\d+)?\s*</id>""")
    private val titleRegex = Regex("""<title\b[^>]*>([\s\S]*?)</title>""")
    private val summaryRegex = Regex("""<summary\b[^>]*>([\s\S]*?)</summary>""")
    private val numericDecEntityRegex = Regex("""&#(\d+);""")
    private val numericHexEntityRegex = Regex("""&#x([0-9a-fA-F]+);""")
    private val xmlTagRegex = Regex("<[^>]+>")
    private val wsRegex = Regex("\\s+")

    private val inFlight = ConcurrentHashMap<String, CompletableFuture<String?>>()
    private val configGen = AtomicLong(0L)
    private val navCancelGen = AtomicLong(0L)
    private val netSwitchGen = AtomicLong(0L)
    private val cancelLock = ReentrantLock()
    private val cancelCond = cancelLock.newCondition()
    private val promptCache = ConcurrentHashMap<String, String>()
    private val sha1Digest = ThreadLocal.withInitial { MessageDigest.getInstance("SHA-1") }
    private val hexChars = "0123456789abcdef".toCharArray()

    @Volatile
    private var arxivNextAtNanos = 0L
    private val arxivLock = Any()

    private val rateLimitUntilNanos = AtomicLong(0L)
    private val lastRateLimitCode = AtomicInteger(429)
    private val throttledUntilNanos = AtomicLong(0L)
    private val consecutiveOkCount = AtomicInteger(0)
    private val noThinkingLevelModels = ConcurrentHashMap.newKeySet<String>()
    @Volatile
    private var nextStartAtNanos = 0L
    private val pacingLock = Any()
    private val retryDelayRegex = Regex(""""retryDelay"\s*:\s*"([\d.]+)s"|retry in\s+([\d.]+)\s*s""", RegexOption.IGNORE_CASE)

    private fun isThrottled(): Boolean = System.nanoTime() < throttledUntilNanos.get()

    private fun markThrottled() {
        consecutiveOkCount.set(0)
        val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(90L)
        throttledUntilNanos.accumulateAndGet(until) { cur, nxt -> if (nxt > cur) nxt else cur }
    }

    private fun markRequestOk() {
        if (isThrottled() && consecutiveOkCount.incrementAndGet() >= 6) {
            throttledUntilNanos.set(0L)
            consecutiveOkCount.set(0)
        }
    }

    private fun paceRequestStart(expectedGen: Long, expectedCancelGen: Long, deadlineNanos: Long) {
        val spacingMs = if (isThrottled()) 2200L else 550L
        val waitMs: Long
        synchronized(pacingLock) {
            val now = System.nanoTime()
            val at = if (nextStartAtNanos == 0L || now >= nextStartAtNanos) now else nextStartAtNanos
            waitMs = TimeUnit.NANOSECONDS.toMillis(at - now)
            val remMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - now)
            if (waitMs + 6_000L >= remMs) {
                throw IllegalStateException("Gemini таймаут")
            }
            nextStartAtNanos = at + TimeUnit.MILLISECONDS.toNanos(spacingMs)
        }
        if (waitMs > 0L) {
            waitInterruptible(waitMs, expectedGen, expectedCancelGen)
        }
    }

    private fun isTransientTransportDrop(t: Throwable?): Boolean {
        var cur = t
        var depth = 0
        while (cur != null && depth++ < 4) {
            if (cur is ProtocolException ||
                cur is ClosedChannelException ||
                cur.javaClass.simpleName == "ConnectionShutdownException" ||
                cur.javaClass.simpleName == "StreamResetException"
            ) {
                return true
            }
            cur = cur.cause
        }
        return false
    }

    private fun parseRetryDelayMs(respHeader: String?, body: String, attempt: Int): Long {
        val trimmed = respHeader?.trim()
        if (!trimmed.isNullOrEmpty()) {
            trimmed.toDoubleOrNull()?.let { sec ->
                if (sec > 0) return (sec * 1000.0).toLong().coerceIn(2000L, 120_000L)
            }
            // RFC 9110 HTTP-date fallback
            runCatching {
                val fmt = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss z", Locale.US).apply {
                    timeZone = TimeZone.getTimeZone("GMT")
                }
                val dt = fmt.parse(trimmed)
                if (dt != null) {
                    val delta = dt.time - System.currentTimeMillis()
                    if (delta > 0L) return delta.coerceIn(2000L, 120_000L)
                }
            }
        }
        retryDelayRegex.find(body)?.let { m ->
            val raw = m.groupValues[1].ifEmpty { m.groupValues[2] }
            raw.toDoubleOrNull()?.let { sec ->
                if (sec > 0) return ((sec * 1000.0).toLong() + 400L).coerceIn(2000L, 120_000L)
            }
        }
        return (3000L shl attempt.coerceAtMost(3)).coerceAtMost(30_000L)
    }

    private fun extendRateLimit(delayMs: Long, statusCode: Int) {
        val target = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(delayMs)
        val prev = rateLimitUntilNanos.getAndAccumulate(target) { cur, nxt -> if (nxt > cur) nxt else cur }
        if (target > prev || statusCode == 429) {
            lastRateLimitCode.set(statusCode)
        }
    }

    private fun signalCancelWaiters() {
        cancelLock.lock()
        try {
            cancelCond.signalAll()
        } finally {
            cancelLock.unlock()
        }
    }

    private fun isCanceled(expectedGen: Long, expectedCancelGen: Long): Boolean {
        if (expectedGen >= 0L && configGen.get() != expectedGen) return true
        if (expectedCancelGen >= 0L && navCancelGen.get() != expectedCancelGen) return true
        return false
    }

    private fun throwIfCanceled(expectedGen: Long, expectedCancelGen: Long) {
        if (expectedGen >= 0L && configGen.get() != expectedGen) {
            throw IllegalStateException("Canceled: config changed")
        }
        if (expectedCancelGen >= 0L && navCancelGen.get() != expectedCancelGen) {
            throw IOException("Canceled")
        }
    }

    private fun waitInterruptible(delayMs: Long, expectedGen: Long, expectedCancelGen: Long) {
        if (delayMs <= 0L) {
            throwIfCanceled(expectedGen, expectedCancelGen)
            return
        }
        val endNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(delayMs)
        cancelLock.lock()
        try {
            while (true) {
                throwIfCanceled(expectedGen, expectedCancelGen)
                val remNanos = endNanos - System.nanoTime()
                if (remNanos <= 0L) return
                cancelCond.awaitNanos(remNanos)
            }
        } finally {
            cancelLock.unlock()
        }
    }

    private fun waitWhileOffline(expectedGen: Long, expectedCancelGen: Long, deadlineNanos: Long) {
        if (SharedNetworkStack.networkAvailable) return
        val remMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
        val maxWaitMs = minOf(15_000L, remMs - 6_000L)
        if (maxWaitMs <= 0L) {
            throwIfCanceled(expectedGen, expectedCancelGen)
            return
        }
        val endNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(maxWaitMs)
        cancelLock.lock()
        try {
            while (!SharedNetworkStack.networkAvailable) {
                throwIfCanceled(expectedGen, expectedCancelGen)
                val leftNanos = endNanos - System.nanoTime()
                if (leftNanos <= 0L) return
                cancelCond.awaitNanos(leftNanos)
            }
        } finally {
            cancelLock.unlock()
        }
    }

    fun onConfigChanged() {
        configGen.incrementAndGet()
        rateLimitUntilNanos.set(0L)
        lastRateLimitCode.set(429)
        throttledUntilNanos.set(0L)
        consecutiveOkCount.set(0)
        noThinkingLevelModels.clear()
        synchronized(pacingLock) {
            nextStartAtNanos = 0L
        }
        signalCancelWaiters()
        for (call in activeCalls) {
            runCatching { call.cancel() }
        }
    }

    fun onNetworkChanged() {
        netSwitchGen.incrementAndGet()
        for (call in activeCalls) {
            runCatching { call.cancel() }
        }
    }

    fun onNetworkAvailable() {
        signalCancelWaiters()
    }

    fun currentCancelGen(): Long = navCancelGen.get()

    fun cancelActiveCalls() {
        navCancelGen.incrementAndGet()
        if (System.nanoTime() >= rateLimitUntilNanos.get()) {
            synchronized(pacingLock) {
                nextStartAtNanos = 0L
            }
        }
        signalCancelWaiters()
        for (call in activeCalls) {
            runCatching { call.cancel() }
        }
    }

    fun prewarm() {
        SharedNetworkStack.prewarm()
    }

    private fun systemPrompt(lang: String): String = promptCache.computeIfAbsent(lang) {
        """Translate English math/science web fragments (MathAcademy, arXiv) into $lang.
Input: JSON {id: fragment}. Output: ONLY a compact single-line JSON object with the exact same keys (no markdown fences, no extra whitespace).
Style:
- Write clear, lively, engaging, natural $lang — like a great, sharp math teacher explaining an idea so it immediately clicks.
- Rephrase smoothly into idiomatic $lang instead of stiff word-for-word calques, keeping exact mathematical meaning, rigor, and source conciseness (no extra sentences or filler).
- Keep terminology and voice consistent across fragments (in Russian problem prompts, use polite imperatives: Найдите, Вычислите, Выберите, Упростите).
- Short UI labels and headers stay crisp; preserve their letter case style.
Terminology (for Russian): evaluate → вычислите, leading coefficient → старший коэффициент, end behavior → поведение на бесконечности, reference angle → опорный угол, upward-opening parabola → парабола с ветвями вверх, factor → разложите на множители, sketch the graph → постройте график, piecewise → кусочно-заданная, antiderivative → первообразная, domain / range → область определения / множество значений, plug in / substitute → подставьте, cancel out → сокращаются, combine like terms → приведите подобные слагаемые, completing the square → выделение полного квадрата, isolate x → выразите x, x-/y-intercept → точка пересечения с осью Ox/Oy, dot / cross product → скалярное / векторное произведение, one-to-one / onto → инъективная / сюръективная; use established field terms in research papers.
Tags & math:
- Copy every <x i="N"></x> (formula/widget) and <gN>...</gN> (formatting) tag exactly once with the same index; never drop, duplicate, or renumber them. Place <x> where it fits grammatically; translate text inside <gN>; never invent raw HTML tags absent from the source.
- Keep a single space between words and <x> tags (except hyphenated forms like <x i="0"></x>-й), and never leave spaces between a tag and adjacent brackets/punctuation or inside <gN> before punctuation, e.g. (<x i="0"></x>), <g0>значение</g0>,.
- Use natural punctuation; if the source omits trailing punctuation right after a clause-ending <x> (baked inside the formula), do not add a duplicate period or comma.
- Never alter math, variable names, numbers, or code."""
    }

    private fun whySystemPrompt(lang: String): String = promptCache.computeIfAbsent("why:$lang") {
        """You explain new arXiv papers to a curious non-specialist (a student who knows basic university math).
Input: a JSON object mapping arXiv ids to {title, abstract}. Output: ONLY a compact single-line JSON object with the same keys.
Each value: 1–2 short sentences in $lang, plain language, no jargon without a hint of meaning.
Write every formula or math symbol as inline LaTeX in single dollars, e.g. ${'$'}a^{2^n}+1${'$'}, ${'$'}\mathbb{Z}_p${'$'}; never use ${'$'}${'$'}, \(…\), \[…\], raw currency ${'$'}, or ^ / _ outside ${'$'}…${'$'}.
Say what was actually done and why someone might care (a link to something familiar, an application, a famous problem).
If the paper is a narrow technical result, honestly say so in a few words. No hype, no filler openings like "This paper…" or "В этой статье…", start with the substance."""
    }

    fun sha1(s: String): String {
        val md = sha1Digest.get()!!
        md.reset()
        val digest = md.digest(s.toByteArray(Charsets.UTF_8))
        val chars = CharArray(digest.size * 2)
        for (i in digest.indices) {
            val v = digest[i].toInt() and 0xFF
            chars[i * 2] = hexChars[v ushr 4]
            chars[i * 2 + 1] = hexChars[v and 0x0F]
        }
        return String(chars)
    }

    private fun tryParseDirect(text: String): JSONObject? {
        try { return JSONObject(text) } catch (_: Exception) {}
        val a = text.indexOf('{')
        val b = text.lastIndexOf('}')
        if (a >= 0 && b > a) {
            try { return JSONObject(text.substring(a, b + 1)) } catch (_: Exception) {}
        }
        return null
    }

    private fun isCurrencyProseSeg(seg: String, nextCh: Char): Boolean {
        if (seg.length < 2 || seg[0] != '$' || seg[1] == '$') return false
        if (latexStructuralCharRegex.containsMatchIn(seg) || nonJsonBsRegex.containsMatchIn(seg)) return false
        if (!currencyProseRegex.containsMatchIn(seg)) return false
        if (inlineLatexBsRegex.containsMatchIn(seg)) {
            val followedByDigit = nextCh in '0'..'9'
            if (!followedByDigit && !currencyAbbrevNewlineRegex.containsMatchIn(seg)) return false
        }
        return true
    }

    private fun repairRawEnvRowBreaks(seg: String): String {
        if (!seg.contains("\\begin{")) return seg
        val stack = ArrayList<Boolean>(4)
        val sb = StringBuilder(seg.length + 16)
        var last = 0
        fun fixChunk(chunk: String): String =
            rawRowBreak2Regex.replace(
                rawRowBreak3Regex.replace(chunk) { """\\\\\\""" }
            ) { """\\\\""" }
        for (m in envTokenRegex.findAll(seg)) {
            val chunk = seg.substring(last, m.range.first)
            sb.append(if (stack.isNotEmpty() && stack[stack.lastIndex]) fixChunk(chunk) else chunk)
            sb.append(m.value)
            val isOddBs = (m.groupValues[1].length % 2) == 1
            if (m.groupValues[2] == "begin") {
                stack.add(isOddBs)
            } else if (stack.isNotEmpty()) {
                stack.removeAt(stack.lastIndex)
            }
            last = m.range.last + 1
        }
        val tail = seg.substring(last)
        sb.append(if (stack.isNotEmpty() && stack[stack.lastIndex]) fixChunk(tail) else tail)
        return sb.toString()
    }

    private fun repairInlineLatexBackslashes(raw: String): String {
        if (raw.indexOf('\\') < 0) return raw
        if (raw.indexOf('$') < 0 && !raw.contains("\\(") && !raw.contains("\\[")) return raw
        return inlineLatexSegmentRegex.replace(raw) { m ->
            val seg = m.value
            val nextIdx = m.range.last + 1
            val nextCh = if (nextIdx < raw.length) raw[nextIdx] else '\u0000'
            if (isCurrencyProseSeg(seg, nextCh)) {
                seg
            } else {
                val withRows = repairRawEnvRowBreaks(seg)
                inlineLatexBsRegex.replace(withRows) { bm ->
                    val bs = bm.groupValues[1]
                    if (bs.length % 2 == 0) {
                        bs
                    } else if (bs.length >= 5 && shortNewlineCollideRegex.containsMatchIn(withRows.substring(bm.range.last + 1))) {
                        bs
                    } else {
                        "$bs\\"
                    }
                }
            }
        }
    }

    private fun parseJsonObject(raw: String, repairLatex: Boolean = false): JSONObject {
        if (repairLatex && raw.indexOf('\\') >= 0) {
            val inlineRepaired = repairInlineLatexBackslashes(raw)
            val fullRepaired = latexEscapeRegex.replace(inlineRepaired, """\\\\""")
            tryParseDirect(fullRepaired)?.let { return it }
            if (inlineRepaired != raw) {
                tryParseDirect(inlineRepaired)?.let { return it }
            }
        }
        tryParseDirect(raw)?.let { return it }
        if (raw.indexOf('\\') >= 0) {
            tryParseDirect(latexEscapeRegex.replace(raw, """\\\\"""))?.let { return it }
        }
        throw IllegalStateException("Модель вернула не JSON")
    }

    private fun callGemini(
        payload: JSONObject,
        system: String,
        client: OkHttpClient = http,
        slots: CancelableSlotPool = translateSlots,
        deadlineNanos: Long = System.nanoTime() + TimeUnit.SECONDS.toNanos(86),
        expectedGen: Long = -1L,
        expectedCancelGen: Long = -1L,
        repairLatex: Boolean = false
    ): JSONObject {
        val rawKey = prefs.geminiKey
        if (rawKey.isBlank()) throw IllegalStateException("Нет ключа Gemini — откройте настройки")
        if (!Prefs.isValidGeminiKey(rawKey)) {
            throw IllegalStateException("Некорректный ключ Gemini — проверьте настройки")
        }
        val key = Prefs.sanitizeGeminiKey(rawKey)
        if (key.isEmpty()) throw IllegalStateException("Нет ключа Gemini — откройте настройки")
        val model = Prefs.sanitizeGeminiModel(prefs.geminiModel)
            .takeIf { it.isNotEmpty() && Prefs.isValidGeminiModel(it) }
            ?: Prefs.DEFAULT_GEMINI_MODEL
        val thinkingLevel = prefs.geminiThinkingLevel.trim().uppercase()
        val thinkingCacheKey = "$model:$thinkingLevel"
        fun buildBodyStr(includeThinking: Boolean): String {
            val genCfg = JSONObject().put("responseMimeType", "application/json")
            if (includeThinking && thinkingLevel.isNotEmpty() && thinkingLevel != "OFF" && thinkingLevel != "NONE") {
                genCfg.put("thinkingConfig", JSONObject().put("thinkingLevel", thinkingLevel))
            }
            return JSONObject().apply {
                put("systemInstruction", JSONObject().put("parts", JSONArray().put(JSONObject().put("text", system))))
                put(
                    "contents",
                    JSONArray().put(
                        JSONObject()
                            .put("role", "user")
                            .put("parts", JSONArray().put(JSONObject().put("text", payload.toString())))
                    )
                )
                put("generationConfig", genCfg)
            }.toString()
        }
        var useThinking = !noThinkingLevelModels.contains(thinkingCacheKey)
        var reqBodyStr = buildBodyStr(useThinking)
        val maxRetries = 3
        val maxNetSwitchRetries = 2
        val maxTransportDropRetries = 2
        val ioBackoffMs = longArrayOf(600L, 1800L, 4200L)
        var lastError: Throwable? = null
        var attempt = 0
        var netSwitchRetries = 0
        var transportDropRetries = 0
        var jsonRetried = false

        while (attempt <= maxRetries) {
            throwIfCanceled(expectedGen, expectedCancelGen)
            if (!SharedNetworkStack.networkAvailable) {
                waitWhileOffline(expectedGen, expectedCancelGen, deadlineNanos)
                if (!SharedNetworkStack.networkAvailable) {
                    throw lastError ?: IOException("Нет сети")
                }
            }
            val remBeforeMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
            if (remBeforeMs < 6_000L) {
                throw lastError ?: IllegalStateException("Gemini таймаут")
            }

            val cooldownRemMs = TimeUnit.NANOSECONDS.toMillis(rateLimitUntilNanos.get() - System.nanoTime())
            if (cooldownRemMs > 0L) {
                if (cooldownRemMs > 45_000L || cooldownRemMs + 6_000L > remBeforeMs) {
                    val sec = ((cooldownRemMs + 999L) / 1000L).coerceAtLeast(1L)
                    throw IllegalStateException("Gemini ${lastRateLimitCode.get()}: пауза ${sec}с")
                }
                waitInterruptible(
                    cooldownRemMs + ThreadLocalRandom.current().nextLong(80L, 360L),
                    expectedGen,
                    expectedCancelGen
                )
                continue
            }

            val remForAcquireMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
            if (remForAcquireMs < 6_000L) {
                throw lastError ?: IllegalStateException("Gemini таймаут")
            }
            // AIMD concurrency: allow 2 parallel H2 streams normally; drop to 1 for 90s after 429/503
            val permits = if (slots === translateSlots && isThrottled()) 2 else 1
            val waitAcquireMs = (remForAcquireMs - 6_000L).coerceAtLeast(1L)
            if (!slots.tryAcquire(permits, waitAcquireMs, expectedGen, expectedCancelGen)) {
                throw IllegalStateException("Gemini таймаут очереди")
            }

            if (isCanceled(expectedGen, expectedCancelGen)) {
                slots.release(permits)
                throwIfCanceled(expectedGen, expectedCancelGen)
            }

            // Re-verify remaining deadline (>= 6000ms) and rate limit AFTER acquiring slot
            val remPostAcquireMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
            if (remPostAcquireMs < 6_000L) {
                slots.release(permits)
                throw lastError ?: IllegalStateException("Gemini таймаут")
            }
            val postCooldownMs = TimeUnit.NANOSECONDS.toMillis(rateLimitUntilNanos.get() - System.nanoTime())
            if (postCooldownMs > 0L) {
                slots.release(permits)
                if (postCooldownMs > 45_000L || postCooldownMs + 6_000L > remPostAcquireMs) {
                    val sec = ((postCooldownMs + 999L) / 1000L).coerceAtLeast(1L)
                    throw IllegalStateException("Gemini ${lastRateLimitCode.get()}: пауза ${sec}с")
                }
                waitInterruptible(
                    postCooldownMs + ThreadLocalRandom.current().nextLong(100L, 450L),
                    expectedGen,
                    expectedCancelGen
                )
                continue
            }

            // Pacing prevents RPM burst spikes (550ms normal, 2200ms while throttled)
            try {
                paceRequestStart(expectedGen, expectedCancelGen, deadlineNanos)
            } catch (t: Throwable) {
                slots.release(permits)
                throw t
            }

            // Re-check rateLimitUntilNanos immediately after paceRequestStart() in case a sibling tripped 429/503 during sleep
            val remExecMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
            if (remExecMs < 6_000L) {
                slots.release(permits)
                throw lastError ?: IllegalStateException("Gemini таймаут")
            }
            val postPaceCooldownMs = TimeUnit.NANOSECONDS.toMillis(rateLimitUntilNanos.get() - System.nanoTime())
            if (postPaceCooldownMs > 0L) {
                slots.release(permits)
                if (postPaceCooldownMs > 45_000L || postPaceCooldownMs + 6_000L > remExecMs) {
                    val sec = ((postPaceCooldownMs + 999L) / 1000L).coerceAtLeast(1L)
                    throw IllegalStateException("Gemini ${lastRateLimitCode.get()}: пауза ${sec}с")
                }
                waitInterruptible(
                    postPaceCooldownMs + ThreadLocalRandom.current().nextLong(100L, 450L),
                    expectedGen,
                    expectedCancelGen
                )
                continue
            }

            val req = Request.Builder()
                .url("https://generativelanguage.googleapis.com/v1beta/models/$model:generateContent")
                .header("x-goog-api-key", key)
                .post(reqBodyStr.toRequestBody(jsonType))
                .build()

            var retryDelayAfterRelease = -1L
            var retryImmediateNoThinking = false
            var retryCountAsNetSwitch = false
            var retryCountAsTransportDrop = false
            var waitOfflineAfterRelease = false
            var okRespBody: String? = null
            val callNetSwitchGen = netSwitchGen.get()
            val call = client.newCall(req)
            // Clamp per-call timeout strictly to remaining deadline budget (prevents outliving content.js 102s!)
            val capMs = minOf(client.callTimeoutMillis.toLong(), remExecMs)
            call.timeout().timeout(capMs, TimeUnit.MILLISECONDS)
            activeCalls.add(call)
            try {
                throwIfCanceled(expectedGen, expectedCancelGen)
                if (netSwitchGen.get() != callNetSwitchGen) throw IOException("Network switched")
                call.execute().use { resp ->
                    throwIfCanceled(expectedGen, expectedCancelGen)
                    val respBody = resp.body?.string().orEmpty()
                    if (resp.isSuccessful) {
                        throwIfCanceled(expectedGen, expectedCancelGen)
                        markRequestOk()
                        okRespBody = respBody
                        return@use
                    }
                    // Auto-fallback if user switches to a model that rejects thinkingConfig/thinkingLevel
                    if (resp.code == 400 && useThinking &&
                        (respBody.contains("thinkingLevel", ignoreCase = true) ||
                            respBody.contains("thinking_level", ignoreCase = true) ||
                            respBody.contains("thinking level", ignoreCase = true) ||
                            respBody.contains("thinkingConfig", ignoreCase = true) ||
                            respBody.contains("thinking_config", ignoreCase = true))
                    ) {
                        noThinkingLevelModels.add(thinkingCacheKey)
                        useThinking = false
                        reqBodyStr = buildBodyStr(false)
                        retryImmediateNoThinking = true
                        return@use
                    }
                    val retryable = resp.code == 429 || resp.code == 500 || resp.code == 502 || resp.code == 503 || resp.code == 504
                    if (retryable) {
                        val rawDelayMs = parseRetryDelayMs(resp.header("Retry-After"), respBody, attempt)
                        val delayMs = if (resp.code == 503) minOf(rawDelayMs, 12_000L) else rawDelayMs
                        if (resp.code == 429) {
                            markThrottled()
                            extendRateLimit(delayMs, 429)
                        } else if (resp.code == 503) {
                            markThrottled()
                            extendRateLimit(delayMs, 503)
                        }
                        val friendlyErr = if (resp.code == 429 || resp.code == 503) {
                            val sec = ((delayMs + 999L) / 1000L).coerceAtLeast(1L)
                            IllegalStateException("Gemini ${resp.code}: пауза ${sec}с")
                        } else {
                            IllegalStateException("Gemini ${resp.code}: ${CrashReporter.redact(respBody.take(512), prefs.geminiKey).take(200)}")
                        }
                        lastError = friendlyErr
                        val remNowMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
                        if (attempt < maxRetries && delayMs <= 45_000L && delayMs + 6_000L < remNowMs) {
                            retryDelayAfterRelease = delayMs + ThreadLocalRandom.current().nextLong(100L, 450L)
                            return@use
                        }
                        if (resp.code == 429 || resp.code == 503) {
                            throw friendlyErr
                        }
                    }
                    throw IllegalStateException("Gemini ${resp.code}: ${CrashReporter.redact(respBody.take(512), prefs.geminiKey).take(300)}")
                }
            } catch (ioe: IOException) {
                if (isCanceled(expectedGen, expectedCancelGen)) {
                    throw ioe
                }
                val switchedNet = netSwitchGen.get() != callNetSwitchGen
                if (!switchedNet) {
                    SharedNetworkStack.evictIdleAsync()
                }
                lastError = ioe
                val remNowMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
                val swBackoff = if (netSwitchRetries == 0) 450L else 900L
                val transportDrop = isTransientTransportDrop(ioe)
                if (switchedNet && netSwitchRetries < maxNetSwitchRetries && swBackoff + 6_000L < remNowMs) {
                    retryCountAsNetSwitch = true
                    retryDelayAfterRelease = swBackoff
                } else if (!SharedNetworkStack.networkAvailable && attempt < maxRetries && remNowMs > 6_000L) {
                    waitOfflineAfterRelease = true
                } else if (transportDrop && transportDropRetries < maxTransportDropRetries && 450L + 6_000L < remNowMs) {
                    retryCountAsTransportDrop = true
                    retryDelayAfterRelease = 250L + ThreadLocalRandom.current().nextLong(50L, 200L)
                } else {
                    val backoff = if (switchedNet) swBackoff else ioBackoffMs[attempt.coerceAtMost(ioBackoffMs.lastIndex)]
                    if (attempt < maxRetries && backoff + 6_000L < remNowMs) {
                        retryDelayAfterRelease = if (switchedNet) {
                            backoff
                        } else {
                            backoff + ThreadLocalRandom.current().nextLong(50L, 250L)
                        }
                    } else {
                        throw ioe
                    }
                }
            } finally {
                activeCalls.remove(call)
                slots.release(permits)
            }

            if (retryImmediateNoThinking) continue

            // Parse JSON OUTSIDE the semaphore so next request can proceed immediately
            if (okRespBody != null) {
                var finishReason = ""
                try {
                    val j = JSONObject(okRespBody!!)
                    val blockReason = j.optJSONObject("promptFeedback")?.optString("blockReason").orEmpty()
                    if (blockReason.isNotEmpty() && !blockReason.equals("BLOCK_REASON_UNSPECIFIED", ignoreCase = true)) {
                        throw IllegalStateException("Gemini blocked ($blockReason)")
                    }
                    val cand0 = j.optJSONArray("candidates")?.optJSONObject(0)
                    finishReason = cand0?.optString("finishReason").orEmpty()
                    if (finishReason == "SAFETY" ||
                        finishReason == "RECITATION" ||
                        finishReason == "PROHIBITED_CONTENT" ||
                        finishReason == "BLOCKLIST" ||
                        finishReason == "SPII"
                    ) {
                        throw IllegalStateException("Gemini blocked ($finishReason)")
                    }
                    val parts = cand0?.optJSONObject("content")?.optJSONArray("parts")
                    val sb = StringBuilder()
                    if (parts != null) {
                        for (i in 0 until parts.length()) {
                            val part = parts.optJSONObject(i) ?: continue
                            if (part.optBoolean("thought", false)) continue
                            val t = part.optString("text", "")
                            if (t.isNotEmpty()) sb.append(t)
                        }
                    }
                    return parseJsonObject(sb.toString(), repairLatex = repairLatex)
                } catch (e: Exception) {
                    val isJsonParseFailure = e is JSONException || (e.message?.contains("не JSON") == true)
                    if (finishReason == "MAX_TOKENS" && isJsonParseFailure) {
                        throw MaxTokensException()
                    }
                    // Never waste 25s retrying an identical oversized batch that hit MAX_TOKENS
                    val canRetryJson = !jsonRetried && finishReason != "MAX_TOKENS" && attempt < maxRetries &&
                        isJsonParseFailure
                    if (canRetryJson) {
                        jsonRetried = true
                        lastError = e
                        attempt++
                        waitInterruptible(350L, expectedGen, expectedCancelGen)
                        continue
                    }
                    throw e
                }
            }

            if (waitOfflineAfterRelease) {
                attempt++
                waitWhileOffline(expectedGen, expectedCancelGen, deadlineNanos)
                if (!SharedNetworkStack.networkAvailable) {
                    throw lastError ?: IOException("Нет сети")
                }
                continue
            }

            if (retryCountAsNetSwitch) {
                netSwitchRetries++
                if (retryDelayAfterRelease > 0L) {
                    waitInterruptible(retryDelayAfterRelease, expectedGen, expectedCancelGen)
                }
                continue
            }

            if (retryCountAsTransportDrop) {
                transportDropRetries++
                if (retryDelayAfterRelease > 0L) {
                    waitInterruptible(retryDelayAfterRelease, expectedGen, expectedCancelGen)
                }
                continue
            }

            attempt++
            if (retryDelayAfterRelease > 0L) {
                waitInterruptible(retryDelayAfterRelease, expectedGen, expectedCancelGen)
            }
        }
        throw lastError ?: IllegalStateException("Gemini: не удалось получить ответ")
    }

    private fun callTranslateBatch(
        items: List<Map.Entry<String, Triple<String, String, CompletableFuture<String?>>>>,
        lang: String,
        deadlineNanos: Long,
        expectedGen: Long,
        expectedCancelGen: Long,
        depth: Int = 0,
        onLeafSuccess: (Map<String, String>) -> Unit = {}
    ): Map<String, String> {
        val payload = JSONObject()
        items.forEachIndexed { idx, (_, triple) ->
            payload.put(idx.toString(), triple.second)
        }
        return try {
            val res = callGemini(
                payload = payload,
                system = systemPrompt(lang),
                client = http,
                slots = translateSlots,
                deadlineNanos = deadlineNanos,
                expectedGen = expectedGen,
                expectedCancelGen = expectedCancelGen,
                repairLatex = true
            )
            val map = HashMap<String, String>(items.size)
            items.forEachIndexed { idx, (k, _) ->
                val t = (res.opt(idx.toString()) as? String).orEmpty()
                if (t.isNotEmpty()) map[k] = t
            }
            if (map.isNotEmpty()) {
                onLeafSuccess(map)
            }
            map
        } catch (mte: MaxTokensException) {
            val remMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
            if (items.size <= 1 || depth >= 3 || remMs <= 12_000L) {
                throw mte
            }
            val mid = items.size / 2
            val combined = HashMap<String, String>(items.size)
            combined.putAll(
                callTranslateBatch(
                    items.subList(0, mid),
                    lang,
                    deadlineNanos,
                    expectedGen,
                    expectedCancelGen,
                    depth + 1,
                    onLeafSuccess
                )
            )
            combined.putAll(
                callTranslateBatch(
                    items.subList(mid, items.size),
                    lang,
                    deadlineNanos,
                    expectedGen,
                    expectedCancelGen,
                    depth + 1,
                    onLeafSuccess
                )
            )
            combined
        }
    }

    fun translate(sources: List<String>, expectedCancelGen: Long = navCancelGen.get()): JSONArray {
        val lang = prefs.targetLang
        val gen = configGen.get()
        val cancelGen = expectedCancelGen
        throwIfCanceled(gen, cancelGen)
        val clearEp = cache.currentClearEpoch()
        val delGen = cache.currentDeleteGen()
        val prefix = "t:gemini:$lang:"
        val keys = sources.map { prefix + sha1(it) }
        val cached = cache.getBatch(keys)
        val out = arrayOfNulls<String>(sources.size)

        val owned = LinkedHashMap<String, Triple<String, String, CompletableFuture<String?>>>()
        val awaited = LinkedHashMap<String, CompletableFuture<String?>>()
        val missingIndices = mutableListOf<Int>()

        for (i in sources.indices) {
            val k = keys[i]
            val v = cached[k]
            if (v != null) {
                out[i] = v
                continue
            }
            if (owned.containsKey(k) || awaited.containsKey(k)) {
                missingIndices.add(i)
                continue
            }

            val keyDelGen = cache.lastDeletedGenFor(k)
            val flightKey = "$gen:$cancelGen:$clearEp:$keyDelGen:$k"
            val newFuture = CompletableFuture<String?>()
            val existing = inFlight.putIfAbsent(flightKey, newFuture)
            if (existing == null) {
                // Re-check RAM after acquiring in-flight ownership to close TOCTOU window
                val lateHit = cache.getMem(k)
                if (lateHit != null) {
                    inFlight.remove(flightKey, newFuture)
                    newFuture.complete(lateHit)
                    out[i] = lateHit
                } else {
                    missingIndices.add(i)
                    owned[k] = Triple(flightKey, sources[i], newFuture)
                }
            } else {
                missingIndices.add(i)
                awaited[k] = existing
            }
        }

        val deadlineNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(88)
        val resolved = HashMap<String, String>(owned.size + awaited.size)
        var ownedError: Throwable? = null

        if (owned.isNotEmpty()) {
            val persistedKeys = HashSet<String>(owned.size)
            val onLeafSuccess: (Map<String, String>) -> Unit = { leafMap ->
                val freshStore = HashMap<String, String>(leafMap.size)
                for ((k, tr) in leafMap) {
                    if (owned.containsKey(k) && persistedKeys.add(k)) {
                        resolved[k] = tr
                        freshStore[k] = tr
                    }
                }
                if (freshStore.isNotEmpty() && configGen.get() == gen) {
                    cache.putBatchAsync(freshStore, clearEp, delGen)
                }
                for ((k, tr) in freshStore) {
                    owned[k]?.let { triple ->
                        inFlight.remove(triple.first, triple.third)
                        triple.third.complete(tr)
                    }
                }
            }
            try {
                val ownedList = owned.entries.toList()
                callTranslateBatch(
                    items = ownedList,
                    lang = lang,
                    deadlineNanos = deadlineNanos,
                    expectedGen = gen,
                    expectedCancelGen = cancelGen,
                    onLeafSuccess = onLeafSuccess
                )
                for ((k, triple) in ownedList) {
                    if (k !in persistedKeys) {
                        inFlight.remove(triple.first, triple.third)
                        triple.third.complete(null)
                    }
                }
            } catch (e: Throwable) {
                if (e is InterruptedException) Thread.currentThread().interrupt()
                for ((k, triple) in owned) {
                    if (k !in persistedKeys) {
                        inFlight.remove(triple.first, triple.third)
                        triple.third.completeExceptionally(e)
                    }
                }
                if (isCanceled(gen, cancelGen) || e is InterruptedException) {
                    throw e
                }
                ownedError = e
            } finally {
                for ((_, triple) in owned) {
                    inFlight.remove(triple.first, triple.third)
                    if (!triple.third.isDone) triple.third.complete(null)
                }
            }
        }

        var firstAwaitError: Throwable? = null
        for ((k, fut) in awaited) {
            val remMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
            if (remMs <= 0L && !fut.isDone) {
                if (firstAwaitError == null) firstAwaitError = IllegalStateException("Gemini таймаут")
                continue
            }
            try {
                val waitMs = if (fut.isDone) 0L else remMs
                fut.get(waitMs, TimeUnit.MILLISECONDS)?.let { resolved[k] = it }
            } catch (ie: InterruptedException) {
                Thread.currentThread().interrupt()
                break
            } catch (ee: ExecutionException) {
                if (firstAwaitError == null) firstAwaitError = ee.cause ?: ee
            } catch (_: TimeoutException) {
                if (firstAwaitError == null) firstAwaitError = IllegalStateException("Gemini таймаут")
            } catch (_: Exception) {
            }
        }

        val err = ownedError ?: firstAwaitError
        if (resolved.isEmpty() && err != null) {
            throw err
        }

        for (i in missingIndices) {
            out[i] = resolved[keys[i]]
        }

        val arr = JSONArray()
        for (v in out) arr.put(v ?: JSONObject.NULL)
        return arr
    }

    fun cacheGet(sources: List<String>): JSONArray {
        val lang = prefs.targetLang
        val prefix = "t:gemini:$lang:"
        val keys = sources.map { prefix + sha1(it) }
        val cached = cache.getBatch(keys)
        val arr = JSONArray()
        for (k in keys) arr.put(cached[k] ?: JSONObject.NULL)
        return arr
    }

    fun invalidate(sources: List<String>) {
        val prefix = "t:gemini:${prefs.targetLang}:"
        cache.removeBatch(sources.map { prefix + sha1(it) })
    }

    private fun decodeCodePoint(cp: Int, fallback: String): String {
        if (cp in 1..0x10FFFF && cp !in 0xD800..0xDFFF) {
            return String(Character.toChars(cp))
        }
        return fallback
    }

    private fun xmlText(s: String): String {
        var text = s.replace(xmlTagRegex, "")
        text = numericDecEntityRegex.replace(text) { m ->
            val cp = m.groupValues[1].toIntOrNull() ?: return@replace m.value
            decodeCodePoint(cp, m.value)
        }
        text = numericHexEntityRegex.replace(text) { m ->
            val cp = m.groupValues[1].toIntOrNull(16) ?: return@replace m.value
            decodeCodePoint(cp, m.value)
        }
        return text
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&amp;", "&")
            .replace(wsRegex, " ")
            .trim()
    }

    private fun arxivSlot(expectedGen: Long, expectedCancelGen: Long, deadlineNanos: Long) {
        val waitMs: Long
        synchronized(arxivLock) {
            val now = System.nanoTime()
            val at = if (arxivNextAtNanos == 0L || now >= arxivNextAtNanos) now else arxivNextAtNanos
            waitMs = TimeUnit.NANOSECONDS.toMillis(at - now)
            val remMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - now)
            if (waitMs + 6_000L >= remMs) {
                throw IllegalStateException("arXiv API таймаут")
            }
            arxivNextAtNanos = at + TimeUnit.MILLISECONDS.toNanos(3100L)
        }
        if (waitMs > 0L) waitInterruptible(waitMs, expectedGen, expectedCancelGen)
    }

    private fun fetchAbstracts(
        ids: List<String>,
        expectedGen: Long,
        expectedCancelGen: Long,
        deadlineNanos: Long
    ): Map<String, JSONObject> {
        val safeIds = ids.distinct().filter { arxivIdRegex.matches(it) }
        if (safeIds.isEmpty()) return emptyMap()
        val url = "https://export.arxiv.org/api/query?id_list=${safeIds.joinToString(",")}&max_results=${safeIds.size}"
        var attempt = 0
        while (true) {
            throwIfCanceled(expectedGen, expectedCancelGen)
            if (!SharedNetworkStack.networkAvailable) {
                waitWhileOffline(expectedGen, expectedCancelGen, deadlineNanos)
                if (!SharedNetworkStack.networkAvailable) {
                    throw IOException("Нет сети")
                }
            }
            arxivSlot(expectedGen, expectedCancelGen, deadlineNanos)
            val remExecMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
            if (remExecMs < 5_000L) {
                throw IllegalStateException("arXiv API таймаут")
            }
            val req = Request.Builder().url(url).get().build()
            val callNetSwitchGen = netSwitchGen.get()
            val call = explainHttp.newCall(req)
            call.timeout().timeout(minOf(20_000L, remExecMs), TimeUnit.MILLISECONDS)
            activeCalls.add(call)
            var retryDelayMs = -1L
            try {
                throwIfCanceled(expectedGen, expectedCancelGen)
                if (netSwitchGen.get() != callNetSwitchGen) throw IOException("Network switched")
                call.execute().use { resp ->
                    throwIfCanceled(expectedGen, expectedCancelGen)
                    if (!resp.isSuccessful) {
                        val retryableHttp = resp.code == 429 || resp.code == 500 || resp.code == 502 || resp.code == 503 || resp.code == 504
                        val remNowMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
                        if (retryableHttp && attempt < 2 && remNowMs > 6_000L) {
                            retryDelayMs = 800L * (attempt + 1)
                            return@use
                        }
                        throw IllegalStateException("arXiv API ${resp.code}")
                    }
                    val xml = resp.body?.string().orEmpty()
                    val out = mutableMapOf<String, JSONObject>()
                    for (m in entryRegex.findAll(xml)) {
                        val block = m.groupValues[1]
                        val idMatch = idRegex.find(block) ?: continue
                        val baseId = idMatch.groupValues[1]
                        val ver = idMatch.groupValues[2]
                        val title = xmlText(titleRegex.find(block)?.groupValues?.get(1).orEmpty())
                        val abs = xmlText(summaryRegex.find(block)?.groupValues?.get(1).orEmpty())
                        val entry = JSONObject().put("title", title).put("abstract", abs)
                        out[baseId] = entry
                        if (ver.isNotEmpty()) out[baseId + ver] = entry
                    }
                    return out
                }
            } catch (ioe: IOException) {
                if (isCanceled(expectedGen, expectedCancelGen)) {
                    throw ioe
                }
                val switchedNet = netSwitchGen.get() != callNetSwitchGen
                if (!switchedNet) {
                    SharedNetworkStack.evictIdleAsync()
                }
                val remNowMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
                if (attempt >= 2 || remNowMs <= 6_000L) {
                    throw ioe
                }
                retryDelayMs = when {
                    switchedNet -> if (attempt == 0) 450L else 900L
                    isTransientTransportDrop(ioe) -> 250L + ThreadLocalRandom.current().nextLong(50L, 200L)
                    else -> 800L * (attempt + 1)
                }
            } finally {
                activeCalls.remove(call)
            }
            if (retryDelayMs > 0L) {
                attempt++
                waitInterruptible(retryDelayMs, expectedGen, expectedCancelGen)
            }
        }
    }

    private fun callExplainBatch(
        ids: List<String>,
        abs: Map<String, JSONObject>,
        lang: String,
        deadlineNanos: Long,
        expectedGen: Long,
        expectedCancelGen: Long,
        depth: Int = 0,
        onLeafSuccess: (Map<String, String>) -> Unit = {}
    ): Map<String, String> {
        val validIds = ids.filter { abs.containsKey(it) }
        if (validIds.isEmpty()) return emptyMap()
        val payload = JSONObject()
        for (id in validIds) abs[id]?.let { payload.put(id, it) }
        return try {
            val res = callGemini(
                payload = payload,
                system = whySystemPrompt(lang),
                client = explainHttp,
                slots = explainSlots,
                deadlineNanos = deadlineNanos,
                expectedGen = expectedGen,
                expectedCancelGen = expectedCancelGen,
                repairLatex = true
            )
            val map = HashMap<String, String>(validIds.size)
            for (id in validIds) {
                val t = (res.opt(id) as? String).orEmpty()
                if (t.isNotEmpty()) map[id] = t
            }
            if (map.isNotEmpty()) {
                onLeafSuccess(map)
            }
            map
        } catch (mte: MaxTokensException) {
            val remMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
            if (validIds.size <= 1 || depth >= 3 || remMs <= 12_000L) {
                throw mte
            }
            val mid = validIds.size / 2
            val combined = HashMap<String, String>(validIds.size)
            combined.putAll(
                callExplainBatch(
                    validIds.subList(0, mid),
                    abs,
                    lang,
                    deadlineNanos,
                    expectedGen,
                    expectedCancelGen,
                    depth + 1,
                    onLeafSuccess
                )
            )
            combined.putAll(
                callExplainBatch(
                    validIds.subList(mid, validIds.size),
                    abs,
                    lang,
                    deadlineNanos,
                    expectedGen,
                    expectedCancelGen,
                    depth + 1,
                    onLeafSuccess
                )
            )
            combined
        }
    }

    fun explain(ids: List<String>, cacheOnly: Boolean, expectedCancelGen: Long = navCancelGen.get()): JSONArray {
        val lang = prefs.targetLang
        val gen = configGen.get()
        val cancelGen = expectedCancelGen
        if (!cacheOnly) {
            throwIfCanceled(gen, cancelGen)
        }
        val clearEp = cache.currentClearEpoch()
        val delGen = cache.currentDeleteGen()
        val keys = ids.map { "w2:$lang:$it" }
        val cached = cache.getBatch(keys)
        val out = arrayOfNulls<String>(ids.size)

        if (cacheOnly) {
            for (i in ids.indices) out[i] = cached[keys[i]]
            val arr = JSONArray()
            for (v in out) arr.put(v ?: JSONObject.NULL)
            return arr
        }

        val owned = LinkedHashMap<String, Triple<String, String, CompletableFuture<String?>>>()
        val awaited = LinkedHashMap<String, CompletableFuture<String?>>()
        val missingIndices = mutableListOf<Int>()

        for (i in ids.indices) {
            val k = keys[i]
            val v = cached[k]
            if (v != null) {
                out[i] = v
                continue
            }
            if (owned.containsKey(k) || awaited.containsKey(k)) {
                missingIndices.add(i)
                continue
            }

            val keyDelGen = cache.lastDeletedGenFor(k)
            val flightKey = "$gen:$cancelGen:$clearEp:$keyDelGen:$k"
            val newFuture = CompletableFuture<String?>()
            val existing = inFlight.putIfAbsent(flightKey, newFuture)
            if (existing == null) {
                val lateHit = cache.getMem(k)
                if (lateHit != null) {
                    inFlight.remove(flightKey, newFuture)
                    newFuture.complete(lateHit)
                    out[i] = lateHit
                } else {
                    missingIndices.add(i)
                    owned[k] = Triple(flightKey, ids[i], newFuture)
                }
            } else {
                missingIndices.add(i)
                awaited[k] = existing
            }
        }

        val deadlineNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(88)
        val resolved = HashMap<String, String>(owned.size + awaited.size)
        var ownedError: Throwable? = null

        if (owned.isNotEmpty()) {
            val persistedKeys = HashSet<String>(owned.size)
            val onLeafSuccess: (Map<String, String>) -> Unit = { leafMap ->
                val freshStore = HashMap<String, String>(leafMap.size)
                for ((id, text) in leafMap) {
                    val k = "w2:$lang:$id"
                    if (owned.containsKey(k) && persistedKeys.add(k)) {
                        resolved[k] = text
                        freshStore[k] = text
                    }
                }
                if (freshStore.isNotEmpty() && configGen.get() == gen) {
                    cache.putBatchAsync(freshStore, clearEp, delGen)
                }
                for ((k, text) in freshStore) {
                    owned[k]?.let { triple ->
                        inFlight.remove(triple.first, triple.third)
                        triple.third.complete(text)
                    }
                }
            }
            try {
                val ownedList = owned.entries.toList()
                val uniqueMissing = ownedList.map { it.value.second }
                val abs = fetchAbstracts(uniqueMissing, gen, cancelGen, deadlineNanos).toMutableMap()
                val lost = uniqueMissing.filter { !abs.containsKey(it) && arxivIdRegex.matches(it) }
                if (lost.isNotEmpty()) {
                    if (abs.isNotEmpty()) {
                        try {
                            abs.putAll(fetchAbstracts(lost, gen, cancelGen, deadlineNanos))
                        } catch (ie: InterruptedException) {
                            Thread.currentThread().interrupt()
                            throw ie
                        } catch (_: Throwable) {
                            throwIfCanceled(gen, cancelGen)
                        }
                    } else {
                        abs.putAll(fetchAbstracts(lost, gen, cancelGen, deadlineNanos))
                    }
                }
                if (uniqueMissing.none { abs.containsKey(it) }) {
                    throw IllegalStateException("arXiv API не отдал аннотации")
                }
                callExplainBatch(
                    ids = uniqueMissing,
                    abs = abs,
                    lang = lang,
                    deadlineNanos = deadlineNanos,
                    expectedGen = gen,
                    expectedCancelGen = cancelGen,
                    onLeafSuccess = onLeafSuccess
                )
                for ((k, triple) in ownedList) {
                    if (k !in persistedKeys) {
                        inFlight.remove(triple.first, triple.third)
                        triple.third.complete(null)
                    }
                }
            } catch (e: Throwable) {
                if (e is InterruptedException) Thread.currentThread().interrupt()
                for ((k, triple) in owned) {
                    if (k !in persistedKeys) {
                        inFlight.remove(triple.first, triple.third)
                        triple.third.completeExceptionally(e)
                    }
                }
                if (isCanceled(gen, cancelGen) || e is InterruptedException) {
                    throw e
                }
                ownedError = e
            } finally {
                for ((_, triple) in owned) {
                    inFlight.remove(triple.first, triple.third)
                    if (!triple.third.isDone) triple.third.complete(null)
                }
            }
        }

        var firstAwaitError: Throwable? = null
        for ((k, fut) in awaited) {
            val remMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
            if (remMs <= 0L && !fut.isDone) {
                if (firstAwaitError == null) firstAwaitError = IllegalStateException("Gemini таймаут")
                continue
            }
            try {
                val waitMs = if (fut.isDone) 0L else remMs
                fut.get(waitMs, TimeUnit.MILLISECONDS)?.let { resolved[k] = it }
            } catch (ie: InterruptedException) {
                Thread.currentThread().interrupt()
                break
            } catch (ee: ExecutionException) {
                if (firstAwaitError == null) firstAwaitError = ee.cause ?: ee
            } catch (_: TimeoutException) {
                if (firstAwaitError == null) firstAwaitError = IllegalStateException("Gemini таймаут")
            } catch (_: Exception) {
            }
        }

        val err = ownedError ?: firstAwaitError
        if (resolved.isEmpty() && err != null) {
            throw err
        }

        for (i in missingIndices) {
            out[i] = resolved[keys[i]]
        }

        val arr = JSONArray()
        for (v in out) arr.put(v ?: JSONObject.NULL)
        return arr
    }
}
