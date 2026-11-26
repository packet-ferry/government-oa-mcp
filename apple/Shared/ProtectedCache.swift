import Foundation

/// Opt-in one-day encrypted-at-rest cache. Never included in device/cloud backups.
final class ProtectedCacheStore: Sendable {
    static let shared = ProtectedCacheStore()

    static var defaultDirectory: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("RestrictedAssistant", isDirectory: true)
    }

    let directory: URL
    let ttl: TimeInterval
    private let now: @Sendable () -> Date

    init(
        directory: URL = ProtectedCacheStore.defaultDirectory,
        ttl: TimeInterval = 86_400,
        now: @escaping @Sendable () -> Date = Date.init
    ) {
        self.directory = directory
        self.ttl = ttl
        self.now = now
    }

    func clear() {
        try? FileManager.default.removeItem(at: directory)
    }

    func save(_ data: Data, name: String) throws {
        guard name.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else { return }
        let manager = FileManager.default
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        var dir = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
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

    func load(name: String) -> Data? {
        guard name.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else { return nil }
        if let dirAttrs = try? FileManager.default.attributesOfItem(atPath: directory.path),
           (dirAttrs[.type] as? FileAttributeType) == .typeSymbolicLink {
            return nil
        }
        let file = directory.appendingPathComponent(name)
        guard
            let attrs = try? FileManager.default.attributesOfItem(atPath: file.path),
            (attrs[.type] as? FileAttributeType) == .typeRegular,
            let modified = attrs[.modificationDate] as? Date,
            now().timeIntervalSince(modified) < ttl
        else {
            try? FileManager.default.removeItem(at: file)
            return nil
        }
        return try? Data(contentsOf: file)
    }
}

/// Static facade preserved for existing call sites.
enum ProtectedCache {
    static func clear() { ProtectedCacheStore.shared.clear() }
    static func save(_ data: Data, name: String) throws { try ProtectedCacheStore.shared.save(data, name: name) }
    static func load(name: String) -> Data? { ProtectedCacheStore.shared.load(name: name) }
}
