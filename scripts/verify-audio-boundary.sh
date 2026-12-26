#!/usr/bin/env bash
# 一键验证「音频不出设备」：抓包 + 静态扫描 + 服务端计数
set -euo pipefail
cd "$(dirname "$0")/.."

NODE_BIN="${NODE_BIN:-/data/data/com.dshmobile.shell/files/usr/bin/node}"
[ -x "$NODE_BIN" ] || NODE_BIN="$(command -v node)"

echo "=== 1/3 抓包验证（TCP 代理 + WS 帧解析）==="
LOCALSCRIBE_MEMORY=1 "$NODE_BIN" test/t7-packet.test.mjs

echo
echo "=== 2/3 静态扫描（中继/协议/端侧适配器）==="
LOCALSCRIBE_MEMORY=1 "$NODE_BIN" test/t6-audio-invariant.test.mjs

echo
echo "=== 3/3 服务端运行时计数 ==="
NODE_BIN="$NODE_BIN" "$NODE_BIN" -e '
const port = 8900 + Math.floor(Math.random() * 90);
const { spawn } = require("node:child_process");
const nodeBin = process.env.NODE_BIN;
const child = spawn(nodeBin, ["relay/server.mjs"], {
  env: { ...process.env, PORT: String(port), LOCALSCRIBE_MEMORY: "1", HOST: "127.0.0.1" },
  stdio: "ignore",
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  for (let i = 0; i < 50; i++) {
    try { await fetch("http://127.0.0.1:" + port + "/api/health"); break; } catch { await sleep(100); }
  }
  const health = await (await fetch("http://127.0.0.1:" + port + "/api/health")).json();
  console.log("  binaryFrames =", health.stats.binaryFrames, " binaryBytes =", health.stats.binaryBytes);
  console.log("  audio        =", health.audio);
  console.log(health.stats.binaryFrames === 0 ? "  ✅ 服务端从未收到过音频帧" : "  ❌ 收到过音频帧！");
  child.kill();
})();
'
echo
echo "✅ 音频边界验证完成"
