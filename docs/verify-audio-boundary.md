# 抓包验证：音频没有离开录音设备

## 自动化验证（一键）

```bash
bash scripts/verify-audio-boundary.sh
```

脚本做两件事：

1. 跑 `test/t7-packet.test.mjs`：在「录音端 ↔ 中继」之间插入透明 TCP 代理，把两个方向的
   字节都抓下来，用 WebSocket 帧解析器逐帧检查：
   - 帧类型只允许 `TEXT(0x1)` / `CLOSE(0x8)` / `PING(0x9)` / `PONG(0xA)`，出现 `BINARY(0x2)` 直接失败；
   - 每个文本帧必须是合法 JSON，且只包含协议白名单字段，字段值不许出现超长字符串（base64 音频特征）；
   - 单帧体积必须 < 8KB（连续音频流会表现为大量大帧）。
2. 统计并打印结果，例如：

```
→ 抓包统计: 15 帧, 2426 字节, BINARY 帧 0 个, 消息类型 recorder_state,text_partial,text_final,control_ack,status,control,heartbeat
```

## 手动抓包（真实 Tailscale 环境）

在录音端设备上抓 Tailscale 网卡（macOS/Linux）：

```bash
# 1) 找到 Tailscale 网卡
ip addr show tailscale0        # Linux
ifconfig utun* | grep inet     # macOS

# 2) 抓 10 秒，只抓录音端与中继之间的流量
sudo tcpdump -i tailscale0 -w /tmp/ls.pcap -s0 'host 100.64.0.5 and port 8787'

# 3) 用 Wireshark 打开 /tmp/ls.pcap，右键 → Decode As → WebSocket
#    你应该只看到 opcode=1 (Text) 的帧；若看到 opcode=2 (Binary) 则违反硬约束
```

Android 设备可用 `tcpdump`（需 root）或将中继放在同一台电脑上抓 `tailscale0`。

## 服务端侧硬证据

```bash
curl -s http://127.0.0.1:8787/api/health | jq '.stats'
# {
#   "binaryFrames": 0,     ← 从来没有收到过任何二进制(音频)帧
#   "binaryBytes": 0
# }
```

任何二进制帧一旦到达，`Hub.noteBinaryFrame()` 只会：

```js
this.stats.binaryFrames += 1;
this.stats.binaryBytes += len;
this.audit({ room_id, action: 'binary_frame_dropped', detail: ... });
// 没有转发、没有存储、没有广播
```

## 代码层面的保证

| 位置 | 保证 |
| --- | --- |
| `relay/lib/ws.mjs` | 收到 `opcode === 0x2` 只调用 `onBinary(len)` 回调并丢弃，**函数体内不存在写回客户端的路径** |
| `relay/lib/hub.mjs` | `noteBinaryFrame()` 只更新计数与审计表 |
| `shared/protocol.mjs` | 消息类型与字段里**没有音频**；文本消息必须带 `sessionId/segmentId/seq/timestamp/isFinal` |
| `recorder/engine.sherpa-onnx.mjs` | 没有任何网络调用（`fetch`/`http`/`WebSocket`/`net` 全无） |
| `test/t6-audio-invariant.test.mjs` | 静态扫描中继源码，命中 `multipart/form-data`、`audio/*`、`writeFileSync(*.wav)` 等即失败 |

## 验收对照

| 验收项 | 方法 |
| --- | --- |
| 2. 录音端没有向服务端发送音频 | 本页自动化 + 手动 tcpdump 两重验证 |
| 7. 服务端无音频上传/存储/转发 | `test/t6` 静态扫描 + `/api/health` 的 `binaryFrames` |
| 11. 远程控制过程只有控制消息和文本 | 本页抓包统计里 `control` / `control_ack` 类型均在白名单内 |
