import SwiftUI

struct MaterialsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    @State private var contentsCount: Int?

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollView {
                VStack(spacing: 14) {
                    OACard {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("素材与录音")
                                .font(OATypography.sectionTitle)
                                .foregroundStyle(tokens.fg)
                            Text("支持本地离线转写、飞书妙记、目录扫描与 Gemini 云端转写导入。")
                                .font(OATypography.small)
                                .foregroundStyle(tokens.muted)
                            if let contentsCount {
                                OABadge("已索引素材 \(contentsCount) 项", tone: .accent)
                            }
                        }
                    }

                    OACard {
                        OAEmptyState(
                            title: "素材与录音工作区",
                            message: "将在后续阶段接入 4 Tab 导入弹窗与 4 步结构化核对流程。",
                            systemImage: "mic"
                        )
                    }
                }
                .padding(16)
            }
        }
        .accessibilityIdentifier("oa.assistant.view")
        .task(id: model.tab) {
            guard model.tab == .assistant else { return }
            if contentsCount == nil, let res = try? await model.api.assistantContents() {
                contentsCount = res.contents?.count ?? res.drafts.count
            }
        }
    }
}
