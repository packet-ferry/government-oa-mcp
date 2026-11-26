import SwiftUI

struct ReviewArchiveTab: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    let card: CardRow
    let onUpdated: (CardRow) -> Void

    @State private var archive: Archive
    @State private var excluded: Bool
    @State private var domainsText: String
    @State private var saving = false
    @State private var committing = false
    @State private var entityHistory: [EntityHistoryEntry] = []

    init(card: CardRow, onUpdated: @escaping (CardRow) -> Void) {
        self.card = card
        self.onUpdated = onUpdated
        let baseArchive = card.archive ?? Archive()
        self._archive = State(initialValue: baseArchive)
        self._excluded = State(initialValue: card.archive_status == "excluded")
        self._domainsText = State(initialValue: baseArchive.domains.joined(separator: "、"))
    }

    private let handlingOptions: [(String, String)] = [
        ("policy", "政策文件"),
        ("task", "督办事项"),
        ("meeting", "会议通知"),
        ("info", "一般阅知"),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if card.archive == nil {
                OACard {
                    OAEmptyState(
                        title: "暂无归档草稿",
                        message: "等待公文批阅完成后生成归档与督办建议。",
                        systemImage: "tray"
                    )
                }
            } else {
                OACard(padding: 14) {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Text("归档分类与状态")
                                .font(OATypography.cardTitle)
                                .foregroundStyle(tokens.fg)
                            Spacer()
                            if let status = card.archive_status, !status.isEmpty {
                                OABadge(status == "committed" ? "已入库" : (status == "excluded" ? "不入库" : "待核对"),
                                        tone: status == "committed" ? .ok : (status == "excluded" ? .neutral : .accent),
                                        isCompactTag: true)
                            }
                        }

                        Toggle("标记为“不入库”（仅阅知，不纳入知识库/台账/云发布）", isOn: $excluded)
                            .font(OATypography.small)
                            .foregroundStyle(tokens.fg)
                            .tint(tokens.accent)

                        if !excluded {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("处理类型")
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.muted)
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 8) {
                                        ForEach(handlingOptions, id: \.0) { code, label in
                                            let active = archive.handling.contains(code)
                                            Button {
                                                if active {
                                                    archive.handling.removeAll { $0 == code }
                                                } else {
                                                    archive.handling.append(code)
                                                }
                                            } label: {
                                                Text(label)
                                                    .font(.system(size: 12.5, weight: active ? .semibold : .medium))
                                                    .foregroundStyle(active ? tokens.accentFg : tokens.fg2)
                                                    .padding(.horizontal, 10)
                                                    .padding(.vertical, 6)
                                                    .background(active ? tokens.accent : tokens.surface2)
                                                    .clipShape(Capsule())
                                            }
                                            .buttonStyle(.plain)
                                        }
                                    }
                                }
                            }

                            VStack(alignment: .leading, spacing: 4) {
                                Text("业务领域（顿号分隔）")
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.muted)
                                TextField("如：物业管理、城市更新", text: $domainsText)
                                    .textFieldStyle(.roundedBorder)
                                    .font(OATypography.small)
                            }
                        }
                    }
                }

                if !excluded && archive.handling.contains("policy") {
                    policyCard
                }

                if !excluded {
                    tasksCard
                }

                if !entityHistory.isEmpty {
                    OACard(padding: 14, secondarySurface: true) {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("相关主体历史公文")
                                .font(OATypography.cardTitle)
                                .foregroundStyle(tokens.fg)
                            ForEach(entityHistory, id: \.name) { entry in
                                VStack(alignment: .leading, spacing: 3) {
                                    Text("\(entry.name)（\(entry.count) 件）")
                                        .font(OATypography.small.weight(.semibold))
                                        .foregroundStyle(tokens.fg2)
                                    ForEach(entry.docs.prefix(3), id: \.request_id) { doc in
                                        Text("· \(doc.title)")
                                            .font(OATypography.meta)
                                            .foregroundStyle(tokens.muted)
                                            .lineLimit(1)
                                    }
                                }
                            }
                        }
                    }
                }

                HStack(spacing: 10) {
                    Button(saving ? "保存中…" : "保存归档配置") {
                        Task { await saveArchive() }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true, fillWidth: true))
                    .disabled(!card.archiveEditable || saving)

                    if card.status == "submitted" && !excluded {
                        Button(committing ? "入库中…" : "立即入库") {
                            Task { await commitNow() }
                        }
                        .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                        .disabled(committing || archive.hasUncheckedTasks)
                    }
                }
            }
        }
        .task(id: card.card_id) {
            await loadEntityHistory()
        }
    }

    private var policyCard: some View {
        let binding = Binding<ArchivePolicy>(
            get: { archive.policy ?? ArchivePolicy() },
            set: { archive.policy = $0 }
        )
        return OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 8) {
                Text("政策与文件要素")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)
                labeledInput("文号", text: Binding(
                    get: { binding.wrappedValue.doc_no ?? "" },
                    set: { var p = binding.wrappedValue; p.doc_no = $0.isEmpty ? nil : $0; binding.wrappedValue = p }
                ))
                labeledInput("发文机关", text: Binding(
                    get: { binding.wrappedValue.issuer ?? "" },
                    set: { var p = binding.wrappedValue; p.issuer = $0.isEmpty ? nil : $0; binding.wrappedValue = p }
                ))
                labeledInput("成文日期", text: Binding(
                    get: { binding.wrappedValue.issued_date ?? "" },
                    set: { var p = binding.wrappedValue; p.issued_date = $0.isEmpty ? nil : $0; binding.wrappedValue = p }
                ))
            }
        }
    }

    private var tasksCard: some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("督办事项（\(archive.tasks.count)）")
                        .font(OATypography.cardTitle)
                        .foregroundStyle(tokens.fg)
                    Spacer()
                    Button("+ 新增事项") {
                        archive.tasks.append(ArchiveTask(item: "", units: [], direction: "down", uncertain: true))
                        if !archive.handling.contains("task") {
                            archive.handling.append("task")
                        }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                }

                if archive.tasks.isEmpty {
                    Text("暂无拆分出的督办事项。")
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.muted)
                } else {
                    ForEach(Array(archive.tasks.enumerated()), id: \.offset) { idx, task in
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                OABadge(
                                    (task.uncertain ?? false) || task.units.isEmpty ? "需核对" : "已核对",
                                    tone: (task.uncertain ?? false) || task.units.isEmpty ? .warn : .ok,
                                    isCompactTag: true
                                )
                                Spacer()
                                Button("删除") {
                                    archive.tasks.remove(at: idx)
                                }
                                .font(OATypography.meta)
                                .foregroundStyle(tokens.bad)
                            }

                            labeledInput("事项内容", text: Binding(
                                get: { archive.tasks[idx].item },
                                set: { archive.tasks[idx].item = $0 }
                            ))
                            labeledInput("责任单位（顿号分隔）", text: Binding(
                                get: { archive.tasks[idx].units.joined(separator: "、") },
                                set: {
                                    archive.tasks[idx].units = $0
                                        .split { $0 == "、" || $0 == "," || $0 == "，" }
                                        .map { $0.trimmingCharacters(in: .whitespaces) }
                                        .filter { !$0.isEmpty }
                                }
                            ))
                            labeledInput("完成期限（YYYY-MM-DD）", text: Binding(
                                get: { archive.tasks[idx].deadline ?? "" },
                                set: { archive.tasks[idx].deadline = $0.isEmpty ? nil : $0 }
                            ))

                            Toggle("已核对责任单位与期限", isOn: Binding(
                                get: { !(archive.tasks[idx].uncertain ?? false) },
                                set: { archive.tasks[idx].uncertain = !$0 }
                            ))
                            .font(OATypography.meta)
                            .tint(tokens.accent)
                        }
                        .padding(10)
                        .background(tokens.surface2)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                }
            }
        }
    }

    private func labeledInput(_ label: String, text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label)
                .font(OATypography.meta)
                .foregroundStyle(tokens.muted)
            TextField(label, text: text)
                .textFieldStyle(.roundedBorder)
                .font(OATypography.small)
        }
    }

    private func saveArchive() async {
        saving = true
        defer { saving = false }
        archive.domains = domainsText
            .split { $0 == "、" || $0 == "," || $0 == "，" }
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        do {
            let updated = try await model.api.updateArchive(card.card_id, archive: archive, excluded: excluded)
            onUpdated(updated)
            model.showToast("归档配置已保存", tone: .ok)
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func commitNow() async {
        committing = true
        defer { committing = false }
        do {
            _ = try await model.api.updateArchive(card.card_id, archive: archive, excluded: excluded)
            let updated = try await model.api.commitArchive(card.card_id)
            onUpdated(updated)
            model.showToast("已入库到知识库与督办台账", tone: .ok)
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func loadEntityHistory() async {
        let names = (card.archive?.entities ?? []).map(\.name)
        guard !names.isEmpty else { return }
        if let res = try? await model.api.entityHistory(names: names, excludeRequestId: card.request_id) {
            entityHistory = res.history
        }
    }
}
