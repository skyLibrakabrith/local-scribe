package com.localscribe.app

import android.app.Application
import android.content.Context
import android.content.Intent
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.localscribe.app.asr.ModelManager
import com.localscribe.app.asr.ModelSpec
import com.localscribe.app.asr.ModelState
import com.localscribe.app.asr.ModelStatus
import com.localscribe.app.asr.RecorderService
import com.localscribe.app.data.Prefs
import com.localscribe.app.data.RecentConnection
import com.localscribe.app.net.ConnectInfo
import com.localscribe.app.net.ConnectQr
import com.localscribe.app.net.HttpApi
import com.localscribe.app.net.MsgCodec
import com.localscribe.app.net.RecorderState
import com.localscribe.app.net.RecorderStatus
import com.localscribe.app.net.RelayAddress
import com.localscribe.app.net.ServerMsg
import com.localscribe.app.net.TextFragment
import com.localscribe.app.net.TranscriptStore
import com.localscribe.app.net.WsClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** 三合一 App 的全局状态 */
data class AppState(
    val role: String = "viewer",                 // recorder | controller | viewer
    val relay: String = "",
    val room: String = "",
    val roomId: String = "",
    val controllerToken: String = "",
    val connected: Boolean = false,
    val connectionError: String? = null,
    val recorderStatus: RecorderStatus? = null,
    val lastUpdate: Long = 0L,
    val transcript: Int = 0,
    val message: String? = null,
    val pendingControlId: String? = null,
    val ackResult: String? = null,
)

class AppViewModel(app: Application) : AndroidViewModel(app) {

    val prefs = Prefs(app)
    val models = ModelManager(app) { prefs.modelBaseUrl }

    private val _state = MutableStateFlow(AppState())
    val state: StateFlow<AppState> = _state.asStateFlow()

    val store = TranscriptStore()

    private val _transcriptVersion = MutableStateFlow(0)
    val transcriptVersion: StateFlow<Int> = _transcriptVersion.asStateFlow()

    private val _modelStates = MutableStateFlow<List<ModelState>>(emptyList())
    val modelStates: StateFlow<List<ModelState>> = _modelStates.asStateFlow()

    private var ws: WsClient? = null
    private var api: HttpApi? = null

    init {
        _state.value = _state.value.copy(
            relay = prefs.relay,
            room = prefs.room,
            roomId = prefs.roomId,
            role = prefs.role,
            controllerToken = prefs.controllerToken,
        )
        refreshModels()
        // 远程控制确认回调：允许自动执行时直接放行，否则弹交互由 UI 决定（这里保守拒绝）
        setRemoteConfirmHandler { _, _, _ -> prefs.allowRemoteControl }
    }

    /* ---------------- 模型 ---------------- */

    fun refreshModels() {
        _modelStates.value = models.models.map { models.stateOf(it) }
    }

    fun downloadModel(spec: ModelSpec) {
        viewModelScope.launch {
            setModelState(spec, ModelStatus.DOWNLOADING, 0, 0, null)
            val result = models.download(
                spec,
                onProgress = { done, total, speed, phase ->
                    val pct = if (total > 0) " (${(done * 100 / total)}%)" else ""
                    val st = if (phase.contains("解压")) ModelStatus.EXTRACTING else ModelStatus.DOWNLOADING
                    setModelState(
                        spec,
                        st, done,
                        if (total > 0) total else done,
                        "${phase}  ${bytes(done)}/${bytes(total)}${pct}  ${bytes(speed)}/s",
                    )
                },
            )
            result.onSuccess {
                refreshModels()
                _state.value = _state.value.copy(message = "模型已就绪：${spec.name}")
            }.onFailure { e ->
                setModelState(spec, ModelStatus.ERROR, 0, 0, e.message ?: "下载失败")
            }
        }
    }

    fun deleteModel(spec: ModelSpec) {
        models.delete(spec)
        refreshModels()
        _state.value = _state.value.copy(message = "已删除模型：${spec.name}")
    }

