package com.localscribe.app.ui

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.localscribe.app.AppViewModel
import com.localscribe.app.asr.ModelStatus

/**
 * 录音页：本地 ASR + 本地采集。
 *
 * 关键约束：
 *  - 模型未下载 / 未通过校验时，开始录音按钮禁用；必须用户手动点「下载模型」；
 *  - 音频只在本机处理，界面不会出现任何上传入口。
 */
@Composable
fun RecorderScreen(vm: AppViewModel, onCopy: () -> Unit = {}, onOpenModels: () -> Unit = {}) {
    val state: com.localscribe.app.AppState by vm.state.collectAsState()
    val modelStates: List<com.localscribe.app.asr.ModelState> by vm.modelStates.collectAsState()
    val version: Int by vm.transcriptVersion.collectAsState()

    val flat = remember(version) {
        vm.store.view().flatMap { s -> s.segments.flatMap { g -> g.fragments } }
    }
    val ctx = LocalContext.current
    // 运行时权限：不申请 RECORD_AUDIO 的话，startForeground(microphone) 会抛 SecurityException 直接崩
    val permLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) vm.startRecorderService(autoStart = true)
        else vm.setMessage("没有麦克风权限，无法录音")
    }
    fun startWithPermission() {
        val granted = ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        if (granted) vm.startRecorderService(autoStart = true) else permLauncher.launch(Manifest.permission.RECORD_AUDIO)
    }

    val modelReady = modelStates.any { it.status == ModelStatus.READY }
    val recState = state.recorderStatus?.recorderState ?: "idle"
    val recording = recState == "recording"

    val scroll = rememberScrollState()

    Column(
        Modifier
            .verticalScroll(scroll)
            .padding(12.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Pill(
                if (state.connected) "已连接" else "未连接",
                color = if (state.connected) GreenOk.copy(alpha = 0.2f) else Panel2,
            )
            Pill("状态：$recState", color = if (recording) RedErr.copy(alpha = 0.25f) else Panel2)
            Pill("模型：" + if (modelReady) "已就绪" else "未下载",
                color = if (modelReady) GreenOk.copy(alpha = 0.2f) else Amber.copy(alpha = 0.25f))
            Pill(state.role, color = Accent.copy(alpha = 0.2f))
        }

        Card {
            SectionTitle("本地 ASR")
            if (!modelReady) {
                Text("模型未下载：APK 不内置模型，必须先手动下载才能录音。",
                    color = Amber, fontSize = 12.sp)
                RowButtons {
                    PrimaryButton("前往下载模型", color = Accent) { onOpenModels() }
                }
            }
            KV("房间", state.room.ifBlank { "-" })
            KV("会话", state.recorderStatus?.sessionId ?: "-")
            KV("片段", state.recorderStatus?.segmentId ?: "-")
            KV("序号", "${state.recorderStatus?.lastSeq ?: 0}")
            KV("ASR 引擎", state.recorderStatus?.asrEngine ?: "-")
            KV("文本段数", "${state.transcript}")
        }

        SectionTitle("录音控制")
        if (recording) {
            PrimaryButton("结束录音", color = RedErr, enabled = modelReady) {
                vm.stopRecorderService()
            }
        } else {
            PrimaryButton(
                if (recState == "stopped") "续录 / 开始" else "开始录音",
                color = GreenOk,
                enabled = modelReady && state.connected,
            ) {
                startWithPermission()
            }
        }
        if (!modelReady) {
            Text("需要先下载模型才能录音", color = Amber, fontSize = 12.sp,
                modifier = Modifier.padding(top = 6.dp))
        }

        RowButtons {
            PrimaryButton(
                "待命接入（可被远程控制）",
                color = Panel2,
                enabled = modelReady && state.connected && recState != "recording",
            ) { vm.standbyRecorderService() }
        }
        RowButtons {
            TextButton(onClick = {
                vm.prefs.allowRemoteControl = !vm.prefs.allowRemoteControl
                vm.setMessage(
                    if (vm.prefs.allowRemoteControl) "远程控制：自动执行" else "远程控制：每次需本地确认",
                )
            }) {
                Text(
                    "远程控制：" + if (vm.prefs.allowRemoteControl) "自动执行" else "需本地确认",
                    color = Accent,
                )
            }
            TextButton(onClick = onCopy) { Text("复制全文", color = Accent) }
        }

        SectionTitle("实时文本")
        if (flat.isEmpty()) {
            Text("暂无文本", color = Color(0xFF8B93A7), fontSize = 12.sp)
        } else {
            flat.forEach { f ->
                Column(Modifier.fillMaxWidth().padding(vertical = 2.dp)) {
                    Text("#${f.seq} ${f.segmentId}", color = Color(0xFF8B93A7), fontSize = 10.sp)
                    Text(f.text, color = if (f.isFinal) Color(0xFFE6E9EF) else Amber, fontSize = 15.sp)
                }
            }
        }

        Text(
            "提示：锁屏或切后台可能中断采集；前台服务会尽力保活。恢复后会沿用同一会话继续上报。",
            color = Color(0xFF8B93A7), fontSize = 11.sp, modifier = Modifier.padding(top = 10.dp),
        )
    }
}
