import SwiftUI

struct LoginView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens
    @Environment(\.dismiss) private var dismiss

    @State private var step: LoginStep?
    @State private var otp = ""
    @State private var busy = false
    @State private var didSendCancel = false
    @State private var message = "OA 登录已失效。账号密码由虚拟机 Chrome 已保存的密码自动填充；动态密码会发到你的手机。"

    private var trimmedOtp: String {
        otp.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        NavigationStack {
            ZStack(alignment: .bottom) {
                tokens.bg.ignoresSafeArea()
                ScrollView {
                    VStack(spacing: 14) {
                        OACard {
                            VStack(alignment: .leading, spacing: 10) {
                                Text("OA 登录验证")
                                    .font(OATypography.cardTitle)
                                    .foregroundStyle(tokens.fg)
                                Text(message)
                                    .font(OATypography.small)
                                    .foregroundStyle(tokens.fg2)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }

                        if step?.state == "otp_required" {
                            OACard {
                                VStack(alignment: .leading, spacing: 12) {
                                    Button("发送动态密码到手机") {
                                        go("sendotp")
                                    }
                                    .buttonStyle(OAGhostButtonStyle(fillWidth: true))
                                    .disabled(busy)
                                    .accessibilityIdentifier("oa.login.sendotp")

                                    if step?.otp_sent == true {
                                        TextField("动态密码", text: $otp)
                                            .keyboardType(.numberPad)
                                            .textContentType(.oneTimeCode)
                                            .font(OATypography.body)
                                            .foregroundStyle(tokens.fg)
                                            .padding(.horizontal, 12)
                                            .padding(.vertical, 10)
                                            .background(tokens.surface2)
                                            .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                                    .stroke(tokens.line, lineWidth: 1)
                                            )
                                            .accessibilityIdentifier("oa.login.otp")

                                        Button("提交动态密码") {
                                            go("otp", trimmedOtp)
                                        }
                                        .buttonStyle(OAPrimaryButtonStyle(fillWidth: true))
                                        .disabled(busy || trimmedOtp.count < 4)
                                        .accessibilityIdentifier("oa.login.submit")
                                    }
                                }
                            }
                        } else if step?.state != "logged_in" {
                            OACard {
                                Button(busy ? "正在打开 OA 登录页…" : "登录 OA") {
                                    go("start")
                                }
                                .buttonStyle(OAPrimaryButtonStyle(fillWidth: true))
                                .disabled(busy)
                                .accessibilityIdentifier("oa.login.start")
                            }
                        }
                    }
                    .padding(16)
                }

                if !model.toasts.isEmpty {
                    OAToastOverlay(toasts: model.toasts) { id in
                        model.triggerToastAction(id)
                    }
                    .padding(.bottom, 12)
                    .zIndex(120)
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("oa.login.sheet")
            .navigationTitle("登录 OA")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") {
                        cancelOtpIfNeeded()
                        dismiss()
                    }
                    .accessibilityIdentifier("oa.login.cancel")
                }
            }
            .onDisappear {
                cancelOtpIfNeeded()
            }
        }
    }

    private func cancelOtpIfNeeded() {
        guard !didSendCancel, step?.state == "otp_required" else { return }
        didSendCancel = true
        let api = model.api
        Task { _ = try? await api.login("cancel", otp: nil) }
    }

    private func go(_ s: String, _ code: String? = nil) {
        busy = true
        Task {
            do {
                let r = try await model.api.login(s, otp: code)
                step = r.login
                if let m = r.login?.message, !m.isEmpty {
                    message = m
                }
                if r.login?.state == "logged_in" {
                    message = "已登录 OA。"
                    model.error = nil
                    model.connectionState = .connected(accountName: model.me?.user)
                    model.showToast("已登录 OA", tone: .ok)
                    await model.refreshAll()
                    try? await Task.sleep(for: .seconds(0.6))
                    dismiss()
                }
                otp = ""
            } catch {
                message = error.localizedDescription
            }
            busy = false
        }
    }
}
