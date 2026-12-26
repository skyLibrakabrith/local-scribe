package com.localscribe.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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
import java.util.Date

/**
 * 查看页：只读文本流。音频不经过这里，App 也拿不到任何音频。
 */
@Composable
fun ViewerScreen(vm: AppViewModel, onCopy: () -> Unit = {}, onExport: () -> Unit = {}) {
    val state: com.localscribe.app.AppState by vm.state.collectAsState()
    val version: Int by vm.transcriptVersion.collectAsState()
    val listState = rememberLazyListState()
    var autoScroll by remember { mutableStateOf(true) }

    val sessions = remember(version) { vm.store.view() }
    val flat = remember(version) {
        sessions.flatMap { s -> s.segments.flatMap { g -> g.fragments } }
    }

    LaunchedEffect(flat.size) {
        if (autoScroll && flat.isNotEmpty()) {
            listState.animateScrollToItem(flat.size - 1)
        }
    }

    Column(Modifier.padding(12.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Pill(
                if (state.connected) "已连接" else "未连接",
                color = if (state.connected) GreenOk.copy(alpha = 0.2f) else Panel2,
            )
            Pill("文本 ${state.transcript} 段")
            Pill("房间 ${state.room.ifBlank { "-" }}")
            Pill(state.role, color = Accent.copy(alpha = 0.2f))
        }

        RowButtons {
            TextButton(onClick = { autoScroll = !autoScroll }) {
                Text(if (autoScroll) "自动滚动：开" else "自动滚动：关", color = Accent)
            }
            TextButton(onClick = onCopy) { Text("复制全文", color = Accent) }
            TextButton(onClick = onExport) { Text("导出 TXT", color = Accent) }
        }

        val s = state.recorderStatus
        KV("录音端", if (s?.recorderOnline == true) "在线" else "离线")
        KV("录音端状态", s?.recorderState ?: "idle")
        KV("会话", s?.sessionId ?: "-")
        KV("片段", s?.segmentId ?: "-")
        KV("最后更新", if (state.lastUpdate > 0) Date(state.lastUpdate).toString() else "-")

        if (flat.isEmpty()) {
            Text(
                "等待转写文本…（音频只在录音设备本地处理）",
                color = Color(0xFF8B93A7),
                modifier = Modifier.padding(top = 24.dp),
            )
        } else {
            LazyColumn(state = listState, modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) {
                items(flat) { f ->
                    Column(Modifier.padding(vertical = 2.dp)) {
                        Text("#${f.seq} ${f.segmentId}", color = Color(0xFF8B93A7), fontSize = 10.sp)
                        Text(f.text, color = if (f.isFinal) Color(0xFFE6E9EF) else Amber, fontSize = 16.sp)
                    }
                }
            }
        }
    }
}
