import SwiftUI

enum ReviewFilter: String, CaseIterable, Hashable {
    case all
    case pending
    case done
    case attention
    case failed

    var label: String {
        switch self {
        case .all: return "全部"
        case .pending: return "待批"
        case .done: return "已批"
        case .attention: return "需核对"
        case .failed: return "失败/跳过"
        }
    }
}

private struct ApprovalSheetContext: Identifiable {
    let id = UUID()
    let cards: [CardRow]
    let single: Bool
}

struct ReviewWorkbenchView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    @State private var filter: ReviewFilter = .all
    @State private var searchText = ""
    @State private var selectedIds: Set<String> = []
    @State private var activeCard: CardRow?
    @State private var showStartBatchSheet = false
    @State private var batchLimit = 10
    @State private var batchSkipText = ""
    @State private var approvalSheet: ApprovalSheetContext?
    @State private var submitting = false
    @State private var retryingFailed = false
    @State private var showOAQuery = false

    private var allCards: [CardRow] {
        model.currentBatch?.cards ?? []
    }

    private var retryableFailedCount: Int {
        allCards.filter { $0.status == "failed" || $0.status == "skipped" }.count
    }

    private var filteredCards: [CardRow] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return allCards.filter { c in
            guard matchesFilter(c, filter) else { return false }
            guard !q.isEmpty else { return true }
            let hay = [
                c.title,
                c.request_id,
                c.sender ?? "",
                c.card?.summary ?? "",
                c.final_opinion ?? "",
                (c.card?.relevance.units ?? []).joined(separator: " "),
            ].joined(separator: " ").lowercased()
            return hay.contains(q)
        }
    }

    private var selectedActionableCount: Int {
        allCards.filter { selectedIds.contains($0.card_id) && isActionable($0) }.count
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            tokens.bg.ignoresSafeArea()

            VStack(spacing: 0) {
                batchHeaderBar
                filterAndSearchBar

                if filteredCards.isEmpty {
                    ScrollView {
                        OACard {
                            OAEmptyState(
                                title: allCards.isEmpty ? "暂无批阅批次" : "没有符合筛选条件的公文",
                                message: allCards.isEmpty ? "点击“开始批阅”读取最新待办公文队列。" : "请调整筛选条件或搜索关键词。",
                                systemImage: "doc.text",
                                actionLabel: allCards.isEmpty ? "开始批阅" : "重置筛选"
                            ) {
                                if allCards.isEmpty {
                                    showStartBatchSheet = true
                                } else {
                                    filter = .all
                                    searchText = ""
                                }
                            }
                        }
                        .padding(16)
                    }
                } else {
                    ScrollView {
                        LazyVStack(spacing: 10) {
                            ForEach(filteredCards) { card in
                                cardRowView(card)
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.top, 10)
                        .padding(.bottom, selectedActionableCount > 0 ? 84 : 16)
                    }
                    .refreshable {
                        await Task { await model.refreshAll() }.value
                    }
                }
            }

            if selectedActionableCount > 0 {
                batchApproveBar
                    .padding(.horizontal, 14)
                    .padding(.bottom, 10)
            }
        }
        .accessibilityIdentifier("oa.review.workbench")
        .navigationDestination(item: $activeCard) { card in
            ReviewCardDetailView(
                card: latestCard(for: card),
                isBatchSelected: selectedIds.contains(card.card_id),
                isSubmitting: submitting,
                onToggleBatchSelect: { on in
                    if on { selectedIds.insert(card.card_id) }
                    else { selectedIds.remove(card.card_id) }
                },
                onSingleSubmit: { targetCard, draftOpinion in
                    Task {
                        await submitCards([targetCard], single: true, draftOverrides: [targetCard.card_id: draftOpinion])
                    }
                },
                onCardUpdated: { updated in
                    replaceCard(updated)
                }
            )
        }
        .navigationDestination(isPresented: $showOAQuery) {
            OAQueryView()
        }
        .sheet(isPresented: $showStartBatchSheet) {
            startBatchSheet
        }
        .sheet(item: $approvalSheet) { ctx in
            ReviewApprovalSheet(
                cards: ctx.cards,
                single: ctx.single,
                onCancel: { approvalSheet = nil },
                onConfirm: { confirmedIds in
                    approvalSheet = nil
                    Task { await executeApprove(cardIds: confirmedIds, single: ctx.single) }
                }
            )
            .environment(\.oaTokens, tokens)
        }
    }

    // MARK: - Top Batch Bar

    private var batchHeaderBar: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                if !model.batches.isEmpty {
                    Menu {
                        ForEach(model.batches) { b in
                            Button {
                                Task { await model.loadBatch(b.batch_id) }
                            } label: {
                                Text("\(b.limit_n) 件 · \(b.status)")
                            }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Text(model.currentBatch.map { "批次 \($0.cards.count) 件 · \($0.batch.status)" } ?? "选择批次")
                                .font(OATypography.small.weight(.semibold))
                                .foregroundStyle(tokens.fg)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(tokens.muted)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(tokens.surface2)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                } else {
                    Text("批阅工作台")
                        .font(OATypography.cardTitle)
                        .foregroundStyle(tokens.fg)
                }

                Spacer()

                Button {
                    showOAQuery = true
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 11.5, weight: .semibold))
                        Text("查公文")
                    }
                }
                .buttonStyle(OAGhostButtonStyle(compact: true))
                .accessibilityIdentifier("oa.review.open_query")

                if let runningId = model.running, !runningId.isEmpty {
                    Button("取消批次") {
                        Task {
                            _ = try? await model.api.cancelBatch(runningId)
                            await model.refreshAll()
                        }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                } else {
                    if retryableFailedCount > 0 {
                        Button(retryingFailed ? "重批中…" : "重批失败 (\(retryableFailedCount))") {
                            Task { await retryFailedCards() }
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                        .disabled(retryingFailed)
                        .accessibilityIdentifier("oa.review.retry_failed")
                    }
                    Button("开始批阅") {
                        showStartBatchSheet = true
                    }
                    .buttonStyle(OAPrimaryButtonStyle(compact: true))
                    .accessibilityIdentifier("oa.review.start_batch")
                }
            }

            if let note = model.currentBatch?.batch.note, !note.isEmpty {
                Text(note)
                    .font(OATypography.meta)
                    .foregroundStyle(tokens.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(tokens.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(tokens.lineSubtle).frame(height: 1)
        }
    }

    // MARK: - Filters & Search

    private var filterAndSearchBar: some View {
        VStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                OASegmentedPicker(
                    options: ReviewFilter.allCases.map { f in
                        let cnt = allCards.filter { matchesFilter($0, f) }.count
                        return OASegmentedOption(
                            value: f,
                            label: f.label,
                            count: cnt,
                            countTone: f == .attention && cnt > 0 ? .warn : (f == .pending && cnt > 0 ? .accent : .neutral),
                            accessibilityId: "oa.review.filter.\(f.rawValue)"
                        )
                    },
                    selection: $filter,
                    compact: true
                )
                .padding(.horizontal, 16)
            }

            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(tokens.muted)
                    TextField("搜索标题、单位、摘要、ID…", text: $searchText)
                        .font(OATypography.small)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(tokens.surface2)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))

                Button("一键勾选无任务") {
                    pickNoTaskCards()
                }
                .buttonStyle(OAGhostButtonStyle(compact: true))
                .accessibilityIdentifier("oa.review.pick_notask")
            }
            .padding(.horizontal, 16)
        }
        .padding(.vertical, 8)
        .background(tokens.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(tokens.lineSubtle).frame(height: 1)
        }
    }

    // MARK: - Card Row

    private func cardRowView(_ card: CardRow) -> some View {
        let checked = selectedIds.contains(card.card_id)
        let actionable = isActionable(card)
        return OACard(padding: 13) {
            HStack(alignment: .top, spacing: 10) {
                Button {
                    guard actionable else { return }
                    if checked { selectedIds.remove(card.card_id) }
                    else { selectedIds.insert(card.card_id) }
                } label: {
                    Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                        .font(.system(size: 20))
                        .foregroundStyle(actionable ? (checked ? tokens.accent : tokens.muted) : tokens.line)
                }
                .buttonStyle(.plain)
                .disabled(!actionable)
                .padding(.top, 2)

                Button {
                    activeCard = card
                } label: {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Text("#\(card.seq) · \(card.received_at ?? card.request_id)")
                                .font(OATypography.meta)
                                .foregroundStyle(tokens.muted)
                            Spacer()
                            OABadge(card.statusText, tone: tone(for: card.status), isCompactTag: true)
                        }

                        Text(card.title)
                            .font(OATypography.cardTitle)
                            .foregroundStyle(tokens.fg)
                            .multilineTextAlignment(.leading)

                        if let summary = card.card?.summary, !summary.isEmpty {
                            Text(summary)
                                .font(OATypography.small)
                                .foregroundStyle(tokens.fg2)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                        }

                        HStack(spacing: 6) {
                            if let rel = card.card?.relevance {
                                if !rel.units.isEmpty {
                                    ForEach(rel.units.prefix(3), id: \.self) { u in
                                        OABadge(u, tone: .accent, isCompactTag: true)
                                    }
                                } else if !rel.has_task {
                                    OABadge("无分管任务·已阅", tone: .neutral, isCompactTag: true)
                                }
                            }
                            if card.needsHumanCheck {
                                OABadge("需核对", tone: .warn, isCompactTag: true)
                            }
                            if card.archive_status == "excluded" {
                                OABadge("不入库", tone: .neutral, isCompactTag: true)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(.plain)
            }
        }
        .accessibilityIdentifier("oa.review.card.\(card.card_id)")
    }

    // MARK: - Batch Approve Floating Bar

    private var batchApproveBar: some View {
        HStack(spacing: 10) {
            Text("已选 \(selectedActionableCount) 件待批准")
                .font(OATypography.small.weight(.semibold))
                .foregroundStyle(tokens.fg)
            Spacer()
            Button("清空") {
                selectedIds.removeAll()
            }
            .buttonStyle(OAGhostButtonStyle(compact: true))
            Button(submitting ? "提交中…" : "批准并提交") {
                let chosen = allCards.filter { selectedIds.contains($0.card_id) && isActionable($0) }
                Task { await submitCards(chosen, single: false, draftOverrides: [:]) }
            }
            .buttonStyle(OAPrimaryButtonStyle(compact: true))
            .disabled(submitting)
            .accessibilityIdentifier("oa.review.batch_approve")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(tokens.surface)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(tokens.line, lineWidth: 1))
        .oaShadow(tokens.shadowMd)
    }

    // MARK: - Start Batch Sheet

    private var startBatchSheet: some View {
        NavigationStack {
            Form {
                Stepper("读取数量：\(batchLimit) 件", value: $batchLimit, in: 1...30)
                Section("跳过编号（可选，逗号或空格分隔）") {
                    TextField("如：28000001, 28000002", text: $batchSkipText)
                }
            }
            .navigationTitle("开始新批阅批次")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { showStartBatchSheet = false }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("开始批阅") {
                        showStartBatchSheet = false
                        let skip = batchSkipText
                            .split { $0 == "," || $0 == "，" || $0 == " " || $0 == "\n" }
                            .map(String.init)
                            .filter { !$0.isEmpty }
                        Task {
                            await model.run {
                                let res = try await model.api.startBatch(limit: batchLimit, skip: skip)
                                await model.refreshAll()
                                await model.loadBatch(res.batch_id)
                            }
                        }
                    }
                }
            }
        }
    }

    // MARK: - Helpers & Submission

    private func isActionable(_ c: CardRow) -> Bool {
        c.status == "ready" || c.status == "submit_failed"
    }

    private func matchesFilter(_ c: CardRow, _ f: ReviewFilter) -> Bool {
        switch f {
        case .all: return true
        case .pending: return ["queued", "reviewing", "ready", "submitting", "submit_failed", "unknown"].contains(c.status)
        case .done: return c.status == "submitted"
        case .attention: return c.needsHumanCheck
        case .failed: return c.status == "failed" || c.status == "skipped"
        }
    }

    private func tone(for status: String) -> OABadgeTone {
        switch status {
        case "ready": return .accent
        case "submitted": return .ok
        case "submit_failed", "failed": return .bad
        case "unknown": return .warn
        default: return .neutral
        }
    }

    private func latestCard(for card: CardRow) -> CardRow {
        allCards.first { $0.card_id == card.card_id } ?? card
    }

    private func replaceCard(_ updated: CardRow) {
        if var batch = model.currentBatch,
           let idx = batch.cards.firstIndex(where: { $0.card_id == updated.card_id }) {
            var cards = batch.cards
            cards[idx] = updated
            model.currentBatch = BatchDetail(batch: batch.batch, cards: cards)
        }
    }

    private func retryFailedCards() async {
        guard let batchId = model.currentBatch?.batch.batch_id, !retryingFailed else { return }
        retryingFailed = true
        defer { retryingFailed = false }
        do {
            let res = try await model.api.retry(batchId)
            model.showToast("已开始重新批阅 \(res.count) 件失败/跳过公文", tone: .ok)
            await model.refreshAll()
        } catch {
            model.showToast("重新批阅失败：\(error.localizedDescription)", tone: .bad)
        }
    }

    private func pickNoTaskCards() {
        var added = 0
        for c in allCards where isActionable(c) {
            if let rel = c.card?.relevance, !rel.has_task, !c.needsHumanCheck, !selectedIds.contains(c.card_id) {
                selectedIds.insert(c.card_id)
                added += 1
            }
        }
        model.showToast(added > 0 ? "已一键勾选 \(added) 件“无任务·已阅”公文" : "没有可一键勾选的无任务公文", tone: .info)
    }

    private func submitCards(_ targetCards: [CardRow], single: Bool, draftOverrides: [String: String]) async {
        guard !targetCards.isEmpty else { return }
        // Auto-save unsaved opinion drafts before opening confirmation sheet
        for c in targetCards {
            if let draft = draftOverrides[c.card_id],
               draft.trimmingCharacters(in: .whitespacesAndNewlines) != (c.final_opinion ?? "").trimmingCharacters(in: .whitespacesAndNewlines) {
                do {
                    let saved = try await model.api.saveOpinion(c.card_id, draft)
                    replaceCard(saved)
                } catch {
                    model.showToast("保存意见失败：\(error.localizedDescription)", tone: .bad)
                    return
                }
            }
        }
        if let batchId = model.currentBatch?.batch.batch_id {
            await model.loadBatch(batchId)
        }
        let targetIds = Set(targetCards.map(\.card_id))
        let latest = allCards.filter { targetIds.contains($0.card_id) && isActionable($0) }
        guard !latest.isEmpty else {
            model.showToast("当前公文已提交或不可提交", tone: .warn)
            return
        }
        approvalSheet = ApprovalSheetContext(cards: latest, single: single)
    }

    private func executeApprove(cardIds: [String], single: Bool) async {
        guard !cardIds.isEmpty, !submitting else { return }
        submitting = true
        defer { submitting = false }
        do {
            let (res, rejected) = try await model.approveCards(cardIds) { ch in
                single ? "确认批准并提交本件（\(ch.items.count) 件）" : "确认批准并提交 \(ch.items.count) 件公文"
            }
            for id in cardIds {
                selectedIds.remove(id)
            }
            if !rejected.isEmpty {
                let reasons = rejected.map(\.reason).joined(separator: "；")
                model.showToast(
                    "\(res != nil ? "部分已开始提交" : "未开始提交")；\(rejected.count) 件未能冻结：\(reasons)",
                    tone: res == nil ? .bad : .warn
                )
            } else {
                model.showToast(single ? "已开始提交本件，结果会自动更新" : "已开始提交，结果会自动更新", tone: .ok)
            }
            await model.refreshAll()
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }
}
