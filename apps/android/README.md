# Android 录音端接入说明（sherpa-onnx 端侧 ASR）

本目录说明如何在 Android 上落地「录音端」：**本地采集 + 本地 ASR + 只把文本发出去**。
（受环境限制，这里提供可落地的工程结构与核心代码；Kotlin 依赖需在 Android 工程内构建。）

## 为什么不用 Flutter 直接做 ASR

Flutter 没有官方端侧 ASR 能力，必须写平台插件；端侧推理需要 `AudioRecord` 长时持有麦克风、
前台服务保活、JNI 传 Float32 采样点，直接写原生 Kotlin 更省心，也更容易满足
「音频不出设备」这一硬约束（音频缓冲区只活在 Kotlin 进程内存里）。

## 依赖

```gradle
// app/build.gradle
dependencies {
    implementation("com.k2fsa.sherpa.onnx:sherpa-onnx:1.10.28")   // 端侧 ASR
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")           // 只用来连 WS（发文本）
}
```

模型文件（放到 `app/src/main/assets/` 或首次启动下载到私有目录）：

- `sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/model.onnx` + `tokens.txt`
- 或 `sherpa-onnx-paraformer-zh-small-2024-03-09/model.onnx` + `tokens.txt`

> 模型只下载一次，存放在应用私有目录；推理全部离线完成。

## 核心代码

### 1) 本地识别引擎 `LocalAsr.kt`

```kotlin
package com.localscribe.recorder

import com.k2fsa.sherpa.onnx.*

class LocalAsr(private val modelDir: String) {
    private var recognizer: OfflineRecognizer? = null

    fun init() {
        val config = OfflineRecognizerConfig(
            featConfig = FeatureConfig(sampleRate = 16000, featureDim = 80),
            modelConfig = ModelConfig(
                senseVoice = OfflineSenseVoiceModelConfig(
                    model = "$modelDir/model.onnx",
                    language = "zh",
                    useInverseTextNormalization = 1,
                ),
                tokens = "$modelDir/tokens.txt",
                numThreads = 2,
                provider = "cpu",
                debug = 0,
            ),
        )
        recognizer = OfflineRecognizer(config)
    }

    /** samples: 16kHz 单声道 Float32，只在内存里 */
    fun decode(samples: FloatArray): String {
        val stream = recognizer!!.createStream()
        stream.acceptWaveform(samples, 16000)
        recognizer!!.decode(stream)
        return stream.getResult().text
    }
}
```

### 2) 采集 + 前台服务 `RecorderService.kt`

```kotlin
package com.localscribe.recorder

import android.app.*
import android.content.Intent
import android.media.*
import android.os.IBinder
import androidx.core.app.NotificationCompat

class RecorderService : Service() {
    private var running = false
    private var thread: Thread? = null
    private lateinit var record: AudioRecord
    private lateinit var asr: LocalAsr
    private lateinit var ws: TextRelayClient     // 只发文本与控制回执

    override fun onCreate() {
        super.onCreate()
        asr = LocalAsr(filesDir.absolutePath + "/models/sense-voice").also { it.init() }
        ws = TextRelayClient(...)
        val bufSize = AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT) * 2
        record = AudioRecord(
            MediaRecorder.AudioSource.MIC, 16000,
            AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufSize,
        )
    }

    fun start() {
        if (running) return
        running = true
        startForeground(NOTIFY_ID, buildNotification("正在本地转写…"))
        record.startRecording()
        thread = Thread { loop() }.also { it.start() }
    }

    private fun loop() {
        val buf = ShortArray(5120)   // 0.32s @16k
        while (running) {
            val n = record.read(buf, 0, buf.size)
            if (n <= 0) continue
            val samples = FloatArray(n) { buf[it] / 32768f }
            val text = asr.decode(samples)
            if (text.isNotBlank()) ws.sendTextPartial(text)     // 只发文本，绝不发音频
        }
    }

    fun stop() {
        running = false
        record.stop(); record.release()
        thread?.join()
        stopForeground(true)
        ws.sendRecorderState("stopped")
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
```

### 3) 只发文本的中继客户端 `TextRelayClient.kt`

