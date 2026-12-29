import CryptoKit
import Foundation

final class MockDeviceKeysProvider: DeviceKeysProviding, @unchecked Sendable {
    private let lock = NSLock()
    private var _exists: Bool

    init(exists: Bool = true) {
        self._exists = exists
    }

    var exists: Bool {
        lock.withLock { _exists }
    }

    func generate() throws -> (request: String, approval: String) {
        let reqKey = P256.Signing.PrivateKey()
        let appKey = P256.Signing.PrivateKey()
        lock.withLock { _exists = true }
        return (
            reqKey.publicKey.x963Representation.base64EncodedString(),
            appKey.publicKey.x963Representation.base64EncodedString()
        )
    }

    func delete() {
        lock.withLock { _exists = false }
    }

    func signRequest(_ message: Data) throws -> String {
        guard exists else { throw DeviceKeyError.missing }
        return Data("mock-req-sig".utf8).base64EncodedString()
    }

    func signApproval(_ message: Data, reason: String, biometric: any BiometricAuthProviding) async throws -> String {
        guard exists else { throw DeviceKeyError.missing }
        _ = try await biometric.authenticate(reason: reason, biometricsOnly: false)
        return Data("mock-approval-sig".utf8).base64EncodedString()
    }
}

struct MockBiometricProvider: BiometricAuthProviding {
    let shouldFail: Bool

    init(shouldFail: Bool = false) {
        self.shouldFail = shouldFail
    }

    func authenticate(reason: String, biometricsOnly: Bool) async throws -> BiometricContextHandle? {
        if shouldFail {
            throw DeviceKeyError.sign("未通过身份验证，已取消批准")
        }
        return nil
    }
}

enum MockScenario: String, CaseIterable, Sendable {
    case requireOALogin = "require_oa_login"
    case networkError = "network_error"
    case runningBatch = "running_batch"
    case expiredCache = "expired_cache"
    case sparseCardDTO = "sparse_card_dto"
    case emptyReview = "empty_review"
    case emptyReminders = "empty_reminders"
    case reminderAckFail = "reminder_ack_fail"
    case allNoTaskNeedCheck = "all_notask_need_check"
    case partialApproveReject = "partial_approve_reject"
    case lightboxPageError = "lightbox_page_error"
    case cardNoAttachments = "card_no_attachments"
    case docRefreshError = "doc_refresh_error"
    case chatNoRevisedOpinion = "chat_no_revised_opinion"
    case hasQueuedCard = "has_queued_card"
    case hasSubmittedCard = "has_submitted_card"
    case strictMode = "strict_mode"
    case oversizePayload = "oversize_payload"
    case oversizeAudio = "oversize_audio"
    case syncUncertain = "sync_uncertain"
    case surrogate49750 = "surrogate_49750"
    case emptyMaterials = "empty_materials"
    case unanalyzedTranscript = "unanalyzed_transcript"
    case staleDraftHash = "stale_draft_hash"
    case geminiPartialSegment = "gemini_partial_segment"
    case kbDocMissingBody = "kb_doc_missing_body"
    case volumeEdgeUnits = "volume_edge_units"
    case fullVolumeNoDocId = "full_volume_no_doc_id"
    case googleTasksSource = "google_tasks_source"
    case emptyTasks = "empty_tasks"
    case zeroUsage = "zero_usage"
    case weeklyZeroOverdue = "weekly_zero_overdue"
    case fewStyleEdits = "few_style_edits"

    private static let flagLookup: [String: MockScenario] = {
        var map: [String: MockScenario] = [:]
        for scenario in MockScenario.allCases {
            let pascal = scenario.rawValue
                .split(separator: "_")
                .map { part in
                    part.prefix(1).uppercased() + part.dropFirst()
                }
                .joined()
            map["-mock\(pascal.lowercased())"] = scenario
            map[scenario.rawValue.lowercased()] = scenario
        }
        return map
    }()

    static func parse(arguments: [String]) -> Set<MockScenario> {
        var parsed: Set<MockScenario> = []
        var idx = 0
        while idx < arguments.count {
            let arg = arguments[idx]
            if arg == "-MockScenario", idx + 1 < arguments.count, !arguments[idx + 1].hasPrefix("-") {
                let raw = arguments[idx + 1]
                if let match = MockScenario(rawValue: raw) ?? flagLookup[raw.lowercased()] {
                    parsed.insert(match)
                }
                idx += 2
                continue
            }
            if arg.lowercased().hasPrefix("-mock"), let match = flagLookup[arg.lowercased()] {
                parsed.insert(match)
            }
            idx += 1
        }
        return parsed
    }
}

enum MockEnvironment {
    static let uiTestSuiteName = "com.majun.gongwen.uitest"

    @MainActor
    static func makeAppModelIfRequested() -> AppModel? {
        let args = ProcessInfo.processInfo.arguments
        let scenarios = MockScenario.parse(arguments: args)
        guard args.contains("-UITestMockMode") || args.contains("-MockUnpaired") || !scenarios.isEmpty else {
            return nil
        }
        return makeAppModel(arguments: args)
    }

    @MainActor
    static func makeAppModel(
        arguments: [String],
        defaults: UserDefaults? = nil,
        cacheDirectory: URL? = nil
    ) -> AppModel {
        let resolvedDefaults = defaults ?? UserDefaults(suiteName: uiTestSuiteName)!
        let resolvedCacheDir = cacheDirectory ?? FileManager.default.temporaryDirectory
            .appendingPathComponent("gongwen-uitest-cache", isDirectory: true)
        let cache = ProtectedCacheStore(directory: resolvedCacheDir, ttl: 86_400)
        let scenarios = MockScenario.parse(arguments: arguments)

        if arguments.contains("-ResetMockState") {
            if defaults == nil {
                resolvedDefaults.removePersistentDomain(forName: uiTestSuiteName)
            } else {
                resolvedDefaults.removeObject(forKey: OATheme.storageKey)
                resolvedDefaults.removeObject(forKey: "pairing")
                resolvedDefaults.removeObject(forKey: AppModel.cacheEnabledStorageKey)
            }
            cache.clear()
        }

        if scenarios.contains(.expiredCache) {
            try? cache.save(Data("expired-mock".utf8), name: "expired_probe")
            let expiredFile = resolvedCacheDir.appendingPathComponent("expired_probe")
            try? FileManager.default.setAttributes(
                [.modificationDate: Date().addingTimeInterval(-90_000)],
                ofItemAtPath: expiredFile.path
            )
        }

        if let themeIndex = arguments.firstIndex(of: "-InitialTheme"),
           themeIndex + 1 < arguments.count,
           let parsedTheme = OATheme(rawValue: arguments[themeIndex + 1]) {
            parsedTheme.save(to: resolvedDefaults)
        }

        let unpaired = arguments.contains("-MockUnpaired")
        let skipBiometricLock = arguments.contains("-SkipBiometricLock")
        let biometricFail = arguments.contains("-MockBiometricFail")

        let keys = MockDeviceKeysProvider(exists: !unpaired)
        let biometric = MockBiometricProvider(shouldFail: biometricFail)
        let api = MockAPIClient(
            paired: !unpaired,
            scenarios: scenarios,
            deviceKeys: keys,
            biometricAuth: biometric
        )

        return AppModel(
            api: api,
            biometricAuth: biometric,
            deviceKeys: keys,
            cache: cache,
            userDefaults: resolvedDefaults,
            isMockMode: true,
            skipBiometricLock: skipBiometricLock,
            registerRemoteNotifications: false
        )
    }
}

final class MockAPIClient: APIClientProtocol, @unchecked Sendable {
    private let lock = NSLock()
    private let deviceKeys: any DeviceKeysProviding
    private let biometricAuth: any BiometricAuthProviding
    let scenarios: Set<MockScenario>

    private var _pairing: Pairing?
    private var requireOALoginActive: Bool
    private var batchRunning: Bool
    private var batchInfo: BatchInfo
    private var cardsList: [CardRow]
    private var tasksList: [TaskRow]
    private var assistantRemindersList: [AssistantReminder]
    private var contentsIndex: AssistantDraftIndex
    private var versionsById: [String: AssistantVersion]
    private var draftsById: [String: AssistantDraftDetail]
    private var releasesById: [String: AssistantReleaseDetail]
    private var kbDocs: [KbDoc]
    private var volumesList: [CloudVolume]
    private var settingsState: SettingsViewResponse
    private var devicesList: [DeviceRow]
    private var messagesByCard: [String: [CardMessage]]

