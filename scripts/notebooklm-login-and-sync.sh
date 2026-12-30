#!/usr/bin/env bash
# 在 macOS 上用系统 Google Chrome 登录 Google NotebookLM，并安全同步 storage_state.json 到 oa-linux。
set -euo pipefail

VENV_DIR="${HOME}/.local/share/government-oa/notebooklm-venv"
NLM_HOME="${HOME}/.local/share/government-oa/notebooklm-home"
STORAGE_FILE="${NLM_HOME}/storage_state.json"
REMOTE_HOST="${OA_LINUX_HOST:-oa@10.37.129.4}"
REMOTE_DIR="${OA_LINUX_DIR:-/home/oa/oa/docker/data/notebooklm}"

mkdir -p "$NLM_HOME"
chmod 700 "$NLM_HOME"

if [ ! -x "$VENV_DIR/bin/notebooklm" ]; then
  echo "[1/3] 正在安装 notebooklm-py[browser] 到 $VENV_DIR ..."
  if command -v uv >/dev/null 2>&1; then
    uv venv "$VENV_DIR"
    uv pip install --python "$VENV_DIR/bin/python" "notebooklm-py[browser]"
  else
    python3 -m venv "$VENV_DIR"
    "$VENV_DIR/bin/pip" install "notebooklm-py[browser]"
  fi
fi

echo "[2/3] 即将打开 Google Chrome 登录 NotebookLM（登录完成进入笔记本列表后会自动保存）..."
NOTEBOOKLM_HOME="$NLM_HOME" "$VENV_DIR/bin/notebooklm" login --browser chrome --storage "$STORAGE_FILE"
chmod 600 "$STORAGE_FILE"

echo "[3/3] 正在同步登录凭证到 ${REMOTE_HOST}:${REMOTE_DIR}/storage_state.json ..."
ssh "$REMOTE_HOST" "mkdir -p '$REMOTE_DIR' && chmod 700 '$REMOTE_DIR'"
scp "$STORAGE_FILE" "${REMOTE_HOST}:${REMOTE_DIR}/storage_state.json"
ssh "$REMOTE_HOST" "chmod 600 '${REMOTE_DIR}/storage_state.json' && curl -fsS -X POST http://127.0.0.1:5056/reload || true"
echo "完成！Google NotebookLM 登录态已同步并热加载。"
