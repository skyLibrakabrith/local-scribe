package com.localscribe.app.asr

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * 模型清单。APK **不包含**任何模型文件；必须由用户手动点击「下载模型」。
 *
 * 模型以 tar.bz2 整包形式发布在 sherpa-onnx 的 `asr-models` GitHub release 上
 * （HuggingFace 上也有单文件，但国内网络不可达；hf-mirror 的直链在部分网络会 404）。
 * App 下载整包后在本地解压出 model.int8.onnx / tokens.txt。
 */
data class ModelSpec(
    val id: String,
    val name: String,
    /** 整包 tar.bz2 的下载文件名（相对 base URL） */
    val archiveName: String,
    /** 解压后需要的文件名（basename） */
    val neededFiles: List<String>,
    val note: String,
    val recommended: Boolean = false,
)

enum class ModelStatus { NOT_DOWNLOADED, DOWNLOADING, EXTRACTING, READY, ERROR }

data class ModelState(
    val spec: ModelSpec,
    val status: ModelStatus,
    val progressBytes: Long = 0,
    val totalBytes: Long = 0,
    val message: String? = null,
)

class ModelManager(
    private val context: Context,
    private val baseUrlProvider: () -> String,
) {
    private val root: File = File(context.filesDir, "asr").apply { mkdirs() }

    private val http = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(120, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    /* ---------------- 模型清单 ---------------- */

    val models: List<ModelSpec> = listOf(
        ModelSpec(
            id = "sense-voice-small",
            name = "SenseVoice-Small int8（中英粤日韩，推荐）",
            archiveName = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
            neededFiles = listOf("model.int8.onnx", "tokens.txt"),
            note = "sherpa-onnx 端侧非流式，自带标点与逆文本规整；压缩包约 155MB，解压后模型约 228MB",
            recommended = true,
        ),
        ModelSpec(
            id = "paraformer-zh-small",
            name = "Paraformer 中文小型（更快更小）",
            archiveName = "sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2",
            neededFiles = listOf("model.int8.onnx", "tokens.txt"),
            note = "中文非流式 Paraformer；压缩包约 74MB",
        ),
    )

    fun spec(id: String): ModelSpec? = models.find { it.id == id }

    fun dir(spec: ModelSpec): File = File(root, spec.id)

    private fun modelDir(spec: ModelSpec) = dir(spec)

    /** 模型是否已就绪（要求的文件都在且非空） */
    fun isReady(spec: ModelSpec): Boolean =
        spec.neededFiles.all { File(dir(spec), it).let { f -> f.exists() && f.length() > 0 } }

    fun installedBytes(spec: ModelSpec): Long =
        spec.neededFiles.sumOf { File(dir(spec), it).let { f -> if (f.exists()) f.length() else 0L } }

    fun stateOf(spec: ModelSpec): ModelState = ModelState(
        spec = spec,
        status = if (isReady(spec)) ModelStatus.READY else ModelStatus.NOT_DOWNLOADED,
        progressBytes = installedBytes(spec),
        totalBytes = installedBytes(spec).coerceAtLeast(1),
    )

    /**
     * 用户点击「下载模型」后调用：
     *   下载 tar.bz2 → 解压出需要的文件 → 清理压缩包。
     *
     * @param onProgress 累计已下载字节 / 总字节 / 速度（总字节未知时为 0）
     */
    suspend fun download(
        spec: ModelSpec,
        onProgress: (done: Long, total: Long, speedBps: Long, phase: String) -> Unit,
        shouldCancel: () -> Boolean = { false },
    ): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val base = baseUrlProvider().trimEnd('/')
            val d = dir(spec).apply { mkdirs() }
            val archive = File(d, spec.archiveName)
            val part = File(d, spec.archiveName + ".part")
            if (part.exists()) part.delete()

            val url = "$base/${spec.archiveName}"
            val req = Request.Builder().url(url).header("user-agent", "localscribe-android").build()
            val started = System.currentTimeMillis()
            var written = 0L
            var total = 0L

            http.newCall(req).execute().use { res ->
                if (!res.isSuccessful) error("下载失败：HTTP ${res.code}（$url）")
                val body = res.body ?: error("响应为空")
                total = body.contentLength().takeIf { it > 0 } ?: 0L
                val buf = ByteArray(128 * 1024)
                FileOutputStream(part).use { out ->
                    body.byteStream().use { input ->
                        while (true) {
                            if (shouldCancel()) { part.delete(); error("已取消下载") }
                            val n = input.read(buf)
                            if (n <= 0) break
                            out.write(buf, 0, n)
                            written += n
                            val elapsed = ((System.currentTimeMillis() - started) / 1000.0).coerceAtLeast(0.1)
                            onProgress(written, total, (written / elapsed).toLong(), "下载压缩包")
                        }
                    }
                }
            }
            // 下载完整性检查：太小说明被中途截断
            if (written < 1024) {
                part.delete()
                error("下载文件过小（$written 字节），已删除")
            }
            if (archive.exists()) archive.delete()
            if (!part.renameTo(archive)) {
                part.copyTo(archive, overwrite = true)
                part.delete()
            }

            // 解压：只取需要的文件（model.int8.onnx / tokens.txt）
            onProgress(written, total, 0, "解压中…")
            val extracted = extractTarBz2(archive, d, spec.neededFiles.toSet())
            archive.delete()

            if (!isReady(spec)) {
                error("解压后缺少模型文件：需要 ${spec.neededFiles.joinToString()}，实际解出 ${extracted.joinToString()}")
            }
            Unit
        }
    }

    /**
     * 解压 tar.bz2，只写出 wanted 里的文件（按 basename 匹配）。
     * 全程本地，不涉及网络。
     */
    private fun extractTarBz2(archive: File, outDir: File, wanted: Set<String>): List<String> {
        val written = mutableListOf<String>()
        BufferedInputStream(FileInputStream(archive)).use { fin ->
            BZip2CompressorInputStream(fin, true).use { bz ->
                TarArchiveInputStream(bz).use { tar ->
                    val buf = ByteArray(256 * 1024)
                    while (true) {
                        val entry = tar.nextEntry ?: break
                        if (entry.isDirectory) continue
                        val base = entry.name.substringAfterLast('/')
                        if (!wanted.contains(base)) continue
                        val target = File(outDir, base)
                        FileOutputStream(target).use { out ->
                            while (true) {
                                val n = tar.read(buf)
                                if (n <= 0) break
                                out.write(buf, 0, n)
                            }
                        }
                        if (target.length() > 0) written.add(base)
                    }
                }
            }
        }
        return written
    }

    fun delete(spec: ModelSpec) {
        dir(spec).listFiles()?.forEach { it.delete() }
        dir(spec).delete()
    }

    /** 计算文件 SHA256（用于校验；当前模型包未提供官方校验值） */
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
