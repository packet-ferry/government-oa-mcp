import Foundation

/// Opt-in one-day cache. Never included in device/cloud backups.
enum ProtectedCache {
    private static var directory: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("RestrictedAssistant", isDirectory: true)
    }
    static func clear() { try? FileManager.default.removeItem(at: directory) }
    static func save(_ data: Data, name: String) throws {
        guard name.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else { return }
        let manager = FileManager.default
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        var dir = directory
        var values = URLResourceValues(); values.isExcludedFromBackup = true
        try dir.setResourceValues(values)
        let file = directory.appendingPathComponent(name)
        #if os(iOS)
        try data.write(to: file, options: [.atomic, .completeFileProtection])
        #else
        try data.write(to: file, options: .atomic)
        try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        #endif
        var target = file
        try target.setResourceValues(values)
    }
    static func load(name: String) -> Data? {
        guard name.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else { return nil }
        let file = directory.appendingPathComponent(name)
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: file.path), let modified = attrs[.modificationDate] as? Date, Date().timeIntervalSince(modified) < 86400 else {
            try? FileManager.default.removeItem(at: file); return nil
        }
        return try? Data(contentsOf: file)
    }
}

struct AssistantDraftIndex: Decodable {
    struct Draft: Decodable, Identifiable {
        var draft_id: String
        var version_id: String
        var draft_hash: String
        var status: String
        var id: String { draft_id }
    }
    var drafts: [Draft]
}
struct AssistantDraftDetail: Decodable { var draft_id: String; var version_id: String; var draft_hash: String; var result_json: String; var status: String }
struct AssistantHash: Decodable { var hash: String }
struct AssistantConfirmation: Decodable { var confirmed: Bool }
struct AssistantVersion: Decodable {
    struct Chunk: Decodable { var unit_id: String; var raw_text: String; var evidence_json: String }
    var title: String
    var data_class: String
    var chunks: [Chunk]
}
