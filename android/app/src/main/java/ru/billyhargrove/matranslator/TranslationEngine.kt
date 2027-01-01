package ru.billyhargrove.matranslator

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

class TranslationEngine(
    private val prefs: Prefs,
    private val cache: TranslationCacheDb,
) {
    private val http: OkHttpClient get() = SharedNetworkStack.translateClient
    private val explainHttp: OkHttpClient get() = SharedNetworkStack.explainClient
    private val geminiSlots = Semaphore(2, true)

    private val jsonType = "application/json; charset=utf-8".toMediaType()
    // Repair raw LaTeX backslashes BEFORE AOSP JSONTokener (which silently drops unknown escapes!)
    private val latexEscapeRegex = Regex("""(?<!\\)\\(?!(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))(?=[A-Za-z]{2,})""")
    private val inlineLatexSegmentRegex = Regex("""\$\$[^$"\n]+\$\$|(?<!\\)\$[^$"\n]+(?<!\\)\$|(?<!\\)\\\([^"\n]+?\\\)|(?<!\\)\\\[[^"\n]+?\\\]""")
    private val currencyProseRegex = Regex("""^\$\d[\d,.]*(?:\s+[A-Za-zА-Яа-я]{2,}|[\s.,;:!?)\-–—/+%kMB"\\]*$)""")
    private val inlineLatexBsRegex = Regex("""(\\+)(?=(?!u[0-9a-fA-F]{4})(?![bfnrt](?![A-Za-z]))[A-Za-z{},;:!| %_#&^~()\[\]])""")
    private val arxivIdRegex = Regex("""^(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?/\d{7}(?:v\d+)?)$""")
    private val entryRegex = Regex("""<entry>([\s\S]*?)</entry>""")
    private val idRegex = Regex("""<id>[^<]*/abs/([^<]+?)(v\d+)?</id>""")
    private val titleRegex = Regex("""<title>([\s\S]*?)</title>""")
    private val summaryRegex = Regex("""<summary>([\s\S]*?)</summary>""")
    private val xmlTagRegex = Regex("<[^>]+>")
    private val wsRegex = Regex("\\s+")

    private val inFlight = ConcurrentHashMap<String, CompletableFuture<String?>>()
    private val configGen = AtomicLong(0L)
    private val promptCache = ConcurrentHashMap<String, String>()
    private val sha1Digest = ThreadLocal.withInitial { MessageDigest.getInstance("SHA-1") }
    private val hexChars = "0123456789abcdef".toCharArray()

    @Volatile
    private var arxivNextAtNanos = 0L
    private val arxivLock = Any()

    @Volatile
    private var rateLimitUntilNanos = 0L
    private val retryDelayRegex = Regex(""""retryDelay"\s*:\s*"([\d.]+)s"|retry in\s+([\d.]+)\s*s""", RegexOption.IGNORE_CASE)

    private fun parseRetryDelayMs(respHeader: String?, body: String, attempt: Int): Long {
        respHeader?.trim()?.toDoubleOrNull()?.let { sec ->
            if (sec > 0) return (sec * 1000.0).toLong().coerceIn(2000L, 45000L)
        }
        retryDelayRegex.find(body)?.let { m ->
            val raw = m.groupValues[1].ifEmpty { m.groupValues[2] }
            raw.toDoubleOrNull()?.let { sec ->
                if (sec > 0) return ((sec * 1000.0).toLong() + 400L).coerceIn(2000L, 45000L)
            }
        }
        return (3000L shl attempt.coerceAtMost(3)).coerceAtMost(30000L)
    }

    fun onConfigChanged() {
        configGen.incrementAndGet()
    }

    fun prewarm() {
        SharedNetworkStack.prewarm()
    }

    private fun systemPrompt(lang: String): String = promptCache.computeIfAbsent(lang) {
        """You translate fragments of a math or science web page (MathAcademy lessons, arXiv papers) from English into $lang.
Input: a JSON object mapping ids to HTML-like fragments. Output: ONLY a JSON object with exactly the same keys, each value the translated fragment.
Style & tone:
- Write clear, lively, engaging, natural $lang — like a great, sharp math teacher explaining an idea so it immediately clicks.
- Never translate word-for-word or use stiff, bureaucratic phrasing (e.g. avoid clunky calques like "нашим первым решением является", "следующим образом", "данное уравнение имеет место быть"). Rephrase smoothly into idiomatic, readable $lang while keeping the exact mathematical meaning and rigor.
- Make transitions, motivations, and explanations feel natural and effortless to read, without adding extra sentences or filler that aren't in the source.
Technical rules:
- <x i="N"></x> marks a formula, image or widget. Copy every such tag exactly once, unchanged, and place it where it belongs grammatically in the translation.
- A formula tag may already include its trailing punctuation (comma, period); never add the same punctuation right after the tag again.
- <gN>...</gN> marks formatting (bold, italic, link). Keep every such pair exactly once and translate the text inside it.
- Never translate or alter math, variable names, numbers or code. Do not add explanations outside the source meaning.
- Use standard, natural school/university math terminology in $lang (e.g. vertex → вершина, upward-opening parabola → парабола с ветвями вверх, determinant → определитель, reference angle → опорный угол; in research papers use established field terms like attention → внимание, embedding → эмбеддинг, theorem → теорема, lemma → лемма).
- Short UI labels (buttons, headers like EXPLANATION, Example:) stay crisp and short; keep their letter case style.
- Fragments come from one page; keep terminology and voice consistent between them."""
    }

    private fun whySystemPrompt(lang: String): String =
        """You explain new arXiv papers to a curious non-specialist (a student who knows basic university math).
Input: a JSON object mapping arXiv ids to {title, abstract}. Output: ONLY a JSON object with the same keys.
Each value: 1–2 short sentences in $lang, plain language, no jargon without a hint of meaning.
Write every formula or math symbol as inline LaTeX in single dollars, e.g. ${'$'}a^{2^n}+1${'$'}, ${'$'}\mathbb{Z}_p${'$'}; never use ^ or _ outside ${'$'}…${'$'}.
Say what was actually done and why someone might care (a link to something familiar, an application, a famous problem).
If the paper is a narrow technical result, honestly say so in a few words. No hype, no "в этой статье", start with the substance."""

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

    private fun repairInlineLatexBackslashes(raw: String): String {
        if (raw.indexOf('\\') < 0) return raw
        if (raw.indexOf('$') < 0 && !raw.contains("\\(") && !raw.contains("\\[")) return raw
        return inlineLatexSegmentRegex.replace(raw) { m ->
            val seg = m.value
            if (seg.length >= 2 && seg[0] == '$' && seg[1] != '$' && currencyProseRegex.containsMatchIn(seg)) {
                seg
            } else {
                inlineLatexBsRegex.replace(seg) { bm ->
                    val bs = bm.groupValues[1]
                    if (bs.length % 2 == 1) bs + "\\" else bs
                }
            }
        }
    }

    private fun parseJsonObject(raw: String, repairLatex: Boolean = false): JSONObject {
        if (raw.indexOf('\\') >= 0) {
            // Run inline LaTeX backslash repair BEFORE AOSP JSONTokener (which silently strips unknown escapes like \alpha and corrupts \theta/\beta/\nu)
            val inlineRepaired = repairInlineLatexBackslashes(raw)
            val fullRepaired = latexEscapeRegex.replace(inlineRepaired, """\\\\""")
            tryParseDirect(fullRepaired)?.let { return it }
            if (repairLatex || inlineRepaired != raw) {
                tryParseDirect(inlineRepaired)?.let { return it }
            }
        }
        tryParseDirect(raw)?.let { return it }
        throw IllegalStateException("Модель вернула не JSON")
    }

    private fun callGemini(
        payload: JSONObject,
        system: String,
        client: OkHttpClient = http,
        repairLatex: Boolean = false
    ): JSONObject {
        val key = prefs.geminiKey
        if (key.isBlank()) throw IllegalStateException("Нет ключа Gemini — откройте настройки")
        val model = prefs.geminiModel.removePrefix("models/").ifBlank { "gemini-4-helium" }
        val thinkingLevel = prefs.geminiThinkingLevel.trim().uppercase()
        val genCfg = JSONObject().put("responseMimeType", "application/json")
        if (thinkingLevel.isNotEmpty() && thinkingLevel != "OFF" && thinkingLevel != "NONE") {
            genCfg.put("thinkingConfig", JSONObject().put("thinkingLevel", thinkingLevel))
        }
        val body = JSONObject().apply {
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
        }
        val reqBodyStr = body.toString()
        val maxRetries = 3
        val ioBackoffMs = longArrayOf(400L, 1500L, 3500L)
        var lastIoError: IOException? = null
        for (attempt in 0..maxRetries) {
            val cooldownRemMs = TimeUnit.NANOSECONDS.toMillis(rateLimitUntilNanos - System.nanoTime())
            if (cooldownRemMs > 0L) {
                if (cooldownRemMs > 45000L) {
                    val sec = ((cooldownRemMs + 999L) / 1000L).coerceAtLeast(1L)
                    throw IllegalStateException("Gemini 429: пауза ${sec}с")
                }
                Thread.sleep(cooldownRemMs)
            }
            val req = Request.Builder()
                .url("https://generativelanguage.googleapis.com/v1beta/models/$model:generateContent")
                .header("x-goog-api-key", key)
                .post(reqBodyStr.toRequestBody(jsonType))
                .build()
            var retryDelayAfterRelease = -1L
            geminiSlots.acquire()
            try {
                client.newCall(req).execute().use { resp ->
                    val respBody = resp.body?.string().orEmpty()
                    if (resp.isSuccessful) {
                        val j = JSONObject(respBody)
                        val parts = j.optJSONArray("candidates")?.optJSONObject(0)
                            ?.optJSONObject("content")?.optJSONArray("parts")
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
                    }
                    val retryable = resp.code == 429 || resp.code == 503 || resp.code == 504
                    if (retryable) {
                        val delayMs = parseRetryDelayMs(resp.header("Retry-After"), respBody, attempt)
                        rateLimitUntilNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(delayMs)
                        if (attempt < maxRetries) {
                            retryDelayAfterRelease = delayMs
                            return@use
                        }
                    }
                    throw IllegalStateException("Gemini ${resp.code}: ${respBody.take(300)}")
                }
            } catch (ioe: IOException) {
                lastIoError = ioe
                if (attempt < maxRetries) {
                    retryDelayAfterRelease = ioBackoffMs[attempt.coerceAtMost(ioBackoffMs.lastIndex)]
                } else {
                    throw ioe
                }
            } finally {
                geminiSlots.release()
            }
            if (retryDelayAfterRelease > 0L) {
                Thread.sleep(retryDelayAfterRelease)
            }
        }
        throw lastIoError ?: IllegalStateException("Gemini: не удалось получить ответ")
    }

    fun translate(sources: List<String>): JSONArray {
        val lang = prefs.targetLang
        val gen = configGen.get()
        val clearEp = cache.currentClearEpoch()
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
            missingIndices.add(i)
            if (owned.containsKey(k) || awaited.containsKey(k)) continue

            val flightKey = "$gen:$k"
            val newFuture = CompletableFuture<String?>()
            val existing = inFlight.putIfAbsent(flightKey, newFuture)
            if (existing == null) {
                owned[k] = Triple(flightKey, sources[i], newFuture)
            } else {
                awaited[k] = existing
            }
        }

        val deadlineNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(95)
        val resolved = HashMap<String, String>(owned.size + awaited.size)

        if (owned.isNotEmpty()) {
            try {
                val payload = JSONObject()
                val ownedList = owned.entries.toList()
                ownedList.forEachIndexed { idx, (_, triple) ->
                    payload.put(idx.toString(), triple.second)
                }
                val res = callGemini(payload, systemPrompt(lang), http, repairLatex = true)
                val toStore = HashMap<String, String>(ownedList.size)
                val results = ArrayList<Pair<CompletableFuture<String?>, String?>>(ownedList.size)
                ownedList.forEachIndexed { idx, (k, triple) ->
                    val idStr = idx.toString()
                    val t = (res.opt(idStr) as? String).orEmpty()
                    val finalVal = t.ifEmpty { null }
                    if (finalVal != null) {
                        resolved[k] = finalVal
                        toStore[k] = finalVal
                    }
                    results.add(triple.third to finalVal)
                }
                if (configGen.get() == gen) {
                    cache.putBatchAsync(toStore, clearEp)
                }
                for ((_, triple) in owned) {
                    inFlight.remove(triple.first, triple.third)
                }
                for ((fut, v) in results) {
                    fut.complete(v)
                }
            } catch (e: Throwable) {
                for ((_, triple) in owned) {
                    inFlight.remove(triple.first, triple.third)
                }
                for ((_, triple) in owned) triple.third.completeExceptionally(e)
                throw e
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
            if (remMs <= 0L && !fut.isDone) continue
            try {
                val waitMs = if (fut.isDone) 0L else remMs
                fut.get(waitMs, TimeUnit.MILLISECONDS)?.let { resolved[k] = it }
            } catch (ie: InterruptedException) {
                Thread.currentThread().interrupt()
                break
            } catch (ee: ExecutionException) {
                if (firstAwaitError == null) firstAwaitError = ee.cause ?: ee
            } catch (_: Exception) {
            }
        }

        if (resolved.isEmpty() && cached.isEmpty() && firstAwaitError != null) {
            throw firstAwaitError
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

    fun cacheGetMem(sources: List<String>): JSONArray {
        val lang = prefs.targetLang
        val prefix = "t:gemini:$lang:"
        val keys = sources.map { prefix + sha1(it) }
        val cached = cache.getMemBatch(keys)
        val arr = JSONArray()
        for (k in keys) arr.put(cached[k] ?: JSONObject.NULL)
        return arr
    }

    fun invalidate(sources: List<String>) {
        val prefix = "t:gemini:${prefs.targetLang}:"
        cache.removeBatch(sources.map { prefix + sha1(it) })
    }

    private fun xmlText(s: String): String = s
        .replace(xmlTagRegex, "")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
        .replace(wsRegex, " ")
        .trim()

    private fun arxivSlot() {
        val waitMs: Long
        synchronized(arxivLock) {
            val now = System.nanoTime()
            val at = if (arxivNextAtNanos == 0L || now >= arxivNextAtNanos) now else arxivNextAtNanos
            arxivNextAtNanos = at + TimeUnit.MILLISECONDS.toNanos(3100L)
            waitMs = TimeUnit.NANOSECONDS.toMillis(at - now)
        }
        if (waitMs > 0L) Thread.sleep(waitMs)
    }

    private fun fetchAbstracts(ids: List<String>): Map<String, JSONObject> {
        val safeIds = ids.filter { arxivIdRegex.matches(it) }
        if (safeIds.isEmpty()) return emptyMap()
        arxivSlot()
        val url = "https://export.arxiv.org/api/query?id_list=${safeIds.joinToString(",")}&max_results=${safeIds.size}"
        val req = Request.Builder().url(url).get().build()
        explainHttp.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) throw IllegalStateException("arXiv API ${resp.code}")
            val xml = resp.body?.string().orEmpty()
            val out = mutableMapOf<String, JSONObject>()
            for (m in entryRegex.findAll(xml)) {
                val block = m.groupValues[1]
                val id = idRegex.find(block)?.groupValues?.get(1) ?: continue
                val title = xmlText(titleRegex.find(block)?.groupValues?.get(1).orEmpty())
                val abs = xmlText(summaryRegex.find(block)?.groupValues?.get(1).orEmpty())
                out[id] = JSONObject().put("title", title).put("abstract", abs)
            }
            return out
        }
    }

    fun explain(ids: List<String>, cacheOnly: Boolean): JSONArray {
        val lang = prefs.targetLang
        val gen = configGen.get()
        val clearEp = cache.currentClearEpoch()
        val keys = ids.map { "w2:$lang:$it" }
        val cached = cache.getBatch(keys)
        val out = arrayOfNulls<String>(ids.size)
        val missing = mutableListOf<String>()
        for (i in ids.indices) {
            val v = cached[keys[i]]
            if (v != null) out[i] = v else missing.add(ids[i])
        }
        if (missing.isNotEmpty() && !cacheOnly) {
            val abs = fetchAbstracts(missing).toMutableMap()
            val lost = missing.filter { !abs.containsKey(it) }
            if (lost.isNotEmpty()) abs.putAll(fetchAbstracts(lost))
            if (missing.none { abs.containsKey(it) }) {
                throw IllegalStateException("arXiv API не отдал аннотации")
            }
            val payload = JSONObject()
            for (id in missing) abs[id]?.let { payload.put(id, it) }
            if (payload.length() > 0) {
                val sys = whySystemPrompt(lang)
                val res = callGemini(payload, sys, explainHttp, repairLatex = true)
                val toStore = HashMap<String, String>()
                ids.forEachIndexed { i, id ->
                    val t = (res.opt(id) as? String).orEmpty()
                    if (t.isNotEmpty()) {
                        out[i] = t
                        toStore[keys[i]] = t
                    }
                }
                if (configGen.get() == gen) {
                    cache.putBatchAsync(toStore, clearEp)
                }
            }
        }
        val arr = JSONArray()
        for (v in out) arr.put(v ?: JSONObject.NULL)
        return arr
    }
}