    init(
        paired: Bool = true,
        scenarios: Set<MockScenario> = [],
        deviceKeys: any DeviceKeysProviding = MockDeviceKeysProvider(exists: true),
        biometricAuth: any BiometricAuthProviding = MockBiometricProvider(shouldFail: false)
    ) {
        self.scenarios = scenarios
        self.deviceKeys = deviceKeys
        self.biometricAuth = biometricAuth
        self.requireOALoginActive = scenarios.contains(.requireOALogin)
        self.batchRunning = scenarios.contains(.runningBatch)
        self._pairing = paired
            ? Pairing(baseURL: "https://mock-oa.local", deviceId: "dev_mock_ios_1", user: "tester@example.com")
            : nil

        let batchId = "batch_mock_20261126"
        self.batchInfo = BatchInfo(
            batch_id: batchId,
            created_at: 1_764_160_000_000,
            status: scenarios.contains(.runningBatch) ? "running" : "done",
            limit_n: 10,
            model: "claude-sonnet-mock",
            note: nil
        )

        self.cardsList = [
            CardRow(
                card_id: "card_1",
                batch_id: batchId,
                seq: 1,
                request_id: "280101",
                title: "关于开展冬季燃气安全专项排查的通知",
                received_at: "2026-11-26 09:00",
                sender: "市住建局",
                status: "ready",
                card: CardContent(
                    summary: "要求各分管单位于12月5日前完成重点区域燃气设施排查并报送台账。",
                    relevance: Relevance(units: ["住建科", "城管办"], has_task: true, reason: "分管安全排查职责"),
                    evidence: [
                        Evidence(source: "附件1.pdf", location: "第2页", quote: "请住建科牵头于12月5日前报送排查汇总表。"),
                    ],
                    opinion: "请住建科、城管办按要求于12月5日前完成排查并报送结果。",
                    completeness_notes: "正文及附件完整",
                    needs_human_check: ["核对截止日期 2026-12-05"]
                ),
                draft_opinion: "请住建科、城管办按要求于12月5日前完成排查并报送结果。",
                final_opinion: "请住建科、城管办按要求于12月5日前完成排查并报送结果。",
                error: nil,
                operation_id: nil,
                usage: TokenUsage(input: 1850, output: 420),
                archive: Archive(
                    handling: ["task"],
                    domains: ["城市安全"],
                    tasks: [
                        ArchiveTask(
                            item: "开展冬季燃气安全专项排查并报送台账",
                            units: ["住建科", "城管办"],
                            direction: "down",
                            deadline: "2026-12-05",
                            deadline_text: "12月5日前",
                            quote: "请住建科牵头于12月5日前报送排查汇总表。",
                            source: "附件1.pdf",
                            uncertain: true
                        ),
                    ]
                ),
                archive_status: "pending",
                updated_at: 1_764_160_100_000
            ),
            CardRow(
                card_id: "card_2",
                batch_id: batchId,
                seq: 2,
                request_id: "280102",
                title: "关于印发2026年政务公开培训方案的函",
                received_at: "2026-11-26 09:30",
                sender: "市政府办",
                status: "ready",
                card: CardContent(
                    summary: "通报年度政务公开线上培训时间安排。",
                    relevance: Relevance(units: [], has_task: false, reason: "知会性文件，无交办任务"),
                    evidence: [],
                    opinion: "已阅。",
                    completeness_notes: "完整",
                    needs_human_check: []
                ),
                draft_opinion: "已阅。",
                final_opinion: "已阅。",
                error: nil,
                operation_id: nil,
                usage: TokenUsage(input: 920, output: 180),
                archive: Archive(handling: ["info"], domains: ["政务公开"], tasks: []),
                archive_status: "ready",
                updated_at: 1_764_160_200_000
            ),
            CardRow(
                card_id: "card_3",
                batch_id: batchId,
                seq: 3,
                request_id: "280103",
                title: "关于报送第三季度老旧小区改造进展的通知",
                received_at: "2026-11-25 16:00",
                sender: "市发改委",
                status: "submitted",
                card: CardContent(
                    summary: "汇总上报第三季度老旧小区改造投资完成率。",
                    relevance: Relevance(units: ["住建科"], has_task: true, reason: "分管工程进度"),
                    evidence: [],
                    opinion: "同意，请住建科按期报送。",
                    completeness_notes: "完整",
                    needs_human_check: []
                ),
                draft_opinion: "同意，请住建科按期报送。",
                final_opinion: "同意，请住建科按期报送。",
                error: nil,
                operation_id: "op_mock_3",
                usage: TokenUsage(input: 1100, output: 240),
                archive: Archive(handling: ["task"], domains: ["住房保障"], tasks: []),
                archive_status: "committed",
                updated_at: 1_764_150_000_000
            ),
            CardRow(
                card_id: "card_4",
                batch_id: batchId,
                seq: 4,
                request_id: "280104",
                title: "关于补报防汛物资储备清单的紧急通知",
                received_at: "2026-11-25 14:15",
                sender: "市应急局",
                status: "submit_failed",
                card: CardContent(
                    summary: "补报区县防汛储备库清单。",
                    relevance: Relevance(units: ["应急办"], has_task: true, reason: "分管应急物资"),
                    evidence: [],
                    opinion: "请应急办抓紧核报。",
                    completeness_notes: "完整",
                    needs_human_check: []
                ),
                draft_opinion: "请应急办抓紧核报。",
                final_opinion: "请应急办抓紧核报。",
                error: "OA 提交超时，可重试",
                operation_id: nil,
                usage: TokenUsage(input: 1050, output: 210),
                archive: Archive(handling: ["task"], domains: ["应急管理"], tasks: []),
                archive_status: "pending",
                updated_at: 1_764_148_000_000
            ),
        ]

        self.tasksList = [
            TaskRow(
                task_id: "task_overdue_1",
                request_id: "280088",
                source_title: "关于加快推进棚改安置房交付的通知",
                item: "报送安置房验收问题整改清单",
                units: ["住建科"],
                direction: "up",
                deadline: "2026-11-24",
                deadline_text: "11月24日前",
                quote: "请分管单位于11月24日前上报整改台账。",
                source: "正文",
                status: "open",
                progress: [TaskProgress(at: 1_764_000_000_000, by: "tester@example.com", text: "已完成现场复核")],
                created_at: 1_763_900_000_000,
                updated_at: 1_764_000_000_000,
                due: "overdue"
            ),
            TaskRow(
                task_id: "task_soon_1",
                request_id: "280095",
                source_title: "关于做好今冬明春供暖保障的函",
                item: "督导供热企业落实备煤储气计划",
                units: ["公用事业科", "住建科"],
                direction: "down",
                deadline: "2026-11-28",
                deadline_text: "11月28日前",
                quote: "月底前完成供热储备检查。",
                source: "正文",
                status: "doing",
                progress: [],
                created_at: 1_763_950_000_000,
                updated_at: 1_764_050_000_000,
                due: "soon"
            ),
            TaskRow(
                task_id: "task_later_1",
                request_id: "280099",
                source_title: "年度物业管理考核方案",
                item: "组织第四季度物业星级评定",
                units: ["物业科"],
                direction: "down",
                deadline: "2026-12-20",
                deadline_text: "12月20日前",
                quote: "年底前完成星级评定。",
                source: "正文",
                status: "open",
                progress: [],
                created_at: 1_763_980_000_000,
                updated_at: 1_763_980_000_000,
                due: "later"
            ),
            TaskRow(
                task_id: "task_done_1",
                request_id: "280070",
                source_title: "市政道路井盖专项整治",
                item: "完成主城区隐患井盖更换",
                units: ["城管办"],
                direction: "down",
                deadline: "2026-11-15",
                deadline_text: "11月15日前",
                quote: "11月中旬完成更换。",
                source: "正文",
                status: "done",
                progress: [TaskProgress(at: 1_763_500_000_000, by: "tester@example.com", text: "全部更换完毕")],
                created_at: 1_763_100_000_000,
                updated_at: 1_763_500_000_000,
                due: "closed"
            ),
        ]

        self.assistantRemindersList = [
            AssistantReminder(
                event_id: "rem_task_1",
                kind: "task-reminder",
                payload_json: #"{"item":"报送安置房验收问题整改清单","deadline":"2026-11-24"}"#,
                created_at: 1_764_150_000_000,
                item: "报送安置房验收问题整改清单",
                units: ["住建科"],
                deadline: "2026-11-24",
                title: nil,
                start_at: nil
            ),
            AssistantReminder(
                event_id: "rem_meet_1",
                kind: "meeting-reminder",
                payload_json: #"{"title":"冬季安全工作部署会","start_at":"2026-11-27T09:30:00+08:00"}"#,
                created_at: 1_764_155_000_000,
                item: nil,
                units: nil,
                deadline: nil,
                title: "冬季安全工作部署会",
                start_at: "2026-11-27T09:30:00+08:00"
            ),
        ]

        let sampleContent = AssistantContentItem(
            source_id: "src_1",
            title: "周三城市安全专题会录音",
            kind: "audio",
            data_class: "internal",
            version_id: "ver_1",
            completeness: "complete",
            created_at: 1_764_120_000_000,
            collection: "会议与录音记录",
            publication: AssistantPublicationDefaults(
                date: "2026-11-26 10:00",
                title: "2026-11-26 10:00 周三城市安全专题会录音",
                time: "2026-11-26 10:00",
                source: "本地录音转写"
            )
        )
        self.contentsIndex = AssistantDraftIndex(
            collections: ["政策与办事依据", "OA 公文与办理记录", "会议与录音记录"],
            contents: [sampleContent],
            drafts: [AssistantDraftIndex.Draft(draft_id: "draft_1", version_id: "ver_1", draft_hash: "hash_d1", status: "pending")],
            releases: [AssistantReleaseSummary(release_id: "rel_1", content_hash: "hash_r1", status: "pending")]
        )
        self.versionsById = [
            "ver_1": AssistantVersion(
                version_id: "ver_1",
                source_id: "src_1",
                kind: "audio",
                title: "周三城市安全专题会录音",
                data_class: "internal",
                completeness: "complete",
                metadata_json: nil,
                created_at: 1_764_120_000_000,
                chunks: [
                    AssistantVersion.Chunk(chunk_id: 1, unit_id: "u1", raw_text: "请住建科本周完成燃气安全排查。", clean_text: "请住建科本周完成燃气安全排查。", evidence_json: "{}"),
                ]
            ),
        ]
        self.draftsById = [
            "draft_1": AssistantDraftDetail(
                draft_id: "draft_1",
                version_id: "ver_1",
                draft_hash: "hash_d1",
                result_json: #"{"summary":"部署冬季燃气安全排查。","tasks":[],"meetings":[],"needsHumanCheck":[]}"#,
                status: "pending"
            ),
        ]
        self.releasesById = [
            "rel_1": AssistantReleaseDetail(
                release_id: "rel_1",
                version_id: "ver_1",
                payload_json: #"{"title":"周三城市安全专题会录音","text":"会议纪要正文"}"#,
                content_hash: "hash_r1",
                rule_version: "1",
                status: "pending",
                sync_job_id: nil
            ),
        ]

        self.kbDocs = [
            KbDoc(
                doc_id: "kb_1",
                request_id: "280050",
                title: "城镇燃气安全专项整治工作指引",
                doc_no: "建城〔2026〕12号",
                issuer: "市住建局",
                issued_date: "2026-08-15",
                effective_date: "2026-08-15",
                expiry_date: nil,
                status: "active",
                superseded_by: nil,
                supersedes: [],
                domains: ["城市安全"],
                points: [KbPoint(text: "餐饮场所须安装燃气泄漏报警装置。", source: "正文", location: "第3条")],
                text_status: "complete",
                created_by: "tester@example.com",
                created_at: 1_760_000_000_000
            ),
        ]

        self.volumesList = [
            CloudVolume(collection: "政策与办事依据", seq: 1, document_id: "doc_pol_1", status: "active", units: 135_000),
            CloudVolume(collection: "OA 公文与办理记录", seq: 1, document_id: "doc_oa_1", status: "active", units: 225_000),
            CloudVolume(collection: "会议与录音记录", seq: 1, document_id: "doc_meet_1", status: "active", units: 48_000),
        ]

        self.settingsState = SettingsViewResponse(
            llm: .init(
                provider: "anthropic",
                model: "claude-sonnet-4-5",
                base_url: "",
                api_key_env: "ANTHROPIC_API_KEY",
                max_steps: 12,
                tool_result_chars: 8000,
                total_chars: 120_000,
                claude_code: .init(cli_path: "/usr/local/bin/claude", model: "", timeout_ms: 300_000, use_subscription: true),
                antigravity: .init(cli_path: "/usr/local/bin/agy", model: "", timeout_ms: 300_000)
            ),
            keys: ["ANTHROPIC_API_KEY": "env", "GEMINI_API_KEY": "none"],
            context: .init(
                role: "分管副局长",
                supervised_units: ["住建科", "城管办", "公用事业科", "应急办"],
                domains: ["城市安全", "住房保障", "政务公开"],
                style_rules: ["批示简洁明确，落实责任单位与时限"],
                default_opinion_when_no_task: "已阅。"
            ),
            ocr: .init(paddle: .init(enabled: true, max_pages_per_attachment: 30, available: true)),
            readonly: .init(
                allowed_logins: ["tester@example.com"],
                allowed_origins: [],
                oa_base_url: "https://mock-oa.local",
                cdp_endpoint: "http://127.0.0.1:9222",
                data_dir: "/mock/data",
                config_file: "/mock/config.json"
            ),
            system: .init(
                security: .init(
                    enabled: true,
                    processing_mode: scenarios.contains(.strictMode) ? "strict" : "non_sensitive",
                    trusted_devices_count: 1,
                    public_sources_count: 0
                ),
                internal_llm: .init(configured: false, base_url: "", model: ""),
                audio: .init(enabled: true, inboxes: ["inbox_default"], ffprobe_exists: true),
                asr: .init(python_configured: false, python_exists: false, models_exists: false),
                cloud: .init(enabled: true, collection: "政策与办事依据"),
                scheduler: .init(enabled: true),
                reminders: .init(enabled: true, daily_at: "09:00", advance_days: 3, meeting_minutes: 30),
                push: .init(enabled: true, daily_at: "09:00"),
                backup: .init(keep: 30)
            ),
            status: .init(claude_cli_exists: true, agy_cli_exists: false, reviewer: "anthropic/claude-sonnet-4-5")
        )

        self.devicesList = [
            DeviceRow(
                device_id: "dev_mock_ios_1",
                name: "Mock iPhone",
                platform: "ios",
                created_by: "tester@example.com",
                created_at: 1_764_000_000_000,
                last_seen_at: 1_764_160_000_000,
                revoked_at: nil,
                push: true,
                push_env: "development",
                restricted_access: 0
            ),
        ]

        self.messagesByCard = [
            "card_1": [
                CardMessage(role: "assistant", content: "已提取附件中的时间要求与责任单位。", created_at: 1_764_160_000_000),
            ],
        ]

        // Apply deterministic scenario overrides for R1/Shell and clean M3–M5 hooks
        if scenarios.contains(.emptyReminders) {
            self.tasksList = self.tasksList.map { row in
                guard row.due == "overdue" || row.due == "soon" else { return row }
                return TaskRow(
                    task_id: row.task_id,
                    request_id: row.request_id,
                    source_title: row.source_title,
                    item: row.item,
                    units: row.units,
                    direction: row.direction,
                    deadline: row.deadline,
                    deadline_text: row.deadline_text,
                    quote: row.quote,
                    source: row.source,
                    status: row.status,
                    progress: row.progress,
                    created_at: row.created_at,
                    updated_at: row.updated_at,
                    due: "later"
                )
            }
            self.assistantRemindersList = []
        }

        if scenarios.contains(.emptyReview) {
            self.cardsList = []
        }

        if scenarios.contains(.emptyTasks) {
            self.tasksList = []
        }

        if scenarios.contains(.emptyMaterials) {
            self.contentsIndex = AssistantDraftIndex(
                collections: self.contentsIndex.collections,
                contents: [],
                drafts: [],
                releases: []
            )
        }
    }

