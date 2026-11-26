import SwiftUI

enum MaterialFilter: String, CaseIterable, Hashable {
    case all
    case transcript
    case draft
    case release

    var label: String {
        switch self {
        case .all: return "全部"
        case .transcript: return "录音/妙记"
        case .draft: return "待核草稿"
        case .release: return "待发布"
        }
    }
}

private enum MaterialEntry: Identifiable, Hashable {
    case draft(AssistantDraftIndex.Draft)
    case release(AssistantReleaseSummary)
    case content(AssistantContentItem)

    var id: String {
        switch self {
        case .draft(let d): return "draft:\(d.draft_id)"
        case .release(let r): return "release:\(r.release_id)"
        case .content(let c): return "content:\(c.version_id)"
        }
    }

    var filterKind: MaterialFilter {
        switch self {
        case .draft: return .draft
        case .release: return .release
        case .content(let c):
            return (c.kind == "audio" || c.kind == "feishu-minutes") ? .transcript : .all
        }
    }

    var badgeText: String {
        switch self {
        case .draft: return "待核对草稿"
        case .release: return "待发布草稿"
        case .content(let c):
            if c.kind == "feishu-minutes" { return "飞书妙记" }
            if c.kind == "audio" { return "离线录音" }
            return "归档素材"
        }
    }

    var badgeTone: OABadgeTone {
        switch self {
        case .draft: return .warn
        case .release: return .ok
        case .content(let c):
            return (c.kind == "audio" || c.kind == "feishu-minutes") ? .accent : .neutral
        }
    }

    var title: String {
        switch self {
        case .draft(let d): return "提取草稿 \(d.draft_id)"
        case .release(let r): return "发布草稿 \(r.release_id)"
        case .content(let c): return c.title
        }
    }

    var subtitle: String {
        switch self {
        case .draft(let d): return "状态：\(d.status)"
        case .release(let r): return "状态：\(r.status)"
        case .content(let c):
            return [c.publication?.time, c.collection, c.data_class].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        }
    }
}

