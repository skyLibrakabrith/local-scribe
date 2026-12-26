# 测试说明

## 一键运行

```bash
bash lib/run-tests.sh          # 全部测试
bash lib/run-tests.sh t3       # 只跑文件名含 t3 的
bash scripts/verify-audio-boundary.sh   # 只跑「音频不出设备」相关的验证
```

## 测试清单

| 文件 | 覆盖内容 | 对应验收项 |
| --- | --- | --- |
| `t1-room-http.test.mjs` | 房间创建/查询/轮换码/历史接口/不存在音频上传接口 | 7, 14 |
| `t2-ws-basic.test.mjs` | WS 加入、文本广播、历史补发、录音端离线通知、片段校验拒绝 | 1, 4, 5 |
| `t3-control.test.mjs` | 控制授权、viewer 不能控制、错误令牌、状态冲突、无响应超时、录音端离线、本地拒绝 | 8, 9, 10, 12 |
| `t4-rerecord.test.mjs` | 端到端续录语义：暂停/继续 seq 连续；结束后续录新 segmentId、同 sessionId、历史不覆盖；多查看端顺序一致 | 10, 14 |
| `t5-reconnect.test.mjs` | 查看端断线补发、录音端重连上报状态、多查看端一致 | 4, 13, 14 |
| `t6-audio-invariant.test.mjs` | 中继源码无音频逻辑；二进制帧被丢弃不转发；协议无音频字段；端侧适配器无网络调用 | 2, 7, 11 |
| `t7-packet.test.mjs` | TCP 代理抓包：帧类型/帧内容/帧体积三重校验，确认链路里只有文本与控制消息 | 2, 11 |
| `t8-viewer-store.test.mjs` | 查看端文本流水线：乱序排序、重复 seq 覆盖、续录分段、导出内容、脏数据不崩溃 | 1, 10, 14 |

## 说明：为什么既有 `*.test.mjs` 又有 `*.shim.mjs`

- `*.test.mjs` 用标准的 `node:test`，在有完整 Node 的环境里可以直接
  `node test/t3-control.test.mjs` 或 `node --test` 运行。
- `*.shim.mjs` 是把第一行的 `node:test` 换成 `lib/run-tests-shim.mjs` 的副本，
  供没有 `node --test` 的受限环境（如手机 Termux）使用；两者逻辑完全一致，
  修改测试时请改 `*.test.mjs` 后重新生成副本：

```bash
for t in test/t*.test.mjs; do
  sed -e "s#^import test from 'node:test';#import { test } from '../lib/run-tests-shim.mjs';#" \
      "$t" > "${t%.test.mjs}.shim.mjs"
done
```
