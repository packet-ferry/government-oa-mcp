#!/usr/bin/env bash
# 在 macOS 上用系统 Google Chrome 登录 Google NotebookLM（默认启用 --master-token 无头自动续签），
# 并安全同步 storage_state.json 与 master_token.json 到 oa-linux。
set -euo pipefail

VENV_DIR="${HOME}/.local/share/government-oa/notebooklm-venv"
NLM_HOME="${HOME}/.local/share/government-oa/notebooklm-home"
STORAGE_FILE="${NLM_HOME}/storage_state.json"
MASTER_FILE="${NLM_HOME}/master_token.json"
ACCOUNT="${NOTEBOOKLM_ACCOUNT:-huahuaicloud@gmail.com}"
USE_MASTER_TOKEN="${NOTEBOOKLM_USE_MASTER_TOKEN:-1}"
REMOTE_HOST="${OA_LINUX_HOST:-oa@10.37.129.4}"
REMOTE_DIR="${OA_LINUX_DIR:-/home/oa/oa/docker/data/notebooklm}"

mkdir -p "$NLM_HOME"
chmod 700 "$NLM_HOME"

if [ ! -x "$VENV_DIR/bin/notebooklm" ]; then
  echo "[1/3] 正在安装 notebooklm-py[browser,headless,impersonate] 到 $VENV_DIR ..."
  if command -v uv >/dev/null 2>&1; then
    uv venv "$VENV_DIR"
    uv pip install --python "$VENV_DIR/bin/python" "notebooklm-py[browser,headless,impersonate]"
  else
    python3 -m venv "$VENV_DIR"
    "$VENV_DIR/bin/pip" install "notebooklm-py[browser,headless,impersonate]"
  fi
fi

if [ "$USE_MASTER_TOKEN" = "1" ]; then
  echo "[2/3] 即将打开 Google Chrome 进行无头续签登录（账号：${ACCOUNT}，登录完成后会自动保存 master_token 与 Cookie）..."
  NOTEBOOKLM_HOME="$NLM_HOME" "$VENV_DIR/bin/notebooklm" login --master-token --account "$ACCOUNT" --browser chrome --storage "$STORAGE_FILE" --force
else
  echo "[2/3] 即将打开 Google Chrome 登录 NotebookLM（登录完成进入笔记本列表后会自动保存）..."
  NOTEBOOKLM_HOME="$NLM_HOME" "$VENV_DIR/bin/notebooklm" login --browser chrome --storage "$STORAGE_FILE"
fi

[ -f "$STORAGE_FILE" ] && chmod 600 "$STORAGE_FILE"
[ -f "$MASTER_FILE" ] && chmod 600 "$MASTER_FILE"

echo "[3/3] 正在同步登录凭证到 ${REMOTE_HOST} 容器内 /data/notebooklm/ ..."
[ -f "$STORAGE_FILE" ] && scp "$STORAGE_FILE" "${REMOTE_HOST}:/tmp/nlm_storage_state.json"
[ -f "$MASTER_FILE" ] && scp "$MASTER_FILE" "${REMOTE_HOST}:/tmp/nlm_master_token.json"
ssh "$REMOTE_HOST" "docker exec government-oa mkdir -p /data/notebooklm && \
  ([ -f /tmp/nlm_storage_state.json ] && docker cp /tmp/nlm_storage_state.json government-oa:/data/notebooklm/storage_state.json && rm -f /tmp/nlm_storage_state.json || true) && \
  ([ -f /tmp/nlm_master_token.json ] && docker cp /tmp/nlm_master_token.json government-oa:/data/notebooklm/master_token.json && rm -f /tmp/nlm_master_token.json || true) && \
  docker exec government-oa sh -c 'chmod 600 /data/notebooklm/storage_state.json /data/notebooklm/master_token.json 2>/dev/null || true' && \
  curl -fsS -X POST http://127.0.0.1:5056/reload || true"
echo ""
echo "完成！Google NotebookLM 无头续签凭证已同步并热加载。"
