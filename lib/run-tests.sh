#!/usr/bin/env bash
# 用环境里的 node 直接跑全部测试（不依赖 npm / node --test）
set -euo pipefail
cd "$(dirname "$0")/.."
export LOCALSCRIBE_MEMORY=1
exec node lib/run-tests.mjs "${1:-}"
