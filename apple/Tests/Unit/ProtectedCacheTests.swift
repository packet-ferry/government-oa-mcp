import Foundation
import XCTest
@testable import GongwenIOS

private final class ClockBox: @unchecked Sendable {
    var current: Date
    init(_ current: Date) { self.current = current }
}

final class ProtectedCacheTests: XCTestCase {
    private var tempDir: URL!

    override func setUp() {
        super.setUp()
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("oa-protected-cache-\(UUID().uuidString)", isDirectory: true)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: tempDir)
        super.tearDown()
    }

    func testSaveLoadBackupExclusionPathTraversalAndTTLExpiration() throws {
        let clock = ClockBox(Date(timeIntervalSince1970: 1_700_000_000))
        let store = ProtectedCacheStore(directory: tempDir, ttl: 86_400, now: { clock.current })

        try store.save(Data("secret-draft".utf8), name: "draft_abc-123")
        XCTAssertEqual(store.load(name: "draft_abc-123"), Data("secret-draft".utf8))

        // Path traversal / invalid names must be ignored safely
        try store.save(Data("bad".utf8), name: "../escape")
        XCTAssertNil(store.load(name: "../escape"))

        // Verify isExcludedFromBackup = true
        let fileURL = tempDir.appendingPathComponent("draft_abc-123")
        let values = try fileURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(values.isExcludedFromBackup, true)

        // Advance clock past TTL relative to file modification date -> expires & deletes file
        let attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
        let mtime = try XCTUnwrap(attrs[.modificationDate] as? Date)
        clock.current = mtime.addingTimeInterval(86_401)
        XCTAssertNil(store.load(name: "draft_abc-123"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))

        // Symlinks inside cache directory must be rejected and unlinked
        let outside = FileManager.default.temporaryDirectory.appendingPathComponent("oa-outside-\(UUID().uuidString)")
        try Data("outside-secret".utf8).write(to: outside)
        defer { try? FileManager.default.removeItem(at: outside) }
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        let symlinkURL = tempDir.appendingPathComponent("symlink_entry")
        try FileManager.default.createSymbolicLink(at: symlinkURL, withDestinationURL: outside)
        XCTAssertNil(store.load(name: "symlink_entry"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: symlinkURL.path))

        // Clear removes directory
        try store.save(Data("again".utf8), name: "draft_2")
        store.clear()
        XCTAssertFalse(FileManager.default.fileExists(atPath: tempDir.path))
    }
}
