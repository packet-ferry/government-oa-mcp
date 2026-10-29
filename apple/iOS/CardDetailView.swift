// 卡片详情：摘要、关系、证据、读取情况、归档草稿（只读）、拟办意见（可改）、追问、核验结果。
import SwiftUI

struct CardDetailView: View {
    @EnvironmentObject var model: AppModel
    let cardId: String
    @State private var opinion = ""
    @State private var question = ""
    @State private var chat: [(String, String)] = []
    @State private var asking = false

    private var card: CardRow? { model.currentBatch?.cards.first { $0.card_id == cardId } }

    var body: some View {
        Form {
            if let c = card {
                Section {
                    Text(c.title).font(Theme.title(18)).foregroundStyle(Theme.deepRed)
                    HStack {
                        Badge(text: c.statusText, color: statusColor(c.status))
                        Text([c.request_id, c.sender, c.received_at].compactMap { $0 }.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
                    }
                    if let e = c.error, !e.isEmpty { Text(e).font(.footnote).foregroundStyle(Theme.warn) }
                }
                if let k = c.card {
                    Section("摘要") {
                        Text(k.summary)
                        Text("\(k.relevance.has_task ? "涉及分管单位任务" : "分管单位无具体任务")\(k.relevance.units.isEmpty ? "" : "：" + k.relevance.units.joined(separator: "、"))（\(k.relevance.reason)）").font(.footnote).foregroundStyle(.secondary)
                    }
                    if !k.evidence.isEmpty {
                        Section("证据") { ForEach(k.evidence, id: \.self) { e in Text("\(e.source) \(e.location)：\(e.quote)").font(.footnote) } }
                    }
                    Section("读取情况") {
                        Text(k.completeness_notes).font(.footnote)
                        ForEach(k.needs_human_check, id: \.self) { n in Label(n, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Theme.warn) }
                    }
                }
                if let a = c.archive, c.archive_status != "excluded" {
                    Section("归档（提交成功后入库）") {
                        Text(a.handling.map { ["policy": "政策文件", "task": "督办事项", "meeting": "会议活动", "info": "信息通报"][$0] ?? $0 }.joined(separator: "、") + (a.domains.isEmpty ? "" : " · " + a.domains.joined(separator: "、"))).font(.footnote)
                        ForEach(Array(a.tasks.enumerated()), id: \.offset) { _, t in
                            VStack(alignment: .leading) {
                                Text(t.item).font(.subheadline)
                                Text("\(t.units.joined(separator: "、").isEmpty ? "责任单位未定" : t.units.joined(separator: "、")) · 截止 \(t.deadline ?? t.deadline_text ?? "未定")\(t.direction == "up" ? " · 向上报送" : "")").font(.caption).foregroundStyle((t.uncertain ?? false) ? Theme.warn : .secondary)
                            }
                        }
                        if c.uncertainTasks { Text("有需核对的事项：请在 Mac 工作台核对后再批准").font(.caption).foregroundStyle(Theme.warn) }
                    }
                }
                Section("拟办意见") {
                    TextEditor(text: $opinion).font(Theme.opinion(18)).frame(minHeight: 110).disabled(!(c.status == "ready" || c.status == "submit_failed"))
                    if c.status == "ready" || c.status == "submit_failed" {
                        Button("保存意见") { Task { await model.run { _ = try await APIClient.shared.saveOpinion(c.card_id, opinion); await model.loadBatch(c.batch_id); model.toast = "意见已保存" } } }
                            .disabled(opinion.trimmingCharacters(in: .whitespacesAndNewlines) == (c.final_opinion ?? "").trimmingCharacters(in: .whitespacesAndNewlines))
                    }
                    if c.status == "unknown" {
                        Button("核验结果") { Task { await model.run { _ = try await APIClient.shared.recheck(c.card_id); await model.loadBatch(c.batch_id) } } }
                    }
                }
                Section("追问") {
                    ForEach(Array(chat.enumerated()), id: \.offset) { _, m in
                        Text(m.1).font(.subheadline).foregroundStyle(m.0 == "user" ? Theme.red : .primary)
                    }
                    HStack {
                        TextField("就这件公文提问", text: $question)
                        Button(asking ? "…" : "发送") { ask(c) }.disabled(question.isEmpty || asking)
                    }
                }
            } else {
                Text("卡片不在当前批次中")
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.paper)
        .navigationTitle("公文")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { opinion = card?.final_opinion ?? "" }
        .onChange(of: card?.final_opinion) { opinion = card?.final_opinion ?? "" }
        .overlay(alignment: .top) { ErrorBanner() }
    }

    private func ask(_ c: CardRow) {
        let q = question
        question = ""
        chat.append(("user", q))
        asking = true
        Task {
            await model.run {
                let r = try await APIClient.shared.ask(c.card_id, q)
                chat.append(("assistant", r.answer))
                if let rev = r.revised_opinion { opinion = rev; chat.append(("assistant", "（已把建议的意见填入上方，确认后点“保存意见”）")) }
            }
            asking = false
        }
    }
}
