import SwiftUI

struct UnifiedSettingsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(spacing: 14) {
                        appearanceCard
                            .id("sec-appearance")
                        connectionAndLoginCard
                            .id("sec-connection")
                        securityAndCacheCard
                            .id("sec-security")
                        pairingCard
                            .id("sec-devices")
                        upcomingSectionsCard
                            .id("sec-system")
                    }
                    .padding(16)
                }
                .onAppear {
                    scrollToPendingAnchor(proxy: proxy)
                }
                .onChange(of: model.pendingSectionAnchor) { _, _ in
                    scrollToPendingAnchor(proxy: proxy)
                }
                .onChange(of: model.tab) { _, newTab in
                    if newTab == .settings {
                        scrollToPendingAnchor(proxy: proxy)
                    }
                }
            }
        }
        .accessibilityIdentifier("oa.settings.view")
    }

    private func scrollToPendingAnchor(proxy: ScrollViewProxy) {
        guard model.tab == .settings,
              let raw = model.pendingSectionAnchor,
              !raw.isEmpty else {
            return
        }
        let targetId = raw.hasPrefix("sec-") ? raw : "sec-\(raw)"
        withAnimation(.oaInteractive) {
            proxy.scrollTo(targetId, anchor: .top)
        }
        model.pendingSectionAnchor = nil
    }

    // MARK: - Appearance (3 Themes)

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
                                Image(systemName: "checkmark.circle.fill")
                                    .foregroundStyle(tokens.accent)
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

    // MARK: - Connection & Login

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

    // MARK: - Security & Local Cache

    private var securityAndCacheCard: some View {
        OACard {
            VStack(alignment: .leading, spacing: 12) {
                Text("安全与本地加密缓存")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                Text("审批签名需通过本机 Face ID / Touch ID 验证；离线草稿缓存采用受保护目录并在 24 小时后自动失效。")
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

    // MARK: - Device Pairing

    private var pairingCard: some View {
        OACard {
            VStack(alignment: .leading, spacing: 10) {
                Text("当前配对设备")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                if let p = model.api.pairing {
                    row(label: "账号", value: p.user)
                    row(label: "设备 ID", value: p.deviceId)
                    row(label: "工作台地址", value: p.baseURL, valueId: "oa.settings.server_url")
                }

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
                        if ok {
                            model.unpair()
                        }
                    }
                }
                .buttonStyle(OADangerButtonStyle(compact: true))
                .padding(.top, 4)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("oa.settings.section.devices")
    }

    // MARK: - M5 Placeholder Sections

    private var upcomingSectionsCard: some View {
        OACard(secondarySurface: true) {
            VStack(alignment: .leading, spacing: 8) {
                Text("工作台高级配置（M5 扩展）")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)
                Text("模型与 API 密钥、批阅上下文与风格学习、OCR 与语音转写、Google Docs / Tasks 集成及多设备推送管理将在 M5 阶段接入。")
                    .font(OATypography.meta)
                    .foregroundStyle(tokens.muted)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("oa.settings.section.system")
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
}
