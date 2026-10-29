// 我的：连接与设备信息、OA 登录、解除配对。
import SwiftUI

struct MeView: View {
    @EnvironmentObject var model: AppModel
    @State private var confirmUnpair = false

    var body: some View {
        Form {
            Section("连接") {
                LabeledContent("工作台", value: APIClient.shared.pairing?.baseURL.replacingOccurrences(of: "https://", with: "") ?? "—")
                LabeledContent("账号", value: model.me?.user ?? "—")
                LabeledContent("本设备", value: model.me?.device.name ?? "—")
                LabeledContent("批阅模型", value: model.me?.model ?? "—")
                Button("刷新") { Task { await model.refreshAll() } }
            }
            Section("OA") {
                Button("登录 OA") { model.showLogin = true }
            }
            Section {
                Button("解除配对", role: .destructive) { confirmUnpair = true }
            } footer: {
                Text("解除配对会删除本机密钥；Mac 工作台的“设置 → 移动设备”中也可以吊销本设备。")
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.paper)
        .navigationTitle("我的")
        .confirmationDialog("解除配对？", isPresented: $confirmUnpair, titleVisibility: .visible) {
            Button("解除配对", role: .destructive) { model.unpair() }
        }
        .overlay(alignment: .top) { ErrorBanner() }
    }
}
