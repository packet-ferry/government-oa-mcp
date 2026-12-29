#!/usr/bin/env bash
# 使用 crane（无需 Mac Docker Desktop、无需 oa-linux sudo）将 Open Notebook 与 SurrealDB
# 的 ARM64 镜像从 Docker Hub 离线导入到 oa-linux 并启动。
#
# 用法：
#   bash scripts/deploy-open-notebook-offline.sh [oa@10.37.129.4]
set -euo pipefail

REMOTE="${1:-oa@10.37.129.4}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
SSH_OPTS=(-i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=10)
SURREAL_IMG="surrealdb/surrealdb:v2"
NOTEBOOK_IMG="lfnovo/open_notebook:v1-latest"

if ! command -v crane >/dev/null 2>&1; then
  echo "请先安装 crane：brew install crane" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
mkdir -p "$TMP_DIR/docker-cfg"
echo '{}' > "$TMP_DIR/docker-cfg/config.json"
export DOCKER_CONFIG="$TMP_DIR/docker-cfg"

echo "[1/4] 检查 oa-linux 内存与磁盘..."
ssh "${SSH_OPTS[@]}" "$REMOTE" "free -h && df -h /"

echo "[2/4] 使用 crane 拉取并导入 ARM64 镜像：$SURREAL_IMG"
crane pull --platform linux/arm64 "$SURREAL_IMG" "$TMP_DIR/surreal.tar"
gzip -1 -c "$TMP_DIR/surreal.tar" | ssh "${SSH_OPTS[@]}" "$REMOTE" "gunzip | docker load"
rm -f "$TMP_DIR/surreal.tar"

echo "[3/4] 使用 crane 拉取并导入 ARM64 镜像：$NOTEBOOK_IMG"
crane pull --platform linux/arm64 "$NOTEBOOK_IMG" "$TMP_DIR/open-notebook.tar"
gzip -1 -c "$TMP_DIR/open-notebook.tar" | ssh "${SSH_OPTS[@]}" "$REMOTE" "gunzip | docker load"
rm -f "$TMP_DIR/open-notebook.tar"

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
sleep 8
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'
free -h
curl -sf http://127.0.0.1:5055/health >/dev/null
echo "[done] Open Notebook API (127.0.0.1:5055) 与 UI (127.0.0.1:8502) 已就绪。"
EOF
