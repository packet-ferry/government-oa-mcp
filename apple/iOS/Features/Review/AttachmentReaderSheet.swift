import PDFKit
import SwiftUI
import UIKit

enum AttachmentReaderMode: String, CaseIterable, Hashable {
    case original = "原版版式"
    case text = "精排正文"
}

struct AttachmentReaderTarget: Identifiable, Hashable {
    let id = UUID()
    let attachment: CardAttachmentMeta
    let initialPage: Int?
    let preferredMode: AttachmentReaderMode

    init(attachment: CardAttachmentMeta, initialPage: Int? = nil, preferredMode: AttachmentReaderMode = .original) {
        self.attachment = attachment
        self.initialPage = initialPage
        self.preferredMode = preferredMode
    }
}

struct AttachmentFormatHelper {
    static func label(for filename: String) -> String {
        let ext = (filename as NSString).pathExtension.lowercased()
        switch ext {
        case "ofd": return "OFD"
        case "pdf": return "PDF"
        case "doc", "docx", "wps": return "DOC"
        case "xls", "xlsx", "et", "csv": return "XLS"
        case "png", "jpg", "jpeg", "tif", "tiff", "bmp": return "IMG"
        default: return ext.isEmpty ? "附件" : String(ext.prefix(4)).uppercased()
        }
    }

    static func tone(for filename: String) -> OABadgeTone {
        let ext = (filename as NSString).pathExtension.lowercased()
        switch ext {
        case "ofd", "pdf": return .accent
        case "xls", "xlsx", "et": return .ok
        case "doc", "docx", "wps": return .warn
        default: return .neutral
        }
    }
}

enum AttachmentReaderSource: Hashable, Sendable {
    case card(String)
    case oaDoc(String)

    var cachePrefix: String {
        switch self {
        case .card(let id): return "card-\(id)"
        case .oaDoc(let rid): return "oa-\(rid)"
        }
    }
}

