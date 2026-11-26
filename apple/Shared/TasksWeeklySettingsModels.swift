// R4 Tasks, Meetings, Weekly Report, Model Usage, Unified Settings, Devices, and Google Setup DTOs.
import Foundation

// MARK: - Supervision Ledger & Meetings

struct TaskProgress: Codable, Hashable, Sendable {
    let at: Double
    let by: String
    let text: String
    let src: String?

    init(at: Double, by: String, text: String, src: String? = nil) {
        self.at = at
        self.by = by
        self.text = text
        self.src = src
    }
}

struct TaskRow: Codable, Hashable, Identifiable, Sendable {
    var id: String { task_id }
    let task_id: String
    let request_id: String
    let source_title: String
    let item: String
    let units: [String]
    let direction: String
    let deadline: String?
    let deadline_text: String?
    let quote: String?
    let source: String?
    let status: String
    let progress: [TaskProgress]
    let created_at: Double?
    let updated_at: Double?
    let due: String

    var statusText: String {
        ["open": "待办", "doing": "办理中", "done": "已办结", "cancelled": "已取消"][status] ?? status
    }
}

struct TaskList: Codable, Sendable {
    let source: String?
    let tasks: [TaskRow]
    let units: [String]
}

/// Handles both Google Tasks (`{ "ok": true }`) and local SQLite ledger (`TaskRow`) responses.
struct TaskUpdateResponse: Codable, Sendable {
    let ok: Bool?
    let task: TaskRow?

    init(ok: Bool? = nil, task: TaskRow? = nil) {
        self.ok = ok
        self.task = task
    }

    init(from decoder: Decoder) throws {
        if let row = try? TaskRow(from: decoder) {
            self.task = row
            self.ok = true
            return
        }
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try container.decodeIfPresent(Bool.self, forKey: .ok)
        self.task = nil
    }

    func encode(to encoder: Encoder) throws {
        if let task {
            try task.encode(to: encoder)
        } else {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encodeIfPresent(ok, forKey: .ok)
        }
    }

    private enum CodingKeys: String, CodingKey {
        case ok
    }
}

struct MeetingRow: Codable, Hashable, Sendable {
    let request_id: String
    let source_title: String
    let time_text: String?
    let date: String?
    let place: String?
    let requirements: String?
    let created_at: Double?
}

struct MeetingListResponse: Codable, Sendable {
    let meetings: [MeetingRow]
}

// MARK: - Weekly Report & Model Usage

struct WeeklyData: Codable, Hashable, Sendable {
    struct Range: Codable, Hashable, Sendable {
        let from: String
        let to: String
    }

    struct SubmittedItem: Codable, Hashable, Sendable {
        let request_id: String
        let title: String
        let opinion: String?
    }

    struct PolicyItem: Codable, Hashable, Sendable {
        let doc_id: String
        let title: String
        let doc_no: String?
    }

    struct TaskItem: Codable, Hashable, Sendable {
        let task_id: String
        let item: String
        let units: [String]
        let deadline: String?
        let direction: String
    }

    struct ClosedTaskItem: Codable, Hashable, Sendable {
        let task_id: String
        let item: String
    }

    struct ProgressItem: Codable, Hashable, Sendable {
        let task_id: String
        let item: String
        let text: String
    }

    struct DueTaskItem: Codable, Hashable, Sendable {
        let task_id: String
        let item: String
        let units: [String]
        let deadline: String?
    }

    struct HotEntity: Codable, Hashable, Sendable {
        let name: String
        let count: Int
    }

    struct MeetingItem: Codable, Hashable, Sendable {
        let title: String
        let date: String?
        let place: String?
    }

    let week: String
    let range: Range
    let reviewed: Int
    let submitted: [SubmittedItem]
    let new_policies: [PolicyItem]
    let new_tasks: [TaskItem]
    let closed_tasks: [ClosedTaskItem]
    let progress: [ProgressItem]
    let due_this_week: [DueTaskItem]
    let overdue: [DueTaskItem]
    let hot_entities: [HotEntity]
    let meetings: [MeetingItem]
    let summary: String?
}

struct UsageModelStat: Codable, Hashable, Sendable {
    let model: String
    let docs: Int
    let ok: Int
    let input: Int
    let output: Int
    let avg_input: Int
    let avg_output: Int
    let success_rate: Int
}

struct UsageTopItem: Codable, Hashable, Sendable {
    let request_id: String
    let title: String
    let model: String
    let input: Int
    let output: Int
    let total: Int
    let at: Double
}

struct UsageStatsResponse: Codable, Sendable {
    let days: Int
    let docs: Int
    let models: [UsageModelStat]
    let top: [UsageTopItem]
}

// MARK: - Unified Settings

struct SettingsViewResponse: Codable, Sendable {
    struct ClaudeCodeSettings: Codable, Hashable, Sendable {
        var cli_path: String
        var model: String
        var timeout_ms: Int
        var use_subscription: Bool
    }

    struct AntigravitySettings: Codable, Hashable, Sendable {
        var cli_path: String
        var model: String
        var timeout_ms: Int
    }

    struct LLMSettings: Codable, Hashable, Sendable {
        var provider: String
        var model: String
        var base_url: String
        var api_key_env: String
        var max_steps: Int
        var tool_result_chars: Int
        var total_chars: Int
        var claude_code: ClaudeCodeSettings
        var antigravity: AntigravitySettings
    }

