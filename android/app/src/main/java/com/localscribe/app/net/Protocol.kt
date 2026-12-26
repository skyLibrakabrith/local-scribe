package com.localscribe.app.net

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * 协议层：只有文本片段、控制消息、状态、心跳。
 * 这个文件里没有任何音频相关的字段/类型（硬约束）。
 */
object Proto {
    const val VERSION = "1.0"

    // 客户端 -> 服务端
    const val TEXT_PARTIAL = "text_partial"
    const val TEXT_FINAL = "text_final"
    const val RECORDER_STATE = "recorder_state"
    const val CONTROL_START = "control_start"
    const val CONTROL_STOP = "control_stop"
    const val CONTROL_ACK = "control_ack"
    const val HEARTBEAT = "heartbeat"
    const val HELLO = "hello"

    // 服务端 -> 客户端
    const val WELCOME = "welcome"
    const val STATUS = "status"
    const val HISTORY_SYNC = "history_sync"
    const val CONTROL = "control"
    const val ERROR = "error"

    val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; isLenient = true }
}

/** 文本片段（协议核心数据结构） */
@Serializable
data class TextFragment(
    val sessionId: String,
    val segmentId: String,
    val seq: Int,
    val text: String,
    val timestamp: Long,
    val isFinal: Boolean,
    val speaker: String? = null,
)

/** 录音端状态（无 paused：只有 idle/recording/stopped/error/reconnecting） */
object RecorderState {
    const val IDLE = "idle"
    const val RECORDING = "recording"
    const val STOPPED = "stopped"
    const val ERROR = "error"
    const val RECONNECTING = "reconnecting"
    val ALL = listOf(IDLE, RECORDING, STOPPED, ERROR, RECONNECTING)
}

data class RecorderStatus(
    val recorderOnline: Boolean,
    val recorderState: String,
    val sessionId: String?,
    val segmentId: String?,
    val lastSeq: Int,
    val asrEngine: String?,
    val textFragments: Int,
    val lastUpdate: Long?,
    val roomId: String? = null,
)

data class ControlAck(
    val controlId: String,
    val accepted: Boolean,
    val reason: String?,
    val recorderState: String?,
    val sessionId: String?,
    val segmentId: String?,
    val timestamp: Long,
)

data class ControlMessage(
    val controlId: String,
    val roomId: String,
    val action: String,       // start / stop
    val sessionId: String? = null,
    val requestedBy: String? = null,
    val timestamp: Long = System.currentTimeMillis(),
)

/** 服务端消息解析结果 */
sealed class ServerMsg {
    data class Welcome(val roomId: String, val roomCode: String, val role: String) : ServerMsg()
    data class Text(val fragment: TextFragment, val raw: JsonObject) : ServerMsg()
    data class Status(val status: RecorderStatus, val raw: JsonObject) : ServerMsg()
    data class History(val fragments: List<TextFragment>, val sessionId: String?) : ServerMsg()
    data class Control(val message: ControlMessage) : ServerMsg()
    data class ControlAckMsg(val ack: ControlAck) : ServerMsg()
    data class Heartbeat(val serverTime: Long) : ServerMsg()
    data class ErrorMsg(val code: String, val message: String, val reason: String? = null) : ServerMsg()
    data class Unknown(val type: String) : ServerMsg()
}

object MsgCodec {

    fun parse(raw: String): ServerMsg? {
        val obj = try {
            Proto.json.parseToJsonElement(raw).jsonObject
        } catch (_: Exception) {
            return null
        }
        return when (obj.str("type")) {
            Proto.WELCOME -> ServerMsg.Welcome(
                obj.str("roomId") ?: "", obj.str("roomCode") ?: "", obj.str("role") ?: "",
            )
            Proto.TEXT_PARTIAL, Proto.TEXT_FINAL -> {
                val frag = TextFragment(
                    sessionId = obj.str("sessionId") ?: return null,
                    segmentId = obj.str("segmentId") ?: return null,
                    seq = obj.int("seq") ?: return null,
                    text = obj.str("text") ?: "",
                    timestamp = obj.long("timestamp") ?: System.currentTimeMillis(),
                    isFinal = obj.bool("isFinal") ?: (obj.str("type") == Proto.TEXT_FINAL),
                    speaker = obj.str("speaker"),
                )
                ServerMsg.Text(frag, obj)
            }
            Proto.STATUS -> ServerMsg.Status(
                RecorderStatus(
                    recorderOnline = obj.bool("recorderOnline") ?: false,
                    recorderState = obj.str("recorderState") ?: RecorderState.IDLE,
                    sessionId = obj.str("sessionId"),
                    segmentId = obj.str("segmentId"),
                    lastSeq = obj.int("lastSeq") ?: 0,
                    asrEngine = obj.str("asrEngine"),
                    textFragments = obj.int("textFragments") ?: 0,
                    lastUpdate = obj.long("lastUpdate"),
                    roomId = obj.str("roomId"),
                ), obj,
            )
            Proto.HISTORY_SYNC -> {
                val arr = obj["fragments"]?.let { el ->
                    try { el.let { Proto.json.decodeFromJsonElement(kotlinx.serialization.builtins.ListSerializer(TextFragment.serializer()), it) } }
                    catch (_: Exception) { emptyList() }
                } ?: emptyList()
                ServerMsg.History(arr, obj.str("sessionId"))
            }
            Proto.CONTROL -> ServerMsg.Control(
                ControlMessage(
                    controlId = obj.str("controlId") ?: "",
                    roomId = obj.str("roomId") ?: "",
                    action = obj.str("action") ?: "",
                    sessionId = obj.str("sessionId"),
                    requestedBy = obj.str("requestedBy"),
                    timestamp = obj.long("timestamp") ?: System.currentTimeMillis(),
                )
            )
            Proto.CONTROL_ACK -> ServerMsg.ControlAckMsg(
                ControlAck(
                    controlId = obj.str("controlId") ?: "",
                    accepted = obj.bool("accepted") ?: false,
                    reason = obj.str("reason"),
                    recorderState = obj.str("recorderState"),
                    sessionId = obj.str("sessionId"),
                    segmentId = obj.str("segmentId"),
                    timestamp = obj.long("timestamp") ?: System.currentTimeMillis(),
                )
            )
            Proto.HEARTBEAT -> ServerMsg.Heartbeat(obj.long("serverTime") ?: System.currentTimeMillis())
            Proto.ERROR -> ServerMsg.ErrorMsg(
                code = obj.str("code") ?: "error",
                message = obj.str("message") ?: (obj.str("reason") ?: "unknown"),
                reason = obj.str("reason"),
            )
            else -> ServerMsg.Unknown(obj.str("type") ?: "")
        }
    }

