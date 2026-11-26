import SwiftUI

enum ReviewSubTab: String, CaseIterable, Hashable {
    case doc
    case chat
    case archive
    case publish

    var label: String {
        switch self {
        case .doc: return "原文与附件"
        case .chat: return "追问助手"
        case .archive: return "归档与督办"
        case .publish: return "发布到 Docs"
        }
    }
}

struct ReviewCardDetailView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    let initialCard: CardRow
    let isBatchSelected: Bool
    let isSubmitting: Bool
    let onToggleBatchSelect: (Bool) -> Void
    let onSingleSubmit: (CardRow, String) -> Void
    let onCardUpdated: (CardRow) -> Void

    @State private var card: CardRow
    @State private var subTab: ReviewSubTab = .doc
    @State private var opinionText: String
    @State private var savingOpinion = false
    @State private var rechecking = false

    // Doc & Attachment state
    @State private var docResponse: CardDocumentResponse?
    @State private var docLoading = false
    @State private var selectedAttachment: CardAttachmentMeta?
    @State private var attachmentSlice: CardAttachmentSlice?
    @State private var attachmentLoading = false
    @State private var pageFilterText = ""
    @State private var lightboxRequest: LightboxTarget?

    // Chat state
    @State private var messages: [CardMessage] = []
    @State private var questionText = ""
    @State private var asking = false
    @State private var revisedOpinion: String?

    init(
        card: CardRow,
        isBatchSelected: Bool,
        isSubmitting: Bool,
        onToggleBatchSelect: @escaping (Bool) -> Void,
        onSingleSubmit: @escaping (CardRow, String) -> Void,
        onCardUpdated: @escaping (CardRow) -> Void
    ) {
        self.initialCard = card
        self.isBatchSelected = isBatchSelected
        self.isSubmitting = isSubmitting
        self.onToggleBatchSelect = onToggleBatchSelect
        self.onSingleSubmit = onSingleSubmit
        self.onCardUpdated = onCardUpdated
        self._card = State(initialValue: card)
        self._opinionText = State(initialValue: card.final_opinion ?? card.draft_opinion ?? card.card?.opinion ?? "")
    }

    private var isActionable: Bool {
        card.status == "ready" || card.status == "submit_failed"
    }

    private var isOpinionDirty: Bool {
        opinionText.trimmingCharacters(in: .whitespacesAndNewlines)
            != (card.final_opinion ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var singleSubmitLabel: String {
        switch card.status {
        case "submitting": return "正在提交…"
        case "submitted": return "已提交"
        default: return "批准并提交本件"
        }
    }

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    headerCard
                    composerCard
                    subTabBar
                    subTabBody
                }
                .padding(16)
            }
        }
        .navigationTitle("#\(card.seq) \(card.title)")
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("oa.review.detail")
        .onChange(of: initialCard) { _, latest in
            let sameCard = latest.card_id == card.card_id
            card = latest
            if !sameCard || !isOpinionDirty {
                opinionText = latest.final_opinion ?? latest.draft_opinion ?? latest.card?.opinion ?? ""
            }
        }
        .task(id: card.card_id) {
            await loadDocumentIfNeeded()
        }
        .sheet(item: $lightboxRequest) { target in
            EvidenceLightboxSheet(
                cardId: card.card_id,
                attachment: target.attachment,
                initialPage: target.page,
                maxPages: target.maxPages
            )
            .environmentObject(model)
            .environment(\.oaTokens, tokens)
        }
    }

    // MARK: - Header & Evidence Pills

    private var headerCard: some View {
        OACard(padding: 16) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    OABadge("ID \(card.request_id)", tone: .neutral, isCompactTag: true)
                    if let sender = card.sender, !sender.isEmpty {
                        Text(sender)
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.muted)
                    }
                    if let receivedAt = card.received_at, !receivedAt.isEmpty {
                        Text("· \(receivedAt)")
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.muted)
                    }
                    Spacer()
                    OABadge(card.statusText, tone: statusTone(for: card.status))
                }

                if card.status == "unknown" {
                    Button(rechecking ? "正在核验…" : "核验提交结果") {
                        Task { await recheckCard() }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                    .disabled(rechecking)
                }

                Text("\(card.seq). \(card.title)")
                    .font(OATypography.sectionTitle)
                    .foregroundStyle(tokens.fg)

                if let summary = card.card?.summary, !summary.isEmpty {
                    Text(summary)
                        .font(OATypography.body)
                        .foregroundStyle(tokens.fg2)
                }

                if let rel = card.card?.relevance {
                    HStack(spacing: 8) {
                        let unitsText = rel.units.isEmpty ? "" : "：\(rel.units.joined(separator: "、"))"
                        let reasonText = rel.reason.isEmpty ? "" : "（\(rel.reason)）"
                        OABadge(
                            "\(rel.has_task ? "涉及分管单位任务" : "分管单位无具体任务")\(unitsText)\(reasonText)",
                            tone: rel.has_task ? .accent : .neutral,
                            isCompactTag: true
                        )
                        if let notes = card.card?.completeness_notes, !notes.isEmpty {
                            Text("读取：\(notes)")
                                .font(OATypography.meta)
                                .foregroundStyle(tokens.muted)
                        }
                    }
                }

                if let checks = card.card?.needs_human_check, !checks.isEmpty {
                    HStack(alignment: .top, spacing: 8) {
                        Text("⚠️ 需人工核对：\(checks.joined(separator: "；"))")
                            .font(OATypography.small)
                            .foregroundStyle(tokens.warn)
                        Spacer()
                        Button("查看原文/原图") {
                            subTab = .doc
                            Task { await loadDocumentIfNeeded(force: true) }
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                    }
                    .padding(10)
                    .background(tokens.warnSoft)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }

                if let err = card.error, !err.isEmpty {
                    Text(err)
                        .font(OATypography.small)
                        .foregroundStyle(tokens.bad)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(tokens.badSoft)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }

                if let evidences = card.card?.evidence, !evidences.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(Array(evidences.enumerated()), id: \.offset) { _, ev in
                                Button {
                                    Task { await jumpToEvidence(ev) }
                                } label: {
                                    HStack(spacing: 6) {
                                        Text("📍 \([ev.source, ev.location].filter { !$0.isEmpty }.joined(separator: " · "))")
                                            .font(OATypography.meta.weight(.semibold))
                                            .foregroundStyle(tokens.accent)
                                        if !ev.quote.isEmpty {
                                            Text(ev.quote)
                                                .font(OATypography.meta)
                                                .foregroundStyle(tokens.muted)
                                                .lineLimit(1)
                                        }
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(tokens.surface2)
                                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(tokens.line, lineWidth: 1))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
        }
    }

    // MARK: - Composer with Batch Checkbox & Single Submit

    private var composerCard: some View {
        OACard(padding: 14, secondarySurface: true) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("拟办意见")
                        .font(OATypography.meta.weight(.semibold))
                        .foregroundStyle(tokens.muted)
                    Spacer()
                    Text(isOpinionDirty ? "未保存更改" : (isActionable ? "已保存" : card.statusText))
                        .font(OATypography.meta)
                        .foregroundStyle(isOpinionDirty ? tokens.warn : tokens.muted)
                }

                TextEditor(text: $opinionText)
                    .font(OATypography.body)
                    .frame(minHeight: 88)
                    .disabled(!isActionable)
                    .padding(6)
                    .background(tokens.surface)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(tokens.line, lineWidth: 1))
                    .accessibilityIdentifier("oa.review.opinion_editor")

                HStack(spacing: 8) {
                    Button(savingOpinion ? "保存中…" : "保存意见") {
                        Task { await saveOpinion(opinionText, toastMessage: "意见已保存") }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                    .disabled(!isActionable || savingOpinion)

                    Button("填入“已阅。”") {
                        let prev = opinionText
                        opinionText = "已阅。"
                        Task {
                            await saveOpinion("已阅。", toastMessage: nil)
                            model.showToast("已填入并保存“已阅。”", tone: .ok, actionLabel: "撤销") {
                                opinionText = prev
                                Task { await saveOpinion(prev, toastMessage: "已恢复原意见") }
                            }
                        }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                    .disabled(!isActionable || savingOpinion)

                    Spacer()
                }

                Divider()

                HStack(spacing: 10) {
                    Button {
                        onToggleBatchSelect(!isBatchSelected)
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: isBatchSelected ? "checkmark.square.fill" : "square")
                                .foregroundStyle(isBatchSelected ? tokens.accent : tokens.muted)
                            Text("加入待批准提交")
                                .font(OATypography.small.weight(.semibold))
                                .foregroundStyle(isBatchSelected ? tokens.accent : tokens.fg2)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(isBatchSelected ? tokens.accentSoft : tokens.surface)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(!isActionable)
                    .accessibilityIdentifier("oa.review.batch_toggle")

                    Spacer()

                    Button(singleSubmitLabel) {
                        onSingleSubmit(card, opinionText)
                    }
                    .buttonStyle(OAPrimaryButtonStyle(compact: true))
                    .disabled(!isActionable || isSubmitting)
                    .accessibilityIdentifier("oa.review.single_submit")
                }
            }
        }
    }

    // MARK: - Sub-Tabs

    private var subTabBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            OASegmentedPicker(
                options: ReviewSubTab.allCases.map { tab in
                    let hasWarn = tab == .archive && card.uncertainTasks
                    return OASegmentedOption(
                        value: tab,
                        label: hasWarn ? "\(tab.label) · 需核对" : tab.label,
                        accessibilityId: "oa.review.subtab.\(tab.rawValue)"
                    )
                },
                selection: $subTab,
                compact: true
            )
        }
    }

    @ViewBuilder
    private var subTabBody: some View {
        switch subTab {
        case .doc:
            docTabView
        case .chat:
            chatTabView
        case .archive:
            ReviewArchiveTab(card: card) { updated in
                card = updated
                onCardUpdated(updated)
            }
        case .publish:
            ReviewPublishTab(card: card)
        }
    }

    // MARK: - Tab 1: Document & Attachments

    private var docTabView: some View {
        VStack(alignment: .leading, spacing: 12) {
            if docLoading && docResponse == nil {
                OACard {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text("正在读取公文表单与附件清单…")
                            .font(OATypography.small)
                            .foregroundStyle(tokens.muted)
                    }
                }
            } else if let doc = docResponse {
                OACard(padding: 14) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text("表单字段")
                                .font(OATypography.cardTitle)
                                .foregroundStyle(tokens.fg)
                            Spacer()
                            Button("刷新原文") {
                                Task { await loadDocumentIfNeeded(force: true) }
                            }
                            .buttonStyle(OAGhostButtonStyle(compact: true))
                        }

                        ForEach(doc.fields.sorted(by: { $0.key < $1.key }), id: \.key) { k, v in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(k)
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.muted)
                                Text(v)
                                    .font(OATypography.small)
                                    .foregroundStyle(tokens.fg)
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }

                if !doc.opinions.isEmpty {
                    OACard(padding: 14) {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("已有签字意见（\(doc.opinions.count)）")
                                .font(OATypography.cardTitle)
                                .foregroundStyle(tokens.fg)
                            ForEach(Array(doc.opinions.enumerated()), id: \.offset) { _, op in
                                VStack(alignment: .leading, spacing: 2) {
                                    Text([op.user, op.at].compactMap { $0 }.joined(separator: " · "))
                                        .font(OATypography.meta)
                                        .foregroundStyle(tokens.muted)
                                    Text(op.text ?? "")
                                        .font(OATypography.small)
                                        .foregroundStyle(tokens.fg2)
                                }
                                .padding(.vertical, 2)
                            }
                        }
                    }
                }

                OACard(padding: 14) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("附件（\(doc.attachments.count)）")
                            .font(OATypography.cardTitle)
                            .foregroundStyle(tokens.fg)

                        if doc.attachments.isEmpty {
                            Text("该公文无附件。")
                                .font(OATypography.small)
                                .foregroundStyle(tokens.muted)
                        } else {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 8) {
                                    ForEach(doc.attachments) { att in
                                        let active = selectedAttachment?.attachment_id == att.attachment_id
                                        Button {
                                            Task { await loadAttachment(att, pages: nil, cursor: nil) }
                                        } label: {
                                            Text(att.downloadable ? att.name : "\(att.name)（不可下载）")
                                                .font(.system(size: 12.5, weight: active ? .semibold : .medium))
                                                .foregroundStyle(active ? tokens.accentFg : tokens.fg)
                                                .padding(.horizontal, 10)
                                                .padding(.vertical, 6)
                                                .background(active ? tokens.accent : tokens.surface2)
                                                .clipShape(Capsule())
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(!att.downloadable)
                                    }
                                }
                            }

                            if let att = selectedAttachment {
                                HStack(spacing: 8) {
                                    TextField("页码如 3 或 3-5", text: $pageFilterText)
                                        .textFieldStyle(.roundedBorder)
                                        .font(OATypography.small)
                                    Button("读页") {
                                        let p = pageFilterText.trimmingCharacters(in: .whitespacesAndNewlines)
                                        if !p.isEmpty {
                                            Task { await loadAttachment(att, pages: p, cursor: nil) }
                                        }
                                    }
                                    .buttonStyle(OAGhostButtonStyle(compact: true))
                                    Button("原图灯箱") {
                                        let p = Int(pageFilterText.split(separator: "-").first ?? "1") ?? 1
                                        lightboxRequest = LightboxTarget(
                                            attachment: att,
                                            page: max(1, p),
                                            maxPages: attachmentSlice?.expected_pages
                                        )
                                    }
                                    .buttonStyle(OAGhostButtonStyle(compact: true))
                                }
                            }

                            if attachmentLoading {
                                HStack(spacing: 8) {
                                    ProgressView()
                                    Text("正在读取附件内容…")
                                        .font(OATypography.small)
                                        .foregroundStyle(tokens.muted)
                                }
                            } else if let slice = attachmentSlice {
                                Text("\(slice.format ?? "") · \(slice.expected_pages.map(String.init) ?? "-") 页 · 完整性 \(slice.completeness ?? "-")")
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.muted)

                                Text(slice.text.isEmpty ? "（无提取正文）" : slice.text)
                                    .font(OATypography.small)
                                    .foregroundStyle(tokens.fg2)
                                    .padding(10)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(tokens.surface2)
                                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))

                                if let next = slice.next_cursor, let att = selectedAttachment {
                                    Button(slice.mode == "index" ? "目录下一页" : "继续读") {
                                        Task { await loadAttachment(att, pages: nil, cursor: next) }
                                    }
                                    .buttonStyle(OAGhostButtonStyle(compact: true))
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // MARK: - Tab 2: Chat Assistant

    private var chatTabView: some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                Text("追问公文细节")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                if messages.isEmpty {
                    Text("针对本件公文提问，助手会结合正文与附件核对作答，必要时给出修改意见草稿。")
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.muted)
                } else {
                    ForEach(Array(messages.enumerated()), id: \.offset) { _, msg in
                        VStack(alignment: .leading, spacing: 3) {
                            Text(msg.role == "user" ? "我" : "助手")
                                .font(OATypography.meta.weight(.semibold))
                                .foregroundStyle(msg.role == "user" ? tokens.accent : tokens.muted)
                            Text(msg.content)
                                .font(OATypography.small)
                                .foregroundStyle(tokens.fg2)
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(msg.role == "user" ? tokens.accentSoft : tokens.surface2)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                }

                if let revised = revisedOpinion, !revised.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("建议修改意见")
                            .font(OATypography.meta.weight(.semibold))
                            .foregroundStyle(tokens.accent)
                        Text(revised)
                            .font(OATypography.small)
                            .foregroundStyle(tokens.fg)
                        Button("采纳到拟办意见") {
                            opinionText = revised
                            model.showToast("已填入拟办意见栏，请核对保存", tone: .info)
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(tokens.accentSoft)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }

                HStack(spacing: 8) {
                    TextField("输入追问内容…", text: $questionText)
                        .textFieldStyle(.roundedBorder)
                        .font(OATypography.small)
                    Button(asking ? "发送中…" : "追问") {
                        Task { await sendQuestion() }
                    }
                    .buttonStyle(OAPrimaryButtonStyle(compact: true))
                    .disabled(asking || questionText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .task(id: "\(card.card_id):chat") {
            if let res = try? await model.api.cardMessages(card.card_id) {
                messages = res.messages
            }
        }
    }

    // MARK: - Actions

    private func statusTone(for status: String) -> OABadgeTone {
        switch status {
        case "ready": return .accent
        case "submitted": return .ok
        case "submit_failed", "failed": return .bad
        case "unknown": return .warn
        default: return .neutral
        }
    }

    private func saveOpinion(_ text: String, toastMessage: String?) async {
        savingOpinion = true
        defer { savingOpinion = false }
        do {
            let updated = try await model.api.saveOpinion(card.card_id, text)
            card = updated
            onCardUpdated(updated)
            if let toastMessage {
                model.showToast(toastMessage, tone: .ok)
            }
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func recheckCard() async {
        rechecking = true
        defer { rechecking = false }
        do {
            let updated = try await model.api.recheck(card.card_id)
            card = updated
            onCardUpdated(updated)
            await model.refreshAll()
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func loadDocumentIfNeeded(force: Bool = false) async {
        guard force || docResponse == nil else { return }
        docLoading = true
        defer { docLoading = false }
        if let doc = try? await model.api.cardDocument(card.card_id) {
            docResponse = doc
        }
    }

    private func loadAttachment(_ att: CardAttachmentMeta, pages: String?, cursor: String?) async {
        selectedAttachment = att
        attachmentLoading = true
        defer { attachmentLoading = false }
        do {
            attachmentSlice = try await model.api.cardAttachment(
                card.card_id,
                attachmentId: att.attachment_id,
                pages: pages,
                cursor: cursor
            )
        } catch {
            model.showToast("读取附件失败：\(error.localizedDescription)", tone: .bad)
        }
    }

    private func jumpToEvidence(_ ev: Evidence) async {
        subTab = .doc
        await loadDocumentIfNeeded()
        guard let doc = docResponse, let att = matchAttachment(ev.source, in: doc.attachments) else {
            model.showToast("未找到匹配的附件", tone: .warn)
            return
        }
        let pages = parseEvidencePages(ev.location)
        pageFilterText = pages ?? ""
        await loadAttachment(att, pages: pages, cursor: nil)
    }

    private func matchAttachment(_ source: String, in attachments: [CardAttachmentMeta]) -> CardAttachmentMeta? {
        if let exact = attachments.first(where: { $0.name == source }) { return exact }
        if let contains = attachments.first(where: { !$0.name.isEmpty && (source.contains($0.name) || $0.name.contains(source)) }) {
            return contains
        }
        return attachments.first(where: \.downloadable) ?? attachments.first
    }

    private func parseEvidencePages(_ location: String) -> String? {
        let pattern = #"(?:p|页|第)\s*(\d+(?:\s*[-–]\s*\d+)?)|^(\d+(?:\s*[-–]\s*\d+)?)$"#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
              let match = regex.firstMatch(in: location, range: NSRange(location.startIndex..., in: location)) else {
            return nil
        }
        for idx in 1...2 {
            if let r = Range(match.range(at: idx), in: location) {
                return String(location[r]).replacingOccurrences(of: " ", with: "").replacingOccurrences(of: "–", with: "-")
            }
        }
        return nil
    }

    private func sendQuestion() async {
        let q = questionText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }
        asking = true
        questionText = ""
        messages.append(CardMessage(role: "user", content: q, created_at: Date().timeIntervalSince1970 * 1000))
        defer { asking = false }
        do {
            let reply = try await model.api.ask(card.card_id, q)
            messages.append(CardMessage(role: "assistant", content: reply.answer, created_at: Date().timeIntervalSince1970 * 1000))
            revisedOpinion = reply.revised_opinion
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }
}

private struct LightboxTarget: Identifiable {
    let id = UUID()
    let attachment: CardAttachmentMeta
    let page: Int
    let maxPages: Int?
}

private struct EvidenceLightboxSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens
    @Environment(\.dismiss) private var dismiss

    let cardId: String
    let attachment: CardAttachmentMeta
    let maxPages: Int?

    @State private var page: Int
    @State private var imageData: Data?
    @State private var loading = false
    @State private var errorMessage: String?
    @State private var zoomScale: CGFloat = 1.0

    init(cardId: String, attachment: CardAttachmentMeta, initialPage: Int, maxPages: Int?) {
        self.cardId = cardId
        self.attachment = attachment
        self.maxPages = maxPages
        self._page = State(initialValue: max(1, initialPage))
    }

    var body: some View {
        NavigationStack {
            ZStack {
                tokens.bg.ignoresSafeArea()
                VStack(spacing: 12) {
                    HStack {
                        Button("上一页") {
                            if page > 1 { page -= 1 }
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                        .disabled(page <= 1 || loading)

                        Spacer()
                        Text(maxPages.map { "第 \(page) / \($0) 页" } ?? "第 \(page) 页")
                            .font(OATypography.small.weight(.semibold))
                            .foregroundStyle(tokens.fg)
                        Spacer()

                        Button("下一页") {
                            if maxPages == nil || page < maxPages! { page += 1 }
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                        .disabled((maxPages != nil && page >= maxPages!) || loading)
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 8)

                    Spacer()
                    if loading {
                        ProgressView("正在加载页图…")
                    } else if let data = imageData, let uiImage = UIImage(data: data) {
                        ScrollView([.horizontal, .vertical]) {
                            Image(uiImage: uiImage)
                                .resizable()
                                .scaledToFit()
                                .scaleEffect(zoomScale)
                                .frame(maxWidth: .infinity)
                        }
                    } else {
                        Text(errorMessage ?? "无法获取该页原图")
                            .font(OATypography.small)
                            .foregroundStyle(tokens.muted)
                            .padding()
                    }
                    Spacer()

                    HStack {
                        Button(zoomScale > 1.1 ? "适合窗口" : "放大 2x") {
                            zoomScale = zoomScale > 1.1 ? 1.0 : 2.0
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                    }
                    .padding(.bottom, 12)
                }
            }
            .navigationTitle(attachment.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .task(id: page) {
                await loadPage()
            }
        }
    }

    private func loadPage() async {
        loading = true
        errorMessage = nil
        imageData = nil
        defer { loading = false }
        do {
            imageData = try await model.api.cardEvidenceImage(
                cardId,
                attachmentId: attachment.attachment_id,
                unit: "p\(page)"
            )
        } catch {
            errorMessage = "无法获取 p\(page) 页图：\(error.localizedDescription)"
        }
    }
}