    private func throwIfNetworkError() throws {
        if scenarios.contains(.networkError) {
            throw APIError.network("连接异常：无法连接到工作台")
        }
    }

    private func throwIfLoginRequired() throws {
        if lock.withLock({ requireOALoginActive }) {
            throw APIError.server(
                code: "LOGIN_REQUIRED",
                message: "OA 登录已失效，请重新登录",
                status: 401,
                retryable: false,
                needsUserAction: true
            )
        }
    }

    var pairing: Pairing? {
        lock.withLock { _pairing }
    }

    var isPaired: Bool {
        lock.withLock { _pairing != nil } && deviceKeys.exists
    }

    func register(payload: PairingPayload, name: String) async throws {
        _ = try deviceKeys.generate()
        lock.withLock {
            _pairing = Pairing(baseURL: payload.url, deviceId: "dev_mock_\(UUID().uuidString.prefix(6))", user: "tester@example.com")
        }
    }

    func unpair() {
        lock.withLock { _pairing = nil }
        deviceKeys.delete()
    }

    func get<T: Decodable & Sendable>(_ path: String) async throws -> T {
        throw APIError.network("MockAPIClient generic get not implemented for \(path)")
    }

    func getData(_ path: String, timeout: TimeInterval) async throws -> Data {
        Data()
    }

    func postJSON<B: Encodable & Sendable, T: Decodable & Sendable>(_ path: String, body: B, timeout: TimeInterval) async throws -> T {
        throw APIError.network("MockAPIClient generic postJSON not implemented for \(path)")
    }

    func events() throws -> AsyncThrowingStream<ServerEvent, Error> {
        guard isPaired else { throw APIError.notPaired }
        return AsyncThrowingStream { cont in
            let task = Task {
                cont.yield(ServerEvent(type: "hello", batch_id: nil, card_id: nil, status: nil, message: nil, state: nil))
                try? await Task.sleep(for: .seconds(3600))
                cont.finish()
            }
            cont.onTermination = { _ in task.cancel() }
        }
    }

    // MARK: - Core / Auth / Status

