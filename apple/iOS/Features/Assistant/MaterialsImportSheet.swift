import SwiftUI
import UniformTypeIdentifiers

enum MaterialImportTab: String, CaseIterable, Hashable {
    case local
    case feishu
    case inbox
    case gemini

    var label: String {
        switch self {
        case .local: return "本地离线"
        case .feishu: return "飞书妙记"
        case .inbox: return "扫描目录"
        case .gemini: return "Gemini"
        }
    }
}

struct MaterialsImportSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens
    @Environment(\.dismiss) private var dismiss

    let onImported: () -> Void

    @State private var tab: MaterialImportTab = .local

    // Local ASR
    @State private var showLocalFilePicker = false
    @State private var localBusy = false
    @State private var localStatus = ""
    @State private var localTranscript = ""
    @State private var localSaveId = ""

    // Feishu
    @State private var feishuUrl = ""
    @State private var feishuBusy = false
    @State private var feishuStatus = ""

    // Inbox
    @State private var inboxId = ""
    @State private var inboxBusy = false

    // Gemini
    @State private var showGeminiFilePicker = false
    @State private var geminiFileUrl: URL?
    @State private var geminiBusy = false
    @State private var geminiStatus = ""
    @State private var geminiTranscript = ""
    @State private var geminiStartSegment = 1

    var body: some View {
        NavigationStack {
            ZStack {
                tokens.bg.ignoresSafeArea()
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        ScrollView(.horizontal, showsIndicators: false) {
                            OASegmentedPicker(
                                options: MaterialImportTab.allCases.map {
                                    OASegmentedOption(value: $0, label: $0.label, accessibilityId: "oa.assistant.import.\($0.rawValue)")
                                },
                                selection: $tab,
                                compact: true
                            )
                        }

                        switch tab {
                        case .local: localTab
                        case .feishu: feishuTab
                        case .inbox: inboxTab
                        case .gemini: geminiTab
                        }
                    }
                    .padding(16)
                }
            }
            .navigationTitle("导入录音或文字素材")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .fileImporter(
                isPresented: $showLocalFilePicker,
                allowedContentTypes: [.audio, .mpeg4Audio, .wav]
            ) { result in
                if case .success(let url) = result {
                    Task { await runLocalTranscribe(url: url) }
                }
            }
            .fileImporter(
                isPresented: $showGeminiFilePicker,
                allowedContentTypes: [.audio, .mpeg4Audio, .wav]
            ) { result in
                if case .success(let url) = result {
                    geminiFileUrl = url
                    geminiStartSegment = 1
                    geminiTranscript = ""
                    geminiStatus = "已选择：\(url.lastPathComponent)"
                }
            }
        }
    }

    private var localTab: some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                Text("支持 14 MB 以内的 M4A、WAV 或 OGG，由 Mac 本机 Fun-ASR-Nano 离线转写。")
                    .font(OATypography.small)
                    .foregroundStyle(tokens.muted)

                Button(localBusy ? "正在本地转写…" : "选择录音文件并转写") {
                    showLocalFilePicker = true
                }
                .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                .disabled(localBusy)

                if !localStatus.isEmpty {
                    Text(localStatus)
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.fg2)
                }

                if !localTranscript.isEmpty {
                    Text(localTranscript)
                        .font(OATypography.small)
                        .foregroundStyle(tokens.fg)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(tokens.surface2)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }

                if !localSaveId.isEmpty {
                    Button("保存到内容库") {
                        Task { await saveLocalTranscript() }
                    }
                    .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                    .disabled(localBusy)
                }
            }
        }
    }

    private var feishuTab: some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                Text("粘贴飞书妙记链接，直接导入已有逐字稿进入 4 步工作流。")
                    .font(OATypography.small)
                    .foregroundStyle(tokens.muted)

                TextField("粘贴飞书妙记链接", text: $feishuUrl)
                    .textFieldStyle(.roundedBorder)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()

                Button(feishuBusy ? "正在导入…" : "导入已有逐字稿") {
                    Task { await runFeishuImport() }
                }
                .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                .disabled(feishuBusy || feishuUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                if !feishuStatus.isEmpty {
                    Text(feishuStatus)
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.bad)
                }
            }
        }
    }

    private var inboxTab: some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                Text("输入配置文件中已配置的收件箱名称（如 bean），触发扫描目录中的新录音。")
                    .font(OATypography.small)
                    .foregroundStyle(tokens.muted)

                TextField("已配置的收件箱名称", text: $inboxId)
                    .textFieldStyle(.roundedBorder)
                    .textInputAutocapitalization(.never)

                HStack(spacing: 10) {
                    Button(inboxBusy ? "排队中…" : "处理录音目录") {
                        Task { await runInboxScan() }
                    }
                    .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                    .disabled(inboxBusy || inboxId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                    Button("查看 ASR 状态") {
                        dismiss()
                        model.navigate(to: .settings, sectionAnchor: "sec-ocr")
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                }
            }
        }
    }

    private var geminiTab: some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                Text("仅选择允许发送给 Google 的非涉密录音（14 MB 以内 WAV 或 M4A）。")
                    .font(OATypography.small)
                    .foregroundStyle(tokens.muted)

                HStack(spacing: 8) {
                    Button("选择音频文件") {
                        showGeminiFilePicker = true
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))

                    Button("前往配置 Gemini Key") {
                        dismiss()
                        model.navigate(to: .settings, sectionAnchor: "sec-keys")
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                }

                if geminiFileUrl?.pathExtension.lowercased() == "m4a" {
                    Stepper("M4A 起始段：第 \(geminiStartSegment) 段（每段约 6 分钟）", value: $geminiStartSegment, in: 1...10)
                        .font(OATypography.small)
                }

                Button(geminiBusy ? "正在云端转写…" : "发送给 Gemini 转写") {
                    Task { await runGeminiTranscribe() }
                }
                .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                .disabled(geminiBusy || geminiFileUrl == nil)

                if !geminiStatus.isEmpty {
                    Text(geminiStatus)
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.fg2)
                }

                if !geminiTranscript.isEmpty {
                    Text(geminiTranscript)
                        .font(OATypography.small)
                        .foregroundStyle(tokens.fg)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(tokens.surface2)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
            }
        }
    }

    // MARK: - Actions

    private func readAudioPayload(from url: URL, allowed: Set<String>) throws -> (base64: String, format: String, name: String) {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        let ext = url.pathExtension.lowercased()
        guard allowed.contains(ext) else {
            throw APIError.network("仅支持 \(allowed.sorted().joined(separator: "/").uppercased()) 格式")
        }
        let data = try Data(contentsOf: url)
        guard data.count <= 14_000_000 else {
            throw APIError.network("文件大小超过 14 MB 上限")
        }
        return (data.base64EncodedString(), ext, url.lastPathComponent)
    }

    private func runLocalTranscribe(url: URL) async {
        localBusy = true
        localStatus = "正在上传并本地转写，请稍候…"
        defer { localBusy = false }
        do {
            let file = try readAudioPayload(from: url, allowed: ["m4a", "wav", "ogg"])
            let res = try await model.api.transcribeLocalAudio(base64Audio: file.base64, format: file.format, name: file.name)
            localTranscript = res.text
            localSaveId = res.save_id
            localStatus = "本地转写完成，确认无误后点击「保存到内容库」。"
        } catch {
            localStatus = "转写失败：\(error.localizedDescription)"
        }
    }

    private func saveLocalTranscript() async {
        guard !localSaveId.isEmpty else { return }
        localBusy = true
        defer { localBusy = false }
        do {
            _ = try await model.api.saveLocalAudio(saveId: localSaveId)
            localSaveId = ""
            model.showToast("已保存到「素材与录音」", tone: .ok)
            onImported()
            dismiss()
        } catch {
            localStatus = "保存失败：\(error.localizedDescription)"
        }
    }

    private func runFeishuImport() async {
        feishuBusy = true
        feishuStatus = ""
        defer { feishuBusy = false }
        do {
            _ = try await model.api.importFeishuMinutes(url: feishuUrl.trimmingCharacters(in: .whitespacesAndNewlines))
            model.showToast("逐字稿已导入", tone: .ok)
            onImported()
            dismiss()
        } catch {
            feishuStatus = error.localizedDescription
        }
    }

    private func runInboxScan() async {
        inboxBusy = true
        defer { inboxBusy = false }
        do {
            let res = try await model.api.scanAudioInbox(inboxId: inboxId.trimmingCharacters(in: .whitespacesAndNewlines))
            model.showToast("已排队处理：\(res.job_id)", tone: .ok)
            dismiss()
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func runGeminiTranscribe() async {
        guard let url = geminiFileUrl else { return }
        geminiBusy = true
        geminiStatus = "正在发送到 Gemini 转写，请稍候…"
        defer { geminiBusy = false }
        do {
            let file = try readAudioPayload(from: url, allowed: ["wav", "m4a"])
            let res = try await model.api.transcribeGeminiAudio(
                base64Audio: file.base64,
                format: file.format,
                startSegment: file.format == "m4a" ? geminiStartSegment : 1
            )
            geminiTranscript = [geminiTranscript, res.text].filter { !$0.isEmpty }.joined(separator: "\n\n")
            if let next = res.nextSegment { geminiStartSegment = next }
            var warns: [String] = []
            if let missing = res.missingSegments, !missing.isEmpty {
                warns.append("未取得文字的段：\(missing.map(String.init).joined(separator: "、"))")
            }
            if let stopped = res.stopped, !stopped.isEmpty { warns.append(stopped) }
            geminiStatus = warns.isEmpty ? "Gemini 转写完成。" : warns.joined(separator: "。")
        } catch {
            geminiStatus = "转写失败：\(error.localizedDescription)"
        }
    }
}
