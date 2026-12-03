#!/usr/bin/env bash
#
# 从本地（Windows / macOS / Linux）推送到 Linux 服务器并部署
# ---------------------------------------------------------------
# 用法：
#   bash deploy/push.sh root@203.0.113.10 /opt/face-clockin
#
# 说明：不依赖 rsync，用 tar over ssh，本机装了 Git Bash 即可。
#
set -euo pipefail

REMOTE="${1:-}"
DEST="${2:-/opt/face-clockin}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ -z "$REMOTE" ]; then
  echo "用法: bash deploy/push.sh <用户@服务器> [目标目录]"
  echo "例如: bash deploy/push.sh root@203.0.113.10 /opt/face-clockin"
  exit 1
fi

echo "→ 打包并推送到 $REMOTE:$DEST"
tar czf - -C "$SCRIPT_DIR" \
  --exclude=node_modules \
  --exclude=data \
  --exclude=certs \
  --exclude=.git \
  --exclude='*.log' \
  . | ssh "$REMOTE" "mkdir -p '$DEST' && tar xzf - -C '$DEST'"

echo "→ 在服务器上执行安装脚本"
ssh "$REMOTE" "cd '$DEST' && chmod +x deploy/install.sh && bash deploy/install.sh"

echo "→ 完成"
