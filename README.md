# government-oa-mcp：政务 OA 智能批阅工作台与个人助理

将**泛微政务 OA（Ecology 9）**封装为受控本地服务，提供 **Web 工作台（桌面/手机浏览器）**、**原生 iOS 客户端** 与 **MCP Server（Claude / Codex 等）** 三端统一接入能力。

> 已在真实泛微 OA 生产环境完成全链路验证：PC 内部接口直读、OFD/PDF/DOCX/XLSX/旧版 `.xls`/`.et`/`.doc`/`.wps` 附件提取、AI 智能批阅、单件/批量提交核验、5 分钟会话保活、Google Docs/Tasks 同步及 iOS TestFlight 分发。

---

## 1. 当前系统架构

当前生产推荐采用 **「macOS 宿主机 + Parallels 轻量 Ubuntu Linux + 一体化 Docker 容器」** 的物理隔离架构（同时仍兼容直接在 macOS 本机运行）：

```text
手机 iOS App / 浏览器 (Tailscale HTTPS)
   │
   ▼
macOS 宿主机 (Wi-Fi 正常上网 / 翻墙)
   ├── tailscale serve ──▶ 127.0.0.1:8765 ──(SSH 隧道 -L)──┐
   ├── noVNC 调试入口  ──▶ 127.0.0.1:6080 ──(SSH 隧道 -L)──┤
   └── 白名单代理       ──▶ 127.0.0.1:17897 ◀─(SSH 反向 -R 7897)─┐
                                                                  │
Parallels 轻量 Linux VM (OA-Linux, Ubuntu 24.04 ARM64, 2C/2GB)   │
   ├── 网络 2 (Host-Only): 10.37.129.4 ◀──────────────────────────┘
   ├── 网络 1 (桥接绿联 USB 网口, macOS 侧关闭 IPv4): 直连政务外网
   └── Docker 容器 (government-oa, network_mode: host)
         ├── Node.js Web & iOS 后端 (:8765) + 5 分钟 OA 保活心跳
         ├── Chromium + Xvfb + x11vnc + noVNC (:6080 / CDP :9222)
         ├── 提取工具链: Poppler + Pillow + Tesseract + LibreOffice
         └── 隔离云同步进程 (nobody): Google Docs / Drive 同步
```

### 核心特性
- **直调 PC 内部接口读取（`mode: "api"`）**：公文待办列表复用模板、公文表单/意见/附件直调 PC 接口、附件直连流式下载，读件零新标签页、耗时降至秒级；审批提交仍在真实页面完成 DOM 校验与签字日志二次核验。
- **OA 会话保活与断点恢复**：后台每 5 分钟通过 `/api/ec/dev/table/counts` 刷新服务端 `ecology_JSessionid` 滑动超时，并将 `SESSION` Cookie 持久化备份到 `/data/oa/secrets/oa-cookies.json`（容器重启自动注回）。
- **全格式附件提取与兜底**：
  - macOS：Swift 原生 `oa-helper`（PDFKit、Vision OCR、CoreGraphics、Touch ID）+ `textutil`。
  - Linux 容器：`helper/linux-helper.py`（`poppler-utils` + `Pillow` + `tesseract-ocr-chi-sim`）+ 无头 `LibreOffice`（将 `.xls`/`.et`/`.doc`/`.wps` 转为 `.xlsx`/`.docx` 后结构化提取）+ 可选 `PaddleOCR`；缺页/扫描件自动走数科/WPS 查看器截图兜底。
- **Web 批阅工作台**：三套主题配色（晴空蓝 / 青黛 / 深色），支持单件直接提交（“批准并提交本件”）与批量勾选提交，支持发布公文正文与全部附件内容自动拼入 Google Docs。
- **原生 iOS 客户端（[apple/Gongwen.xcodeproj](apple/Gongwen.xcodeproj)）**：SwiftUI 重构完成，支持与 Web 工作台一致的批阅/督办/素材/知识库/周报/设置功能，设备私钥签名提交（已移除繁琐的 Face ID 锁屏与生物特征限制），支持 App Store Connect API Key 一键归档上传 TestFlight。

---

## 2. 环境要求与本地运行（macOS 开发/本机模式）

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | ≥ 22.13（推荐 22.24+） | 使用内置 `node:sqlite` 与 `EnvHttpProxyAgent` |
| macOS（本机模式） | Xcode CLT (`swiftc`) | 编译 `helper/oa-helper.swift` 为 `helper/bin/oa-helper` |
| Linux / Docker | Docker + Compose v2 | 详见 [docker/README.md](docker/README.md) |
| Xcode（iOS 打包） | Xcode 16+ + Signing Cert + ASC API Key | 编译与 TestFlight 分发 |

```bash
npm ci --force
npm run build:helper   # 仅 macOS 本机模式需要
npm run build
npm run web            # 启动批阅工作台（默认 127.0.0.1:8765）
```

### 常用配置（`config.json` / 环境变量 `OA_MCP_CONFIG`）
- `oa.base_url` / `oa.allowed_hosts`：泛微 OA 地址与附件/查看器白名单主机。
- `cdp.endpoint`：Chrome 远程调试地址（容器内为 `http://127.0.0.1:9222`）。
- `submission.confirm_method`：
  - `"touchid"`：macOS 本机审核页弹窗触发 Touch ID / 系统密码；
  - `"trusted-web"`：Linux / 内网可信环境免密防误触确认。
