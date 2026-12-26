# LocalScribe — 本地实时转写 · Tailscale 内文本同步 · 远程控制与续录

> **一条铁律**：音频只在录音设备本地处理。Tailscale 私有网络里只流转
> **识别后的文本、控制消息、会话状态和心跳**。中继服务里没有任何音频接口，
> 收到二进制帧会直接丢弃并计数告警。

![架构图](docs/architecture.svg)

---

## 目录

1. [需求理解与关键假设](#1-需求理解与关键假设)
2. [架构与数据流](#2-架构与数据流)
3. [技术选型与理由](#3-技术选型与理由)
4. [项目结构](#4-项目结构)
5. [快速开始（5 分钟）](#5-快速开始5-分钟)
6. [部署到 Tailscale](#6-部署到-tailscale)
7. [协议](#7-协议)
8. [端侧 ASR 接入](#8-端侧-asr-接入)
9. [测试与验收清单](#9-测试与验收清单)
10. [隐私与安全说明](#10-隐私与安全说明)
11. [分阶段实施计划](#11-分阶段实施计划)
12. [已知限制与后续](#12-已知限制与后续)

---

## 1. 需求理解与关键假设

**目标**：一台设备（录音端）本地录音 + 本地 ASR 实时出文字；其他设备通过 Tailscale
私有网络实时看到文本，并可由**授权设备**远程开始 / 暂停 / 继续 / 结束 / 续录录音。

**关键假设**（信息不足时按最小可行方案选定）：

| 假设 | 取值 | 理由 |
| --- | --- | --- |
| 房间数量 | 单房间（可扩展多房间） | MVP 只保证一个房间跑通全流程 |
| 角色 | 1 recorder + 1 controller + 多 viewer | 用户明确的最小场景 |
| 传输 | WebSocket（文本 JSON 帧） | 控制需要双向实时，SSE 只能下行 |
| 中继部署 | Node.js 20+，**零第三方依赖** | 手机/容器上不需要 npm 也能跑 |
| 存储 | node:sqlite（缺省回退内存） | 只存文本与审计，不存音频 |
| 录音端 MVP | 浏览器端（Web Speech / mock）先跑通协议 | 端侧 sherpa-onnx 需模型与原生依赖 |
| 鉴权 | 房间码（可读）+ controllerToken（控制）+ Tailscale ACL（网络层） | 符合"默认私网"前提 |
| 控制确认 | 控制端按钮二次确认；录音端可配置"需本地确认" | 防误触，默认关闭本地弹窗以便自动化 |

**硬约束的落地方式**（每条都有代码/测试对应）：

- 音频不上传：协议层无音频类型；WS BINARY 帧被丢弃（`relay/lib/ws.mjs`）。
- 查看端不接触音频：中继从不向任何连接发送二进制帧，也无音频存储（`test/t6`）。
- 远程控制只传控制消息：`control_*` / `control_ack` 字段固定（`shared/protocol.mjs`）。
- 日志不记录音频：审计只写控制指令、状态变化、二进制帧计数（`Hub.audit`）。
- 移动端浏览器录音用 HTTPS：由 `tailscale serve` 提供私有 HTTPS（见部署章节）。

---

## 2. 架构与数据流

```
┌──────────────────────── 录音端设备（手机/电脑）──────────────────────┐
│  麦克风 ──(本机内存 PCM)──▶ VAD ──▶ 本地 ASR(sherpa-onnx) ──▶ 文本片段 │
│                                  ▲                        │        │
│                             本地状态机 idle/recording/paused/stopped│
└──────────────────────────────────┼────────────────────────┼────────┘
                                   │ control 指令(WS 文本)   │ text_partial/text_final
                                   │                        ▼
                          ┌────────┴─────────────────────────────────┐
                          │   中继服务 relay (Node, 零依赖)           │
                          │  房间/令牌/状态机/广播/历史SQLite/审计     │
                          │  ✕ 无音频接口  ✕ 无音频存储  ✕ 无音频转发  │
                          └───────┬───────────────────────┬──────────┘
                                  │ history_sync/text     │ status/control_ack
                        ┌─────────▼────────┐   ┌──────────▼─────────┐
                        │ 查看端 viewer ×N │   │ 控制端 controller   │
                        │ 只读文本流        │   │ 开始/暂停/继续/结束 │
                        └──────────────────┘   └────────────────────┘
                           全部经 Tailscale（100.x / MagicDNS）私有网络
```

**数据流三段式**

1. **本机段**：音频 → VAD → 端侧 ASR → 文本片段
   `{sessionId, segmentId, seq, text, timestamp, isFinal}`。此段不出设备。
2. **传输段**：录音端 → WS → 中继 → 所有 viewer/controller。只有 JSON 文本帧。
3. **控制段**：controller → WS → 中继校验令牌/状态机 → 转发给 recorder →
   recorder 本地执行 → `control_ack{accepted, reason, recorderState, sessionId, segmentId}`。

**续录语义**（`stopped -> recording`）

- 同一 `sessionId` 下新建 `segmentId`；
- `seq` 在同一会话内**只增不减**（查看端按 seq 排序，多端顺序一致）；
- 历史文本追加，不覆盖、不删除；
- 远程"结束"只停止采集与 ASR，文本历史保留并可导出。

---

## 3. 技术选型与理由

| 组件 | 选型 | 理由 |
| --- | --- | --- |
| 中继服务 | **Node.js 原生 `http` + 手写 RFC6455** | 目标环境可能没有 npm / 无法访问 registry；零依赖可直接 `node relay/server.mjs`。手写 WS 还能精确控制"收到二进制帧即丢弃"这一硬约束 |
| 存储 | `node:sqlite`（Node ≥22.5），失败回退内存 | 单文件、无需安装；只建 4 张表（rooms/sessions/fragments/audit），**没有音频表** |
| 文本传输 | WebSocket JSON 文本帧 | 需要双向；SSE 只能下行，控制指令还得另开通道 |
| 查看端/控制端 | 原生 ES Module + 无框架前端 | 无构建步骤，`tailscale serve` 开箱即用；PWA manifest 可安装 |
| 端侧 ASR | **sherpa-onnx + SenseVoice-Small**（默认），备选 Paraformer / Zipformer | SenseVoice 中英粤日韩单模型、自带标点与逆文本规整、内存友好；Paraformer 中文更准；Zipformer 体积最小适合低端机。三者的配置在 `recorder/engine.sherpa-onnx.mjs` 里已给出 |
| 浏览器端录音 | Web Speech API（本地授权）+ mock-asr（联调） | 零安装跑通协议；真正离线请用 sherpa-onnx（见 `apps/android`） |
| 网络 | Tailscale + `tailscale serve` HTTPS | 无公网暴露、免证书管理；移动端浏览器录音必须 HTTPS |
| 房间码 | 6 位大写字母数字（排除易混淆字符） | 100.x 内网里便于口头/扫码传播；可轮换 |

**端侧 ASR 具体方案对比**

| 方案 | 体积 | 延迟 | 备注 |
| --- | --- | --- | --- |
| SenseVoice-Small（sherpa-onnx） | ~250MB（可量化到 ~100MB） | 离线整句 0.3~0.8s | **默认**；多语言 + 标点 + ITN |
| Paraformer-zh（sherpa-onnx） | ~230MB | 流式可 <0.5s | 纯中文场景准确率更高 |
| Zipformer 中英 | ~100MB | <0.5s | 低端机/省电 |
| 量化 Fun-ASR-Nano | ~50MB 起 | 视量化 | 备选，生态成熟度低 |
| 云端流式 ASR | 0 | 受网络影响 | **仅用户显式开启**，开启时必须提示"音频将离开设备" |

---

## 4. 项目结构

```
local-scribe/
├── README.md                      本文件
├── package.json                   脚本与可选依赖（核心零依赖）
├── shared/
│   ├── protocol.mjs               消息类型、字段校验（协议里没有音频）
│   └── mock-asr.mjs               模拟 ASR（只产文本，供联调/测试）
├── relay/
│   ├── server.mjs                 HTTP + WS 入口（无音频接口）
│   ├── lib/ws.mjs                 零依赖 WebSocket；BINARY 帧直接丢弃
│   ├── lib/hub.mjs                房间/连接/控制/广播/历史/审计
│   ├── lib/store.mjs              文本与审计存储（无音频表）
│   ├── lib/http.mjs               静态文件与 JSON 工具
│   └── public/
│       ├── index.html             查看端（只读文本流）
│       ├── controller.html        控制端（远程控制 + 二次确认）
│       ├── recorder.html          录音端（浏览器本地 ASR + 状态机）
│       ├── app.js                 WS 客户端 / 文本流水线 / 导出
│       └── style.css
├── recorder/
│   ├── recorder-client.mjs        录音端客户端（状态机 + 控制回执）
│   ├── engine.sherpa-onnx.mjs     端侧 ASR 适配器（无网络调用）
│   └── engine.md                  模型下载 / 延迟优化 / 数据面核对
├── apps/android/README.md         Kotlin + JNI 端侧接入示例（AudioRecord + 前台服务）
├── bin/localscribe.mjs            CLI：建房间 / 模拟录音端 / 历史 / 自检
├── test/                          自动化测试（25 项，见第 9 节）
├── scripts/verify-audio-boundary.sh   一键验证音频边界
├── docs/
│   ├── architecture.svg           架构图（本 README 顶部引用）
│   └── verify-audio-boundary.md   抓包验证与硬约束证据
└── data/                          SQLite 文件（运行时生成，不进版本库）
```

---

## 5. 快速开始（5 分钟）

环境：**Node.js 20+**（推荐 22.5+ 以获得内置 SQLite）。不需要 npm install。

```bash
# 1) 启动中继（默认 0.0.0.0:8787）
node relay/server.mjs

# 2) 创建房间（新终端）
node bin/localscribe.mjs room
#   roomId / roomCode / controllerToken / 三种页面地址会打印出来

# 3) 录音端：浏览器打开打印出来的 recorder 地址（选 mock-asr 或 Web Speech），点"加入房间"→"开始"
# 4) 查看端：另一台设备打开 viewer 地址（同 roomCode）
# 5) 控制端：打开 controller 地址，填入 controllerToken → 开始/暂停/继续/结束/续录
```

没装浏览器也能验证：

```bash
node bin/localscribe.mjs selftest     # 一键起服务→录音端→出文本→检查音频帧计数=0
bash lib/run-tests.sh                 # 跑全部 25 项自动化测试
bash scripts/verify-audio-boundary.sh # 抓包 + 静态扫描 + 服务端计数
```

环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口 |
| `HOST` | `0.0.0.0` | 建议在 Tailscale 场景写 `100.x.x.x` 或 `127.0.0.1` |
| `LOCALSCRIBE_DB` | `data/localscribe.db` | SQLite 路径 |
| `LOCALSCRIBE_MEMORY` | `0` | `1` = 强制内存存储（测试用） |
| `CONTROL_ACK_TIMEOUT_MS` | `5000` | 等待录音端回执的超时 |
| `HEARTBEAT_MS` | `15000` | 心跳间隔 |
| `HISTORY_LIMIT` | `500` | 断线补发/历史最近条数 |
| `ROOM_TTL_MS` | `86400000` | 房间过期时间 |

---

## 6. 部署到 Tailscale

目标：中继只监听 Tailscale 网卡，对外通过 `tailscale serve` 提供 HTTPS
（手机浏览器录音必须 HTTPS）。

```bash
# 1) 找到本机 Tailscale IP
tailscale ip -4          # 例如 100.64.0.5

# 2) 中继只监听 Tailscale 网卡（不要把 8787 暴露到公网）
HOST=100.64.0.5 PORT=8787 node relay/server.mjs

# 3) 用 tailscale serve 暴露为私有 HTTPS（证书由 Tailscale 自动签发）
tailscale serve --bg 8787
#   之后 https://<machine-name>.<tailnet>.ts.net/ 即指向中继
#   查看端  : https://<host>/?room=<roomCode>&role=viewer
#   控制端  : https://<host>/?room=<roomCode>&role=controller
#   录音端  : https://<host>/?room=<roomCode>&role=recorder   ← 浏览器录音需要 HTTPS

# 4) 可选：用 ACL 限定只有特定设备能访问该端口
#    tailscale.com/admin → Access controls：
#    { "acls": [
#        { "action": "accept",
#          "src": ["tag:recorder","tag:controller","tag:viewer"],
#          "dst": ["tag:relay:8787"] }
#      ],
#      "tagOwners": { "tag:relay": ["autogroup:admin"] } }
```

**常驻运行**（systemd 示例）：

```ini
# /etc/systemd/system/localscribe.service
[Unit]
Description=LocalScribe relay
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
WorkingDirectory=/opt/local-scribe
Environment=HOST=100.64.0.5
Environment=PORT=8787
ExecStart=/usr/bin/node relay/server.mjs
Restart=always

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now localscribe
curl -s http://100.64.0.5:8787/api/health
```

Android/Termux 上：

```bash
pkg install nodejs
node relay/server.mjs &          # 或 termux-services 常驻
# 手机浏览器打开 https://<host>/... ，用 tailscale serve 或局域网 HTTPS 才可录音
```

---

## 7. 协议

### HTTP 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查，含 `stats.binaryFrames`（必须为 0） |
| POST | `/api/rooms` | 创建房间 → `{roomId, roomCode, controllerToken}` |
| GET | `/api/rooms/:id` | 房间信息与当前状态 |
| GET | `/api/rooms/:id/history?sessionId=&limit=` | 文本历史（按写入顺序） |
| GET | `/api/rooms/:id/export?format=md\|txt` | 导出 Markdown / TXT |
| POST | `/api/rooms/:id/rotate-code` | 轮换房间码（需 `controllerToken`） |
| GET | `/api/connections` | 诊断：各房间连接数与状态 |

> **不存在**任何音频上传 / 存储 / 转发接口（`test/t1` 断言 `/api/upload`、`/api/audio` 返回 404）。

### WebSocket

`WS /ws?room=<roomId>&role=recorder|controller|viewer[&device=...]`

**客户端 → 服务端**

| 类型 | 必填字段 |
| --- | --- |
| `text_partial` / `text_final` | `sessionId, segmentId, seq, text, timestamp, isFinal[, speaker]` |
| `recorder_state` | `recorderState, sessionId, segmentId, lastSeq, timestamp[, asrEngine]` |
| `status` | `recorderOnline, recorderState, asrEngine, lastUpdate` |
| `control_start` | `controlId, roomId, role, token, timestamp[, sessionId, requestedBy]` |
| `control_pause` / `control_resume` / `control_stop` | `controlId, roomId, sessionId, role, token, timestamp` |
| `control_ack` | `controlId, accepted, reason, recorderState, sessionId, segmentId` |
| `heartbeat` / `history_request` / `hello` | — |

**服务端 → 客户端**

| 类型 | 说明 |
| --- | --- |
| `welcome` | 加入成功，返回 `protocolVersion / roomId / roomCode / role` |
| `history_sync` | `{sessionId, fromSeq, total, fragments[]}` 断线补发/首次进入 |
| `control` | 转发给 recorder：`{controlId, action, sessionId, requestedBy, timestamp}` |
| `control_ack` | 回执：`{controlId, accepted, reason, recorderState, sessionId, segmentId}` |
| `status` | `{recorderOnline, recorderState, sessionId, segmentId, lastSeq, asrEngine, textFragments, lastUpdate}` |
| `heartbeat` | 服务端心跳（含 viewer/controller 计数） |
| `error` | `{code, message[, reason]}` |

**拒绝原因 `reason` 取值**

| reason | 含义 |
| --- | --- |
| `controller_unauthorized` | 令牌错误，或角色不是 controller |
| `recorder_state_conflict` | 当前状态不允许该动作（如 paused 时再 pause） |
| `recorder_offline` | 录音端不在线 |
| `recorder_no_response` | 录音端超时未回执（控制端会看到"录音端未响应"） |
| `rejected_by_recorder` | 录音端本地拒绝（用户点了取消） |
| `invalid_message:*` | 字段缺失/类型错误 |

**状态机**

```
idle ──start──▶ recording ──pause──▶ paused ──resume──▶ recording ──stop──▶ stopped
                   ▲                                              │
                   └────────────── start（续录，新建 segmentId）◀──┘
任意状态 ──▶ error（恢复后必须上报 recorder_state）
```

---

## 8. 端侧 ASR 接入

- **浏览器（MVP）**：`recorder.html` 内置 mock-asr（联调）与 Web Speech API（浏览器本地授权）。
  Web Speech 需 HTTPS（`tailscale serve` 已提供）。
- **Node / 桌面**：`recorder/engine.sherpa-onnx.mjs`
  ```js
  import { createSherpaOnnxEngine } from './recorder/engine.sherpa-onnx.mjs';
  const engine = createSherpaOnnxEngine({
    modelDir: './models/sense-voice',      // 含 model.onnx + tokens.txt
    modelType: 'sense-voice', language: 'zh',
    onFragment: ({ text, isFinal }) => {/* 文本片段 */},
  });
  await engine.start();
  engine.feed(float32Samples);              // 音频只在本机内存
  ```
- **Android**：`apps/android/README.md`（Kotlin + JNI + AudioRecord + 前台服务 + 续录状态机）。
- 模型下载、VAD、延迟优化、数据面核对表：`recorder/engine.md`。

> 云端 ASR 只能由用户显式开启，开启时必须提示"音频将离开设备"；本仓库默认路径不包含任何云端 ASR。

---

## 9. 测试与验收清单

```bash
bash lib/run-tests.sh                    # 25 项自动化测试，全绿
bash scripts/verify-audio-boundary.sh    # 音频边界专项验证
node bin/localscribe.mjs selftest        # 端到端冒烟
```

**当前结果（本机实测）**

```
✔ t1-room-http.test.mjs  (3 passed)
✔ t2-ws-basic.test.mjs   (3 passed)
✔ t3-control.test.mjs    (7 passed)
✔ t4-rerecord.test.mjs   (1 passed)
✔ t5-reconnect.test.mjs  (3 passed)
✔ t6-audio-invariant.test.mjs (4 passed)
✔ t7-packet.test.mjs     (1 passed)
✔ t8-viewer-store.test.mjs (3 passed)
✔ t8-viewer-store.test.mjs (3 passed)
合计: 25 passed, 0 failed, 8 个测试文件
抓包统计: 15 帧, 2426 字节, BINARY 帧 0 个
```

**验收标准对照**

| # | 验收项 | 状态 | 验证方式 |
| --- | --- | --- | --- |
| 1 | 本地实时出文字，延迟 <1s | ✅ | mock/Web Speech 250~300ms 出片段；sherpa-onnx 见 `recorder/engine.md` |
| 2 | 抓包：录音端未发送音频 | ✅ | `test/t7`（TCP 代理抓包）+ `scripts/verify-audio-boundary.sh` + `docs/verify-audio-boundary.md` |
| 3 | 另一设备经 Tailscale 看到实时文本 | ✅ | 查看端页面 + `test/t2` |
| 4 | 断开重连能补发最近文本 | ✅ | `test/t5`（`history_sync`） |
| 5 | 多查看端文本一致 | ✅ | `test/t5`（3 个 viewer 逐字节比对） |
| 6 | 手机浏览器录音用 HTTPS | ✅ | `tailscale serve --bg 8787`（见第 6 节） |
| 7 | 服务端无音频上传/存储/转发 | ✅ | `test/t6` 静态扫描 + `/api/health` 的 `binaryFrames` |
| 8 | 控制端"开始"→ 本地采集 + 查看端见文本 | ✅ | `test/t3`、`test/t4` |
| 9 | "暂停"保留文本，"继续"seq 连续 | ✅ | `test/t4` |
| 10 | "结束"后"续录"：同 sessionId、新 segmentId、不覆盖 | ✅ | `test/t4` |
| 11 | 抓包：控制过程中只有控制消息与文本 | ✅ | `test/t7` 消息类型白名单 |
| 12 | viewer 无法控制；未授权 controller 被拒 | ✅ | `test/t3`（`controller_unauthorized`） |
| 13 | 录音端重连后状态与最近文本恢复 | ✅ | `test/t5`（`recorder_state` 上报） |
| 14 | 多查看端续录后顺序一致 | ✅ | `test/t4`（两 viewer final 序列完全相同） |
| 15 | 锁屏/切后台恢复能续同一会话或明确提示 | ⚠️ 部分 | 浏览器端已有重连与同会话续接；Android 需前台服务（`apps/android/README.md`） |
| 16 | 完整 README | ✅ | 本文件 + `docs/` + `apps/android/README.md` |

---

## 10. 隐私与安全说明

**隐私边界**

- 音频（PCM / 音频文件 / 音频流）**只在录音设备本地内存**，不写盘、不上传、不经过中继。
- 中继只保存：房间元数据、会话元数据、**文本片段**、控制与状态审计日志。
- 查看端**无法**获取音频：中继从不向任何连接发送二进制帧；页面也没有任何音频下载入口。
- 日志只记录控制指令与状态变化（`audit` 表 `action` 字段），**不记录文本内容**与音频。
- 默认本地 ASR；云端 ASR 需用户显式开启，并提示"音频将离开设备"。

**安全措施**

| 项 | 做法 |
| --- | --- |
| 网络隔离 | 中继只监听 Tailscale 网卡（`HOST=100.x.x.x`），公网不可达；`tailscale serve` 提供 HTTPS |
| 控制鉴权 | 每个控制指令必须带 `controlId/roomId/role/token/timestamp`，令牌用**时间恒定比较**校验 |
| 角色隔离 | 非 recorder 发文本 → 拒绝；非 controller 发控制 → `controller_unauthorized` |
| 防误触 | 控制端按钮二次确认；录音端可开启"远程控制需本地确认" |
| 房间码 | 可轮换（`POST /api/rooms/:id/rotate-code`，需令牌），旧码立即失效 |
| 输入校验 | 单帧上限 512KB、消息上限 512KB、文本上限 64KB、字段类型逐项校验 |
| 超时保护 | 控制指令 5s 无回执 → `recorder_no_response`（控制端显示"录音端未响应"） |
| 审计 | 控制转发/接受/拒绝、录音端连接/断开、二进制帧丢弃全部落 `audit` 表 |

**威胁模型提示**

- 房间码是"可读凭据"：拿到房间码即可**查看**文本。不要在公共频道广播可见文本的房间码。
- `controllerToken` 等同控制权：只发给授权设备，不要写进 URL 分享给第三方。
- 中继本身是可信组件（能看到文本）；若要更强隔离，可把中继放在你完全控制的 Tailscale 节点。
- 同一 Tailscale 账户内设备互相可见——ACL 可进一步收紧到"只有 relay 端口可达"。

---

## 11. 分阶段实施计划

**MVP（已完成 ✅）**

- 单房间、1 recorder + 1 controller + N viewer；
- WebSocket 控制消息与文本广播；
- 本地 ASR（mock + Web Speech 跑通协议；sherpa-onnx 适配器就绪）；
- 中继只转发文本与控制，BINARY 帧丢弃并计数；
- `tailscale serve` 提供 HTTPS 页面；
- 自动化测试 25 项 + 抓包验证脚本。

**可用版（下一步）**

- Android 原生录音端（Kotlin + sherpa-onnx + 前台服务，见 `apps/android/README.md`）；
- 房间码轮换的 UI 入口、二维码加入（查看端扫码）；
- 说话人分离（sherpa-onnx 内置 speaker embedding）、标点/热词配置项；
- 会话列表页、历史会话切换与检索；
- 端侧 VAD（silero）与 0.3s 流式识别，把延迟压到 0.5s 内。

**增强版**

- 多房间 + 每房间多个 recorder；
- 云端 ASR 可选模式（显式开关 + 明显提示 + 与本地模式互斥）；
- 关键词高亮、摘要、导出 Word/字幕（SRT）；
- 端到端加密（房间密钥派生，中继只存密文）；
- 录音端"本地确认"交互（推送 + 通知栏确认）；
- 多端冲突消解与离线队列（弱网下先本地缓存文本，恢复后按 seq 补发）。

---

## 12. 已知限制与后续

- **浏览器端本地 ASR**：Web Speech 的识别模型由浏览器/系统提供，严格离线的浏览器
  识别需要原生端（sherpa-onnx）；本仓库的 sherpa 适配器需 `sherpa-onnx-node` + 模型文件。
- **Android 后台**：锁屏/切后台受厂商 ROM 限制，必须前台服务 + 常驻通知；
  恢复后靠 `recorder_state` 上报续接同一会话（见 `apps/android/README.md`）。
- **测试环境差异**：部分受限环境没有 `node --test`，`lib/run-tests.mjs` 会用垫片
  （`lib/run-tests-shim.mjs`）执行等价逻辑；标准 Node 环境请直接用 `node test/*.test.mjs`。
- **SQLite**：Node < 22.5 会自动退化为内存存储（重启丢失历史），生产请用 Node 22.5+。

---

## 13. Android 三合一 APK

同一个 APK 里集成 **录音端 / 控制端 / 查看端** 三种角色（底部导航可切换），
端侧 ASR 使用 sherpa-onnx，**模型不随 APK 分发，必须在 App 内手动点击下载**。

### 13.1 下载与安装

- GitHub Release 页面下载：`localscribe-0.1.0-debug.apk`（可直接安装）
  - <https://github.com/skyLibrakabrith/local-scribe/releases/tag/v0.1.0>
- 或从 Actions 的 artifact 下载：`localscribe-debug-apk`
- 安装：允许「安装未知来源应用」→ 打开 App

> `app-release-unsigned.apk` 仅用于自行签名的场景；未签名无法直接安装。

### 13.2 界面（五个页签）

| 页签 | 用途 |
| --- | --- |
| 连接 | 粘贴 `100.x.x.x:8787` 或 `ws://`/`wss://` 地址、扫码、测试连接、创建房间、最近连接、生成分享二维码 |
| 录音 | 模型状态、开始/结束录音、实时文本、会话与片段 ID、连接状态、ASR 引擎状态 |
| 查看 | 只读文本流、自动滚动开关、复制/导出、片段计数与最后更新 |
| 控制 | 只有「开始」和「结束」两个按钮；`stopped` 时显示「续录/开始」；二次确认；等待 controlAck，超时提示「录音端未响应」 |
| 模型 | 模型列表、手动下载、进度/大小/校验、失败重试、删除、下载源配置 |

### 13.3 连接方式（只有粘贴 + 扫码）

支持的粘贴格式（`RelayAddress.normalizeOrError`）：

| 输入 | 规范化结果 |
| --- | --- |
| `100.101.17.91:8787` | `ws://100.101.17.91:8787` |
| `http://100.101.17.91:8787` | `ws://100.101.17.91:8787` |
| `https://host.ts.net` | `wss://host.ts.net`（补 443） |
| `ws://...` / `wss://...` | 原样保留 |
| 其他主机 + `ws://` | **拒绝**（明文仅允许 Tailscale 100.64.0.0/10 与本机） |

二维码内容（两种形式，App 都能扫）：

```json
{"v":1,"relay":"ws://100.101.17.91:8787","room":"EANK9V","role":"viewer","token":null,"roomId":"rm_..."}
```

```
tsync://connect?relay=ws%3A%2F%2F100.101.17.91%3A8787&room=EANK9V&role=viewer
```

服务端也能生成：

```bash
curl "http://100.101.17.91:8787/api/rooms/<roomId>/qrcode?role=viewer"
curl "http://100.101.17.91:8787/api/rooms/<roomId>/qrcode?role=controller&token=1"
```

### 13.4 模型手动下载

- APK **不含**任何 `.onnx` / `tokens.txt`。
- 模型页列出：SenseVoice-Small（推荐）、Paraformer 中文小型；每个都要单独点「下载模型」。
- 下载的是 **tar.bz2 整包**（sherpa-onnx 的 `asr-models` GitHub release 资产），下载到 App 私有目录后在本地解压出 `model.int8.onnx` + `tokens.txt`，原始压缩包随即删除。
- 显示进度、已下载/总大小、速度；下载中断会删除半截文件并提示重试。
- 未下载或校验未通过时，录音页的「开始录音」按钮禁用。
- 下载源可改，默认 `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models`
  （可切到 GitHub 镜像代理，例如 `https://ghproxy.net/https://github.com/...`）。

当前模型清单：

| 模型 | 压缩包 | 解压产物 |
| --- | --- | --- |
| SenseVoice-Small int8（推荐） | `sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2`（~155MB） | `model.int8.onnx` + `tokens.txt` |
| Paraformer 中文小型 | `sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2`（~74MB） | `model.int8.onnx` + `tokens.txt` |

> 注意：模型**不在** HuggingFace 的 `resolve/main` 直链里（部分网络下会 404），
> 也不在 GitHub 的 `release/download` 单文件路径里；sherpa-onnx 把模型统一打包成
> tar.bz2 放在 `asr-models` 标签下。App 的做法就是下整包 + 本地解压。
- 可删除已下载模型；删除后录音再次禁用。

### 13.5 远程控制语义（只有开始/结束）

```
idle --start--> recording --stop--> stopped
stopped --start--> recording   （续录：sessionId 不变，segmentId 新建，seq 递增，文本追加）
任意 --> error
```

- 控制指令字段：`controlId, roomId, role, token, timestamp[, sessionId]`
- 录音端回执：`control_ack { accepted, reason, recorderState, sessionId, segmentId }`
- 拒绝原因：`controller_unauthorized` / `recorder_state_conflict` / `recorder_offline` / `recorder_no_response` / `rejected_by_recorder`
- 没有 `paused` 状态，也不提供暂停/继续控制（服务端 `CHECK` 与状态机已移除）

### 13.6 构建（GitHub Actions）

`.github/workflows/build-apk.yml`：

- 触发：`push`、`pull_request`、`workflow_dispatch`
- 步骤：checkout → JDK 17 → setup-gradle 8.11.1 → 下载 sherpa-onnx AAR（56MB，不入库）→ `gradle assembleDebug` → 校验 APK **不含模型文件** → 上传 artifact
- 可选 Release job：配置 Secrets `LOCALSCRIBE_KEYSTORE / _PASSWORD / _ALIAS / _PASSWORD` 后自动签名

本地构建（需要 Android SDK + JDK 17）：

```bash
cd android
./gradlew assembleDebug      # 或 gradle assembleDebug
```

### 13.7 隐私与权限

- 权限：`RECORD_AUDIO`、`INTERNET`、`CAMERA`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_MICROPHONE`、`POST_NOTIFICATIONS`。
- 明文网络：`network_security_config.xml` 允许明文，但 `RelayAddress` 在运行时强制「明文仅限 Tailscale 100.64.0.0/10 与本机」；其它地址必须 `wss://`。
- 录音在 `RecorderService`（前台服务 + 常驻通知）里完成；音频只在 `AudioRecord → FloatArray → LocalAsr` 内存中流转。
- `WsClient` 只有 `send(String)` 文本帧路径，没有发送字节/音频的代码。
- 远程控制默认需要本地确认（连接页可关掉，或设置 `allowRemoteControl`）。
