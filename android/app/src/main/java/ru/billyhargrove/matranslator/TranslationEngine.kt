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
import java.util.concurrent.TimeUnit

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
    private val latexEscapeRegex = Regex("""(?<!\\)\\(?=[A-Za-z]{2,})""")
    private val entryRegex = Regex("""<entry>([\s\S]*?)</entry>""")
    private val idRegex = Regex("""<id>[^<]*/abs/([^<]+?)(v\d+)?</id>""")
    private val titleRegex = Regex("""<title>([\s\S]*?)</title>""")
    private val summaryRegex = Regex("""<summary>([\s\S]*?)</summary>""")
    private val xmlTagRegex = Regex("<[^>]+>")
    private val wsRegex = Regex("\\s+")

    private val inFlight = ConcurrentHashMap<String, CompletableFuture<String?>>()
    private val promptCache = ConcurrentHashMap<String, String>()
    private val sha1Digest = ThreadLocal.withInitial { MessageDigest.getInstance("SHA-1") }
    private val hexChars = "0123456789abcdef".toCharArray()

    @Volatile
    private var arxivNextAt = 0L
    private val arxivLock = Any()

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

    private fun parseJsonObject(raw: String): JSONObject {
        val text = if (raw.indexOf('\\') >= 0) latexEscapeRegex.replace(raw, """\\\\""") else raw
        try {
            return JSONObject(text)
        } catch (_: Exception) {
        }
        val a = text.indexOf('{')
        val b = text.lastIndexOf('}')
        if (a >= 0 && b > a) {
            return JSONObject(text.substring(a, b + 1))
        }
        throw IllegalStateException("Модель вернула не JSON")
    }

    private fun callDeepSeek(payload: JSONObject, system: String, client: OkHttpClient = http): JSONObject {
        val key = prefs.deepseekKey
        if (key.isBlank()) throw IllegalStateException("Нет ключа DeepSeek — откройте настройки")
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
                throw IllegalStateException("DeepSeek ${resp.code}: ${respBody.take(300)}")
            }
            val j = JSONObject(respBody)
            val content = j.getJSONArray("choices").getJSONObject(0)
                .getJSONObject("message").getString("content")
            return parseJsonObject(content)
        }
    }

    fun translate(sources: List<String>): JSONArray {
        val lang = prefs.targetLang
        val prefix = "t:deepseek:$lang:"
        val keys = sources.map { prefix + sha1(it) }
        val cached = cache.getBatch(keys)
        val out = arrayOfNulls<String>(sources.size)

        val owned = LinkedHashMap<String, Pair<String, CompletableFuture<String?>>>()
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

            val newFuture = CompletableFuture<String?>()
            val existing = inFlight.putIfAbsent(k, newFuture)
            if (existing == null) {
                owned[k] = sources[i] to newFuture
            } else {
                awaited[k] = existing
            }
        }

        val resolved = HashMap<String, String>(owned.size + awaited.size)
        if (owned.isNotEmpty()) {
            try {
                val payload = JSONObject()
                val ownedList = owned.entries.toList()
                ownedList.forEachIndexed { idx, (_, pair) ->
                    payload.put(idx.toString(), pair.first)
                }
                val res = callDeepSeek(payload, systemPrompt(lang), http)
                val toStore = HashMap<String, String>(ownedList.size)
                ownedList.forEachIndexed { idx, (k, pair) ->
                    val idStr = idx.toString()
                    val t = if (res.has(idStr) && !res.isNull(idStr)) res.optString(idStr, "") else ""
                    val finalVal = t.ifEmpty { null }
                    if (finalVal != null) {
                        resolved[k] = finalVal
                        toStore[k] = finalVal
                    }
                    pair.second.complete(finalVal)
                }
                cache.putBatchAsync(toStore)
            } catch (e: Throwable) {
                for ((_, pair) in owned) pair.second.complete(null)
                throw e
            } finally {
                for ((k, pair) in owned) {
                    inFlight.remove(k, pair.second)
                    if (!pair.second.isDone) pair.second.complete(null)
                }
            }
        }

        for ((k, fut) in awaited) {
            try {
                fut.get(34, TimeUnit.SECONDS)?.let { resolved[k] = it }
            } catch (_: Exception) {
            }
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
            val now = System.currentTimeMillis()
            val at = maxOf(now, arxivNextAt)
            arxivNextAt = at + 3100L
            waitMs = at - now
        }
        if (waitMs > 0) Thread.sleep(waitMs)
    }

    private fun fetchAbstracts(ids: List<String>): Map<String, JSONObject> {
        arxivSlot()
        val url = "https://export.arxiv.org/api/query?id_list=${ids.joinToString(",")}&max_results=${ids.size}"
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
                val res = callDeepSeek(payload, sys, explainHttp)
                val toStore = HashMap<String, String>()
                ids.forEachIndexed { i, id ->
                    if (res.has(id) && !res.isNull(id)) {
                        val t = res.optString(id, "")
                        if (t.isNotEmpty()) {
                            out[i] = t
                            toStore[keys[i]] = t
                        }
                    }
                }
                cache.putBatchAsync(toStore)
            }
        }
        val arr = JSONArray()
        for (v in out) arr.put(v ?: JSONObject.NULL)
        return arr
    }
}
