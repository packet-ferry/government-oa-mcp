import SwiftUI

struct ReviewWorkbenchView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollView {
                VStack(spacing: 14) {
                    OACard {
                        HStack {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("批阅工作台")
                                    .font(OATypography.sectionTitle)
                                    .foregroundStyle(tokens.fg)
                                Text(batchSubtitle)
                                    .font(OATypography.small)
                                    .foregroundStyle(tokens.muted)
                            }
                            Spacer()
                            OABadge("待批准 \(model.reviewBadgeCount)", tone: model.reviewBadgeCount > 0 ? .accent : .neutral)
                        }
                    }

                    if let cards = model.currentBatch?.cards, !cards.isEmpty {
                        ForEach(cards) { card in
                            OACard(padding: 14) {
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack(spacing: 8) {
                                        OABadge(card.statusText, tone: tone(for: card.status), isCompactTag: true)
                                        if let sender = card.sender, !sender.isEmpty {
                                            Text(sender)
                                                .font(OATypography.meta)
                                                .foregroundStyle(tokens.muted)
                                        }
                                        Spacer()
                                        Text("#\(card.request_id)")
                                            .font(OATypography.mono)
                                            .foregroundStyle(tokens.muted)
                                    }
                                    Text(card.title)
                                        .font(OATypography.cardTitle)
                                        .foregroundStyle(tokens.fg)
                                    if let summary = card.card?.summary, !summary.isEmpty {
                                        Text(summary)
                                            .font(OATypography.small)
                                            .foregroundStyle(tokens.fg2)
                                            .lineLimit(2)
                                    }
                                }
                            }
                        }
                    } else {
                        OACard {
                            OAEmptyState(
                                title: "暂无批阅批次",
                                message: "点击刷新同步最新公文批阅队列。",
                                systemImage: "doc.text",
                                actionLabel: "刷新批次"
                            ) {
                                Task { await model.refreshAll() }
                            }
                        }
                    }
                }
                .padding(16)
            }
            .refreshable {
                await model.refreshAll()
            }
        }
        .accessibilityIdentifier("oa.review.workbench")
    }

    private var batchSubtitle: String {
        if let batch = model.currentBatch?.batch {
            return "当前批次 \(batch.batch_id) · 共 \(model.currentBatch?.cards.count ?? 0) 件"
        }
        return "等待同步批阅批次"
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
}
