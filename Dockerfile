FROM node:22-bookworm-slim AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
# devDependencies 中包含 macOS 专属可选包 @rolldown/binding-darwin-arm64，Linux 下用 --force 跳过平台校验安装 tsc
RUN npm ci --force --ignore-scripts

COPY src ./src
COPY test ./test
RUN npm run build


FROM node:22-bookworm-slim AS runtime
WORKDIR /app

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    DISPLAY=:99 \
    OA_MCP_DATA_DIR=/data/oa \
    OA_MCP_CONFIG=/config/config.json \
    OA_MCP_CDP_ENDPOINT=http://127.0.0.1:9222 \
    OA_MCP_WEB_HOST=0.0.0.0 \
    CHROME_PROFILE_DIR=/data/chrome-profile

RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium \
      xvfb \
      x11vnc \
      novnc \
      websockify \
      fluxbox \
      poppler-utils \
      libreoffice-calc-nogui \
      libreoffice-writer-nogui \
      python3 \
      python3-pil \
      python3-pip \
      tesseract-ocr \
      tesseract-ocr-chi-sim \
      tesseract-ocr-eng \
      fonts-noto-cjk \
      ca-certificates \
      curl \
      dumb-init \
    && rm -rf /var/lib/apt/lists/* \
    && pip3 install --break-system-packages --no-cache-dir -i https://pypi.tuna.tsinghua.edu.cn/simple easyofd

RUN pip3 install --break-system-packages --no-cache-dir -i https://pypi.tuna.tsinghua.edu.cn/simple notebooklm-py gpsoauth curl-cffi

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --force --ignore-scripts && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY web ./web
COPY helper/linux-helper.py ./helper/linux-helper.py
COPY helper/ofd-to-pdf.py ./helper/ofd-to-pdf.py
COPY ocr/paddle_worker.py ./ocr/paddle_worker.py
COPY scripts/notebooklm-bridge.py ./scripts/notebooklm-bridge.py
COPY docker/entrypoint.sh ./docker/entrypoint.sh

RUN chmod +x ./helper/linux-helper.py ./helper/ofd-to-pdf.py ./scripts/notebooklm-bridge.py ./docker/entrypoint.sh \
    && mkdir -p /data/oa /data/chrome-profile /data/notebooklm /config

EXPOSE 8765 6080

ENTRYPOINT ["/usr/bin/dumb-init", "--", "/app/docker/entrypoint.sh"]