    private fun setModelState(spec: ModelSpec, status: ModelStatus, done: Long, total: Long, msg: String?) {
        _modelStates.value = _modelStates.value.map {
            if (it.spec.id == spec.id) it.copy(status = status, progressBytes = done, totalBytes = total, message = msg)
            else it
        }
    }

    private fun bytes(v: Long): String = when {
        v >= 1024 * 1024 -> String.format("%.1fMB", v / 1048576.0)
        v >= 1024 -> String.format("%.1fKB", v / 1024.0)
        else -> "${v}B"
    }

    /* ---------------- 连接 ---------------- */

    fun setRole(role: String) {
        val changed = _state.value.role != role
        prefs.role = role
        _state.value = _state.value.copy(role = role)
        // 角色变了：如果当前连着，用新角色重连一次，否则服务端会按旧角色鉴权
        if (changed && _state.value.connected && role != "recorder") {
            connect()
        }
    }

    fun applyConnectInfo(info: ConnectInfo) {
        val relay = RelayAddress.normalize(info.relay) ?: info.relay
        prefs.relay = relay
        prefs.room = info.room
        prefs.roomId = info.roomId ?: ""
        prefs.controllerToken = info.token ?: ""   // 切换房间/角色时清掉旧 token，避免串用
        prefs.role = ConnectQr.normalizeRole(info.role)
        _state.value = _state.value.copy(
            relay = relay, room = info.room, roomId = info.roomId ?: "",
            role = prefs.role, controllerToken = prefs.controllerToken,
        )
    }

    /** 测连接：/api/health + 必要时解析 roomCode -> roomId */
    fun testConnection(relayRaw: String, room: String, onResult: (Boolean, String) -> Unit) {
        viewModelScope.launch {
            val (url, err) = RelayAddress.normalizeOrError(relayRaw)
            if (url == null) {
                onResult(false, err ?: "地址不合法")
                return@launch
            }
            // 注意：HttpApi 是阻塞式 execute()，必须切到 IO 线程，否则主线程抛 NetworkOnMainThreadException
            val result = withContext(Dispatchers.IO) {
                runCatching { HttpApi(RelayAddress.httpBase(url)).testConnection().getOrThrow() }
            }
            result.onSuccess { msg ->
                onResult(true, msg)
                prefs.relay = url
                _state.value = _state.value.copy(relay = url)
            }.onFailure { e ->
                onResult(false, e.message ?: "无法连接")
            }
        }
    }

    fun createRoom(relayRaw: String) {
        viewModelScope.launch {
            val url = RelayAddress.normalize(relayRaw)
            if (url == null) {
                _state.value = _state.value.copy(message = "地址不合法")
                return@launch
            }
            val created = withContext(Dispatchers.IO) {
                runCatching { HttpApi(RelayAddress.httpBase(url)).createRoom().getOrThrow() }
            }
            created.onSuccess { o ->
                prefs.relay = url
                prefs.room = o.optString("roomCode")
                prefs.roomId = o.optString("roomId")
                prefs.controllerToken = o.optString("controllerToken")
                _state.value = _state.value.copy(
                    relay = url, room = prefs.room, roomId = prefs.roomId,
                    controllerToken = prefs.controllerToken,
                    message = "房间已创建：${prefs.room}",
                )
            }.onFailure { e ->
                _state.value = _state.value.copy(message = "创建房间失败：${e.message}")
            }
        }
    }

