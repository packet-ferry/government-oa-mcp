#!/bin/bash
# 部署 PaddleOCR 手写复识别（本机离线）：
#   1) 用 Python 3.12 创建 ocr/.venv 并按 requirements.lock 安装锁定版本
#   2) 下载 PP-OCRv6_medium 检测/识别模型到 ocr/models（只需联网这一次）
#   3) 在禁止联网的沙箱中启动识别进程，验证可离线运行
set -euo pipefail
cd "$(dirname "$0")"
PY="${PYTHON312:-$(command -v python3.12 || true)}"
[ -n "$PY" ] || { echo "需要 Python 3.12（brew install python@3.12）" >&2; exit 1; }
command -v uv >/dev/null || { echo "需要 uv（curl -LsSf https://astral.sh/uv/install.sh | sh）" >&2; exit 1; }
[ -d .venv ] || uv venv --python "$PY" .venv
uv pip install --python .venv/bin/python -r requirements.lock
export PADDLE_PDX_CACHE_HOME="$(pwd)/models"
if [ ! -d models/official_models/PP-OCRv6_medium_rec ]; then
  echo "下载模型（约 130MB）…"
  .venv/bin/python -I -c "from paddleocr import PaddleOCR; PaddleOCR(text_detection_model_name='PP-OCRv6_medium_det', text_recognition_model_name='PP-OCRv6_medium_rec', use_doc_orientation_classify=False, use_doc_unwarping=False, use_textline_orientation=False)" >/dev/null 2>&1
fi
echo "离线自检（禁止联网）…"
SB="$(mktemp)"; printf '(version 1)\n(allow default)\n(deny network*)\n' > "$SB"
echo '{"id":"t","images":[]}' | sandbox-exec -f "$SB" .venv/bin/python -I paddle_worker.py --models models/official_models 2>/dev/null | head -2
rm -f "$SB"
echo "完成：ocr.paddle 默认配置即指向本目录。"
