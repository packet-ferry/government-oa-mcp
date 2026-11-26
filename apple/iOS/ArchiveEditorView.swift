// 卡片详情中的“归档”区：核对与修改归档草稿（不入库、处理方式、督办事项）。
// 与网页工作台同一接口（POST /api/v1/cards/:id/archive）；政策要素、会议、线索等其余字段原样保留回传。
// 服务端在批准前仍会校验：标“需核对”或没有责任单位的事项会挡住批准。
import SwiftUI

struct ArchiveSection: View {
    @EnvironmentObject var model: AppModel
    let card: CardRow

    @State private var draft: Archive?
    @State private var excluded = false
    @State private var dirty = false
    @State private var saving = false

    private static let handlingNames: [(String, String)] = [("policy", "政策文件"), ("task", "督办事项"), ("meeting", "会议活动"), ("info", "信息通报")]

    private var editable: Bool { card.archiveEditable }

    var body: some View {
        Group {
            if draft != nil {
                Section {
                    Toggle("不入库（涉密或敏感：不进知识库和台账）", isOn: Binding(get: { excluded }, set: { excluded = $0; dirty = true }))
                        .font(.footnote)
                        .disabled(!editable)
                    if !excluded { handlingRow }
                } header: {
                    Text("归档" + stateText)
                } footer: {
                    if !excluded, draft?.hasUncheckedTasks == true {
                        Text("有需核对的事项：确认责任单位和截止日期后关闭“需核对”，保存后才能批准。").foregroundStyle(Theme.warn)
                    }
                }
                if !excluded {
                    Section("督办事项") {
                        if draft!.tasks.isEmpty { Text("没有需要跟进的事项。").font(.footnote).foregroundStyle(.secondary) }
                        ForEach(draft!.tasks.indices, id: \.self) { i in
                            TaskEditor(index: i, task: taskBinding(i), units: model.units, editable: editable) {
                                draft!.tasks.remove(at: i)
                                dirty = true
                            }
                        }
                        if editable {
                            Button {
                                draft!.tasks.append(ArchiveTask(item: "", units: [], direction: "down", deadline: nil, deadline_text: nil, quote: "人工添加", source: "", uncertain: false))
                                if !draft!.handling.contains("task") { draft!.handling.append("task") }
                                dirty = true
                            } label: { Label("添加事项", systemImage: "plus") }
                        }
                    }
                }
                if editable && dirty {
                    Section {
                        Button(saving ? "保存中…" : (card.status == "submitted" ? "保存并重新入库" : "保存归档信息")) { save() }
                            .disabled(saving)
                        Button("放弃修改", role: .destructive) { reset() }
                    }
                }
            }
        }
        .onAppear { reset() }
        .onChange(of: card.archive) { if !dirty { reset() } }
        .onChange(of: card.archive_status) { if !dirty { reset() } }
        .task { await model.ensureUnits() }
    }

    private var stateText: String {
        if dirty { return "（有未保存的修改）" }
        switch card.archive_status {
        case "committed": return "（已入库）"
        case "excluded": return "（不入库）"
        default: return card.uncertainTasks ? "（⚠️ 需核对）" : "（提交成功后入库）"
        }
    }

