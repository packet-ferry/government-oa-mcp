# Parallels 轻量 Linux + Docker 一体化部署指南

本方案将 **Chromium 浏览器（+ Xvfb + noVNC）** 与 **OA 后端服务（Node.js + Poppler + Tesseract/PaddleOCR）** 集成在同一个轻量化 Linux 容器中运行，用来替代原先沉重的 Windows 11 虚拟机，同时保持 macOS 宿主机与政务外网的物理/二层隔离。

---

## 一、 网络隔离拓扑（macOS 翻墙 + 绿联 USB 网口连政务外网）

1. **macOS 宿主机**：
   - 保持 Wi-Fi 正常上网/翻墙。
   - 打开 **系统设置 → 网络 → 绿联 USB 网卡**，将 **IPv4 配置设为“关闭（Off）”**（macOS 本身不获取政务外网 IP，完全隔离）。
2. **Parallels 轻量 Linux 虚拟机（推荐 Ubuntu Server 24.04 ARM64，2 核 / 1.5–2 GB 内存）**：
   - **网卡 1（桥接模式）**：桥接到 **绿联 USB 网卡**（自动 DHCP 获取政务外网 IP 与 DNS，仅用于访问 OA）。
   - **网卡 2（Host-Only 仅主机网络）**：用于与 macOS 宿主机点对点通信（访问 Web 工作台 `8765` 与 noVNC `6080`）。

---

## 二、 虚拟机内准备与启动

### 1. 安装 Docker（在 Ubuntu Server 虚拟机内执行）

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"
newgrp docker
```

### 2. 准备配置与持久化目录

```bash
mkdir -p docker/config docker/data
cp docker/config.example.json docker/config/config.json
# 编辑 docker/config/config.json，填入你的 OA base_url 与 allowed_hosts
```

查看虚拟机 Host-Only 网卡 IP（通常是 `10.37.129.x`）：

```bash
ip -4 addr show
```

创建 `.env` 文件，将 Web 工作台与 noVNC 仅绑定到 Host-Only IP（防止暴露到政务外网）：

```bash
cat > .env << 'EOF'
HOST_ONLY_IP=10.37.129.10
OA_START_URL=http://你的政务外网OA地址
# ANTHROPIC_API_KEY=sk-...
# OPENAI_API_KEY=sk-...
EOF
```

### 3. 构建并启动容器

```bash
docker compose up -d --build
docker compose logs -f
```

---

## 三、 日常使用

### 推荐访问方式：从 macOS 通过 SSH 隧道映射到本地回环（最安全、直接兼容 Tailscale 与本地令牌）

在 macOS 终端（或配置为后台保活 / `launchd`）执行：

```bash
ssh -N -L 8765:127.0.0.1:8765 -L 6080:127.0.0.1:6080 <虚拟机用户名>@10.37.129.10
```

映射后：
- **首次登录 / 短信验证重登 OA**：
  在 macOS 浏览器打开 `http://127.0.0.1:6080/vnc.html`，点击 Connect 即可看到容器里的 Chromium 画面，完成账号密码 + 短信验证登录。Cookie 会持久化保存在 `docker/data/chrome-profile`。
- **打开工作台与 iOS 端接入**：
  macOS 浏览器访问 `http://127.0.0.1:8765`（配合原有 `tailscale serve` 转发即可继续供 iOS 客户端无缝使用，无需改动 iOS 端配置）。
- **审批确认**：
  `confirm_method` 设为 `"trusted-web"`，在 Web 工作台或审核页确认后直接执行提交闭环，不依赖 macOS Touch ID。
