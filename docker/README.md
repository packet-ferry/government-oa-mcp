# Parallels 轻量 Linux + Docker 一体化部署与运维指南

本方案将 **Chromium 浏览器（+ Xvfb + noVNC）**、**OA 后端服务（Node.js + Poppler + Tesseract + LibreOffice）** 与 **隔离 Google Docs 同步进程** 集成在同一个轻量化 Linux 容器中运行，用来替代原先沉重的 Windows 11 虚拟机，同时保持 macOS 宿主机与政务外网的物理/二层隔离。

---

## 一、 网络隔离拓扑（macOS 翻墙 + 绿联 USB 网口连政务外网）

1. **macOS 宿主机**：
   - 保持 Wi-Fi 正常上网/翻墙。
   - 打开 **系统设置 → 网络 → 绿联 `USB 10/100/1000 LAN`**，将 **IPv4 配置设为“关闭（Off）”**（macOS 自己不获取政务外网 IP，完全隔离）。
2. **Parallels 轻量 Linux 虚拟机（`OA-Linux`，Ubuntu Server 24.04 ARM64，2 核 / 2 GB 内存）**：
   - **网络 1（推荐用“桥接模式”而非 USB 直通）**：桥接到 **`USB 10/100/1000 LAN`**（由 macOS 稳定托管物理驱动并做二层桥接，虚拟机 `enp0s5` 自动 DHCP 获取政务外网 IP 与 DNS；可避免 USB 直通在休眠后出现 `xhci_hcd HC died` 掉线）。
   - **网络 2（Host-Only 仅主机网络）**：固定用于与 macOS 宿主机点对点 SSH 通信（例如 `10.37.129.4`）。

---

## 二、 容器内组件与目录结构

```text
~/oa/
├── .env                         # HOST_ONLY_IP=127.0.0.1, OA_START_URL=...
├── docker-compose.yml           # host 网络模式，传入代理与共享发布环境变量
├── docker/
│   ├── config/config.json       # 容器核心配置（trusted-web、data_dir=/data/oa、cloud.publish_dir=/data/publish）
│   └── data/
│       ├── oa/                  # state.sqlite、blobs/、jobs/、secrets/（root 0700）
│       ├── chrome-profile/      # Chromium 持久化 Profile
│       ├── cloud/               # cloud.json 与 oauth.json（nobody:nogroup 0700/0600）
│       └── publish/             # Web 与隔离云同步共享目录（root:nogroup 2770）
```

---

## 三、 macOS 侧白名单代理与 SSH 常驻隧道

为了在**不开启共享网络**的前提下让容器内的 AI 模型调用、Google Docs/Tasks 同步和 APNs 推送正常出网，macOS 宿主机上运行两个轻量 LaunchAgent：

1. **白名单受控代理（[com.government-oa.llm-proxy.plist](~/Library/LaunchAgents/com.government-oa.llm-proxy.plist)）**
   - 仅监听 macOS 本机 `127.0.0.1:17897`，且只放行明确列出的大模型/Google/APNs 域名（`generativelanguage.googleapis.com`、`api.deepseek.com`、`api.openai.com`、`api.anthropic.com`、`oauth2.googleapis.com`、`tasks.googleapis.com`、`www.googleapis.com`、`docs.googleapis.com`、`accounts.google.com`、`api.push.apple.com`）。
2. **SSH 常驻隧道（[com.government-oa.tunnel.plist](~/Library/LaunchAgents/com.government-oa.tunnel.plist)）**
   - 正向映射：`-L 127.0.0.1:8765:127.0.0.1:8765`（Web/iOS 工作台）与 `-L 127.0.0.1:6080:127.0.0.1:6080`（noVNC）。
   - 反向映射：`-R 127.0.0.1:7897:127.0.0.1:17897`（容器内仅 `NODE_USE_ENV_PROXY=1` 走该代理，`NO_PROXY` 排除 `172.28.0.0/16`、`192.168.0.0/16`、`10.0.0.0/8`）。
3. **Tailscale 暴露**：
   - macOS 本机保持 `tailscale serve --bg http://127.0.0.1:8765`，手机 iOS App 与电脑浏览器继续无缝使用原 HTTPS 域名。

---

## 四、 常见构建与运维命令

### 1. 日常更新代码并离线重建镜像（不依赖 Docker Hub）
当 `OA-Linux` 处于政务外网环境无法访问 `registry-1.docker.io` 时，可在同步 `dist/` 后基于本地 `oa-oa:latest` 增量更新：

```bash
DOCKER_BUILDKIT=0 docker build --pull=false -t oa-oa:latest -f Dockerfile.update .
docker compose up -d
```

### 2. OA 会话保活与首次保存密码
- 容器启动后每 5 分钟自动调用 `/api/ec/dev/table/counts` 保活，并将 `SESSION` Cookie 备份至 `/data/oa/secrets/oa-cookies.json`，重启容器自动恢复。
- 若长时间休眠导致需要重登，可在 Mac 浏览器打开 `http://127.0.0.1:6080/vnc.html` 完成登录；建议在 noVNC 的 Chromium 中手动登录一次并点击 **“保存密码”**，以后即可在工作台直接点“登录 OA”自动填充。

### 3. Google Docs 授权过期刷新
Google OAuth 测试模式下的 `refresh_token` 可能在数天后失效（日志出现 `CLOUD_AUTH_REQUIRED`）。在 macOS 上执行 `scripts/google-authorize.mjs` 完成浏览器授权后，将生成的 `google-oauth.json` 同步到容器的 `/data/cloud/oauth.json`（`65534:65534`，`0600`）与 `/data/oa/secrets/google-oauth.json`（`0600`）即可恢复同步。

### 4. 部署 Open Notebook 全能知识库底座（离线导入）
1. 在 Parallels 中将 `OA-Linux` 内存扩容至 **≥ 4 GB**（建议 4 GB RAM）。
2. 在 macOS 启动 Docker Desktop 后执行离线导入脚本：
   ```bash
   bash scripts/deploy-open-notebook-offline.sh oa@10.37.129.4
   ```
3. 在 `~/oa/docker/config/config.json` 中启用 `notebook.enabled: true`（`base_url: "http://127.0.0.1:5055"`、`ui_url: "http://127.0.0.1:8502"`），重启 `government-oa` 容器。
4. 可在容器内运行存量迁移，或在工作台「知识库 → 存量迁移」一键同步已有 `kb_docs`：
   ```bash
   docker exec government-oa node --disable-warning=ExperimentalWarning scripts/migrate-kb-to-notebook.mjs
   ```
