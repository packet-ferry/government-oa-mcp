import SwiftUI

struct ReviewApprovalSheet: View {
    @Environment(\.oaTokens) private var tokens

    let initialCards: [CardRow]
    let single: Bool
    let onCancel: () -> Void
    let onConfirm: ([String]) -> Void

    @State private var current: [CardRow]

    init(
        cards: [CardRow],
        single: Bool,
        onCancel: @escaping () -> Void,
        onConfirm: @escaping ([String]) -> Void
    ) {
        self.initialCards = cards
        self.single = single
        self.onCancel = onCancel
        self.onConfirm = onConfirm
        self._current = State(initialValue: cards)
    }

    private var blockedCount: Int {
        current.filter(\.uncertainTasks).count
    }

    var body: some View {
        NavigationStack {
            ZStack {
                tokens.bg.ignoresSafeArea()
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        Text(single
                             ? "请核对本件拟办意见与归档去向，确认后将通过 Face ID 验证并提交 OA。"
                             : "请逐件核对拟办意见与归档去向，确认后将通过 Face ID 验证并串行提交。")
                            .font(OATypography.small)
                            .foregroundStyle(tokens.muted)

                        if blockedCount > 0 {
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .foregroundStyle(tokens.warn)
                                Text(single
                                     ? "本件包含“需核对”或缺责任单位的督办事项，请先在「归档与督办」核对后再提交。"
                                     : "有 \(blockedCount) 件包含“需核对”或缺责任单位的督办事项，请先在「归档与督办」核对或从本批移出。")
                                    .font(OATypography.small)
                                    .foregroundStyle(tokens.warn)
                            }
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(tokens.warnSoft)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }

                        ForEach(Array(current.enumerated()), id: \.element.card_id) { idx, card in
                            OACard(padding: 14) {
                                VStack(alignment: .leading, spacing: 8) {
                                    HStack(alignment: .top, spacing: 8) {
                                        Text(single ? card.title : "\(idx + 1). \(card.title)")
                                            .font(OATypography.cardTitle)
                                            .foregroundStyle(tokens.fg)
                                        Spacer()
                                        if !single {
                                            Button("移出本批") {
                                                current.removeAll { $0.card_id == card.card_id }
                                                if current.isEmpty {
                                                    onCancel()
                                                }
                                            }
                                            .buttonStyle(OAGhostButtonStyle(compact: true))
                                        }
                                    }

                                    Text((card.final_opinion ?? "").isEmpty ? "（空意见）" : (card.final_opinion ?? ""))
                                        .font(OATypography.body)
                                        .foregroundStyle(tokens.fg2)
                                        .padding(10)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(tokens.surface2)
                                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))

                                    HStack {
                                        Text(archiveSummary(for: card))
                                            .font(OATypography.meta)
                                            .foregroundStyle(tokens.muted)
                                        Spacer()
                                        OABadge(
                                            card.uncertainTasks ? "需先核对" : "可提交",
                                            tone: card.uncertainTasks ? .warn : .ok,
                                            isCompactTag: true
                                        )
                                    }
                                }
                            }
                        }
                    }
                    .padding(16)
                }
            }
            .navigationTitle(single ? "批准并提交本件" : "批准并提交（\(current.count) 件）")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消", action: onCancel)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(single ? "确认批准并提交本件" : "确认批准并提交（\(current.count) 件）") {
                        onConfirm(current.map(\.card_id))
                    }
                    .disabled(current.isEmpty || blockedCount > 0)
                    .accessibilityIdentifier("oa.review.modal.confirm")
                }
            }
        }
    }

    private func archiveSummary(for card: CardRow) -> String {
        if card.archive_status == "excluded" {
            return "归档：不入库"
        }
        if let tasks = card.archive?.tasks, !tasks.isEmpty {
            return "归档：新增 \(tasks.count) 项督办"
        }
        if let links = card.archive?.task_links, !links.isEmpty {
            return "归档：关联已有督办"
        }
        return "归档：常规归档"
    }
}
