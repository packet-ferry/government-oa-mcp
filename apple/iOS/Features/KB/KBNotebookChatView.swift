import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

private struct CitationPreviewTarget: Identifiable {
    var id: String { "\(sourceId):\(citation?.index ?? 0)" }
    let sourceId: String
    let citation: KBCitation?
}

struct KBNotebookChatView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    @State private var status: NotebookStatusResponse?
    @State private var notebooks: [NotebookSummary] = []
    @State private var activeNotebookId: String? // nil = 全局模式
    @State private var sources: [NotebookSource] = []
    @State private var selectedSourceIds: Set<String> = []
    @State private var sessions: [KBChatSession] = []
    @State private var activeSessionId: String?
    @State private var messages: [KBChatMessage] = []
    @State private var mode: KBScenarioMode = .policyQA
    @State private var inputText = ""
    @State private var streaming = false
    @FocusState private var inputFocused: Bool

    // Sheets & Alerts
    @State private var showSourcesSheet = false
    @State private var showNotesPodcastsSheet = false
    @State private var citationTarget: CitationPreviewTarget?
    @State private var showNewNotebookAlert = false
    @State private var newNotebookName = ""
    @State private var toTaskAnswerText: String?
    @State private var toTaskItem = ""
    @State private var toTaskUnits = ""
    @State private var toTaskDeadline = ""

    private var activeNotebookName: String {
        guard let id = activeNotebookId else { return "全部笔记本（全局）" }
        return notebooks.first(where: { $0.id == id })?.name ?? "笔记本"
    }

    var body: some View {
        VStack(spacing: 0) {
            if let st = status, (!st.enabled || !st.reachable) {
                unavailableView(st)
            } else {
                notebookHeaderBar
                    .contentShape(Rectangle())
                    .simultaneousGesture(TapGesture().onEnded { dismissKeyboard() })
                scenarioChipsBar
                    .contentShape(Rectangle())
                    .simultaneousGesture(TapGesture().onEnded { dismissKeyboard() })
                chatList
                composerBar
            }
        }
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("收起键盘") {
                    dismissKeyboard()
                }
            }
        }
        .task {
            await loadAll(force: false)
        }
        .sheet(isPresented: $showSourcesSheet) {
            KBSourcesSheet(
                notebookId: activeNotebookId,
                notebookName: activeNotebookName,
                sources: sources,
                selectedSourceIds: $selectedSourceIds,
                onRefresh: { await loadNotebookData() },
                onPreviewSource: { sid in citationTarget = CitationPreviewTarget(sourceId: sid, citation: nil) }
            )
            .environmentObject(model)
        }
        .sheet(isPresented: $showNotesPodcastsSheet) {
            KBNotesAndPodcastsSheet(
                notebookId: activeNotebookId,
                selectedSourceIds: Array(selectedSourceIds),
                onSourcesChanged: { await loadNotebookData() }
            )
            .environmentObject(model)
        }
        .sheet(item: $citationTarget) { target in
            KBCitationSheet(sourceId: target.sourceId, citation: target.citation)
                .environmentObject(model)
        }
        .sheet(isPresented: Binding(get: { toTaskAnswerText != nil }, set: { if !$0 { toTaskAnswerText = nil } })) {
            toTaskSheet
        }
        .alert("新建专题笔记本", isPresented: $showNewNotebookAlert) {
            TextField("名称，如：老旧小区改造专题", text: $newNotebookName)
            Button("取消", role: .cancel) { newNotebookName = "" }
            Button("创建") {
                let name = newNotebookName.trimmingCharacters(in: .whitespacesAndNewlines)
                newNotebookName = ""
                guard !name.isEmpty else { return }
                Task {
                    await model.run {
                        let res = try await model.api.kbCreateNotebook(name: name, description: "")
                        let list = try await model.api.kbNotebooks()
                        notebooks = list.notebooks
                        activeNotebookId = res.notebook.id
                        await loadNotebookData()
                        model.showToast("已创建笔记本「\(name)」", tone: .ok)
                    }
                }
            }
        }
    }

    private func unavailableView(_ st: NotebookStatusResponse) -> some View {
        ScrollView {
            OACard(padding: 16) {
                VStack(alignment: .leading, spacing: 10) {
                    Text(st.enabled ? "Open Notebook 暂未连通" : "Open Notebook 尚未启用")
                        .font(OATypography.cardTitle)
                        .foregroundStyle(tokens.warn)
                    Text(st.enabled ? "连接地址：\(st.base_url)\n\(st.error ?? "请确认 oa-linux 上 Open Notebook 容器已运行。")" : "请先在服务器配置中启用 notebook.enabled，即可使用多轮语义问答、来源勾选与音频播客。")
                        .font(OATypography.small)
                        .foregroundStyle(tokens.muted)
                    Button("重新检测") {
                        Task { await loadAll(force: true) }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                }
            }
            .padding(16)
        }
    }

    private var notebookHeaderBar: some View {
        HStack(spacing: 8) {
            Menu {
                Button {
                    activeNotebookId = nil
                    Task { await loadNotebookData() }
                } label: {
                    Label("全部笔记本（全局检索）", systemImage: activeNotebookId == nil ? "checkmark" : "globe")
                }
                Divider()
                ForEach(notebooks) { nb in
                    Button {
                        activeNotebookId = nb.id
                        Task { await loadNotebookData() }
                    } label: {
                        Label("\(nb.name) (\(nb.source_count))", systemImage: activeNotebookId == nb.id ? "checkmark" : "book.closed")
                    }
                }
                Divider()
                Button {
                    showNewNotebookAlert = true
                } label: {
                    Label("新建专题笔记本…", systemImage: "plus.circle")
                }
                Button {
                    Task {
                        await model.run {
                            let r = try await model.api.kbMigrateToNotebook()
                            model.showToast("迁移完成：新增 \(r.created)、更新 \(r.updated)、跳过 \(r.skipped)", tone: .ok)
                            await loadAll(force: true)
                        }
                    }
                } label: {
                    Label("存量政策迁移入库", systemImage: "arrow.triangle.2.circlepath")
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: activeNotebookId == nil ? "globe" : "book.closed.fill")
                    Text(activeNotebookName)
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(.caption2)
                }
                .font(OATypography.small.weight(.semibold))
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(tokens.surface2)
                .foregroundStyle(tokens.fg)
                .clipShape(Capsule())
                .overlay(Capsule().stroke(tokens.line, lineWidth: 1))
            }

            Button {
                showSourcesSheet = true
            } label: {
                Text(activeNotebookId == nil ? "来源 \(sources.count)" : "已选 \(selectedSourceIds.count)/\(sources.count)")
                    .font(OATypography.meta.weight(.medium))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(tokens.accentSoft)
                    .foregroundStyle(tokens.accent)
                    .clipShape(Capsule())
            }

            Spacer()

            if activeNotebookId != nil {
                Menu {
                    Button("新建对话") {
                        activeSessionId = nil
                        messages = []
                    }
                    if !sessions.isEmpty {
                        Divider()
                        ForEach(sessions) { s in
                            Button(s.title) {
                                Task { await selectSession(s.id) }
                            }
                        }
                    }
                } label: {
                    Image(systemName: "clock.arrow.circlepath")
                        .foregroundStyle(tokens.fg2)
                        .padding(6)
                }
            }

            Button {
                showNotesPodcastsSheet = true
            } label: {
                Image(systemName: "headphones.circle")
                    .font(.title3)
                    .foregroundStyle(tokens.accent)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(tokens.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(tokens.lineSubtle).frame(height: 1)
        }
    }

    private var scenarioChipsBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(KBScenarioMode.allCases) { m in
                    Button {
                        mode = m
                        if m == .policyQA, activeNotebookId != nil {
                            selectedSourceIds = Set(sources.filter { !$0.obsolete }.map(\.id))
                        }
                    } label: {
                        Text(m.label)
                            .font(.caption.weight(.medium))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(mode == m ? tokens.accent : tokens.surface)
                            .foregroundStyle(mode == m ? tokens.accentFg : tokens.fg2)
                            .clipShape(Capsule())
                            .overlay(Capsule().stroke(mode == m ? tokens.accent : tokens.line, lineWidth: 1))
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
        .background(tokens.surface2)
    }

    private var chatList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if messages.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "sparkles.rectangle.stack")
                                .font(.largeTitle)
                                .foregroundStyle(tokens.accent)
                            Text(activeNotebookId == nil ? "全库智能问答" : "智能笔记本多轮问答")
                                .font(OATypography.cardTitle)
                                .foregroundStyle(tokens.fg)
                            Text("支持范围勾选、行内引用溯源、政策失效预警、笔记沉淀与通勤音频播客。")
                                .font(OATypography.small)
                                .foregroundStyle(tokens.muted)
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 44)
                        .padding(.horizontal, 24)
                    } else {
                        ForEach(messages) { msg in
                            messageRow(msg).id(msg.id)
                        }
                    }
                }
                .padding(14)
            }
            .scrollDismissesKeyboard(.interactively)
            .contentShape(Rectangle())
            .simultaneousGesture(TapGesture().onEnded {
                if inputFocused { dismissKeyboard() }
            })
            .onChange(of: messages.last?.content) { _, _ in
                if let lastId = messages.last?.id {
                    withAnimation(.easeOut(duration: 0.15)) {
                        proxy.scrollTo(lastId, anchor: .bottom)
                    }
                }
            }
        }
    }

    private func messageRow(_ msg: KBChatMessage) -> some View {
        let isUser = msg.role == "user"
        return VStack(alignment: isUser ? .trailing : .leading, spacing: 6) {
            Text(msg.content.isEmpty ? "正在检索并生成回答…" : msg.content)
                .font(OATypography.body)
                .foregroundStyle(isUser ? tokens.accentFg : tokens.fg)
                .textSelection(.enabled)
                .padding(12)
                .background(isUser ? tokens.accent : tokens.surface)
                .clipShape(RoundedRectangle(cornerRadius: 12))
                .overlay(
                    RoundedRectangle(cornerRadius: 12)
                        .stroke(isUser ? Color.clear : tokens.line, lineWidth: 1)
                )

            if let warnings = msg.obsolete_warnings, !warnings.isEmpty {
                Text("⚠️ \(warnings.joined(separator: "；"))")
                    .font(OATypography.meta)
                    .padding(8)
                    .background(tokens.badSoft)
                    .foregroundStyle(tokens.bad)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
            }

            if let cites = msg.citations, !cites.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(cites) { c in
                            Button {
                                citationTarget = CitationPreviewTarget(sourceId: c.source_id, citation: c)
                            } label: {
                                Text("[\(c.index)] \(c.obsolete ? "⚠️ " : "")\(c.title)")
                                    .font(.caption.weight(.medium))
                                    .lineLimit(1)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(c.obsolete ? tokens.badSoft : tokens.accentSoft)
                                    .foregroundStyle(c.obsolete ? tokens.bad : tokens.accent)
                                    .clipShape(Capsule())
                            }
                        }
                    }
                }
            }

            if !isUser && !msg.content.isEmpty && !streaming {
                HStack(spacing: 8) {
                    Button("复制") {
                        #if canImport(UIKit)
                        UIPasteboard.general.string = msg.content
                        #endif
                        model.showToast("已复制回答", tone: .ok)
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))

                    if let nbId = activeNotebookId {
                        Button("存为笔记") {
                            Task {
                                await model.run {
                                    let title = String(msg.content.prefix(24)).replacingOccurrences(of: "\n", with: " ")
                                    _ = try await model.api.kbCreateNote(notebookId: nbId, title: title.isEmpty ? "问答笔记" : title, content: msg.content, noteType: "ai")
                                    model.showToast("已存为笔记本笔记", tone: .ok)
                                }
                            }
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                    }

                    Button("转督办") {
                        toTaskItem = String(msg.content.split(separator: "\n").first ?? "").prefix(120).description
                        toTaskUnits = ""
                        toTaskDeadline = ""
                        toTaskAnswerText = msg.content
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
    }

    private var composerBar: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField(mode.placeholder, text: $inputText, axis: .vertical)
                .lineLimit(1...4)
                .textFieldStyle(.roundedBorder)
                .focused($inputFocused)
                .disabled(streaming)

            if inputFocused {
                Button {
                    dismissKeyboard()
                } label: {
                    Image(systemName: "keyboard.chevron.compact.down")
                        .font(.title3)
                        .foregroundStyle(tokens.muted)
                }
                .accessibilityLabel("收起键盘")
            }

            Button {
                dismissKeyboard()
                Task { await send() }
            } label: {
                if streaming {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.title2)
                }
            }
            .disabled(streaming || inputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(tokens.surface)
        .overlay(alignment: .top) {
            Rectangle().fill(tokens.lineSubtle).frame(height: 1)
        }
    }

    private var toTaskSheet: some View {
        NavigationStack {
            Form {
                Section("督办信息") {
                    TextField("督办事项描述", text: $toTaskItem)
                    TextField("责任单位（顿号或逗号分隔）", text: $toTaskUnits)
                    TextField("截止日期 YYYY-MM-DD（可选）", text: $toTaskDeadline)
                }
            }
            .navigationTitle("问答结论转督办")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { toTaskAnswerText = nil }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("创建") {
                        let quote = toTaskAnswerText
                        let units = toTaskUnits.split(whereSeparator: { "、,， ".contains($0) }).map(String.init).filter { !$0.isEmpty }
                        Task {
                            await model.run {
                                _ = try await model.api.kbCreateTaskFromAnswer(KBToTaskRequest(
                                    item: toTaskItem,
                                    units: units,
                                    direction: "down",
                                    deadline: toTaskDeadline.isEmpty ? nil : toTaskDeadline,
                                    source_title: activeNotebookName,
                                    quote: quote.map { String($0.prefix(400)) }
                                ))
                                toTaskAnswerText = nil
                                model.showToast("已创建督办事项", tone: .ok)
                            }
                        }
                    }
                    .disabled(toTaskItem.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || toTaskUnits.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }

    // MARK: - Data Actions

    private func loadAll(force: Bool) async {
        if status != nil && !force && !notebooks.isEmpty { return }
        if let st = try? await model.api.kbNotebookStatus() {
            status = st
            guard st.enabled && st.reachable else { return }
            if let r = try? await model.api.kbNotebooks() {
                notebooks = r.notebooks
                if activeNotebookId == nil, let pol = st.default_notebooks.policy_id {
                    activeNotebookId = pol
                }
            }
            await loadNotebookData()
        }
    }

    private func loadNotebookData() async {
        if let r = try? await model.api.kbSources(notebookId: activeNotebookId) {
            sources = r.sources
            if activeNotebookId != nil {
                selectedSourceIds = Set((mode == .policyQA ? sources.filter { !$0.obsolete } : sources).map(\.id))
            } else {
                selectedSourceIds.removeAll()
            }
        }
        if let nbId = activeNotebookId, let s = try? await model.api.kbSessions(notebookId: nbId) {
            sessions = s.sessions
        } else {
            sessions = []
        }
        activeSessionId = nil
        messages = []
    }

    private func selectSession(_ id: String) async {
        activeSessionId = id
        if let s = try? await model.api.kbSessionDetail(id) {
            messages = s.messages ?? []
        }
    }

    private func dismissKeyboard() {
        inputFocused = false
        #if canImport(UIKit)
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        #endif
    }

    private func send() async {
        let q = inputText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }
        dismissKeyboard()
        inputText = ""
        let userId = UUID().uuidString
        let aiId = UUID().uuidString
        messages.append(KBChatMessage(id: userId, role: "user", content: q, citations: nil, mode: mode, obsolete_warnings: nil, created_at: nil))
        messages.append(KBChatMessage(id: aiId, role: "assistant", content: "", citations: [], mode: mode, obsolete_warnings: [], created_at: nil))
        streaming = true
        defer { streaming = false }

        let req = NotebookAskRequest(
            session_id: activeNotebookId == nil ? nil : activeSessionId,
            notebook_id: activeNotebookId,
            question: q,
            mode: mode.rawValue,
            source_ids: activeNotebookId == nil ? nil : Array(selectedSourceIds),
            global: activeNotebookId == nil,
            stream: true
        )

        await model.run {
            let result = try await model.api.kbChatStream(req) { delta in
                Task { @MainActor in
                    if let idx = messages.firstIndex(where: { $0.id == aiId }) {
                        messages[idx].content += delta
                    }
                }
            }
            if let idx = messages.firstIndex(where: { $0.id == aiId }) {
                messages[idx].content = result.answer.isEmpty ? messages[idx].content : result.answer
                messages[idx].citations = result.citations
                messages[idx].obsolete_warnings = result.obsolete_warnings
            }
            if let sid = result.session_id, activeSessionId == nil {
                activeSessionId = sid
                if let nbId = activeNotebookId, let s = try? await model.api.kbSessions(notebookId: nbId) {
                    sessions = s.sessions
                }
            }
        }
    }
}