```kotlin
package com.localscribe.recorder

import okhttp3.*
import okio.ByteString

/** 只发送文本帧；这个类里没有也永远不会有任何音频发送方法 */
class TextRelayClient(
    private val endpoint: String,   // wss://<tailscale-host>/ws?room=xxx&role=recorder
    private val roomId: String,
) {
    private var socket: WebSocket? = null
    private var sessionId: String? = null
    private var segmentId: String? = null
    private var seq = 0
    private var state = "idle"

    fun connect() {
        val req = Request.Builder().url(endpoint).build()
        socket = OkHttpClient().newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, resp: Response) {
                // 重连后必须上报当前状态与 sessionId（断线恢复的关键）
                sendRecorderState(state)
            }
            override fun onMessage(ws: WebSocket, text: String) {
                val msg = Json.parseToJsonElement(text).jsonObject
                when (msg["type"]?.jsonPrimitive?.content) {
                    "control" -> onControl(msg)          // 执行本地动作 + 回 control_ack
                    "control_ack" -> { /* 录音端一般不收 */ }
                }
            }
            override fun onMessage(ws: WebSocket, bytes: ByteString) {
                // 中继不会发二进制；若收到也只记录，不解析
            }
        })
    }

    fun sendTextPartial(text: String) = sendFrag(text, isFinal = false)
    fun sendTextFinal(text: String) = sendFrag(text, isFinal = true)

    private fun sendFrag(text: String, isFinal: Boolean) {
        val sid = sessionId ?: return
        val gid = segmentId ?: return
        seq += 1
        sendJson("""
          {"type":"${if (isFinal) "text_final" else "text_partial"}",
           "sessionId":"$sid","segmentId":"$gid","seq":$seq,
           "text":${quote(text)},"timestamp":${System.currentTimeMillis()},"isFinal":$isFinal}
        """.trimIndent())
    }

    fun sendRecorderState(s: String) {
        state = s
        sendJson("""
          {"type":"recorder_state","recorderState":"$s","sessionId":${sessionId?.let { "\"$it\"" } ?: "null"},
           "segmentId":${segmentId?.let { "\"$it\"" } ?: "null"},"lastSeq":$seq,
           "asrEngine":"sherpa-onnx:sense-voice","timestamp":${System.currentTimeMillis()}}
        """.trimIndent())
    }

    private fun onControl(msg: JsonObject) { /* 见下：pause/resume/stop/start 状态机 + controlAck */ }

    private fun sendJson(text: String) {
        socket?.send(text)   // OkHttp 的 send(String) 只会发送文本帧
    }
    private fun quote(s: String) = "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\""
}
```

### 4) 清单与权限 `AndroidManifest.xml`

```xml
<uses-permission android:name="android.permission.RECORD_AUDIO" />
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MICROPHONE" />
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />

<service
    android:name=".RecorderService"
    android:foregroundServiceType="microphone"
    android:exported="false" />
```

### 5) 续录语义（本地状态机）

```
idle --start--> recording --pause--> paused --resume--> recording --stop--> stopped
stopped --start(带同 sessionId)--> recording（新建 segmentId，seq 继续递增）
```

- `paused -> recording`：复用当前 `segmentId`，`seq` 继续递增。
- `stopped -> recording`（续录）：`sessionId` 不变、新建 `segmentId`、`seq` 继续递增。
- 任何状态 → `error`；恢复后必须立刻 `sendRecorderState()` 上报。

### 6) 后台保活与系统限制

- 必须使用 **Foreground Service + 常驻通知**（Android 14+ 需要 `foregroundServiceType="microphone"`）。
- 锁屏/切后台时部分厂商 ROM 会静音或杀进程：在界面上明确提示「可能中断」，
  恢复后自动以同一 `sessionId` 续接（重连后先 `sendRecorderState`）。
- 电池优化白名单（`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`）可按需引导用户开启。

## 与中继服务对接

1. 在电脑/手机上跑中继：`node relay/server.mjs`
2. `tailscale serve --bg 8787`（见根 README 的部署章节）
3. 手机浏览器打开 `https://<tailscale-host>/?room=<房间码>&role=recorder` 即可用 Web 端录音；
   若要更好的端侧性能，用上面的 Kotlin 服务对接同一个 WS 端点。
