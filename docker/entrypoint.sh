#!/usr/bin/env bash
set -euo pipefail

DISPLAY_NUM="${DISPLAY:-:99}"
SCREEN_RES="${SCREEN_RES:-1440x900x24}"
CDP_PORT="${CDP_PORT:-9222}"
VNC_PORT="${VNC_PORT:-5900}"
NOVNC_PORT="${NOVNC_PORT:-6080}"
NOVNC_BIND="${NOVNC_BIND:-0.0.0.0}"
CHROME_PROFILE="${CHROME_PROFILE_DIR:-/data/chrome-profile}"
CHROME_BIN="${CHROME_BIN:-/usr/bin/chromium}"

mkdir -p "$CHROME_PROFILE" "${OA_MCP_DATA_DIR:-/data/oa}"

# 清理可能残留的 Chromium 锁文件（容器异常重启时避免 Profile 锁定）
rm -f "$CHROME_PROFILE/SingletonLock" "$CHROME_PROFILE/SingletonSocket" "$CHROME_PROFILE/SingletonCookie"

echo "[entrypoint] starting Xvfb on $DISPLAY_NUM ($SCREEN_RES)..."
Xvfb "$DISPLAY_NUM" -screen 0 "$SCREEN_RES" -ac -nolisten tcp &
XVFB_PID=$!

for _ in $(seq 1 30); do
  if [ -e "/tmp/.X11-unix/X${DISPLAY_NUM#:}" ]; then
    break
  fi
  sleep 0.2
done

fluxbox >/dev/null 2>&1 &
FLUX_PID=$!

echo "[entrypoint] starting x11vnc + noVNC on ${NOVNC_BIND}:${NOVNC_PORT}..."
x11vnc -display "$DISPLAY_NUM" -listen 127.0.0.1 -rfbport "$VNC_PORT" -nopw -forever -shared -quiet &
VNC_PID=$!

websockify --web=/usr/share/novnc "${NOVNC_BIND}:${NOVNC_PORT}" 127.0.0.1:${VNC_PORT} >/dev/null 2>&1 &
WS_PID=$!

CHROME_ARGS=(
  "--no-sandbox"
  "--disable-dev-shm-usage"
  "--disable-gpu"
  "--no-first-run"
  "--no-default-browser-check"
  "--remote-debugging-port=${CDP_PORT}"
  "--remote-debugging-address=127.0.0.1"
  "--user-data-dir=${CHROME_PROFILE}"
  "--window-size=1440,900"
  "--lang=zh-CN"
)

if [ -n "${OA_START_URL:-}" ]; then
  CHROME_ARGS+=("$OA_START_URL")
else
  CHROME_ARGS+=("about:blank")
fi

echo "[entrypoint] starting Chromium (CDP 127.0.0.1:${CDP_PORT})..."
"$CHROME_BIN" "${CHROME_ARGS[@]}" >/tmp/chromium.log 2>&1 &
CHROME_PID=$!

for _ in $(seq 1 50); do
  if curl -fsS "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1; then
    echo "[entrypoint] Chromium CDP is ready."
    break
  fi
  sleep 0.3
done

cleanup() {
  echo "[entrypoint] shutting down..."
  kill -TERM "${NLM_BRIDGE_PID:-}" "${CLOUD_PID:-}" "$CHROME_PID" "$WS_PID" "$VNC_PID" "$FLUX_PID" "$XVFB_PID" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

if [ "${NOTEBOOKLM_BRIDGE_ENABLED:-1}" = "1" ] && [ -f /app/scripts/notebooklm-bridge.py ]; then
  echo "[entrypoint] starting Google NotebookLM bridge on 127.0.0.1:${NOTEBOOKLM_BRIDGE_PORT:-5056}..."
  mkdir -p /data/notebooklm
  NOTEBOOKLM_STORAGE_PATH="${NOTEBOOKLM_STORAGE_PATH:-/data/notebooklm/storage_state.json}" \
  NOTEBOOKLM_BRIDGE_STATE_DIR="${NOTEBOOKLM_BRIDGE_STATE_DIR:-/data/notebooklm/bridge-state}" \
  NOTEBOOKLM_BRIDGE_PORT="${NOTEBOOKLM_BRIDGE_PORT:-5056}" \
  NOTEBOOKLM_TRANSPORT="${NOTEBOOKLM_TRANSPORT:-curl_cffi}" \
  NOTEBOOKLM_KEEPALIVE_SECONDS="${NOTEBOOKLM_KEEPALIVE_SECONDS:-1800}" \
  python3 /app/scripts/notebooklm-bridge.py >/tmp/notebooklm-bridge.log 2>&1 &
  NLM_BRIDGE_PID=$!
fi

if [ -f /data/cloud/cloud.json ]; then
  echo "[entrypoint] starting isolated cloud sync worker..."
  su -s /bin/sh nobody -c "NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:7897 NO_PROXY=127.0.0.1,localhost NOTEBOOKLM_BRIDGE_PORT=${NOTEBOOKLM_BRIDGE_PORT:-5056} NOTEBOOKLM_BRIDGE_TOKEN=${NOTEBOOKLM_BRIDGE_TOKEN:-} OA_PUBLISH_SHARED_GROUP=1 OA_CLOUD_CONFIG=/data/cloud/cloud.json OA_PRIVATE_DIR=/data/oa OA_MODEL_CREDENTIALS=/data/oa/secrets/llm-keys.json exec node --disable-warning=ExperimentalWarning /app/dist/src/cloud/index.js" >/tmp/cloud.log 2>&1 &
  CLOUD_PID=$!
fi

echo "[entrypoint] starting government-oa-mcp web service..."
node --disable-warning=ExperimentalWarning dist/src/web/index.js &
APP_PID=$!
wait "$APP_PID"