    fun connect() {
        val s = _state.value
        if (s.relay.isBlank()) {
            _state.value = s.copy(message = "请先填写中继地址")
            return
        }
        viewModelScope.launch {
            // 若只有房间码，先解析 roomId（HTTP 必须在 IO 线程）
            var roomId = s.roomId
            val typed = s.room.trim()
            // 支持直接把 roomId（rm_xxx）粘进来，省一次解析
            if (roomId.isBlank() && typed.startsWith("rm_")) {
                roomId = typed
                prefs.roomId = roomId
            }
            var resolveErr: String? = null
            if (roomId.isBlank() && typed.isNotBlank()) {
                val resolved = withContext(Dispatchers.IO) {
                    runCatching { HttpApi(RelayAddress.httpBase(s.relay)).resolveRoom(typed).getOrThrow() }
                }
                resolved.onSuccess { o ->
                    val rid = o.optString("roomId")
                    if (rid.isNotBlank()) {
                        roomId = rid
                        prefs.roomId = rid
                    } else resolveErr = "服务端没有返回 roomId"
                }.onFailure { e -> resolveErr = e.message ?: "解析失败" }
            }
            if (roomId.isBlank()) {
                val why = resolveErr ?: "房间码为空"
                setMessage("无法解析房间号（$why）—— 请检查房间码，或直接把 roomId(rm_xxx) 粘进来")
                _state.value = _state.value.copy(connectionError = "无法解析房间号（$why）")
                return@launch
            }
            prefs.saveRecent(
                RecentConnection(
                    relay = s.relay, room = s.room.ifBlank { roomId }, role = s.role,
                    token = s.controllerToken.ifBlank { null }, roomId = roomId,
                )
            )
            val uiRole = if (s.role == "recorder") "viewer" else s.role
            openWs(RelayAddress.wsEndpoint(s.relay, roomId, uiRole, s.controllerToken.ifBlank { null }), roomId)
        }
    }

    /**
     * 打开界面用的 WebSocket。
     * 注意：界面永远用 viewer/controller 角色连；真正的 recorder 连接由 [RecorderService] 持有。
     * （否则界面以 recorder 连上后，再起前台服务会把界面这条连接顶掉，实时文本就看不到了）
     */
    private fun openWs(url: String, roomId: String) {
        closeWs()
        _state.value = _state.value.copy(roomId = roomId, connectionError = null, message = null)
        val client = WsClient(
            url = url,
            onText = { raw -> onServerText(raw) },
            onOpen = { _state.value = _state.value.copy(connected = true, connectionError = null) },
            onClosed = { reason ->
                _state.value = _state.value.copy(connected = false, connectionError = "已断开：$reason")
            },
            onFailure = { msg ->
                _state.value = _state.value.copy(connected = false, connectionError = "连接失败：$msg")
            },
        )
        ws = client
        client.connect()
    }

    fun disconnect() {
        closeWs()
        _state.value = _state.value.copy(connected = false)
    }

    private fun closeWs() {
        ws?.close()
        ws = null
    }

    /* ---------------- 服务端消息 ---------------- */

    private fun onServerText(raw: String) {
        when (val msg = MsgCodec.parse(raw)) {
            is ServerMsg.Welcome -> {
                _state.value = _state.value.copy(connected = true)
            }
            is ServerMsg.Text -> {
                store.upsert(msg.fragment)
                _transcriptVersion.value += 1
                _state.value = _state.value.copy(transcript = store.total, lastUpdate = System.currentTimeMillis())
            }
            is ServerMsg.History -> {
                msg.fragments.forEach { store.upsert(it) }
                _transcriptVersion.value += 1
                _state.value = _state.value.copy(transcript = store.total)
            }
            is ServerMsg.Status -> {
                _state.value = _state.value.copy(
                    recorderStatus = msg.status,
                    lastUpdate = System.currentTimeMillis(),
                )
            }
            is ServerMsg.ControlAckMsg -> {
                val ack = msg.ack
                _state.value = _state.value.copy(
                    pendingControlId = null,
                    ackResult = if (ack.accepted) "已接受" else "被拒绝：${ack.reason ?: "unknown"}",
                )
            }
            is ServerMsg.ErrorMsg -> {
                _state.value = _state.value.copy(message = "服务端：${msg.message}")
            }
            is ServerMsg.Heartbeat -> {}
            else -> {}
        }
    }

    /* ---------------- 控制（只有开始/结束） ---------------- */

