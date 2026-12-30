import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

struct MainShellView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens
    @State private var visitedTabs: Set<OATab> = []

    private func dismissKeyboard() {
        #if canImport(UIKit)
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        #endif
    }

    static func compactConnectionLabel(for state: OAConnectionBadgeState) -> String {
        switch state {
        case .checking: return "检查中"
        case .connected: return "OA 已连接"
        case .loginRequired: return "OA 未登录"
        case .error: return "连接异常"
        }
    }

    var body: some View {
        ZStack(alignment: .top) {
            tokens.bg.ignoresSafeArea()

            VStack(spacing: 0) {
                topBar
                    .contentShape(Rectangle())
                    .simultaneousGesture(TapGesture().onEnded { dismissKeyboard() })

                if model.dueCount > 0 {
                    dueBanner
                        .contentShape(Rectangle())
                        .simultaneousGesture(TapGesture().onEnded { dismissKeyboard() })
                }

                ZStack {
                    tabContainer(.review) { NavigationStack { ReviewWorkbenchView() } }
                    tabContainer(.tasks) { NavigationStack { TasksLedgerView() } }
                    tabContainer(.kb) { NavigationStack { KnowledgeBaseView() } }
                    tabContainer(.weekly) { NavigationStack { WeeklyUsageView() } }
                    tabContainer(.settings) { NavigationStack { UnifiedSettingsView() } }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)

                mobileBottomBar
            }

            if model.showReminderCenter {
                ReminderCenterView()
                    .zIndex(90)
            }

            if let confirmRequest = model.pendingConfirm {
                OAConfirmModalHost(request: confirmRequest) { accepted in
                    model.resolveConfirm(accepted)
                }
                .zIndex(100)
            }

            if !model.toasts.isEmpty && !model.showLogin {
                OAToastOverlay(toasts: model.toasts) { id in
                    model.triggerToastAction(id)
                }
                .padding(.top, 54)
                .zIndex(120)
            }
        }
        .animation(.oaFadeUp, value: model.showReminderCenter)
        .onAppear {
            visitedTabs.insert(model.tab)
            model.start()
        }
        .onChange(of: model.tab) { _, newTab in
            dismissKeyboard()
            visitedTabs.insert(newTab)
        }
        .sheet(isPresented: $model.showLogin) {
            LoginView()
                .environmentObject(model)
                .environment(\.oaTheme, model.theme)
                .environment(\.oaTokens, model.theme.tokens)
                .preferredColorScheme(model.theme.colorScheme)
        }
    }

    @ViewBuilder
    private func tabContainer<Content: View>(_ tab: OATab, @ViewBuilder content: () -> Content) -> some View {
        if visitedTabs.contains(tab) || model.tab == tab {
            let active = model.tab == tab
            content()
                .opacity(active ? 1 : 0)
                .allowsHitTesting(active)
                .accessibilityHidden(!active)
                .zIndex(active ? 1 : 0)
        }
    }

    // MARK: - Top Bar

    private var topBar: some View {
        VStack(spacing: 0) {
            HStack(spacing: 5) {
                HStack(spacing: 6) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(tokens.gradient)
                            .frame(width: 28, height: 28)
                        Text("阅")
                            .font(.system(size: 13.5, weight: .bold))
                            .foregroundStyle(tokens.accentFg)
                    }

                    VStack(alignment: .leading, spacing: 1) {
                        Text("公文工作台")
                            .font(.system(size: 14.5, weight: .bold))
                            .foregroundStyle(tokens.fg)
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                            .layoutPriority(1)
                            .accessibilityIdentifier("oa.topbar.title")
                        if let user = model.me?.user, !user.isEmpty {
                            Text(user)
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(tokens.muted)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }
                    .frame(minWidth: 0)
                }

                Spacer(minLength: 2)

                Button {
                    Task { await model.checkConnectionStatus() }
                } label: {
                    HStack(spacing: 4) {
                        OAStatusDot(tone: model.connectionState.tone, size: 7)
                        Text(compactConnectionLabel)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(tokens.fg2)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 5)
                    .background(tokens.surface2)
                    .clipShape(Capsule())
                    .overlay(
                        Capsule().stroke(tokens.line, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
                .layoutPriority(1)
                .accessibilityIdentifier("oa.topbar.status")

                themeSegmentedControl
                    .layoutPriority(1)

                ZStack(alignment: .topTrailing) {
                    Button {
                        model.showReminderCenter = true
                    } label: {
                        Image(systemName: model.totalNotificationCount > 0 ? "bell.badge.fill" : "bell")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(tokens.fg2)
                            .frame(width: 31, height: 31)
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
                .layoutPriority(1)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 8)
            .background(tokens.glass)

            Rectangle()
                .fill(tokens.line)
                .frame(height: 1)
        }
    }

    private var compactConnectionLabel: String {
        Self.compactConnectionLabel(for: model.connectionState)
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
                        .foregroundStyle(isSelected ? tokens.accent : tokens.muted)
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 4)
                        .background(isSelected ? tokens.surface : Color.clear)
                        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .shadow(
                            color: isSelected ? tokens.shadowSm.color : .clear,
                            radius: isSelected ? tokens.shadowSm.radius : 0,
                            x: isSelected ? tokens.shadowSm.x : 0,
                            y: isSelected ? tokens.shadowSm.y : 0
                        )
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityRemoveTraits(isSelected ? [] : .isSelected)
                .accessibilityValue(isSelected ? "1" : "0")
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
                                .accessibilityElement(children: .ignore)
                                .accessibilityLabel("督办提醒")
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
