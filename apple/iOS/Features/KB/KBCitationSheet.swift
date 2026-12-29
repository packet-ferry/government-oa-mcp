import SwiftUI

struct KBCitationSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens
    @Environment(\.dismiss) private var dismiss

    let sourceId: String
    let citation: KBCitation?

    @State private var detail: NotebookSourceDetail?
    @State private var loading = true

    var body: some View {
        NavigationStack {
            ZStack {
                tokens.bg.ignoresSafeArea()
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        if loading {
                            ProgressView("正在读取原文…")
                                .frame(maxWidth: .infinity, minHeight: 160)
                        } else if let d = detail {
                            OACard(padding: 14) {
                                VStack(alignment: .leading, spacing: 6) {
                                    Text(d.title)
                                        .font(OATypography.cardTitle)
                                        .foregroundStyle(tokens.fg)
                                    if d.obsolete {
                                        Text("⚠️ 该文件状态已失效（过期/被替代/已废止），请以现行有效文件为准。")
                                            .font(OATypography.small)
                                            .padding(8)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .background(tokens.badSoft)
                                            .foregroundStyle(tokens.bad)
                                            .clipShape(RoundedRectangle(cornerRadius: 8))
                                    }
                                    if let no = d.doc_no, !no.isEmpty {
                                        Text("文号：\(no)").font(OATypography.meta).foregroundStyle(tokens.muted)
                                    }
                                    if let issuer = d.issuer, !issuer.isEmpty {
                                        Text("发文单位：\(issuer)").font(OATypography.meta).foregroundStyle(tokens.muted)
                                    }
                                    if d.effective_date != nil || d.expiry_date != nil {
                                        Text("施行/有效期：\(d.effective_date ?? "—") 至 \(d.expiry_date ?? "长期")")
                                            .font(OATypography.meta)
                                            .foregroundStyle(tokens.muted)
                                    }
                                }
                            }

                            if let c = citation, !c.excerpt.isEmpty {
                                OACard(padding: 12, secondarySurface: true) {
                                    VStack(alignment: .leading, spacing: 6) {
                                        Text("引用 [\(c.index)] 命中片段")
                                            .font(OATypography.meta.weight(.semibold))
                                            .foregroundStyle(tokens.accent)
                                        Text(c.excerpt)
                                            .font(OATypography.small)
                                            .foregroundStyle(tokens.fg)
                                            .textSelection(.enabled)
                                    }
                                }
                            }

                            OACard(padding: 14) {
                                VStack(alignment: .leading, spacing: 8) {
                                    Text("原文内容")
                                        .font(OATypography.meta.weight(.semibold))
                                        .foregroundStyle(tokens.muted)
                                    Text(d.full_text.isEmpty ? "（暂无提取文本）" : d.full_text)
                                        .font(OATypography.small)
                                        .foregroundStyle(tokens.fg2)
                                        .textSelection(.enabled)
                                }
                            }
                        } else {
                            Text("未能加载来源详情").foregroundStyle(tokens.muted)
                        }
                    }
                    .padding(16)
                }
            }
            .navigationTitle("原文溯源")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .task(id: sourceId) {
                loading = true
                defer { loading = false }
                detail = try? await model.api.kbSourceDetail(sourceId)
            }
        }
    }
}