struct AttachmentReaderSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens
    @Environment(\.dismiss) private var dismiss

    let source: AttachmentReaderSource
    let attachment: CardAttachmentMeta
    let initialPage: Int?

    @State private var mode: AttachmentReaderMode
    @State private var showTOC = false
    @State private var showSearchBar = false
    @State private var searchQuery = ""

    // PDF preview state
    @State private var pdfData: Data?
    @State private var pdfFileURL: URL?
    @State private var pdfLoading = false
    @State private var pdfError: String?
    @State private var currentPDFPage = 1
    @State private var totalPDFPages = 0
    @State private var requestedPDFPage: Int?
    @State private var pdfJumpNonce = 0

    // Structured text reader state
    @State private var readerResponse: AttachmentReaderResponse?
    @State private var loadedUnits: [AttachmentReaderUnit] = []
    @State private var tocItems: [AttachmentReaderTocItem] = []
    @State private var currentStartOffset = 0
    @State private var nextOffset: Int?
    @State private var textLoading = false
    @State private var loadingMore = false
    @State private var textError: String?
    @State private var scrollTargetUnitId: String?

    // Single-page evidence image fallback
    @State private var lightboxPage: Int?

    init(source: AttachmentReaderSource, attachment: CardAttachmentMeta, initialPage: Int? = nil, preferredMode: AttachmentReaderMode = .original) {
        self.source = source
        self.attachment = attachment
        self.initialPage = initialPage
        self._mode = State(initialValue: preferredMode)
        self._requestedPDFPage = State(initialValue: initialPage)
    }

    init(cardId: String, attachment: CardAttachmentMeta, initialPage: Int? = nil, preferredMode: AttachmentReaderMode = .original) {
        self.init(source: .card(cardId), attachment: attachment, initialPage: initialPage, preferredMode: preferredMode)
    }

    private var effectiveTotalPages: Int? {
        if totalPDFPages > 0 { return totalPDFPages }
        return readerResponse?.total_pages
    }

    var body: some View {
        NavigationStack {
            ZStack {
                tokens.bg.ignoresSafeArea()
                VStack(spacing: 0) {
                    fileHeaderStrip
                    if mode == .text && showSearchBar {
                        searchBarStrip
                    }
                    Divider().overlay(tokens.line)

                    Group {
                        if mode == .original {
                            originalPDFBody
                        } else {
                            structuredTextBody
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button {
                        dismiss()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "xmark")
                                .font(.system(size: 13, weight: .semibold))
                            Text("关闭")
                                .font(.system(size: 14, weight: .medium))
                        }
                    }
                }

                ToolbarItem(placement: .principal) {
                    Picker("阅读模式", selection: $mode) {
                        ForEach(AttachmentReaderMode.allCases, id: \.self) { m in
                            Text(m.rawValue).tag(m)
                        }
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 176)
                }

                ToolbarItemGroup(placement: .topBarTrailing) {
                    if mode == .text {
                        Button {
                            withAnimation(.easeInOut(duration: 0.18)) {
                                showSearchBar.toggle()
                                if !showSearchBar { searchQuery = "" }
                            }
                        } label: {
                            Image(systemName: "magnifyingglass")
                        }
                        .accessibilityLabel("搜索正文")
                    }

                    Button {
                        showTOC = true
                        if tocItems.isEmpty && !textLoading {
                            Task { await loadReaderMetadataOnly() }
                        }
                    } label: {
                        Image(systemName: "list.bullet.indent")
                    }
                    .accessibilityLabel("目录")

                    if let fileURL = pdfFileURL {
                        ShareLink(item: fileURL) {
                            Image(systemName: "square.and.arrow.up")
                        }
                        .accessibilityLabel("分享或导出 PDF")
                    }
                }
            }
            .task {
                // Load initial mode + background TOC/text so switching modes and TOC feel instant
                if mode == .original {
                    async let pdfTask: Void = loadPDFPreviewIfNeeded(autoFallbackOnError: true)
                    async let textTask: Void = loadStructuredText(offset: nil, fromPage: initialPage, append: false)
                    _ = await (pdfTask, textTask)
                } else {
                    await loadStructuredText(offset: nil, fromPage: initialPage, append: false)
                }
            }
            .onChange(of: mode) { _, next in
                if next == .original {
                    Task { await loadPDFPreviewIfNeeded(autoFallbackOnError: false) }
                } else if loadedUnits.isEmpty && !textLoading {
                    Task { await loadStructuredText(offset: nil, fromPage: currentPDFPage > 1 ? currentPDFPage : initialPage, append: false) }
                }
            }
            .sheet(isPresented: $showTOC) {
                tocDrawerSheet
                    .presentationDetents([.medium, .large])
                    .presentationDragIndicator(.visible)
            }
            .sheet(isPresented: Binding(
                get: { lightboxPage != nil },
                set: { if !$0 { lightboxPage = nil } }
            )) {
                if let page = lightboxPage {
                    EvidenceLightboxSheet(
                        source: source,
                        attachment: attachment,
                        initialPage: page,
                        maxPages: effectiveTotalPages
                    )
                    .environmentObject(model)
                    .environment(\.oaTokens, tokens)
                }
            }
        }
    }

    // MARK: - Header & Search Strips

    private var fileHeaderStrip: some View {
        HStack(alignment: .center, spacing: 8) {
            OABadge(
                AttachmentFormatHelper.label(for: attachment.name),
                tone: AttachmentFormatHelper.tone(for: attachment.name),
                isCompactTag: true
            )
            Text(attachment.name)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(tokens.fg)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            if let pages = effectiveTotalPages, pages > 0 {
                Text("\(pages) 页")
                    .font(OATypography.meta)
                    .foregroundStyle(tokens.muted)
                    .fixedSize()
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(tokens.surface)
    }

    private var searchBarStrip: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 13))
                .foregroundStyle(tokens.muted)
            TextField("搜索已加载正文中的关键词…", text: $searchQuery)
                .font(OATypography.small)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            if !searchQuery.isEmpty {
                Button {
                    searchQuery = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(tokens.muted)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(tokens.surface2)
    }

    // MARK: - Mode 1: Original PDF Preview

    private var originalPDFBody: some View {
        ZStack(alignment: .bottom) {
            if pdfLoading {
                VStack(spacing: 12) {
                    ProgressView()
                        .scaleEffect(1.1)
                    Text("正在生成原版版式预览…")
                        .font(OATypography.small)
                        .foregroundStyle(tokens.muted)
                    Text("首次打开 OFD / Office 文档需 2–5 秒转换，后续将自动秒开")
                        .font(OATypography.meta)
                        .foregroundStyle(tokens.muted)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 28)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let data = pdfData {
                PDFKitRepresentableView(
                    data: data,
                    backgroundColor: UIColor(tokens.bg),
                    requestedPage: requestedPDFPage,
                    jumpNonce: pdfJumpNonce,
                    currentPage: $currentPDFPage,
                    totalPages: $totalPDFPages
                )
                .ignoresSafeArea(edges: .bottom)

                if totalPDFPages > 0 {
                    floatingPDFControls
                        .padding(.bottom, 14)
                }
            } else {
                VStack(spacing: 12) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.system(size: 36))
                        .foregroundStyle(tokens.muted)
                    Text(pdfError ?? "暂不支持该附件的原版 PDF 预览")
                        .font(OATypography.small)
                        .foregroundStyle(tokens.muted)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 28)
                    HStack(spacing: 10) {
                        Button("切换到精排正文") {
                            mode = .text
                        }
                        .buttonStyle(OAPrimaryButtonStyle(compact: true))
                        Button("重试") {
                            Task { await loadPDFPreviewIfNeeded(autoFallbackOnError: false, force: true) }
                        }
                        .buttonStyle(OAGhostButtonStyle(compact: true))
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    private var floatingPDFControls: some View {
        HStack(spacing: 12) {
            Button {
                jumpPDF(to: max(1, currentPDFPage - 1))
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 13, weight: .semibold))
            }
            .disabled(currentPDFPage <= 1)

            Text("第 \(currentPDFPage) / \(totalPDFPages) 页")
                .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(tokens.fg)

            Button {
                jumpPDF(to: min(totalPDFPages, currentPDFPage + 1))
            } label: {
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
            }
            .disabled(currentPDFPage >= totalPDFPages)

            Divider()
                .frame(height: 14)
                .overlay(tokens.line)

            Button {
                showTOC = true
            } label: {
                Text("目录")
                    .font(.system(size: 12.5, weight: .medium))
            }
        }
        .foregroundStyle(tokens.accent)
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(.ultraThinMaterial, in: Capsule())
        .overlay(Capsule().stroke(tokens.line, lineWidth: 1))
        .shadow(color: Color.black.opacity(0.12), radius: 8, y: 3)
    }

    // MARK: - Mode 2: Structured Text Reader

    private var filteredUnits: [AttachmentReaderUnit] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return loadedUnits }
        return loadedUnits.filter { $0.text.localizedCaseInsensitiveContains(q) }
    }

    private var structuredTextBody: some View {
        Group {
            if textLoading && loadedUnits.isEmpty {
                VStack(spacing: 12) {
                    ProgressView()
                    Text("正在排版附件正文…")
                        .font(OATypography.small)
                        .foregroundStyle(tokens.muted)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let err = textError, loadedUnits.isEmpty {
                VStack(spacing: 12) {
                    Text(err)
                        .font(OATypography.small)
                        .foregroundStyle(tokens.bad)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                    Button("重新加载") {
                        Task { await loadStructuredText(offset: nil, fromPage: initialPage, append: false) }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            if let pdfErr = pdfError, !pdfErr.isEmpty {
                                HStack(spacing: 8) {
                                    Image(systemName: "info.circle")
                                        .foregroundStyle(tokens.warn)
                                    Text("原版版式暂不可用（\(pdfErr)），已自动切换至精排正文。")
                                        .font(OATypography.meta)
                                        .foregroundStyle(tokens.fg2)
                                }
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(tokens.warnSoft)
                                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                            }

                            if currentStartOffset > 0 {
                                Button {
                                    let prevStart = max(0, currentStartOffset - 10)
                                    Task { await loadStructuredText(offset: prevStart, fromPage: nil, append: false) }
                                } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: "arrow.up.circle")
                                        Text("查看前面页面（当前从第 \(currentStartOffset + 1) 单元起）")
                                    }
                                    .font(OATypography.small)
                                    .frame(maxWidth: .infinity)
                                }
                                .buttonStyle(OAGhostButtonStyle(compact: true))
                            }

                            if filteredUnits.isEmpty && !searchQuery.isEmpty {
                                VStack(spacing: 8) {
                                    Text("当前已加载的 \(loadedUnits.count) 个页面中未找到“\(searchQuery)”")
                                        .font(OATypography.small)
                                        .foregroundStyle(tokens.muted)
                                    if let next = nextOffset {
                                        Button("继续加载后续页面并搜索") {
                                            Task { await loadStructuredText(offset: next, fromPage: nil, append: true) }
                                        }
                                        .buttonStyle(OAGhostButtonStyle(compact: true))
                                    }
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 28)
                            } else {
                                ForEach(filteredUnits) { unit in
                                    readerUnitCard(unit)
                                        .id(unit.id)
                                }
                            }

                            if let next = nextOffset {
                                HStack {
                                    Spacer()
                                    if loadingMore {
                                        ProgressView("正在加载更多…")
                                            .font(OATypography.meta)
                                    } else {
                                        Button("加载后续内容（剩余 \(max(0, (readerResponse?.total_units ?? 0) - next)) 项）") {
                                            Task { await loadStructuredText(offset: next, fromPage: nil, append: true) }
                                        }
                                        .buttonStyle(OAGhostButtonStyle(compact: true))
                                    }
                                    Spacer()
                                }
                                .padding(.vertical, 10)
                                .onAppear {
                                    if !loadingMore && searchQuery.isEmpty {
                                        Task { await loadStructuredText(offset: next, fromPage: nil, append: true) }
                                    }
                                }
                            } else if !loadedUnits.isEmpty {
                                Text("— 已显示全部内容 —")
                                    .font(OATypography.meta)
                                    .foregroundStyle(tokens.muted)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 12)
                            }
                        }
                        .padding(14)
                    }
                    .onChange(of: scrollTargetUnitId) { _, target in
                        guard let target else { return }
                        withAnimation(.easeInOut(duration: 0.2)) {
                            proxy.scrollTo(target, anchor: .top)
                        }
                        scrollTargetUnitId = nil
                    }
                }
            }
        }
    }

    private func readerUnitCard(_ unit: AttachmentReaderUnit) -> some View {
        let blocks = StructuredTextParser.parse(unit.text)
        let title = unit.page.map { "第 \($0) 页" } ?? (unit.kind == "sheet_rows" ? "工作表" : "正文片段")
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text(title)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(tokens.accent)
                if !unit.needs_review.isEmpty {
                    OABadge("建议对照原版", tone: .warn, isCompactTag: true)
                }
                Spacer()
                if let page = unit.page {
                    Button {
                        if pdfData != nil {
                            mode = .original
                            jumpPDF(to: page)
                        } else {
                            lightboxPage = page
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "doc.viewfinder")
                                .font(.system(size: 11.5))
                            Text(pdfData != nil ? "看原版" : "看原图")
                                .font(.system(size: 12, weight: .medium))
                        }
                        .foregroundStyle(tokens.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(tokens.accentSoft)
                        .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }

            if blocks.isEmpty {
                Text("（本页无提取文字，可点击右上角查看原版/原图）")
                    .font(OATypography.small)
                    .foregroundStyle(tokens.muted)
            } else {
                ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                    switch block {
                    case .caption(let cap):
                        Text(cap)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(tokens.muted)
                            .padding(.top, 2)
                    case .paragraph(let text):
                        highlightedText(text, query: searchQuery)
                            .font(.system(size: 15))
                            .lineSpacing(5)
                            .foregroundStyle(tokens.fg)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    case .table(let rows):
                        structuredTableView(rows: rows)
                    }
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tokens.surface)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(tokens.line, lineWidth: 1))
    }

    private func structuredTableView(rows: [[String]]) -> some View {
        let colCount = rows.map(\.count).max() ?? 0
        return ScrollView(.horizontal, showsIndicators: true) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(0..<colCount, id: \.self) { cIdx in
                            let cell = cIdx < row.count ? row[cIdx] : ""
                            highlightedText(cell, query: searchQuery)
                                .font(.system(size: 12.5, weight: rIdx == 0 ? .semibold : .regular))
                                .foregroundStyle(rIdx == 0 ? tokens.fg : tokens.fg2)
                                .frame(minWidth: 78, maxWidth: 180, alignment: .leading)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 6)
                                .overlay(alignment: .trailing) {
                                    if cIdx < colCount - 1 {
                                        Rectangle()
                                            .fill(tokens.line)
                                            .frame(width: 0.5)
                                    }
                                }
                        }
                    }
                    .background(rIdx == 0 ? tokens.surface2 : (rIdx % 2 == 1 ? tokens.surface : tokens.bg.opacity(0.45)))
                    .overlay(alignment: .bottom) {
                        if rIdx < rows.count - 1 {
                            Rectangle()
                                .fill(tokens.line)
                                .frame(height: 0.5)
                        }
                    }
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(tokens.line, lineWidth: 1))
        }
    }

    private func highlightedText(_ source: String, query: String) -> Text {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return Text(source) }
        var attributed = AttributedString(source)
        var searchStart = attributed.startIndex
        while searchStart < attributed.endIndex,
              let range = attributed[searchStart..<attributed.endIndex].range(of: q, options: .caseInsensitive) {
            attributed[range].backgroundColor = tokens.warnSoft
            attributed[range].foregroundColor = tokens.warn
            searchStart = range.upperBound
        }
        return Text(attributed)
    }

    // MARK: - TOC Drawer Sheet

    private var tocDrawerSheet: some View {
        NavigationStack {
            List {
                if tocItems.isEmpty {
                    if textLoading {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("正在加载目录…")
                                .font(OATypography.small)
                                .foregroundStyle(tokens.muted)
                        }
                    } else {
                        Text("暂无目录信息")
                            .font(OATypography.small)
                            .foregroundStyle(tokens.muted)
                    }
                } else {
                    ForEach(tocItems) { item in
                        Button {
                            showTOC = false
                            jumpToTOCItem(item)
                        } label: {
                            HStack(spacing: 10) {
                                Text(item.label)
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(tokens.accent)
                                    .frame(width: 58, alignment: .leading)
                                Text(item.title)
                                    .font(OATypography.small)
                                    .foregroundStyle(tokens.fg)
                                    .lineLimit(2)
                                Spacer()
                                if item.has_table {
                                    OABadge("表", tone: .ok, isCompactTag: true)
                                }
                                if item.needs_review {
                                    Circle()
                                        .fill(tokens.warn)
                                        .frame(width: 7, height: 7)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }
            }
            .listStyle(.plain)
            .navigationTitle("文档目录（\(tocItems.count)）")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { showTOC = false }
                }
            }
        }
    }

    // MARK: - Loading & Navigation Actions

    private func cacheFileURL() -> URL {
        let safePrefix = source.cachePrefix.replacingOccurrences(of: "[^a-zA-Z0-9_-]", with: "_", options: .regularExpression)
        let safeAtt = attachment.attachment_id.replacingOccurrences(of: "[^a-zA-Z0-9_-]", with: "_", options: .regularExpression)
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("oa-preview", isDirectory: true)
            .appendingPathComponent("\(safePrefix)-\(safeAtt)", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let baseName = (attachment.name as NSString).deletingPathExtension
            .replacingOccurrences(of: "[/\\\\:*?\"<>|]", with: "_", options: .regularExpression)
        let finalName = (baseName.isEmpty ? "附件预览" : baseName) + ".pdf"
        return dir.appendingPathComponent(finalName)
    }

    private func loadPDFPreviewIfNeeded(autoFallbackOnError: Bool, force: Bool = false) async {
        if !force && pdfData != nil { return }
        let fileURL = cacheFileURL()
        if !force, let cached = try? Data(contentsOf: fileURL), cached.count > 100 {
            pdfData = cached
            pdfFileURL = fileURL
            pdfError = nil
            if let initialPage, initialPage > 1 {
                jumpPDF(to: initialPage)
            }
            return
        }

        pdfLoading = true
        pdfError = nil
        defer { pdfLoading = false }
        do {
            let data: Data
            switch source {
            case .card(let cardId):
                data = try await model.api.cardAttachmentPreviewPDF(cardId, attachmentId: attachment.attachment_id)
            case .oaDoc(let requestId):
                data = try await model.api.oaAttachmentPreviewPDF(requestId, attachmentId: attachment.attachment_id)
            }
            guard data.count > 50, PDFDocument(data: data) != nil else {
                throw NSError(domain: "AttachmentReader", code: 1, userInfo: [NSLocalizedDescriptionKey: "返回的预览文件格式无效"])
            }
            try? data.write(to: fileURL, options: .atomic)
            pdfData = data
            pdfFileURL = fileURL
            if let initialPage, initialPage > 1 {
                jumpPDF(to: initialPage)
            }
        } catch {
            pdfError = error.localizedDescription
            if autoFallbackOnError {
                mode = .text
            }
        }
    }

    private func loadReaderMetadataOnly() async {
        await loadStructuredText(offset: nil, fromPage: initialPage, append: false)
    }

    private func loadStructuredText(offset: Int?, fromPage: Int?, append: Bool) async {
        if append {
            guard !loadingMore else { return }
            loadingMore = true
        } else {
            textLoading = true
            textError = nil
        }
        defer {
            if append { loadingMore = false } else { textLoading = false }
        }
        do {
            let res: AttachmentReaderResponse
            switch source {
            case .card(let cardId):
                res = try await model.api.cardAttachmentReader(
                    cardId,
                    attachmentId: attachment.attachment_id,
                    offset: offset,
                    limit: 10,
                    fromPage: fromPage
                )
            case .oaDoc(let requestId):
                res = try await model.api.oaAttachmentReader(
                    requestId,
                    attachmentId: attachment.attachment_id,
                    offset: offset,
                    limit: 10,
                    fromPage: fromPage
                )
            }
            readerResponse = res
            tocItems = res.toc
            nextOffset = res.next_offset
            if append {
                let existingIds = Set(loadedUnits.map(\.id))
                let fresh = res.units.filter { !existingIds.contains($0.id) }
                loadedUnits.append(contentsOf: fresh)
            } else {
                currentStartOffset = res.offset
                loadedUnits = res.units
                if let first = res.units.first {
                    scrollTargetUnitId = first.id
                }
            }
        } catch {
            if !append {
                textError = "加载精排正文失败：\(error.localizedDescription)"
            } else {
                model.showToast("加载更多失败：\(error.localizedDescription)", tone: .bad)
            }
        }
    }

    private func jumpPDF(to page: Int) {
        requestedPDFPage = page
        pdfJumpNonce &+= 1
    }

    private func jumpToTOCItem(_ item: AttachmentReaderTocItem) {
        if mode == .original {
            if let p = item.page {
                jumpPDF(to: p)
            } else {
                mode = .text
                Task { await loadStructuredText(offset: item.offset, fromPage: nil, append: false) }
            }
        } else {
            if loadedUnits.contains(where: { $0.id == item.unit_id }) {
                scrollTargetUnitId = item.unit_id
            } else {
                Task { await loadStructuredText(offset: item.offset, fromPage: nil, append: false) }
            }
        }
    }
}

// MARK: - Native PDFKit Wrapper

private struct PDFKitRepresentableView: UIViewRepresentable {
    let data: Data
    let backgroundColor: UIColor
    let requestedPage: Int?
    let jumpNonce: Int
    @Binding var currentPage: Int
    @Binding var totalPages: Int

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> PDFView {
        let pdfView = PDFView()
        pdfView.autoScales = true
        pdfView.displayMode = .singlePageContinuous
        pdfView.displayDirection = .vertical
        pdfView.displaysPageBreaks = true
        pdfView.pageBreakMargins = UIEdgeInsets(top: 8, left: 8, bottom: 8, right: 8)
        pdfView.backgroundColor = backgroundColor

        if let document = PDFDocument(data: data) {
            pdfView.document = document
            context.coordinator.loadedByteCount = data.count
            let count = document.pageCount
            DispatchQueue.main.async {
                totalPages = count
                if let target = requestedPage, target >= 1, target <= count, let page = document.page(at: target - 1) {
                    pdfView.go(to: page)
                    currentPage = target
                } else {
                    currentPage = count > 0 ? 1 : 0
                }
            }
        }
        context.coordinator.observe(pdfView: pdfView)
        return pdfView
    }

    func updateUIView(_ pdfView: PDFView, context: Context) {
        pdfView.backgroundColor = backgroundColor
        context.coordinator.parent = self
        if context.coordinator.loadedByteCount != data.count, let document = PDFDocument(data: data) {
            pdfView.document = document
            context.coordinator.loadedByteCount = data.count
            let count = document.pageCount
            DispatchQueue.main.async {
                totalPages = count
            }
        }
        if context.coordinator.lastJumpNonce != jumpNonce {
            context.coordinator.lastJumpNonce = jumpNonce
            if let target = requestedPage, let doc = pdfView.document, target >= 1, target <= doc.pageCount, let page = doc.page(at: target - 1) {
                pdfView.go(to: page)
                DispatchQueue.main.async {
                    currentPage = target
                }
            }
        }
    }

    final class Coordinator: NSObject {
        var parent: PDFKitRepresentableView
        var loadedByteCount = 0
        var lastJumpNonce = -1
        private var observer: NSObjectProtocol?

        init(parent: PDFKitRepresentableView) {
            self.parent = parent
        }

        func observe(pdfView: PDFView) {
            observer = NotificationCenter.default.addObserver(
                forName: .PDFViewPageChanged,
                object: pdfView,
                queue: .main
            ) { [weak self, weak pdfView] _ in
                MainActor.assumeIsolated {
                    guard let self, let pdfView, let doc = pdfView.document, let page = pdfView.currentPage else { return }
                    let idx = doc.index(for: page)
                    if idx != NSNotFound {
                        self.parent.currentPage = idx + 1
                    }
                    self.parent.totalPages = doc.pageCount
                }
            }
        }

        deinit {
            if let observer {
                NotificationCenter.default.removeObserver(observer)
            }
        }
    }
}

// MARK: - Structured Text & Table Parser

private enum ParsedReaderBlock {
    case caption(String)
    case paragraph(String)
    case table([[String]])
}

private enum StructuredTextParser {
    static func parse(_ raw: String) -> [ParsedReaderBlock] {
        let lines = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")

        var blocks: [ParsedReaderBlock] = []
        var paragraphBuffer: [String] = []
        var tableBuffer: [[String]] = []

        func flushParagraph() {
            let joined = paragraphBuffer.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !joined.isEmpty {
                blocks.append(.paragraph(joined))
            }
            paragraphBuffer.removeAll()
        }

        func flushTable() {
            if !tableBuffer.isEmpty {
                blocks.append(.table(tableBuffer))
                tableBuffer.removeAll()
            }
        }

        for rawLine in lines {
            let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                flushTable()
                flushParagraph()
                continue
            }

            // Convert internal extractor markers like "[表格1: 5列, 按表格线重建]" into clean captions
            if trimmed.hasPrefix("[表格") || trimmed.hasPrefix("[工作表") {
                flushTable()
                flushParagraph()
                if let colonRange = trimmed.range(of: ":") ?? trimmed.range(of: "：") {
                    let prefix = trimmed[trimmed.index(after: trimmed.startIndex)..<colonRange.lowerBound]
                    blocks.append(.caption(String(prefix)))
                }
                continue
            }
            if trimmed.hasPrefix("列:") || trimmed.hasPrefix("列：") {
                // Header columns line from table extractor -> feed as table header row
                flushParagraph()
                let rest = trimmed.dropFirst(2).trimmingCharacters(in: .whitespaces)
                let cells = rest.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
                if cells.count >= 2 {
                    tableBuffer.append(cells)
                }
                continue
            }

            if let rowCells = parseTableRow(trimmed) {
                flushParagraph()
                tableBuffer.append(rowCells)
            } else {
                flushTable()
                paragraphBuffer.append(trimmed)
            }
        }

        flushTable()
        flushParagraph()
        return blocks
    }

    private static func parseTableRow(_ line: String) -> [String]? {
        var content = line
        // Strip leading "R12:" or "R12.1:" emitted by table/sheet extractor
        if let range = content.range(of: #"^R\d+(?:\.\d+)?:\s*"#, options: .regularExpression) {
            content.removeSubrange(range)
        }
        guard content.contains("|") else { return nil }
        let cells = content.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
        guard cells.count >= 2 else { return nil }
        return cells
    }
}