struct MaterialsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    @State private var index: AssistantDraftIndex?
    @State private var loading = false
    @State private var filter: MaterialFilter = .all
    @State private var selectedEntry: MaterialEntry?
    @State private var showImportSheet = false

    private var entries: [MaterialEntry] {
        guard let index else { return [] }
        var out: [MaterialEntry] = []
        out.append(contentsOf: index.drafts.map(MaterialEntry.draft))
        out.append(contentsOf: (index.releases ?? []).map(MaterialEntry.release))
        out.append(contentsOf: (index.contents ?? []).map(MaterialEntry.content))
        return out
    }

    private var filteredEntries: [MaterialEntry] {
        switch filter {
        case .all: return entries
        default: return entries.filter { $0.filterKind == filter }
        }
    }

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            VStack(spacing: 0) {
                headerBar

                if filteredEntries.isEmpty {
                    ScrollView {
                        OACard {
                            OAEmptyState(
                                title: loading ? "正在加载素材列表…" : "暂无已导入的录音或素材",
                                message: "点击右上角「＋ 导入」开始离线转写或导入飞书妙记逐字稿。",
                                systemImage: "mic",
                                actionLabel: "＋ 导入录音 / 飞书妙记"
                            ) {
                                showImportSheet = true
                            }
                        }
                        .padding(16)
                    }
                } else {
                    ScrollView {
                        LazyVStack(spacing: 10) {
                            ForEach(filteredEntries) { entry in
                                Button {
                                    selectedEntry = entry
                                } label: {
                                    OACard(padding: 13) {
                                        VStack(alignment: .leading, spacing: 6) {
                                            HStack {
                                                OABadge(entry.badgeText, tone: entry.badgeTone, isCompactTag: true)
                                                Spacer()
                                                Image(systemName: "chevron.right")
                                                    .font(.system(size: 12, weight: .semibold))
                                                    .foregroundStyle(tokens.muted)
                                            }
                                            Text(entry.title)
                                                .font(OATypography.cardTitle)
                                                .foregroundStyle(tokens.fg)
                                                .multilineTextAlignment(.leading)
                                            if !entry.subtitle.isEmpty {
                                                Text(entry.subtitle)
                                                    .font(OATypography.meta)
                                                    .foregroundStyle(tokens.muted)
                                            }
                                        }
                                    }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(16)
                    }
                    .refreshable {
                        await loadContents()
                    }
                }
            }
        }
        .accessibilityIdentifier("oa.assistant.view")
        .task(id: model.tab) {
            guard model.tab == .assistant, index == nil else { return }
            await loadContents()
        }
        .navigationDestination(item: $selectedEntry) { entry in
            MaterialDetailRouterView(
                entry: entry,
                collections: index?.collections ?? ["会议与录音记录", "政策与办事依据", "OA 公文与办理记录"],
                onReload: { Task { await loadContents() } }
            )
        }
        .sheet(isPresented: $showImportSheet) {
            MaterialsImportSheet {
                Task { await loadContents() }
            }
            .environmentObject(model)
            .environment(\.oaTokens, tokens)
        }
    }

    private var headerBar: some View {
        VStack(spacing: 10) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("素材与录音")
                        .font(OATypography.sectionTitle)
                        .foregroundStyle(tokens.fg)
                    Text("离线录音、飞书妙记与 4 步结构化核对入库")
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.muted)
                }
                Spacer()
                Button("＋ 导入") {
                    showImportSheet = true
                }
                .buttonStyle(OAPrimaryButtonStyle(compact: true))
                .accessibilityIdentifier("oa.assistant.import_btn")
            }

            ScrollView(.horizontal, showsIndicators: false) {
                OASegmentedPicker(
                    options: MaterialFilter.allCases.map { f in
                        let cnt = f == .all ? entries.count : entries.filter { $0.filterKind == f }.count
                        return OASegmentedOption(value: f, label: f.label, count: cnt)
                    },
                    selection: $filter,
                    compact: true
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(tokens.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(tokens.lineSubtle).frame(height: 1)
        }
    }

    private func loadContents() async {
        loading = true
        defer { loading = false }
        await model.run {
            self.index = try await model.api.assistantContents()
        }
    }
}

private struct MaterialDetailRouterView: View {
    let entry: MaterialEntry
    let collections: [String]
    let onReload: () -> Void

    var body: some View {
        switch entry {
        case .content(let c):
            if c.kind == "audio" || c.kind == "feishu-minutes" {
                TranscriptStepperView(item: c, collections: collections, onReload: onReload)
            } else {
                GenericContentStepperView(item: c)
            }
        case .draft(let d):
            DraftReviewDetailView(draft: d, onReload: onReload)
        case .release(let r):
            ReleaseReviewDetailView(release: r)
        }
    }
}

