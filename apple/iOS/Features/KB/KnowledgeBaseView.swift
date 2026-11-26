import SwiftUI

struct KnowledgeBaseView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    @State private var docsCount: Int?
    @State private var volumesCount: Int?

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollView {
                VStack(spacing: 14) {
                    OACard {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("知识库")
                                .font(OATypography.sectionTitle)
                                .foregroundStyle(tokens.fg)
                            Text("涵盖政策检索与问答、Google Docs 云端分卷及 UTF-16 容量监测。")
                                .font(OATypography.small)
                                .foregroundStyle(tokens.muted)
                            HStack(spacing: 8) {
                                if let docsCount {
                                    OABadge("政策文档 \(docsCount) 份", tone: .accent)
                                }
                                if let volumesCount {
                                    OABadge("云端分卷 \(volumesCount) 卷", tone: .ok)
                                }
                            }
                        }
                    }

                    OACard {
                        OAEmptyState(
                            title: "政策知识库与云端分卷",
                            message: "双子页签（政策检索与问答 / Google Docs 云端分卷）将在 M4 阶段完整呈现。",
                            systemImage: "books.vertical"
                        )
                    }
                }
                .padding(16)
            }
        }
        .accessibilityIdentifier("oa.kb.view")
        .task(id: model.tab) {
            guard model.tab == .kb else { return }
            guard docsCount == nil || volumesCount == nil else { return }
            async let docs = try? model.api.kbList(status: "active", domain: nil)
            async let vols = try? model.api.assistantVolumes()
            if let d = await docs { docsCount = d.docs.count }
            if let v = await vols { volumesCount = v.volumes.count }
        }
    }
}
