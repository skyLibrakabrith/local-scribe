package com.localscribe.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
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
import com.localscribe.app.asr.ModelState
import com.localscribe.app.asr.ModelStatus

/**
 * 模型页：列出模型，逐个手动下载、显示进度/大小/状态、失败重试、删除。
 * APK 内不包含模型文件；下载源可在下方配置。
 *
 * 注意：整个页面是 verticalScroll 的 —— 模型列表在后面，必须能滚动到。
 */
@Composable
fun ModelsScreen(vm: AppViewModel) {
    val states: List<ModelState> by vm.modelStates.collectAsState()
    var baseUrl by remember { mutableStateOf(vm.prefs.modelBaseUrl) }
    val scroll = rememberScrollState()

    Column(
        Modifier
            .verticalScroll(scroll)
            .padding(16.dp),
    ) {
        Text("端侧 ASR 模型", color = Color.White, fontSize = 20.sp)
        Text(
            "模型文件不随 APK 分发，必须由你手动点击下载。下载完成后才会启用录音。",
            color = Color(0xFF8B93A7), fontSize = 12.sp,
            modifier = Modifier.padding(top = 4.dp, bottom = 12.dp),
        )

        SectionTitle("模型列表")
        if (states.isEmpty()) {
            Text("模型列表为空（请检查 App 是否正常初始化）", color = Amber, fontSize = 12.sp)
        }
        states.forEach { st ->
            Card {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(st.spec.name, color = Color.White, fontSize = 14.sp)
                    if (st.spec.recommended) Pill("推荐", color = Accent.copy(alpha = 0.25f))
                }
                Text(st.spec.note, color = Color(0xFF8B93A7), fontSize = 11.sp)

                KV("压缩包", st.spec.archiveName)
                KV("解压得到", st.spec.neededFiles.joinToString(", "))
                KV(
                    "状态",
                    when (st.status) {
                        ModelStatus.READY -> "已下载 ✓"
                        ModelStatus.DOWNLOADING -> "下载中…"
                        ModelStatus.EXTRACTING -> "解压中…"
                        ModelStatus.ERROR -> "失败"
                        else -> "未下载"
                    },
                )

                if (st.status == ModelStatus.DOWNLOADING || st.status == ModelStatus.EXTRACTING) {
                    val total = st.totalBytes.coerceAtLeast(1)
                    LinearProgressIndicator(
                        progress = { (st.progressBytes.toFloat() / total).coerceIn(0f, 1f) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Text(
                        "${st.progressBytes / 1048576}MB / ${total / 1048576}MB",
                        color = Color(0xFF8B93A7), fontSize = 11.sp,
                    )
                }
                st.message?.let { msg ->
                    Text(
                        msg,
                        color = if (st.status == ModelStatus.ERROR) RedErr else Color(0xFF8B93A7),
                        fontSize = 11.sp,
                    )
                }

                RowButtons {
                    when (st.status) {
                        ModelStatus.READY -> TextButton(onClick = { vm.deleteModel(st.spec) }) {
                            Text("删除模型", color = RedErr, fontSize = 13.sp)
                        }
                        ModelStatus.DOWNLOADING, ModelStatus.EXTRACTING -> Text("处理中…", color = Amber, fontSize = 13.sp)
                        ModelStatus.ERROR -> TextButton(onClick = { vm.downloadModel(st.spec) }) {
                            Text("重试下载", color = Accent, fontSize = 13.sp)
                        }
                        else -> TextButton(onClick = { vm.downloadModel(st.spec) }) {
                            Text("下载模型", color = Accent, fontSize = 13.sp)
                        }
                    }
                }
                Text(
                    "来源：${vm.prefs.modelBaseUrl}/${st.spec.archiveName}",
                    color = Color(0xFF6B7280), fontSize = 10.sp,
                )
            }
        }

        Card {
            SectionTitle("下载源")
            OutlinedTextField(
                value = baseUrl,
                onValueChange = { baseUrl = it },
                label = { Text("模型下载基址（可改成内网镜像）") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            RowButtons {
                TextButton(onClick = {
                    vm.prefs.modelBaseUrl = baseUrl
                    vm.refreshModels()
                }) { Text("保存下载源", color = Accent, fontSize = 13.sp) }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = {
                    baseUrl = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models"
                    vm.prefs.modelBaseUrl = baseUrl
                    vm.refreshModels()
                }) { Text("GitHub asr-models", color = Accent, fontSize = 11.sp) }
                TextButton(onClick = {
                    baseUrl = "https://ghproxy.net/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models"
                    vm.prefs.modelBaseUrl = baseUrl
                    vm.refreshModels()
                }) { Text("GitHub 代理", color = Accent, fontSize = 11.sp) }
            }
            Text(
                "模型是 tar.bz2 整包，下载后在本地解压出 model.int8.onnx 与 tokens.txt；原始压缩包随即删除。",
                color = Color(0xFF6B7280), fontSize = 10.sp,
            )
        }
    }
}
