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

    func testAckFailurePreservesRemindersAndLoginRequiredOpensLogin() async {
        let (suiteName, defaults, cacheDir) = makeFixture()
        defer {
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        // 500 ack failure via -MockScenario reminder_ack_fail
        let failModel = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-SkipBiometricLock", "-MockScenario", "reminder_ack_fail"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { failModel.stop() }

        await failModel.refreshReminders()
        XCTAssertEqual(failModel.localReminderCount, 2)
        await failModel.ackAssistantReminder("rem_task_1")
        XCTAssertEqual(failModel.localReminderCount, 2)
        XCTAssertEqual(failModel.toasts.last?.tone, .bad)
        XCTAssertEqual(failModel.toasts.last?.message, "标记提醒失败")

        // 401 LOGIN_REQUIRED on ack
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
        client.pairing = Pairing(baseURL: "https://oa.example.com", deviceId: "dev_rem_2", user: "tester@example.com")

        MockURLProtocol.handler = { req, _ in
            if req.url?.path == "/api/v1/assistant/reminders" {
                let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (resp, Data(#"{"reminders":[{"event_id":"ev_1","kind":"task-reminder","payload_json":"{}","created_at":1,"item":"待办","units":null,"deadline":null,"title":null,"start_at":null}]}"#.utf8))
            }
            if req.url?.path == "/api/v1/reminders" {
                let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (resp, Data(#"{"overdue":0,"soon":0,"open":0}"#.utf8))
            }
            let resp = HTTPURLResponse(url: req.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
            return (resp, Data(#"{"error":{"code":"LOGIN_REQUIRED","message":"需要重新登录"}}"#.utf8))
        }
        defer { MockURLProtocol.handler = nil }

        let authModel = AppModel(
            api: client,
            biometricAuth: MockBiometricAuthProvider(),
            deviceKeys: keys,
            cache: cache,
            userDefaults: defaults,
            isMockMode: true,
            skipBiometricLock: true,
            registerRemoteNotifications: false
        )
        defer { authModel.stop() }

        await authModel.refreshReminders()
        XCTAssertFalse(authModel.showTasksMobileDot)
        XCTAssertEqual(authModel.localReminderCount, 1)

        await authModel.ackAssistantReminder("ev_1")
        XCTAssertEqual(authModel.localReminderCount, 1)
        XCTAssertTrue(authModel.showLogin)
        XCTAssertEqual(authModel.connectionState, .loginRequired)
    }

    func testDueCountFallbackToMeAndShortIntervalReminderPollTask() async {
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
        client.pairing = Pairing(baseURL: "https://oa.example.com", deviceId: "dev_rem_3", user: "tester@example.com")

        var reminderFetches = 0
        MockURLProtocol.handler = { req, _ in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            switch req.url?.path {
            case "/api/v1/reminders":
                reminderFetches += 1
                return (resp, Data(#"{"overdue":1,"soon":2,"open":3}"#.utf8))
            case "/api/v1/assistant/reminders":
                return (resp, Data(#"{"reminders":[]}"#.utf8))
            case "/api/v1/me":
                return (resp, Data(#"{"user":"u","device":{"device_id":"d","name":"n","platform":"ios"},"model":"m","running_batch":null,"reminders":{"overdue":2,"soon":1,"open":3}}"#.utf8))
            case "/api/v1/batches":
                return (resp, Data(#"{"batches":[],"running":null}"#.utf8))
            case "/api/v1/status":
                return (resp, Data(#"{"overall":"ok","login":{"state":"logged_in","message":"ok","otp_sent":false},"account":{"id":"1","name":"测试","verified":true,"source":"oa"},"recommendations":[],"layers":[]}"#.utf8))
            default:
                return (resp, Data(#"{}"#.utf8))
            }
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
            registerRemoteNotifications: false,
            reminderInterval: .milliseconds(35)
        )
        defer { model.stop() }

        model.me = MeInfo(
            user: "u",
            device: .init(device_id: "d", name: "n", platform: "ios"),
            model: "m",
            running_batch: nil,
            reminders: Reminders(overdue: 2, soon: 3, open: 5)
        )
        XCTAssertNil(model.dueSummary)
        XCTAssertEqual(model.dueCount, 5)
        XCTAssertTrue(model.showTasksMobileDot)

        model.start()
        try? await Task.sleep(for: .milliseconds(140))
        model.stop()
        XCTAssertGreaterThanOrEqual(reminderFetches, 2)
    }
}