    func me() async throws -> MeInfo {
        try throwIfNetworkError()
        let (p, r, runningId) = lock.withLock {
            (_pairing, computeRemindersLocked(), batchRunning ? batchInfo.batch_id : nil)
        }
        guard let p else { throw APIError.notPaired }
        return MeInfo(
            user: p.user,
            device: .init(device_id: p.deviceId, name: "Mock iPhone", platform: "ios"),
            model: settingsState.llm.model,
            running_batch: runningId,
            reminders: r
        )
    }

    func status() async throws -> OAConnectionStatus {
        guard isPaired else { throw APIError.notPaired }
        try throwIfNetworkError()
        if lock.withLock({ requireOALoginActive }) {
            return OAConnectionStatus(
                overall: "login_required",
                login: LoginStep(state: "login_required", message: "OA 登录已失效，请重新登录", otp_sent: false),
                account: nil,
                recommendations: ["请重新登录 OA"],
                layers: [.init(name: "OA 会话", ok: false, code: "LOGIN_REQUIRED")]
            )
        }
        return OAConnectionStatus(
            overall: "ok",
            login: LoginStep(state: "logged_in", message: "OA 会话正常", otp_sent: false),
            account: .init(id: "u_mock_1", name: "测试账号", verified: true, source: "mock"),
            recommendations: [],
            layers: [.init(name: "OA 会话", ok: true, code: "OK")]
        )
    }

    func summary() async throws -> SummaryInfo {
        try throwIfNetworkError()
        return lock.withLock {
            SummaryInfo(
                ready: cardsList.filter { $0.status == "ready" }.count,
                unknown: cardsList.filter { $0.status == "unknown" }.count,
                running_batch: batchRunning ? batchInfo.batch_id : nil,
                reminders: computeRemindersLocked(),
                model: settingsState.llm.model,
                push: true,
                devices: devicesList.filter { $0.revoked_at == nil }.count
            )
        }
    }

    func login(_ step: String, otp: String?) async throws -> LoginResponse {
        try throwIfNetworkError()
        switch step {
        case "start":
            return LoginResponse(login: LoginStep(state: "otp_required", message: "请发送并输入手机动态密码", otp_sent: false))
        case "sendotp":
            return LoginResponse(login: LoginStep(state: "otp_required", message: "动态密码已发送至手机", otp_sent: true))
        case "otp":
            lock.withLock { requireOALoginActive = false }
            return LoginResponse(login: LoginStep(state: "logged_in", message: "已登录 OA。", otp_sent: false))
        case "cancel":
            return LoginResponse(login: LoginStep(state: "cancelled", message: "已取消登录", otp_sent: false))
        default:
            lock.withLock { requireOALoginActive = false }
            return LoginResponse(login: LoginStep(state: "logged_in", message: "已登录 OA。", otp_sent: false))
        }
    }

    func setPushToken(_ token: String, env: String) async throws {}

    // MARK: - R1 Reminders

    private func computeRemindersLocked() -> Reminders {
        let active = tasksList.filter { $0.status == "open" || $0.status == "doing" }
        let overdue = active.filter { $0.due == "overdue" }.count
        let soon = active.filter { $0.due == "soon" }.count
        return Reminders(overdue: overdue, soon: soon, open: active.count)
    }

    func reminders() async throws -> Reminders {
        guard isPaired else { throw APIError.notPaired }
        try throwIfNetworkError()
        return lock.withLock { computeRemindersLocked() }
    }

    func assistantReminders() async throws -> AssistantRemindersResponse {
        guard isPaired else { throw APIError.notPaired }
        try throwIfNetworkError()
        return lock.withLock { AssistantRemindersResponse(reminders: assistantRemindersList) }
    }

    func ackAssistantReminder(_ eventId: String) async throws -> OkResult {
        guard isPaired else { throw APIError.notPaired }
        try throwIfNetworkError()
        if scenarios.contains(.reminderAckFail) {
            throw APIError.server(
                code: "ACK_FAILED",
                message: "标记提醒失败",
                status: 500,
                retryable: true,
                needsUserAction: false
            )
        }
        lock.withLock {
            assistantRemindersList.removeAll { $0.event_id == eventId }
        }
        return OkResult(ok: true)
    }

    // MARK: - R2 Review Workbench

    func batches() async throws -> BatchList {
        try throwIfNetworkError()
        try throwIfLoginRequired()
        return lock.withLock {
            BatchList(batches: [batchInfo], running: batchRunning ? batchInfo.batch_id : nil)
        }
    }

    func batch(_ id: String) async throws -> BatchDetail {
        try throwIfNetworkError()
        try throwIfLoginRequired()
        return lock.withLock { BatchDetail(batch: batchInfo, cards: cardsList) }
    }

    func startBatch(limit: Int, skip: [String]) async throws -> BatchStarted {
        try throwIfNetworkError()
        try throwIfLoginRequired()
        if lock.withLock({ batchRunning }) {
            throw APIError.server(
                code: "LOCK_BUSY",
                message: "当前已有批阅任务正在进行，请稍候",
                status: 409,
                retryable: true,
                needsUserAction: false
            )
        }
        guard (1...30).contains(limit) else {
            throw APIError.server(
                code: "INVALID_LIMIT",
                message: "件数需在 1~30 之间",
                status: 400,
                retryable: false,
                needsUserAction: true
            )
        }
        return BatchStarted(batch_id: batchInfo.batch_id)
    }

    func cancelBatch(_ batchId: String) async throws -> OkResult {
        try throwIfNetworkError()
        lock.withLock {
            batchRunning = false
            batchInfo = BatchInfo(
                batch_id: batchInfo.batch_id,
                created_at: batchInfo.created_at,
                status: "cancelled",
                limit_n: batchInfo.limit_n,
                model: batchInfo.model,
                note: batchInfo.note
            )
        }
        return OkResult(ok: true)
    }

    func retry(_ batchId: String) async throws -> RetryCount {
        RetryCount(count: 1)
    }

    func saveOpinion(_ cardId: String, _ text: String) async throws -> CardRow {
        try lock.withLock {
            guard let idx = cardsList.firstIndex(where: { $0.card_id == cardId }) else {
                throw APIError.server(code: "NOT_FOUND", message: "卡片不存在", status: 404)
            }
            let c = cardsList[idx]
            let updated = CardRow(
                card_id: c.card_id,
                batch_id: c.batch_id,
                seq: c.seq,
                request_id: c.request_id,
                title: c.title,
                received_at: c.received_at,
                sender: c.sender,
                status: c.status,
                card: c.card,
                draft_opinion: c.draft_opinion,
                final_opinion: text,
                error: c.error,
                operation_id: c.operation_id,
                usage: c.usage,
                archive: c.archive,
                archive_status: c.archive_status,
                updated_at: Date().timeIntervalSince1970 * 1000
            )
            cardsList[idx] = updated
            return updated
        }
    }

    func ask(_ cardId: String, _ q: String) async throws -> AskAnswer {
        let reply = "结合原文分析：建议按「请相关单位按时核实并反馈」办理。"
        lock.withLock {
            var msgs = messagesByCard[cardId] ?? []
            msgs.append(CardMessage(role: "user", content: q, created_at: Date().timeIntervalSince1970 * 1000))
            msgs.append(CardMessage(role: "assistant", content: reply, created_at: Date().timeIntervalSince1970 * 1000))
            messagesByCard[cardId] = msgs
        }
        return AskAnswer(
            answer: reply,
            revised_opinion: "请相关单位按时核实并反馈。",
            revised_tasks: nil
        )
    }

    func cardMessages(_ cardId: String) async throws -> CardMessagesResponse {
        lock.withLock { CardMessagesResponse(messages: messagesByCard[cardId] ?? []) }
    }

    func cardDocument(_ cardId: String) async throws -> CardDocumentResponse {
        CardDocumentResponse(
            title: "关于开展冬季燃气安全专项排查的通知",
            fields: ["来文单位": "市住建局", "文号": "建安〔2026〕18号", "收文日期": "2026-11-26"],
            current_node: "分管领导批示",
            actionable: true,
            opinions: [CardOpinionEntry(log_id: "l1", user_id: "u1", user: "办公室", department: "综合科", node: "拟办", operation: "呈阅", at: "2026-11-26 09:05", text: "呈领导阅示。")],
            attachments: [CardAttachmentMeta(attachment_id: "att_1", name: "附件1.pdf", field: "附件", downloadable: true)]
        )
    }

    func cardAttachment(_ cardId: String, attachmentId: String, pages: String?, cursor: String?) async throws -> CardAttachmentSlice {
        CardAttachmentSlice(
            attachment_id: attachmentId,
            name: "附件1.pdf",
            format: "pdf",
            expected_pages: 2,
            unit_count: 2,
            completeness: "complete",
            completeness_reasons: [],
            warnings: [],
            mode: "content",
            text: "请住建科牵头于12月5日前报送排查汇总表。",
            units_returned: ["p2"],
            chars_returned: 23,
            total_chars: 23,
            truncated: false,
            next_cursor: nil,
            hint: nil
        )
    }

