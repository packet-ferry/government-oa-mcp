import XCTest
@testable import GongwenIOS

@MainActor
final class ReminderCenterTests: XCTestCase {
    private func makeFixture() -> (suiteName: String, defaults: UserDefaults, cacheDir: URL) {
        let suiteName = "ReminderCenterTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let cacheDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("oa-reminder-tests-\(UUID().uuidString)", isDirectory: true)
        return (suiteName, defaults, cacheDir)
    }

    func testRefreshRemindersComputesCombinedBadgeAndAckUpdatesCounts() async {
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

        await model.refreshReminders()

        XCTAssertEqual(model.overdueCount, 1)
        XCTAssertEqual(model.soonCount, 1)
        XCTAssertEqual(model.dueCount, 2)
        XCTAssertEqual(model.localReminderCount, 2)
        XCTAssertEqual(model.totalNotificationCount, 4)
        XCTAssertTrue(model.showTasksMobileDot)

        await model.ackAssistantReminder("rem_task_1")
        XCTAssertEqual(model.localReminderCount, 1)
        XCTAssertEqual(model.totalNotificationCount, 3)
        XCTAssertEqual(model.toasts.last?.message, "已标记为已查看")
        XCTAssertEqual(model.toasts.last?.tone, .ok)

        await model.ackAssistantReminder("rem_meet_1")
        XCTAssertEqual(model.localReminderCount, 0)
        XCTAssertEqual(model.totalNotificationCount, 2)
    }

    func testPartialFailureResilienceBetweenDueAndLocalReminders() async {
        let (suiteName, defaults, cacheDir) = makeFixture()
        defer {
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        let keys = InMemoryDeviceKeysProvider()
        _ = try? keys.generate()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let cache = ProtectedCacheStore(directory: cacheDir, ttl: 86_400)
        let client = APIClient(
            sessionConfiguration: config,
            userDefaults: defaults,
            cache: cache,
            deviceKeys: keys,
            biometricAuth: MockBiometricAuthProvider()
        )
        client.pairing = Pairing(baseURL: "https://oa.example.com", deviceId: "dev_rem_1", user: "tester@example.com")

        MockURLProtocol.handler = { req, _ in
            if req.url?.path == "/api/v1/reminders" {
                let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (resp, Data(#"{"overdue":2,"soon":1,"open":5}"#.utf8))
            }
            let resp = HTTPURLResponse(url: req.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!
            return (resp, Data(#"{"error":{"code":"INTERNAL","message":"assistant down"}}"#.utf8))
        }
        defer { MockURLProtocol.handler = nil }

        let model = AppModel(
            api: client,
            biometricAuth: MockBiometricAuthProvider(),
            deviceKeys: keys,
            cache: cache,
            userDefaults: defaults,
            isMockMode: true,
            skipBiometricLock: true,
            registerRemoteNotifications: false
        )
        defer { model.stop() }

        await model.refreshReminders()
        XCTAssertEqual(model.dueCount, 3)
        XCTAssertEqual(model.localReminderCount, 0)
        XCTAssertEqual(model.totalNotificationCount, 3)
        XCTAssertTrue(model.showTasksMobileDot)
    }
}
