package com.localscribe.app.data

import android.content.Context
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

/** 最近一次连接记录 */
@Serializable
data class RecentConnection(
    val relay: String,
    val room: String,
    val role: String,
    val token: String? = null,
    val roomId: String? = null,
    val lastUsedAt: Long = System.currentTimeMillis(),
)

/**
 * 本地配置存储（SharedPreferences）。
 * 只保存连接与模型相关的配置，不保存任何音频相关内容。
 */
class Prefs(context: Context) {
    private val sp = context.applicationContext
        .getSharedPreferences("localscribe", Context.MODE_PRIVATE)
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    var relay: String
        get() = sp.getString("relay", "") ?: ""
        set(v) = sp.edit().putString("relay", v).apply()

    var room: String
        get() = sp.getString("room", "") ?: ""
        set(v) = sp.edit().putString("room", v).apply()

    var roomId: String
        get() = sp.getString("roomId", "") ?: ""
        set(v) = sp.edit().putString("roomId", v).apply()

    var role: String
        get() = sp.getString("role", "viewer") ?: "viewer"
        set(v) = sp.edit().putString("role", v).apply()

    var controllerToken: String
        get() = sp.getString("controllerToken", "") ?: ""
        set(v) = sp.edit().putString("controllerToken", v).apply()

    var modelBaseUrl: String
        get() = sp.getString("modelBaseUrl", DEFAULT_MODEL_BASE) ?: DEFAULT_MODEL_BASE
        set(v) = sp.edit().putString("modelBaseUrl", v).apply()

    /** 是否允许录音端自动执行远程控制（false = 每次本地确认） */
    var allowRemoteControl: Boolean
        get() = sp.getBoolean("allowRemoteControl", false)
        set(v) = sp.edit().putBoolean("allowRemoteControl", v).apply()

    var allowCloudAsr: Boolean
        get() = sp.getBoolean("allowCloudAsr", false)
        set(v) = sp.edit().putBoolean("allowCloudAsr", v).apply()

    fun recentConnections(): List<RecentConnection> {
        val raw = sp.getString("recent", "[]") ?: "[]"
        return try {
            json.decodeFromString(ListSerializer(RecentConnection.serializer()), raw)
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun saveRecent(c: RecentConnection) {
        val list = recentConnections().filterNot {
            it.relay == c.relay && it.room == c.room && it.role == c.role
        }
        val next = listOf(c) + list
        sp.edit().putString(
            "recent",
            json.encodeToString(ListSerializer(RecentConnection.serializer()), next.take(20)),
        ).apply()
    }

    fun removeRecent(c: RecentConnection) {
        val list = recentConnections().filterNot {
            it.relay == c.relay && it.room == c.room && it.role == c.role
        }
        sp.edit().putString(
            "recent",
            json.encodeToString(ListSerializer(RecentConnection.serializer()), list),
        ).apply()
    }

    companion object {
        /** 模型下载源：默认指向 sherpa-onnx 官方 release 资产 */
        const val DEFAULT_MODEL_BASE =
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models"
    }
}