    func cardAttachmentReader(_ cardId: String, attachmentId: String, offset: Int?, limit: Int?, fromPage: Int?) async throws -> AttachmentReaderResponse {
        AttachmentReaderResponse(
            attachment_id: attachmentId,
            name: "附件1.pdf",
            format: "pdf",
            total_pages: 2,
            total_units: 2,
            completeness: "complete",
            has_pdf_preview: true,
            toc: [
                AttachmentReaderTocItem(unit_id: "p1", offset: 0, page: 1, label: "第 1 页", title: "关于开展冬季燃气安全专项排查的通知", needs_review: false, has_table: false),
                AttachmentReaderTocItem(unit_id: "p2", offset: 1, page: 2, label: "第 2 页", title: "排查任务分工明细表", needs_review: false, has_table: true),
            ],
            offset: offset ?? 0,
            next_offset: nil,
            units: [
                AttachmentReaderUnit(id: "p1", page: 1, kind: "page", status: "ok", text: "各有关单位：\n为切实做好冬季燃气安全保障工作，现组织开展专项排查整治。", needs_review: []),
                AttachmentReaderUnit(id: "p2", page: 2, kind: "page", status: "ok", text: "请住建科牵头于12月5日前报送排查汇总表。\nR1: 序号 | 责任单位 | 完成时限\nR2: 1 | 物业服务中心 | 12月5日前", needs_review: []),
            ]
        )
    }

    func cardAttachmentPreviewPDF(_ cardId: String, attachmentId: String) async throws -> Data {
        let minimalPDF = "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 595 842]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n184\n%%EOF\n"
        return Data(minimalPDF.utf8)
    }

    func cardEvidenceImage(_ cardId: String, attachmentId: String, unit: String) async throws -> Data {
        // Minimal 1x1 PNG bytes
        Data([
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
            0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
            0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00,
            0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
            0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
            0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ])
    }

    func oaSearch(query: String, workcode: String?, scope: String, dateRange: String, dateFrom: String?, dateTo: String?, level: String?, page: Int) async throws -> OaSearchResponse {
        OaSearchResponse(
            total: 1,
            page: page,
            page_size: 10,
            has_more: false,
            items: [
                OaSearchItem(
                    request_id: "27127777",
                    title: "灵武市人民政府办公室关于印发《灵武市电动汽车充（换）电基础设施建设运营管理暂行办法》的通知",
                    creator: "灵武市住建局收文员",
                    created_at: "2026-12-03",
                    received_at: nil,
                    operated_at: "2026-12-04",
                    current_node: "办理",
                    status: "办理",
                    workflow_name: "灵武市_住房和城乡建设局_收文",
                    level: "正常",
                    unoperators: "刘靖宇 金晓敏"
                ),
            ]
        )
    }

    func oaDocument(_ requestId: String) async throws -> OaDocumentDetailResponse {
        OaDocumentDetailResponse(
            request_id: requestId,
            title: "灵武市人民政府办公室关于印发《灵武市电动汽车充（换）电基础设施建设运营管理暂行办法》的通知",
            workflow_name: "灵武市_住房和城乡建设局_收文",
            fields: ["标题": "电动汽车充（换）电基础设施建设运营管理暂行办法", "当前节点": "办理"],
            current_node: "办理",
            actionable: false,
            opinions: [CardOpinionEntry(log_id: "l1", user_id: "u1", user: "办公室", department: "综合科", node: "拟办", operation: "提交", at: "2026-12-03 10:00", text: "呈领导阅示。")],
            attachments: [CardAttachmentMeta(attachment_id: "\(requestId):file:1", name: "附件1.ofd", field: "附件", downloadable: true)]
        )
    }

    func oaAttachmentReader(_ requestId: String, attachmentId: String, offset: Int?, limit: Int?, fromPage: Int?) async throws -> AttachmentReaderResponse {
        try await cardAttachmentReader("mock", attachmentId: attachmentId, offset: offset, limit: limit, fromPage: fromPage)
    }

    func oaAttachmentPreviewPDF(_ requestId: String, attachmentId: String) async throws -> Data {
        try await cardAttachmentPreviewPDF("mock", attachmentId: attachmentId)
    }

    func oaEvidenceImage(_ requestId: String, attachmentId: String, unit: String) async throws -> Data {
        try await cardEvidenceImage("mock", attachmentId: attachmentId, unit: unit)
    }

    func updateArchive(_ cardId: String, archive: Archive, excluded: Bool) async throws -> CardRow {
        try lock.withLock {
            guard let idx = cardsList.firstIndex(where: { $0.card_id == cardId }) else {
                throw APIError.server(code: "NOT_FOUND", message: "卡片不存在", status: 404)
            }
            let c = cardsList[idx]
            let updated = CardRow(
                card_id: c.card_id,
                batch_id: c.batch_id,
                seq: c.seq,
                request_id: c.request_id,
                title: c.title,
                received_at: c.received_at,
                sender: c.sender,
                status: c.status,
                card: c.card,
                draft_opinion: c.draft_opinion,
                final_opinion: c.final_opinion,
                error: c.error,
                operation_id: c.operation_id,
                usage: c.usage,
                archive: archive,
                archive_status: excluded ? "excluded" : "pending",
                updated_at: Date().timeIntervalSince1970 * 1000
            )
            cardsList[idx] = updated
            return updated
        }
    }

    func commitArchive(_ cardId: String) async throws -> CardRow {
        try lock.withLock {
            guard let idx = cardsList.firstIndex(where: { $0.card_id == cardId }) else {
                throw APIError.server(code: "NOT_FOUND", message: "卡片不存在", status: 404)
            }
            let c = cardsList[idx]
            let updated = CardRow(
                card_id: c.card_id,
                batch_id: c.batch_id,
                seq: c.seq,
                request_id: c.request_id,
                title: c.title,
                received_at: c.received_at,
                sender: c.sender,
                status: c.status,
                card: c.card,
                draft_opinion: c.draft_opinion,
                final_opinion: c.final_opinion,
                error: c.error,
                operation_id: c.operation_id,
                usage: c.usage,
                archive: c.archive,
                archive_status: "committed",
                updated_at: Date().timeIntervalSince1970 * 1000
            )
            cardsList[idx] = updated
            return updated
        }
    }

    func recheck(_ cardId: String) async throws -> CardRow {
        try throwIfNetworkError()
        try throwIfLoginRequired()
        return try lock.withLock {
            guard let row = cardsList.first(where: { $0.card_id == cardId }) else {
                throw APIError.server(code: "NOT_FOUND", message: "卡片不存在", status: 404)
            }
            return row
        }
    }

    func entityHistory(names: [String], excludeRequestId: String?) async throws -> EntityHistoryResponse {
        EntityHistoryResponse(history: names.map {
            EntityHistoryEntry(name: $0, type: "org", count: 1, docs: [EntityHistoryDoc(request_id: "280001", title: "关联历史公文", at: 1_763_000_000_000)])
        })
    }

    func approve(cardIds: [String], reason: @Sendable (ApproveChallenge) -> String) async throws -> (ConfirmResult?, [ApproveChallenge.Rejected]) {
        let (items, rejected): ([ApproveChallenge.Item], [ApproveChallenge.Rejected]) = lock.withLock {
            var okItems: [ApproveChallenge.Item] = []
            var rejItems: [ApproveChallenge.Rejected] = []
            for id in cardIds {
                guard let c = cardsList.first(where: { $0.card_id == id }) else {
                    rejItems.append(.init(card_id: id, reason: "卡片不存在"))
                    continue
                }
                if c.uncertainTasks {
                    rejItems.append(.init(card_id: id, reason: "存在待核对督办事项"))
                    continue
                }
                okItems.append(.init(card_id: c.card_id, request_id: c.request_id, title: c.title, opinion: c.final_opinion ?? "已阅。"))
            }
            return (okItems, rejItems)
        }

        guard !items.isEmpty else {
            return (nil, rejected)
        }

        let ch = ApproveChallenge(
            challenge: .init(challenge_id: "ch_mock_1", payload: "mock_payload_\(items.count)", expires_at: 9_999_999_999_999),
            items: items,
            rejected: rejected
        )
        _ = try await deviceKeys.signApproval(Data("mock_payload".utf8), reason: reason(ch), biometric: biometricAuth)

        lock.withLock {
            let approvedIds = Set(items.map(\.card_id))
            cardsList = cardsList.map { c in
                guard approvedIds.contains(c.card_id) else { return c }
                return CardRow(
                    card_id: c.card_id,
                    batch_id: c.batch_id,
                    seq: c.seq,
                    request_id: c.request_id,
                    title: c.title,
                    received_at: c.received_at,
                    sender: c.sender,
                    status: "submitted",
                    card: c.card,
                    draft_opinion: c.draft_opinion,
                    final_opinion: c.final_opinion,
                    error: nil,
                    operation_id: "op_mock_\(c.card_id)",
                    usage: c.usage,
                    archive: c.archive,
                    archive_status: "committed",
                    updated_at: Date().timeIntervalSince1970 * 1000
                )
            }
        }
        return (ConfirmResult(preview_id: "pv_mock_1", count: items.count), rejected)
    }

