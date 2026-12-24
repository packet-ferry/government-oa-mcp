// R2 Review Workbench, Archive, Evidence, Document/Attachment, Chat, Entity History, and Approval DTOs.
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

    init(
        item: String,
        units: [String],
        direction: String,
        deadline: String? = nil,
        deadline_text: String? = nil,
        quote: String? = nil,
        source: String? = nil,
        uncertain: Bool? = nil
    ) {
        self.item = item
        self.units = units
        self.direction = direction
        self.deadline = deadline
        self.deadline_text = deadline_text
        self.quote = quote
        self.source = source
        self.uncertain = uncertain
    }
}

struct ArchivePolicyPoint: Codable, Hashable, Sendable {
    var text: String
    var source: String
    var location: String
}

struct ArchivePolicy: Codable, Hashable, Sendable {
    var doc_no: String?
    var issuer: String?
    var issued_date: String?
    var effective_date: String?
    var expiry_date: String?
    var validity_quote: String?
    var supersedes: [String]?
    var points: [ArchivePolicyPoint]?

    init(
        doc_no: String? = nil,
        issuer: String? = nil,
        issued_date: String? = nil,
        effective_date: String? = nil,
        expiry_date: String? = nil,
        validity_quote: String? = nil,
        supersedes: [String]? = nil,
        points: [ArchivePolicyPoint]? = nil
    ) {
        self.doc_no = doc_no
        self.issuer = issuer
        self.issued_date = issued_date
        self.effective_date = effective_date
        self.expiry_date = expiry_date
        self.validity_quote = validity_quote
        self.supersedes = supersedes
        self.points = points
    }
}

struct ArchiveMeeting: Codable, Hashable, Sendable {
    var date: String?
    var time_text: String?
    var place: String?
    var requirements: String?
    var quote: String?
    var source: String?

    init(
        date: String? = nil,
        time_text: String? = nil,
        place: String? = nil,
        requirements: String? = nil,
        quote: String? = nil,
        source: String? = nil
    ) {
        self.date = date
        self.time_text = time_text
        self.place = place
        self.requirements = requirements
        self.quote = quote
        self.source = source
    }
}

struct ArchiveTaskLink: Codable, Hashable, Sendable {
    var task_id: String
    var item: String
    var action: String
    var note: String
    var new_deadline: String?
    var merged_item: String?
    var add_units: [String]?

    init(
        task_id: String,
        item: String,
        action: String,
        note: String,
        new_deadline: String? = nil,
        merged_item: String? = nil,
        add_units: [String]? = nil
    ) {
        self.task_id = task_id
        self.item = item
        self.action = action
        self.note = note
        self.new_deadline = new_deadline
        self.merged_item = merged_item
        self.add_units = add_units
    }
}

struct ArchiveEntity: Codable, Hashable, Sendable {
    var name: String
    var type: String
}

struct ArchiveRelatedDoc: Codable, Hashable, Sendable {
    var doc_id: String
    var title: String
    var relation: String
    var note: String
}

private struct ArchiveCodingKey: CodingKey {
    let stringValue: String
    var intValue: Int? { nil }
    init(_ s: String) { stringValue = s }
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { nil }
}

/// 归档草稿：编辑分类、督办、政策、会议、关联、实体等字段，同时将未知字段保留在 `extra` 中原样回传。
struct Archive: Codable, Hashable, Sendable {
    var handling: [String]
    var domains: [String]
    var tasks: [ArchiveTask]
    var policy: ArchivePolicy?
    var meeting: ArchiveMeeting?
    var meetings: [ArchiveMeeting]?
    var task_links: [ArchiveTaskLink]?
    var entities: [ArchiveEntity]?
    var related: [ArchiveRelatedDoc]?
    var extra: [String: JSONValue] = [:]

    private static let known: Set<String> = [
        "handling", "domains", "tasks",
        "policy", "meeting", "meetings", "task_links", "entities", "related",
    ]

    init(
        handling: [String] = [],
        domains: [String] = [],
        tasks: [ArchiveTask] = [],
        policy: ArchivePolicy? = nil,
        meeting: ArchiveMeeting? = nil,
        meetings: [ArchiveMeeting]? = nil,
        task_links: [ArchiveTaskLink]? = nil,
        entities: [ArchiveEntity]? = nil,
        related: [ArchiveRelatedDoc]? = nil,
        extra: [String: JSONValue] = [:]
    ) {
        self.handling = handling
        self.domains = domains
        self.tasks = tasks
        self.policy = policy
        self.meeting = meeting
        self.meetings = meetings
        self.task_links = task_links
        self.entities = entities
        self.related = related
        self.extra = extra
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: ArchiveCodingKey.self)
        handling = try c.decodeIfPresent([String].self, forKey: ArchiveCodingKey("handling")) ?? []
        domains = try c.decodeIfPresent([String].self, forKey: ArchiveCodingKey("domains")) ?? []
        tasks = try c.decodeIfPresent([ArchiveTask].self, forKey: ArchiveCodingKey("tasks")) ?? []
        policy = try c.decodeIfPresent(ArchivePolicy.self, forKey: ArchiveCodingKey("policy"))
        meeting = try c.decodeIfPresent(ArchiveMeeting.self, forKey: ArchiveCodingKey("meeting"))
        meetings = try c.decodeIfPresent([ArchiveMeeting].self, forKey: ArchiveCodingKey("meetings"))
        task_links = try c.decodeIfPresent([ArchiveTaskLink].self, forKey: ArchiveCodingKey("task_links"))
        entities = try c.decodeIfPresent([ArchiveEntity].self, forKey: ArchiveCodingKey("entities"))
        related = try c.decodeIfPresent([ArchiveRelatedDoc].self, forKey: ArchiveCodingKey("related"))
        for k in c.allKeys where !Self.known.contains(k.stringValue) {
            extra[k.stringValue] = try c.decode(JSONValue.self, forKey: k)
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: ArchiveCodingKey.self)
        for (k, v) in extra where !Self.known.contains(k) {
            try c.encode(v, forKey: ArchiveCodingKey(k))
        }
        try c.encode(handling, forKey: ArchiveCodingKey("handling"))
        try c.encode(domains, forKey: ArchiveCodingKey("domains"))
        try c.encode(tasks, forKey: ArchiveCodingKey("tasks"))
        try c.encodeIfPresent(policy, forKey: ArchiveCodingKey("policy"))
        try c.encodeIfPresent(meeting, forKey: ArchiveCodingKey("meeting"))
        try c.encodeIfPresent(meetings, forKey: ArchiveCodingKey("meetings"))
        try c.encodeIfPresent(task_links, forKey: ArchiveCodingKey("task_links"))
        try c.encodeIfPresent(entities, forKey: ArchiveCodingKey("entities"))
        try c.encodeIfPresent(related, forKey: ArchiveCodingKey("related"))
    }

    /// 与服务端 Memory.problems 一致：标“需核对”或没有责任单位的事项会挡住批准。
    var hasUncheckedTasks: Bool {
        tasks.contains { ($0.uncertain ?? false) || $0.units.isEmpty }
    }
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
    let operation_id: String?
    let usage: TokenUsage?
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
    var needsHumanCheck: Bool { !(card?.needs_human_check.isEmpty ?? true) || uncertainTasks }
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

