import SwiftUI

struct MainShellView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    var body: some View {
        ZStack(alignment: .top) {
            tokens.bg.ignoresSafeArea()

            VStack(spacing: 0) {
                topBar

                if model.dueCount > 0 {
                    dueBanner
                }

                Group {
                    switch model.tab {
                    case .review:
                        NavigationStack { ReviewWorkbenchView() }
                    case .tasks:
                        NavigationStack { TasksLedgerView() }
                    case .assistant:
                        NavigationStack { MaterialsView() }
                    case .kb:
                        NavigationStack { KnowledgeBaseView() }
                    case .weekly:
                        NavigationStack { WeeklyUsageView() }
                    case .settings:
                        NavigationStack { UnifiedSettingsView() }
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)

                mobileBottomBar
            }

            if !model.toasts.isEmpty {
                OAToastOverlay(toasts: model.toasts) { id in
                    model.triggerToastAction(id)
                }
                .padding(.top, 54)
                .zIndex(50)
            }

            if let confirmRequest = model.pendingConfirm {
                OAConfirmModalHost(request: confirmRequest) { accepted in
                    model.resolveConfirm(accepted)
                }
                .zIndex(100)
            }
        }
        .sheet(isPresented: $model.showReminderCenter) {
            ReminderCenterView()
                .environmentObject(model)
                .environment(\.oaTheme, model.theme)
                .environment(\.oaTokens, model.theme.tokens)
                .preferredColorScheme(model.theme.colorScheme)
        }
        .sheet(isPresented: $model.showLogin) {
            LoginView()
                .environmentObject(model)
                .environment(\.oaTheme, model.theme)
                .environment(\.oaTokens, model.theme.tokens)
                .preferredColorScheme(model.theme.colorScheme)
        }
    }

    // MARK: - Top Bar

    private var topBar: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                HStack(spacing: 8) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(tokens.gradient)
                            .frame(width: 30, height: 30)
                        Text("阅")
                            .font(.system(size: 14, weight: .bold))
                            .foregroundStyle(tokens.accentFg)
                    }

                    VStack(alignment: .leading, spacing: 1) {
                        Text("公文工作台")
                            .font(.system(size: 15, weight: .bold))
                            .foregroundStyle(tokens.fg)
                            .lineLimit(1)
                            .accessibilityIdentifier("oa.topbar.title")
                        if let user = model.me?.user, !user.isEmpty {
                            Text(user)
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(tokens.muted)
                                .lineLimit(1)
                        }
                    }
                }

                Spacer(minLength: 4)

                Button {
                    Task { await model.checkConnectionStatus() }
                } label: {
                    HStack(spacing: 5) {
                        OAStatusDot(tone: model.connectionState.tone, size: 7)
                        Text(compactConnectionLabel)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(tokens.fg2)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(tokens.surface2)
                    .clipShape(Capsule())
                    .overlay(
                        Capsule().stroke(tokens.line, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("oa.topbar.status")

                themeSegmentedControl

                ZStack(alignment: .topTrailing) {
                    Button {
                        model.showReminderCenter = true
                    } label: {
                        Image(systemName: model.totalNotificationCount > 0 ? "bell.badge.fill" : "bell")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(tokens.fg2)
                            .frame(width: 32, height: 32)
                            .background(tokens.surface2)
                            .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .stroke(tokens.line, lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("oa.topbar.bell")

                    if model.totalNotificationCount > 0 {
                        Text("\(model.totalNotificationCount)")
                            .font(.system(size: 10, weight: .bold))
                            .monospacedDigit()
                            .foregroundStyle(Color.white)
                            .padding(.horizontal, 4.5)
                            .padding(.vertical, 1)
                            .background(tokens.bad)
                            .clipShape(Capsule())
                            .offset(x: 4, y: -4)
                            .allowsHitTesting(false)
                            .accessibilityIdentifier("oa.topbar.badge.notif")
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(tokens.glass)

            Rectangle()
                .fill(tokens.line)
                .frame(height: 1)
        }
    }

    private var compactConnectionLabel: String {
        switch model.connectionState {
        case .checking: return "检查中"
        case .connected: return "已连接"
        case .loginRequired: return "需登录"
        case .error: return "异常"
        }
    }

    private var themeSegmentedControl: some View {
        HStack(spacing: 2) {
            ForEach(OATheme.allCases) { option in
                let isSelected = model.theme == option
                Button {
                    withAnimation(.oaInteractive) {
                        model.setTheme(option)
                    }
                } label: {
                    Text(option.shortLabel)
                        .font(.system(size: 10.5, weight: isSelected ? .semibold : .medium))
                        .foregroundStyle(isSelected ? tokens.fg : tokens.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 4)
                        .background(isSelected ? tokens.surface : Color.clear)
                        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("oa.topbar.theme.\(option.rawValue)")
            }
        }
        .padding(2)
        .background(tokens.surface2)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(tokens.line, lineWidth: 1)
        )
    }

    // MARK: - Due Banner

    private var dueBanner: some View {
        Button {
            model.showReminderCenter = true
        } label: {
            HStack(spacing: 8) {
                OAStatusDot(tone: model.overdueCount > 0 ? .bad : .warn, size: 7)
                Text("有 \(model.dueCount) 件督办事项需关注（逾期 \(model.overdueCount) · 临期 \(model.soonCount)）")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(tokens.fg2)
                    .lineLimit(1)
                Spacer()
                Text("查看")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(tokens.accent)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(model.overdueCount > 0 ? tokens.badSoft : tokens.warnSoft)
        }
        .buttonStyle(.plain)
    }

    // MARK: - Custom 6-Tab Bottom Dock

    private var mobileBottomBar: some View {
        VStack(spacing: 0) {
            Rectangle()
                .fill(tokens.line)
                .frame(height: 1)

            HStack(spacing: 0) {
                ForEach(OATab.allCases) { tab in
                    let isSelected = model.tab == tab
                    ZStack(alignment: .top) {
                        Button {
                            withAnimation(.oaInteractive) {
                                model.navigate(to: tab)
                            }
                        } label: {
                            VStack(spacing: 3) {
                                Image(systemName: tab.systemImage)
                                    .font(.system(size: 16, weight: isSelected ? .semibold : .regular))
                                    .frame(height: 20)

                                Text(tab.shortTitle)
                                    .font(.system(size: 10.5, weight: isSelected ? .semibold : .medium))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(isSelected ? tokens.accent : tokens.muted)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier(tab.accessibilityId)

                        if tab == .review && model.reviewBadgeCount > 0 {
                            Text("\(model.reviewBadgeCount)")
                                .font(.system(size: 9.5, weight: .bold))
                                .monospacedDigit()
                                .foregroundStyle(Color.white)
                                .padding(.horizontal, 4)
                                .padding(.vertical, 0.5)
                                .background(tokens.accent)
                                .clipShape(Capsule())
                                .offset(x: 12, y: 4)
                                .allowsHitTesting(false)
                                .accessibilityIdentifier("oa.topbar.badge.review")
                        } else if tab == .tasks && model.showTasksMobileDot {
                            Circle()
                                .fill(tokens.bad)
                                .frame(width: 7, height: 7)
                                .offset(x: 10, y: 6)
                                .allowsHitTesting(false)
                                .accessibilityIdentifier("oa.topbar.badge.tasks")
                        }
                    }
                    .frame(maxWidth: .infinity)
                }
            }
            .padding(.horizontal, 4)
            .background(tokens.glass)
        }
    }
}
