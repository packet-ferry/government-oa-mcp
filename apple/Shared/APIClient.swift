// 接口客户端：每个请求用设备请求密钥签名（方法、路径、时间戳、随机数、正文哈希），经 Tailscale 访问 Mac 上的服务。
// 所有 /api/v1/* 写操作严格使用 POST（绝不使用 PUT/PATCH）。
import CryptoKit
import Foundation
import Security

enum APIError: LocalizedError, Sendable {
    case notPaired
    case server(code: String, message: String, status: Int, retryable: Bool = false, needsUserAction: Bool = false)
    case network(String)

    var errorDescription: String? {
        switch self {
        case .notPaired:
            return "尚未配对，请在设置中扫码配对"
        case .server(_, let m, _, _, _):
            return m
        case .network(let m):
            return m.contains("连接异常")
                ? "无法连接到工作台（请确认已连上 Tailscale、Mac 已开机）：\(m)"
                : "连接异常：无法连接到工作台（请确认已连上 Tailscale、Mac 已开机）：\(m)"
        }
    }

    var errorCode: String? {
        if case .server(let c, _, _, _, _) = self { return c }
        return nil
    }

    var retryable: Bool {
        if case .server(_, _, _, let r, _) = self { return r }
        return false
    }

    var needsUserAction: Bool {
        if case .server(_, _, _, _, let n) = self { return n }
        return false
    }

    var isLoginRequired: Bool { errorCode == "LOGIN_REQUIRED" }
}

protocol APIClientProtocol: Sendable {
    var pairing: Pairing? { get }
    var isPaired: Bool { get }

    func register(payload: PairingPayload, name: String) async throws
    func unpair()

    func get<T: Decodable & Sendable>(_ path: String) async throws -> T
    func getData(_ path: String, timeout: TimeInterval) async throws -> Data
    func postJSON<B: Encodable & Sendable, T: Decodable & Sendable>(_ path: String, body: B, timeout: TimeInterval) async throws -> T
    func events() throws -> AsyncThrowingStream<ServerEvent, Error>

    // Core / Auth / Status
    func me() async throws -> MeInfo
    func status() async throws -> OAConnectionStatus
    func summary() async throws -> SummaryInfo
    func login(_ step: String, otp: String?) async throws -> LoginResponse
    func setPushToken(_ token: String, env: String) async throws

    // R1 Reminders
    func reminders() async throws -> Reminders
    func assistantReminders() async throws -> AssistantRemindersResponse
    func ackAssistantReminder(_ eventId: String) async throws -> OkResult

    // R2 Review Workbench
    func batches() async throws -> BatchList
    func batch(_ id: String) async throws -> BatchDetail
    func startBatch(limit: Int, skip: [String]) async throws -> BatchStarted
    func cancelBatch(_ batchId: String) async throws -> OkResult
    func retry(_ batchId: String) async throws -> RetryCount
    func saveOpinion(_ cardId: String, _ text: String) async throws -> CardRow
    func ask(_ cardId: String, _ q: String) async throws -> AskAnswer
    func cardMessages(_ cardId: String) async throws -> CardMessagesResponse
    func cardDocument(_ cardId: String) async throws -> CardDocumentResponse
    func cardAttachment(_ cardId: String, attachmentId: String, pages: String?, cursor: String?) async throws -> CardAttachmentSlice
    func cardAttachmentReader(_ cardId: String, attachmentId: String, offset: Int?, limit: Int?, fromPage: Int?) async throws -> AttachmentReaderResponse
    func cardAttachmentPreviewPDF(_ cardId: String, attachmentId: String) async throws -> Data
    func cardEvidenceImage(_ cardId: String, attachmentId: String, unit: String) async throws -> Data
    func oaSearch(query: String, workcode: String?, scope: String, dateRange: String, dateFrom: String?, dateTo: String?, level: String?, page: Int) async throws -> OaSearchResponse
    func oaDocument(_ requestId: String) async throws -> OaDocumentDetailResponse
    func oaAttachmentReader(_ requestId: String, attachmentId: String, offset: Int?, limit: Int?, fromPage: Int?) async throws -> AttachmentReaderResponse
    func oaAttachmentPreviewPDF(_ requestId: String, attachmentId: String) async throws -> Data
    func oaEvidenceImage(_ requestId: String, attachmentId: String, unit: String) async throws -> Data
    func updateArchive(_ cardId: String, archive: Archive, excluded: Bool) async throws -> CardRow
    func commitArchive(_ cardId: String) async throws -> CardRow
    func recheck(_ cardId: String) async throws -> CardRow
    func entityHistory(names: [String], excludeRequestId: String?) async throws -> EntityHistoryResponse
    func approve(cardIds: [String], reason: @Sendable (ApproveChallenge) -> String) async throws -> (ConfirmResult?, [ApproveChallenge.Rejected])

