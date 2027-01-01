package ru.billyhargrove.matranslator

import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import java.util.concurrent.TimeUnit

/**
 * Process-wide OkHttp + CachingDns network stack shared by TranslationEngine,
 * WebAssetCacheInterceptor, and BlindTcpProxy.
 */
object SharedNetworkStack {

    val cachingDns: CachingDns = CachingDns()

    private val sharedPool = ConnectionPool(16, 5, TimeUnit.MINUTES)

    private val baseClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .dns(cachingDns)
            .connectionPool(sharedPool)
            .protocols(listOf(Protocol.HTTP_2, Protocol.HTTP_1_1))
            .pingInterval(12, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    val translateClient: OkHttpClient by lazy {
        baseClient.newBuilder()
            .dispatcher(Dispatcher().apply {
                maxRequests = 8
                maxRequestsPerHost = 2
            })
            .connectTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .callTimeout(32, TimeUnit.SECONDS)
            .build()
    }

    val explainClient: OkHttpClient by lazy {
        baseClient.newBuilder()
            .dispatcher(Dispatcher().apply {
                maxRequests = 4
                maxRequestsPerHost = 2
            })
            .connectTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .callTimeout(68, TimeUnit.SECONDS)
            .build()
    }

    val assetClient: OkHttpClient by lazy {
        baseClient.newBuilder()
            .dispatcher(Dispatcher().apply {
                maxRequests = 12
                maxRequestsPerHost = 6
            })
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(10, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .callTimeout(20, TimeUnit.SECONDS)
            .build()
    }

    fun onNetworkChanged() {
        cachingDns.onNetworkChanged()
    }

    fun prewarm() {
        cachingDns.prewarm(
            listOf(
                "www.mathacademy.com",
                "assets.mathacademy.com",
                "generativelanguage.googleapis.com"
            )
        )
        // Warm real TLS + HTTP/2 connection to Gemini API (expects 404/403 quickly, keeps H2 socket in pool)
        try {
            val req = Request.Builder()
                .url("https://generativelanguage.googleapis.com/generate_204")
                .head()
                .build()
            translateClient.newCall(req).execute().close()
        } catch (_: Throwable) {
        }
    }
}
