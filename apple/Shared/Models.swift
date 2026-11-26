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

/// 任意 JSON 值：用来原样保留客户端不编辑的字段，回传时不丢失。
enum JSONValue: Codable, Hashable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(Double.self) { self = .number(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) }
        else if let v = try? c.decode([JSONValue].self) { self = .array(v) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .string(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        }
    }
}

private struct AnyKey: CodingKey {
    let stringValue: String
    var intValue: Int? { nil }
    init(_ s: String) { stringValue = s }
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { nil }
}

/// 归档草稿。App 只编辑分类与督办事项；政策要素、会议、线索、关联事项等其余字段放在 extra 中原样回传，
/// 保存时不会被清掉（服务端按完整 schema 校验后覆盖整份草稿）。
struct Archive: Codable, Hashable, Sendable {
    var handling: [String]
    var domains: [String]
    var tasks: [ArchiveTask]
    var extra: [String: JSONValue] = [:]

    private static let known: Set<String> = ["handling", "domains", "tasks"]

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: AnyKey.self)
        handling = try c.decodeIfPresent([String].self, forKey: AnyKey("handling")) ?? []
        domains = try c.decodeIfPresent([String].self, forKey: AnyKey("domains")) ?? []
        tasks = try c.decodeIfPresent([ArchiveTask].self, forKey: AnyKey("tasks")) ?? []
        for k in c.allKeys where !Self.known.contains(k.stringValue) {
            extra[k.stringValue] = try c.decode(JSONValue.self, forKey: k)
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: AnyKey.self)
        for (k, v) in extra where !Self.known.contains(k) { try c.encode(v, forKey: AnyKey(k)) }
        try c.encode(handling, forKey: AnyKey("handling"))
        try c.encode(domains, forKey: AnyKey("domains"))
        try c.encode(tasks, forKey: AnyKey("tasks"))
    }

    /// 与服务端 Memory.problems 一致：标“需核对”或没有责任单位的事项会挡住批准。
    var hasUncheckedTasks: Bool { tasks.contains { ($0.uncertain ?? false) || $0.units.isEmpty } }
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
    var uncertainTasks: Bool { archive_status != "excluded" && (archive?.hasUncheckedTasks ?? false) }
    /// 与网页端一致：这些状态下可修改归档草稿（已提交的件修改后重新入库）
    var archiveEditable: Bool { ["ready", "submit_failed", "unknown", "submitted"].contains(status) }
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
