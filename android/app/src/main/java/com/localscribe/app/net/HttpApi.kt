package com.localscribe.app.net

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.MediaType.Companion.toMediaType
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * 中继的 REST 接口（只做房间与健康检查；没有任何音频相关请求）。
 */
class HttpApi(private val base: String) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .build()

    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    data class Health(val ok: Boolean, val service: String, val audio: String, val rooms: Int)

    fun health(): Result<Health> = runCatching {
        val req = Request.Builder().url("$base/api/health").get().build()
        val res = http.newCall(req).execute()
        res.use {
            if (!it.isSuccessful) error("HTTP ${it.code}")
            val o = JSONObject(it.body?.string() ?: "{}")
            Health(
                ok = o.optBoolean("ok", false),
                service = o.optString("service"),
                audio = o.optString("audio"),
                rooms = o.optInt("rooms", 0),
            )
        }
    }

    /** 创建房间 -> {roomId, roomCode, controllerToken} */
    fun createRoom(ttlMs: Long? = null): Result<JSONObject> = runCatching {
        val body = if (ttlMs != null) "{\"ttlMs\":$ttlMs}" else "{}"
        val req = Request.Builder()
            .url("$base/api/rooms")
            .post(body.toRequestBody(jsonMedia))
            .build()
        val res = http.newCall(req).execute()
        res.use {
            if (!it.isSuccessful) error("HTTP ${it.code}")
            JSONObject(it.body?.string() ?: "{}")
        }
    }

    /** 用房间码换 roomId / 状态 */
    fun resolveRoom(code: String): Result<JSONObject> = runCatching {
        val req = Request.Builder()
            .url("$base/api/rooms/by-code/$code")
            .get().build()
        val res = http.newCall(req).execute()
        res.use {
            if (!it.isSuccessful) error("HTTP ${it.code}")
            JSONObject(it.body?.string() ?: "{}")
        }
    }

    fun history(roomId: String): Result<String> = runCatching {
        val req = Request.Builder().url("$base/api/rooms/$roomId/history").get().build()
        http.newCall(req).execute().use {
            if (!it.isSuccessful) error("HTTP ${it.code}")
            it.body?.string() ?: ""
        }
    }

    /** 测试连接：先 /api/health，再退化到 WS 握手由调用方处理 */
    fun testConnection(): Result<String> = runCatching {
        val h = health().getOrThrow()
        if (!h.ok) error("服务异常")
        "已连接 ${h.service}（rooms=${h.rooms}，音频策略=${h.audio}）"
    }
}
