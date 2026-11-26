import SwiftUI
import XCTest
@testable import GongwenIOS

@MainActor
final class AppModelTests: XCTestCase {
    private func makeFixture() -> (suiteName: String, defaults: UserDefaults, cacheDir: URL, model: AppModel) {
        let suiteName = "AppModelTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let cacheDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("oa-appmodel-tests-\(UUID().uuidString)", isDirectory: true)
        let model = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-SkipBiometricLock"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        return (suiteName, defaults, cacheDir, model)
    }

    private func makeNetworkFixture(
        handler: @escaping (URLRequest, Data?) throws -> (HTTPURLResponse, Data)
    ) -> (suiteName: String, defaults: UserDefaults, cacheDir: URL, cache: ProtectedCacheStore, model: AppModel) {
        let suiteName = "AppModelNetTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let cacheDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("oa-appmodel-net-\(UUID().uuidString)", isDirectory: true)
        let cache = ProtectedCacheStore(directory: cacheDir, ttl: 86_400)
        let keys = InMemoryDeviceKeysProvider()
        _ = try? keys.generate()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let client = APIClient(
            sessionConfiguration: config,
            userDefaults: defaults,
            cache: cache,
            deviceKeys: keys,
            biometricAuth: MockBiometricAuthProvider()
        )
        client.pairing = Pairing(baseURL: "https://oa.example.com", deviceId: "dev_app_1", user: "tester@example.com")
        MockURLProtocol.handler = handler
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
        return (suiteName, defaults, cacheDir, cache, model)
    }

