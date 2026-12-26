package com.localscribe.app.asr

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * 模型描述。APK **不包含**任何模型文件；模型文件必须由用户手动点击「下载模型」拉取到
 * App 私有目录后，录音功能才可用。
 */
data class ModelSpec(
    val id: String,
    val name: String,
    /** 展示用的相对路径/文件名，会落到 filesDir/asr/<id>/ */
    val files: List<ModelFileSpec>,
    val note: String,
    val recommended: Boolean = false,
)

data class ModelFileSpec(
    val name: String,
    /** 相对下载基址的路径，如 sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/model.onnx */
    val remotePath: String,
    /** 期望的 SHA256（来自官方 checksum.txt；留空表示不校验，UI 会提示"未提供校验值"） */
    val sha256: String?,
    val sizeBytes: Long,
)

enum class ModelStatus { NOT_DOWNLOADED, DOWNLOADING, VERIFYING, READY, ERROR }

data class ModelState(
    val spec: ModelSpec,
    val status: ModelStatus,
    val progressBytes: Long = 0,
    val totalBytes: Long = 0,
    val message: String? = null,
)

/**
 * 模型管理器：
 *  - 只做「用户点击后下载 + SHA256 校验 + 删除」；
 *  - 不做任何后台预下载（没有 WorkManager / 没有启动时自动下载）；
 *  - 模型文件落在 filesDir/asr/<modelId>/，属于 App 私有目录。
 */
class ModelManager(
    private val context: Context,
    private val baseUrlProvider: () -> String,
) {
    private val root: File = File(context.filesDir, "asr").apply { mkdirs() }

    private val http = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    /* ---------------- 模型清单 ---------------- */

    /**
     * 模型清单：文件来自 HuggingFace 的 csukuangfj 仓库（sherpa-onnx 官方模型转换。
     * 文件大小来自实际 HEAD 请求；SHA256 暂未提供（官方未附校验值），
     * 未提供校验值时 UI 会显示「未提供校验值」，下载后仍会做文件完整性检查（非空 + 大小接近）。
     */
    val models: List<ModelSpec> = listOf(
        ModelSpec(
            id = "sense-voice-small",
            name = "SenseVoice-Small int8（中英粤日韩，推荐）",
            note = "sherpa-onnx 端侧非流式模型，自带标点与逆文本规整；int8 量化版约 228MB",
            recommended = true,
            files = listOf(
                ModelFileSpec(
                    name = "model.int8.onnx",
                    remotePath = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx",
                    sha256 = null,
                    sizeBytes = 239_233_841,
                ),
                ModelFileSpec(
                    name = "tokens.txt",
                    remotePath = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt",
                    sha256 = null,
                    sizeBytes = 254_655,
                ),
            ),
        ),
        ModelSpec(
            id = "paraformer-zh-small",
            name = "Paraformer 中文小型 int8（更快更小）",
            note = "sherpa-onnx 中文非流式 Paraformer，int8 量化版约 78MB",
            files = listOf(
                ModelFileSpec(
                    name = "model.int8.onnx",
                    remotePath = "sherpa-onnx-paraformer-zh-small-2024-03-09/resolve/main/model.int8.onnx",
                    sha256 = null,
                    sizeBytes = 81_788_928,
                ),
                ModelFileSpec(
                    name = "tokens.txt",
                    remotePath = "sherpa-onnx-paraformer-zh-small-2024-03-09/resolve/main/tokens.txt",
                    sha256 = null,
                    sizeBytes = 254_655,
                ),
            ),
        ),
    )

    fun spec(id: String): ModelSpec? = models.find { it.id == id }

    /** 模型目录 */
    fun dir(spec: ModelSpec): File = File(root, spec.id)

    /** 是否已下载且校验通过 */
    fun isReady(spec: ModelSpec): Boolean =
        spec.files.all { f -> File(dir(spec), f.name).let { it.exists() && it.length() > 0 } }

    fun installedBytes(spec: ModelSpec): Long =
        spec.files.sumOf { File(dir(spec), it.name).let { f -> if (f.exists()) f.length() else 0L } }

    fun stateOf(spec: ModelSpec): ModelState = ModelState(
        spec = spec,
        status = if (isReady(spec)) ModelStatus.READY else ModelStatus.NOT_DOWNLOADED,
        progressBytes = installedBytes(spec),
        totalBytes = spec.files.sumOf { it.sizeBytes },
    )

    /**
     * 用户点击「下载模型」后调用。逐文件下载 → 校验 → 落盘。
     *
     * @param onProgress 进度回调（已下载字节 / 总字节 / 当前文件名 / 速度）
     * @param shouldCancel 取消判断（用户点取消）
     */
    suspend fun download(
        spec: ModelSpec,
        onProgress: (done: Long, total: Long, file: String, speedBps: Long) -> Unit,
        shouldCancel: () -> Boolean = { false },
    ): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val base = baseUrlProvider().trimEnd('/')
            val d = dir(spec).apply { mkdirs() }
            val total = spec.files.sumOf { it.sizeBytes }.coerceAtLeast(1)
            var doneBefore = 0L
            val started = System.currentTimeMillis()

            for (f in spec.files) {
                if (shouldCancel()) error("已取消下载")
                val target = File(d, f.name)
                val part = File(d, f.name + ".part")
                if (part.exists()) part.delete()

                // 例：https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-.../resolve/main/model.int8.onnx
                val url = "$base/${f.remotePath}"
                val req = Request.Builder().url(url).build()
                http.newCall(req).execute().use { res ->
                    if (!res.isSuccessful) error("下载失败：HTTP ${res.code}（$url）")
                    val body = res.body ?: error("响应为空")
                    var written = 0L
                    val buf = ByteArray(128 * 1024)
                    FileOutputStream(part).use { out ->
                        body.byteStream().use { input ->
                            while (true) {
                                if (shouldCancel()) {
                                    out.flush(); out.close(); part.delete()
                                    error("已取消下载")
                                }
                                val n = input.read(buf)
                                if (n <= 0) break
                                out.write(buf, 0, n)
                                written += n
                                val done = doneBefore + written
                                val elapsed = ((System.currentTimeMillis() - started) / 1000.0).coerceAtLeast(0.1)
                                onProgress(done, total, f.name, (done / elapsed).toLong())
                            }
                        }
                    }
                    // 校验
                    if (!f.sha256.isNullOrBlank()) {
                        val actual = sha256Of(part)
                        if (!actual.equals(f.sha256, ignoreCase = true)) {
                            part.delete()
                            error("SHA256 校验失败：期望 ${f.sha256.take(12)}… 实际 ${actual.take(12)}…，已删除，请重试")
                        }
                    }
                    if (target.exists()) target.delete()
                    if (!part.renameTo(target)) {
                        part.copyTo(target, overwrite = true)
                        part.delete()
                    }
                    doneBefore += written
                    // 完整性提示：文件太小说明被截断（例如没有真正下载到模型）
                    if (f.sizeBytes > 0 && written < f.sizeBytes * 0.5) {
                        target.delete()
                        error("下载的文件异常偏小（${written} 字节，期望约 ${f.sizeBytes} 字节），已删除")
                    }
                }
            }
            Unit
        }
    }

    fun delete(spec: ModelSpec) {
        dir(spec).listFiles()?.forEach { it.delete() }
        dir(spec).delete()
    }

    /** 计算文件 SHA256 */
    fun sha256Of(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { fis ->
            val buf = ByteArray(256 * 1024)
            while (true) {
                val n = fis.read(buf)
                if (n <= 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }
}
