import SwiftUI

struct AssistantLockView<Content: View>: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens
    @Environment(\.scenePhase) private var phase

    @State private var unlocked = false
    @State private var authenticating = false
    @State private var authError: String?

    @ViewBuilder var content: () -> Content

    var body: some View {
        ZStack {
            if model.skipBiometricLock || unlocked {
                content()
                    .overlay {
                        if AppModel.shouldShowPrivacyCover(
                            phase: phase,
                            unlocked: unlocked,
                            isBiometricAuthenticating: model.isBiometricAuthenticating || authenticating,
                            skipBiometricLock: model.skipBiometricLock
                        ) {
                            privacyCover
                        }
                    }
            } else {
                lockScreen
            }
        }
        .task {
            if model.skipBiometricLock {
                unlocked = true
            } else {
                await unlock()
            }
        }
        .onChange(of: phase) { _, value in
            lockIfNeeded(for: value, isBiometricAuthenticating: model.isBiometricAuthenticating || authenticating)
        }
        .onChange(of: model.isBiometricAuthenticating) { _, value in
            lockIfNeeded(for: phase, isBiometricAuthenticating: value || authenticating)
        }
        .onChange(of: authenticating) { _, value in
            lockIfNeeded(for: phase, isBiometricAuthenticating: model.isBiometricAuthenticating || value)
        }
    }

    private func lockIfNeeded(for scenePhase: ScenePhase, isBiometricAuthenticating: Bool) {
        if AppModel.shouldLockOnScenePhase(
            scenePhase,
            isBiometricAuthenticating: isBiometricAuthenticating,
            skipBiometricLock: model.skipBiometricLock
        ) {
            unlocked = false
        }
    }

    private var lockScreen: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            OACard(padding: 24) {
                VStack(spacing: 16) {
                    ZStack {
                        Circle()
                            .fill(tokens.accentSoft)
                            .frame(width: 64, height: 64)
                        Image(systemName: "lock.shield")
                            .font(.system(size: 28, weight: .semibold))
                            .foregroundStyle(tokens.accent)
                    }

                    Text("工作台已锁定")
                        .font(OATypography.sectionTitle)
                        .foregroundStyle(tokens.fg)

                    Text("为保护公文批阅数据与本地加密缓存，请完成身份验证后继续。")
                        .font(OATypography.small)
                        .foregroundStyle(tokens.muted)
                        .multilineTextAlignment(.center)

                    if let authError, !authError.isEmpty {
                        Text(authError)
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.bad)
                            .multilineTextAlignment(.center)
                    }

                    Button {
                        Task { await unlock() }
                    } label: {
                        Label(authenticating ? "正在验证…" : "解锁工作台", systemImage: "faceid")
                    }
                    .buttonStyle(OAPrimaryButtonStyle(fillWidth: true))
                    .disabled(authenticating)
                    .accessibilityIdentifier("oa.lock.unlock")
                }
                .frame(maxWidth: .infinity)
            }
            .frame(maxWidth: 380)
            .padding(.horizontal, 20)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("oa.lock.view")
    }

    private var privacyCover: some View {
        ZStack {
            tokens.bg.opacity(0.92).ignoresSafeArea()
            Rectangle()
                .fill(.ultraThinMaterial)
                .ignoresSafeArea()
            VStack(spacing: 10) {
                Image(systemName: "lock.shield")
                    .font(.system(size: 28, weight: .semibold))
                    .foregroundStyle(tokens.accent)
                Text("公文工作台隐私保护中")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)
            }
        }
        .allowsHitTesting(false)
    }

    private func unlock() async {
        guard !model.skipBiometricLock else {
            unlocked = true
            return
        }
        guard !authenticating else { return }
        authenticating = true
        authError = nil
        defer { authenticating = false }
        do {
            try await model.authenticateForUnlock()
            unlocked = true
        } catch {
            unlocked = false
            authError = error.localizedDescription
        }
    }
}
