package com.localscribe.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.localscribe.app.AppViewModel
import com.localscribe.app.asr.ModelStatus

/**
 * 模型页：列出模型，逐个手动下载、显示进度/大小/校验状态、失败重试、删除。
 * APK 内不包含模型文件；下载源可在下方配置。
 */
@Composable
fun ModelsScreen(vm: AppViewModel) {
    val states: List<com.localscribe.app.asr.ModelState> by vm.modelStates.collectAsState()
    var baseUrl by remember { mutableStateOf(vm.prefs.modelBaseUrl) }

    Column(Modifier.padding(16.dp)) {
        Text("端侧 ASR 模型", color = Color.White, fontSize = 20.sp)
        Text(
            "模型文件不随 APK 分发，必须由你手动点击下载并校验。下载完成后才会启用录音。",
            color = Color(0xFF8B93A7), fontSize = 12.sp,
            modifier = Modifier.padding(top = 4.dp, bottom = 12.dp),
        )

        Card {
            SectionTitle("下载源")
            OutlinedTextField(
                value = baseUrl,
                onValueChange = { baseUrl = it },
                label = { Text("模型下载基址（可改成内网镜像）") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            TextButton(onClick = { vm.prefs.modelBaseUrl = baseUrl; vm.refreshModels() }) {
                Text("保存下载源", color = Accent)
            }
            Text(
                "当前：${vm.prefs.modelBaseUrl}",
                color = Color(0xFF8B93A7), fontSize = 11.sp,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = {
                    baseUrl = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models"
                    vm.prefs.modelBaseUrl = baseUrl; vm.refreshModels()
                }) { Text("GitHub asr-models", color = Accent, fontSize = 11.sp) }
                TextButton(onClick = {
                    baseUrl = "https://ghproxy.net/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models"
                    vm.prefs.modelBaseUrl = baseUrl; vm.refreshModels()
                }) { Text("GitHub 代理", color = Accent, fontSize = 11.sp) }
            }
            Text(
                "模型托管在 HuggingFace 的 csukuangfj 仓库（sherpa-onnx 官方转换）；github release 里已经没有这些文件，所以旧链接会 404。",
                color = Color(0xFF6B7280), fontSize = 10.sp,
            )
        }

        SectionTitle("模型列表")
        states.forEach { st ->
            Card {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(st.spec.name, color = Color.White, fontSize = 14.sp)
                    if (st.spec.recommended) Pill("推荐", color = Accent.copy(alpha = 0.25f))
                }
                Text(st.spec.note, color = Color(0xFF8B93A7), fontSize = 11.sp)

                KV("压缩包", st.spec.archiveName)
                KV("解压得到", st.spec.neededFiles.joinToString(", "))
                KV("状态", when (st.status) {
                    ModelStatus.READY -> "已下载 ✓"
                    ModelStatus.DOWNLOADING -> "下载中…"
                    ModelStatus.EXTRACTING -> "解压中…"
                    ModelStatus.ERROR -> "失败"
                    else -> "未下载"
                })

                if (st.status == ModelStatus.DOWNLOADING || st.status == ModelStatus.EXTRACTING) {
                    val total = st.totalBytes.coerceAtLeast(1)
                    LinearProgressIndicator(
                        progress = { (st.progressBytes.toFloat() / total).coerceIn(0f, 1f) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Text(
                        "${st.progressBytes / 1048576}MB / ${total / 1048576}MB · ${st.message ?: ""}",
                        color = Color(0xFF8B93A7), fontSize = 11.sp,
                    )
                }
                st.message?.takeIf { st.status == ModelStatus.ERROR }?.let {
                    Text(it, color = RedErr, fontSize = 11.sp)
                }

                RowButtons {
                    when (st.status) {
                        ModelStatus.READY -> TextButton(onClick = { vm.deleteModel(st.spec) }) {
                            Text("删除模型", color = RedErr)
                        }
                        ModelStatus.DOWNLOADING, ModelStatus.EXTRACTING -> Text("下载中…", color = Amber)
                        ModelStatus.ERROR -> TextButton(onClick = { vm.downloadModel(st.spec) }) {
                            Text("重试", color = Accent)
                        }
                        else -> TextButton(onClick = { vm.downloadModel(st.spec) }) {
                            Text("下载模型", color = Accent)
                        }
                    }
                }
                Text(
                    "来源：${vm.prefs.modelBaseUrl}/${st.spec.archiveName}",
                    color = Color(0xFF6B7280), fontSize = 10.sp,
                )
            }
        }
    }
}