    // MARK: - R3 Materials, Audio, Releases & Knowledge Base

    func assistantContents() async throws -> AssistantDraftIndex {
        try throwIfNetworkError()
        return lock.withLock { contentsIndex }
    }

    func assistantVersion(_ versionId: String) async throws -> AssistantVersion {
        try lock.withLock {
            guard let v = versionsById[versionId] else {
                throw APIError.server(code: "NOT_FOUND", message: "版本不存在", status: 404)
            }
            return v
        }
    }

    func assistantDraft(_ draftId: String) async throws -> AssistantDraftDetail {
        try lock.withLock {
            guard let d = draftsById[draftId] else {
                throw APIError.server(code: "NOT_FOUND", message: "草稿不存在", status: 404)
            }
            return d
        }
    }

    func editAssistantDraft(draftId: String, hash: String, draft: DraftContentPayload) async throws -> AssistantHash {
        AssistantHash(hash: "hash_d1_updated")
    }

    func confirmAssistantDraft(draftId: String, hash: String) async throws -> AssistantConfirmation {
        AssistantConfirmation(confirmed: true)
    }

    func assistantRelease(_ releaseId: String) async throws -> AssistantReleaseDetail {
        try lock.withLock {
            guard let r = releasesById[releaseId] else {
                throw APIError.server(code: "NOT_FOUND", message: "发布单不存在", status: 404)
            }
            return r
        }
    }

    func transcribeLocalAudio(base64Audio: String, format: String, name: String?) async throws -> LocalAudioTranscribeResult {
        LocalAudioTranscribeResult(text: "离线转写结果文本", duration_s: 12.5, save_id: "save_mock_1")
    }

    func saveLocalAudio(saveId: String) async throws -> AudioSaveResult {
        AudioSaveResult(version_id: "ver_1")
    }

    func importFeishuMinutes(url: String) async throws -> FeishuImportResult {
        FeishuImportResult(version_id: "ver_1")
    }

    func scanAudioInbox(inboxId: String) async throws -> JobEnqueuedResult {
        JobEnqueuedResult(job_id: "job_scan_1")
    }

    func transcribeGeminiAudio(base64Audio: String, format: String, startSegment: Int) async throws -> GeminiAudioResult {
        GeminiAudioResult(text: "云端转写结果", model: "gemini-2.5-flash", segments: 1, missingSegments: [], nextSegment: nil, stopped: nil)
    }

    func analyzeRecording(versionId: String) async throws -> RecordingAnalysisResult {
        RecordingAnalysisResult(
            tasks: [RecordingSuggestedTask(item: "报送排查汇总", units: ["住建科"], deadline: "2026-12-05", unitId: "u1", quote: "请住建科本周完成燃气安全排查。")],
            taskReason: "识别到明确交办事项",
            omittedTasks: 0,
            minutes: RecordingMinutesRecommendation(recommended: true, reason: "含任务分工", draft: "## 会议纪要\n请住建科落实排查。"),
            knowledge: RecordingRecommendation(recommended: true, reason: "可入库会议与录音记录"),
            publication: RecordingPublicationSuggestion(title: "2026-11-26 安全专题会纪要", domains: ["城市安全"], keywords: ["燃气安全"])
        )
    }

    func stageRecordingTasks(versionId: String, tasks: [RecordingSuggestedTask]) async throws -> OkResult {
        OkResult(ok: true)
    }

    func proposeRelease(versionId: String) async throws -> JobEnqueuedResult {
        JobEnqueuedResult(job_id: "job_propose_1")
    }

    func prepareRelease(versionId: String, payload: ReleasePayload) async throws -> PreparedReleaseResult {
        PreparedReleaseResult(release_id: "rel_1", hash: "hash_r1", payload: payload)
    }

    func prepareTranscriptRelease(versionId: String, metadata: TranscriptPublicationMetadata) async throws -> PreparedReleaseResult {
        let payload = ReleasePayload(
            collection: metadata.collection,
            title: metadata.title,
            time: metadata.time,
            domains: metadata.domains,
            source: metadata.source,
            keywords: metadata.keywords,
            text: "转写正文"
        )
        return PreparedReleaseResult(release_id: "rel_1", hash: "hash_r1", payload: payload)
    }

    func extractOaCard(cardId: String) async throws -> ExtractedOaCardBundle {
        ExtractedOaCardBundle(
            card_id: cardId,
            request_id: "280101",
            title: "关于开展冬季燃气安全专项排查的通知",
            version_id: "ver_oa_1",
            completeness: "complete",
            warnings: [],
            summary_text: "要求各分管单位于12月5日前完成排查。",
            form: ExtractedFormPart(text: "来文单位：市住建局", chars: 9, truncated: false),
            attachments: [
                ExtractedAttachmentPart(
                    attachment_id: "att_1",
                    name: "附件1.pdf",
                    field: "附件",
                    downloadable: true,
                    format: "pdf",
                    expected_pages: 2,
                    unit_count: 2,
                    completeness: "complete",
                    completeness_reasons: [],
                    warnings: [],
                    chars: 23,
                    text: "请住建科牵头于12月5日前报送排查汇总表。",
                    error: nil
                ),
            ],
            assembled_text: "关于开展冬季燃气安全专项排查的通知\n请住建科牵头于12月5日前报送排查汇总表。"
        )
    }

    func prepareOaCardRelease(cardId: String, versionId: String?, payload: ReleasePayload) async throws -> PreparedReleaseResult {
        PreparedReleaseResult(release_id: "rel_oa_1", hash: "hash_oa_1", payload: payload)
    }

    func approveRelease(releaseId: String, hash: String) async throws -> ApproveReleaseResult {
        ApproveReleaseResult(job_id: "job_sync_1", status: "queued")
    }

    func syncStatus(jobId: String) async throws -> SyncStatusResult {
        SyncStatusResult(status: "done", error_code: nil, volumes: [SyncVolumeRef(seq: 1, document_id: "doc_pol_1")])
    }

    func jobResult(jobId: String) async throws -> JobResultResponse {
        JobResultResponse(job_id: jobId, status: "done", result_json: "{}")
    }

    func assistantVolumes() async throws -> CloudVolumesResponse {
        try throwIfNetworkError()
        return lock.withLock {
            CloudVolumesResponse(
                collections: ["政策与办事依据", "OA 公文与办理记录", "会议与录音记录"],
                volumes: volumesList
            )
        }
    }

    func kbList(status: String, domain: String?) async throws -> KbListResponse {
        try throwIfNetworkError()
        return lock.withLock {
            let filtered = kbDocs.filter { doc in
                (status == "all" || doc.status == status) && (domain == nil || doc.domains.contains(domain!))
            }
            return KbListResponse(docs: filtered, domains: ["城市安全", "住房保障"])
        }
    }

    func kbSearch(query: String, includeInactive: Bool) async throws -> KbSearchResponse {
        try throwIfNetworkError()
        return lock.withLock {
            let results = kbDocs
                .filter { includeInactive || $0.status == "active" }
                .filter { query.isEmpty || $0.title.localizedCaseInsensitiveContains(query) }
                .map { doc in
                    KbSearchResult(
                        doc_id: doc.doc_id,
                        title: doc.title,
                        doc_no: doc.doc_no,
                        issuer: doc.issuer,
                        issued_date: doc.issued_date,
                        status: doc.status,
                        superseded_by: doc.superseded_by,
                        domains: doc.domains,
                        points: doc.points,
                        snippets: [KbSearchSnippet(chunk_id: 0, source: "正文", location: "第3条", text: "餐饮场所须安装燃气泄漏报警装置。")]
                    )
                }
            return KbSearchResponse(results: results)
        }
    }

    func kbRead(docId: String, from: Int) async throws -> KbReadResponse {
        try lock.withLock {
            guard let doc = kbDocs.first(where: { $0.doc_id == docId }) else {
                throw APIError.server(code: "NOT_FOUND", message: "文档不存在", status: 404)
            }
            return KbReadResponse(
                doc: doc,
                chunks: [KbChunk(chunk_id: 0, source: "正文", location: "第3条", text: "餐饮场所须安装燃气泄漏报警装置。")],
                next_chunk: nil,
                total_chunks: 1
            )
        }
    }