private struct TranscriptStepperView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    let item: AssistantContentItem
    let collections: [String]
    let onReload: () -> Void

    @State private var step = 1
    @State private var version: AssistantVersion?
    @State private var analysis: RecordingAnalysisResult?
    @State private var selectedTaskIndices: Set<Int> = []
    @State private var analyzing = false
    @State private var staging = false

    @State private var pubCollection: String
    @State private var pubTitle: String
    @State private var pubTime: String
    @State private var pubDomains = ""
    @State private var pubSource: String
    @State private var pubKeywords = ""
    @State private var prepared: PreparedReleaseResult?
    @State private var preparing = false
    @State private var syncStatusText = ""

    init(item: AssistantContentItem, collections: [String], onReload: @escaping () -> Void) {
        self.item = item
        self.collections = collections
        self.onReload = onReload
        self._pubCollection = State(initialValue: item.collection ?? collections.first ?? "会议与录音记录")
        self._pubTitle = State(initialValue: item.publication?.title ?? item.title)
        self._pubTime = State(initialValue: item.publication?.time ?? "")
        self._pubSource = State(initialValue: item.publication?.source ?? "录音转写")
    }

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    OASegmentedPicker(
                        options: [
                            OASegmentedOption(value: 1, label: "1. 核对原文"),
                            OASegmentedOption(value: 2, label: "2. 智能分析"),
                            OASegmentedOption(value: 3, label: "3. 督办与纪要"),
                            OASegmentedOption(value: 4, label: "4. 入库 Docs"),
                        ],
                        selection: $step,
                        compact: true
                    )

                    switch step {
                    case 1: step1View
                    case 2: step2View
                    case 3: step3View
                    default: step4View
                    }
                }
                .padding(16)
            }
        }
        .navigationTitle(item.title)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: item.version_id) {
            if version == nil {
                version = try? await model.api.assistantVersion(item.version_id)
            }
        }
    }

    private var step1View: some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                Text("原始逐字稿分段保留作为唯一证据，不以模型自由改写。")
                    .font(OATypography.meta)
                    .foregroundStyle(tokens.muted)
                if let version {
                    Text(version.chunks.map { "[\($0.unit_id)] \($0.raw_text)" }.joined(separator: "\n\n"))
                        .font(OATypography.small)
                        .foregroundStyle(tokens.fg2)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(tokens.surface2)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                } else {
                    ProgressView("正在加载原文…")
                }
                Button("下一步：智能分析 →") { step = 2 }
                    .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
            }
        }
    }

    private var step2View: some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                Text("智能分析逐字稿")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)
                Text(analysis.map { "已识别出 \($0.tasks.count) 项督办建议，\($0.minutes.recommended ? "建议形成纪要" : "无需单独纪要")。" }
                     ?? "点击下方按钮交由配置的模型分析，生成督办建议、会议纪要与入库元数据。")
                    .font(OATypography.small)
                    .foregroundStyle(tokens.muted)

                Button(analyzing ? "正在分析…" : (analysis == nil ? "开始智能分析" : "重新分析逐字稿")) {
                    Task { await runAnalysis() }
                }
                .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                .disabled(analyzing)

                HStack {
                    Button("← 上一步") { step = 1 }.buttonStyle(OAGhostButtonStyle(compact: true))
                    Spacer()
                    Button("下一步 →") { step = 3 }.buttonStyle(OAGhostButtonStyle(compact: true))
                }
            }
        }
    }

    private var step3View: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let analysis {
                OACard(padding: 14) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(analysis.tasks.isEmpty ? "未找到可核对的督办事项" : "建议新增督办（\(analysis.tasks.count) 项）")
                            .font(OATypography.cardTitle)
                        Text(analysis.taskReason)
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.muted)
                        ForEach(Array(analysis.tasks.enumerated()), id: \.offset) { idx, t in
                            Toggle(isOn: Binding(
                                get: { selectedTaskIndices.contains(idx) },
                                set: { on in
                                    if on { selectedTaskIndices.insert(idx) } else { selectedTaskIndices.remove(idx) }
                                }
                            )) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(t.item).font(OATypography.small.weight(.semibold))
                                    Text("依据：\(t.quote)").font(OATypography.meta).foregroundStyle(tokens.muted)
                                }
                            }
                            .tint(tokens.accent)
                        }
                        if !analysis.tasks.isEmpty {
                            Button(staging ? "生成中…" : "生成所选督办草稿") {
                                Task { await stageTasks(analysis) }
                            }
                            .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                            .disabled(staging || selectedTaskIndices.isEmpty)
                        }
                    }
                }

                OACard(padding: 14) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(analysis.minutes.recommended ? "建议形成会议纪要" : "建议不单独形成纪要")
                            .font(OATypography.cardTitle)
                        Text(analysis.minutes.reason)
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.muted)
                        if !analysis.minutes.draft.isEmpty {
                            Text(analysis.minutes.draft)
                                .font(OATypography.small)
                                .foregroundStyle(tokens.fg2)
                                .padding(10)
                                .background(tokens.surface2)
                                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        }
                    }
                }
            } else {
                OACard {
                    OAEmptyState(title: "尚未运行第 2 步智能分析", message: "请先运行分析，或直接进入第 4 步手动入库。", actionLabel: "前往第 2 步") {
                        step = 2
                    }
                }
            }

            HStack {
                Button("← 上一步") { step = 2 }.buttonStyle(OAGhostButtonStyle(compact: true))
                Spacer()
                Button("下一步：入库 Docs →") { step = 4 }.buttonStyle(OAPrimaryButtonStyle(compact: true))
            }
        }
    }

    private var step4View: some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                Text("发布元数据到 Google Docs")
                    .font(OATypography.cardTitle)
                Picker("发布集合", selection: $pubCollection) {
                    ForEach(collections, id: \.self) { Text($0).tag($0) }
                }
                TextField("标题", text: $pubTitle).textFieldStyle(.roundedBorder)
                TextField("时间", text: $pubTime).textFieldStyle(.roundedBorder)
                TextField("业务分类（顿号分隔）", text: $pubDomains).textFieldStyle(.roundedBorder)
                TextField("来源", text: $pubSource).textFieldStyle(.roundedBorder)
                TextField("关键词（顿号分隔）", text: $pubKeywords).textFieldStyle(.roundedBorder)

                Button(preparing ? "生成预览中…" : "预览发布内容") {
                    Task { await prepareTranscript() }
                }
                .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                .disabled(preparing)

                if let prepared {
                    Text(prepared.payload.text)
                        .font(OATypography.small)
                        .lineLimit(10)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(tokens.surface2)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    Button("确认同步到 Google Docs") {
                        Task { await approveRelease(prepared) }
                    }
                    .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                }
                if !syncStatusText.isEmpty {
                    Text(syncStatusText).font(OATypography.meta).foregroundStyle(tokens.muted)
                }
            }
        }
    }

    private func runAnalysis() async {
        analyzing = true
        defer { analyzing = false }
        do {
            let res = try await model.api.analyzeRecording(versionId: item.version_id)
            analysis = res
            selectedTaskIndices = Set(res.tasks.indices)
            if !res.publication.title.isEmpty {
                let prefix = item.publication?.date.map { "\($0) " } ?? ""
                pubTitle = prefix + res.publication.title
            }
            pubDomains = res.publication.domains.joined(separator: "、")
            pubKeywords = res.publication.keywords.joined(separator: "、")
            step = 3
            model.showToast("分析完成，已进入第 3 步", tone: .ok)
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func stageTasks(_ res: RecordingAnalysisResult) async {
        staging = true
        defer { staging = false }
        let chosen = res.tasks.enumerated().filter { selectedTaskIndices.contains($0.offset) }.map(\.element)
        do {
            _ = try await model.api.stageRecordingTasks(versionId: item.version_id, tasks: chosen)
            model.showToast("督办草稿已生成，可在「待核草稿」中确认入库", tone: .ok)
            onReload()
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func splitTags(_ s: String) -> [String] {
        s.split { $0 == "、" || $0 == "," || $0 == "，" }.map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    private func prepareTranscript() async {
        preparing = true
        defer { preparing = false }
        do {
            let meta = TranscriptPublicationMetadata(
                collection: pubCollection,
                title: pubTitle,
                time: pubTime,
                domains: splitTags(pubDomains),
                source: pubSource,
                keywords: splitTags(pubKeywords)
            )
            prepared = try await model.api.prepareTranscriptRelease(versionId: item.version_id, metadata: meta)
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func approveRelease(_ rel: PreparedReleaseResult) async {
        do {
            let job = try await model.api.approveRelease(releaseId: rel.release_id, hash: rel.hash)
            syncStatusText = "已加入同步队列（\(job.job_id)）"
            model.showToast("已加入同步队列", tone: .ok)
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }
}

private struct GenericContentStepperView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    let item: AssistantContentItem
    @State private var step = 1
    @State private var version: AssistantVersion?
    @State private var title: String
    @State private var time = ""
    @State private var domains = ""
    @State private var source: String
    @State private var keywords = ""
    @State private var text = ""
    @State private var prepared: PreparedReleaseResult?

    init(item: AssistantContentItem) {
        self.item = item
        self._title = State(initialValue: item.title)
        self._source = State(initialValue: item.kind == "oa" ? "OA 公文" : "")
    }

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    OASegmentedPicker(
                        options: [
                            OASegmentedOption(value: 1, label: "1. 查看正文"),
                            OASegmentedOption(value: 2, label: "2. 脱敏与发布 Docs"),
                        ],
                        selection: $step,
                        compact: true
                    )

                    if step == 1 {
                        OACard(padding: 14) {
                            if let version {
                                Text(version.chunks.map { "[\($0.unit_id)]\n\($0.raw_text)" }.joined(separator: "\n\n"))
                                    .font(OATypography.small)
                                    .foregroundStyle(tokens.fg2)
                            } else {
                                ProgressView("正在加载正文…")
                            }
                        }
                    } else {
                        OACard(padding: 14) {
                            VStack(alignment: .leading, spacing: 10) {
                                HStack(spacing: 8) {
                                    Button("生成脱敏草稿") {
                                        Task {
                                            if let r = try? await model.api.proposeRelease(versionId: item.version_id) {
                                                model.showToast("已排队生成脱敏草稿：\(r.job_id)", tone: .ok)
                                            }
                                        }
                                    }
                                    .buttonStyle(OAGhostButtonStyle(compact: true))
                                    Button("载入正文与附件全文") {
                                        loadFullText(force: true)
                                    }
                                    .buttonStyle(OAGhostButtonStyle(compact: true))
                                }

                                TextField("公开标题", text: $title).textFieldStyle(.roundedBorder)
                                TextField("公开时间", text: $time).textFieldStyle(.roundedBorder)
                                TextField("业务分类（顿号分隔）", text: $domains).textFieldStyle(.roundedBorder)
                                TextField("公开来源", text: $source).textFieldStyle(.roundedBorder)
                                TextField("关键词（顿号分隔）", text: $keywords).textFieldStyle(.roundedBorder)
                                TextEditor(text: $text)
                                    .font(OATypography.small)
                                    .frame(minHeight: 160)
                                    .padding(6)
                                    .background(tokens.surface2)
                                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))

                                Button("预览脱敏发布版本") {
                                    Task {
                                        let split = { (s: String) in s.split { $0 == "、" || $0 == "," || $0 == "，" }.map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty } }
                                        let payload = ReleasePayload(collection: item.collection, title: title, time: time, domains: split(domains), source: source, keywords: split(keywords), text: text)
                                        prepared = try? await model.api.prepareRelease(versionId: item.version_id, payload: payload)
                                    }
                                }
                                .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))

                                if let prepared {
                                    Button("确认同步到 Google Docs") {
                                        Task {
                                            _ = try? await model.api.approveRelease(releaseId: prepared.release_id, hash: prepared.hash)
                                            model.showToast("已加入同步队列", tone: .ok)
                                        }
                                    }
                                    .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
        }
        .navigationTitle(item.title)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: item.version_id) {
            if version == nil {
                version = try? await model.api.assistantVersion(item.version_id)
                loadFullText(force: false)
            }
        }
    }

    private func loadFullText(force: Bool) {
        guard let version else { return }
        if force || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            text = version.chunks.map { "[\($0.unit_id)]\n\($0.raw_text)" }.joined(separator: "\n\n")
        }
    }
}

private struct DraftReviewDetailView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    let draft: AssistantDraftIndex.Draft
    let onReload: () -> Void

    @State private var detail: AssistantDraftDetail?
    @State private var payload: DraftContentPayload?
    @State private var rawVersion: AssistantVersion?
    @State private var currentHash = ""

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let rawVersion {
                        OACard(padding: 14, secondarySurface: true) {
                            Text(rawVersion.chunks.map { "[\($0.unit_id)] \($0.raw_text)" }.joined(separator: "\n\n"))
                                .font(OATypography.small)
                                .foregroundStyle(tokens.fg2)
                        }
                    }

                    if let payload {
                        OACard(padding: 14) {
                            VStack(alignment: .leading, spacing: 10) {
                                Text("摘要")
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.muted)
                                TextEditor(text: Binding(
                                    get: { payload.summary },
                                    set: { var p = payload; p.summary = $0; self.payload = p }
                                ))
                                .frame(minHeight: 80)
                                .padding(6)
                                .background(tokens.surface2)
                                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))

                                ForEach(Array(payload.tasks.enumerated()), id: \.offset) { idx, t in
                                    VStack(alignment: .leading, spacing: 6) {
                                        Text("交办事项 \(idx + 1)：\(t.item)").font(OATypography.small.weight(.semibold))
                                        Text("依据：\(t.quote)").font(OATypography.meta).foregroundStyle(tokens.muted)
                                        Toggle("已核对责任与期限", isOn: Binding(
                                            get: { !t.uncertain },
                                            set: { ok in var p = payload; p.tasks[idx].uncertain = !ok; self.payload = p }
                                        ))
                                        .tint(tokens.accent)
                                    }
                                    .padding(10)
                                    .background(tokens.surface2)
                                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                }

                                HStack(spacing: 10) {
                                    Button("保存核对结果") {
                                        Task {
                                            if let p = self.payload,
                                               let res = try? await model.api.editAssistantDraft(draftId: draft.draft_id, hash: currentHash, draft: p) {
                                                currentHash = res.hash
                                                model.showToast("核对结果已保存", tone: .ok)
                                            }
                                        }
                                    }
                                    .buttonStyle(OAGhostButtonStyle(compact: true, fillWidth: true))

                                    Button("确认此版本并入库") {
                                        Task {
                                            _ = try? await model.api.confirmAssistantDraft(draftId: draft.draft_id, hash: currentHash)
                                            model.showToast("已确认入库", tone: .ok)
                                            onReload()
                                        }
                                    }
                                    .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                                }
                            }
                        }
                    } else {
                        ProgressView("正在加载草稿…")
                    }
                }
                .padding(16)
            }
        }
        .navigationTitle("待核对草稿")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: draft.draft_id) {
            async let d = try? model.api.assistantDraft(draft.draft_id)
            async let v = try? model.api.assistantVersion(draft.version_id)
            let (dr, vr) = await (d, v)
            rawVersion = vr
            if let dr {
                detail = dr
                currentHash = dr.draft_hash
                payload = try? JSONDecoder().decode(DraftContentPayload.self, from: Data(dr.result_json.utf8))
            }
        }
    }
}

