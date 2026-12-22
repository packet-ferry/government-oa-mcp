import SwiftUI

struct UnifiedSettingsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    @State private var settings: SettingsViewResponse?
    @State private var devices: [DeviceRow] = []
    @State private var googleDocsStatus: GoogleSetupStatus?
    @State private var googleTasksStatus: GoogleSetupStatus?

    // Editable LLM & Context fields
    @State private var provider = "antigravity"
    @State private var modelName = ""
    @State private var baseUrl = ""
    @State private var apiKeyEnv = ""
    @State private var roleText = ""
    @State private var unitsText = ""
    @State private var domainsText = ""
    @State private var defaultOpinion = ""
    @State private var paddleEnabled = false
    @State private var savingSettings = false
    @State private var testingModel = false

    // API Key editor
    @State private var selectedKeyEnv = "GEMINI_API_KEY"
    @State private var keyInput = ""
    @State private var savingKey = false

    private let knownKeys = [
        "ANTHROPIC_API_KEY",
        "GEMINI_API_KEY",
        "DEEPSEEK_API_KEY",
        "DASHSCOPE_API_KEY",
        "OPENAI_API_KEY",
    ]

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(spacing: 14) {
                        appearanceCard.id("sec-appearance")
                        connectionAndLoginCard.id("sec-connection")
                        modelAndContextCard.id("sec-model")
                        apiKeysCard.id("sec-keys")
                        ocrAndAsrCard.id("sec-ocr")
                        googleIntegrationCard.id("sec-google")
                        securityAndCacheCard.id("sec-security")
                        devicesCard.id("sec-devices")
                        systemReadonlyCard.id("sec-system")
                    }
                    .padding(16)
                }
                .onAppear { scrollToPendingAnchor(proxy: proxy) }
                .onChange(of: model.pendingSectionAnchor) { _, _ in scrollToPendingAnchor(proxy: proxy) }
                .onChange(of: model.tab) { _, newTab in
                    if newTab == .settings { scrollToPendingAnchor(proxy: proxy) }
                }
            }
            .refreshable {
                await loadAllSettings()
            }
        }
        .accessibilityIdentifier("oa.settings.view")
        .task(id: model.tab) {
            guard model.tab == .settings, settings == nil else { return }
            await loadAllSettings()
        }
    }

    private func scrollToPendingAnchor(proxy: ScrollViewProxy) {
        guard model.tab == .settings,
              let raw = model.pendingSectionAnchor,
              !raw.isEmpty else { return }
        let targetId = raw.hasPrefix("sec-") ? raw : "sec-\(raw)"
        withAnimation(.oaInteractive) {
            proxy.scrollTo(targetId, anchor: .top)
        }
        model.pendingSectionAnchor = nil
    }

    // MARK: - 1. Appearance (3 Themes)

    private var appearanceCard: some View {
        OACard {
            VStack(alignment: .leading, spacing: 12) {
                Text("外观主题")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                ForEach(OATheme.allCases) { option in
                    let isSelected = model.theme == option
                    let optionTokens = option.tokens
                    Button {
                        withAnimation(.oaInteractive) {
                            model.setTheme(option)
                        }
                    } label: {
                        HStack(spacing: 12) {
                            HStack(spacing: 4) {
                                Circle().fill(optionTokens.bg).frame(width: 14, height: 14)
                                    .overlay(Circle().stroke(optionTokens.line, lineWidth: 1))
                                Circle().fill(optionTokens.surface).frame(width: 14, height: 14)
                                    .overlay(Circle().stroke(optionTokens.line, lineWidth: 1))
                                Circle().fill(optionTokens.accent).frame(width: 14, height: 14)
                            }
                            VStack(alignment: .leading, spacing: 2) {
                                Text(option.settingsTitle)
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(tokens.fg)
                                Text(option.settingsSubtitle)
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.muted)
                            }
                            Spacer()
                            if isSelected {
                                Image(systemName: "checkmark.circle.fill").foregroundStyle(tokens.accent)
                            }
                        }
                        .padding(12)
                        .background(isSelected ? tokens.accentSoft : tokens.surface2)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(isSelected ? tokens.accent : tokens.line, lineWidth: isSelected ? 1.5 : 1)
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                    .accessibilityRemoveTraits(isSelected ? [] : .isSelected)
                    .accessibilityValue(isSelected ? "1" : "0")
                    .accessibilityIdentifier("oa.settings.theme.\(option.rawValue)")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("oa.settings.section.appearance")
    }

    // MARK: - 2. Connection & Login

    private var connectionAndLoginCard: some View {
        OACard {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("连接与 OA 会话")
                        .font(OATypography.cardTitle)
                        .foregroundStyle(tokens.fg)
                    Spacer()
                    HStack(spacing: 6) {
                        OAStatusDot(tone: model.connectionState.tone)
                        Text(model.connectionState.label)
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.fg2)
                    }
                }
                HStack(spacing: 10) {
                    Button("检查连接状态") {
                        Task { await model.checkConnectionStatus() }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))

                    Button("重新登录 OA") {
                        model.showLogin = true
                    }
                    .buttonStyle(OAPrimaryButtonStyle(compact: true))
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("oa.settings.section.connection")
    }

    // MARK: - 3. AI Model & Context

    private var modelAndContextCard: some View {
        OACard {
            VStack(alignment: .leading, spacing: 10) {
                Text("批阅模型与办理背景")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                if let settings {
                    Text("当前生效：\(settings.status.reviewer)")
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.muted)

                    Picker("模型提供方", selection: $provider) {
                        Text("Antigravity").tag("antigravity")
                        Text("Claude Code").tag("claude-code")
                        Text("Anthropic").tag("anthropic")
                        Text("DeepSeek").tag("deepseek")
                        Text("OpenAI 兼容").tag("openai-compatible")
                    }
                    .pickerStyle(.menu)

                    labeledInput("模型名称", text: $modelName)
                    if provider == "openai-compatible" || provider == "deepseek" {
                        labeledInput("Base URL", text: $baseUrl)
                    }
                    labeledInput("职务/角色", text: $roleText)
                    labeledInput("分管单位（顿号分隔）", text: $unitsText)
                    labeledInput("业务领域（顿号分隔）", text: $domainsText)
                    labeledInput("无任务默认意见", text: $defaultOpinion)

                    HStack(spacing: 8) {
                        Button(savingSettings ? "保存中…" : "保存设置") {
                            Task { await saveModelAndContext() }
                        }
                        .buttonStyle(OAPrimaryButtonStyle(compact: true))
                        .disabled(savingSettings)

                        Button(testingModel ? "测试中…" : "测试模型") {
                            Task { await runTestModel() }
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                        .disabled(testingModel)

                        Button("总结风格") {
                            Task { await runSummarizeStyle() }
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                    }
                } else {
                    Text("正在加载服务端配置…")
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.muted)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("oa.settings.section.model")
    }

    // MARK: - 4. API Keys (Write-only, never echoes plaintext)

    private var apiKeysCard: some View {
        OACard {
            VStack(alignment: .leading, spacing: 10) {
                Text("API 密钥管理")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                Text("仅写入本机 secrets/llm-keys.json，界面绝不回显明文密钥。")
                    .font(OATypography.meta)
                    .foregroundStyle(tokens.muted)

                if let keys = settings?.keys {
                    ForEach(knownKeys, id: \.self) { env in
                        let state = keys[env] ?? "none"
                        HStack {
                            Text(env)
                                .font(OATypography.mono)
                                .foregroundStyle(tokens.fg2)
                            Spacer()
                            OABadge(
                                state == "env" ? "环境变量" : (state == "saved" ? "本机已保存" : "未设置"),
                                tone: state == "none" ? .neutral : .ok,
                                isCompactTag: true
                            )
                        }
                    }
                }

                Picker("选择密钥变量", selection: $selectedKeyEnv) {
                    ForEach(knownKeys, id: \.self) { Text($0).tag($0) }
                }
                .pickerStyle(.menu)

                HStack(spacing: 8) {
                    SecureField("输入新密钥（留空不修改）", text: $keyInput)
                        .textFieldStyle(.roundedBorder)
                        .font(OATypography.small)

                    Button(savingKey ? "保存中…" : "保存密钥") {
                        Task { await saveApiKey() }
                    }
                    .buttonStyle(OAPrimaryButtonStyle(compact: true))
                    .disabled(savingKey || keyInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("oa.settings.section.keys")
    }

    // MARK: - 5. OCR & ASR

    private var ocrAndAsrCard: some View {
        OACard {
            VStack(alignment: .leading, spacing: 8) {
                Text("手写识别与语音转写")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                if let settings {
                    Toggle("启用 PaddleOCR 手写复识别", isOn: $paddleEnabled)
                        .font(OATypography.small)
                        .tint(tokens.accent)
                    row(label: "Fun-ASR 环境", value: settings.system.asr.python_exists && settings.system.asr.models_exists ? "就绪" : "未就绪")
                    row(label: "FFprobe / 音频目录", value: settings.system.audio.ffprobe_exists ? "已配置" : "未配置")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("oa.settings.section.ocr")
    }

    // MARK: - 6. Google Integration

    private var googleIntegrationCard: some View {
        OACard {
            VStack(alignment: .leading, spacing: 8) {
                Text("Google Docs / Tasks 集成")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                row(label: "Google Docs 云同步", value: (googleDocsStatus?.authorized ?? false) ? "已授权" : "未授权")
                row(label: "Google Tasks 督办", value: (googleTasksStatus?.authorized ?? false) ? "已授权" : "未授权")
                Text("首次 OAuth 网页授权请在 Mac 工作台设置页完成。")
                    .font(OATypography.meta)
                    .foregroundStyle(tokens.muted)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("oa.settings.section.google")
    }

    // MARK: - 7. Security & Local Cache

    private var securityAndCacheCard: some View {
        OACard {
            VStack(alignment: .leading, spacing: 12) {
                Text("安全与本地加密缓存")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                Text("审批通过本机设备密钥直接签名提交，无需 Face ID / Touch ID 二次验证；离线草稿缓存采用受保护目录并在 24 小时后自动失效。")
                    .font(OATypography.meta)
                    .foregroundStyle(tokens.muted)

                Toggle("启用本机加密缓存（24 小时自动过期）", isOn: Binding(
                    get: { model.cacheEnabled },
                    set: { model.setCacheEnabled($0) }
                ))
                .font(OATypography.small)
                .foregroundStyle(tokens.fg)
                .tint(tokens.accent)
                .accessibilityIdentifier("oa.settings.cache_toggle")

                HStack {
                    OABadge(model.skipBiometricLock ? "测试模式跳过锁屏" : "Face ID 锁屏已启用", tone: .accent, isCompactTag: true)
                    Spacer()
                    Button("清除本地缓存") {
                        Task {
                            let ok = await model.confirm(
                                title: "确认清除本地缓存",
                                message: "清除后将移除本机离线缓存数据，确定继续吗？",
                                confirmLabel: "清除",
                                cancelLabel: "取消",
                                danger: true
                            )
                            if ok {
                                model.cache.clear()
                                model.showToast("已清除本地加密缓存", tone: .ok)
                            }
                        }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                    .accessibilityIdentifier("oa.settings.cache_clear")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("oa.settings.section.security")
    }

    // MARK: - 8. Devices & Pairing

    private var devicesCard: some View {
        OACard {
            VStack(alignment: .leading, spacing: 10) {
                Text("移动设备与配对管理")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                if let p = model.api.pairing {
                    row(label: "当前账号", value: p.user)
                    row(label: "本机设备 ID", value: p.deviceId)
                    row(label: "工作台地址", value: p.baseURL, valueId: "oa.settings.server_url")
                }

                if !devices.isEmpty {
                    Divider()
                    ForEach(devices) { dev in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(dev.name).font(OATypography.small.weight(.semibold))
                                Text("\(dev.platform) · \(dev.push ? "推送已启用" : "无推送")")
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.muted)
                            }
                            Spacer()
                            if dev.revoked_at != nil {
                                OABadge("已吊销", tone: .neutral, isCompactTag: true)
                            } else {
                                OABadge("有效", tone: .ok, isCompactTag: true)
                            }
                        }
                    }
                }

                HStack(spacing: 10) {
                    Button("测试推送") {
                        Task {
                            if let r = try? await model.api.testPush() {
                                model.showToast("推送已发送 \(r.sent) 台设备", tone: .ok)
                            }
                        }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))

                    Button("解除设备配对") {
                        Task {
                            let ok = await model.confirm(
                                title: "确认解除配对",
                                subtitle: "解除后需重新扫码配对",
                                message: "解除配对将清除本机设备密钥与离线缓存，确定继续吗？",
                                confirmLabel: "解除配对",
                                cancelLabel: "取消",
                                danger: true
                            )
                            if ok { model.unpair() }
                        }
                    }
                    .buttonStyle(OADangerButtonStyle(compact: true))
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("oa.settings.section.devices")
    }

    // MARK: - 9. System Readonly Status

    private var systemReadonlyCard: some View {
        OACard(secondarySurface: true) {
            VStack(alignment: .leading, spacing: 8) {
                Text("系统运行状态总览（只读）")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                if let settings {
                    row(label: "安全隔离模式", value: settings.system.security.enabled ? settings.system.security.processing_mode : "已关闭")
                    row(label: "定时抓取与提醒", value: settings.system.reminders.enabled ? "每日 \(settings.system.reminders.daily_at)" : "未启用")
                    row(label: "数据库保留备份", value: "\(settings.system.backup.keep) 份")
                    row(label: "配置文件路径", value: settings.readonly.config_file)
                } else {
                    Text("等待同步系统状态…")
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.muted)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("oa.settings.section.system")
    }

    // MARK: - Helpers & Actions

    private func labeledInput(_ label: String, text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label).font(OATypography.meta).foregroundStyle(tokens.muted)
            TextField(label, text: text)
                .textFieldStyle(.roundedBorder)
                .font(OATypography.small)
        }
    }

    private func row(label: String, value: String, valueId: String? = nil) -> some View {
        HStack {
            Text(label)
                .font(OATypography.small)
                .foregroundStyle(tokens.muted)
            Spacer()
            if let valueId {
                Text(value)
                    .font(OATypography.mono)
                    .foregroundStyle(tokens.fg2)
                    .lineLimit(1)
                    .accessibilityIdentifier(valueId)
            } else {
                Text(value)
                    .font(OATypography.mono)
                    .foregroundStyle(tokens.fg2)
                    .lineLimit(1)
            }
        }
    }

    private func loadAllSettings() async {
        if let s = try? await model.api.settings() {
            applySettings(s)
        }
        if let d = try? await model.api.devices() {
            devices = d.devices
        }
        googleDocsStatus = try? await model.api.googleDocsSetupStatus()
        googleTasksStatus = try? await model.api.googleTasksSetupStatus()
    }

    private func applySettings(_ s: SettingsViewResponse) {
        settings = s
        provider = s.llm.provider
        modelName = s.llm.model
        baseUrl = s.llm.base_url
        apiKeyEnv = s.llm.api_key_env
        roleText = s.context.role
        unitsText = s.context.supervised_units.joined(separator: "、")
        domainsText = s.context.domains.joined(separator: "、")
        defaultOpinion = s.context.default_opinion_when_no_task
        paddleEnabled = s.ocr.paddle.enabled
    }

    private func saveModelAndContext() async {
        savingSettings = true
        defer { savingSettings = false }
        let splitTags = { (s: String) in
            s.split { $0 == "、" || $0 == "," || $0 == "，" }
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .filter { !$0.isEmpty }
        }
        let patch = SettingsPatch(
            llm: SettingsPatch.LLMPatch(
                provider: provider,
                model: modelName,
                base_url: baseUrl.isEmpty ? nil : baseUrl,
                api_key_env: apiKeyEnv.isEmpty ? nil : apiKeyEnv
            ),
            context: SettingsPatch.ContextPatch(
                role: roleText,
                supervised_units: splitTags(unitsText),
                domains: splitTags(domainsText),
                default_opinion_when_no_task: defaultOpinion
            ),
            ocr: SettingsPatch.OCRPatch(
                paddle: SettingsPatch.PaddlePatch(enabled: paddleEnabled)
            )
        )
        do {
            let updated = try await model.api.updateSettings(patch)
            applySettings(updated)
            model.showToast("设置已保存生效", tone: .ok)
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func runTestModel() async {
        testingModel = true
        defer { testingModel = false }
        do {
            let res = try await model.api.testSettings()
            model.showToast(res.ok ? "模型连通正常（\(res.ms)ms）" : "模型测试失败：\(res.message)", tone: res.ok ? .ok : .bad)
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func runSummarizeStyle() async {
        do {
            let res = try await model.api.summarizeStyle()
            model.showToast("已基于 \(res.edits) 条修改提炼 \(res.rules.count) 条批阅习惯", tone: .ok)
            await loadAllSettings()
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func saveApiKey() async {
        savingKey = true
        defer { savingKey = false }
        do {
            let updated = try await model.api.setApiKey(env: selectedKeyEnv, key: keyInput.trimmingCharacters(in: .whitespacesAndNewlines))
            keyInput = ""
            applySettings(updated)
            model.showToast("已保存 \(selectedKeyEnv)", tone: .ok)
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }
}
