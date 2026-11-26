import SwiftUI
import LocalAuthentication

struct ContentInboxView: View {
    @State private var drafts: [AssistantDraftIndex.Draft] = []
    @State private var error: String?
    @State private var allowCache = false
    var body: some View {
        List {
            Section {
                Toggle("缓存草稿一天（锁屏后受保护）", isOn: $allowCache)
                    .onChange(of: allowCache) { _, value in if !value { ProtectedCache.clear() } }
                Button("清除缓存") { ProtectedCache.clear() }
            }
            if let error { Text(error).foregroundStyle(.red) }
            ForEach(drafts) { d in
                NavigationLink("提取草稿 · \(d.status)") { AssistantDraftView(draft: d, allowCache: allowCache) }
            }
        }
        .navigationTitle("工作助理")
        .task { await refresh() }
        .refreshable { await refresh() }
    }
    private func refresh() async {
        do {
            let result: AssistantDraftIndex = try await APIClient.shared.get("/assistant/contents")
            drafts = result.drafts; error = nil
        } catch { self.error = error.localizedDescription }
    }
}

struct AssistantDraftView: View {
    let draft: AssistantDraftIndex.Draft
    let allowCache: Bool
    @State private var fields: [String: Any] = [:]
    @State private var hash = ""
    @State private var evidence = ""
    @State private var message = ""
    @State private var loaded = false
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("请核对原始分段、责任单位和日期，再保存并确认。")
                Text(evidence).textSelection(.enabled)
                TextEditor(text: Binding(get: { fields["summary"] as? String ?? "" }, set: { fields["summary"] = $0 })).frame(minHeight: 100)
                ForEach(0..<rows("tasks").count, id: \.self) { i in
                    VStack(alignment: .leading) {
                        Text("交办事项").font(.headline)
                        TextField("事项", text: taskBinding(i, "item"))
                        TextField("责任单位（顿号分隔）", text: Binding(get: { (rows("tasks")[i]["units"] as? [String] ?? []).joined(separator: "、") }, set: { value in setRow("tasks", i, "units", value.split(separator: "、").map(String.init)) }))
                        TextField("完成日期 YYYY-MM-DD", text: taskBinding(i, "deadline"))
                        Text("依据：" + (rows("tasks")[i]["quote"] as? String ?? ""))
                        Toggle("已核对责任与期限", isOn: Binding(get: { !(rows("tasks")[i]["uncertain"] as? Bool ?? true) }, set: { setRow("tasks", i, "uncertain", !$0) }))
                    }.padding().background(.quaternary).clipShape(RoundedRectangle(cornerRadius: 8))
                }
                ForEach(0..<rows("meetings").count, id: \.self) { i in
                    VStack(alignment: .leading) {
                        TextField("会议名称", text: rowBinding("meetings", i, "title"))
                        TextField("会议日期 YYYY-MM-DD", text: rowBinding("meetings", i, "date"))
                        TextField("开始时间（含时区）", text: rowBinding("meetings", i, "startAt"))
                        TextField("结束时间（含时区）", text: rowBinding("meetings", i, "endAt"))
                        Text("依据：" + (rows("meetings")[i]["quote"] as? String ?? ""))
                        Toggle("已核对会议安排", isOn: Binding(get: { !(rows("meetings")[i]["uncertain"] as? Bool ?? true) }, set: { setRow("meetings", i, "uncertain", !$0) }))
                    }
                }
                ForEach(fields["needsHumanCheck"] as? [String] ?? [], id: \.self) { note in
                    Button("已核对：" + note) { fields["needsHumanCheck"] = (fields["needsHumanCheck"] as? [String] ?? []).filter { $0 != note } }
                }
                Button("保存核对结果") { Task { await save() } }.disabled(!loaded)
                Button("确认当前已保存版本并入库") { Task { await confirm() } }.disabled(!loaded)
                Text(message).foregroundStyle(.secondary)
            }.padding()
        }
        .navigationTitle("归档核对")
        .task {
            do {
                let d: AssistantDraftDetail = try await APIClient.shared.get("/assistant/drafts/" + draft.draft_id)
                let v: AssistantVersion = try await APIClient.shared.get("/assistant/versions/" + d.version_id)
                fields = (try JSONSerialization.jsonObject(with: Data(d.result_json.utf8))) as? [String: Any] ?? [:]; hash = d.draft_hash
                evidence = v.title + "\n" + v.chunks.map { "[\($0.unit_id)] \($0.raw_text)\n\($0.evidence_json)" }.joined(separator: "\n")
                loaded = true
                if allowCache { try ProtectedCache.save(Data((evidence + "\n摘要：" + (fields["summary"] as? String ?? "")).utf8), name: draft.draft_id) }
            } catch {
                message = error.localizedDescription
                if allowCache, let data = ProtectedCache.load(name: draft.draft_id), let text = String(data: data, encoding: .utf8) { evidence = "离线缓存，仅供阅读\n" + text }
            }
        }
    }
    private func rows(_ key: String) -> [[String: Any]] { fields[key] as? [[String: Any]] ?? [] }
    private func setRow(_ group: String, _ index: Int, _ key: String, _ value: Any) {
        var list = rows(group); guard list.indices.contains(index) else { return }; list[index][key] = value; fields[group] = list
    }
    private func rowBinding(_ group: String, _ index: Int, _ key: String) -> Binding<String> {
        Binding(get: { rows(group)[index][key] as? String ?? "" }, set: { setRow(group, index, key, $0.isEmpty ? NSNull() : $0 as Any) })
    }
    private func taskBinding(_ index: Int, _ key: String) -> Binding<String> { rowBinding("tasks", index, key) }
    private func save() async {
        do {
            let object = try JSONSerialization.jsonObject(with: JSONSerialization.data(withJSONObject: fields))
            let result: AssistantHash = try await APIClient.shared.post("/assistant/drafts/edit", ["draft_id": draft.draft_id, "hash": hash, "draft": object])
            hash = result.hash; message = "已保存，尚未确认入库"
        } catch { message = error.localizedDescription }
    }
    private func confirm() async {
        do {
            // User presence is required; this action does not approve or submit any OA operation.
            let ctx = LAContext()
            _ = try await ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "确认此录音草稿并写入本地督办台账")
            let _: AssistantConfirmation = try await APIClient.shared.post("/assistant/drafts/confirm", ["draft_id": draft.draft_id, "hash": hash])
            message = "已确认入库"; loaded = false
        } catch { message = error.localizedDescription }
    }
}

struct AssistantLockView<Content: View>: View {
    @Environment(\.scenePhase) private var phase
    @State private var unlocked = false
    @State private var authenticating = false
    @ViewBuilder var content: () -> Content
    var body: some View {
        Group {
            if unlocked && phase == .active { content() }
            else { VStack { Image(systemName: "lock.shield").font(.largeTitle); Button("解锁工作台") { Task { await unlock() } }.disabled(authenticating) } }
        }
        .task { await unlock() }
        .onChange(of: phase) { _, value in if value != .active && !authenticating { unlocked = false } }
    }
    private func unlock() async {
        guard !authenticating else { return }
        authenticating = true; defer { authenticating = false }
        do { unlocked = try await LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "解锁工作台与本机缓存") } catch { unlocked = false }
    }
}