private struct ReleaseReviewDetailView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    let release: AssistantReleaseSummary
    @State private var detail: AssistantReleaseDetail?
    @State private var payload: ReleasePayload?
    @State private var statusText = ""

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let payload {
                        OACard(padding: 14) {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(payload.title).font(OATypography.cardTitle)
                                Text(payload.text).font(OATypography.small).foregroundStyle(tokens.fg2)
                                if let detail {
                                    Button("批准此版本并同步") {
                                        Task {
                                            if let job = try? await model.api.approveRelease(releaseId: detail.release_id, hash: detail.content_hash) {
                                                statusText = "已加入同步队列（\(job.job_id)）"
                                                model.showToast("已加入同步队列", tone: .ok)
                                            }
                                        }
                                    }
                                    .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                                }
                                if !statusText.isEmpty {
                                    Text(statusText).font(OATypography.meta).foregroundStyle(tokens.muted)
                                }
                            }
                        }
                    } else {
                        ProgressView("正在加载待发布版本…")
                    }
                }
                .padding(16)
            }
        }
        .navigationTitle("待发布草稿")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: release.release_id) {
            if let rec = try? await model.api.assistantRelease(release.release_id) {
                detail = rec
                payload = try? JSONDecoder().decode(ReleasePayload.self, from: Data(rec.payload_json.utf8))
            }
        }
    }
}
