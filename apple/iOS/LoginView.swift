// OA 登录：Mac 端用 Chrome 已保存的密码自动填充，动态密码发到手机后在这里输入。
import SwiftUI

struct LoginView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var step: LoginStep?
    @State private var otp = ""
    @State private var busy = false
    @State private var message = "OA 登录已失效。账号密码由虚拟机 Chrome 已保存的密码自动填充；动态密码会发到你的手机。"

    var body: some View {
        NavigationStack {
            Form {
                Section { Text(message).font(.footnote) }
                if step?.state == "otp_required" {
                    Section {
                        Button("发送动态密码到手机") { go("sendotp") }.disabled(busy)
                        if step?.otp_sent == true {
                            TextField("动态密码", text: $otp).keyboardType(.numberPad).textContentType(.oneTimeCode)
                            Button("提交动态密码") { go("otp", otp) }.disabled(busy || otp.count < 4)
                        }
                    }
                } else if step?.state != "logged_in" {
                    Section { Button(busy ? "正在打开 OA 登录页…" : "登录 OA") { go("start") }.disabled(busy) }
                }
            }
            .navigationTitle("登录 OA")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") {
                        if step?.state == "otp_required" { Task { _ = try? await APIClient.shared.login("cancel") } }
                        dismiss()
                    }
                }
            }
        }
    }

    private func go(_ s: String, _ code: String? = nil) {
        busy = true
        Task {
            do {
                let r = try await APIClient.shared.login(s, otp: code)
                step = r.login
                if let m = r.login?.message, !m.isEmpty { message = m }
                if r.login?.state == "logged_in" {
                    message = "已登录 OA。"
                    model.error = nil
                    await model.refreshAll()
                    try? await Task.sleep(for: .seconds(1))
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
