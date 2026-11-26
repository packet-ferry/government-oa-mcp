import SwiftUI

enum WeeklySubTab: String, CaseIterable, Hashable {
    case report
    case usage

    var label: String {
        switch self {
        case .report: return "工作周报"
        case .usage: return "模型用量"
        }
    }
}

struct WeeklyUsageView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    @State private var subTab: WeeklySubTab = .report
    @State private var weekDate: Date = Date()
    @State private var weeklyData: WeeklyData?
    @State private var summarizing = false

    @State private var usageDays = 30
    @State private var usageData: UsageStatsResponse?

    private var weekString: String {
        let fmt = DateFormatter()
        fmt.calendar = Calendar(identifier: .gregorian)
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.timeZone = TimeZone(identifier: "Asia/Shanghai")
        fmt.dateFormat = "yyyy-MM-dd"
        return fmt.string(from: weekDate)
    }

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            VStack(spacing: 0) {
                topBar

                if subTab == .report {
                    weeklyReportBody
                } else {
                    modelUsageBody
                }
            }
        }
        .accessibilityIdentifier("oa.weekly.view")
        .task(id: model.tab) {
            guard model.tab == .weekly else { return }
            await loadWeekly()
            await loadUsage()
        }
    }

    private var topBar: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("周报与模型用量")
                .font(OATypography.sectionTitle)
                .foregroundStyle(tokens.fg)

            OASegmentedPicker(
                options: [
                    OASegmentedOption(value: WeeklySubTab.report, label: WeeklySubTab.report.label, accessibilityId: "oa.weekly.tab.report"),
                    OASegmentedOption(value: WeeklySubTab.usage, label: WeeklySubTab.usage.label, accessibilityId: "oa.weekly.tab.usage"),
                ],
                selection: $subTab,
                compact: true
            )
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(tokens.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(tokens.lineSubtle).frame(height: 1)
        }
    }

    // MARK: - Weekly Report

    private var weeklyReportBody: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                OACard(padding: 12) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Button("← 上周") {
                                weekDate = Calendar.current.date(byAdding: .day, value: -7, to: weekDate) ?? weekDate
                                Task { await loadWeekly() }
                            }
                            .buttonStyle(OAGhostButtonStyle(compact: true))

                            Spacer()
                            Text(weeklyData.map { "\($0.range.from) ~ \($0.range.to)" } ?? weekString)
                                .font(OATypography.small.weight(.semibold))
                                .foregroundStyle(tokens.fg)
                            Spacer()

                            Button("下周 →") {
                                weekDate = Calendar.current.date(byAdding: .day, value: 7, to: weekDate) ?? weekDate
                                Task { await loadWeekly() }
                            }
                            .buttonStyle(OAGhostButtonStyle(compact: true))
                        }

                        HStack(spacing: 8) {
                            Button(summarizing ? "生成综述中…" : "AI 生成本周综述") {
                                Task { await runSummarize() }
                            }
                            .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                            .disabled(summarizing)

                            Button("复制 Markdown") {
                                Task { await copyMarkdown() }
                            }
                            .buttonStyle(OAGhostButtonStyle(compact: true))
                        }
                    }
                }

                if let w = weeklyData {
                    LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
                        statCard("已批阅", w.reviewed, tone: .accent)
                        statCard("已提交", w.submitted.count, tone: .ok)
                        statCard("新增/办结督办", w.new_tasks.count + w.closed_tasks.count, tone: .neutral)
                        statCard("当前逾期", w.overdue.count, tone: w.overdue.isEmpty ? .ok : .bad)
                    }

                    if let summary = w.summary, !summary.isEmpty {
                        OACard(padding: 14) {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("周报综述")
                                    .font(OATypography.cardTitle)
                                Text(summary)
                                    .font(OATypography.body)
                                    .foregroundStyle(tokens.fg2)
                            }
                        }
                    }

                    if !w.submitted.isEmpty {
                        OACard(padding: 14) {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("本周提交公文（\(w.submitted.count)）")
                                    .font(OATypography.cardTitle)
                                ForEach(w.submitted, id: \.request_id) { item in
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(item.title).font(OATypography.small.weight(.semibold))
                                        if let op = item.opinion, !op.isEmpty {
                                            Text(op).font(OATypography.meta).foregroundStyle(tokens.muted)
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if !w.overdue.isEmpty {
                        OACard(padding: 14) {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("逾期督办提醒（\(w.overdue.count)）")
                                    .font(OATypography.cardTitle)
                                    .foregroundStyle(tokens.bad)
                                ForEach(w.overdue, id: \.task_id) { t in
                                    Text("· \(t.item)（\(t.units.joined(separator: "、")) · 截止 \(t.deadline ?? "-")）")
                                        .font(OATypography.small)
                                        .foregroundStyle(tokens.fg2)
                                }
                            }
                        }
                    }
                } else {
                    OACard {
                        OAEmptyState(title: "正在加载工作周报…", message: "同步本周批阅与督办数据。", systemImage: "chart.bar")
                    }
                }
            }
            .padding(16)
        }
        .refreshable { await loadWeekly() }
    }

    // MARK: - Model Usage

    private var modelUsageBody: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                OASegmentedPicker(
                    options: [
                        OASegmentedOption(value: 7, label: "近 7 天"),
                        OASegmentedOption(value: 30, label: "近 30 天"),
                        OASegmentedOption(value: 90, label: "近 90 天"),
                    ],
                    selection: $usageDays,
                    compact: true
                )
                .onChange(of: usageDays) { _, _ in Task { await loadUsage() } }

                if let u = usageData {
                    OACard(padding: 14) {
                        HStack {
                            Text("统计周期：近 \(u.days) 天")
                                .font(OATypography.cardTitle)
                            Spacer()
                            OABadge("累计处理 \(u.docs) 件", tone: .accent)
                        }
                    }

                    ForEach(u.models, id: \.model) { m in
                        OACard(padding: 14) {
                            VStack(alignment: .leading, spacing: 6) {
                                HStack {
                                    Text(m.model)
                                        .font(OATypography.cardTitle)
                                        .foregroundStyle(tokens.fg)
                                    Spacer()
                                    OABadge("成功率 \(m.success_rate)%", tone: m.success_rate >= 90 ? .ok : .warn, isCompactTag: true)
                                }
                                Text("处理 \(m.docs) 件 · 平均输入 \(m.avg_input) · 平均输出 \(m.avg_output) tokens")
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.muted)
                            }
                        }
                    }

                    if !u.top.isEmpty {
                        OACard(padding: 14) {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("Token 消耗 Top 公文")
                                    .font(OATypography.cardTitle)
                                ForEach(u.top.prefix(8), id: \.request_id) { item in
                                    HStack {
                                        Text(item.title)
                                            .font(OATypography.small)
                                            .lineLimit(1)
                                        Spacer()
                                        Text("\(item.total)")
                                            .font(OATypography.mono)
                                            .foregroundStyle(tokens.muted)
                                    }
                                }
                            }
                        }
                    }
                } else {
                    ProgressView("正在加载模型用量…")
                        .padding()
                }
            }
            .padding(16)
        }
        .refreshable { await loadUsage() }
    }

    private func statCard(_ title: String, _ value: Int, tone: OABadgeTone) -> some View {
        OACard(padding: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(OATypography.meta).foregroundStyle(tokens.muted)
                Text("\(value)")
                    .font(.system(size: 22, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(tone.foreground(in: tokens))
            }
        }
    }

    private func loadWeekly() async {
        await model.run {
            weeklyData = try await model.api.weekly(week: weekString)
        }
    }

    private func loadUsage() async {
        if let u = try? await model.api.usage(days: usageDays) {
            usageData = u
        }
    }

    private func runSummarize() async {
        summarizing = true
        defer { summarizing = false }
        await model.run {
            weeklyData = try await model.api.summarizeWeekly(week: weekString)
            model.showToast("周报综述已生成", tone: .ok)
        }
    }

    private func copyMarkdown() async {
        do {
            let data = try await model.api.weeklyMarkdown(week: weekString)
            if let text = String(data: data, encoding: .utf8) {
                UIPasteboard.general.string = text
                model.showToast("已复制本周周报 Markdown", tone: .ok)
            }
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }
}