    private var handlingRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack {
                ForEach(Self.handlingNames, id: \.0) { k, name in
                    let on = draft?.handling.contains(k) ?? false
                    Button {
                        guard editable else { return }
                        if on { draft!.handling.removeAll { $0 == k } } else { draft!.handling.append(k) }
                        dirty = true
                    } label: {
                        Text(name).font(.footnote)
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .background(on ? Theme.red.opacity(0.12) : Color.clear, in: Capsule())
                            .overlay(Capsule().stroke(on ? Theme.red : Color.secondary.opacity(0.4)))
                            .foregroundStyle(on ? Theme.red : .secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func taskBinding(_ i: Int) -> Binding<ArchiveTask> {
        Binding(
            get: { draft?.tasks.indices.contains(i) == true ? draft!.tasks[i] : ArchiveTask(item: "", units: [], direction: "down") },
            set: { v in
                guard draft?.tasks.indices.contains(i) == true else { return }
                draft!.tasks[i] = v
                dirty = true
            }
        )
    }

    private func reset() {
        draft = card.archive
        excluded = card.archive_status == "excluded"
        dirty = false
    }

    private func save() {
        guard var a = draft else { return }
        for i in a.tasks.indices { a.tasks[i].item = a.tasks[i].item.trimmingCharacters(in: .whitespacesAndNewlines) }
        if let n = a.tasks.firstIndex(where: { $0.item.isEmpty }) {
            model.error = "事项 \(n + 1) 的内容不能为空（不需要的事项可删除）"
            return
        }
        saving = true
        Task {
            await model.run {
                _ = try await APIClient.shared.updateArchive(card.card_id, archive: a, excluded: excluded)
                dirty = false
                await model.loadBatch(card.batch_id)
                model.toast = "归档信息已保存"
            }
            saving = false
        }
    }
}

/// 单个督办事项的编辑行
private struct TaskEditor: View {
    let index: Int
    @Binding var task: ArchiveTask
    let units: [String]
    let editable: Bool
    let onDelete: () -> Void

    @State private var unitsText = ""

    private static let fmt: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    private var flagged: Bool { (task.uncertain ?? false) || task.units.isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top) {
                Text("\(index + 1).").font(.subheadline.bold()).foregroundStyle(flagged ? Theme.warn : .primary)
                TextField("事项内容", text: $task.item, axis: .vertical).font(.subheadline)
            }

            HStack {
                TextField("责任单位（多个用顿号分隔）", text: $unitsText)
                    .font(.footnote)
                    .onChange(of: unitsText) {
                        let parsed = unitsText.split(whereSeparator: { "、,，; ；".contains($0) }).map(String.init)
                        if parsed != task.units { task.units = parsed }
                    }
                if editable && !units.isEmpty {
                    Menu {
                        ForEach(units, id: \.self) { u in
                            Button {
                                if task.units.contains(u) { task.units.removeAll { $0 == u } } else { task.units.append(u) }
                                unitsText = task.units.joined(separator: "、")
                            } label: {
                                if task.units.contains(u) { Label(u, systemImage: "checkmark") } else { Text(u) }
                            }
                        }
                    } label: { Image(systemName: "list.bullet.circle") }
                }
            }
            if task.units.isEmpty { Text("没有责任单位").font(.caption).foregroundStyle(Theme.warn) }

            Picker("方向", selection: $task.direction) {
                Text("交办分管单位").tag("down")
                Text("向上报送").tag("up")
            }
            .pickerStyle(.segmented)

            Toggle("截止日期", isOn: Binding(
                get: { task.deadline != nil },
                set: { task.deadline = $0 ? (task.deadline ?? Self.fmt.string(from: Date())) : nil }
            ))
            .font(.footnote)
            if task.deadline != nil {
                DatePicker("", selection: Binding(
                    get: { task.deadline.flatMap { Self.fmt.date(from: $0) } ?? Date() },
                    set: { task.deadline = Self.fmt.string(from: $0) }
                ), displayedComponents: .date)
                .labelsHidden()
            }

            Toggle("需核对", isOn: Binding(get: { task.uncertain ?? false }, set: { task.uncertain = $0 }))
                .font(.footnote)
                .tint(Theme.warn)

            let basis = [task.deadline_text.map { "原文期限：\($0)" }, "依据：\((task.quote ?? "").isEmpty ? "—" : task.quote!)\((task.source ?? "").isEmpty ? "" : "（\(task.source!)）")"].compactMap { $0 }.joined(separator: "；")
            Text(basis).font(.caption).foregroundStyle(.secondary)

            if editable {
                Button("删除此事项", role: .destructive, action: onDelete).font(.footnote)
            }
        }
        .disabled(!editable)
        .padding(.vertical, 4)
        .onAppear { unitsText = task.units.joined(separator: "、") }
        .onChange(of: task.units) { if task.units != parsedUnits { unitsText = task.units.joined(separator: "、") } }
    }

    private var parsedUnits: [String] { unitsText.split(whereSeparator: { "、,，; ；".contains($0) }).map(String.init) }
}
