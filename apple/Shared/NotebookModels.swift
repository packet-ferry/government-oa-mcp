import Foundation

enum KBScenarioMode: String, CaseIterable, Codable, Sendable, Identifiable {
    case policyQA = "policy_qa"
    case free = "free"
    case diffCompare = "diff_compare"
    case entityTimeline = "entity_timeline"
    case draftMaterial = "draft_material"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .policyQA: return "查现行口径"
        case .free: return "自由问答"
        case .diffCompare: return "新旧对比"
        case .entityTimeline: return "查历史脉络"
        case .draftMaterial: return "起草材料"
        }
    }

    var placeholder: String {
        switch self {
        case .policyQA: return "查现行政策标准/依据（自动跳过已废止文件）…"
        case .free: return "向所选来源自由提问…"
        case .diffCompare: return "勾选新旧文件后对比条款、标准与时限变化…"
        case .entityTimeline: return "输入小区/项目/企业名，梳理历次收文与办理脉络…"
        case .draftMaterial: return "基于勾选来源起草汇报提纲或答复口径…"
        }
    }
}

struct NotebookDefaultsDTO: Codable, Sendable, Equatable {
    let policy_id: String?
    let policy_name: String
    let oa_id: String?
    let oa_name: String
}

struct NotebookStatusResponse: Codable, Sendable, Equatable {
    let enabled: Bool
    let provider: String
    let reachable: Bool
    let base_url: String
    let ui_url: String
    let cloud_docs_enabled: Bool
    let default_notebooks: NotebookDefaultsDTO
    let error: String?
}

struct NotebookSummary: Codable, Sendable, Identifiable, Hashable {
    let id: String
    let name: String
    let description: String
    let archived: Bool
    let source_count: Int
    let note_count: Int
    let is_default: String?
    let created_at: String?
    let updated_at: String?
}

struct NotebookListResponse: Codable, Sendable {
    let notebooks: [NotebookSummary]
}

struct NotebookSingleResponse: Codable, Sendable {
    let notebook: NotebookSummary
}

struct NotebookSource: Codable, Sendable, Identifiable, Hashable {
    let id: String
    let notebook_ids: [String]
    let title: String
    let source_type: String
    let status: String
    let created_at: String?
    let updated_at: String?
    let doc_id: String?
    let request_id: String?
    let doc_no: String?
    let issuer: String?
    let effective_date: String?
    let expiry_date: String?
    let doc_status: String?
    let superseded_by: String?
    let is_obsolete: Bool?

    var obsolete: Bool { is_obsolete == true }
}

struct NotebookSourceInsight: Codable, Sendable, Identifiable, Hashable {
    let id: String
    let insight_type: String
    let content: String
}

struct NotebookSourceDetail: Codable, Sendable, Identifiable, Hashable {
    let id: String
    let notebook_ids: [String]
    let title: String
    let source_type: String
    let status: String
    let full_text: String
    let topics: [String]
    let insights: [NotebookSourceInsight]
    let url: String?
    let doc_id: String?
    let request_id: String?
    let doc_no: String?
    let issuer: String?
    let effective_date: String?
    let expiry_date: String?
    let doc_status: String?
    let superseded_by: String?
    let is_obsolete: Bool?

    var obsolete: Bool { is_obsolete == true }
}

struct NotebookSourceListResponse: Codable, Sendable {
    let sources: [NotebookSource]
}

struct NotebookSourceSingleResponse: Codable, Sendable {
    let source: NotebookSource
}

struct KBCitation: Codable, Sendable, Identifiable, Hashable {
    var id: String { "\(index):\(source_id)" }
    let index: Int
    let source_id: String
    let title: String
    let excerpt: String
    let location: String?
    let doc_id: String?
    let doc_no: String?
    let doc_status: String?
    let superseded_by: String?
    let is_obsolete: Bool?

    var obsolete: Bool { is_obsolete == true }
}

struct KBChatMessage: Codable, Sendable, Identifiable, Equatable {
    let id: String
    let role: String
    var content: String
    var citations: [KBCitation]?
    var mode: KBScenarioMode?
    var obsolete_warnings: [String]?
    let created_at: String?
}

struct KBChatSession: Codable, Sendable, Identifiable, Hashable {
    let id: String
    let notebook_id: String?
    let title: String
    let created_at: String?
    let updated_at: String?
    let messages: [KBChatMessage]?

    static func == (lhs: KBChatSession, rhs: KBChatSession) -> Bool { lhs.id == rhs.id }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

struct KBSessionListResponse: Codable, Sendable {
    let sessions: [KBChatSession]
}

struct KBSessionSingleResponse: Codable, Sendable {
    let session: KBChatSession
}

struct NotebookAskRequest: Encodable, Sendable {
    let session_id: String?
    let notebook_id: String?
    let question: String
    let mode: String
    let source_ids: [String]?
    let global: Bool
    let stream: Bool
}

struct NotebookAskResult: Codable, Sendable, Equatable {
    let session_id: String?
    let answer: String
    let citations: [KBCitation]
    let mode: KBScenarioMode
    let global: Bool
    let obsolete_warnings: [String]
}

struct NotebookSSEEvent: Decodable, Sendable {
    let type: String
    let text: String?
    let message: String?
    let result: NotebookAskResult?
}

struct KBNote: Codable, Sendable, Identifiable, Hashable {
    let id: String
    let notebook_id: String?
    let title: String
    let content: String
    let note_type: String
    let created_at: String?
    let updated_at: String?
}

struct KBNoteListResponse: Codable, Sendable {
    let notes: [KBNote]
}

struct KBNoteSingleResponse: Codable, Sendable {
    let note: KBNote
}

struct KBPodcastEpisode: Codable, Sendable, Identifiable, Hashable {
    let id: String
    let name: String
    let notebook_id: String?
    let status: String
    let audio_available: Bool
    let audio_url: String?
    let error: String?
    let created_at: String?
}

struct KBPodcastListResponse: Codable, Sendable {
    let episodes: [KBPodcastEpisode]
}

struct KBPodcastSingleResponse: Codable, Sendable {
    let episode: KBPodcastEpisode
}

struct KBToTaskRequest: Encodable, Sendable {
    let item: String
    let units: [String]
    let direction: String
    let deadline: String?
    let source_title: String?
    let quote: String?
}

struct KBToTaskResponse: Codable, Sendable {
    let task: TaskRow
}

struct KBMigrationReport: Codable, Sendable, Equatable {
    let total: Int
    let created: Int
    let updated: Int
    let skipped: Int
    let errors: [String]
}
