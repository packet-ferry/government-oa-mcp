import SwiftUI

enum OAQueryScope: String, CaseIterable, Hashable {
    case all
    case doing
    case done
    case archived

    var label: String {
        switch self {
        case .all: return "全部"
        case .doing: return "待办"
        case .done: return "已办"
        case .archived: return "已归档"
        }
    }
}

enum OAQueryDateRange: String, CaseIterable, Hashable {
    case all
    case today
    case week
    case month
    case quarter
    case year

    var label: String {
        switch self {
        case .all: return "全部时间"
        case .today: return "今天"
        case .week: return "本周"
        case .month: return "本月"
        case .quarter: return "本季"
        case .year: return "本年"
        }
    }
}

struct OAQueryView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    let embedded: Bool

    @State private var scope: OAQueryScope = .all
    @State private var dateRange: OAQueryDateRange = .all
    @State private var levelFilter = ""
    @State private var keyword = ""
    @State private var workcode = ""
    @State private var showMoreFilters = false

    @State private var items: [OaSearchItem] = []
    @State private var total: Int?
    @State private var page = 1
    @State private var hasMore = false
    @State private var loading = false
    @State private var loadingMore = false
    @State private var errorMessage: String?
    @State private var hasSearched = false
    @State private var selectedItem: OaSearchItem?

    init(embedded: Bool = false) {
        self.embedded = embedded
    }

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            VStack(spacing: 0) {
                filterBar

                if loading && items.isEmpty {
                    VStack(spacing: 12) {
                        ProgressView()
                        Text("正在查询 OA 公文…")
                            .font(OATypography.small)
                            .foregroundStyle(tokens.muted)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let err = errorMessage, items.isEmpty {
                    ScrollView {
                        OACard {
                            OAEmptyState(
                                title: "OA 查询失败",
                                message: err,
                                systemImage: "exclamationmark.triangle",
                                actionLabel: "重试"
                            ) {
                                Task { await runSearch(page: 1, append: false) }
                            }
                        }
                        .padding(16)
                    }
                } else if items.isEmpty {
                    ScrollView {
                        OACard {
                            OAEmptyState(
                                title: "未找到匹配公文",
                                message: "可更换关键词、切换范围（全部/待办/已办/已归档）或放宽时间范围。",
                                systemImage: "magnifyingglass",
                                actionLabel: "重置条件"
                            ) {
                                resetFilters()
                            }
                        }
                        .padding(16)
                    }
                } else {
                    ScrollView {
                        LazyVStack(spacing: 10) {
                            HStack {
                                Text(total.map { "共 \($0) 件 · 已加载 \(items.count) 件" } ?? "已加载 \(items.count) 件")
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.muted)
                                Spacer()
                                if loading {
                                    ProgressView().scaleEffect(0.75)
                                }
                            }
                            .padding(.horizontal, 4)

                            ForEach(items) { item in
                                Button {
                                    selectedItem = item
                                } label: {
                                    resultRow(item)
                                }
                                .buttonStyle(.plain)
                            }

                            if hasMore {
                                HStack {
                                    Spacer()
                                    if loadingMore {
                                        ProgressView("正在加载下一页…")
                                            .font(OATypography.meta)
                                    } else {
                                        Button("加载更多") {
                                            Task { await runSearch(page: page + 1, append: true) }
                                        }
                                        .buttonStyle(OAGhostButtonStyle(compact: true))
                                    }
                                    Spacer()
                                }
                                .padding(.vertical, 8)
                                .onAppear {
                                    if !loadingMore && !loading {
                                        Task { await runSearch(page: page + 1, append: true) }
                                    }
                                }
                            }
                        }
                        .padding(16)
                    }
                    .refreshable {
                        await Task { await runSearch(page: 1, append: false) }.value
                    }
                }
            }
        }
        .navigationTitle(embedded ? "" : "OA 公文查询")
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(item: $selectedItem) { item in
            OADocumentDetailView(item: item)
        }
        .task {
            if !hasSearched {
                hasSearched = true
                await runSearch(page: 1, append: false)
            }
        }
    }

    private var filterBar: some View {
        VStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                OASegmentedPicker(
                    options: OAQueryScope.allCases.map { s in
                        OASegmentedOption(value: s, label: s.label, accessibilityId: "oa.query.scope.\(s.rawValue)")
                    },
                    selection: $scope,
                    compact: true
                )
                .padding(.horizontal, 16)
            }
            .onChange(of: scope) { _, _ in
                Task { await runSearch(page: 1, append: false) }
            }

            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(tokens.muted)
                    TextField("搜索公文标题关键词…", text: $keyword)
                        .font(OATypography.small)
                        .submitLabel(.search)
                        .onSubmit {
                            Task { await runSearch(page: 1, append: false) }
                        }
                    if !keyword.isEmpty {
                        Button {
                            keyword = ""
                            Task { await runSearch(page: 1, append: false) }
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(tokens.muted)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(tokens.surface2)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))

                Button("查询") {
                    Task { await runSearch(page: 1, append: false) }
                }
                .buttonStyle(OAPrimaryButtonStyle(compact: true))
            }
            .padding(.horizontal, 16)

            HStack(spacing: 8) {
                Menu {
                    ForEach(OAQueryDateRange.allCases, id: \.self) { dr in
                        Button(dr.label) {
                            dateRange = dr
                            Task { await runSearch(page: 1, append: false) }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "calendar")
                            .font(.system(size: 11))
                        Text(dateRange.label)
                            .font(OATypography.meta)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 10))
                    }
                    .foregroundStyle(dateRange == .all ? tokens.fg2 : tokens.accent)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(dateRange == .all ? tokens.surface2 : tokens.accentSoft)
                    .clipShape(Capsule())
                }

                Menu {
                    Button("全部紧急度") { levelFilter = ""; Task { await runSearch(page: 1, append: false) } }
                    Button("正常") { levelFilter = "0"; Task { await runSearch(page: 1, append: false) } }
                    Button("重要") { levelFilter = "1"; Task { await runSearch(page: 1, append: false) } }
                    Button("紧急") { levelFilter = "2"; Task { await runSearch(page: 1, append: false) } }
                } label: {
                    HStack(spacing: 4) {
                        Text(levelLabel)
                            .font(OATypography.meta)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 10))
                    }
                    .foregroundStyle(levelFilter.isEmpty ? tokens.fg2 : tokens.accent)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(levelFilter.isEmpty ? tokens.surface2 : tokens.accentSoft)
                    .clipShape(Capsule())
                }

                Button {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showMoreFilters.toggle()
                    }
                } label: {
                    Text(showMoreFilters ? "收起编号" : "按编号")
                        .font(OATypography.meta)
                        .foregroundStyle(workcode.isEmpty ? tokens.muted : tokens.accent)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(tokens.surface2)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)

                Spacer()

                if !keyword.isEmpty || !workcode.isEmpty || dateRange != .all || !levelFilter.isEmpty || scope != .all {
                    Button("重置") {
                        resetFilters()
                    }
                    .font(OATypography.meta)
                    .foregroundStyle(tokens.muted)
                }
            }
            .padding(.horizontal, 16)

            if showMoreFilters {
                TextField("流程编号 / 文号（可选）", text: $workcode)
                    .font(OATypography.small)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(tokens.surface2)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .padding(.horizontal, 16)
                    .submitLabel(.search)
                    .onSubmit {
                        Task { await runSearch(page: 1, append: false) }
                    }
            }
        }
        .padding(.vertical, 9)
        .background(tokens.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(tokens.lineSubtle).frame(height: 1)
        }
    }

    private var levelLabel: String {
        switch levelFilter {
        case "0": return "正常"
        case "1": return "重要"
        case "2": return "紧急"
        default: return "紧急度"
        }
    }

    private func resultRow(_ item: OaSearchItem) -> some View {
        let nodeText = item.current_node ?? item.status ?? "处理中"
        let isArchived = nodeText.contains("归档") || nodeText.contains("办结")
        return OACard(padding: 13) {
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 6) {
                    Text("ID \(item.request_id)")
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.muted)
                    if let dt = item.received_at ?? item.created_at, !dt.isEmpty {
                        Text("· \(dt)")
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.muted)
                    }
                    Spacer()
                    OABadge(nodeText, tone: isArchived ? .ok : .accent, isCompactTag: true)
                }

                Text(item.title)
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)
                    .multilineTextAlignment(.leading)
                    .lineLimit(3)

                HStack(spacing: 6) {
                    if let creator = item.creator, !creator.isEmpty {
                        OABadge(creator, tone: .neutral, isCompactTag: true)
                    }
                    if let lvl = item.level, !lvl.isEmpty, lvl != "正常" {
                        OABadge(lvl, tone: .warn, isCompactTag: true)
                    }
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(tokens.muted)
                }

                if let unop = item.unoperators, !unop.isEmpty {
                    HStack(spacing: 5) {
                        Image(systemName: "person.crop.circle.badge.clock")
                            .font(.system(size: 11.5))
                            .foregroundStyle(tokens.accent)
                        Text("待处理：\(unop)")
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.accent)
                            .lineLimit(2)
                    }
                }
            }
        }
    }

    private func resetFilters() {
        scope = .all
        dateRange = .all
        levelFilter = ""
        keyword = ""
        workcode = ""
        showMoreFilters = false
        Task { await runSearch(page: 1, append: false) }
    }

    private func runSearch(page targetPage: Int, append: Bool) async {
        if append {
            guard !loadingMore else { return }
            loadingMore = true
        } else {
            loading = true
            errorMessage = nil
        }
        defer {
            if append { loadingMore = false } else { loading = false }
        }
        do {
            let res = try await model.api.oaSearch(
                query: keyword.trimmingCharacters(in: .whitespacesAndNewlines),
                workcode: workcode.trimmingCharacters(in: .whitespacesAndNewlines),
                scope: scope.rawValue,
                dateRange: dateRange.rawValue,
                dateFrom: nil,
                dateTo: nil,
                level: levelFilter.isEmpty ? nil : levelFilter,
                page: targetPage
            )
            page = res.page
            total = res.total
            hasMore = res.has_more
            if append {
                let seen = Set(items.map(\.request_id))
                items.append(contentsOf: res.items.filter { !seen.contains($0.request_id) })
            } else {
                items = res.items
            }
        } catch {
            if isCancellation(error) { return }
            if append {
                model.showToast("加载更多失败：\(error.localizedDescription)", tone: .bad)
            } else {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func isCancellation(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        let ns = error as NSError
        return ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled
    }
}

// MARK: - Read-Only OA Document Detail View

struct OADocumentDetailView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens

    let item: OaSearchItem

    @State private var detail: OaDocumentDetailResponse?
    @State private var loading = false
    @State private var errorMessage: String?
    @State private var readerTarget: AttachmentReaderTarget?

    var body: some View {
        ZStack {
            tokens.bg.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    headerCard

                    if loading && detail == nil {
                        OACard {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("正在直读公文原文、流转意见与附件…")
                                    .font(OATypography.small)
                                    .foregroundStyle(tokens.muted)
                            }
                        }
                    } else if let err = errorMessage, detail == nil {
                        OACard {
                            OAEmptyState(
                                title: "读取公文失败",
                                message: err,
                                systemImage: "exclamationmark.triangle",
                                actionLabel: "重试"
                            ) {
                                Task { await loadDetail() }
                            }
                        }
                    } else if let doc = detail {
                        attachmentsCard(doc)
                        opinionsCard(doc)
                        fieldsCard(doc)
                    }
                }
                .padding(16)
            }
            .refreshable {
                await Task { await loadDetail() }.value
            }
        }
        .navigationTitle("公文详情")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: item.request_id) {
            await loadDetail()
        }
        .fullScreenCover(item: $readerTarget) { target in
            AttachmentReaderSheet(
                source: .oaDoc(item.request_id),
                attachment: target.attachment,
                initialPage: target.initialPage,
                preferredMode: target.preferredMode
            )
            .environmentObject(model)
            .environment(\.oaTokens, tokens)
        }
    }

    private var headerCard: some View {
        OACard(padding: 16) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    OABadge("ID \(item.request_id)", tone: .neutral, isCompactTag: true)
                    if let wf = detail?.workflow_name ?? item.workflow_name, !wf.isEmpty {
                        Text(wf)
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.muted)
                            .lineLimit(1)
                    }
                    Spacer()
                    if let node = detail?.current_node ?? item.current_node, !node.isEmpty {
                        OABadge(node, tone: node.contains("归档") || node.contains("办结") ? .ok : .accent)
                    }
                }

                Text(detail?.title ?? item.title)
                    .font(OATypography.sectionTitle)
                    .foregroundStyle(tokens.fg)

                if let unop = item.unoperators, !unop.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "person.crop.circle.badge.clock")
                            .foregroundStyle(tokens.accent)
                        Text("当前待处理人：\(unop)")
                            .font(OATypography.small.weight(.medium))
                            .foregroundStyle(tokens.accent)
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(tokens.accentSoft)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
            }
        }
    }

    private func attachmentsCard(_ doc: OaDocumentDetailResponse) -> some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                Text("附件（\(doc.attachments.count)）")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                if doc.attachments.isEmpty {
                    Text("该公文无附件。")
                        .font(OATypography.small)
                        .foregroundStyle(tokens.muted)
                } else {
                    VStack(spacing: 8) {
                        ForEach(doc.attachments) { att in
                            Button {
                                readerTarget = AttachmentReaderTarget(attachment: att)
                            } label: {
                                HStack(alignment: .center, spacing: 12) {
                                    OABadge(
                                        AttachmentFormatHelper.label(for: att.name),
                                        tone: AttachmentFormatHelper.tone(for: att.name),
                                        isCompactTag: true
                                    )
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(att.name)
                                            .font(.system(size: 13.5, weight: .medium))
                                            .foregroundStyle(att.downloadable ? tokens.fg : tokens.muted)
                                            .multilineTextAlignment(.leading)
                                            .lineLimit(3)
                                        Text(att.downloadable ? "点击全屏阅读 · 原版版式 / 精排正文" : "该附件暂不支持下载预览")
                                            .font(OATypography.meta)
                                            .foregroundStyle(tokens.muted)
                                    }
                                    Spacer(minLength: 4)
                                    if att.downloadable {
                                        Image(systemName: "chevron.right")
                                            .font(.system(size: 12, weight: .semibold))
                                            .foregroundStyle(tokens.muted)
                                    }
                                }
                                .padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(tokens.surface2)
                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(tokens.line, lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                            .disabled(!att.downloadable)
                        }
                    }
                }
            }
        }
    }

    private func opinionsCard(_ doc: OaDocumentDetailResponse) -> some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                Text("流转签字意见（\(doc.opinions.count)）")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)

                if doc.opinions.isEmpty {
                    Text("暂无签字流转记录。")
                        .font(OATypography.small)
                        .foregroundStyle(tokens.muted)
                } else {
                    ForEach(Array(doc.opinions.enumerated()), id: \.offset) { _, op in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Text([op.user, op.department].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                                    .font(OATypography.small.weight(.semibold))
                                    .foregroundStyle(tokens.fg)
                                Spacer()
                                Text([op.node, op.operation].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.accent)
                            }
                            if let at = op.at, !at.isEmpty {
                                Text(at)
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.muted)
                            }
                            Text((op.text?.isEmpty == false) ? op.text! : "（无文字意见）")
                                .font(OATypography.small)
                                .foregroundStyle(tokens.fg2)
                                .textSelection(.enabled)
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(tokens.surface2)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                }
            }
        }
    }

    private func fieldsCard(_ doc: OaDocumentDetailResponse) -> some View {
        OACard(padding: 14) {
            VStack(alignment: .leading, spacing: 8) {
                Text("表单字段")
                    .font(OATypography.cardTitle)
                    .foregroundStyle(tokens.fg)
                ForEach(doc.fields.keys.sorted(), id: \.self) { k in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(k)
                            .font(OATypography.meta)
                            .foregroundStyle(tokens.muted)
                        Text(doc.fields[k] ?? "")
                            .font(OATypography.small)
                            .foregroundStyle(tokens.fg)
                            .textSelection(.enabled)
                    }
                    .padding(.vertical, 3)
                }
            }
        }
    }

    private func loadDetail() async {
        loading = true
        errorMessage = nil
        defer { loading = false }
        do {
            detail = try await model.api.oaDocument(item.request_id)
        } catch {
            if error is CancellationError { return }
            errorMessage = error.localizedDescription
        }
    }
}
