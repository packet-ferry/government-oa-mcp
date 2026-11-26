import SwiftUI

struct ReviewPublishTab: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    let card: CardRow

    @State private var bundle: ExtractedOaCardBundle?
    @State private var extracting = false
    @State private var extractStatus = ""
    @State private var includeSummary = true
    @State private var includeForm = true
    @State private var selectedAttachments: Set<String> = []

    @State private var collection: String
    @State private var title: String
    @State private var time: String
    @State private var source: String
    @State private var domainsText: String
    @State private var keywordsText = ""
    @State private var contentText: String

    @State private var prepared: PreparedReleaseResult?
    @State private var preparing = false
    @State private var approving = false
    @State private var syncNotice = ""
    @State private var syncVolumes: [SyncVolumeRef] = []

    private let collections = ["政策与办事依据", "OA 公文与办理记录"]

    init(card: CardRow) {
        self.card = card
        let isPolicy = card.archive?.handling.contains("policy") ?? false
        self._collection = State(initialValue: isPolicy ? "政策与办事依据" : "OA 公文与办理记录")
        self._title = State(initialValue: card.title)
        self._time = State(initialValue: card.received_at ?? "")
        self._source = State(initialValue: card.sender ?? "OA 公文")
        self._domainsText = State(initialValue: (card.archive?.domains ?? []).joined(separator: "、"))
        let baseSummary = card.card?.summary ?? ""
        let initialText: String
        if card.status == "submitted", let opinion = card.final_opinion, !opinion.isEmpty {
            initialText = "\(baseSummary)\n\n已提交意见：\n\(opinion)"
        } else {
            initialText = baseSummary
        }
        self._contentText = State(initialValue: initialText)
    }

    private var canPublish: Bool {
        card.card != nil
            && card.archive_status != "excluded"
            && ["ready", "submit_failed", "submitted"].contains(card.status)
    }

    private var hasSensitiveHint: Bool {
        let pattern = #"(?:Bearer\s|[?&](?:token|auth|session)=|/Users/|\b(?:10\.|192\.168\.)\d+\.)"#
        return contentText.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !canPublish {
                OACard {
                    OAEmptyState(
                        title: "暂不支持发布到 Google Docs",
                        message: "需先完成批阅且未标记为“不入库”。",
                        systemImage: "doc.badge.gearshape"
                    )
                }
            } else {
                extractCard
                metadataAndContentCard

                if let prepared {
                    previewCard(prepared)
                }
            }
        }
        .task(id: "\(card.card_id):\(card.status)") {
            guard canPublish, bundle == nil, !extracting else { return }
            await runExtract()
        }
    }

    private var extractCard: some View {
        OACard(padding: 14, secondarySurface: true) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("正文与全部附件识别")
                        .font(OATypography.cardTitle)
                        .foregroundStyle(tokens.fg)
                    Spacer()
                    Button(extracting ? "识别中…" : "重新识别") {
                        Task { await runExtract() }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                    .disabled(extracting)
                }

                Text(extractStatus.isEmpty ? "自动识别公文正文与全部附件，并拼入下方发布正文（支持超长自动分块与分卷）。" : extractStatus)
                    .font(OATypography.meta)
                    .foregroundStyle(tokens.muted)

                if let bundle {
                    partToggleRow(
                        title: "批阅摘要与意见",
                        meta: "\(bundle.summary_text.count) 字",
                        badge: nil,
                        isOn: Binding(
                            get: { includeSummary },
                            set: { includeSummary = $0; reassemble() }
                        )
                    )

                    partToggleRow(
                        title: "公文正文表单",
                        meta: bundle.form.chars > 0 ? "\(bundle.form.chars) 字\(bundle.form.truncated ? "（可能截断）" : "")" : "未提取到额外表单正文",
                        badge: bundle.form.chars > 0 ? (bundle.form.truncated ? ("可能截断", .warn) : ("已提取", .ok)) : nil,
                        isOn: Binding(
                            get: { includeForm },
                            set: { includeForm = $0; reassemble() }
                        )
                    )

                    if bundle.attachments.isEmpty {
                        Text("该公文无附件。")
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.muted)
                    } else {
                        ForEach(Array(bundle.attachments.enumerated()), id: \.element.attachment_id) { idx, att in
                            let badge = attachmentBadge(att)
                            let pageMeta = att.expected_pages.map { " · \($0) 页" } ?? ""
                            let fmtMeta = att.format.map { "\($0.uppercased()) · " } ?? ""
                            let reasonMeta = (att.completeness != "complete" && !att.completeness_reasons.isEmpty)
                                ? " · \(att.completeness_reasons.joined(separator: "；"))" : ""
                            partToggleRow(
                                title: "附件 \(idx + 1)：\(att.name)",
                                meta: "\(fmtMeta)\(att.chars) 字\(pageMeta)\(reasonMeta)",
                                badge: badge,
                                isOn: Binding(
                                    get: { selectedAttachments.contains(att.attachment_id) },
                                    set: { on in
                                        if on { selectedAttachments.insert(att.attachment_id) }
                                        else { selectedAttachments.remove(att.attachment_id) }
                                        reassemble()
                                    }
                                )
                            )
                        }
                    }
                }
            }
        }
    }

    private func partToggleRow(
        title: String,
        meta: String,
        badge: (String, OABadgeTone)?,
        isOn: Binding<Bool>
    ) -> some View {
        Toggle(isOn: isOn) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(title)
                        .font(OATypography.small.weight(.semibold))
                        .foregroundStyle(tokens.fg)
                    if let badge {
                        OABadge(badge.0, tone: badge.1, isCompactTag: true)
                    }
                }
                Text(meta)
                    .font(OATypography.meta)
                    .foregroundStyle(tokens.muted)
            }
        }
        .tint(tokens.accent)
        .padding(10)
        .background(tokens.surface)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private var metadataAndContentCard: some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                Text("发布元数据与正文")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                Picker("发布集合", selection: $collection) {
                    ForEach(collections, id: \.self) { Text($0).tag($0) }
                }
                .pickerStyle(.segmented)
                .onChange(of: collection) { _, _ in prepared = nil }

                labeledField("标题", text: $title)
                labeledField("时间", text: $time)
                labeledField("来源", text: $source)
                labeledField("业务分类（顿号分隔）", text: $domainsText)
                labeledField("关键词（顿号分隔）", text: $keywordsText)

                VStack(alignment: .leading, spacing: 4) {
                    Text("发布正文（含正文与附件）")
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.muted)
                    TextEditor(text: $contentText)
                        .font(OATypography.small)
                        .frame(minHeight: 180)
                        .padding(6)
                        .background(tokens.surface2)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(tokens.line, lineWidth: 1))
                        .onChange(of: contentText) { _, _ in prepared = nil }

                    let utf16Len = CloudCapacity.utf16Count(contentText)
                    let blocks = CloudCapacity.estimatedBlocks(for: contentText)
                    Text("当前发布正文：\(utf16Len) UTF-16 字符（预计分 \(blocks) 块写入 Google Docs）")
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.muted)

                    if hasSensitiveHint {
                        Text("提示：正文疑似包含内网地址、本地路径或凭据线索，生成预览时会被安全策略拦截，请先删改脱敏。")
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.warn)
                    }
                }

                Button(preparing ? "正在生成发布预览…" : "预览发布内容") {
                    Task { await preparePreview() }
                }
                .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                .disabled(preparing || extracting || contentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
    }

    private func previewCard(_ result: PreparedReleaseResult) -> some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("发布预览（已冻结校验）")
                        .font(OATypography.cardTitle)
                        .foregroundStyle(tokens.fg)
                    Spacer()
                    OABadge("待批准同步", tone: .accent, isCompactTag: true)
                }

                Text(result.payload.text)
                    .font(OATypography.small)
                    .foregroundStyle(tokens.fg2)
                    .lineLimit(12)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(tokens.surface2)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))

                if !syncNotice.isEmpty {
                    Text(syncNotice)
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.fg2)
                }

                if !syncVolumes.isEmpty {
                    ForEach(syncVolumes, id: \.seq) { vol in
                        if let docId = vol.document_id,
                           let url = URL(string: "https://docs.google.com/document/d/\(docId)/edit") {
                            Link("打开第 \(vol.seq) 卷 Google Doc", destination: url)
                                .font(OATypography.small.weight(.semibold))
                                .foregroundStyle(tokens.accent)
                        }
                    }
                }

                Button(approving ? "正在提交同步…" : "确认同步到 Google Docs") {
                    Task { await approveAndSync(result) }
                }
                .buttonStyle(OAPrimaryButtonStyle(compact: true, fillWidth: true))
                .disabled(approving)
            }
        }
    }

    private func labeledField(_ label: String, text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label)
                .font(OATypography.meta)
                .foregroundStyle(tokens.muted)
            TextField(label, text: text)
                .textFieldStyle(.roundedBorder)
                .font(OATypography.small)
                .onChange(of: text.wrappedValue) { _, _ in prepared = nil }
        }
    }

    private func attachmentBadge(_ att: ExtractedAttachmentPart) -> (String, OABadgeTone) {
        if !att.downloadable { return ("不可下载", .bad) }
        switch att.completeness {
        case "complete": return ("完整识别", .ok)
        case "partial": return ("部分识别", .warn)
        case "failed": return ("识别失败", .bad)
        default: return ("完整性未知", .warn)
        }
    }

    private func runExtract() async {
        extracting = true
        extractStatus = "正在识别公文正文与全部附件，请稍候…"
        defer { extracting = false }
        do {
            let res = try await model.api.extractOaCard(cardId: card.card_id)
            bundle = res
            includeSummary = !res.summary_text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            includeForm = res.form.chars > 0
            selectedAttachments = Set(res.attachments.filter { $0.chars > 0 }.map(\.attachment_id))
            let totalAtts = res.attachments.count
            let okAtts = res.attachments.filter { $0.completeness == "complete" }.count
            if totalAtts == 0 {
                extractStatus = "已识别公文正文（无附件），并填入下方发布正文。"
            } else if res.completeness == "complete" {
                extractStatus = "已完整识别公文正文与全部 \(totalAtts) 个附件。"
            } else {
                extractStatus = "已识别公文正文与 \(okAtts)/\(totalAtts) 个完整附件，部分附件未完整读取。"
            }
            reassemble()
        } catch {
            extractStatus = "自动识别失败：\(error.localizedDescription)（当前保留批阅摘要）"
        }
    }

    private func reassemble() {
        guard let bundle else { return }
        var sections: [String] = []
        let summary = bundle.summary_text.trimmingCharacters(in: .whitespacesAndNewlines)
        if includeSummary, !summary.isEmpty {
            sections.append("【批阅摘要】\n\(summary)")
        }
        let form = bundle.form.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if includeForm, !form.isEmpty {
            sections.append("【公文正文】\n\(form)")
        }
        for (idx, att) in bundle.attachments.enumerated() where selectedAttachments.contains(att.attachment_id) {
            let (status, _) = attachmentBadge(att)
            let pageInfo = att.expected_pages.map { " · \($0) 页" } ?? ""
            var lines: [String] = []
            if att.completeness != "complete", !att.completeness_reasons.isEmpty {
                lines.append("说明：\(att.completeness_reasons.joined(separator: "；"))")
            }
            let body = att.text.trimmingCharacters(in: .whitespacesAndNewlines)
            lines.append(body.isEmpty ? "（未能识别到文字内容）" : body)
            sections.append("【附件 \(idx + 1)：\(att.name)（\(status)\(pageInfo)）】\n" + lines.joined(separator: "\n"))
        }
        if !sections.isEmpty {
            contentText = sections.joined(separator: "\n\n")
        }
        prepared = nil
    }

    private func splitTags(_ text: String) -> [String] {
        text.split { $0 == "、" || $0 == "," || $0 == "，" }
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
    }

    private func preparePreview() async {
        preparing = true
        defer { preparing = false }
        let payload = ReleasePayload(
            collection: collection,
            title: title,
            time: time,
            domains: splitTags(domainsText),
            source: source,
            keywords: splitTags(keywordsText),
            text: contentText
        )
        do {
            prepared = try await model.api.prepareOaCardRelease(
                cardId: card.card_id,
                versionId: bundle?.version_id,
                payload: payload
            )
            syncNotice = ""
            syncVolumes = []
            model.showToast("已生成发布预览", tone: .ok)
        } catch {
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }

    private func approveAndSync(_ result: PreparedReleaseResult) async {
        approving = true
        syncNotice = "正在提交同步任务…"
        defer { approving = false }
        do {
            let job = try await model.api.approveRelease(releaseId: result.release_id, hash: result.hash)
            syncNotice = "已加入同步队列，正在等待 Google Docs…"
            for _ in 0..<20 {
                let st = try await model.api.syncStatus(jobId: job.job_id)
                if st.status == "synced" {
                    syncNotice = "已同步到 Google Docs。"
                    syncVolumes = st.volumes
                    model.showToast("已同步到 Google Docs", tone: .ok)
                    return
                }
                if st.status == "failed" || st.status == "uncertain" {
                    syncNotice = "同步需要检查（\(st.error_code ?? st.status)）"
                    return
                }
                try? await Task.sleep(for: .seconds(1))
            }
            syncNotice = "同步仍在后台进行，可稍后在「知识库 → Google Docs 云端分卷」查看。"
        } catch {
            syncNotice = "提交失败：\(error.localizedDescription)"
            model.showToast(error.localizedDescription, tone: .bad)
        }
    }
}