    /* ---------- 出站消息构造 ---------- */

    fun textPartial(sessionId: String, segmentId: String, seq: Int, text: String, timestamp: Long): String =
        Proto.json.encodeToString(
            JsonObject.serializer(),
            textObj(Proto.TEXT_PARTIAL, sessionId, segmentId, seq, text, timestamp, isFinal = false),
        )

    fun textFinal(sessionId: String, segmentId: String, seq: Int, text: String, timestamp: Long): String =
        Proto.json.encodeToString(
            JsonObject.serializer(),
            textObj(Proto.TEXT_FINAL, sessionId, segmentId, seq, text, timestamp, isFinal = true),
        )

    /**
     * 服务端校验要求：文本片段必须带 sessionId / segmentId / seq / timestamp / isFinal，
     * 少了 isFinal 会被拒（invalid_isFinal），所以这里一定要写进去。
     */
    private fun textObj(
        type: String, sessionId: String, segmentId: String, seq: Int,
        text: String, timestamp: Long, isFinal: Boolean,
    ) = buildJsonObject {
        put("type", type)
        put("sessionId", sessionId)
        put("segmentId", segmentId)
        put("seq", seq)
        put("text", text)
        put("timestamp", timestamp)
        put("isFinal", isFinal)
    }

    fun recorderState(
        state: String, sessionId: String?, segmentId: String?, lastSeq: Int,
        asrEngine: String?, timestamp: Long = System.currentTimeMillis(),
    ): String = Proto.json.encodeToString(
        JsonObject.serializer(),
        buildJsonObject {
            put("type", Proto.RECORDER_STATE)
            put("recorderState", state)
            put("sessionId", sessionId)
            put("segmentId", segmentId)
            put("lastSeq", lastSeq)
            put("asrEngine", asrEngine)
            put("timestamp", timestamp)
        },
    )

    fun controlAck(
        controlId: String, accepted: Boolean, reason: String?,
        recorderState: String, sessionId: String?, segmentId: String?,
    ): String = Proto.json.encodeToString(
        JsonObject.serializer(),
        buildJsonObject {
            put("type", Proto.CONTROL_ACK)
            put("controlId", controlId)
            put("accepted", accepted)
            put("reason", reason)
            put("recorderState", recorderState)
            put("sessionId", sessionId)
            put("segmentId", segmentId)
            put("timestamp", System.currentTimeMillis())
        },
    )

    fun control(
        type: String, controlId: String, roomId: String, role: String, token: String,
        sessionId: String?, requestedBy: String?, timestamp: Long = System.currentTimeMillis(),
    ): String = Proto.json.encodeToString(
        JsonObject.serializer(),
        buildJsonObject {
            put("type", type)
            put("controlId", controlId)
            put("roomId", roomId)
            put("role", role)
            put("token", token)
            put("sessionId", sessionId)
            put("requestedBy", requestedBy)
            put("timestamp", timestamp)
        },
    )

    /**
     * 把协议对象转成可读 JSON 字符串（给 UI / 日志用，不含音频）。
     */
    fun toJsonFragment(f: TextFragment): String =
        Proto.json.encodeToString(TextFragment.serializer(), f)

    private fun JsonObject.str(k: String): String? =
        (this[k] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: (this[k] as? JsonPrimitive)?.content?.takeIf { this[k]?.let { p -> (p as JsonPrimitive).isString } == true }

    private fun JsonObject.int(k: String): Int? =
        (this[k] as? JsonPrimitive)?.content?.toIntOrNull()

    private fun JsonObject.long(k: String): Long? =
        (this[k] as? JsonPrimitive)?.content?.toLongOrNull()

    private fun JsonObject.bool(k: String): Boolean? =
        (this[k] as? JsonPrimitive)?.content?.toBooleanStrictOrNull()
}