    func testToastDurationsCapInvalidActionAndStopCleanup() async {
        let (suiteName, defaults, cacheDir, model) = makeFixture()
        defer {
            model.stop()
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        model.showToast("常规提示", tone: .ok)
        XCTAssertEqual(model.toasts.count, 1)
        XCTAssertEqual(model.toasts[0].durationMs, 3200)

        var undone = false
        model.showToast("已办结", tone: .ok, actionLabel: "撤销") {
            undone = true
        }
        XCTAssertEqual(model.toasts.count, 2)
        XCTAssertEqual(model.toasts[1].durationMs, 5000)

        // Unknown UUID action is a safe no-op
        model.triggerToastAction(UUID())
        XCTAssertFalse(undone)
        XCTAssertEqual(model.toasts.count, 2)

        let actionToastId = model.toasts[1].id
        model.triggerToastAction(actionToastId)
        XCTAssertTrue(undone)
        XCTAssertEqual(model.toasts.count, 1)

        model.dismissToast(model.toasts[0].id)
        XCTAssertTrue(model.toasts.isEmpty)

        // OAToastOverlay caps visible toasts at 3 (most recent suffix)
        for idx in 1...5 {
            model.showToast("第\(idx)条", tone: .info, durationMs: 5000)
        }
        let overlay = OAToastOverlay(toasts: model.toasts, maxVisible: 3) { _ in }
        XCTAssertEqual(overlay.visibleToasts.map(\.message), ["第3条", "第4条", "第5条"])

        // stop() cancels dismiss tasks so they don't clear toasts later
        model.stop()
        model.toasts.removeAll()

        // Short custom duration auto-dismisses when running
        model.showToast("瞬时提示", tone: .info, durationMs: 40)
        XCTAssertEqual(model.toasts.count, 1)
        try? await Task.sleep(for: .milliseconds(120))
        XCTAssertTrue(model.toasts.isEmpty)
    }

    func testShowToastDeduplicatesIdenticalActiveToastsAndRefreshesTimer() async {
        let (suiteName, defaults, cacheDir, model) = makeFixture()
        defer {
            model.stop()
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        model.showToast("无法连接到工作台", tone: .bad, durationMs: 50)
        XCTAssertEqual(model.toasts.count, 1)

        // Identical (message, tone, actionLabel) deduplicates and refreshes timer to 220ms
        model.showToast("无法连接到工作台", tone: .bad, durationMs: 220)
        XCTAssertEqual(model.toasts.count, 1)

        // Different tone is NOT deduplicated
        model.showToast("无法连接到工作台", tone: .warn, durationMs: 220)
        XCTAssertEqual(model.toasts.count, 2)

        // Different actionLabel is NOT deduplicated
        model.showToast("无法连接到工作台", tone: .bad, actionLabel: "重试", durationMs: 220)
        XCTAssertEqual(model.toasts.count, 3)

        // After 90ms (past original 50ms), the refreshed .bad toast must still be active
        try? await Task.sleep(for: .milliseconds(90))
        XCTAssertEqual(model.toasts.count, 3)

        // After full refreshed duration, all expire
        try? await Task.sleep(for: .milliseconds(220))
        XCTAssertTrue(model.toasts.isEmpty)
    }

    func testMainShellCompactConnectionLabelsAndBackgroundAuthTransition() {
        XCTAssertEqual(MainShellView.compactConnectionLabel(for: .checking), "检查中")
        XCTAssertEqual(MainShellView.compactConnectionLabel(for: .connected(accountName: "张局长")), "OA 已连接")
        XCTAssertEqual(MainShellView.compactConnectionLabel(for: .connected(accountName: nil)), "OA 已连接")
        XCTAssertEqual(MainShellView.compactConnectionLabel(for: .loginRequired), "OA 未登录")
        XCTAssertEqual(MainShellView.compactConnectionLabel(for: .error("timeout")), "连接异常")

        // Background while authenticating stays unlocked, then locks as soon as authenticating becomes false
        XCTAssertFalse(
            AppModel.shouldLockOnScenePhase(
                .background,
                isBiometricAuthenticating: true,
                skipBiometricLock: false
            )
        )
        XCTAssertTrue(
            AppModel.shouldLockOnScenePhase(
                .background,
                isBiometricAuthenticating: false,
                skipBiometricLock: false
            )
        )
        XCTAssertFalse(
            AppModel.shouldLockOnScenePhase(
                .background,
                isBiometricAuthenticating: false,
                skipBiometricLock: true
            )
        )
    }

    func testConfirmAsyncResolvesPreemptsAndUnpairCancelsPending() async {
        let (suiteName, defaults, cacheDir, model) = makeFixture()
        defer {
            model.stop()
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        let acceptTask = Task { @MainActor in
            await model.confirm(
                title: "删除确认",
                message: "确定删除吗？",
                confirmLabel: "删除",
                cancelLabel: "取消",
                danger: true
            )
        }
        await Task.yield()
        XCTAssertEqual(model.pendingConfirm?.title, "删除确认")
        XCTAssertEqual(model.pendingConfirm?.isDanger, true)
        model.resolveConfirm(true)
        let accepted = await acceptTask.value
        XCTAssertTrue(accepted)
        XCTAssertNil(model.pendingConfirm)

        // Preemption: second confirm resolves prior pending continuation with false
        let firstTask = Task { @MainActor in
            await model.confirm(message: "第一条确认")
        }
        await Task.yield()
        let secondTask = Task { @MainActor in
            await model.confirm(message: "第二条确认")
        }
        await Task.yield()
        let firstResult = await firstTask.value
        XCTAssertFalse(firstResult)
        XCTAssertEqual(model.pendingConfirm?.message, "第二条确认")

        // unpair() resolves any pending confirm with false
        model.unpair()
        let secondResult = await secondTask.value
        XCTAssertFalse(secondResult)
        XCTAssertNil(model.pendingConfirm)
    }

    func testNavigatePushRoutingAndUnpairWipesCache() async throws {
        let (suiteName, defaults, cacheDir, model) = makeFixture()
        defer {
            model.stop()
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        try model.cache.save(Data("cached-doc".utf8), name: "doc_probe")
        XCTAssertNotNil(model.cache.load(name: "doc_probe"))

        await model.refreshAll()
        XCTAssertNotNil(model.me)
        XCTAssertNotNil(model.currentBatch)
        XCTAssertEqual(model.reviewBadgeCount, 3)

        model.navigate(to: .settings, sectionAnchor: "devices")
        XCTAssertEqual(model.tab, .settings)
        XCTAssertEqual(model.pendingSectionAnchor, "devices")

        model.handlePush(["kind": "tasks"])
        XCTAssertEqual(model.tab, .tasks)

        model.handlePush(["kind": "login"])
        XCTAssertTrue(model.showLogin)

        model.handlePush(["kind": "assistant"])
        XCTAssertTrue(model.showReminderCenter)

        model.handlePush(["kind": "batch", "id": "batch_mock_20261126"])
        XCTAssertEqual(model.tab, .review)

        model.unpair()
        XCTAssertFalse(model.paired)
        XCTAssertNil(model.me)
        XCTAssertTrue(model.batches.isEmpty)
        XCTAssertNil(model.currentBatch)
        XCTAssertFalse(model.showLogin)
        XCTAssertFalse(model.showReminderCenter)
        XCTAssertTrue(model.assistantReminders.isEmpty)
        XCTAssertNil(model.dueSummary)
        XCTAssertNil(model.cache.load(name: "doc_probe"))
    }

    func testCheckConnectionStatusHandlesOkDegradedDownLoginRequiredAndNetworkError() async {
        nonisolated(unsafe) var statusJSON = #"{"overall":"ok","login":{"state":"logged_in","message":"ok","otp_sent":false},"account":{"id":"1","name":"张局长","verified":true,"source":"oa"},"recommendations":[],"layers":[]}"#
        nonisolated(unsafe) var statusCode = 200
        nonisolated(unsafe) var throwNetwork = false

        let (suiteName, defaults, cacheDir, _, model) = makeNetworkFixture { req, _ in
            if throwNetwork {
                throw URLError(.cannotConnectToHost)
            }
            let resp = HTTPURLResponse(url: req.url!, statusCode: statusCode, httpVersion: nil, headerFields: nil)!
            return (resp, Data(statusJSON.utf8))
        }
        defer {
            MockURLProtocol.handler = nil
            model.stop()
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        // 1. ok -> .connected
        await model.checkConnectionStatus(silent: false)
        XCTAssertEqual(model.connectionState, .connected(accountName: "张局长"))
        XCTAssertEqual(model.connectionState.label, "已连接 · 张局长")
        XCTAssertEqual(model.toasts.last?.tone, .ok)

        // 2. silent refresh while connected must NOT clobber .connected with .checking
        statusJSON = #"{"overall":"degraded","login":null,"account":null,"recommendations":["浏览器代理不可达"],"layers":[]}"#
        await model.checkConnectionStatus(silent: true)
        XCTAssertEqual(model.connectionState, .error("浏览器代理不可达"))
        XCTAssertEqual(model.connectionState.label, "连接异常")

        // 3. degraded / down must NOT become .connected
        statusJSON = #"{"overall":"down","login":null,"account":null,"recommendations":[],"layers":[]}"#
        await model.checkConnectionStatus(silent: false)
        XCTAssertEqual(model.connectionState, .error("连接异常"))

        // 4. login_required via JSON payload
        statusJSON = #"{"overall":"login_required","login":{"state":"login_required","message":"请登录 OA","otp_sent":false},"account":null,"recommendations":[],"layers":[]}"#
        await model.checkConnectionStatus(silent: true)
        XCTAssertEqual(model.connectionState, .loginRequired)
        XCTAssertTrue(model.showLogin)

        // 5. login_required via HTTP 401 LOGIN_REQUIRED error
        model.showLogin = false
        statusCode = 401
        statusJSON = #"{"error":{"code":"LOGIN_REQUIRED","message":"会话过期"}}"#
        await model.checkConnectionStatus(silent: false)
        XCTAssertEqual(model.connectionState, .loginRequired)
        XCTAssertTrue(model.showLogin)

        // 6. network error surfaces 连接异常
        throwNetwork = true
        await model.checkConnectionStatus(silent: false)
        if case .error(let msg) = model.connectionState {
            XCTAssertTrue(msg.contains("连接异常"))
        } else {
            XCTFail("Expected .error state")
        }
    }

    func testSilentRefreshPreservesConnectedWhileInFlight() async {
        let (suiteName, defaults, cacheDir, model) = makeFixture()
        defer {
            model.stop()
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        // Seed connected state before silent check
        model.connectionState = .connected(accountName: "测试账号")
        // Verify silent check keeps .connected -> .connected without ever transitioning through .checking
        var observedChecking = false
        let cancellable = model.$connectionState.sink { state in
            if state == .checking { observedChecking = true }
        }
        defer { cancellable.cancel() }

        await model.checkConnectionStatus(silent: true)
        XCTAssertFalse(observedChecking)
        XCTAssertEqual(model.connectionState, .connected(accountName: "测试账号"))
    }

    func testRunCatchingLoginRequiredAndStartIdempotencyAndTabContract() async {
        let (suiteName, defaults, cacheDir, model) = makeFixture()
        defer {
            model.stop()
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        XCTAssertEqual(OATab.allCases.map(\.rawValue), ["review", "tasks", "assistant", "kb", "weekly", "settings"])
        XCTAssertEqual(OATab.allCases.map(\.accessibilityId), [
            "oa.tab.review", "oa.tab.tasks", "oa.tab.assistant", "oa.tab.kb", "oa.tab.weekly", "oa.tab.settings",
        ])

        await model.run {
            throw APIError.server(code: "LOGIN_REQUIRED", message: "需重新登录", status: 401)
        }
        XCTAssertTrue(model.showLogin)
        XCTAssertEqual(model.connectionState, .loginRequired)
        XCTAssertEqual(model.error, "需重新登录")

        // Idempotent start() guard
        XCTAssertFalse(model.isStarted)
        model.start()
        XCTAssertTrue(model.isStarted)
        model.start()
        XCTAssertTrue(model.isStarted)
        model.stop()
        XCTAssertFalse(model.isStarted)
    }

    func testSSEEventsAndLockScreenBiometricStateHelpersAndCacheToggle() async throws {
        let ssePayload = [
            #"data: {"type":"hello"}"#,
            #"data: {"type":"login_required"}"#,
            #"data: {"type":"login","state":"logged_in"}"#,
            #"data: {"type":"submitted","batch_id":"b_1"}"#,
        ].joined(separator: "\n") + "\n"

        let (suiteName, defaults, cacheDir, cache, model) = makeNetworkFixture { req, _ in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            switch req.url?.path {
            case "/api/v1/events":
                return (resp, Data(ssePayload.utf8))
            case "/api/v1/me":
                return (resp, Data(#"{"user":"sse@example.com","device":{"device_id":"d","name":"n","platform":"ios"},"model":"m","running_batch":null,"reminders":{"overdue":0,"soon":0,"open":0}}"#.utf8))
            case "/api/v1/batches":
                return (resp, Data(#"{"batches":[],"running":null}"#.utf8))
            case "/api/v1/reminders":
                return (resp, Data(#"{"overdue":1,"soon":0,"open":1}"#.utf8))
            case "/api/v1/assistant/reminders":
                return (resp, Data(#"{"reminders":[]}"#.utf8))
            case "/api/v1/status":
                return (resp, Data(#"{"overall":"ok","login":{"state":"logged_in","message":"ok","otp_sent":false},"account":{"id":"1","name":"测试","verified":true,"source":"oa"},"recommendations":[],"layers":[]}"#.utf8))
            default:
                return (resp, Data(#"{}"#.utf8))
            }
        }
        defer {
            MockURLProtocol.handler = nil
            model.stop()
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        model.start()
        try? await Task.sleep(for: .milliseconds(200))
        model.stop()
        if case .connected = model.connectionState {
            // Connected either via status() or SSE login event
        } else {
            XCTFail("Expected .connected state, got \(model.connectionState)")
        }
        XCTAssertFalse(model.showLogin)
        XCTAssertEqual(model.dueCount, 1)

        // Lock screen / privacy cover scenePhase helpers
        XCTAssertFalse(AppModel.shouldLockOnScenePhase(.inactive, isBiometricAuthenticating: false, skipBiometricLock: false))
        XCTAssertTrue(AppModel.shouldLockOnScenePhase(.background, isBiometricAuthenticating: false, skipBiometricLock: false))
        XCTAssertFalse(AppModel.shouldLockOnScenePhase(.background, isBiometricAuthenticating: true, skipBiometricLock: false))
        XCTAssertFalse(AppModel.shouldLockOnScenePhase(.background, isBiometricAuthenticating: false, skipBiometricLock: true))

        XCTAssertTrue(AppModel.shouldShowPrivacyCover(phase: .inactive, unlocked: true, isBiometricAuthenticating: false, skipBiometricLock: false))
        XCTAssertFalse(AppModel.shouldShowPrivacyCover(phase: .inactive, unlocked: true, isBiometricAuthenticating: true, skipBiometricLock: false))
        XCTAssertFalse(AppModel.shouldShowPrivacyCover(phase: .active, unlocked: true, isBiometricAuthenticating: false, skipBiometricLock: false))

        // Biometric tracking depth
        XCTAssertFalse(model.isBiometricAuthenticating)
        await model.withBiometricAuth {
            XCTAssertTrue(model.isBiometricAuthenticating)
        }
        XCTAssertFalse(model.isBiometricAuthenticating)

        // Cache toggle clears cache and persists in userDefaults
        try cache.save(Data("abc".utf8), name: "toggle_probe")
        XCTAssertTrue(model.cacheEnabled)
        model.setCacheEnabled(false)
        XCTAssertFalse(model.cacheEnabled)
        XCTAssertNil(cache.load(name: "toggle_probe"))
        XCTAssertEqual(defaults.object(forKey: AppModel.cacheEnabledStorageKey) as? Bool, false)
    }
}
