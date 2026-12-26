package com.localscribe.app.net

import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit

/**
 * 中继 WebSocket 客户端。
 *
 * 注意：这个类只发送/接收 **文本帧**。
 * okhttp 的 WebSocket.send(String) 只会发 TEXT 帧；本类没有 send(ByteString) 的调用路径，
 * 因此不存在把音频字节发出去的可能。
 */
class WsClient(
    private val url: String,
    private val onText: (String) -> Unit,
    private val onOpen: () -> Unit = {},
    private val onClosed: (String) -> Unit = {},
    private val onFailure: (String) -> Unit = {},
    private val log: (String) -> Unit = { Log.i("WsClient", it) },
) {
    private var socket: WebSocket? = null
    private var closing = false

    private val http = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)   // WebSocket 长连接
        .pingInterval(20, TimeUnit.SECONDS)
        .build()

    val connected: Boolean get() = socket != null

    fun connect() {
        closing = false
        val req = Request.Builder().url(url).build()
        socket = http.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                log("ws open")
                onOpen()
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                onText(text)
            }

            override fun onMessage(webSocket: WebSocket, bytes: okio.ByteString) {
                // 服务端永远不会发二进制帧；即使收到也忽略，不解析、不落盘
                log("收到意外的二进制帧 ${bytes.size}B，已忽略")
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                log("ws closing $code $reason")
                webSocket.close(1000, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                socket = null
                log("ws closed $code $reason")
                onClosed(reason.ifBlank { "closed($code)" })
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                socket = null
                if (!closing) {
                    log("ws failure: ${t.message}")
                    onFailure(t.message ?: "连接失败")
                }
            }
        })
    }

    /** 只发文本帧 */
    fun send(text: String): Boolean {
        val s = socket ?: return false
        return s.send(text)
    }

    fun close() {
        closing = true
        try {
            socket?.close(1000, "bye")
        } catch (_: Exception) {
        }
        socket = null
    }
}
