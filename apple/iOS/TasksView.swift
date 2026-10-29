// 督办：按方向分组，逾期标红；记进展、改状态。
import SwiftUI

struct TasksView: View {
    @EnvironmentObject var model: AppModel
    @State private var status = "open"
    @State private var editing: TaskRow?

    var body: some View {
        List {
            Picker("状态", selection: $status) {
                Text("未办结").tag("open")
                Text("已办结").tag("closed")
                Text("全部").tag("all")
            }
            .pickerStyle(.segmented)
            .listRowBackground(Color.clear)
            ForEach([("up", "向上报送"), ("down", "交办分管单位")], id: \.0) { dir, label in
                let list = model.tasks.filter { $0.direction == dir }
                if !list.isEmpty {
                    Section("\(label)（\(list.count)）") {
                        ForEach(list) { t in
                            Button { editing = t } label: { TaskRowView(task: t) }.buttonStyle(.plain)
                        }
                    }
                }
            }
            if model.tasks.isEmpty { Text("没有符合条件的事项").foregroundStyle(.secondary) }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.paper)
        .navigationTitle("督办")
        .task(id: status) { await model.loadTasks(status) }
        .refreshable { await model.loadTasks(status) }
        .sheet(item: $editing) { t in TaskEditView(task: t) { await model.loadTasks(status); await model.refreshAll() } }
        .overlay(alignment: .top) { ErrorBanner() }
    }
}

struct TaskRowView: View {
    let task: TaskRow
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .top) {
                Text(task.item).font(.subheadline.weight(.semibold))
                Spacer()
                Badge(text: task.statusText, color: task.status == "done" ? Theme.ok : Theme.red)
            }
            Text("\(task.units.joined(separator: "、").isEmpty ? "—" : task.units.joined(separator: "、")) · 截止 \(task.deadline ?? task.deadline_text ?? "—")\(task.due == "overdue" ? " · 已逾期" : task.due == "soon" ? " · 即将到期" : "")")
                .font(.caption)
                .foregroundStyle(task.due == "overdue" ? Theme.red : task.due == "soon" ? Theme.warn : .secondary)
            Text("来源：\(task.source_title)").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
        }
        .padding(.vertical, 2)
    }
}

struct TaskEditView: View {
    let task: TaskRow
    let onDone: () async -> Void
    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject var model: AppModel
    @State private var note = ""
    @State private var status = ""

    var body: some View {
        NavigationStack {
            Form {
                Section { TaskRowView(task: task) }
                if let q = task.quote, !q.isEmpty { Section("依据") { Text(q).font(.footnote) } }
                if !task.progress.isEmpty {
                    Section("进展") {
                        ForEach(task.progress, id: \.self) { p in
                            VStack(alignment: .leading) {
                                Text(p.text).font(.subheadline)
                                Text(Date(timeIntervalSince1970: p.at / 1000).formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(Locale(identifier: "zh_CN")))).font(.caption2).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                Section("更新") {
                    TextField("记录进展，如：已督促房管所", text: $note, axis: .vertical)
                    Picker("状态", selection: $status) {
                        Text("待办").tag("open")
                        Text("办理中").tag("doing")
                        Text("已办结").tag("done")
                        Text("已取消").tag("cancelled")
                    }
                }
            }
            .navigationTitle("督办事项")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        let progress = note.trimmingCharacters(in: .whitespaces).isEmpty ? nil : note
                        let newStatus = status != task.status ? status : nil
                        let id = task.task_id
                        Task {
                            if progress != nil || newStatus != nil { await model.run { _ = try await APIClient.shared.updateTask(id, progress: progress, status: newStatus) } }
                            await onDone()
                            dismiss()
                        }
                    }
                }
            }
            .onAppear { status = task.status }
        }
    }
}
