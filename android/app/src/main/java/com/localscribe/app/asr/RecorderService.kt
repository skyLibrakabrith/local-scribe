package com.localscribe.app.asr

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import com.localscribe.app.MainActivity
import com.localscribe.app.R
import com.localscribe.app.net.MsgCodec
import com.localscribe.app.net.RecorderState
import com.localscribe.app.net.ServerMsg
import com.localscribe.app.net.WsClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * 录音端前台服务：本地采集 + 本地 ASR + 只把文本发出去。
 *
 * 硬约束落点：
 *  - 音频只在 AudioRecord -> FloatArray -> LocalAsr 之间流动，不出本进程、不落盘；
 *  - 本类只调用 ws.send(文本 JSON)，没有发送字节/上传音频的路径；
 *  - 前台服务 + 常驻通知，降低锁屏/切后台被杀的概率。
 *
 * 状态机（无 paused）：
 *   idle -> recording -> stopped
 *   stopped -> recording  = 续录（sessionId 不变、segmentId 新建、seq 继续递增）
 *   任意 -> error
 */
class RecorderService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var ws: WsClient? = null
    private var asr: LocalAsr? = null
    private var record: AudioRecord? = null
    private val running = AtomicBoolean(false)
    private val seq = AtomicLong(0)

    @Volatile private var recorderState: String = RecorderState.IDLE
    @Volatile private var sessionId: String? = null
    @Volatile private var segmentId: String? = null
    @Volatile private var lastError: String? = null
    @Volatile private var requireConfirm: Boolean = true
    @Volatile private var wsUrl: String? = null
    @Volatile private var modelDirPath: String? = null
    @Volatile private var modelKind: String = LocalAsr.MODEL_SENSE_VOICE

    companion object {
        const val ACTION_START = "com.localscribe.action.START"
        const val ACTION_STOP = "com.localscribe.action.STOP"
        const val EXTRA_WS_URL = "wsUrl"
        const val EXTRA_MODEL_DIR = "modelDir"
        const val EXTRA_MODEL_KIND = "modelKind"
        const val EXTRA_REQUIRE_CONFIRM = "requireConfirm"
        const val EXTRA_AUTO_START = "autoStart"
        const val CHANNEL_ID = "localscribe_record"
        const val NOTIFY_ID = 1001
        private const val TAG = "RecorderService"

        /** 16kHz 单声道；采集一次读 0.32s */
        private const val SAMPLE_RATE = 16000
        private const val CHUNK_SAMPLES = 5120
        /** 累积识别窗口：攒够 1 句（静音 0.6s 或满 5s）再解码，避免 0.3s 碎片识别不出整句 */
        private const val MAX_SEGMENT_SECONDS = 5
        private const val MIN_SEGMENT_SECONDS = 1
        private const val SILENCE_SECONDS = 0.6
        private const val VAD_RMS_THRESHOLD = 0.008

        /** 供 UI 读取的实时状态快照 */
        @Volatile var snapshotState: String = RecorderState.IDLE
            private set
        @Volatile var snapshotSession: String? = null
            private set
        @Volatile var snapshotSegment: String? = null
            private set
        @Volatile var snapshotSeq: Int = 0
            private set
        @Volatile var snapshotError: String? = null
            private set
        @Volatile var snapshotEngine: String? = null
            private set

        /** 远程「开始」需要本地确认时，由 UI 设置回调；默认自动拒绝 */
        var onRemoteConfirm: ((action: String, controlId: String, requestedBy: String?) -> Boolean)? = null
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopRecording()
                stopSelf()
            }
            ACTION_START -> {
                wsUrl = intent.getStringExtra(EXTRA_WS_URL) ?: wsUrl
                modelDirPath = intent.getStringExtra(EXTRA_MODEL_DIR) ?: modelDirPath
                modelKind = intent.getStringExtra(EXTRA_MODEL_KIND) ?: LocalAsr.MODEL_SENSE_VOICE
                requireConfirm = intent.getBooleanExtra(EXTRA_REQUIRE_CONFIRM, true)
                startForeground(NOTIFY_ID, buildNotification("连接中…"))
                connectRelay()
                if (intent.getBooleanExtra(EXTRA_AUTO_START, false)) {
                    startCapture()
                }
            }
            else -> {}
        }
        return START_NOT_STICKY
    }

    /* ---------------- 连接 ---------------- */

    private var retryMs = 0L

    private fun connectRelay() {
        val url = wsUrl ?: return
        if (ws != null) return
        val client = WsClient(
            url = url,
            onText = { raw -> handleServerText(raw) },
            onOpen = {
                retryMs = 0L
                Log.i(TAG, "ws opened，上报当前状态 state=$recorderState")
                publish()
            },
            onClosed = { reason ->
                Log.w(TAG, "ws closed: $reason")
                if (recorderState == RecorderState.RECORDING) {
                    recorderState = RecorderState.RECONNECTING
                    publish()
                }
                scheduleReconnect()
            },
            onFailure = { msg ->
                Log.w(TAG, "ws failure: $msg")
                scheduleReconnect()
            },
        )
        ws = client
        client.connect()
    }

    /** 断线后指数退避重连（1s → 2s → 4s → 8s 封顶）；重连成功后会重新上报 recorder_state */
    private fun scheduleReconnect() {
        if (wsUrl == null) return
        val delay = if (retryMs <= 0) 1000L else minOf(retryMs * 2, 8000L)
        retryMs = delay
        scope.launch {
            kotlinx.coroutines.delay(delay)
            if (ws?.connected != true) {
                ws = null
                connectRelay()
            }
        }
    }

    /* ---------------- 状态机 ---------------- */

    /** 开始 / 续录：sessionId 只在会话为空时新建，segmentId 每次开始都新建 */
    private fun startCapture() {
        if (running.get()) return
        val dir = modelDirPath ?: run {
            lastError = "模型目录未设置"
            recorderState = RecorderState.ERROR
            publish()
            return
        }
        if (!LocalAsr(java.io.File(dir), modelKind).isReady()) {
            lastError = "模型未下载或校验未通过，请先在「模型」页手动下载"
            recorderState = RecorderState.ERROR
            publish()
            notifyText("模型未下载，无法录音")
            return
        }

        if (sessionId.isNullOrBlank()) {
            sessionId = newId("s")
            seq.set(0)
        }
        // 同一次「开始」= 新建 segment；seq 继续递增（历史文本不覆盖）
        segmentId = newId("g")
        running.set(true)
        lastError = null
        recorderState = RecorderState.RECORDING
        publish()

        scope.launch { captureLoop(dir) }
    }

    private suspend fun captureLoop(dir: String) {
        try {
            val engine = LocalAsr(java.io.File(dir), modelKind).also { it.init() }
            asr = engine

            val minBuf = AudioRecord.getMinBufferSize(
                SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
            )
            val bufSize = maxOf(minBuf * 2, CHUNK_SAMPLES * 2)
            val rec = AudioRecord(
                MediaRecorder.AudioSource.MIC, SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufSize,
            )
            record = rec
            if (rec.state != AudioRecord.STATE_INITIALIZED) error("麦克风初始化失败（请检查 RECORD_AUDIO 权限）")
            rec.startRecording()

            val buf = ShortArray(CHUNK_SAMPLES)
            // 累积缓冲：非流式模型对 0.3s 的碎片基本识别不出整句，改成攒够一句（有停顿）再解码
            val acc = FloatArray(SAMPLE_RATE * MAX_SEGMENT_SECONDS)
            var accLen = 0
            var silenceSamples = 0

            fun flush() {
                if (accLen < SAMPLE_RATE * MIN_SEGMENT_SECONDS) {
                    accLen = 0; silenceSamples = 0
                    return
                }
                val text = engine.decode(acc.copyOf(accLen)).trim()
                accLen = 0
                silenceSamples = 0
                if (text.isNotEmpty()) {
                    val s = seq.incrementAndGet().toInt()
                    ws?.send(
                        MsgCodec.textFinal(
                            sessionId = sessionId ?: "", segmentId = segmentId ?: "",
                            seq = s, text = text, timestamp = System.currentTimeMillis(),
                        ),
                    )
                    publish()
                }
            }

            while (running.get()) {
                val n = rec.read(buf, 0, buf.size)
                if (n <= 0) continue
                // 只在本机内存转换；不会有任何发送
                var energy = 0.0
                val room = acc.size - accLen
                val take = minOf(n, room)
                for (i in 0 until take) {
                    val f = buf[i] / 32768f
                    acc[accLen + i] = f
                    energy += f * f
                }
                accLen += take
                val rms = Math.sqrt(energy / take.coerceAtLeast(1))
                if (rms < VAD_RMS_THRESHOLD) silenceSamples += take else silenceSamples = 0

                val hasSilencePause = silenceSamples >= SAMPLE_RATE * SILENCE_SECONDS
                val bufferFull = accLen >= acc.size - CHUNK_SAMPLES
                if (hasSilencePause || bufferFull) flush()
            }
            flush()

            try {
                rec.stop()
                rec.release()
            } catch (_: Exception) {
            }
            record = null
        } catch (e: Exception) {
            lastError = e.message ?: "录音失败"
            recorderState = RecorderState.ERROR
            running.set(false)
            Log.e(TAG, "capture loop error", e)
            publish()
            notifyText("录音中断：$lastError")
        }
    }

    /** 结束：只停采集与 ASR，历史文本保留 */
    private fun stopRecording() {
        if (!running.get()) {
            recorderState = RecorderState.STOPPED
            publish()
            stopForeground(STOP_FOREGROUND_REMOVE)
            return
        }
        running.set(false)
        try {
            record?.stop()
            record?.release()
        } catch (_: Exception) {
        }
        record = null
        asr?.release()
        asr = null
        recorderState = RecorderState.STOPPED
        publish()
        // 保持前台服务「待命中」：这样 WS 连接不断，控制端还能再次远程「开始」（续录）
        notifyText("待命中（可被远程开始 / 续录）")
    }

    override fun onDestroy() {
        running.set(false)
        try {
            record?.stop()
            record?.release()
        } catch (_: Exception) {
        }
        asr?.release()
        ws?.close()
        ws = null
        scope.cancel()
        super.onDestroy()
    }

    /* ---------------- 远端消息 ---------------- */

    private fun handleServerText(raw: String) {
        when (val msg = MsgCodec.parse(raw)) {
            is ServerMsg.Control -> handleControl(msg)
            is ServerMsg.ErrorMsg -> Log.w(TAG, "server error: ${msg.code} ${msg.message}")
            else -> {}
        }
    }

    private fun handleControl(msg: ServerMsg.Control) {
        val action = msg.message.action
        val controlId = msg.message.controlId

        // 只有「开始」和「结束」两种控制；其它动作直接拒绝
        if (action != "start" && action != "stop") {
            sendAck(controlId, false, "unsupported_action")
            return
        }

        // 状态冲突检查
        if (action == "start" && recorderState == RecorderState.RECORDING) {
            sendAck(controlId, false, "already_recording")
            return
        }
        if (action == "stop" && recorderState != RecorderState.RECORDING) {
            sendAck(controlId, false, "not_recording")
            return
        }

        // 远程控制需要本地确认（可配置）
        if (requireConfirm) {
            val ok = onRemoteConfirm?.invoke(action, controlId, msg.message.requestedBy) ?: false
            if (!ok) {
                sendAck(controlId, false, "rejected_by_recorder")
                return
            }
        }

        if (action == "start") {
            startCapture()
            val failed = recorderState == RecorderState.ERROR
            sendAck(controlId, !failed, if (failed) "engine_error:${lastError ?: ""}" else null)
        } else {
            stopRecording()
            sendAck(controlId, true, null)
        }
    }

    private fun sendAck(controlId: String, accepted: Boolean, reason: String?) {
        ws?.send(
            MsgCodec.controlAck(
                controlId = controlId, accepted = accepted, reason = reason,
                recorderState = recorderState, sessionId = sessionId, segmentId = segmentId,
            ),
        )
    }

    /** 上报状态（连接后 / 状态变化 / 重连后都要调用） */
    private fun publish() {
        snapshotState = recorderState
        snapshotSession = sessionId
        snapshotSegment = segmentId
        snapshotSeq = seq.get().toInt()
        snapshotError = lastError
        snapshotEngine = asr?.let { "sherpa-onnx:$modelKind" }
        ws?.send(
            MsgCodec.recorderState(
                state = recorderState, sessionId = sessionId, segmentId = segmentId,
                lastSeq = seq.get().toInt(), asrEngine = snapshotEngine,
            ),
        )
    }

    /* ---------------- 通知 ---------------- */

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                CHANNEL_ID, getString(R.string.notif_channel_record), NotificationManager.IMPORTANCE_LOW,
            ).apply { description = "本地转写状态通知" }
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                .createNotificationChannel(ch)
        }
    }

    private fun buildNotification(text: String): Notification {
        val intent = Intent(this, MainActivity::class.java)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
        val pi = PendingIntent.getActivity(this, 0, intent, flags)
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.notif_recording_title))
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_stat_record)
            .setOngoing(true)
            .setContentIntent(pi)
            .build()
    }

    private fun notifyText(text: String) {
        (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
            .notify(NOTIFY_ID, buildNotification(text))
    }

    private fun newId(prefix: String): String =
        prefix + "_" + java.lang.Long.toString(System.currentTimeMillis(), 36) +
            Integer.toString((Math.random() * 0xFFFFFF).toInt(), 36)
}
