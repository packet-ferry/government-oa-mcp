import AVFoundation
import SwiftUI
import VisionKit

struct PairingView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    @State private var scanning = false
    @State private var busy = false
    @State private var message: String?
    @State private var name = UIDevice.current.name

    var body: some View {
        NavigationStack {
            ZStack {
                tokens.bg.ignoresSafeArea()
                ScrollView {
                    VStack(spacing: 18) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .fill(tokens.gradient)
                                .frame(width: 64, height: 64)
                            Text("阅")
                                .font(.system(size: 28, weight: .bold))
                                .foregroundStyle(tokens.accentFg)
                        }
                        .padding(.top, 24)

                        Text("公文工作台")
                            .font(.system(size: 24, weight: .bold))
                            .foregroundStyle(tokens.fg)

                        OACard {
                            VStack(alignment: .leading, spacing: 14) {
                                Text("设备扫码配对")
                                    .font(OATypography.cardTitle)
                                    .foregroundStyle(tokens.fg)

                                Text("在 Mac 工作台打开“设置 → 移动设备 → 配对新设备”，用本机扫描二维码。配对后，本机会在安全芯片中生成专用密钥；批准公文时需要 Face ID。")
                                    .font(OATypography.small)
                                    .foregroundStyle(tokens.muted)
                                    .fixedSize(horizontal: false, vertical: true)

                                VStack(alignment: .leading, spacing: 6) {
                                    Text("设备名称")
                                        .font(OATypography.meta)
                                        .foregroundStyle(tokens.muted)
                                    TextField("设备名称", text: $name)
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
                                        .accessibilityIdentifier("oa.pairing.name")
                                }

                                Button {
                                    scanning = true
                                } label: {
                                    Label(busy ? "正在配对…" : "扫码配对", systemImage: "qrcode.viewfinder")
                                }
                                .buttonStyle(OAPrimaryButtonStyle(fillWidth: true))
                                .disabled(busy || !DataScannerViewController.isSupported)

                                if !DataScannerViewController.isSupported {
                                    Text("本机不支持扫码（模拟器）")
                                        .font(OATypography.meta)
                                        .foregroundStyle(tokens.muted)
                                }

                                #if targetEnvironment(simulator)
                                Button("粘贴配对内容（模拟器调试）") {
                                    if let t = UIPasteboard.general.string,
                                       !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                        pair(t)
                                    } else {
                                        message = "剪贴板为空，请先复制配对二维码内容"
                                    }
                                }
                                .buttonStyle(OAGhostButtonStyle(compact: true, fillWidth: true))
                                .accessibilityIdentifier("oa.pairing.paste")
                                #endif

                                if let message, !message.isEmpty {
                                    Text(message)
                                        .font(OATypography.meta)
                                        .foregroundStyle(tokens.bad)
                                        .accessibilityIdentifier("oa.pairing.error")
                                }
                            }
                        }

                        Text("需要已连上 Tailscale，且 Mac 上的工作台正在运行。")
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.muted)
                            .multilineTextAlignment(.center)
                    }
                    .padding(20)
                    .frame(maxWidth: 460)
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("oa.pairing.view")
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
        guard let d = text.data(using: .utf8),
              let p = try? JSONDecoder().decode(PairingPayload.self, from: d),
              p.v == 1 else {
            message = "不是工作台的配对二维码"
            return
        }
        busy = true
        message = nil
        let deviceName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            do {
                try await model.api.register(payload: p, name: deviceName.isEmpty ? "iPhone" : deviceName)
                model.paired = true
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
        let vc = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced,
            isHighlightingEnabled: true
        )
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