    func kbUpdateStatus(docId: String, status: String) async throws -> KbDoc {
        try lock.withLock {
            guard let idx = kbDocs.firstIndex(where: { $0.doc_id == docId }) else {
                throw APIError.server(code: "NOT_FOUND", message: "文档不存在", status: 404)
            }
            let d = kbDocs[idx]
            let updated = KbDoc(
                doc_id: d.doc_id,
                request_id: d.request_id,
                title: d.title,
                doc_no: d.doc_no,
                issuer: d.issuer,
                issued_date: d.issued_date,
                effective_date: d.effective_date,
                expiry_date: d.expiry_date,
                status: status,
                superseded_by: d.superseded_by,
                supersedes: d.supersedes,
                domains: d.domains,
                points: d.points,
                text_status: d.text_status,
                created_by: d.created_by,
                created_at: d.created_at
            )
            kbDocs[idx] = updated
            return updated
        }
    }

    func kbRefill(docId: String) async throws -> KbDoc {
        try lock.withLock {
            guard let doc = kbDocs.first(where: { $0.doc_id == docId }) else {
                throw APIError.server(code: "NOT_FOUND", message: "文档不存在", status: 404)
            }
            return doc
        }
    }

    func kbAsk(question: String) async throws -> KbAnswer {
        KbAnswer(
            answer: "根据《城镇燃气安全专项整治工作指引》，餐饮场所须安装燃气泄漏报警装置。",
            citations: [KbCitation(doc_id: "kb_1", title: "城镇燃气安全专项整治工作指引", location: "第3条")],
            usage: TokenUsage(input: 450, output: 120)
        )
    }

    func kbExportMarkdown() async throws -> Data {
        Data("# 知识库导出\n\n- 城镇燃气安全专项整治工作指引\n".utf8)
    }

