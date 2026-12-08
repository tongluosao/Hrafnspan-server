# 兼容入口：真正的部署逻辑在 scripts/deploy.mjs（Windows / Linux / macOS 通用）。
$ErrorActionPreference = 'Stop'
node (Join-Path $PSScriptRoot 'deploy.mjs')
exit $LASTEXITCODE
