// R3 Materials & Recordings, 4-Tab Import, Stepper, OA Card Publishing, Knowledge Base, Cloud Volumes, and Assistant Reminders DTOs.
import Foundation

// MARK: - Contents, Drafts, Releases & Versions

struct AssistantPublicationDefaults: Codable, Hashable, Sendable {
    let date: String?
    let title: String
    let time: String
    let source: String
}

struct AssistantContentItem: Codable, Hashable, Identifiable, Sendable {
    var id: String { version_id }
    let source_id: String
    let title: String
    let kind: String
    let data_class: String
    let version_id: String
    let completeness: String
    let created_at: Double
    let collection: String?
    let publication: AssistantPublicationDefaults?
}

struct AssistantReleaseSummary: Codable, Hashable, Identifiable, Sendable {
    var id: String { release_id }
    let release_id: String
    let content_hash: String
    let status: String
}

struct AssistantDraftIndex: Codable, Sendable {
    struct Draft: Codable, Hashable, Identifiable, Sendable {
        var draft_id: String
        var version_id: String
        var draft_hash: String
        var status: String
        var id: String { draft_id }
    }

    var collections: [String]?
    var contents: [AssistantContentItem]?
    var drafts: [Draft]
    var releases: [AssistantReleaseSummary]?
}

typealias AssistantContentsResponse = AssistantDraftIndex

struct AssistantDraftDetail: Codable, Sendable {
    var draft_id: String
    var version_id: String
    var draft_hash: String
    var result_json: String
    var status: String
}

struct AssistantHash: Codable, Sendable {
    var hash: String
}

struct AssistantConfirmation: Codable, Sendable {
    var confirmed: Bool
}

struct AssistantVersion: Codable, Sendable {
    struct Chunk: Codable, Hashable, Sendable {
        var chunk_id: Int?
        var unit_id: String
        var raw_text: String
        var clean_text: String?
        var evidence_json: String
    }

    var version_id: String?
    var source_id: String?
    var kind: String?
    var title: String
    var data_class: String
    var completeness: String?
    var metadata_json: String?
    var created_at: Double?
    var chunks: [Chunk]
}

struct AssistantReleaseDetail: Codable, Sendable {
    let release_id: String
    let version_id: String
    let payload_json: String
    let content_hash: String
    let rule_version: String?
    let status: String
    let sync_job_id: String?
}

// MARK: - Content Draft Editing

struct DraftTaskItem: Codable, Hashable, Sendable {
    var key: String
    var item: String
    var units: [String]
    var deadline: String?
    var quote: String
    var unitId: String
    var uncertain: Bool
}

struct DraftMeetingItem: Codable, Hashable, Sendable {
    var key: String
    var title: String
    var date: String?
    var startAt: String?
    var endAt: String?
    var quote: String
    var unitId: String
    var uncertain: Bool
}

struct DraftContentPayload: Codable, Hashable, Sendable {
    var summary: String
    var tasks: [DraftTaskItem]
    var meetings: [DraftMeetingItem]
    var needsHumanCheck: [String]
}

// MARK: - Import & Background Jobs

struct LocalAudioTranscribeResult: Codable, Sendable {
    let text: String
    let duration_s: Double?
    let save_id: String
}

struct AudioSaveResult: Codable, Sendable {
    let version_id: String
}

struct FeishuImportResult: Codable, Sendable {
    let version_id: String
}

struct JobEnqueuedResult: Codable, Sendable {
    let job_id: String
}

struct GeminiAudioResult: Codable, Sendable {
    let text: String
    let model: String
    let segments: Int
    let missingSegments: [Int]?
    let nextSegment: Int?
    let stopped: String?
}

struct JobResultResponse: Codable, Sendable {
    let job_id: String
    let status: String
    let result_json: String?
}

// MARK: - Recording Analysis & Task Staging

struct RecordingSuggestedTask: Codable, Hashable, Sendable {
    let item: String
    let units: [String]
    let deadline: String?
    let unitId: String
    let quote: String
}

struct RecordingRecommendation: Codable, Hashable, Sendable {
    let recommended: Bool
    let reason: String
}

struct RecordingMinutesRecommendation: Codable, Hashable, Sendable {
    let recommended: Bool
    let reason: String
    let draft: String
}

struct RecordingPublicationSuggestion: Codable, Hashable, Sendable {
    let title: String
    let domains: [String]
    let keywords: [String]
}

struct RecordingAnalysisResult: Codable, Hashable, Sendable {
    let tasks: [RecordingSuggestedTask]
    let taskReason: String
    let omittedTasks: Int
    let minutes: RecordingMinutesRecommendation
    let knowledge: RecordingRecommendation
    let publication: RecordingPublicationSuggestion
}

// MARK: - OA Card Extraction & Release Publishing

struct ExtractedAttachmentPart: Codable, Hashable, Identifiable, Sendable {
    var id: String { attachment_id }
    let attachment_id: String
    let name: String
    let field: String?
    let downloadable: Bool
    let format: String?
    let expected_pages: Int?
    let unit_count: Int
    let completeness: String
    let completeness_reasons: [String]
    let warnings: [String]
    let chars: Int
    let text: String
    let error: String?
}