    func kbExportJson() async throws -> Data {
        Data(#"{"docs":[]}"#.utf8)
    }

    // MARK: - Smart Notebook Mock

    func kbNotebookStatus() async throws -> NotebookStatusResponse {
        NotebookStatusResponse(
            enabled: true,
            provider: "open-notebook",
            reachable: true,
            base_url: "http://127.0.0.1:5055",
            ui_url: "http://127.0.0.1:8502",
            cloud_docs_enabled: false,
            default_notebooks: NotebookDefaultsDTO(policy_id: "notebook:1", policy_name: "政策与办事依据", oa_id: "notebook:2", oa_name: "OA 公文与办理记录"),
            error: nil
        )
    }

    func kbNotebooks() async throws -> NotebookListResponse {
        NotebookListResponse(notebooks: [
            NotebookSummary(id: "notebook:1", name: "政策与办事依据", description: "默认政策本", archived: false, source_count: 1, note_count: 1, is_default: "policy", created_at: nil, updated_at: nil),
            NotebookSummary(id: "notebook:2", name: "OA 公文与办理记录", description: "默认公文本", archived: false, source_count: 0, note_count: 0, is_default: "oa", created_at: nil, updated_at: nil),
        ])
    }

    func kbCreateNotebook(name: String, description: String) async throws -> NotebookSingleResponse {
        NotebookSingleResponse(notebook: NotebookSummary(id: "notebook:new", name: name, description: description, archived: false, source_count: 0, note_count: 0, is_default: nil, created_at: nil, updated_at: nil))
    }

    func kbSources(notebookId: String?) async throws -> NotebookSourceListResponse {
        NotebookSourceListResponse(sources: [
            NotebookSource(id: "source:1", notebook_ids: [notebookId ?? "notebook:1"], title: "城镇燃气安全专项整治工作指引", source_type: "text", status: "ready", created_at: nil, updated_at: nil, doc_id: "kb_1", request_id: "req_1", doc_no: "住建安〔2026〕3号", issuer: "市住建局", effective_date: "2026-01-01", expiry_date: nil, doc_status: "active", superseded_by: nil, is_obsolete: false),
        ])
    }

    func kbSourceDetail(_ sourceId: String) async throws -> NotebookSourceDetail {
        NotebookSourceDetail(id: sourceId, notebook_ids: ["notebook:1"], title: "城镇燃气安全专项整治工作指引", source_type: "text", status: "ready", full_text: "第三条 餐饮场所须安装燃气泄漏报警装置。", topics: ["燃气安全"], insights: [], url: nil, doc_id: "kb_1", request_id: "req_1", doc_no: "住建安〔2026〕3号", issuer: "市住建局", effective_date: "2026-01-01", expiry_date: nil, doc_status: "active", superseded_by: nil, is_obsolete: false)
    }

    func kbAddTextSource(notebookId: String, title: String, content: String) async throws -> NotebookSourceSingleResponse {
        NotebookSourceSingleResponse(source: NotebookSource(id: "source:new", notebook_ids: [notebookId], title: title, source_type: "text", status: "ready", created_at: nil, updated_at: nil, doc_id: nil, request_id: nil, doc_no: nil, issuer: nil, effective_date: nil, expiry_date: nil, doc_status: nil, superseded_by: nil, is_obsolete: false))
    }

    func kbAddUrlSource(notebookId: String, url: String, title: String?) async throws -> NotebookSourceSingleResponse {
        try await kbAddTextSource(notebookId: notebookId, title: title ?? url, content: url)
    }

    func kbAddFileSource(notebookId: String, filename: String, mimeType: String, data: Data, title: String?) async throws -> NotebookSourceSingleResponse {
        try await kbAddTextSource(notebookId: notebookId, title: title ?? filename, content: "")
    }

    func kbUnlinkSource(notebookId: String, sourceId: String) async throws -> OkResult { OkResult(ok: true) }

    func kbSessions(notebookId: String) async throws -> KBSessionListResponse { KBSessionListResponse(sessions: []) }
    func kbSessionDetail(_ sessionId: String) async throws -> KBChatSession {
        KBChatSession(id: sessionId, notebook_id: "notebook:1", title: "测试对话", created_at: nil, updated_at: nil, messages: [])
    }
    func kbDeleteSession(_ sessionId: String) async throws -> OkResult { OkResult(ok: true) }

    func kbChatStream(_ req: NotebookAskRequest, onDelta: @escaping @Sendable (String) -> Void) async throws -> NotebookAskResult {
        let answer = "依据《城镇燃气安全专项整治工作指引》（住建安〔2026〕3号），餐饮场所须安装燃气泄漏报警装置。"
        onDelta(answer)
        return NotebookAskResult(
            session_id: req.session_id ?? "chat:1",
            answer: answer,
            citations: [KBCitation(index: 1, source_id: "source:1", title: "城镇燃气安全专项整治工作指引", excerpt: "餐饮场所须安装燃气泄漏报警装置。", location: "第3条", doc_id: "kb_1", doc_no: "住建安〔2026〕3号", doc_status: "active", superseded_by: nil, is_obsolete: false)],
            mode: KBScenarioMode(rawValue: req.mode) ?? .policyQA,
            global: req.global,
            obsolete_warnings: []
        )
    }

    func kbNotes(notebookId: String?) async throws -> KBNoteListResponse {
        KBNoteListResponse(notes: [KBNote(id: "note:1", notebook_id: notebookId, title: "燃气口径摘要", content: "须安装泄漏报警装置。", note_type: "ai", created_at: nil, updated_at: nil)])
    }
    func kbCreateNote(notebookId: String, title: String, content: String, noteType: String) async throws -> KBNoteSingleResponse {
        KBNoteSingleResponse(note: KBNote(id: "note:new", notebook_id: notebookId, title: title, content: content, note_type: noteType, created_at: nil, updated_at: nil))
    }
    func kbUpdateNote(noteId: String, title: String?, content: String?) async throws -> KBNoteSingleResponse {
        KBNoteSingleResponse(note: KBNote(id: noteId, notebook_id: "notebook:1", title: title ?? "笔记", content: content ?? "", note_type: "human", created_at: nil, updated_at: nil))
    }
    func kbDeleteNote(noteId: String) async throws -> OkResult { OkResult(ok: true) }
    func kbPromoteNote(noteId: String, notebookId: String) async throws -> NotebookSourceSingleResponse {
        try await kbAddTextSource(notebookId: notebookId, title: "【沉淀笔记】燃气口径摘要", content: "须安装泄漏报警装置。")
    }

    func kbPodcasts() async throws -> KBPodcastListResponse { KBPodcastListResponse(episodes: []) }
    func kbGeneratePodcast(notebookId: String?, sourceIds: [String]?, episodeName: String, instructions: String?) async throws -> KBPodcastSingleResponse {
        KBPodcastSingleResponse(episode: KBPodcastEpisode(id: "ep:1", name: episodeName, notebook_id: notebookId, status: "queued", audio_available: false, audio_url: nil, error: nil, created_at: nil))
    }
    func kbPodcastAudioData(episodeId: String) async throws -> Data { Data() }
    func kbCreateTaskFromAnswer(_ req: KBToTaskRequest) async throws -> KBToTaskResponse {
        let task = TaskRow(task_id: "t_kb_1", request_id: "kb_1", source_title: req.source_title ?? "知识库问答", item: req.item, units: req.units, direction: req.direction, deadline: req.deadline, deadline_text: nil, quote: req.quote, source: "知识库问答", status: "open", progress: [], created_at: 0, updated_at: 0, due: "later")
        return KBToTaskResponse(task: task)
    }
    func kbMigrateToNotebook() async throws -> KBMigrationReport {
        KBMigrationReport(total: 1, created: 1, updated: 0, skipped: 0, errors: [])
    }

    // MARK: - R4 Tasks, Meetings, Weekly, Usage, Settings, Devices & Google Setup

    func tasks(status: String) async throws -> TaskList {
        try await tasks(status: status, direction: nil, unit: nil)
    }

    func tasks(status: String, direction: String?, unit: String?) async throws -> TaskList {
        try throwIfNetworkError()
        try throwIfLoginRequired()
        return lock.withLock {
            let filtered = tasksList.filter { row in
                let statusMatch: Bool
                switch status {
                case "all": statusMatch = true
                case "open": statusMatch = (row.status == "open" || row.status == "doing")
                case "closed": statusMatch = (row.status == "done" || row.status == "cancelled")
                default: statusMatch = (row.status == status)
                }
                let dirMatch = direction == nil || direction!.isEmpty || row.direction == direction
                let unitMatch = unit == nil || unit!.isEmpty || row.units.contains(unit!)
                return statusMatch && dirMatch && unitMatch
            }
            return TaskList(
                source: scenarios.contains(.googleTasksSource) ? "google_tasks" : "local",
                tasks: filtered,
                units: ["住建科", "城管办", "公用事业科", "物业科", "应急办"]
            )
        }
    }

    @discardableResult
    func updateTask(_ id: String, progress: String?, status: String?) async throws -> TaskUpdateResponse {
        try await updateTaskItem(id, status: status, deadline: .unchanged, progress: progress, item: nil, units: nil)
    }

    @discardableResult
    func updateTaskItem(
        _ id: String,
        status: String?,
        deadline: PatchValue<String>,
        progress: String?,
        item: String?,
        units: [String]?
    ) async throws -> TaskUpdateResponse {
        try lock.withLock {
            guard let idx = tasksList.firstIndex(where: { $0.task_id == id }) else {
                throw APIError.server(code: "NOT_FOUND", message: "督办事项不存在", status: 404)
            }
            let current = tasksList[idx]
            let newStatus = status ?? current.status
            let newDeadline: String?
            switch deadline {
            case .unchanged: newDeadline = current.deadline
            case .null: newDeadline = nil
            case .value(let v): newDeadline = v
            }
            var newProgress = current.progress
            if let progress, !progress.isEmpty {
                newProgress.append(TaskProgress(at: Date().timeIntervalSince1970 * 1000, by: "tester@example.com", text: progress))
            }
            let newDue = (newStatus == "done" || newStatus == "cancelled") ? "closed" : (current.due == "closed" ? "later" : current.due)
            let updated = TaskRow(
                task_id: current.task_id,
                request_id: current.request_id,
                source_title: current.source_title,
                item: item ?? current.item,
                units: units ?? current.units,
                direction: current.direction,
                deadline: newDeadline,
                deadline_text: current.deadline_text,
                quote: current.quote,
                source: current.source,
                status: newStatus,
                progress: newProgress,
                created_at: current.created_at,
                updated_at: Date().timeIntervalSince1970 * 1000,
                due: newDue
            )
            tasksList[idx] = updated
            return TaskUpdateResponse(ok: true, task: updated)
        }
    }

    func meetings() async throws -> MeetingListResponse {
        MeetingListResponse(meetings: [
            MeetingRow(
                request_id: "280101",
                source_title: "冬季安全工作部署会",
                time_text: "11月27日 09:30",
                date: "2026-11-27",
                place: "市政府 302 会议室",
                requirements: "分管科室负责人参会",
                created_at: 1_764_150_000_000
            ),
        ])
    }

    func weekly(week: String?) async throws -> WeeklyData {
        try throwIfNetworkError()
        return WeeklyData(
            week: week ?? "2026-11-23",
            range: .init(from: "2026-11-23", to: "2026-11-29"),
            reviewed: 8,
            submitted: [.init(request_id: "280103", title: "关于报送第三季度老旧小区改造进展的通知", opinion: "同意，请住建科按期报送。")],
            new_policies: [.init(doc_id: "kb_1", title: "城镇燃气安全专项整治工作指引", doc_no: "建城〔2026〕12号")],
            new_tasks: [.init(task_id: "task_soon_1", item: "督导供热企业落实备煤储气计划", units: ["公用事业科", "住建科"], deadline: "2026-11-28", direction: "down")],
            closed_tasks: [.init(task_id: "task_done_1", item: "完成主城区隐患井盖更换")],
            progress: [],
            due_this_week: [],
            overdue: scenarios.contains(.weeklyZeroOverdue)
                ? []
                : [.init(task_id: "task_overdue_1", item: "报送安置房验收问题整改清单", units: ["住建科"], deadline: "2026-11-24")],
            hot_entities: [.init(name: "住建科", count: 4)],
            meetings: [.init(title: "冬季安全工作部署会", date: "2026-11-27", place: "302室")],
            summary: "本周累计批阅 8 件公文，重点推进燃气与供暖安全专项工作。"
        )
    }

    func weeklyMarkdown(week: String?) async throws -> Data {
        Data("# 工作周报\n\n本周批阅 8 件。\n".utf8)
    }

    func summarizeWeekly(week: String?) async throws -> WeeklyData {
        try await weekly(week: week)
    }

    func usage(days: Int) async throws -> UsageStatsResponse {
        try throwIfNetworkError()
        if scenarios.contains(.zeroUsage) {
            return UsageStatsResponse(days: days, docs: 0, models: [], top: [])
        }
        return UsageStatsResponse(
            days: days,
            docs: 12,
            models: [
                UsageModelStat(model: "claude-sonnet-4-5", docs: 12, ok: 12, input: 14_500, output: 3_600, avg_input: 1_208, avg_output: 300, success_rate: 100),
            ],
            top: [
                UsageTopItem(request_id: "280101", title: "关于开展冬季燃气安全专项排查的通知", model: "claude-sonnet-4-5", input: 1850, output: 420, total: 2270, at: 1_764_160_000_000),
            ]
        )
    }

    func calendarIcs() async throws -> Data {
        Data("BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR\n".utf8)
    }

    func summarizeStyle() async throws -> StyleSummaryResult {
        try throwIfNetworkError()
        if scenarios.contains(.fewStyleEdits) {
            throw APIError.server(code: "TOO_FEW_EDITS", message: "可学习的修改记录太少", status: 400)
        }
        return StyleSummaryResult(rules: ["批示简洁明确，落实责任单位与时限"], edits: 15, changed: 3)
    }

    func settings() async throws -> SettingsViewResponse {
        try throwIfNetworkError()
        return lock.withLock { settingsState }
    }

    func updateSettings(_ patch: SettingsPatch) async throws -> SettingsViewResponse {
        try throwIfNetworkError()
        if lock.withLock({ batchRunning }) {
            throw APIError.server(
                code: "LOCK_BUSY",
                message: "批阅进行中，不能修改模型设置",
                status: 409,
                retryable: false,
                needsUserAction: false
            )
        }
        return lock.withLock {
            if let model = patch.llm?.model { settingsState.llm.model = model }
            if let role = patch.context?.role { settingsState.context.role = role }
            if let units = patch.context?.supervised_units { settingsState.context.supervised_units = units }
            if let paddleEnabled = patch.ocr?.paddle?.enabled { settingsState.ocr.paddle.enabled = paddleEnabled }
            return settingsState
        }
    }

    func setApiKey(env: String, key: String) async throws -> SettingsViewResponse {
        lock.withLock {
            settingsState.keys[env] = key.isEmpty ? "none" : "saved"
            return settingsState
        }
    }

    func testSettings() async throws -> SettingsTestResult {
        SettingsTestResult(ok: true, ms: 128, message: "Mock 模型连通性测试通过")
    }

    func devices() async throws -> DeviceListResponse {
        lock.withLock { DeviceListResponse(devices: devicesList) }
    }

    func createPairing() async throws -> DevicePairingResponse {
        DevicePairingResponse(
            expires_at: Date().addingTimeInterval(300).timeIntervalSince1970 * 1000,
            payload: #"{"v":1,"url":"https://mock-oa.local","code":"MOCK9999"}"#,
            svg: "<svg></svg>"
        )
    }

    func revokeDevice(_ deviceId: String) async throws -> OkResult {
        lock.withLock {
            devicesList.removeAll { $0.device_id == deviceId }
        }
        return OkResult(ok: true)
    }

    func testPush() async throws -> TestPushResponse {
        TestPushResponse(sent: 1, failed: 0)
    }

    func googleDocsSetupStatus() async throws -> GoogleSetupStatus {
        GoogleSetupStatus(authorized: true, pending: false, url: nil, sync_enabled: true, active: true)
    }

    func googleTasksSetupStatus() async throws -> GoogleSetupStatus {
        GoogleSetupStatus(authorized: false, pending: false, url: nil, sync_enabled: false, active: false)
    }
}