    // R3 Materials, Audio, Releases & Knowledge Base
    func assistantContents() async throws -> AssistantDraftIndex
    func assistantVersion(_ versionId: String) async throws -> AssistantVersion
    func assistantDraft(_ draftId: String) async throws -> AssistantDraftDetail
    func editAssistantDraft(draftId: String, hash: String, draft: DraftContentPayload) async throws -> AssistantHash
    func confirmAssistantDraft(draftId: String, hash: String) async throws -> AssistantConfirmation
    func assistantRelease(_ releaseId: String) async throws -> AssistantReleaseDetail
    func transcribeLocalAudio(base64Audio: String, format: String, name: String?) async throws -> LocalAudioTranscribeResult
    func saveLocalAudio(saveId: String) async throws -> AudioSaveResult
    func importFeishuMinutes(url: String) async throws -> FeishuImportResult
    func scanAudioInbox(inboxId: String) async throws -> JobEnqueuedResult
    func transcribeGeminiAudio(base64Audio: String, format: String, startSegment: Int) async throws -> GeminiAudioResult
    func analyzeRecording(versionId: String) async throws -> RecordingAnalysisResult
    func stageRecordingTasks(versionId: String, tasks: [RecordingSuggestedTask]) async throws -> OkResult
    func proposeRelease(versionId: String) async throws -> JobEnqueuedResult
    func prepareRelease(versionId: String, payload: ReleasePayload) async throws -> PreparedReleaseResult
    func prepareTranscriptRelease(versionId: String, metadata: TranscriptPublicationMetadata) async throws -> PreparedReleaseResult
    func extractOaCard(cardId: String) async throws -> ExtractedOaCardBundle
    func prepareOaCardRelease(cardId: String, versionId: String?, payload: ReleasePayload) async throws -> PreparedReleaseResult
    func approveRelease(releaseId: String, hash: String) async throws -> ApproveReleaseResult
    func syncStatus(jobId: String) async throws -> SyncStatusResult
    func jobResult(jobId: String) async throws -> JobResultResponse
    func assistantVolumes() async throws -> CloudVolumesResponse
    func kbList(status: String, domain: String?) async throws -> KbListResponse
    func kbSearch(query: String, includeInactive: Bool) async throws -> KbSearchResponse
    func kbRead(docId: String, from: Int) async throws -> KbReadResponse
    func kbUpdateStatus(docId: String, status: String) async throws -> KbDoc
    func kbRefill(docId: String) async throws -> KbDoc
    func kbAsk(question: String) async throws -> KbAnswer
    func kbExportMarkdown() async throws -> Data
    func kbExportJson() async throws -> Data

    // Smart Notebook (Open Notebook)
    func kbNotebookStatus() async throws -> NotebookStatusResponse
    func kbNotebooks() async throws -> NotebookListResponse
    func kbCreateNotebook(name: String, description: String) async throws -> NotebookSingleResponse
    func kbSources(notebookId: String?) async throws -> NotebookSourceListResponse
    func kbSourceDetail(_ sourceId: String) async throws -> NotebookSourceDetail
    func kbAddTextSource(notebookId: String, title: String, content: String) async throws -> NotebookSourceSingleResponse
    func kbAddUrlSource(notebookId: String, url: String, title: String?) async throws -> NotebookSourceSingleResponse
    func kbAddFileSource(notebookId: String, filename: String, mimeType: String, data: Data, title: String?) async throws -> NotebookSourceSingleResponse
    func kbUnlinkSource(notebookId: String, sourceId: String) async throws -> OkResult
    func kbSessions(notebookId: String) async throws -> KBSessionListResponse
    func kbSessionDetail(_ sessionId: String) async throws -> KBChatSession
    func kbDeleteSession(_ sessionId: String) async throws -> OkResult
    func kbChatStream(_ req: NotebookAskRequest, onDelta: @escaping @Sendable (String) -> Void) async throws -> NotebookAskResult
    func kbNotes(notebookId: String?) async throws -> KBNoteListResponse
    func kbCreateNote(notebookId: String, title: String, content: String, noteType: String) async throws -> KBNoteSingleResponse
    func kbUpdateNote(noteId: String, title: String?, content: String?) async throws -> KBNoteSingleResponse
    func kbDeleteNote(noteId: String) async throws -> OkResult
    func kbPromoteNote(noteId: String, notebookId: String) async throws -> NotebookSourceSingleResponse
    func kbPodcasts() async throws -> KBPodcastListResponse
    func kbGeneratePodcast(notebookId: String?, sourceIds: [String]?, episodeName: String, instructions: String?) async throws -> KBPodcastSingleResponse
    func kbPodcastAudioData(episodeId: String) async throws -> Data
    func kbCreateTaskFromAnswer(_ req: KBToTaskRequest) async throws -> KBToTaskResponse
    func kbMigrateToNotebook() async throws -> KBMigrationReport

    // R4 Tasks, Meetings, Weekly, Usage, Settings, Devices & Google Setup
    func tasks(status: String) async throws -> TaskList
    func tasks(status: String, direction: String?, unit: String?) async throws -> TaskList
    @discardableResult func updateTask(_ id: String, progress: String?, status: String?) async throws -> TaskUpdateResponse
    @discardableResult func updateTaskItem(_ id: String, status: String?, deadline: PatchValue<String>, progress: String?, item: String?, units: [String]?) async throws -> TaskUpdateResponse
    func meetings() async throws -> MeetingListResponse
    func weekly(week: String?) async throws -> WeeklyData
    func weeklyMarkdown(week: String?) async throws -> Data
    func summarizeWeekly(week: String?) async throws -> WeeklyData
    func usage(days: Int) async throws -> UsageStatsResponse
    func calendarIcs() async throws -> Data
    func summarizeStyle() async throws -> StyleSummaryResult
    func settings() async throws -> SettingsViewResponse
    func updateSettings(_ patch: SettingsPatch) async throws -> SettingsViewResponse
    func setApiKey(env: String, key: String) async throws -> SettingsViewResponse
    func testSettings() async throws -> SettingsTestResult
    func devices() async throws -> DeviceListResponse
    func createPairing() async throws -> DevicePairingResponse
    func revokeDevice(_ deviceId: String) async throws -> OkResult
    func testPush() async throws -> TestPushResponse
    func googleDocsSetupStatus() async throws -> GoogleSetupStatus
    func googleTasksSetupStatus() async throws -> GoogleSetupStatus
}

