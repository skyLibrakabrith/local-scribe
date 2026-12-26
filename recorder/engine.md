# 本地 ASR 引擎接入说明

## 为什么音频不出设备

录音端的三层结构：

```
麦克风(AudioRecord / getUserMedia)
        │  仅本机内存
        ▼
本地 ASR 引擎 (sherpa-onnx: SenseVoice-Small / Paraformer)
        │  产出 text_partial / text_final
        ▼
文本与控制中继 (WebSocket)   ← 只收到 JSON 文本，永远收不到音频
```

`engine.sherpa-onnx.mjs` 里**没有 fetch、没有 http、没有 WebSocket**；
发送任务是上层 `recorder-client` 的职责，且只发送 `text_*` 类型消息。

## 模型选择

| 模型 | 体积 | 特点 | 适用 |
| --- | --- | --- | --- |
| SenseVoice-Small | ~250MB(量化后更小) | 中英粤日韩，自带标点/逆文本规整 | 推荐默认 |
| Paraformer (中文) | ~230MB | 中文准确率高，流式延迟低 | 中文为主场景 |
| Zipformer (中英) | ~100MB | 体积小、速度快 | 低端机 |

下载（示例）：

```bash
# SenseVoice-Small（sherpa-onnx 导出格式）
mkdir -p models/sense-voice
wget -O models/sense-voice.tar.bz2 \
  https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.tar.bz2
tar xjf models/sense-voice.tar.bz2 -C models/sense-voice --strip-components=1
ls models/sense-voice   # 应看到 model.onnx / tokens.txt
```

## 在 Node 上跑本地引擎（无麦克风也能测）

```js
import { createSherpaOnnxEngine } from './recorder/engine.sherpa-onnx.mjs';

const engine = createSherpaOnnxEngine({
  modelDir: './models/sense-voice',
  modelType: 'sense-voice',
  language: 'zh',
  onFragment: ({ text, isFinal }) => console.log(isFinal ? text : `…${text}`),
});
await engine.start();
engine.feed(float32Samples); // 由音频驱动调用
```

## Android（Kotlin + JNI）驱动示例

```kotlin
// RecorderService.kt —— 前台服务持有麦克风与识别线程
class RecorderService : Service() {
  private lateinit var record: AudioRecord
  private lateinit var recognizer: OfflineRecognizer

  override fun onCreate() {
    val config = OfflineRecognizerConfig(
      featConfig = FeatureConfig(sampleRate = 16000, featureDim = 80),
      modelConfig = ModelConfig(
        senseVoice = OfflineSenseVoiceModelConfig(model = "$filesDir/model.onnx", language = "zh"),
        tokens = "$filesDir/tokens.txt", numThreads = 2, provider = "cpu"
      )
    )
    recognizer = OfflineRecognizer(config)
    record = AudioRecord(
      MediaRecorder.AudioSource.MIC, 16000,
      AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
      AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT) * 2
    )
  }

  // 采集线程：只在本地内存里转 Float32，然后 decode 出文本
  private fun loop() {
    val buf = ShortArray(5120) // 0.32s @16k
    record.startRecording()
    while (running) {
      val n = record.read(buf, 0, buf.size)
      if (n <= 0) continue
      val samples = FloatArray(n) { buf[it] / 32768f }
      val stream = recognizer.createStream()
      stream.acceptWaveform(samples, 16000)
      recognizer.decode(stream)
      val text = stream.getResult().text
      if (text.isNotBlank()) reportText(text)  // 只发文本！
    }
  }
}
```

注意：
- `AudioRecord` 的使用必须在 `AndroidManifest.xml` 里声明 `RECORD_AUDIO` 权限，并在前台服务通知里持续提示「正在录音」。
- 锁屏 / 切后台需要 `FOREGROUND_SERVICE_MICROPHONE`（Android 14+）与常驻通知；否则系统会杀掉采集。
- 断线重连后必须调用 `recorder_state` 上报当前的 `sessionId / segmentId / lastSeq`，查看端才能继续显示。

## VAD 与延迟

- 建议先过 VAD（sherpa-onnx 自带 silero VAD），只把有语音的片段送进识别器，可以把平均延迟压到 0.5s 内并显著省电。
- `text_partial` 是临时结果（会随音频修正），`text_final` 是稳定结果；查看端两者都显示，但只有 final 参与导出。
- 移动端浏览器用 Web Speech 时语言模型由浏览器提供，属于"本地授权"路径；如需离线必须使用本适配器 + 模型文件。

## 数据面核对表

| 数据 | 是否离开设备 | 说明 |
| --- | --- | --- |
| 音频 PCM | ❌ 不离开 | 只在录音端内存与 VAD/ASR 之间流转 |
| 音频文件 | ❌ 不产生 | 不写磁盘，也不上传 |
| text_partial / text_final | ✅ 离开（经 Tailscale） | 中继服务只收这些 |
| 控制指令 | ✅ 离开（经 Tailscale） | 只有 controlId/action/令牌等 |
| 状态/心跳 | ✅ 离开（经 Tailscale） | 会话与状态 |
