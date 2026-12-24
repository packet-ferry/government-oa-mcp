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
    @State private var retryingFailed = false

    // Doc & Attachment state
    @State private var docResponse: CardDocumentResponse?
    @State private var docLoading = false
    @State private var readerTarget: AttachmentReaderTarget?
    @State private var lightboxRequest: LightboxTarget?

    // Chat & inline rewrite state
    @State private var messages: [CardMessage] = []
    @State private var questionText = ""
    @State private var asking = false
    @State private var revisedOpinion: String?
    @State private var revisedTasks: [ArchiveTask]?
    @State private var rewriteIdea = ""
    @State private var rewriting = false
    @State private var rewritePreview: AskAnswer?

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
        .fullScreenCover(item: $readerTarget) { target in
            AttachmentReaderSheet(
                cardId: card.card_id,
                attachment: target.attachment,
                initialPage: target.initialPage,
                preferredMode: target.preferredMode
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
                    VStack(alignment: .leading, spacing: 8) {
                        Text(err)
                            .font(OATypography.small)
                            .foregroundStyle(tokens.bad)
                        if card.status == "failed" || card.status == "skipped" {
                            Button(retryingFailed ? "正在重新批阅…" : "重新批阅失败件") {
                                Task { await retryFailedInBatch() }
                            }
                            .buttonStyle(OAGhostButtonStyle(compact: true))
                            .disabled(retryingFailed || (model.running?.isEmpty == false))
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(tokens.badSoft)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                } else if card.status == "failed" || card.status == "skipped" {
                    Button(retryingFailed ? "正在重新批阅…" : "重新批阅失败件") {
                        Task { await retryFailedInBatch() }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                    .disabled(retryingFailed || (model.running?.isEmpty == false))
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

                if isActionable {
                    HStack(spacing: 8) {
                        TextField("输入想法让助手重写，如：改由房管所牵头、限周五前报送", text: $rewriteIdea)
                            .textFieldStyle(.roundedBorder)
                            .font(OATypography.small)
                            .onSubmit {
                                Task { await runInlineRewrite() }
                            }
                        Button(rewriting ? "重写中…" : "按想法重写") {
                            Task { await runInlineRewrite() }
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                        .disabled(rewriting || rewriteIdea.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    if let preview = rewritePreview {
                        VStack(alignment: .leading, spacing: 6) {
                            if !preview.answer.isEmpty {
                                Text(preview.answer)
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.muted)
                            }
                            if let op = preview.revised_opinion, !op.isEmpty {
                                Text(op)
                                    .font(OATypography.small.weight(.medium))
                                    .foregroundStyle(tokens.fg)
                            }
                            if let tasks = preview.revised_tasks {
                                Text(tasks.isEmpty ? "同步清空督办草稿（无须督办事项）" : "同步调整督办草稿（\(tasks.count) 项）：\(tasks.map { $0.item }.joined(separator: "；"))")
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.accent)
                            }
                            HStack(spacing: 8) {
                                if let op = preview.revised_opinion, !op.isEmpty {
                                    Button(preview.revised_tasks != nil ? "✓ 采用意见并同步督办" : "✓ 采用并保存") {
                                        Task { await adoptSuggestion(op, tasks: preview.revised_tasks) }
                                    }
                                    .buttonStyle(OAPrimaryButtonStyle(compact: true))
                                }
                                Button("收起") {
                                    rewritePreview = nil
                                }
                                .buttonStyle(OAGhostButtonStyle(compact: true))
                            }
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(tokens.accentSoft)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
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
                            VStack(spacing: 8) {
                                ForEach(doc.attachments) { att in
                                    Button {
                                        readerTarget = AttachmentReaderTarget(attachment: att)
                                    } label: {
                                        HStack(alignment: .center, spacing: 12) {
                                            OABadge(
                                                AttachmentFormatHelper.label(for: att.name),
                                                tone: AttachmentFormatHelper.tone(for: att.name),
                                                isCompactTag: true
                                            )
                                            VStack(alignment: .leading, spacing: 3) {
                                                Text(att.name)
                                                    .font(.system(size: 13.5, weight: .medium))
                                                    .foregroundStyle(att.downloadable ? tokens.fg : tokens.muted)
                                                    .multilineTextAlignment(.leading)
                                                    .lineLimit(3)
                                                Text(att.downloadable ? "点击全屏阅读 · 原版版式 / 精排正文" : "该附件暂不支持下载预览")
                                                    .font(OATypography.meta)
                                                    .foregroundStyle(tokens.muted)
                                            }
                                            Spacer(minLength: 4)
                                            if att.downloadable {
                                                Image(systemName: "chevron.right")
                                                    .font(.system(size: 12, weight: .semibold))
                                                    .foregroundStyle(tokens.muted)
                                            }
                                        }
                                        .padding(12)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(tokens.surface2)
                                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(tokens.line, lineWidth: 1))
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(!att.downloadable)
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
                        if let tasks = revisedTasks {
                            Text(tasks.isEmpty ? "同步清空督办草稿（无须督办事项）" : "同步调整督办草稿（\(tasks.count) 项）：\(tasks.map(\.item).joined(separator: "；"))")
                                .font(OATypography.meta)
                                .foregroundStyle(tokens.accent)
                        }
                        Button(revisedTasks != nil ? "✓ 采用意见并同步督办" : "✓ 一键采用建议意见") {
                            Task { await adoptSuggestion(revised, tasks: revisedTasks) }
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                        .disabled(!isActionable)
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

    private func retryFailedInBatch() async {
        guard !retryingFailed else { return }
        retryingFailed = true
        defer { retryingFailed = false }
        do {
            let res = try await model.api.retry(card.batch_id)
            model.showToast("已开始重新批阅本批 \(res.count) 件失败/跳过公文", tone: .ok)
            await model.refreshAll()
        } catch {
            model.showToast("重新批阅失败：\(error.localizedDescription)", tone: .bad)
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

    private func jumpToEvidence(_ ev: Evidence) async {
        await loadDocumentIfNeeded()
        guard let doc = docResponse, let att = matchAttachment(ev.source, in: doc.attachments) else {
            subTab = .doc
            model.showToast("未找到匹配的附件", tone: .warn)
            return
        }
        let firstPage = parseEvidencePages(ev.location).flatMap { raw in
            Int(raw.split(separator: "-").first ?? "")
        }
        readerTarget = AttachmentReaderTarget(attachment: att, initialPage: firstPage)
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
            revisedTasks = reply.revised_tasks
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func runInlineRewrite() async {
        let idea = rewriteIdea.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !idea.isEmpty else { return }
        rewriting = true
        defer { rewriting = false }
        let prompt = "请根据我的以下想法重新拟定本件公文的拟办意见（如涉及责任单位或截止时间变化，请一并调整督办草稿）：\(idea)"
        do {
            let reply = try await model.api.ask(card.card_id, prompt)
            rewriteIdea = ""
            messages.append(CardMessage(role: "user", content: prompt, created_at: Date().timeIntervalSince1970 * 1000))
            messages.append(CardMessage(role: "assistant", content: reply.answer, created_at: Date().timeIntervalSince1970 * 1000))
            rewritePreview = reply
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func adoptSuggestion(_ nextOpinion: String, tasks nextTasks: [ArchiveTask]?) async {
        let prevOpinion = opinionText
        let prevArchive = card.archive
        let prevExcluded = card.archive_status == "excluded"
        savingOpinion = true
        defer { savingOpinion = false }
        do {
            var latest = try await model.api.saveOpinion(card.card_id, nextOpinion)
            opinionText = nextOpinion
            var syncedTasks = false
            if let nextTasks, var nextArchive = latest.archive, !prevExcluded {
                nextArchive.tasks = nextTasks
                if !nextTasks.isEmpty && !nextArchive.handling.contains("task") {
                    nextArchive.handling.append("task")
                }
                latest = try await model.api.updateArchive(card.card_id, archive: nextArchive, excluded: false)
                syncedTasks = true
            }
            card = latest
            onCardUpdated(latest)
            rewritePreview = nil
            revisedOpinion = nil
            revisedTasks = nil
            model.showToast(syncedTasks ? "已采用建议意见并同步更新督办草稿" : "已采用并保存建议意见", tone: .ok, actionLabel: "撤销") {
                Task {
                    opinionText = prevOpinion
                    _ = try? await model.api.saveOpinion(card.card_id, prevOpinion)
                    if syncedTasks, let prevArchive {
                        if let restored = try? await model.api.updateArchive(card.card_id, archive: prevArchive, excluded: prevExcluded) {
                            card = restored
                            onCardUpdated(restored)
                        }
                    }
                }
            }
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

struct EvidenceLightboxSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens
    @Environment(\.dismiss) private var dismiss

    let source: AttachmentReaderSource
    let attachment: CardAttachmentMeta
    let maxPages: Int?

    @State private var page: Int
    @State private var imageData: Data?
    @State private var loading = false
    @State private var errorMessage: String?
    @State private var zoomScale: CGFloat = 1.0

    init(source: AttachmentReaderSource, attachment: CardAttachmentMeta, initialPage: Int, maxPages: Int?) {
        self.source = source
        self.attachment = attachment
        self.maxPages = maxPages
        self._page = State(initialValue: max(1, initialPage))
    }

    init(cardId: String, attachment: CardAttachmentMeta, initialPage: Int, maxPages: Int?) {
        self.init(source: .card(cardId), attachment: attachment, initialPage: initialPage, maxPages: maxPages)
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
            switch source {
            case .card(let cardId):
                imageData = try await model.api.cardEvidenceImage(
                    cardId,
                    attachmentId: attachment.attachment_id,
                    unit: "p\(page)"
                )
            case .oaDoc(let requestId):
                imageData = try await model.api.oaEvidenceImage(
                    requestId,
                    attachmentId: attachment.attachment_id,
                    unit: "p\(page)"
                )
            }
        } catch {
            errorMessage = "无法获取 p\(page) 页图：\(error.localizedDescription)"
        }
    }
}
