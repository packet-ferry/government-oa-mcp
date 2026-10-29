// 与服务端接口对应的数据模型（字段名与服务端 JSON 一致）。
import Foundation

struct Relevance: Codable, Hashable, Sendable {
    let units: [String]
    let has_task: Bool
    let reason: String
}

struct Evidence: Codable, Hashable, Sendable {
    let source: String
    let location: String
    let quote: String
}

struct ArchiveTask: Codable, Hashable, Sendable {
    var item: String
    var units: [String]
    var direction: String
    var deadline: String?
    var deadline_text: String?
    var quote: String?
    var source: String?
    var uncertain: Bool?
}

struct Archive: Codable, Hashable, Sendable {
    var handling: [String]
    var domains: [String]
    var tasks: [ArchiveTask]
}

struct CardContent: Codable, Hashable, Sendable {
    let summary: String
    let relevance: Relevance
    let evidence: [Evidence]
    let opinion: String
    let completeness_notes: String
    let needs_human_check: [String]
}

struct CardRow: Codable, Hashable, Identifiable, Sendable {
    var id: String { card_id }
    let card_id: String
    let batch_id: String
    let seq: Int
    let request_id: String
    let title: String
    let received_at: String?
    let sender: String?
    let status: String
    let card: CardContent?
    let draft_opinion: String?
    let final_opinion: String?
    let error: String?
    let archive: Archive?
    let archive_status: String?
    let updated_at: Double

    var statusText: String {
        switch status {
        case "queued": return "排队中"
        case "reviewing": return "批阅中"
        case "ready": return "待批准"
        case "failed": return "批阅失败"
        case "submitting": return "提交中"
        case "submitted": return "已提交"
        case "submit_failed": return "未提交"
        case "unknown": return "待核验"
        case "skipped": return "已跳过"
        default: return status
        }
    }

    var approvable: Bool { (status == "ready" || status == "submit_failed") && !(final_opinion ?? "").isEmpty }
    var uncertainTasks: Bool { archive_status != "excluded" && (archive?.tasks.contains { ($0.uncertain ?? false) || $0.units.isEmpty } ?? false) }
}

struct BatchInfo: Codable, Hashable, Identifiable, Sendable {
    var id: String { batch_id }
    let batch_id: String
    let created_at: Double
    let status: String
    let limit_n: Int
    let model: String?
    let note: String?
}

struct BatchList: Codable, Sendable {
    let batches: [BatchInfo]
    let running: String?
}

struct BatchDetail: Codable, Sendable {
    let batch: BatchInfo
    let cards: [CardRow]
}

struct Reminders: Codable, Hashable, Sendable {
    let overdue: Int
    let soon: Int
    let open: Int
}

struct MeInfo: Codable, Sendable {
    struct Device: Codable, Sendable { let device_id: String; let name: String; let platform: String }
    let user: String
    let device: Device
    let model: String
    let running_batch: String?
    let reminders: Reminders
}

struct TaskProgress: Codable, Hashable, Sendable {
    let at: Double
    let by: String
    let text: String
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
    let status: String
    let progress: [TaskProgress]
    let due: String

    var statusText: String { ["open": "待办", "doing": "办理中", "done": "已办结", "cancelled": "已取消"][status] ?? status }
}

struct TaskList: Codable, Sendable {
    let tasks: [TaskRow]
    let units: [String]
}

struct LoginStep: Codable, Sendable {
    let state: String
    let message: String?
    let otp_sent: Bool?
}

struct LoginResponse: Codable, Sendable { let login: LoginStep? }

struct ApproveChallenge: Codable, Sendable {
    struct Challenge: Codable, Sendable { let challenge_id: String; let payload: String; let expires_at: Double }
    struct Item: Codable, Sendable { let card_id: String; let request_id: String; let title: String?; let opinion: String }
    struct Rejected: Codable, Sendable { let card_id: String; let reason: String }
    let challenge: Challenge?
    let items: [Item]
    let rejected: [Rejected]
}

struct AskAnswer: Codable, Sendable {
    let answer: String
    let revised_opinion: String?
}

struct BatchStarted: Codable, Sendable { let batch_id: String }
struct RetryCount: Codable, Sendable { let count: Int }
struct OkResult: Codable, Sendable { let ok: Bool? }
struct ConfirmResult: Codable, Sendable { let preview_id: String; let count: Int }
struct RegisterResult: Codable, Sendable { let device_id: String; let user: String }

/// 配对二维码内容
struct PairingPayload: Codable, Sendable {
    let v: Int
    let url: String
    let code: String
}

struct ServerEvent: Codable, Sendable {
    let type: String
    let batch_id: String?
    let card_id: String?
    let status: String?
    let message: String?
}
