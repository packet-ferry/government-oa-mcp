import SwiftUI

struct TasksLedgerView: View {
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
                                Text("督办台账")
                                    .font(OATypography.sectionTitle)
                                    .foregroundStyle(tokens.fg)
                                Text("已逾期 \(model.overdueCount) 件 · 3 天内到期 \(model.soonCount) 件")
                                    .font(OATypography.small)
                                    .foregroundStyle(tokens.muted)
                            }
                            Spacer()
                            OABadge("进行中 \(model.tasks.count)", tone: model.dueCount > 0 ? .warn : .neutral)
                        }
                    }

                    if !model.tasks.isEmpty {
                        ForEach(model.tasks) { task in
                            OACard(padding: 14) {
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack {
                                        OABadge(task.statusText, tone: task.due == "overdue" ? .bad : (task.due == "soon" ? .warn : .accent), isCompactTag: true)
                                        Text(task.units.joined(separator: "、"))
                                            .font(OATypography.meta)
                                            .foregroundStyle(tokens.muted)
                                        Spacer()
                                        if let deadline = task.deadline {
                                            Text(deadline)
                                                .font(OATypography.mono)
                                                .foregroundStyle(tokens.muted)
                                        }
                                    }
                                    Text(task.item)
                                        .font(OATypography.cardTitle)
                                        .foregroundStyle(tokens.fg)
                                    Text(task.source_title)
                                        .font(OATypography.meta)
                                        .foregroundStyle(tokens.muted)
                                }
                            }
                        }
                    } else {
                        OACard {
                            OAEmptyState(
                                title: "督办台账",
                                message: "点击加载当前督办事项列表。",
                                systemImage: "checklist",
                                actionLabel: "加载督办"
                            ) {
                                Task { await model.loadTasks("open") }
                            }
                        }
                    }
                }
                .padding(16)
            }
            .task(id: model.tab) {
                guard model.tab == .tasks else { return }
                if model.tasks.isEmpty {
                    await model.loadTasks("open")
                }
            }
            .refreshable {
                await model.loadTasks("open")
            }
        }
        .accessibilityIdentifier("oa.tasks.ledger")
    }
}