struct ExtractedFormPart: Codable, Hashable, Sendable {
    let text: String
    let chars: Int
    let truncated: Bool
}

struct ExtractedOaCardBundle: Codable, Hashable, Sendable {
    let card_id: String
    let request_id: String
    let title: String
    let version_id: String
    let completeness: String
    let warnings: [String]
    let summary_text: String
    let form: ExtractedFormPart
    let attachments: [ExtractedAttachmentPart]
    let assembled_text: String
}

struct ReleasePayload: Codable, Hashable, Sendable {
    var collection: String?
    var title: String
    var time: String
    var domains: [String]
    var source: String
    var keywords: [String]
    var text: String
}

struct TranscriptPublicationMetadata: Codable, Hashable, Sendable {
    var collection: String?
    var title: String
    var time: String
    var domains: [String]
    var source: String
    var keywords: [String]
}

struct PreparedReleaseResult: Codable, Sendable {
    let release_id: String
    let hash: String
    let payload: ReleasePayload
}

struct ApproveReleaseResult: Codable, Sendable {
    let job_id: String
    let status: String
}

struct SyncVolumeRef: Codable, Hashable, Sendable {
    let seq: Int
    let document_id: String?
}

struct SyncStatusResult: Codable, Hashable, Sendable {
    let status: String
    let error_code: String?
    let volumes: [SyncVolumeRef]
}

// MARK: - Cloud Volumes & UTF-16 Capacity Helpers

struct CloudVolume: Codable, Hashable, Sendable {
    let collection: String
    let seq: Int
    let document_id: String?
    let status: String
    let units: Int
}

struct CloudVolumesResponse: Codable, Sendable {
    let collections: [String]
    let volumes: [CloudVolume]
}

enum CloudCapacity {
    static let maxVolumeUnits = 450_000
    static let chunkUnits = 50_000

    static func utf16Count(_ text: String) -> Int {
        text.utf16.count
    }

    static func estimatedBlocks(for text: String) -> Int {
        max(1, Int(ceil(Double(text.utf16.count) / Double(chunkUnits))))
    }

    static func volumePercentage(units: Int) -> Int {
        min(100, Int((Double(max(0, units)) / Double(maxVolumeUnits) * 100.0).rounded()))
    }

    static func formattedUnits(_ units: Int) -> String {
        if units >= 10_000 {
            return String(format: "%.1f 万", Double(units) / 10_000.0)
        }
        return "\(units)"
    }
}

// MARK: - Knowledge Base

struct KbPoint: Codable, Hashable, Sendable {
    let text: String
    let source: String
    let location: String
}

struct KbDoc: Codable, Hashable, Identifiable, Sendable {
    var id: String { doc_id }
    let doc_id: String
    let request_id: String
    let title: String
    let doc_no: String?
    let issuer: String?
    let issued_date: String?
    let effective_date: String?
    let expiry_date: String?
    let status: String
    let superseded_by: String?
    let supersedes: [String]
    let domains: [String]
    let points: [KbPoint]
    let text_status: String
    let created_by: String?
    let created_at: Double
}

struct KbListResponse: Codable, Sendable {
    let docs: [KbDoc]
    let domains: [String]
}

struct KbSearchSnippet: Codable, Hashable, Sendable {
    let chunk_id: Int
    let source: String
    let location: String
    let text: String
}

struct KbSearchResult: Codable, Hashable, Identifiable, Sendable {
    var id: String { doc_id }
    let doc_id: String
    let title: String
    let doc_no: String?
    let issuer: String?
    let issued_date: String?
    let status: String
    let superseded_by: String?
    let domains: [String]
    let points: [KbPoint]
    let snippets: [KbSearchSnippet]
}

struct KbSearchResponse: Codable, Sendable {
    let results: [KbSearchResult]
}

struct KbChunk: Codable, Hashable, Sendable {
    let chunk_id: Int
    let source: String
    let location: String
    let text: String
}

struct KbReadResponse: Codable, Sendable {
    let doc: KbDoc
    let chunks: [KbChunk]
    let next_chunk: Int?
    let total_chunks: Int
}

struct KbCitation: Codable, Hashable, Sendable {
    let doc_id: String
    let title: String
    let location: String
}

struct KbAnswer: Codable, Sendable {
    let answer: String
    let citations: [KbCitation]
    let usage: TokenUsage?
}

// MARK: - Assistant Reminders

struct AssistantReminder: Codable, Hashable, Identifiable, Sendable {
    var id: String { event_id }
    let event_id: String
    let kind: String
    let payload_json: String
    let created_at: Double
    let item: String?
    let units: [String]?
    let deadline: String?
    let title: String?
    let start_at: String?
}

struct AssistantRemindersResponse: Codable, Sendable {
    let reminders: [AssistantReminder]
}
