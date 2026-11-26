import SwiftUI

struct WeeklyUsageView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    @State private var reviewedCount: Int?

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollView {
                VStack(spacing: 14) {
                    OACard {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("周报与用量")
                                .font(OATypography.sectionTitle)
                                .foregroundStyle(tokens.fg)
                            Text("汇总本周批阅进展、督办闭环统计与模型 Token 消耗。")
                                .font(OATypography.small)
                                .foregroundStyle(tokens.muted)
                            if let reviewedCount {
                                OABadge("本周已批阅 \(reviewedCount) 件", tone: .ok)
                            }
                        }
                    }

                    OACard {
                        OAEmptyState(
                            title: "工作周报与模型用量统计",
                            message: "周报导航、Markdown 导出及用量排行表将在 M5 阶段完整呈现。",
                            systemImage: "chart.bar"
                        )
                    }
                }
                .padding(16)
            }
        }
        .accessibilityIdentifier("oa.weekly.view")
        .task(id: model.tab) {
            guard model.tab == .weekly else { return }
            if reviewedCount == nil, let w = try? await model.api.weekly(week: nil) {
                reviewedCount = w.reviewed
            }
        }
    }
}
