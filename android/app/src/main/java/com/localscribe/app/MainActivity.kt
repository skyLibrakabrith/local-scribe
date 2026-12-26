package com.localscribe.app

import android.graphics.Bitmap
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.Color
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.lifecycle.viewmodel.compose.viewModel
import com.localscribe.app.net.ConnectQr
import com.localscribe.app.qr.QrScannerPane
import com.localscribe.app.qr.QrUtil
import com.localscribe.app.ui.Accent
import com.localscribe.app.ui.ConnectScreen
import com.localscribe.app.ui.ControlScreen
import com.localscribe.app.ui.LocalScribeTheme
import com.localscribe.app.ui.ModelsScreen
import com.localscribe.app.ui.RecorderScreen
import com.localscribe.app.ui.ViewerScreen

/**
 * 三合一入口：同一个 APK 里可以切换 recorder / controller / viewer 三种角色。
 */
@OptIn(ExperimentalMaterial3Api::class)
class MainActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            LocalScribeTheme {
                val vm: AppViewModel = viewModel()
                AppRoot(vm)
            }
        }
    }
}

private enum class Tab(val label: String) {
    CONNECT("连接"),
    RECORD("录音"),
    VIEW("查看"),
    CONTROL("控制"),
    MODELS("模型"),
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AppRoot(vm: AppViewModel) {
    var tab by remember { mutableStateOf(Tab.CONNECT) }
    var showScanner by remember { mutableStateOf(false) }
    var shareQr by remember { mutableStateOf<String?>(null) }

    val clipboard = LocalClipboardManager.current

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("LocalScribe", fontSize = 18.sp) },
                actions = {
                    val s: com.localscribe.app.AppState = vm.state.collectAsState().value
                    val models: List<com.localscribe.app.asr.ModelState> by vm.modelStates.collectAsState()
                    val ready = models.any { it.status == com.localscribe.app.asr.ModelStatus.READY }
                    TextButton(onClick = { tab = Tab.MODELS }) {
                        Text(
                            if (ready) "模型 ✓" else "模型 !",
                            color = if (ready) Color(0xFF35C759) else Color(0xFFFFB020),
                            fontSize = 12.sp,
                        )
                    }
                    TextButton(onClick = { tab = Tab.CONNECT }) {
                        Text(if (s.connected) "● 已连接" else "○ 未连接", color = Accent, fontSize = 12.sp)
                    }
                },
            )
        },
        bottomBar = {
            NavigationBar {
                Tab.entries.forEach { t ->
                    NavigationBarItem(
                        selected = tab == t,
                        onClick = {
                            tab = t
                            if (t == Tab.RECORD || t == Tab.VIEW || t == Tab.CONTROL) {
                                vm.setRole(
                                    when (t) {
                                        Tab.RECORD -> "recorder"
                                        Tab.CONTROL -> "controller"
                                        else -> "viewer"
                                    }
                                )
                            }
                        },
                        icon = { Text(t.label.take(1)) },
                        label = { Text(t.label) },
                    )
                }
            }
        },
    ) { pad ->
        Box(Modifier.fillMaxSize().padding(pad)) {
            when (tab) {
                Tab.CONNECT -> ConnectScreen(
                    vm = vm,
                    onScan = { showScanner = true },
                    onShare = { shareQr = it },
                )
                Tab.RECORD -> RecorderScreen(
                    vm = vm,
                    onCopy = { clipboard.setText(AnnotatedString(vm.store.plainText())) },
                    onOpenModels = { tab = Tab.MODELS },
                )
                Tab.VIEW -> ViewerScreen(vm = vm, onCopy = {
                    clipboard.setText(AnnotatedString(vm.store.plainText()))
                })
                Tab.CONTROL -> ControlScreen(vm = vm)
                Tab.MODELS -> ModelsScreen(vm = vm)
            }
        }
    }

    /* ---------------- 扫码 ---------------- */
    if (showScanner) {
        Dialog(onDismissRequest = { showScanner = false }) {
            Column(Modifier.fillMaxSize()) {
                Box(Modifier.weight(1f)) {
                    QrScannerPane(onDecoded = { text ->
                        val info = ConnectQr.parse(text)
                        if (info != null) {
                            vm.applyConnectInfo(info)
                        }
                        showScanner = false
                    })
                }
                Row(
                    Modifier.padding(12.dp).fillMaxSize().let { it },
                    horizontalArrangement = Arrangement.Center,
                ) {
                    TextButton(onClick = { showScanner = false }) { Text("取消") }
                }
            }
        }
    }

    /* ---------------- 分享二维码 ---------------- */
    shareQr?.let { content ->
        val bmp: Bitmap? = remember(content) { QrUtil.encode(content, 720) }
        Dialog(onDismissRequest = { shareQr = null }) {
            Column(
                Modifier.padding(16.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text("其他设备扫这个二维码加入", color = androidx.compose.ui.graphics.Color.White)
                bmp?.let {
                    Image(bitmap = it.asImageBitmap(), contentDescription = "qr", modifier = Modifier.padding(8.dp))
                }
                Text(content, color = Accent, fontSize = 10.sp)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onClick = {
                        clipboard.setText(AnnotatedString(content))
                    }) { Text("复制连接串") }
                    TextButton(onClick = { shareQr = null }) { Text("关闭") }
                }
            }
        }
    }
}
