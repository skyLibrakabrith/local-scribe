package com.localscribe.app.asr

import android.util.Log
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineParaformerModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineSenseVoiceModelConfig
import java.io.File

/**
 * 端侧 ASR 适配器（sherpa-onnx 非流式：SenseVoice-Small / Paraformer）。
 *
 * 硬约束：
 *  - 只做「本机 Float32 采样 -> 本机文本」，这个类里没有任何网络调用；
 *  - 音频数据只在 AudioRecord 与 recognizer 之间的内存里流转，不落盘、不发送；
 *  - 模型文件必须已经由 [ModelManager] 手动下载并校验通过（[isReady] 为真），否则拒绝启动。
 *
 * API 说明（sherpa-onnx 2.0.4）：
 *   OfflineRecognizer(assetManager, config) 当 assetManager 传 null 时走 newFromFile(config)，
 *   即从普通文件路径加载模型 —— 这正是「模型放在 App 私有目录」的用法。
 */
class LocalAsr(
    private val modelDir: File,
    private val kind: String = MODEL_SENSE_VOICE,
) {

    private var recognizer: OfflineRecognizer? = null
    private var initialized = false

    private fun tokensFile() = File(modelDir, "tokens.txt")

    private fun modelFile(): File = when (kind) {
        MODEL_PARAFormer -> listOf("model.int8.onnx", "model.onnx")
            .map { File(modelDir, it) }
            .firstOrNull { it.exists() } ?: File(modelDir, "model.onnx")
        else -> File(modelDir, "model.onnx")
    }

    /** 模型是否就绪（文件存在且非空） */
    fun isReady(): Boolean = tokensFile().exists() && modelFile().let { it.exists() && it.length() > 0 }

    /** 初始化；耗时 1~3 秒，必须在后台线程调用 */
    fun init() {
        if (initialized) return
        if (!isReady()) error("模型文件缺失：${modelDir.absolutePath}")
        val config = OfflineRecognizerConfig(
            featConfig = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80),
            modelConfig = OfflineModelConfig(
                senseVoice = OfflineSenseVoiceModelConfig(
                    model = senseVoicePath(),
                    language = "auto",
                    useInverseTextNormalization = true,
                ),
                paraformer = paraformerConfig(),
                tokens = tokensFile().absolutePath,
                numThreads = 2,
                provider = "cpu",
                debug = false,
            ),
            decodingMethod = "greedy_search",
            maxActivePaths = 4,
        )
        // assetManager 传 null -> 走 newFromFile(config)，从 App 私有目录的绝对路径加载
        recognizer = OfflineRecognizer(null, config)
        initialized = true
        Log.i(TAG, "LocalAsr ready kind=$kind dir=${modelDir.absolutePath}")
    }

    private fun senseVoicePath(): String =
        if (kind == MODEL_SENSE_VOICE) modelFile().absolutePath
        else File(modelDir, "model.onnx").absolutePath

    private fun paraformerConfig(): OfflineParaformerModelConfig =
        OfflineParaformerModelConfig(model = modelFile().absolutePath)

    /**
     * 识别一段 16kHz 单声道采样。
     * @param samples 只在本机内存里的采样点
     */
    fun decode(samples: FloatArray): String {
        val rec = recognizer ?: error("LocalAsr 尚未初始化")
        val stream = rec.createStream()
        try {
            stream.acceptWaveform(samples, SAMPLE_RATE)
            rec.decode(stream)
            val text = rec.getResult(stream).text
            return text.trim()
        } finally {
            stream.release()
        }
    }

    fun release() {
        try {
            recognizer?.release()
        } catch (_: Exception) {
        }
        recognizer = null
        initialized = false
    }

    companion object {
        const val TAG = "LocalAsr"
        const val SAMPLE_RATE = 16000
        const val MODEL_SENSE_VOICE = "sense-voice"
        const val MODEL_PARAFormer = "paraformer"
    }
}
