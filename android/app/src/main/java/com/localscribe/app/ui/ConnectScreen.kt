package com.localscribe.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.localscribe.app.AppViewModel
import com.localscribe.app.net.ConnectInfo
import com.localscribe.app.net.ConnectQr
import com.localscribe.app.net.RelayAddress

/**
 * 连接页：粘贴 IP/URL、扫码、测试连接、保存最近连接、生成分享二维码。
 */
@Composable
fun ConnectScreen(vm: AppViewModel, onScan: () -> Unit, onShare: (String) -> Unit) {
    val stateSnapshot by vm.state.collectAsState()
    val state = stateSnapshot
    // 注意：remember(key) —— vm.state 里的值变了（创建房间/应用二维码/点最近连接）时输入框要跟着更新
    var relay by remember(state.relay) { mutableStateOf(state.relay) }
    var room by remember(state.room) { mutableStateOf(state.room) }
    var role by remember(state.role) { mutableStateOf(state.role) }
    var token by remember(state.controllerToken) { mutableStateOf(state.controllerToken) }
    var feedback by remember { mutableStateOf("") }

    fun refresh() {
        val s = vm.state.value
        relay = s.relay; room = s.room; role = s.role; token = s.controllerToken
    }

    val scroll = rememberScrollState()

    Column(
        Modifier
            .verticalScroll(scroll)
            .padding(16.dp),
    ) {
        Text("连接中继", color = Color.White, fontSize = 20.sp)
        Text(
            "只连 Tailscale 内网：粘贴 100.x.x.x:8787 或 ws:// / wss:// 地址；也可扫码加入。",
            color = Color(0xFF8B93A7), fontSize = 12.sp,
            modifier = Modifier.padding(top = 4.dp, bottom = 12.dp),
        )

        Card {
            SectionTitle("中继地址")
            OutlinedTextField(
                value = relay,
                onValueChange = { relay = it },
                label = { Text("例如 100.101.17.91:8787 或 wss://host.ts.net") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            RowButtons {
                TextButton(onClick = {
                    // 先尝试当作连接串/二维码内容解析（tsync://... 或 JSON）
                    val parsed = ConnectQr.parse(relay)
                    if (parsed != null && parsed.role.isNotBlank() && parsed.relay.isNotBlank()) {
                        val norm = RelayAddress.normalize(parsed.relay) ?: parsed.relay
                        relay = norm
                        if (parsed.room.isNotBlank()) room = parsed.room
                        role = ConnectQr.normalizeRole(parsed.role)
                        parsed.token?.let { token = it }
                        feedback = "已解析连接串：${norm} / 房间 ${parsed.room} / ${role}"
                    } else {
                        val (url, err) = RelayAddress.normalizeOrError(relay)
                        if (url != null) {
                            relay = url
                            feedback = "已规范化：$url"
                        } else {
                            feedback = "解析失败：${err ?: "未知"}"
                        }
                    }
                }) { Text("规范化 / 解析") }
                TextButton(onClick = {
                    vm.testConnection(relay, room) { ok, msg -> feedback = (if (ok) "✔ " else "✘ ") + msg }
                }) { Text("测试连接") }
            }
            if (feedback.isNotEmpty()) {
                Text(feedback, color = if (feedback.startsWith("✔")) GreenOk else Amber, fontSize = 12.sp)
            }
        }

        Card {
            SectionTitle("房间与角色")
            OutlinedTextField(
                value = room,
                onValueChange = { room = it },
                label = { Text("房间码 / roomId") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            RowButtons {
                for (r in listOf("viewer", "controller", "recorder")) {
                    TextButton(onClick = { role = r }) {
                        Text(
                            when (r) { "viewer" -> "查看"; "controller" -> "控制"; else -> "录音" },
                            color = if (role == r) Accent else Color(0xFF8B93A7),
                        )
                    }
                }
            }
            if (role == "controller") {
                OutlinedTextField(
                    value = token,
                    onValueChange = { token = it },
                    label = { Text("控制令牌 controllerToken") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(
                    "未授权令牌会被服务端与录音端拒绝（reason: controller_unauthorized）",
                    color = Color(0xFF8B93A7), fontSize = 11.sp,
                )
            }
        }

        Spacer(Modifier.height(8.dp))
        RowButtons {
            PrimaryButton("扫码加入", modifier = Modifier.weight(1f)) { onScan() }
        }
        RowButtons {
            PrimaryButton("保存并使用", modifier = Modifier.weight(1f)) {
                vm.applyConnectInfo(ConnectInfo(relay = relay, room = room, role = role, token = token.ifBlank { null }))
                vm.connect()
            }
        }
        RowButtons {
            PrimaryButton("创建新房间", color = Panel2, modifier = Modifier.weight(1f)) {
                vm.createRoom(relay)
            }
        }
        RowButtons {
            PrimaryButton("生成分享二维码（当前角色）", color = Panel2, modifier = Modifier.weight(1f)) {
                val (normRelay, err) = RelayAddress.normalizeOrError(relay)
                if (normRelay == null) {
                    feedback = "无法生成二维码：" + (err ?: "中继地址不合法")
                } else if (room.isBlank()) {
                    feedback = "无法生成二维码：请先填写房间码（或点「创建新房间」）"
                } else {
                    // 用输入框里的当前值构造 —— 避免还没点「保存并使用」时 vm.state 是空的
                    val info = ConnectInfo(
                        relay = normRelay,
                        room = room.trim(),
                        role = role,
                        token = if (role == "controller") token.ifBlank { null } else null,
                        roomId = vm.state.value.roomId.ifBlank { null },
                    )
                    feedback = "二维码内容：" + ConnectQr.encodeDeepLink(info)
                    onShare(ConnectQr.encodeDeepLink(info))
                }
            }
        }

        SectionTitle("最近连接")
        val recents = vm.recent()
        if (recents.isEmpty()) {
            Text("暂无记录", color = Color(0xFF8B93A7), fontSize = 12.sp)
        } else {
            recents.forEach { item ->
                Card {
                    Text(item.relay, color = Color.White, fontSize = 13.sp)
                    Text("房间 ${item.room} · 角色 ${item.role}", color = Color(0xFF8B93A7), fontSize = 12.sp)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextButton(onClick = {
                            vm.applyConnectInfo(ConnectInfo(relay = item.relay, room = item.room, role = item.role, token = item.token, roomId = item.roomId))
                            vm.connect()
                        }) { Text("使用") }
                        TextButton(onClick = { vm.removeRecent(item); refresh() }) { Text("删除") }
                    }
                }
            }
        }
    }
}