final class APIClient: APIClientProtocol, @unchecked Sendable {
    static let shared = APIClient()

    static func defaultSessionConfiguration() -> URLSessionConfiguration {
        let c = URLSessionConfiguration.ephemeral
        c.urlCache = nil
        c.timeoutIntervalForRequest = 60
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        return c
    }

    private let session: URLSession
    private let userDefaults: UserDefaults
    private let cache: ProtectedCacheStore
    private let deviceKeys: any DeviceKeysProviding
    private let biometricAuth: any BiometricAuthProviding
    private let pairingLock = NSLock()
    private let pairingKey = "pairing"

    init(
        sessionConfiguration: URLSessionConfiguration = APIClient.defaultSessionConfiguration(),
        userDefaults: UserDefaults = .standard,
        cache: ProtectedCacheStore = .shared,
        deviceKeys: any DeviceKeysProviding = LiveDeviceKeysProvider(),
        biometricAuth: any BiometricAuthProviding = LAContextBiometricAuthProvider()
    ) {
        self.session = URLSession(configuration: sessionConfiguration)
        self.userDefaults = userDefaults
        self.cache = cache
        self.deviceKeys = deviceKeys
        self.biometricAuth = biometricAuth
    }

    var pairing: Pairing? {
        get {
            pairingLock.lock()
            defer { pairingLock.unlock() }
            return userDefaults.data(forKey: pairingKey).flatMap { try? JSONDecoder().decode(Pairing.self, from: $0) }
        }
        set {
            pairingLock.lock()
            defer { pairingLock.unlock() }
            userDefaults.set(newValue.flatMap { try? JSONEncoder().encode($0) }, forKey: pairingKey)
        }
    }

    var isPaired: Bool { pairing != nil && deviceKeys.exists }

    // MARK: - 配对

