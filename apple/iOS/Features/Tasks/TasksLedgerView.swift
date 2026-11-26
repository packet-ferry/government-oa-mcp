import SwiftUI

struct TasksLedgerView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    @State private var statusFilter = "open"
    @State private var directionFilter = ""
    @State private var unitFilter = ""
    @State private var sourceLabel: String?
    @State private var meetings: [MeetingRow] = []

    @State private var expandedTaskId: String?
    @State private var progressDrafts: [String: String] = [:]
    @State private var deadlineDrafts: [String: String] = [:]
    @State private var busyTaskIds: Set<String> = []

    private var openCount: Int {
        model.tasks.filter { $0.status == "open" || $0.status == "doing" }.count
    }

    private var doneCount: Int {
        model.tasks.filter { $0.status == "done" }.count
    }

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    kpiGrid
                    filterBar

                    if model.tasks.isEmpty {
                        OACard {
                            OAEmptyState(
                                title: "当前筛选下暂无督办事项",
                                message: "可切换状态筛选或下拉刷新同步最新台账。",
                                systemImage: "checklist",
                                actionLabel: "刷新督办"
                            ) {
                                Task { await reloadTasks() }
                            }
                        }
                    } else {
                        ForEach(model.tasks) { task in
                            taskCard(task)
                        }
                    }

                    if !meetings.isEmpty {
                        meetingsCard
                    }
                }
                .padding(16)
            }
            .refreshable {
                await reloadTasks()
            }
        }
        .accessibilityIdentifier("oa.tasks.ledger")
        .task(id: model.tab) {
            guard model.tab == .tasks else { return }
            await reloadTasks()
        }
    }

    // MARK: - KPI Cards

    private var kpiGrid: some View {
        LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
            kpiCard(title: "进行中", value: statusFilter == "open" ? model.tasks.count : openCount, tone: .accent, id: "oa.tasks.kpi.open")
            kpiCard(title: "已逾期", value: model.overdueCount, tone: model.overdueCount > 0 ? .bad : .neutral, id: "oa.tasks.kpi.overdue")
            kpiCard(title: "3 天内到期", value: model.soonCount, tone: model.soonCount > 0 ? .warn : .neutral, id: "oa.tasks.kpi.soon")
            kpiCard(title: "已办结（当前视图）", value: doneCount, tone: .ok, id: "oa.tasks.kpi.done")
        }
    }

    private func kpiCard(title: String, value: Int, tone: OABadgeTone, id: String) -> some View {
        OACard(padding: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(OATypography.meta)
                    .foregroundStyle(tokens.muted)
                Text("\(value)")
                    .font(.system(size: 22, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(tone.foreground(in: tokens))
            }
        }
        .accessibilityIdentifier(id)
    }

    // MARK: - Filters

    private var filterBar: some View {
        OACard(padding: 12) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("督办台账")
                        .font(OATypography.cardTitle)
                        .foregroundStyle(tokens.fg)
                    if let sourceLabel {
                        OABadge(sourceLabel == "google" ? "Google Tasks" : "本地台账", tone: .neutral, isCompactTag: true)
                    }
                    Spacer()
                }

                OASegmentedPicker(
                    options: [
                        OASegmentedOption(value: "open", label: "待办", accessibilityId: "oa.tasks.status.open"),
                        OASegmentedOption(value: "closed", label: "已办结", accessibilityId: "oa.tasks.status.closed"),
                        OASegmentedOption(value: "all", label: "全部", accessibilityId: "oa.tasks.status.all"),
                    ],
                    selection: $statusFilter,
                    compact: true
                )
                .onChange(of: statusFilter) { _, _ in Task { await reloadTasks() } }

                HStack(spacing: 10) {
                    Picker("方向", selection: $directionFilter) {
                        Text("全部方向").tag("")
                        Text("交办下级").tag("down")
                        Text("向上报送").tag("up")
                    }
                    .pickerStyle(.menu)
                    .onChange(of: directionFilter) { _, _ in Task { await reloadTasks() } }

                    Picker("责任单位", selection: $unitFilter) {
                        Text("全部单位").tag("")
                        ForEach(model.units, id: \.self) { Text($0).tag($0) }
                    }
                    .pickerStyle(.menu)
                    .onChange(of: unitFilter) { _, _ in Task { await reloadTasks() } }

                    Spacer()
                }
            }
        }
    }

    // MARK: - Task Row with Inline Done + Undo & Expandable Editor

    private func taskCard(_ task: TaskRow) -> some View {
        let isExpanded = expandedTaskId == task.task_id
        let isBusy = busyTaskIds.contains(task.task_id)
        let isDone = task.status == "done" || task.status == "cancelled"

        return OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    OABadge(
                        task.statusText,
                        tone: task.due == "overdue" ? .bad : (task.due == "soon" ? .warn : (isDone ? .ok : .accent)),
                        isCompactTag: true
                    )
                    if !task.units.isEmpty {
                        Text(task.units.joined(separator: "、"))
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.muted)
                            .lineLimit(1)
                    }
                    Spacer()
                    if let deadline = task.deadline, !deadline.isEmpty {
                        Text(deadline)
                            .font(OATypography.mono)
                            .foregroundStyle(task.due == "overdue" ? tokens.bad : tokens.muted)
                    }
                }

                Text(task.item)
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                Text(task.source_title)
                    .font(OATypography.meta)
                    .foregroundStyle(tokens.muted)

                if let last = task.progress.last {
                    Text("最新进展：\(last.text)")
                        .font(OATypography.small)
                        .foregroundStyle(tokens.fg2)
                        .lineLimit(2)
                }

                HStack(spacing: 8) {
                    if !isDone {
                        Button(isBusy ? "处理中…" : "✓ 办结") {
                            Task { await markDoneWithUndo(task) }
                        }
                        .buttonStyle(OAPrimaryButtonStyle(compact: true))
                        .disabled(isBusy)
                        .accessibilityIdentifier("oa.tasks.done.\(task.task_id)")
                    }

                    Button(isExpanded ? "收起编辑" : "进展 / 改期") {
                        withAnimation(.oaInteractive) {
                            if isExpanded {
                                expandedTaskId = nil
                            } else {
                                expandedTaskId = task.task_id
                                if deadlineDrafts[task.task_id] == nil {
                                    deadlineDrafts[task.task_id] = task.deadline ?? ""
                                }
                            }
                        }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                    .accessibilityIdentifier("oa.tasks.expand.\(task.task_id)")

                    Spacer()
                }

                if isExpanded {
                    VStack(alignment: .leading, spacing: 10) {
                        Divider()

                        VStack(alignment: .leading, spacing: 4) {
                            Text("追加进展记录")
                                .font(OATypography.meta)
                                .foregroundStyle(tokens.muted)
                            HStack(spacing: 8) {
                                TextField("输入最新办理进展…", text: Binding(
                                    get: { progressDrafts[task.task_id] ?? "" },
                                    set: { progressDrafts[task.task_id] = $0 }
                                ))
                                .textFieldStyle(.roundedBorder)
                                .font(OATypography.small)

                                Button("保存进展") {
                                    Task { await saveProgress(task) }
                                }
                                .buttonStyle(OAGhostButtonStyle(compact: true))
                                .disabled(isBusy || (progressDrafts[task.task_id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }

                        VStack(alignment: .leading, spacing: 4) {
                            Text("调整完成期限（YYYY-MM-DD）")
                                .font(OATypography.meta)
                                .foregroundStyle(tokens.muted)
                            HStack(spacing: 8) {
                                TextField("如 2026-12-15", text: Binding(
                                    get: { deadlineDrafts[task.task_id] ?? (task.deadline ?? "") },
                                    set: { deadlineDrafts[task.task_id] = $0 }
                                ))
                                .textFieldStyle(.roundedBorder)
                                .font(OATypography.small)

                                Button("改期") {
                                    Task { await saveDeadline(task, clear: false) }
                                }
                                .buttonStyle(OAGhostButtonStyle(compact: true))
                                .disabled(isBusy)

                                Button("清除") {
                                    Task { await saveDeadline(task, clear: true) }
                                }
                                .buttonStyle(OAGhostButtonStyle(compact: true))
                                .disabled(isBusy)
                            }
                        }

                        if !task.progress.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("历史进展（\(task.progress.count)）")
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.muted)
                                ForEach(Array(task.progress.reversed().prefix(4).enumerated()), id: \.offset) { _, p in
                                    Text("· \(p.by)：\(p.text)")
                                        .font(OATypography.meta)
                                        .foregroundStyle(tokens.fg2)
                                }
                            }
                        }
                    }
                    .padding(.top, 4)
                }
            }
        }
        .accessibilityIdentifier("oa.tasks.row.\(task.task_id)")
    }

    private var meetingsCard: some View {
        OACard(padding: 14, secondarySurface: true) {
            VStack(alignment: .leading, spacing: 8) {
                Text("近期会议（\(meetings.count)）")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)
                ForEach(meetings.prefix(5), id: \.request_id) { m in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(m.source_title).font(OATypography.small.weight(.semibold))
                        Text([m.date, m.time_text, m.place].compactMap { $0 }.joined(separator: " · "))
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.muted)
                    }
                }
            }
        }
    }

    // MARK: - Actions

    private func reloadTasks() async {
        await model.run {
            let res = try await model.api.tasks(
                status: statusFilter,
                direction: directionFilter.isEmpty ? nil : directionFilter,
                unit: unitFilter.isEmpty ? nil : unitFilter
            )
            model.tasks = res.tasks
            model.units = res.units
            sourceLabel = res.source
        }
        if let m = try? await model.api.meetings() {
            meetings = m.meetings
        }
        await model.refreshReminders()
    }

    private func markDoneWithUndo(_ task: TaskRow) async {
        let prevStatus = task.status
        busyTaskIds.insert(task.task_id)
        defer { busyTaskIds.remove(task.task_id) }
        do {
            _ = try await model.api.updateTask(task.task_id, progress: nil, status: "done")
            await reloadTasks()
            model.showToast("已办结「\(task.item)」", tone: .ok, actionLabel: "撤销") {
                Task {
                    _ = try? await model.api.updateTask(task.task_id, progress: nil, status: prevStatus)
                    await reloadTasks()
                    model.showToast("已恢复为\(task.statusText)", tone: .info)
                }
            }
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func saveProgress(_ task: TaskRow) async {
        let text = (progressDrafts[task.task_id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        busyTaskIds.insert(task.task_id)
        defer { busyTaskIds.remove(task.task_id) }
        do {
            _ = try await model.api.updateTask(task.task_id, progress: text, status: nil)
            progressDrafts[task.task_id] = ""
            model.showToast("已记录办理进展", tone: .ok)
            await reloadTasks()
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func saveDeadline(_ task: TaskRow, clear: Bool) async {
        let raw = (deadlineDrafts[task.task_id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        busyTaskIds.insert(task.task_id)
        defer { busyTaskIds.remove(task.task_id) }
        do {
            let patch: PatchValue<String> = clear || raw.isEmpty ? .null : .value(raw)
            _ = try await model.api.updateTaskItem(task.task_id, status: nil, deadline: patch, progress: nil, item: nil, units: nil)
            if clear { deadlineDrafts[task.task_id] = "" }
            model.showToast(clear ? "已清除期限" : "完成期限已更新", tone: .ok)
            await reloadTasks()
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }
}
