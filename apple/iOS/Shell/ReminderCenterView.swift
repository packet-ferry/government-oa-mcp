import SwiftUI

struct ReminderCenterView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    var body: some View {
        ZStack {
            tokens.backdrop
                .ignoresSafeArea()
                .onTapGesture {
                    model.showReminderCenter = false
                }

            VStack(spacing: 0) {
                HStack(alignment: .top, spacing: 12) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("提醒中心")
                            .font(OATypography.sectionTitle)
                            .foregroundStyle(tokens.fg)
                        Text("汇总督办到期提醒与本地助理通知")
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.muted)
                    }
                    Spacer()
                    Button {
                        model.showReminderCenter = false
                    } label: {
                        Text("✕")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(tokens.muted)
                            .frame(width: 30, height: 30)
                            .background(tokens.surface2)
                            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .stroke(tokens.line, lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("关闭")
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 14)
                .background(tokens.surface)

                Rectangle()
                    .fill(tokens.line)
                    .frame(height: 1)

                ViewThatFits(in: .vertical) {
                    listContent
                    ScrollView {
                        listContent
                    }
                }
                .frame(maxHeight: 480)
            }
            .frame(maxWidth: 540)
            .background(tokens.surface)
            .clipShape(RoundedRectangle(cornerRadius: tokens.radiusModal, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: tokens.radiusModal, style: .continuous)
                    .stroke(tokens.line, lineWidth: 1)
            )
            .oaShadow(tokens.shadowLg)
            .padding(.horizontal, 16)
            .padding(.vertical, 24)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("oa.reminders.sheet")
        }
        .transition(.oaFadeUp)
        .task {
            await model.refreshReminders()
        }
    }

    private var listContent: some View {
        VStack(spacing: 12) {
            if model.remindersLoading && model.dueCount == 0 && model.assistantReminders.isEmpty {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text("正在加载提醒…")
                        .font(OATypography.small)
                        .foregroundStyle(tokens.muted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 12)
            }

            if model.dueCount > 0 {
                OACard(padding: 14, cornerRadius: 10) {
                    HStack(alignment: .center, spacing: 12) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(dueSummaryTitle)
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(model.overdueCount > 0 ? tokens.bad : tokens.warn)
                            Text("请及时跟进督办台账进度或更新截止日期。")
                                .font(OATypography.meta)
                                .foregroundStyle(tokens.muted)
                        }
                        Spacer(minLength: 8)
                        Button("前往督办") {
                            model.showReminderCenter = false
                            model.navigate(to: .tasks)
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                        .accessibilityIdentifier("oa.reminders.goto_tasks")
                    }
                }
            }

            ForEach(model.assistantReminders) { row in
                OACard(padding: 14, cornerRadius: 10) {
                    HStack(alignment: .center, spacing: 12) {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Text(reminderTitle(for: row))
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(tokens.fg)
                                OABadge(reminderKindBadge(for: row), tone: .accent, isCompactTag: true)
                            }
                            Text(reminderDescription(for: row))
                                .font(OATypography.meta)
                                .foregroundStyle(tokens.muted)
                                .lineLimit(3)
                        }
                        Spacer(minLength: 8)
                        Button("已查看") {
                            Task {
                                await model.ackAssistantReminder(row.event_id)
                            }
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                        .accessibilityIdentifier("oa.reminders.ack.\(row.event_id)")
                    }
                }
            }

            if !model.remindersLoading && model.dueCount == 0 && model.assistantReminders.isEmpty {
                OACard {
                    OAEmptyState(
                        title: "暂无提醒",
                        message: "当前没有未读提醒或临期督办。",
                        systemImage: "bell.slash"
                    )
                }
            }
        }
        .padding(16)
    }

    private var dueSummaryTitle: String {
        let overduePart = model.overdueCount > 0 ? "已逾期 \(model.overdueCount) 件" : nil
        let soonPart = model.soonCount > 0 ? "3 天内到期 \(model.soonCount) 件" : nil
        return [overduePart, soonPart].compactMap { $0 }.joined(separator: " · ")
    }

    private func reminderTitle(for row: AssistantReminder) -> String {
        if let item = row.item, !item.isEmpty { return item }
        if let title = row.title, !title.isEmpty { return title }
        switch row.kind {
        case "task-reminder": return "督办提醒"
        case "meeting-reminder": return "会议提醒"
        default: return row.kind.isEmpty ? "本地提醒" : row.kind
        }
    }

    private func reminderKindBadge(for row: AssistantReminder) -> String {
        switch row.kind {
        case "task-reminder": return "督办"
        case "meeting-reminder": return "会议"
        default: return "提醒"
        }
    }

    private func reminderDescription(for row: AssistantReminder) -> String {
        var parts: [String] = []
        if let units = row.units, !units.isEmpty {
            parts.append("责任单位：" + units.joined(separator: "、"))
        }
        if let deadline = row.deadline, !deadline.isEmpty {
            parts.append("截止：" + deadline)
        }
        if let startAt = row.start_at, !startAt.isEmpty {
            parts.append("开始时间：" + startAt)
        }
        if !parts.isEmpty {
            return parts.joined(separator: " · ")
        }
        return row.payload_json
    }
}
