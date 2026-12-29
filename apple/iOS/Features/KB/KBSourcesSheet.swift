import SwiftUI
import UniformTypeIdentifiers

struct KBSourcesSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens
    @Environment(\.dismiss) private var dismiss

    let notebookId: String?
    let notebookName: String
    let sources: [NotebookSource]
    @Binding var selectedSourceIds: Set<String>
    let onRefresh: () async -> Void
    let onPreviewSource: (String) -> Void

    @State private var showAddForm = false
    @State private var addKind = "text" // text | url
    @State private var addTitle = ""
    @State private var addUrl = ""
    @State private var addText = ""
    @State private var showFileImporter = false
    @State private var busy = false

    private var isGlobal: Bool { notebookId == nil }

    var body: some View {
        NavigationStack {
            ZStack {
                tokens.bg.ignoresSafeArea()
                List {
                    if !isGlobal {
                        Section {
                            HStack(spacing: 8) {
                                Button("全选") {
                                    selectedSourceIds = Set(sources.map(\.id))
                                }
                                .buttonStyle(OAGhostButtonStyle(compact: true))
                                Button("仅选现行有效") {
                                    selectedSourceIds = Set(sources.filter { !$0.obsolete }.map(\.id))
                                }
                                .buttonStyle(OAGhostButtonStyle(compact: true))
                                Button("清空") {
                                    selectedSourceIds.removeAll()
                                }
                                .buttonStyle(OAGhostButtonStyle(compact: true))
                            }
                            .listRowBackground(tokens.surface)

                            HStack(spacing: 8) {
                                Button {
                                    showFileImporter = true
                                } label: {
                                    Label("上传文件", systemImage: "doc.badge.plus")
                                }
                                .buttonStyle(OAPrimaryButtonStyle(compact: true))
                                .disabled(busy)

                                Button {
                                    showAddForm.toggle()
                                } label: {
                                    Label("链接/文本", systemImage: "text.badge.plus")
                                }
                                .buttonStyle(OAGhostButtonStyle(compact: true))
                                .disabled(busy)
                            }
                            .listRowBackground(tokens.surface)
                        } header: {
                            Text("来源范围（已选 \(selectedSourceIds.count)/\(sources.count)）")
                        }
                    }

                    if showAddForm, let nbId = notebookId {
                        Section("添加链接或纯文本") {
                            Picker("类型", selection: $addKind) {
                                Text("纯文本").tag("text")
                                Text("网页链接").tag("url")
                            }
                            .pickerStyle(.segmented)
                            TextField("标题（可选）", text: $addTitle)
                            if addKind == "url" {
                                TextField("https://...", text: $addUrl)
                                    .keyboardType(.URL)
                                    .textInputAutocapitalization(.never)
                            } else {
                                TextEditor(text: $addText)
                                    .frame(minHeight: 110)
                            }
                            Button(busy ? "导入中…" : "确认导入") {
                                Task { await submitAdd(notebookId: nbId) }
                            }
                            .buttonStyle(OAPrimaryButtonStyle(compact: true))
                            .disabled(busy)
                        }
                    }

                    Section(isGlobal ? "全库来源（\(sources.count)）" : "笔记本来源") {
                        if sources.isEmpty {
                            Text("暂无来源").foregroundStyle(tokens.muted)
                        } else {
                            ForEach(sources) { src in
                                HStack(alignment: .top, spacing: 10) {
                                    if !isGlobal {
                                        Button {
                                            if selectedSourceIds.contains(src.id) {
                                                selectedSourceIds.remove(src.id)
                                            } else {
                                                selectedSourceIds.insert(src.id)
                                            }
                                        } label: {
                                            Image(systemName: selectedSourceIds.contains(src.id) ? "checkmark.circle.fill" : "circle")
                                                .foregroundStyle(selectedSourceIds.contains(src.id) ? tokens.accent : tokens.muted)
                                                .font(.title3)
                                        }
                                        .buttonStyle(.plain)
                                    }

                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(src.title)
                                            .font(OATypography.body.weight(.medium))
                                            .foregroundStyle(src.obsolete ? tokens.muted : tokens.fg)
                                        HStack(spacing: 6) {
                                            if let no = src.doc_no, !no.isEmpty {
                                                Text(no)
                                                    .font(OATypography.meta)
                                                    .foregroundStyle(tokens.muted)
                                            }
                                            if src.obsolete {
                                                Text(src.doc_status == "repealed" ? "已废止" : src.doc_status == "superseded" ? "已替代" : "已失效")
                                                    .font(.caption2.weight(.semibold))
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 2)
                                                    .background(tokens.badSoft)
                                                    .foregroundStyle(tokens.bad)
                                                    .clipShape(Capsule())
                                            } else if src.doc_status == "active" {
                                                Text("有效")
                                                    .font(.caption2.weight(.semibold))
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 2)
                                                    .background(tokens.okSoft)
                                                    .foregroundStyle(tokens.ok)
                                                    .clipShape(Capsule())
                                            }
                                        }
                                    }
                                    Spacer()
                                    Button("原文") {
                                        dismiss()
                                        onPreviewSource(src.id)
                                    }
                                    .buttonStyle(OAGhostButtonStyle(compact: true))
                                }
                                .listRowBackground(tokens.surface)
                            }
                        }
                    }
                }
                .scrollContentBackground(.hidden)
            }
            .navigationTitle(notebookName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .fileImporter(
                isPresented: $showFileImporter,
                allowedContentTypes: [.pdf, .plainText, .data],
                allowsMultipleSelection: false
            ) { result in
                guard let nbId = notebookId else { return }
                Task { await importFile(result, notebookId: nbId) }
            }
        }
    }

    private func submitAdd(notebookId: String) async {
        busy = true
        defer { busy = false }
        await model.run {
            if addKind == "url" {
                _ = try await model.api.kbAddUrlSource(notebookId: notebookId, url: addUrl, title: addTitle.isEmpty ? nil : addTitle)
            } else {
                _ = try await model.api.kbAddTextSource(notebookId: notebookId, title: addTitle.isEmpty ? "新建来源" : addTitle, content: addText)
            }
            addTitle = ""
            addUrl = ""
            addText = ""
            showAddForm = false
            model.showToast("已导入来源", tone: .ok)
            await onRefresh()
        }
    }

    private func importFile(_ result: Result<[URL], Error>, notebookId: String) async {
        guard case .success(let urls) = result, let url = urls.first else { return }
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        busy = true
        defer { busy = false }
        await model.run {
            let data = try Data(contentsOf: url)
            let filename = url.lastPathComponent
            let mime = filename.lowercased().hasSuffix(".pdf") ? "application/pdf" : "application/octet-stream"
            _ = try await model.api.kbAddFileSource(notebookId: notebookId, filename: filename, mimeType: mime, data: data, title: filename)
            model.showToast("文件已上传并开始索引", tone: .ok)
            await onRefresh()
        }
    }
}
