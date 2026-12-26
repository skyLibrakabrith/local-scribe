package com.localscribe.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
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
    val state by remember { mutableStateOf(vm.state.value) }
    var relay by remember { mutableStateOf(state.relay) }
    var room by remember { mutableStateOf(state.room) }
    var role by remember { mutableStateOf(state.role) }
    var token by remember { mutableStateOf(state.controllerToken) }
    var feedback by remember { mutableStateOf("") }

    fun refresh() {
        val s = vm.state.value
        relay = s.relay; room = s.room; role = s.role; token = s.controllerToken
    }

    Column(Modifier.padding(16.dp)) {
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
                    val (url, err) = RelayAddress.normalizeOrError(relay)
                    if (url != null) {
                        relay = url; feedback = "已规范化：$url"
                    } else {
                        feedback = "解析失败：${err ?: "未知"}"
                    }
                }) { Text("规范化") }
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
                onShare(vm.shareQr(role))
            }
        }

        SectionTitle("最近连接")
        val recents = vm.recent()
        if (recents.isEmpty()) {
            Text("暂无记录", color = Color(0xFF8B93A7), fontSize = 12.sp)
        } else {
            LazyColumn {
                items(recents) { c ->
                    Card {
                        Text("${c.relay}", color = Color.White, fontSize = 13.sp)
                        Text("房间 ${c.room} · 角色 ${c.role}", color = Color(0xFF8B93A7), fontSize = 12.sp)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            TextButton(onClick = {
                                vm.applyConnectInfo(ConnectInfo(relay = c.relay, room = c.room, role = c.role, token = c.token, roomId = c.roomId))
                                vm.connect()
                            }) { Text("使用") }
                            TextButton(onClick = { vm.removeRecent(c); refresh() }) { Text("删除") }
                        }
                    }
                }
            }
        }
    }
}
