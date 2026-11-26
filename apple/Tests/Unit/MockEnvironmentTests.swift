import XCTest
@testable import GongwenIOS

@MainActor
final class MockEnvironmentTests: XCTestCase {
    private func makeFixture() -> (suiteName: String, defaults: UserDefaults, cacheDir: URL) {
        let suiteName = "MockEnvironmentTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let cacheDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("oa-mockenv-tests-\(UUID().uuidString)", isDirectory: true)
        return (suiteName, defaults, cacheDir)
    }

    func testLaunchArgumentsConfigureThemeUnpairedSkipLockAndReset() throws {
        let (suiteName, defaults, cacheDir) = makeFixture()
        defer {
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        OATheme.dark.save(to: defaults)
        let preCache = ProtectedCacheStore(directory: cacheDir, ttl: 86_400)
        try preCache.save(Data("stale".utf8), name: "stale_item")

        let resetModel = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-ResetMockState", "-SkipBiometricLock", "-InitialTheme", "sage"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { resetModel.stop() }

        XCTAssertTrue(resetModel.isMockMode)
        XCTAssertTrue(resetModel.paired)
        XCTAssertTrue(resetModel.skipBiometricLock)
        XCTAssertEqual(resetModel.theme, .sage)
        XCTAssertNil(preCache.load(name: "stale_item"))

        let unpairedModel = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-MockUnpaired"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { unpairedModel.stop() }
        XCTAssertFalse(unpairedModel.paired)
    }

    func testMockAPIClientMutationsAndBiometricFailFlag() async throws {
        let (suiteName, defaults, cacheDir) = makeFixture()
        defer {
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        let model = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-SkipBiometricLock"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { model.stop() }

        let beforeTasks = try await model.api.tasks(status: "open", direction: nil, unit: nil)
        XCTAssertEqual(beforeTasks.tasks.count, 3)

        let updated = try await model.api.updateTaskItem(
            "task_overdue_1",
            status: "done",
            deadline: .unchanged,
            progress: "已完成",
            item: nil,
            units: nil
        )
        XCTAssertEqual(updated.ok, true)
        XCTAssertEqual(updated.task?.status, "done")

        let afterRem = try await model.api.reminders()
        XCTAssertEqual(afterRem.overdue, 0)
        XCTAssertEqual(afterRem.soon, 1)

        let (confirmRes, rejected) = try await model.api.approve(cardIds: ["card_2"]) { _ in "批准公文" }
        XCTAssertEqual(confirmRes?.count, 1)
        XCTAssertTrue(rejected.isEmpty)

        let failingModel = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-MockBiometricFail"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { failingModel.stop() }
        do {
            _ = try await failingModel.api.approve(cardIds: ["card_2"]) { _ in "批准公文" }
            XCTFail("Expected biometric failure")
        } catch let error as DeviceKeyError {
            XCTAssertEqual(error.errorDescription, "未通过身份验证，已取消批准")
        }
    }
}
