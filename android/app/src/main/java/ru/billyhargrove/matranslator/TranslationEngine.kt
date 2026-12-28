package ru.billyhargrove.matranslator

import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.Dns
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

class TranslationEngine(
    private val prefs: Prefs,
    private val cache: TranslationCacheDb,
) {
    private val http: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .dispatcher(Dispatcher().apply {
                maxRequests = 32
                maxRequestsPerHost = 12
            })
            .connectionPool(ConnectionPool(16, 5, TimeUnit.MINUTES))
            .protocols(listOf(Protocol.HTTP_2, Protocol.HTTP_1_1))
            .connectTimeout(10, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .readTimeout(32, TimeUnit.SECONDS)
            .callTimeout(34, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    private val explainHttp: OkHttpClient by lazy {
        http.newBuilder()
            .readTimeout(60, TimeUnit.SECONDS)
            .callTimeout(65, TimeUnit.SECONDS)
            .build()
    }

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

    fun onConfigChanged() {
        configGen.incrementAndGet()
    }

    fun prewarm() {
        try { Dns.SYSTEM.lookup("api.deepseek.com") } catch (_: Exception) {}
    }

    private fun systemPrompt(lang: String): String = promptCache.computeIfAbsent(lang) {
        """You translate fragments of a math or science web page (MathAcademy lessons, arXiv papers) from English into $lang.
Input: a JSON object mapping ids to HTML-like fragments. Output: ONLY a JSON object with exactly the same keys, each value the translated fragment.
Rules:
- <x i="N"></x> marks a formula, image or widget. Copy every such tag exactly once, unchanged, and place it where it belongs grammatically in the translation.
- A formula tag may already include its trailing punctuation (comma, period); never add the same punctuation right after the tag again.
- <gN>...</gN> marks formatting (bold, italic, link). Keep every such pair exactly once and translate the text inside it.
- Never translate or alter math, variable names, numbers or code. Do not add explanations.
- Use standard school/university math terminology in $lang (e.g. vertex → вершина, upward-opening parabola → парабола с ветвями вверх, determinant → определитель; in research papers use the established terms of the field, e.g. attention → внимание, embedding → эмбеддинг, theorem → теорема, lemma → лемма).
- Short UI labels (buttons, headers like EXPLANATION, Example:) stay short; keep their letter case style.
- Fragments come from one page; keep terminology consistent between them."""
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

    private fun callDeepSeek(
        payload: JSONObject,
        system: String,
        client: OkHttpClient = http,
        repairLatex: Boolean = false
    ): JSONObject {
        val key = prefs.deepseekKey
        if (key.isBlank()) throw IllegalStateException("Нет ключа DeepSeek — откройте настройки")
        val nowNanos = System.nanoTime()
        val cooldownRemMs = TimeUnit.NANOSECONDS.toMillis(rateLimitUntilNanos - nowNanos)
        if (cooldownRemMs > 0L) {
            val sec = ((cooldownRemMs + 999L) / 1000L).coerceAtLeast(1L)
            throw IllegalStateException("DeepSeek 429: пауза ${sec}с")
        }
        val body = JSONObject().apply {
            put("model", prefs.deepseekModel)
            put("temperature", 1.0)
            put("response_format", JSONObject().put("type", "json_object"))
            put(
                "messages",
                JSONArray()
                    .put(JSONObject().put("role", "system").put("content", system))
                    .put(JSONObject().put("role", "user").put("content", payload.toString()))
            )
        }
        val req = Request.Builder()
            .url("https://api.deepseek.com/chat/completions")
            .header("Authorization", "Bearer $key")
            .post(body.toString().toRequestBody(jsonType))
            .build()
        client.newCall(req).execute().use { resp ->
            val respBody = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                if (resp.code == 429) {
                    val retrySec = resp.header("Retry-After")?.trim()?.toLongOrNull()?.coerceIn(2L, 60L) ?: 5L
                    rateLimitUntilNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(retrySec)
                }
                throw IllegalStateException("DeepSeek ${resp.code}: ${respBody.take(300)}")
            }
            val j = JSONObject(respBody)
            val content = j.getJSONArray("choices").getJSONObject(0)
                .getJSONObject("message").getString("content")
            return parseJsonObject(content, repairLatex = repairLatex)
        }
    }

    fun translate(sources: List<String>): JSONArray {
        val lang = prefs.targetLang
        val gen = configGen.get()
        val clearEp = cache.currentClearEpoch()
        val prefix = "t:deepseek:$lang:"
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

        val deadlineNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(35)
        val resolved = HashMap<String, String>(owned.size + awaited.size)

        if (owned.isNotEmpty()) {
            try {
                val payload = JSONObject()
                val ownedList = owned.entries.toList()
                ownedList.forEachIndexed { idx, (_, triple) ->
                    payload.put(idx.toString(), triple.second)
                }
                val res = callDeepSeek(payload, systemPrompt(lang), http, repairLatex = true)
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
        val prefix = "t:deepseek:$lang:"
        val keys = sources.map { prefix + sha1(it) }
        val cached = cache.getBatch(keys)
        val arr = JSONArray()
        for (k in keys) arr.put(cached[k] ?: JSONObject.NULL)
        return arr
    }

    fun cacheGetMem(sources: List<String>): JSONArray {
        val lang = prefs.targetLang
        val prefix = "t:deepseek:$lang:"
        val keys = sources.map { prefix + sha1(it) }
        val cached = cache.getMemBatch(keys)
        val arr = JSONArray()
        for (k in keys) arr.put(cached[k] ?: JSONObject.NULL)
        return arr
    }

    fun invalidate(sources: List<String>) {
        val prefix = "t:deepseek:${prefs.targetLang}:"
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
                val res = callDeepSeek(payload, sys, explainHttp, repairLatex = true)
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