    struct ContextSettings: Codable, Hashable, Sendable {
        var role: String
        var supervised_units: [String]
        var domains: [String]
        var style_rules: [String]
        var default_opinion_when_no_task: String
    }

    struct PaddleSettings: Codable, Hashable, Sendable {
        var enabled: Bool
        var max_pages_per_attachment: Int
        var available: Bool?
    }

    struct OCRSettings: Codable, Hashable, Sendable {
        var paddle: PaddleSettings
    }

    struct ReadonlySettings: Codable, Hashable, Sendable {
        let allowed_logins: [String]
        let allowed_origins: [String]
        let oa_base_url: String
        let cdp_endpoint: String
        let data_dir: String
        let config_file: String
    }

    struct SecuritySystemInfo: Codable, Hashable, Sendable {
        let enabled: Bool
        let processing_mode: String
        let trusted_devices_count: Int
        let public_sources_count: Int
    }

    struct InternalLLMInfo: Codable, Hashable, Sendable {
        let configured: Bool
        let base_url: String
        let model: String
    }

    struct AudioSystemInfo: Codable, Hashable, Sendable {
        let enabled: Bool
        let inboxes: [String]
        let ffprobe_exists: Bool
    }

    struct ASRSystemInfo: Codable, Hashable, Sendable {
        let python_configured: Bool
        let python_exists: Bool
        let models_exists: Bool
    }

    struct CloudSystemInfo: Codable, Hashable, Sendable {
        let enabled: Bool
        let collection: String
    }

    struct SchedulerSystemInfo: Codable, Hashable, Sendable {
        let enabled: Bool
    }

    struct RemindersSystemInfo: Codable, Hashable, Sendable {
        let enabled: Bool
        let daily_at: String
        let advance_days: Int
        let meeting_minutes: Int
    }

    struct PushSystemInfo: Codable, Hashable, Sendable {
        let enabled: Bool
        let daily_at: String
    }

    struct BackupSystemInfo: Codable, Hashable, Sendable {
        let keep: Int
    }

    struct SystemStatusInfo: Codable, Hashable, Sendable {
        let security: SecuritySystemInfo
        let internal_llm: InternalLLMInfo
        let audio: AudioSystemInfo
        let asr: ASRSystemInfo
        let cloud: CloudSystemInfo
        let scheduler: SchedulerSystemInfo
        let reminders: RemindersSystemInfo
        let push: PushSystemInfo
        let backup: BackupSystemInfo
    }

    struct RuntimeStatusInfo: Codable, Hashable, Sendable {
        let claude_cli_exists: Bool
        let agy_cli_exists: Bool
        let reviewer: String
    }

    var llm: LLMSettings
    var keys: [String: String]
    var context: ContextSettings
    var ocr: OCRSettings
    let readonly: ReadonlySettings
    let system: SystemStatusInfo
    let status: RuntimeStatusInfo
}

struct SettingsPatch: Encodable, Sendable {
    struct ClaudeCodePatch: Encodable, Sendable {
        var cli_path: String?
        var model: String?
        var timeout_ms: Int?
        var use_subscription: Bool?
    }

    struct AntigravityPatch: Encodable, Sendable {
        var cli_path: String?
        var model: String?
        var timeout_ms: Int?
    }

    struct LLMPatch: Encodable, Sendable {
        var provider: String?
        var model: String?
        var base_url: String?
        var api_key_env: String?
        var max_steps: Int?
        var tool_result_chars: Int?
        var total_chars: Int?
        var claude_code: ClaudeCodePatch?
        var antigravity: AntigravityPatch?
    }

    struct ContextPatch: Encodable, Sendable {
        var role: String?
        var supervised_units: [String]?
        var domains: [String]?
        var style_rules: [String]?
        var default_opinion_when_no_task: String?
    }

    struct PaddlePatch: Encodable, Sendable {
        var enabled: Bool?
        var max_pages_per_attachment: Int?
    }

    struct OCRPatch: Encodable, Sendable {
        var paddle: PaddlePatch?
    }

    var llm: LLMPatch?
    var context: ContextPatch?
    var ocr: OCRPatch?
}

struct SettingsTestResult: Codable, Sendable {
    let ok: Bool
    let ms: Int
    let message: String
}

struct StyleSummaryResult: Codable, Sendable {
    let rules: [String]
    let edits: Int
    let changed: Int
}

// MARK: - Devices & Google Setup

struct DeviceRow: Codable, Hashable, Identifiable, Sendable {
    var id: String { device_id }
    let device_id: String
    let name: String
    let platform: String
    let created_by: String
    let created_at: Double
    let last_seen_at: Double?
    let revoked_at: Double?
    let push: Bool
    let push_env: String?
    let restricted_access: Int?
}

struct DeviceListResponse: Codable, Sendable {
    let devices: [DeviceRow]
}

struct DevicePairingResponse: Codable, Sendable {
    let expires_at: Double
    let payload: String
    let svg: String
}

struct TestPushResponse: Codable, Sendable {
    let sent: Int
    let failed: Int
}

struct GoogleSetupStatus: Codable, Hashable, Sendable {
    let authorized: Bool
    let pending: Bool
    let url: String?
    let sync_enabled: Bool?
    let active: Bool?
}