    func register(payload: PairingPayload, name: String) async throws {
        let cleanBase = Self.normalizeBaseURL(payload.url)
        guard let url = URL(string: cleanBase + "/api/v1/devices/register") else {
            throw APIError.network("配对地址无效")
        }
        let keys = try deviceKeys.generate()
        #if os(iOS)
        let platform = "ios"
        #else
        let platform = "macos"
        #endif
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "code": payload.code,
            "name": name,
            "platform": platform,
            "request_key": keys.request,
            "approval_key": keys.approval,
        ])
        let r: RegisterResult = try await perform(req)
        pairing = Pairing(baseURL: cleanBase, deviceId: r.device_id, user: r.user)
    }

    func unpair() {
        pairing = nil
        cache.clear()
        deviceKeys.delete()
    }

    // MARK: - 签名请求

    private static func normalizeBaseURL(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while s.hasSuffix("/") { s.removeLast() }
        return s
    }

    private func buildPath(_ base: String, query: [(String, String?)]) -> String {
        let items = query.compactMap { k, v in v.map { URLQueryItem(name: k, value: $0) } }
        guard !items.isEmpty else { return base }
        var comps = URLComponents()
        comps.path = base
        comps.queryItems = items
        comps.percentEncodedQuery = comps.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return comps.string ?? base
    }

    private func signedRequest(_ path: String, rawBody: Data? = nil, timeout: TimeInterval = 60) throws -> URLRequest {
        guard let p = pairing else { throw APIError.notPaired }
        let normalizedBase = Self.normalizeBaseURL(p.baseURL)
        guard let url = URL(string: normalizedBase + path) else { throw APIError.notPaired }
        let bodyData = rawBody ?? Data()
        let method = rawBody == nil ? "GET" : "POST"
        let ts = String(Int(Date().timeIntervalSince1970 * 1000))
        var nb = [UInt8](repeating: 0, count: 18)
        _ = SecRandomCopyBytes(kSecRandomDefault, nb.count, &nb)
        let nonce = Data(nb).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let pathWithQuery = url.path + (url.query.map { "?\($0)" } ?? "")
        let hash = SHA256.hash(data: bodyData).map { String(format: "%02x", $0) }.joined()
        let message = [method, pathWithQuery, ts, nonce, hash].joined(separator: "\n")
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue(p.deviceId, forHTTPHeaderField: "X-OA-Device")
        req.setValue(ts, forHTTPHeaderField: "X-OA-Timestamp")
        req.setValue(nonce, forHTTPHeaderField: "X-OA-Nonce")
        req.setValue(try deviceKeys.signRequest(Data(message.utf8)), forHTTPHeaderField: "X-OA-Signature")
        if rawBody != nil {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = bodyData
        }
        return req
    }

    private func performRaw(_ req: URLRequest) async throws -> Data {
        let data: Data
        let resp: URLResponse
        do {
            (data, resp) = try await session.data(for: req)
        } catch is CancellationError {
            throw CancellationError()
        } catch let urlErr as URLError where urlErr.code == .cancelled {
            throw CancellationError()
        } catch {
            throw APIError.network(error.localizedDescription)
        }
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            if status == 403 { cache.clear() }
            if let envelope = try? JSONDecoder().decode(APIErrorEnvelope.self, from: data) {
                throw APIError.server(
                    code: envelope.error.code,
                    message: envelope.error.message,
                    status: status,
                    retryable: envelope.error.retryable ?? false,
                    needsUserAction: envelope.error.needs_user_action ?? false
                )
            }
            let snippet = String(data: data, encoding: .utf8).map { String($0.prefix(200)) } ?? "请求失败（\(status)）"
            throw APIError.server(code: "HTTP_\(status)", message: snippet, status: status)
        }
        return data
    }

    private func perform<T: Decodable>(_ req: URLRequest) async throws -> T {
        let data = try await performRaw(req)
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw APIError.network("返回格式无法解析：\(error.localizedDescription)")
        }
    }

    // MARK: - 通用请求

    func get<T: Decodable & Sendable>(_ path: String) async throws -> T {
        try await perform(try signedRequest("/api/v1" + path))
    }

    func getData(_ path: String, timeout: TimeInterval = 60) async throws -> Data {
        try await performRaw(try signedRequest("/api/v1" + path, timeout: timeout))
    }

    func post<T: Decodable>(_ path: String, _ body: [String: Any] = [:], timeout: TimeInterval = 60) async throws -> T {
        let raw = try JSONSerialization.data(withJSONObject: body)
        return try await perform(try signedRequest("/api/v1" + path, rawBody: raw, timeout: timeout))
    }

    func postJSON<B: Encodable & Sendable, T: Decodable & Sendable>(_ path: String, body: B, timeout: TimeInterval = 60) async throws -> T {
        let raw = try JSONEncoder().encode(body)
        return try await perform(try signedRequest("/api/v1" + path, rawBody: raw, timeout: timeout))
    }

    // MARK: - 核心与状态

    func me() async throws -> MeInfo { try await get("/me") }
    func status() async throws -> OAConnectionStatus { try await perform(try signedRequest("/api/v1/status", timeout: 90)) }
    func summary() async throws -> SummaryInfo { try await get("/summary") }

    func login(_ step: String, otp: String? = nil) async throws -> LoginResponse {
        try await post("/login/\(step)", otp.map { ["otp": $0] } ?? [:], timeout: 120)
    }

    func setPushToken(_ token: String, env: String) async throws {
        let _: OkResult = try await post("/push/token", ["token": token, "env": env])
    }

    /// 事件流（SSE），断开后由调用方重连
    func events() throws -> AsyncThrowingStream<ServerEvent, Error> {
        let req = try signedRequest("/api/v1/events", timeout: 3600)
        let session = self.session
        return AsyncThrowingStream { cont in
            let task = Task {
                do {
                    let (bytes, _) = try await session.bytes(for: req)
                    for try await line in bytes.lines where line.hasPrefix("data: ") {
                        if let d = line.dropFirst(6).data(using: .utf8),
                           let e = try? JSONDecoder().decode(ServerEvent.self, from: d) {
                            cont.yield(e)
                        }
                    }
                    cont.finish()
                } catch {
                    cont.finish(throwing: error)
                }
            }
            cont.onTermination = { _ in task.cancel() }
        }
    }

    // MARK: - R1 提醒中心

    func reminders() async throws -> Reminders { try await get("/reminders") }
    func assistantReminders() async throws -> AssistantRemindersResponse { try await get("/assistant/reminders") }
    func ackAssistantReminder(_ eventId: String) async throws -> OkResult {
        try await post("/assistant/reminders/ack", ["event_id": eventId])
    }

    // MARK: - R2 批阅工作台

    func batches() async throws -> BatchList { try await get("/batches") }
    func batch(_ id: String) async throws -> BatchDetail { try await get("/batches/\(id)") }
    func startBatch(limit: Int, skip: [String]) async throws -> BatchStarted {
        try await post("/batches", ["limit": limit, "skip": skip], timeout: 120)
    }
    func cancelBatch(_ batchId: String) async throws -> OkResult {
        try await post("/batches/\(batchId)/cancel")
    }
    func retry(_ batchId: String) async throws -> RetryCount {
        try await post("/batches/\(batchId)/retry", timeout: 120)
    }
    func saveOpinion(_ cardId: String, _ text: String) async throws -> CardRow {
        try await post("/cards/\(cardId)/opinion", ["opinion": text])
    }
    func ask(_ cardId: String, _ q: String) async throws -> AskAnswer {
        try await post("/cards/\(cardId)/ask", ["question": q], timeout: 600)
    }
    func cardMessages(_ cardId: String) async throws -> CardMessagesResponse {
        try await get("/cards/\(cardId)/messages")
    }
    func cardDocument(_ cardId: String) async throws -> CardDocumentResponse {
        try await perform(try signedRequest("/api/v1/cards/\(cardId)/document", timeout: 120))
    }
    func cardAttachment(_ cardId: String, attachmentId: String, pages: String? = nil, cursor: String? = nil) async throws -> CardAttachmentSlice {
        let path = buildPath("/api/v1/cards/\(cardId)/attachment", query: [
            ("id", attachmentId),
            ("pages", pages),
            ("cursor", cursor),
        ])
        return try await perform(try signedRequest(path, timeout: 120))
    }
    func cardAttachmentReader(_ cardId: String, attachmentId: String, offset: Int? = nil, limit: Int? = nil, fromPage: Int? = nil) async throws -> AttachmentReaderResponse {
        let path = buildPath("/api/v1/cards/\(cardId)/attachment/reader", query: [
            ("id", attachmentId),
            ("offset", offset.map(String.init)),
            ("limit", limit.map(String.init)),
            ("from_page", fromPage.map(String.init)),
        ])
        return try await perform(try signedRequest(path, timeout: 120))
    }
    func cardAttachmentPreviewPDF(_ cardId: String, attachmentId: String) async throws -> Data {
        let path = buildPath("/cards/\(cardId)/attachment/preview", query: [
            ("id", attachmentId),
        ])
        return try await getData(path, timeout: 180)
    }
    func cardEvidenceImage(_ cardId: String, attachmentId: String, unit: String) async throws -> Data {
        let path = buildPath("/cards/\(cardId)/evidence", query: [
            ("id", attachmentId),
            ("unit", unit),
        ])
        return try await getData(path, timeout: 60)
    }
    func oaSearch(query: String, workcode: String? = nil, scope: String = "all", dateRange: String = "all", dateFrom: String? = nil, dateTo: String? = nil, level: String? = nil, page: Int = 1) async throws -> OaSearchResponse {
        let path = buildPath("/api/v1/oa/search", query: [
            ("q", query.isEmpty ? nil : query),
            ("workcode", (workcode?.isEmpty == false) ? workcode : nil),
            ("scope", scope),
            ("date_range", dateRange),
            ("date_from", (dateFrom?.isEmpty == false) ? dateFrom : nil),
            ("date_to", (dateTo?.isEmpty == false) ? dateTo : nil),
            ("level", (level?.isEmpty == false) ? level : nil),
            ("page", String(max(1, page))),
        ])
        return try await perform(try signedRequest(path, timeout: 60))
    }
    func oaDocument(_ requestId: String) async throws -> OaDocumentDetailResponse {
        try await perform(try signedRequest("/api/v1/oa/docs/\(requestId)", timeout: 90))
    }
    func oaAttachmentReader(_ requestId: String, attachmentId: String, offset: Int? = nil, limit: Int? = nil, fromPage: Int? = nil) async throws -> AttachmentReaderResponse {
        let path = buildPath("/api/v1/oa/docs/\(requestId)/attachment/reader", query: [
            ("id", attachmentId),
            ("offset", offset.map(String.init)),
            ("limit", limit.map(String.init)),
            ("from_page", fromPage.map(String.init)),
        ])
        return try await perform(try signedRequest(path, timeout: 120))
    }
    func oaAttachmentPreviewPDF(_ requestId: String, attachmentId: String) async throws -> Data {
        let path = buildPath("/oa/docs/\(requestId)/attachment/preview", query: [
            ("id", attachmentId),
        ])
        return try await getData(path, timeout: 180)
    }
    func oaEvidenceImage(_ requestId: String, attachmentId: String, unit: String) async throws -> Data {
        let path = buildPath("/oa/docs/\(requestId)/evidence", query: [
            ("id", attachmentId),
            ("unit", unit),
        ])
        return try await getData(path, timeout: 60)
    }
    func updateArchive(_ cardId: String, archive: Archive, excluded: Bool) async throws -> CardRow {
        struct ArchiveUpdateBody: Encodable, Sendable {
            let archive: Archive
            let excluded: Bool
        }
        return try await postJSON("/cards/\(cardId)/archive", body: ArchiveUpdateBody(archive: archive, excluded: excluded))
    }
    func commitArchive(_ cardId: String) async throws -> CardRow {
        try await post("/cards/\(cardId)/commit")
    }
    func recheck(_ cardId: String) async throws -> CardRow {
        try await post("/cards/\(cardId)/recheck", timeout: 120)
    }
    func entityHistory(names: [String], excludeRequestId: String? = nil) async throws -> EntityHistoryResponse {
        let joined = names.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.joined(separator: ",")
        let path = buildPath("/entities", query: [
            ("names", joined),
            ("exclude", excludeRequestId),
        ])
        return try await get(path)
    }

    /// 批准：冻结 → Face ID 签名挑战 → 确认
    func approve(cardIds: [String], reason: @Sendable (ApproveChallenge) -> String) async throws -> (ConfirmResult?, [ApproveChallenge.Rejected]) {
        let ch: ApproveChallenge = try await post("/approve/challenge", ["card_ids": cardIds], timeout: 180)
        guard let c = ch.challenge else { return (nil, ch.rejected) }
        let sig = try await deviceKeys.signApproval(Data(c.payload.utf8), reason: reason(ch), biometric: biometricAuth)
        let r: ConfirmResult = try await post("/approve/confirm", ["challenge_id": c.challenge_id, "signature": sig])
        return (r, ch.rejected)
    }

    // MARK: - R3 素材与录音、发布到 Docs、知识库与云端分卷

    func assistantContents() async throws -> AssistantDraftIndex { try await get("/assistant/contents") }
    func assistantVersion(_ versionId: String) async throws -> AssistantVersion { try await get("/assistant/versions/\(versionId)") }
    func assistantDraft(_ draftId: String) async throws -> AssistantDraftDetail { try await get("/assistant/drafts/\(draftId)") }

    func editAssistantDraft(draftId: String, hash: String, draft: DraftContentPayload) async throws -> AssistantHash {
        struct Body: Encodable, Sendable {
            let draft_id: String
            let hash: String
            let draft: DraftContentPayload
        }
        return try await postJSON("/assistant/drafts/edit", body: Body(draft_id: draftId, hash: hash, draft: draft))
    }

    func confirmAssistantDraft(draftId: String, hash: String) async throws -> AssistantConfirmation {
        try await post("/assistant/drafts/confirm", ["draft_id": draftId, "hash": hash])
    }

    func assistantRelease(_ releaseId: String) async throws -> AssistantReleaseDetail {
        try await get("/assistant/releases/\(releaseId)")
    }

    func transcribeLocalAudio(base64Audio: String, format: String, name: String? = nil) async throws -> LocalAudioTranscribeResult {
        var body: [String: Any] = ["audio": base64Audio, "format": format]
        if let name, !name.isEmpty { body["name"] = name }
        return try await post("/assistant/audio/local", body, timeout: 600)
    }

    func saveLocalAudio(saveId: String) async throws -> AudioSaveResult {
        try await post("/assistant/audio/local/save", ["save_id": saveId])
    }

    func importFeishuMinutes(url: String) async throws -> FeishuImportResult {
        try await post("/assistant/feishu-minutes/import", ["url": url], timeout: 120)
    }

    func scanAudioInbox(inboxId: String) async throws -> JobEnqueuedResult {
        try await post("/assistant/audio/process", ["inbox_id": inboxId])
    }

    func transcribeGeminiAudio(base64Audio: String, format: String, startSegment: Int) async throws -> GeminiAudioResult {
        try await post("/assistant/audio/gemini", [
            "audio": base64Audio,
            "format": format,
            "startSegment": startSegment,
        ], timeout: 900)
    }

    func analyzeRecording(versionId: String) async throws -> RecordingAnalysisResult {
        try await post("/assistant/recordings/analyze", ["version_id": versionId], timeout: 300)
    }

    func stageRecordingTasks(versionId: String, tasks: [RecordingSuggestedTask]) async throws -> OkResult {
        struct Body: Encodable, Sendable {
            let version_id: String
            let tasks: [RecordingSuggestedTask]
        }
        return try await postJSON("/assistant/recordings/task-draft", body: Body(version_id: versionId, tasks: tasks))
    }

    func proposeRelease(versionId: String) async throws -> JobEnqueuedResult {
        try await post("/assistant/releases/propose", ["version_id": versionId])
    }

    func prepareRelease(versionId: String, payload: ReleasePayload) async throws -> PreparedReleaseResult {
        struct Body: Encodable, Sendable {
            let version_id: String
            let payload: ReleasePayload
        }
        return try await postJSON("/assistant/releases/prepare", body: Body(version_id: versionId, payload: payload), timeout: 120)
    }

    func prepareTranscriptRelease(versionId: String, metadata: TranscriptPublicationMetadata) async throws -> PreparedReleaseResult {
        struct Body: Encodable, Sendable {
            let version_id: String
            let metadata: TranscriptPublicationMetadata
        }
        return try await postJSON("/assistant/releases/prepare-transcript", body: Body(version_id: versionId, metadata: metadata), timeout: 120)
    }

    func extractOaCard(cardId: String) async throws -> ExtractedOaCardBundle {
        try await post("/assistant/releases/extract-oa-card", ["card_id": cardId], timeout: 300)
    }

    func prepareOaCardRelease(cardId: String, versionId: String?, payload: ReleasePayload) async throws -> PreparedReleaseResult {
        struct Body: Encodable, Sendable {
            let card_id: String
            let version_id: String?
            let payload: ReleasePayload
        }
        return try await postJSON("/assistant/releases/prepare-oa-card", body: Body(card_id: cardId, version_id: versionId, payload: payload), timeout: 120)
    }

    func approveRelease(releaseId: String, hash: String) async throws -> ApproveReleaseResult {
        try await post("/assistant/releases/approve", ["release_id": releaseId, "hash": hash])
    }

    func syncStatus(jobId: String) async throws -> SyncStatusResult {
        try await get("/assistant/sync-status/\(jobId)")
    }

    func jobResult(jobId: String) async throws -> JobResultResponse {
        try await get("/assistant/job-result/\(jobId)")
    }

    func assistantVolumes() async throws -> CloudVolumesResponse {
        try await get("/assistant/volumes")
    }

    func kbList(status: String = "active", domain: String? = nil) async throws -> KbListResponse {
        let path = buildPath("/kb", query: [
            ("status", status),
            ("domain", domain),
        ])
        return try await get(path)
    }

    func kbSearch(query: String, includeInactive: Bool = false) async throws -> KbSearchResponse {
        let path = buildPath("/kb/search", query: [
            ("q", query),
            ("inactive", includeInactive ? "1" : "0"),
        ])
        return try await get(path)
    }

    func kbRead(docId: String, from: Int = 0) async throws -> KbReadResponse {
        let path = buildPath("/kb/\(docId)", query: [("from", String(from))])
        return try await get(path)
    }

    func kbUpdateStatus(docId: String, status: String) async throws -> KbDoc {
        try await post("/kb/\(docId)/status", ["status": status])
    }

    func kbRefill(docId: String) async throws -> KbDoc {
        try await post("/kb/\(docId)/refill", timeout: 180)
    }

    func kbAsk(question: String) async throws -> KbAnswer {
        try await post("/kb/ask", ["question": question], timeout: 300)
    }

    func kbExportMarkdown() async throws -> Data {
        try await getData("/kb/export.md")
    }

    func kbExportJson() async throws -> Data {
        try await getData("/kb/export.json")
    }

    // MARK: - Smart Notebook (Open Notebook)

    private func encSeg(_ value: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/:?#")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    func kbNotebookStatus() async throws -> NotebookStatusResponse {
        try await get("/kb/status")
    }

    func kbNotebooks() async throws -> NotebookListResponse {
        try await get("/kb/notebooks")
    }

    func kbCreateNotebook(name: String, description: String) async throws -> NotebookSingleResponse {
        try await post("/kb/notebooks", ["name": name, "description": description])
    }

    func kbSources(notebookId: String?) async throws -> NotebookSourceListResponse {
        if let nbId = notebookId, !nbId.isEmpty {
            return try await get("/kb/notebooks/\(encSeg(nbId))/sources")
        }
        return try await get("/kb/sources")
    }

    func kbSourceDetail(_ sourceId: String) async throws -> NotebookSourceDetail {
        try await get("/kb/sources/\(encSeg(sourceId))")
    }

    func kbAddTextSource(notebookId: String, title: String, content: String) async throws -> NotebookSourceSingleResponse {
        try await post("/kb/notebooks/\(encSeg(notebookId))/sources/text", ["title": title, "content": content], timeout: 120)
    }

    func kbAddUrlSource(notebookId: String, url: String, title: String?) async throws -> NotebookSourceSingleResponse {
        var body: [String: Any] = ["url": url]
        if let title, !title.isEmpty { body["title"] = title }
        return try await post("/kb/notebooks/\(encSeg(notebookId))/sources/url", body, timeout: 120)
    }

    func kbAddFileSource(notebookId: String, filename: String, mimeType: String, data: Data, title: String?) async throws -> NotebookSourceSingleResponse {
        var body: [String: Any] = [
            "filename": filename,
            "mime_type": mimeType,
            "data_base64": data.base64EncodedString(),
        ]
        if let title, !title.isEmpty { body["title"] = title }
        return try await post("/kb/notebooks/\(encSeg(notebookId))/sources/file", body, timeout: 300)
    }

    func kbUnlinkSource(notebookId: String, sourceId: String) async throws -> OkResult {
        try await post("/kb/notebooks/\(encSeg(notebookId))/sources/unlink", ["source_id": sourceId])
    }

    func kbSessions(notebookId: String) async throws -> KBSessionListResponse {
        let path = buildPath("/kb/sessions", query: [("notebook_id", notebookId)])
        return try await get(path)
    }

    func kbSessionDetail(_ sessionId: String) async throws -> KBChatSession {
        try await get("/kb/sessions/\(encSeg(sessionId))")
    }

    func kbDeleteSession(_ sessionId: String) async throws -> OkResult {
        try await post("/kb/sessions/\(encSeg(sessionId))/delete", [:])
    }

    func kbChatStream(_ reqBody: NotebookAskRequest, onDelta: @escaping @Sendable (String) -> Void) async throws -> NotebookAskResult {
        let raw = try JSONEncoder().encode(reqBody)
        var req = try signedRequest("/api/v1/kb/chat", rawBody: raw, timeout: 300)
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let (bytes, response) = try await session.bytes(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw APIError.network("无效响应")
        }
        let ct = (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
        if !(200..<300).contains(http.statusCode) {
            var errData = Data()
            for try await b in bytes { errData.append(b) }
            if let envelope = try? JSONDecoder().decode(APIErrorEnvelope.self, from: errData) {
                throw APIError.server(code: envelope.error.code, message: envelope.error.message, status: http.statusCode)
            }
            throw APIError.server(code: "HTTP_\(http.statusCode)", message: "问答请求失败（\(http.statusCode)）", status: http.statusCode)
        }
        if !ct.contains("text/event-stream") {
            var data = Data()
            for try await b in bytes { data.append(b) }
            return try JSONDecoder().decode(NotebookAskResult.self, from: data)
        }
        var accumulated = ""
        var finalResult: NotebookAskResult?
        let decoder = JSONDecoder()
        for try await line in bytes.lines {
            guard line.hasPrefix("data:") else { continue }
            let payload = String(line.dropFirst(5)).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !payload.isEmpty, payload != "[DONE]", let d = payload.data(using: .utf8) else { continue }
            if let ev = try? decoder.decode(NotebookSSEEvent.self, from: d) {
                if ev.type == "delta", let text = ev.text {
                    accumulated += text
                    onDelta(text)
                } else if ev.type == "done", let res = ev.result {
                    finalResult = res
                } else if ev.type == "error" {
                    throw APIError.server(code: "INTERNAL", message: ev.message ?? "生成回答失败", status: 500)
                }
            }
        }
        if let finalResult { return finalResult }
        return NotebookAskResult(
            session_id: reqBody.session_id,
            answer: accumulated,
            citations: [],
            mode: KBScenarioMode(rawValue: reqBody.mode) ?? .free,
            global: reqBody.global,
            obsolete_warnings: []
        )
    }

    func kbNotes(notebookId: String?) async throws -> KBNoteListResponse {
        let path = buildPath("/kb/notes", query: [("notebook_id", notebookId)])
        return try await get(path)
    }

    func kbCreateNote(notebookId: String, title: String, content: String, noteType: String) async throws -> KBNoteSingleResponse {
        try await post("/kb/notes", ["notebook_id": notebookId, "title": title, "content": content, "note_type": noteType])
    }

    func kbUpdateNote(noteId: String, title: String?, content: String?) async throws -> KBNoteSingleResponse {
        var body: [String: Any] = [:]
        if let title { body["title"] = title }
        if let content { body["content"] = content }
        return try await post("/kb/notes/\(encSeg(noteId))/update", body)
    }

    func kbDeleteNote(noteId: String) async throws -> OkResult {
        try await post("/kb/notes/\(encSeg(noteId))/delete", [:])
    }

    func kbPromoteNote(noteId: String, notebookId: String) async throws -> NotebookSourceSingleResponse {
        try await post("/kb/notes/\(encSeg(noteId))/promote", ["notebook_id": notebookId], timeout: 120)
    }

    func kbPodcasts() async throws -> KBPodcastListResponse {
        try await get("/kb/podcasts")
    }

    func kbGeneratePodcast(notebookId: String?, sourceIds: [String]?, episodeName: String, instructions: String?) async throws -> KBPodcastSingleResponse {
        var body: [String: Any] = ["episode_name": episodeName]
        if let notebookId { body["notebook_id"] = notebookId }
        if let sourceIds, !sourceIds.isEmpty { body["source_ids"] = sourceIds }
        if let instructions, !instructions.isEmpty { body["instructions"] = instructions }
        return try await post("/kb/podcasts/generate", body, timeout: 120)
    }

    func kbPodcastAudioData(episodeId: String) async throws -> Data {
        try await getData("/kb/podcasts/\(encSeg(episodeId))/audio", timeout: 300)
    }

    func kbCreateTaskFromAnswer(_ req: KBToTaskRequest) async throws -> KBToTaskResponse {
        try await postJSON("/kb/actions/to-task", body: req)
    }

    func kbMigrateToNotebook() async throws -> KBMigrationReport {
        try await post("/kb/migrate", [:], timeout: 300)
    }

    // MARK: - R4 督办、周报、用量、设置、设备与 Google 集成

    func tasks(status: String) async throws -> TaskList {
        try await tasks(status: status, direction: nil, unit: nil)
    }

    func tasks(status: String, direction: String?, unit: String?) async throws -> TaskList {
        let path = buildPath("/tasks", query: [
            ("status", status),
            ("direction", direction),
            ("unit", unit),
        ])
        return try await get(path)
    }

    @discardableResult
    func updateTask(_ id: String, progress: String?, status: String?) async throws -> TaskUpdateResponse {
        try await updateTaskItem(id, status: status, deadline: .unchanged, progress: progress, item: nil, units: nil)
    }

    @discardableResult
    func updateTaskItem(
        _ id: String,
        status: String? = nil,
        deadline: PatchValue<String> = .unchanged,
        progress: String? = nil,
        item: String? = nil,
        units: [String]? = nil
    ) async throws -> TaskUpdateResponse {
        struct TaskPatchBody: Encodable, Sendable {
            let status: String?
            let deadline: PatchValue<String>
            let progress: String?
            let item: String?
            let units: [String]?

            enum CodingKeys: String, CodingKey {
                case status, deadline, progress, item, units
            }

            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: CodingKeys.self)
                try c.encodeIfPresent(status, forKey: .status)
                switch deadline {
                case .unchanged: break
                case .null: try c.encodeNil(forKey: .deadline)
                case .value(let v): try c.encode(v, forKey: .deadline)
                }
                try c.encodeIfPresent(progress, forKey: .progress)
                try c.encodeIfPresent(item, forKey: .item)
                try c.encodeIfPresent(units, forKey: .units)
            }
        }
        return try await postJSON("/tasks/\(id)", body: TaskPatchBody(
            status: status,
            deadline: deadline,
            progress: progress,
            item: item,
            units: units
        ))
    }

    func meetings() async throws -> MeetingListResponse { try await get("/meetings") }

    func weekly(week: String? = nil) async throws -> WeeklyData {
        try await get(buildPath("/weekly", query: [("week", week)]))
    }

    func weeklyMarkdown(week: String? = nil) async throws -> Data {
        try await getData(buildPath("/weekly.md", query: [("week", week)]))
    }

    func summarizeWeekly(week: String? = nil) async throws -> WeeklyData {
        var body: [String: Any] = [:]
        if let week, !week.isEmpty { body["week"] = week }
        return try await post("/weekly/summary", body, timeout: 180)
    }

    func usage(days: Int = 30) async throws -> UsageStatsResponse {
        try await get(buildPath("/usage", query: [("days", String(days))]))
    }

    func calendarIcs() async throws -> Data {
        try await getData("/calendar.ics")
    }

    func summarizeStyle() async throws -> StyleSummaryResult {
        try await post("/style/summarize", timeout: 180)
    }

    func settings() async throws -> SettingsViewResponse {
        try await get("/settings")
    }

    func updateSettings(_ patch: SettingsPatch) async throws -> SettingsViewResponse {
        try await postJSON("/settings", body: patch)
    }

    func setApiKey(env: String, key: String) async throws -> SettingsViewResponse {
        try await post("/settings/key", ["env": env, "key": key])
    }

    func testSettings() async throws -> SettingsTestResult {
        try await post("/settings/test", timeout: 120)
    }

    func devices() async throws -> DeviceListResponse {
        try await get("/devices")
    }

    func createPairing() async throws -> DevicePairingResponse {
        try await post("/devices/pairing")
    }

    func revokeDevice(_ deviceId: String) async throws -> OkResult {
        try await post("/devices/\(deviceId)/revoke")
    }

    func testPush() async throws -> TestPushResponse {
        try await post("/devices/test-push")
    }

    func googleDocsSetupStatus() async throws -> GoogleSetupStatus {
        try await get("/assistant/google/setup")
    }

    func googleTasksSetupStatus() async throws -> GoogleSetupStatus {
        try await get("/tasks/google/setup")
    }
}
