// 批阅：批次切换、开始批阅、卡片列表（多选后 Face ID 批准）。
import SwiftUI

struct BatchView: View {
    @EnvironmentObject var model: AppModel
    @State private var selected = Set<String>()
    @State private var limit = 10
    @State private var approving = false
    @State private var showStart = false

    private var cards: [CardRow] { model.currentBatch?.cards ?? [] }
    private var failedCount: Int { cards.filter { $0.status == "failed" || $0.status == "skipped" }.count }

    var body: some View {
        List {
            if let r = model.me?.reminders, r.overdue + r.soon > 0 {
                Button { model.tab = 1 } label: {
                    Label("督办提醒：逾期 \(r.overdue) 件，3 天内到期 \(r.soon) 件", systemImage: "bell.badge")
                        .foregroundStyle(r.overdue > 0 ? Theme.red : Theme.warn)
                }
            }
            if let b = model.currentBatch?.batch {
                Section {
                    if let note = b.note, !note.isEmpty { Text(note).font(.footnote).foregroundStyle(.secondary) }
                    if model.running == b.batch_id { Label("正在批阅…", systemImage: "hourglass").foregroundStyle(Theme.warn) }
                    if failedCount > 0 && model.running == nil {
                        Button("重新批阅失败件（\(failedCount)）") { Task { await model.run { _ = try await APIClient.shared.retry(b.batch_id); await model.refreshAll() } } }
                    }
                }
            }
            Section {
                if cards.isEmpty { Text("还没有批阅结果。点右上角“开始批阅”。").foregroundStyle(.secondary) }
                ForEach(cards) { c in
                    HStack(alignment: .top, spacing: 10) {
                        Button {
                            if selected.contains(c.card_id) { selected.remove(c.card_id) } else { selected.insert(c.card_id) }
                        } label: {
                            Image(systemName: selected.contains(c.card_id) ? "checkmark.square.fill" : "square").font(.title3)
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(c.approvable ? Theme.red : .secondary.opacity(0.4))
                        .disabled(!c.approvable)
                        NavigationLink(value: c.card_id) { CardRowView(card: c) }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.paper)
        .navigationTitle("批阅")
        .navigationDestination(for: String.self) { id in CardDetailView(cardId: id) }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Menu {
                    ForEach(model.batches) { b in
                        Button("\(Date(timeIntervalSince1970: b.created_at / 1000).formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(Locale(identifier: "zh_CN")))) · \(b.limit_n) 件 · \(b.status)") { Task { await model.loadBatch(b.batch_id) } }
                    }
                } label: { Image(systemName: "clock.arrow.circlepath") }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("开始批阅") { showStart = true }.disabled(model.running != nil)
            }
        }
        .safeAreaInset(edge: .bottom) {
            if !selected.isEmpty {
                Button {
                    approve()
                } label: {
                    Label(approving ? "正在提交…" : "Face ID 批准所选（\(selected.count)）", systemImage: "faceid").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .padding()
                .background(.bar)
                .disabled(approving)
            }
        }
        .refreshable { await model.refreshAll() }
        .alert("开始批阅", isPresented: $showStart) {
            TextField("件数", value: $limit, format: .number).keyboardType(.numberPad)
            Button("开始") { Task { await model.run { let r = try await APIClient.shared.startBatch(limit: max(1, min(30, limit)), skip: []); await model.loadBatch(r.batch_id); await model.refreshAll() } } }
            Button("取消", role: .cancel) {}
        } message: { Text("读取最新待办，逐件由智能体批阅（1~30 件）。") }
        .overlay(alignment: .top) { ErrorBanner() }
        .onChange(of: model.currentBatch?.batch.batch_id) { selected.removeAll() }
    }

    private func approve() {
        let ids = cards.filter { selected.contains($0.card_id) && $0.approvable }.map(\.card_id)
        guard !ids.isEmpty else { return }
        if let bad = cards.first(where: { ids.contains($0.card_id) && $0.uncertainTasks }) {
            model.error = "《\(bad.title)》有需核对的督办事项：请打开该件，在“督办事项”中核对并保存后再批准"
            return
        }
        approving = true
        Task {
            await model.run {
                let (r, rejected) = try await APIClient.shared.approve(cardIds: ids) { ch in
                    let titles = ch.items.prefix(2).map { "《\(($0.title ?? "").prefix(20))》" }.joined(separator: "、")
                    return "批准并提交 \(ch.items.count) 件：\(titles)\(ch.items.count > 2 ? " 等" : "")"
                }
                selected.removeAll()
                model.toast = r != nil ? "已开始提交 \(r!.count) 件，结果会自动更新" : nil
                if !rejected.isEmpty { model.error = "未能冻结：" + rejected.map(\.reason).joined(separator: "；") }
                if let id = model.currentBatch?.batch.batch_id { await model.loadBatch(id) }
            }
            approving = false
        }
    }
}

struct CardRowView: View {
    let card: CardRow
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .top) {
                Text("\(card.seq). \(card.title)").font(Theme.title(15)).foregroundStyle(Theme.deepRed).lineLimit(3)
                Spacer(minLength: 6)
                Badge(text: card.statusText, color: statusColor(card.status))
            }
            if let s = card.card?.summary { Text(s).font(.subheadline).lineLimit(3) }
            if let op = card.final_opinion, !op.isEmpty { Text(op).font(Theme.opinion(15)).foregroundStyle(.primary.opacity(0.85)).lineLimit(2) }
            if let n = card.card?.needs_human_check, !n.isEmpty { Label("需人工核对 \(n.count) 项", systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(Theme.warn) }
            if let e = card.error, !e.isEmpty { Text(e).font(.caption).foregroundStyle(Theme.warn).lineLimit(2) }
        }
        .padding(.vertical, 4)
    }
}

struct ErrorBanner: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        VStack(spacing: 6) {
            if let e = model.error {
                Text(e).font(.footnote).foregroundStyle(.white).padding(10).frame(maxWidth: .infinity).background(Theme.red.opacity(0.92), in: RoundedRectangle(cornerRadius: 8))
                    .onTapGesture { model.error = nil }
            }
            if let t = model.toast {
                Text(t).font(.footnote).foregroundStyle(.white).padding(10).frame(maxWidth: .infinity).background(Theme.ok.opacity(0.92), in: RoundedRectangle(cornerRadius: 8))
                    .task { try? await Task.sleep(for: .seconds(3)); model.toast = nil }
            }
        }
        .padding(.horizontal)
    }
}
