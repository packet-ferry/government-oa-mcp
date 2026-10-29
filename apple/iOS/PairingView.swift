// 配对：扫描工作台“设置 → 移动设备 → 配对新设备”显示的二维码。
import AVFoundation
import SwiftUI
import VisionKit

struct PairingView: View {
    @EnvironmentObject var model: AppModel
    @State private var scanning = false
    @State private var busy = false
    @State private var message: String?
    @State private var name = UIDevice.current.name

    var body: some View {
        NavigationStack {
            VStack(spacing: 20) {
                Image(systemName: "seal")
                    .font(.system(size: 54))
                    .foregroundStyle(Theme.red)
                    .overlay(Text("阅").font(Theme.title(22)).foregroundStyle(Theme.red))
                Text("公文批阅").font(Theme.title(26))
                Text("在 Mac 工作台打开“设置 → 移动设备 → 配对新设备”，用本机扫描二维码。配对后，本机会在安全芯片中生成专用密钥；批准公文时需要 Face ID。")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal)
                TextField("设备名称", text: $name)
                    .textFieldStyle(.roundedBorder)
                    .padding(.horizontal, 40)
                Button {
                    scanning = true
                } label: {
                    Label(busy ? "正在配对…" : "扫码配对", systemImage: "qrcode.viewfinder").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .padding(.horizontal, 40)
                .disabled(busy || !DataScannerViewController.isSupported)
                if !DataScannerViewController.isSupported { Text("本机不支持扫码（模拟器）").font(.footnote).foregroundStyle(.secondary) }
                #if targetEnvironment(simulator)
                Button("粘贴配对内容（模拟器调试）") { if let t = UIPasteboard.general.string { pair(t) } }.font(.footnote)
                #endif
                if let message { Text(message).font(.footnote).foregroundStyle(.red).padding(.horizontal) }
                Text("需要已连上 Tailscale，且 Mac 上的工作台正在运行。").font(.footnote).foregroundStyle(.secondary)
            }
            .padding()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.paper)
            .sheet(isPresented: $scanning) {
                QRScanner { text in
                    scanning = false
                    pair(text)
                }
                .ignoresSafeArea()
            }
        }
    }

    private func pair(_ text: String) {
        guard let d = text.data(using: .utf8), let p = try? JSONDecoder().decode(PairingPayload.self, from: d), p.v == 1 else {
            message = "不是工作台的配对二维码"
            return
        }
        busy = true
        message = nil
        Task {
            do {
                try await APIClient.shared.register(payload: p, name: name.isEmpty ? "iPhone" : name)
                model.paired = true
                model.start()
            } catch {
                message = error.localizedDescription
            }
            busy = false
        }
    }
}

/// VisionKit 扫码
struct QRScanner: UIViewControllerRepresentable {
    let onCode: (String) -> Void

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let vc = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], qualityLevel: .balanced, isHighlightingEnabled: true)
        vc.delegate = context.coordinator
        try? vc.startScanning()
        return vc
    }

    func updateUIViewController(_ vc: DataScannerViewController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode) }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let onCode: (String) -> Void
        var done = false
        init(onCode: @escaping (String) -> Void) { self.onCode = onCode }
        func dataScanner(_ s: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            guard !done else { return }
            for item in items {
                if case .barcode(let b) = item, let v = b.payloadStringValue {
                    done = true
                    s.stopScanning()
                    onCode(v)
                    return
                }
            }
        }
    }
}