- `web.host` / `web.port`：默认 `127.0.0.1:8765`（可通过 `OA_MCP_WEB_HOST` 覆盖）。
- `web.allowed_logins` / `web.allowed_origins`：Tailscale 登录邮箱白名单与写操作 Origin 校验。
- `llm`：支持 `openai-compatible`（Gemini / DeepSeek / 通义等）、`anthropic`、`claude-code`、`antigravity`；密钥存放在 `<data_dir>/secrets/llm-keys.json`（权限 `0600`）。
- `context`：领导角色、最新分管单位（`supervised_units`）、业务领域（`domains`）、拟办风格（`style_rules`）与提交规则。

---

## 3. 容器化隔离部署（推荐生产模式）

完整建机、双网卡隔离（绿联 USB 网口桥接 + Host-Only）、macOS 白名单代理、SSH 隧道及 Google Docs 隔离同步配置，请查看 **[docker/README.md](docker/README.md)**。

日常常用操作：
- **打开 noVNC 查看/手动登录容器内 Chromium**：`http://127.0.0.1:6080/vnc.html`
- **打开 Web 工作台**：`https://<设备名>.<tailnet>.ts.net`（或本机 `http://127.0.0.1:8765`）
- **查看容器日志**：`ssh oa@10.37.129.4 "cd ~/oa && docker compose logs -f --tail 50"`

---

## 4. iOS 客户端（`apple/`）构建与 TestFlight 分发

- 工程文件：`apple/Gongwen.xcodeproj`（Scheme：`GongwenIOS`），导出配置：[apple/ExportOptions-TestFlight.plist](apple/ExportOptions-TestFlight.plist)。
- 模拟器编译验证：
  ```bash
  xcodebuild -project apple/Gongwen.xcodeproj -scheme GongwenIOS -configuration Debug \
    -destination 'generic/platform=iOS Simulator' CODE_SIGN_ALLOWED=NO build
  ```
- 使用 App Store Connect API Key 归档并上传 TestFlight：
  ```bash
  xcodebuild -project apple/Gongwen.xcodeproj -scheme GongwenIOS -configuration Release \
    -destination 'generic/platform=iOS' -archivePath apple/build/GongwenIOS-5.xcarchive \
    MARKETING_VERSION=1.0 CURRENT_PROJECT_VERSION=5 \
    -allowProvisioningUpdates \
    -authenticationKeyPath ~/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8 \
    -authenticationKeyID <KEY_ID> \
    -authenticationKeyIssuerID <ISSUER_ID> archive

  xcodebuild -exportArchive -archivePath apple/build/GongwenIOS-5.xcarchive \
    -exportOptionsPlist apple/ExportOptions-TestFlight.plist \
    -exportPath apple/build/export-5 \
    -allowProvisioningUpdates \
    -authenticationKeyPath ~/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8 \
    -authenticationKeyID <KEY_ID> \
    -authenticationKeyIssuerID <ISSUER_ID>
  ```

---

## 5. MCP 工具与接口能力

| 工具 | 性质 | 说明 |
| --- | --- | --- |
| `check_connection` | 只读 | 分层健康检查（CDP/Playwright/登录态/账号核验/OCR 可用性） |
| `get_processing_context` | 只读 | 获取职务、分管单位、拟办风格与提交规则 |
| `list_pending_documents` | 只读 | 拉取待办列表（支持分页与跳过暂缓 ID） |
| `read_document` | 只读 | 读取公文表单、意见区、附件清单（支持 `mode: "api" \| "page"`） |
| `read_attachment` | 只读 | 离线提取附件文字/表格（大附件先返回目录，按页/单元分页读取） |
| `search_attachment` | 只读 | 附件多关键词检索 |
| `get_page_evidence` | 只读 | 获取指定页或局部区域的 PNG 证据图 |
| `prepare_submission` | 写入本地 | 冻结意见原文与内容版本，生成待批准预览 |
| `request_approval` | 写入本地 | 生成审核页一次性链接 |
| `submit_opinion` | **写 OA** | 串行提交已人工批准的意见并核验签字日志 |
| `get_submission_status` | 只读 | 核验 `unknown` 状态操作的真实结果 |
| `request_login` | 写入本地 | 打开登录确认页（自动填充 + 动态密码） |
| `search_knowledge` / `read_knowledge` | 只读 | 检索与分页读取政策知识库 |
| `list_tasks` | 只读 | 查询督办台账与到期提醒 |

---

## 6. 数据目录与缓存管理

默认数据目录为 `<project>/data`（容器内为 `/data/oa`，可通过 `OA_MCP_DATA_DIR` 指定，权限 `0700`）：
- `state.sqlite`：公文卡片、批阅记录、督办台账、政策知识库（FTS5）、设备配对、审计日志、定时任务。
- `blobs/<sha256>`：按内容哈希去重的附件原文件。
- `jobs/<job_id>/`：提取产物与页图缓存（默认保留 30 天、上限 5 GB，按 LRU 清理）。
- `backups/`：每日自动生成的 SQLite 备份。
- `secrets/`：API Key、Google OAuth 凭据、APNs 私钥及 `oa-cookies.json`（均 `0600`）。

手动清理缓存（保留台账与审计）：
```bash
npm run cache:clear
npm run cache:clear -- --all
```

---

## 7. 测试与多用户扩展

### 运行自动化测试
```bash
npm run typecheck && npm run build && npm test
```
测试运行编译后的 `dist/test/**`，使用本地模拟 OA（`test/sim/oa-sim.ts`）与独立无头 Chromium，不连接真实政务 OA。

### 多用户部署说明
系统按单领导工作台设计（单 Chromium 会话 + 个人 `state.sqlite` + 个人 `context` 分工）。如需服务第二个用户，可在同一台 `OA-Linux` 虚拟机内用 `oa-oa:latest` 再启动第二个独立容器实例，各自挂载独立 `config/` 与 `data/` 目录并错开监听端口（如 `8766` / `6081` / `9223`）即可实现数据与权限完全隔离。
