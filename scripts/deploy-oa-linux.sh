#!/usr/bin/env bash
# 一键部署：以 Mac 本机 /Users/majun/oa 为唯一代码源，离线编译并同步更新 oa-linux 上的两套容器
# （government-oa 与 government-oa-user2），绝不触碰两套实例的独立数据卷与配置文件。
# 用法：
#   npm run deploy                # 更新两套容器
#   bash scripts/deploy-oa-linux.sh --only user1
#   bash scripts/deploy-oa-linux.sh --only user2
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REMOTE_HOST="${OA_LINUX_HOST:-oa@10.37.129.4}"
REMOTE_DIR="${OA_LINUX_DIR:-/home/oa/oa}"
SSH_KEY="${OA_LINUX_SSH_KEY:-$HOME/.ssh/id_ed25519}"
SSH_OPTS=(-i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=8)
ONLY="all"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --only)
      ONLY="${2:-all}"
      shift 2
      ;;
    *)
      echo "未知参数：$1（支持 --only all|user1|user2）" >&2
      exit 1
      ;;
  esac
done

cd "$ROOT"

echo "[1/4] 本机类型检查与编译..."
npm run typecheck
npm run build

echo "[2/4] 同步源码与构建产物到 ${REMOTE_HOST}:${REMOTE_DIR}..."
RSYNC_SSH="ssh -i $SSH_KEY -o BatchMode=yes -o ConnectTimeout=8"
rsync -az --delete -e "$RSYNC_SSH" "$ROOT/src/" "${REMOTE_HOST}:${REMOTE_DIR}/src/"
rsync -az --delete -e "$RSYNC_SSH" "$ROOT/dist/" "${REMOTE_HOST}:${REMOTE_DIR}/dist/"
rsync -az --delete -e "$RSYNC_SSH" "$ROOT/web/" "${REMOTE_HOST}:${REMOTE_DIR}/web/"
rsync -az -e "$RSYNC_SSH" \
  "$ROOT/helper/linux-helper.py" \
  "$ROOT/helper/ofd-to-pdf.py" \
  "${REMOTE_HOST}:${REMOTE_DIR}/helper/"
rsync -az -e "$RSYNC_SSH" \
  "$ROOT/ocr/paddle_worker.py" \
  "${REMOTE_HOST}:${REMOTE_DIR}/ocr/"
rsync -az -e "$RSYNC_SSH" \
  "$ROOT/scripts/notebooklm-bridge.py" \
  "${REMOTE_HOST}:${REMOTE_DIR}/scripts/"
rsync -az -e "$RSYNC_SSH" \
  "$ROOT/docker/entrypoint.sh" \
  "${REMOTE_HOST}:${REMOTE_DIR}/docker/"

echo "[3/4] 离线更新 oa-oa:latest 镜像并重建容器（范围: ${ONLY}）..."
ssh "${SSH_OPTS[@]}" "$REMOTE_HOST" "bash -s" -- "$REMOTE_DIR" "$ONLY" <<'REMOTE'
set -euo pipefail
REMOTE_DIR="$1"
ONLY="$2"

CTX="$(mktemp -d /tmp/oa-deploy-ctx.XXXXXX)"
trap 'rm -rf "$CTX"' EXIT
mkdir -p "$CTX/docker" "$CTX/helper" "$CTX/ocr" "$CTX/scripts"
cp -a "$REMOTE_DIR/dist" "$CTX/dist"
cp -a "$REMOTE_DIR/web" "$CTX/web"
cp -a "$REMOTE_DIR/docker/entrypoint.sh" "$CTX/docker/entrypoint.sh"
cp -a "$REMOTE_DIR/helper/linux-helper.py" "$REMOTE_DIR/helper/ofd-to-pdf.py" "$CTX/helper/"
cp -a "$REMOTE_DIR/ocr/paddle_worker.py" "$CTX/ocr/"
cp -a "$REMOTE_DIR/scripts/notebooklm-bridge.py" "$CTX/scripts/"

cat > "$CTX/Dockerfile" <<'DF'
FROM oa-oa:latest
COPY dist ./dist
COPY web ./web
COPY helper/linux-helper.py ./helper/linux-helper.py
COPY helper/ofd-to-pdf.py ./helper/ofd-to-pdf.py
COPY ocr/paddle_worker.py ./ocr/paddle_worker.py
COPY scripts/notebooklm-bridge.py ./scripts/notebooklm-bridge.py
COPY docker/entrypoint.sh ./docker/entrypoint.sh
RUN chmod +x ./helper/linux-helper.py ./helper/ofd-to-pdf.py ./scripts/notebooklm-bridge.py ./docker/entrypoint.sh
DF

DOCKER_BUILDKIT=0 docker build -q -t oa-oa:latest "$CTX"

cd "$REMOTE_DIR"
if [ "$ONLY" = "all" ] || [ "$ONLY" = "user1" ]; then
  docker compose up -d --force-recreate oa
fi
if [ "$ONLY" = "all" ] || [ "$ONLY" = "user2" ]; then
  docker compose -p oa-user2 -f docker-compose.user2.yml up -d --force-recreate
fi

sleep 4
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'
REMOTE

echo "[4/4] 核验两端 HTTPS 服务..."
if [ "$ONLY" = "all" ] || [ "$ONLY" = "user1" ]; then
  CODE1="$(curl -s -o /dev/null -w '%{http_code}' https://mamacbook-pro-1399.tail4351b4.ts.net/ || echo 000)"
  echo "  user1 (https://mamacbook-pro-1399.tail4351b4.ts.net/): HTTP ${CODE1}"
fi
if [ "$ONLY" = "all" ] || [ "$ONLY" = "user2" ]; then
  CODE2="$(curl -s -o /dev/null -w '%{http_code}' https://mamacbook-pro-1399.tail4351b4.ts.net:8443/ || echo 000)"
  echo "  user2 (https://mamacbook-pro-1399.tail4351b4.ts.net:8443/): HTTP ${CODE2}"
fi
echo "部署完成。"
