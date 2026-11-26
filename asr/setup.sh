#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
"${ASR_PYTHON:-python3.12}" -m venv funasr-trial/.venv
python=funasr-trial/.venv/bin/python
"$python" -m pip install 'transformers==5.17.0' 'torch==2.10.0' 'torchaudio==2.10.0' \
  'librosa==0.11.0' 'soundfile==0.13.1' 'av==19.0.2'
"$python" - <<'PY'
from huggingface_hub import snapshot_download
snapshot_download(
    "FunAudioLLM/Fun-ASR-Nano-2512-hf",
    revision="d93b302ee7fd505e1b3576120fc142fc6f7820e1",
    local_dir="models/fun-asr-nano-2512-hf",
    allow_patterns=["*.json", "*.safetensors", "*.txt", "*.jinja", "*.model"],
)
PY
