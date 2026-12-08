#!/usr/bin/env bash
# 兼容入口：真正的部署逻辑在 scripts/deploy.mjs（Windows / Linux / macOS 通用）。
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/deploy.mjs "$@"
