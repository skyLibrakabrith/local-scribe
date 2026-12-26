package com.localscribe.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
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

/**
 * 控制页：只有「开始」和「结束」两个动作。
 *   - stopped 状态下「开始」显示为「续录/开始」；
 *   - 每次点击都要二次确认（防误触）；
 *   - 发送后等待 controlAck，6 秒无回执显示「录音端未响应」。
 * viewer 角色无法控制（服务端与 App 双重拒绝）。
 */
@Composable
fun ControlScreen(vm: AppViewModel) {
    val state: com.localscribe.app.AppState by vm.state.collectAsState()
    var pending by remember { mutableStateOf<String?>(null) }   // 待确认的 action

    val recState = state.recorderStatus?.recorderState ?: "idle"
    val recording = recState == "recording"
    val canControl = state.role == "controller"

    val scroll = rememberScrollState()

    Column(
        Modifier
            .verticalScroll(scroll)
            .padding(16.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Pill(
                if (state.connected) "已连接" else "未连接",
                color = if (state.connected) GreenOk.copy(alpha = 0.2f) else Panel2,
            )
            Pill("录音端：$recState", color = when (recState) {
                "recording" -> RedErr.copy(alpha = 0.25f)
                "stopped" -> Panel2
                "error" -> RedErr.copy(alpha = 0.25f)
                else -> Panel2
            })
            Pill(state.role, color = Accent.copy(alpha = 0.2f))
        }

        Card {
            SectionTitle("录音端状态")
            KV("在线", if (state.recorderStatus?.recorderOnline == true) "是" else "否")
            KV("状态", recState)
            KV("会话", state.recorderStatus?.sessionId ?: "-")
            KV("片段", state.recorderStatus?.segmentId ?: "-")
            KV("序号", "${state.recorderStatus?.lastSeq ?: 0}")
            KV("ASR", state.recorderStatus?.asrEngine ?: "-")
        }

        if (!canControl) {
            Text(
                "当前是 ${state.role} 角色，只有 controller 能发送控制指令。请到「连接」页把角色切换为控制端并填入 controllerToken。",
                color = Amber, fontSize = 12.sp, modifier = Modifier.padding(top = 12.dp),
            )
        }

        SectionTitle("远程控制（只有开始/结束）")
        if (recording) {
            PrimaryButton("结束录音", enabled = canControl, color = RedErr) { pending = "stop" }
        } else {
            val label = if (recState == "stopped") "续录 / 开始" else "开始录音"
            PrimaryButton(label, enabled = canControl, color = GreenOk) { pending = "start" }
        }

        state.ackResult?.let {
            Text(it, color = if (it.startsWith("已接受")) GreenOk else RedErr,
                modifier = Modifier.padding(top = 8.dp))
        }
        if (state.pendingControlId != null) {
            Text("等待录音端回执…", color = Amber, modifier = Modifier.padding(top = 8.dp))
        }
        Text(
            "说明：控制指令只包含 controlId/roomId/token 等元数据，不携带任何音频；" +
                "录音端收到后在本地采集并识别，只把文本发回来。",
            color = Color(0xFF8B93A7), fontSize = 11.sp, modifier = Modifier.padding(top = 12.dp),
        )
    }

    // 二次确认
    pending?.let { action ->
        val isStart = action == "start"
        AlertDialog(
            onDismissRequest = { pending = null },
            title = { Text(if (isStart) "确认开始录音？" else "确认结束录音？") },
            text = {
                Text(
                    if (isStart) {
                        if (recState == "stopped")
                            "当前状态是 stopped：这次「开始」会被当作续录 —— 沿用同一会话、新建片段，历史文本继续追加。"
                        else "将在录音端本地开始采集与识别。"
                    } else {
                        "录音端会停止采集与识别；已生成的文本会保留，不会删除。"
                    },
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    vm.sendControl(action)
                    pending = null
                }) { Text("确认") }
            },
            dismissButton = { TextButton(onClick = { pending = null }) { Text("取消") } },
        )
    }
}
