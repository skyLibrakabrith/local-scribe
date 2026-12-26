package com.localscribe.app.net

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/**
 * 连接二维码 / 连接串的编解码。
 *
 * 两种形式（扫码时都能解析）：
 *   1) JSON：
 *      {"v":1,"relay":"ws://100.101.17.91:8787","room":"EANK9V","role":"viewer","token":"..."}
 *   2) tsync 深链：
 *      tsync://connect?relay=ws%3A%2F%2F100.101.17.91%3A8787&room=EANK9V&role=viewer&token=...
 *
 * 说明：room 字段同时接受 roomCode 与 roomId（服务端 /ws 需要 roomId；
 * 若给的是 roomCode，客户端会先调 /api/rooms/by-code/:code 解析）。
 */
@Serializable
data class ConnectInfo(
    val v: Int = 1,
    val relay: String = "",
    val room: String = "",
    val role: String = "viewer",
    val token: String? = null,
    /** 可选：直接携带 roomId，省一次解析 */
    val roomId: String? = null,
)

object ConnectQr {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true; encodeDefaults = true }

    fun encode(info: ConnectInfo): String = json.encodeToString(ConnectInfo.serializer(), info)

    /** 生成可分享二维码内容（默认用 tsync 深链，短一点，扫码更快） */
    fun encodeDeepLink(info: ConnectInfo): String {
        val sb = StringBuilder("tsync://connect?")
        sb.append("relay=").append(enc(info.relay))
        if (info.v != 1) sb.append("&v=").append(info.v)
        sb.append("&room=").append(enc(info.room))
        sb.append("&role=").append(enc(info.role))
        if (!info.token.isNullOrBlank()) sb.append("&token=").append(enc(info.token))
        if (!info.roomId.isNullOrBlank()) sb.append("&roomId=").append(enc(info.roomId))
        return sb.toString()
    }

    /** 解析：同时支持 JSON 与 tsync 深链 */
    fun parse(raw: String): ConnectInfo? {
        var s = raw.trim()
        if (s.isEmpty()) return null
        // 有些扫码器会把内容包在引号/空白里
        s = s.trim('"', '\'', ' ', '\n', '\r', '\t')
        if (s.startsWith("{")) {
            return try {
                val info = json.decodeFromString(ConnectInfo.serializer(), s)
                if (info.relay.isBlank() && info.room.isBlank()) null else info
            } catch (_: Exception) {
                null
            }
        }
        if (s.startsWith("tsync://")) {
            val query = s.substringAfter("?", "")
            if (query.isEmpty()) return null
            val map = parseQuery(query)
            return ConnectInfo(
                v = map["v"]?.toIntOrNull() ?: 1,
                relay = map["relay"] ?: "",
                room = map["room"] ?: "",
                role = map["role"] ?: "viewer",
                token = map["token"],
                roomId = map["roomId"],
            ).takeIf { it.relay.isNotBlank() || it.room.isNotBlank() }
        }
        // 退化：地址直接当 relay
        val url = RelayAddress.normalize(s)
        return if (url != null) ConnectInfo(relay = url) else null
    }

    /** 校验角色取值 */
    fun normalizeRole(role: String?): String {
        val r = role?.lowercase()?.trim() ?: ""
        return when (r) {
            "recorder", "record", "录音" -> "recorder"
            "controller", "control", "控制" -> "controller"
            "viewer", "view", "查看" -> "viewer"
            else -> "viewer"
        }
    }

    private fun enc(v: String) = java.net.URLEncoder.encode(v, "UTF-8").replace("+", "%20")

    private fun parseQuery(q: String): Map<String, String> =
        q.split('&').mapNotNull { pair ->
            val i = pair.indexOf('=')
            if (i <= 0) return@mapNotNull null
            val k = pair.substring(0, i)
            val v = try {
                java.net.URLDecoder.decode(pair.substring(i + 1), "UTF-8")
            } catch (_: Exception) {
                pair.substring(i + 1)
            }
            k to v
        }.toMap()
}
