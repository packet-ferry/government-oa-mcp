#!/usr/bin/env bash
# 将 Open Notebook (lfnovo/open_notebook:v1-latest) 与 SurrealDB (surrealdb/surrealdb:v2)
# 的 ARM64 镜像从 macOS 离线导入到 oa-linux，并完成初始化启动。
#
# 前置条件：
#   1. 在 Parallels 中已将 oa-linux 内存扩容至 >= 4 GB
#   2. macOS 本机已启动 Docker Desktop（或 OrbStack/Colima）
#
# 用法：
#   bash scripts/deploy-open-notebook-offline.sh [oa@10.37.129.4]
set -euo pipefail

REMOTE="${1:-oa@10.37.129.4}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
SSH_OPTS=(-i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=10)
SURREAL_IMG="surrealdb/surrealdb:v2"
NOTEBOOK_IMG="lfnovo/open_notebook:v1-latest"

echo "[1/4] 检查 oa-linux 内存与磁盘..."
ssh "${SSH_OPTS[@]}" "$REMOTE" "free -h && df -h /"

echo "[2/4] 在本机拉取 ARM64 镜像：$SURREAL_IMG & $NOTEBOOK_IMG"
docker pull --platform linux/arm64 "$SURREAL_IMG"
docker pull --platform linux/arm64 "$NOTEBOOK_IMG"

echo "[3/4] 离线流式导入镜像到 $REMOTE ..."
docker save "$SURREAL_IMG" "$NOTEBOOK_IMG" | gzip -1 | ssh "${SSH_OPTS[@]}" "$REMOTE" "gunzip | docker load"

echo "[4/4] 在 $REMOTE 初始化持久化目录、.env 密钥并启动服务..."
ssh "${SSH_OPTS[@]}" "$REMOTE" 'bash -s' <<'EOF'
set -euo pipefail
cd ~/oa
mkdir -p docker/data/surrealdb docker/data/open-notebook
if ! grep -q '^OPEN_NOTEBOOK_ENCRYPTION_KEY=' .env 2>/dev/null; then
  echo "OPEN_NOTEBOOK_ENCRYPTION_KEY=$(openssl rand -hex 32)" >> .env
fi
if ! grep -q '^OPEN_NOTEBOOK_PASSWORD=' .env 2>/dev/null; then
  echo "OPEN_NOTEBOOK_PASSWORD=$(openssl rand -hex 16)" >> .env
fi
docker compose up -d surrealdb open-notebook
sleep 5
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'
curl -sf http://127.0.0.1:5055/health || curl -sf http://127.0.0.1:5055/docs >/dev/null
echo "[done] Open Notebook API (127.0.0.1:5055) 与 UI (127.0.0.1:8502) 已就绪。"
EOF
