package ru.billyhargrove.matranslator

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

class TranslationEngine(
    private val prefs: Prefs,
    private val cache: TranslationCacheDb,
) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(80, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .callTimeout(85, TimeUnit.SECONDS)
        .build()

    private val jsonType = "application/json; charset=utf-8".toMediaType()
    private val latexEscapeRegex = Regex("""(?<!\\)\\(?=[A-Za-z]{2,})""")
    private val entryRegex = Regex("""<entry>([\s\S]*?)</entry>""")
    private val idRegex = Regex("""<id>[^<]*/abs/([^<]+?)(v\d+)?</id>""")
    private val titleRegex = Regex("""<title>([\s\S]*?)</title>""")
    private val summaryRegex = Regex("""<summary>([\s\S]*?)</summary>""")

    @Volatile
    private var arxivNextAt = 0L
    private val arxivLock = Any()

    private fun systemPrompt(lang: String): String =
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

    private fun whySystemPrompt(lang: String): String =
        """You explain new arXiv papers to a curious non-specialist (a student who knows basic university math).
Input: a JSON object mapping arXiv ids to {title, abstract}. Output: ONLY a JSON object with the same keys.
Each value: 1–2 short sentences in $lang, plain language, no jargon without a hint of meaning.
Write every formula or math symbol as inline LaTeX in single dollars, e.g. ${'$'}a^{2^n}+1${'$'}, ${'$'}\mathbb{Z}_p${'$'}; never use ^ or _ outside ${'$'}…${'$'}.
Say what was actually done and why someone might care (a link to something familiar, an application, a famous problem).
If the paper is a narrow technical result, honestly say so in a few words. No hype, no "в этой статье", start with the substance."""

    fun sha1(s: String): String {
        val digest = MessageDigest.getInstance("SHA-1").digest(s.toByteArray(Charsets.UTF_8))
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            sb.append(String.format("%02x", b))
        }
        return sb.toString()
    }

    private fun parseJsonObject(raw: String): JSONObject {
        val text = latexEscapeRegex.replace(raw, """\\\\""")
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

    private fun callDeepSeek(payload: JSONObject, system: String): JSONObject {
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
            .header("Content-Type", "application/json")
            .post(body.toString().toRequestBody(jsonType))
            .build()
        http.newCall(req).execute().use { resp ->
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

    private fun callAnthropic(payload: JSONObject, system: String): JSONObject {
        val key = prefs.anthropicKey
        if (key.isBlank()) throw IllegalStateException("Нет ключа Anthropic — откройте настройки")
        val keys = mutableListOf<String>()
        val props = JSONObject()
        val it = payload.keys()
        while (it.hasNext()) {
            val k = it.next()
            keys.add(k)
            props.put(k, JSONObject().put("type", "string"))
        }
        val body = JSONObject().apply {
            put("model", prefs.anthropicModel)
            put("max_tokens", 16000)
            put("system", system)
            put(
                "messages",
                JSONArray().put(
                    JSONObject().put("role", "user").put("content", payload.toString())
                )
            )
            put(
                "output_config",
                JSONObject().apply {
                    put("effort", prefs.anthropicEffort)
                    put(
                        "format",
                        JSONObject().apply {
                            put("type", "json_schema")
                            put(
                                "schema",
                                JSONObject().apply {
                                    put("type", "object")
                                    put("properties", props)
                                    put("required", JSONArray(keys))
                                    put("additionalProperties", false)
                                }
                            )
                        }
                    )
                }
            )
            put("fallbacks", "default")
        }
        val req = Request.Builder()
            .url("https://api.anthropic.com/v1/messages")
            .header("content-type", "application/json")
            .header("x-api-key", key)
            .header("anthropic-version", "2023-06-01")
            .header("anthropic-beta", "server-side-fallback-2026-07-01")
            .post(body.toString().toRequestBody(jsonType))
            .build()
        http.newCall(req).execute().use { resp ->
            val respBody = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw IllegalStateException("Anthropic ${resp.code}: ${respBody.take(300)}")
            }
            val j = JSONObject(respBody)
            if (j.optString("stop_reason") == "refusal") {
                throw IllegalStateException("Claude отказался переводить этот фрагмент")
            }
            val contentArr = j.getJSONArray("content")
            val sb = StringBuilder()
            for (i in 0 until contentArr.length()) {
                val block = contentArr.getJSONObject(i)
                if (block.optString("type") == "text") {
                    sb.append(block.optString("text"))
                }
            }
            return parseJsonObject(sb.toString())
        }
    }

    fun translate(sources: List<String>): JSONArray {
        val provider = prefs.provider
        val lang = prefs.targetLang
        val prefix = "t:$provider:$lang:"
        val keys = sources.map { prefix + sha1(it) }
        val cached = cache.getBatch(keys)
        val out = arrayOfNulls<String>(sources.size)
        val missing = mutableListOf<Int>()
        for (i in sources.indices) {
            val v = cached[keys[i]]
            if (v != null) out[i] = v else missing.add(i)
        }
        if (missing.isNotEmpty()) {
            val payload = JSONObject()
            for (i in missing) payload.put(i.toString(), sources[i])
            val sys = systemPrompt(lang)
            val res = if (provider == "anthropic") {
                callAnthropic(payload, sys)
            } else {
                callDeepSeek(payload, sys)
            }
            val toStore = HashMap<String, String>(missing.size)
            for (i in missing) {
                val k = i.toString()
                if (res.has(k) && !res.isNull(k)) {
                    val t = res.optString(k, "")
                    if (t.isNotEmpty()) {
                        out[i] = t
                        toStore[keys[i]] = t
                    }
                }
            }
            cache.putBatch(toStore)
        }
        val arr = JSONArray()
        for (v in out) arr.put(v ?: JSONObject.NULL)
        return arr
    }

    fun invalidate(sources: List<String>) {
        val prefix = "t:${prefs.provider}:${prefs.targetLang}:"
        cache.removeBatch(sources.map { prefix + sha1(it) })
    }

    private fun xmlText(s: String): String = s
        .replace(Regex("<[^>]+>"), "")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
        .replace(Regex("\\s+"), " ")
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
        http.newCall(req).execute().use { resp ->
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
                val useDs = prefs.deepseekKey.isNotBlank() || prefs.anthropicKey.isBlank()
                val sys = whySystemPrompt(lang)
                val res = if (useDs) callDeepSeek(payload, sys) else callAnthropic(payload, sys)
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
                cache.putBatch(toStore)
            }
        }
        val arr = JSONArray()
        for (v in out) arr.put(v ?: JSONObject.NULL)
        return arr
    }
}