struct ApproveChallenge: Codable, Sendable {
    struct Challenge: Codable, Sendable {
        let challenge_id: String
        let payload: String
        let expires_at: Double
    }
    struct Item: Codable, Sendable {
        let card_id: String
        let request_id: String
        let title: String?
        let opinion: String
    }
    struct Rejected: Codable, Sendable {
        let card_id: String
        let reason: String
    }
    let challenge: Challenge?
    let items: [Item]
    let rejected: [Rejected]
}

struct CardAttachmentMeta: Codable, Hashable, Identifiable, Sendable {
    var id: String { attachment_id }
    let attachment_id: String
    let name: String
    let field: String?
    let downloadable: Bool
}

struct CardOpinionEntry: Codable, Hashable, Sendable {
    let log_id: String?
    let user_id: String?
    let user: String?
    let department: String?
    let node: String?
    let operation: String?
    let at: String?
    let text: String?
}

struct CardDocumentResponse: Codable, Sendable {
    let title: String?
    let fields: [String: String]
    let current_node: String?
    let actionable: Bool?
    let opinions: [CardOpinionEntry]
    let attachments: [CardAttachmentMeta]
}

struct CardAttachmentSlice: Codable, Sendable {
    let attachment_id: String?
    let name: String?
    let format: String?
    let expected_pages: Int?
    let unit_count: Int?
    let completeness: String?
    let completeness_reasons: [String]?
    let warnings: [String]?
    let mode: String
    let text: String
    let units_returned: [String]?
    let chars_returned: Int?
    let total_chars: Int?
    let truncated: Bool?
    let next_cursor: String?
    let hint: String?
}

struct AttachmentReaderTocItem: Codable, Hashable, Identifiable, Sendable {
    var id: String { unit_id }
    let unit_id: String
    let offset: Int
    let page: Int?
    let label: String
    let title: String
    let needs_review: Bool
    let has_table: Bool
}

struct AttachmentReaderUnit: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let page: Int?
    let kind: String
    let status: String
    let text: String
    let needs_review: [String]
}

struct AttachmentReaderResponse: Codable, Sendable {
    let attachment_id: String
    let name: String
    let format: String
    let total_pages: Int?
    let total_units: Int
    let completeness: String
    let has_pdf_preview: Bool
    let toc: [AttachmentReaderTocItem]
    let offset: Int
    let next_offset: Int?
    let units: [AttachmentReaderUnit]
}

struct OaSearchItem: Codable, Hashable, Identifiable, Sendable {
    var id: String { request_id }
    let request_id: String
    let title: String
    let creator: String?
    let created_at: String?
    let received_at: String?
    let operated_at: String?
    let current_node: String?
    let status: String?
    let workflow_name: String?
    let level: String?
    let unoperators: String?
}

struct OaSearchResponse: Codable, Sendable {
    let total: Int?
    let page: Int
    let page_size: Int
    let has_more: Bool
    let items: [OaSearchItem]
}

struct OaDocumentDetailResponse: Codable, Sendable {
    let request_id: String
    let title: String?
    let workflow_name: String?
    let fields: [String: String]
    let current_node: String?
    let actionable: Bool?
    let opinions: [CardOpinionEntry]
    let attachments: [CardAttachmentMeta]
}

struct CardMessage: Codable, Hashable, Sendable {
    let role: String
    let content: String
    let created_at: Double
}

struct CardMessagesResponse: Codable, Sendable {
    let messages: [CardMessage]
}

struct AskAnswer: Codable, Sendable {
    let answer: String
    let revised_opinion: String?
    let revised_tasks: [ArchiveTask]?

    init(answer: String, revised_opinion: String?, revised_tasks: [ArchiveTask]? = nil) {
        self.answer = answer
        self.revised_opinion = revised_opinion
        self.revised_tasks = revised_tasks
    }
}

struct EntityHistoryDoc: Codable, Hashable, Sendable {
    let request_id: String
    let title: String
    let at: Double
}

struct EntityHistoryEntry: Codable, Hashable, Sendable {
    let name: String
    let type: String
    let count: Int
    let docs: [EntityHistoryDoc]
}

struct EntityHistoryResponse: Codable, Sendable {
    let history: [EntityHistoryEntry]
}
