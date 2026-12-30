import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

enum KBSubTab: String, CaseIterable, Hashable {
    case notebook
    case oaQuery
    case local

    var label: String {
        switch self {
        case .notebook: return "智能笔记本"
        case .oaQuery: return "OA 全量查询"
        case .local: return "政策台账"
        }
    }
}

struct KnowledgeBaseView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    @State private var subTab: KBSubTab = .notebook

    // Local KB
    @State private var statusFilter = "active"
    @State private var domainFilter = ""
    @State private var domains: [String] = []
    @State private var docs: [KbDoc] = []
    @State private var searchQuery = ""
    @State private var searchResults: [KbSearchResult]?
    @State private var askQuestion = ""
    @State private var askAnswer: KbAnswer?
    @State private var asking = false
    @State private var selectedDoc: KbDoc?

    // Cloud Volumes
    @State private var collections: [String] = []
    @State private var volumes: [CloudVolume] = []
    @State private var loadingVolumes = false

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            VStack(spacing: 0) {
                topBar

                if subTab == .notebook {
                    KBNotebookChatView()
                } else if subTab == .oaQuery {
                    OAQueryView(embedded: true)
                } else {
                    localKBContent
                }
            }
        }
        .accessibilityIdentifier("oa.kb.view")
        .navigationDestination(item: $selectedDoc) { doc in
            KBDocDetailView(doc: doc) {
                Task { await loadLocalKB() }
            }
        }
        .task(id: model.tab) {
            guard model.tab == .kb else { return }
            await loadLocalKB()
            await loadCloudVolumes()
        }
    }

    private var topBar: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("知识库")
                        .font(OATypography.sectionTitle)
                        .foregroundStyle(tokens.fg)
                    Text("Open Notebook 全能知识问答、OA 全量查询与政策台账")
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.muted)
                }
                Spacer()
                if subTab == .local {
                    Button("刷新") {
                        Task { await loadLocalKB() }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                }
            }

            OASegmentedPicker(
                options: [
                    OASegmentedOption(value: KBSubTab.notebook, label: KBSubTab.notebook.label, accessibilityId: "oa.kb.tab.notebook"),
                    OASegmentedOption(value: KBSubTab.oaQuery, label: KBSubTab.oaQuery.label, accessibilityId: "oa.kb.tab.oa_query"),
                    OASegmentedOption(value: KBSubTab.local, label: KBSubTab.local.label, count: docs.count, accessibilityId: "oa.kb.tab.local"),
                ],
                selection: $subTab,
                compact: true
            )
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(tokens.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(tokens.lineSubtle).frame(height: 1)
        }
        .contentShape(Rectangle())
        .simultaneousGesture(TapGesture().onEnded {
            #if canImport(UIKit)
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            #endif
        })
    }

    // MARK: - Local KB

    private var localKBContent: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                OACard(padding: 14) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("政策问答与关键词检索")
                            .font(OATypography.cardTitle)
                            .foregroundStyle(tokens.fg)

                        HStack(spacing: 8) {
                            TextField("检索文号、标题或条文关键词…", text: $searchQuery)
                                .textFieldStyle(.roundedBorder)
                                .font(OATypography.small)
                            Button("检索") {
                                Task { await runSearch() }
                            }
                            .buttonStyle(OAGhostButtonStyle(compact: true))
                        }

                        HStack(spacing: 8) {
                            TextField("向知识库提问（附政策出处）…", text: $askQuestion)
                                .textFieldStyle(.roundedBorder)
                                .font(OATypography.small)
                            Button(asking ? "问答中…" : "提问") {
                                Task { await runAsk() }
                            }
                            .buttonStyle(OAPrimaryButtonStyle(compact: true))
                            .disabled(asking || askQuestion.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }

                        if let askAnswer {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(askAnswer.answer)
                                    .font(OATypography.small)
                                    .foregroundStyle(tokens.fg)
                                ForEach(askAnswer.citations, id: \.doc_id) { c in
                                    Text("出处：《\(c.title)》· \(c.location)")
                                        .font(OATypography.meta)
                                        .foregroundStyle(tokens.accent)
                                }
                            }
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(tokens.accentSoft)
                            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        }
                    }
                }

                if let searchResults {
                    HStack {
                        Text("检索结果（\(searchResults.count)）")
                            .font(OATypography.cardTitle)
                        Spacer()
                        Button("清除检索") {
                            self.searchResults = nil
                            searchQuery = ""
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                    }
                    ForEach(searchResults) { r in
                        OACard(padding: 13) {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(r.title).font(OATypography.cardTitle)
                                ForEach(r.snippets.prefix(3), id: \.chunk_id) { s in
                                    Text("[\(s.source) \(s.location)] \(s.text)")
                                        .font(OATypography.meta)
                                        .foregroundStyle(tokens.fg2)
                                }
                            }
                        }
                    }
                } else {
                    HStack {
                        Picker("状态", selection: $statusFilter) {
                            Text("现行有效").tag("active")
                            Text("已替代/废止").tag("inactive")
                            Text("全部").tag("all")
                        }
                        .pickerStyle(.menu)
                        .onChange(of: statusFilter) { _, _ in Task { await loadLocalKB() } }

                        if !domains.isEmpty {
                            Picker("领域", selection: $domainFilter) {
                                Text("全部领域").tag("")
                                ForEach(domains, id: \.self) { Text($0).tag($0) }
                            }
                            .pickerStyle(.menu)
                            .onChange(of: domainFilter) { _, _ in Task { await loadLocalKB() } }
                        }
                        Spacer()
                    }

                    if docs.isEmpty {
                        OACard {
                            OAEmptyState(title: "暂无政策文档", message: "批阅并入库政策类公文后会展示在这里。", systemImage: "books.vertical")
                        }
                    } else {
                        ForEach(docs) { doc in
                            Button {
                                selectedDoc = doc
                            } label: {
                                OACard(padding: 13) {
                                    VStack(alignment: .leading, spacing: 6) {
                                        HStack {
                                            OABadge(doc.status == "active" ? "有效" : doc.status, tone: doc.status == "active" ? .ok : .neutral, isCompactTag: true)
                                            if let no = doc.doc_no, !no.isEmpty {
                                                Text(no).font(OATypography.mono).foregroundStyle(tokens.muted)
                                            }
                                            Spacer()
                                            Image(systemName: "chevron.right").font(.system(size: 12)).foregroundStyle(tokens.muted)
                                        }
                                        Text(doc.title)
                                            .font(OATypography.cardTitle)
                                            .foregroundStyle(tokens.fg)
                                            .multilineTextAlignment(.leading)
                                        if let issuer = doc.issuer, !issuer.isEmpty {
                                            Text(issuer)
                                                .font(OATypography.meta)
                                                .foregroundStyle(tokens.muted)
                                        }
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(16)
        }
        .refreshable { await loadLocalKB() }
    }

    // MARK: - Cloud Volumes (UTF-16 Capacity Progress)

    private var cloudVolumesContent: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                let groups = collections.isEmpty ? Array(Set(volumes.map(\.collection))).sorted() : collections
                if groups.isEmpty && loadingVolumes {
                    ProgressView("正在加载云端分卷…")
                        .padding()
                } else if groups.isEmpty {
                    OACard {
                        OAEmptyState(title: "暂无云端分卷", message: "同步内容到 Google Docs 后，将按集合展示各卷容量与链接。", systemImage: "icloud")
                    }
                } else {
                    ForEach(groups, id: \.self) { col in
                        let colVols = volumes.filter { $0.collection == col }
                        OACard(padding: 14) {
                            VStack(alignment: .leading, spacing: 10) {
                                HStack {
                                    Text(col)
                                        .font(OATypography.cardTitle)
                                        .foregroundStyle(tokens.fg)
                                    Spacer()
                                    OABadge("\(colVols.count) 卷", tone: .accent, isCompactTag: true)
                                }

                                if colVols.isEmpty {
                                    Text("该集合暂未创建云端文档。")
                                        .font(OATypography.meta)
                                        .foregroundStyle(tokens.muted)
                                } else {
                                    ForEach(colVols, id: \.seq) { v in
                                        let pct = CloudCapacity.volumePercentage(units: v.units)
                                        VStack(alignment: .leading, spacing: 6) {
                                            HStack {
                                                Text("第 \(v.seq) 卷")
                                                    .font(OATypography.small.weight(.semibold))
                                                    .foregroundStyle(tokens.fg)
                                                OABadge(v.status, tone: v.status == "active" ? .ok : .neutral, isCompactTag: true)
                                                Spacer()
                                                if let docId = v.document_id,
                                                   let url = URL(string: "https://docs.google.com/document/d/\(docId)/edit") {
                                                    Link("打开 Docs", destination: url)
                                                        .font(OATypography.meta.weight(.semibold))
                                                        .foregroundStyle(tokens.accent)
                                                }
                                            }

                                            ProgressView(value: Double(pct), total: 100.0)
                                                .tint(pct >= 90 ? tokens.warn : tokens.accent)

                                            Text("容量：\(CloudCapacity.formattedUnits(v.units)) / 45.0 万 UTF-16 字符（\(pct)%）")
                                                .font(OATypography.meta)
                                                .foregroundStyle(tokens.muted)
                                        }
                                        .padding(10)
                                        .background(tokens.surface2)
                                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .padding(16)
        }
        .refreshable { await loadCloudVolumes() }
    }

    // MARK: - Actions

    private func loadLocalKB() async {
        await model.run {
            let res = try await model.api.kbList(status: statusFilter, domain: domainFilter.isEmpty ? nil : domainFilter)
            docs = res.docs
            domains = res.domains
        }
    }

    private func loadCloudVolumes() async {
        loadingVolumes = true
        defer { loadingVolumes = false }
        if let res = try? await model.api.assistantVolumes() {
            collections = res.collections
            volumes = res.volumes
        }
    }

    private func runSearch() async {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { searchResults = nil; return }
        await model.run {
            let res = try await model.api.kbSearch(query: q, includeInactive: statusFilter != "active")
            searchResults = res.results
        }
    }

    private func runAsk() async {
        let q = askQuestion.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }
        asking = true
        defer { asking = false }
        await model.run {
            askAnswer = try await model.api.kbAsk(question: q)
        }
    }
}

private struct KBDocDetailView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    let doc: KbDoc
    let onChanged: () -> Void

    @State private var chunks: [KbChunk] = []
    @State private var loading = false

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    OACard(padding: 14) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(doc.title).font(OATypography.cardTitle)
                            if let no = doc.doc_no { Text("文号：\(no)").font(OATypography.meta).foregroundStyle(tokens.muted) }
                            if let issuer = doc.issuer { Text("发文机关：\(issuer)").font(OATypography.meta).foregroundStyle(tokens.muted) }
                            HStack(spacing: 8) {
                                Button("重新读取全文") {
                                    Task {
                                        _ = try? await model.api.kbRefill(docId: doc.doc_id)
                                        await loadChunks()
                                        onChanged()
                                    }
                                }
                                .buttonStyle(OAGhostButtonStyle(compact: true))
                                if doc.status == "active" {
                                    Button("标为已废止") {
                                        Task {
                                            _ = try? await model.api.kbUpdateStatus(docId: doc.doc_id, status: "repealed")
                                            model.showToast("已标为废止", tone: .ok)
                                            onChanged()
                                        }
                                    }
                                    .buttonStyle(OADangerButtonStyle(compact: true))
                                }
                            }
                        }
                    }

                    if loading {
                        ProgressView("正在加载正文切片…")
                    } else {
                        ForEach(chunks, id: \.chunk_id) { c in
                            OACard(padding: 12, secondarySurface: true) {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("\(c.source) · \(c.location)")
                                        .font(OATypography.meta.weight(.semibold))
                                        .foregroundStyle(tokens.accent)
                                    Text(c.text)
                                        .font(OATypography.small)
                                        .foregroundStyle(tokens.fg2)
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
        }
        .navigationTitle(doc.doc_no ?? "政策详情")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: doc.doc_id) {
            await loadChunks()
        }
    }

    private func loadChunks() async {
        loading = true
        defer { loading = false }
        if let res = try? await model.api.kbRead(docId: doc.doc_id, from: 0) {
            chunks = res.chunks
        }
    }
}