    /**
     * @param action "start" 或 "stop"
     */
    fun sendControl(action: String, onAck: (String) -> Unit = {}) {
        val s = _state.value
        if (!s.connected) {
            _state.value = s.copy(message = "尚未连接")
            return
        }
        if (s.role != "controller") {
            _state.value = s.copy(message = "当前是 ${s.role} 角色，无法发送控制指令")
            return
        }
        if (s.controllerToken.isBlank()) {
            _state.value = s.copy(message = "缺少控制令牌 controllerToken，无法发送控制指令")
            return
        }
        if (action == "stop" && s.recorderStatus?.sessionId.isNullOrBlank()) {
            _state.value = s.copy(message = "还没收到录音端会话信息，稍等再试")
            return
        }
        val controlId = "ctl_" + java.lang.Long.toString(System.currentTimeMillis(), 36) +
            Integer.toString((Math.random() * 0xFFFFFF).toInt(), 36)
        val sessionId = s.recorderStatus?.sessionId
        val payload = MsgCodec.control(
            type = if (action == "start") "control_start" else "control_stop",
            controlId = controlId,
            roomId = s.roomId,
            role = s.role,
            token = s.controllerToken,
            sessionId = if (action == "start") null else sessionId,  // start 不带 sessionId（由 recorder 决定新建/续录）
            requestedBy = "android-controller",
        )
        ws?.send(payload)
        _state.value = s.copy(pendingControlId = controlId, ackResult = null)

        // 超时提示：录音端未响应
        viewModelScope.launch {
            kotlinx.coroutines.delay(6000)
            if (_state.value.pendingControlId == controlId) {
                _state.value = _state.value.copy(pendingControlId = null, ackResult = "录音端未响应")
                onAck("录音端未响应")
            }
        }
    }

    /* ---------------- 录音端服务控制 ---------------- */

    fun startRecorderService(autoStart: Boolean) {
        val ctx: Context = getApplication()
        val s = _state.value
        val model = models.models.firstOrNull { models.isReady(it) }
        if (model == null) {
            _state.value = s.copy(message = "请先在「模型」页手动下载模型")
            return
        }
        val intent = Intent(ctx, RecorderService::class.java).apply {
            action = RecorderService.ACTION_START
            putExtra(RecorderService.EXTRA_WS_URL, RelayAddress.wsEndpoint(s.relay, s.roomId, "recorder", s.controllerToken.ifBlank { null }))
            putExtra(RecorderService.EXTRA_MODEL_DIR, models.dir(model).absolutePath)
            putExtra(RecorderService.EXTRA_MODEL_KIND, if (model.id.startsWith("paraformer")) "paraformer" else "sense-voice")
            putExtra(RecorderService.EXTRA_REQUIRE_CONFIRM, !prefs.allowRemoteControl)
            putExtra(RecorderService.EXTRA_AUTO_START, autoStart)
        }
        ctx.startForegroundService(intent)
        _state.value = _state.value.copy(role = "recorder")
    }

    /**
     * 待命接入：只连上中继并上报 recorder 状态（idle），不开始录音。
     * 这样控制端才能远程「开始」——否则控制端永远看到 recorder 离线。
     */
    fun standbyRecorderService() {
        startRecorderService(autoStart = false)
    }

    fun stopRecorderService() {
        val ctx: Context = getApplication()
        ctx.startService(
            Intent(ctx, RecorderService::class.java).setAction(RecorderService.ACTION_STOP),
        )
    }

    /** 供 UI 读取的录音服务快照 */
    fun recorderSnapshot(): String = RecorderService.snapshotState

    fun setRemoteConfirmHandler(handler: (String, String, String?) -> Boolean) {
        RecorderService.onRemoteConfirm = handler
    }

    fun clearMessage() {
        _state.value = _state.value.copy(message = null)
    }

    /** 供界面/扫码流程写入一条提示（会被 Snackbar 显示） */
    fun setMessage(msg: String) {
        _state.value = _state.value.copy(message = msg)
    }

    fun recent(): List<RecentConnection> = prefs.recentConnections()

    fun removeRecent(c: RecentConnection) {
        prefs.removeRecent(c)
    }

    /** 生成分享二维码内容（当前会话） */
    fun shareQr(role: String): String {
        val s = _state.value
        return ConnectQr.encodeDeepLink(
            ConnectInfo(
                relay = s.relay, room = s.room, role = role,
                token = if (role == "controller") s.controllerToken.ifBlank { null } else null,
                roomId = s.roomId.ifBlank { null },
            ),
        )
    }

    override fun onCleared() {
        super.onCleared()
        closeWs()
    }
}
