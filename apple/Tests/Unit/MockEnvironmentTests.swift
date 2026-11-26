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

    func testDefaultsNilSuiteResetAndInvalidThemeFallbackAndIfRequested() {
        let cacheDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("oa-mockenv-nil-\(UUID().uuidString)", isDirectory: true)
        defer {
            try? FileManager.default.removeItem(at: cacheDir)
            UserDefaults(suiteName: MockEnvironment.uiTestSuiteName)?
                .removePersistentDomain(forName: MockEnvironment.uiTestSuiteName)
        }

        // Seed uiTestSuiteName before reset
        let suiteDefaults = UserDefaults(suiteName: MockEnvironment.uiTestSuiteName)!
        OATheme.dark.save(to: suiteDefaults)

        let model = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-ResetMockState", "-InitialTheme", "invalid_sepia"],
            defaults: nil,
            cacheDirectory: cacheDir
        )
        defer { model.stop() }
        XCTAssertEqual(model.theme, .frost)

        // Trailing -InitialTheme without value falls back cleanly
        let trailingModel = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-InitialTheme"],
            defaults: suiteDefaults,
            cacheDirectory: cacheDir
        )
        defer { trailingModel.stop() }
        XCTAssertEqual(trailingModel.theme, .frost)

        // Unit test host args don't include -UITestMockMode -> nil
        XCTAssertNil(MockEnvironment.makeAppModelIfRequested())
    }

    func testMockScenarioAndPascalCaseFlagParsingAndR1Scenarios() async throws {
        let (suiteName, defaults, cacheDir) = makeFixture()
        defer {
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

        // Verify all 33 scenarios parse via both -MockScenario <name> and -Mock<PascalCase>
        for scenario in MockScenario.allCases {
            let fromArg = MockScenario.parse(arguments: ["-MockScenario", scenario.rawValue])
            XCTAssertEqual(fromArg, [scenario], "Failed -MockScenario for \(scenario.rawValue)")

            let pascal = scenario.rawValue.split(separator: "_").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined()
            let fromFlag = MockScenario.parse(arguments: ["-Mock\(pascal)"])
            XCTAssertEqual(fromFlag, [scenario], "Failed -Mock\(pascal)")
        }

        // Special uppercase acronyms used by E2E suite
        XCTAssertEqual(MockScenario.parse(arguments: ["-MockRequireOALogin"]), [.requireOALogin])
        XCTAssertEqual(MockScenario.parse(arguments: ["-MockSparseCardDTO"]), [.sparseCardDTO])
        XCTAssertEqual(MockScenario.parse(arguments: ["-MockKBDocMissingBody"]), [.kbDocMissingBody])
        XCTAssertEqual(MockScenario.parse(arguments: ["-MockFullVolumeNoDocID"]), [.fullVolumeNoDocId])

        // Lowercase -mock* flags and dangling -MockScenario edge cases
        XCTAssertEqual(
            MockScenario.parse(arguments: ["-mockrequireoalogin", "-mocksparsecarddto", "-mockkbdocmissingbody", "-mockfullvolumenodocid"]),
            [.requireOALogin, .sparseCardDTO, .kbDocMissingBody, .fullVolumeNoDocId]
        )
        XCTAssertEqual(MockScenario.parse(arguments: ["-MockScenario", "-InitialTheme", "sage"]), [])
        XCTAssertEqual(MockScenario.parse(arguments: ["-MockScenario", "-MockNetworkError"]), [.networkError])
        XCTAssertEqual(MockScenario.parse(arguments: ["-MockScenario"]), [])

        // 1. require_oa_login
        let loginModel = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-MockScenario", "require_oa_login"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { loginModel.stop() }
        let loginStatus = try await loginModel.api.status()
        XCTAssertEqual(loginStatus.overall, "login_required")
        XCTAssertEqual(loginStatus.login?.state, "login_required")
        do {
            _ = try await loginModel.api.batches()
            XCTFail("Expected LOGIN_REQUIRED")
        } catch let e as APIError {
            XCTAssertTrue(e.isLoginRequired)
        }
        let otpResp = try await loginModel.api.login("otp", otp: "123456")
        XCTAssertEqual(otpResp.login?.state, "logged_in")
        let postLoginBatches = try await loginModel.api.batches()
        XCTAssertFalse(postLoginBatches.batches.isEmpty)

        // 2. network_error
        let netModel = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-MockNetworkError"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { netModel.stop() }
        do {
            _ = try await netModel.api.status()
            XCTFail("Expected APIError.network")
        } catch let e as APIError {
            XCTAssertTrue(e.localizedDescription.contains("连接异常"))
        }

        // 3. running_batch
        let runModel = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-MockRunningBatch"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { runModel.stop() }
        let runBatches = try await runModel.api.batches()
        XCTAssertNotNil(runBatches.running)
        do {
            _ = try await runModel.api.startBatch(limit: 5, skip: [])
            XCTFail("Expected 409 LOCK_BUSY")
        } catch let e as APIError {
            XCTAssertEqual(e.errorCode, "LOCK_BUSY")
        }

        // 4. expired_cache
        let expModel = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-ResetMockState", "-MockExpiredCache"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { expModel.stop() }
        let expiredPath = cacheDir.appendingPathComponent("expired_probe").path
        XCTAssertTrue(FileManager.default.fileExists(atPath: expiredPath))
        XCTAssertNil(expModel.cache.load(name: "expired_probe"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: expiredPath))

        // 5. empty_reminders
        let emptyRemModel = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-MockEmptyReminders"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { emptyRemModel.stop() }
        let emptyRem = try await emptyRemModel.api.reminders()
        let emptyLocal = try await emptyRemModel.api.assistantReminders()
        XCTAssertEqual(emptyRem.overdue, 0)
        XCTAssertEqual(emptyRem.soon, 0)
        XCTAssertTrue(emptyLocal.reminders.isEmpty)

        // 6. reminder_ack_fail
        let ackFailModel = MockEnvironment.makeAppModel(
            arguments: ["-UITestMockMode", "-MockReminderAckFail"],
            defaults: defaults,
            cacheDirectory: cacheDir
        )
        defer { ackFailModel.stop() }
        do {
            _ = try await ackFailModel.api.ackAssistantReminder("rem_task_1")
            XCTFail("Expected ACK_FAILED")
        } catch let e as APIError {
            XCTAssertEqual(e.errorCode, "ACK_FAILED")
        }
    }

    func testMockDeviceKeysAndLoginStatusRegisterUnpair() async throws {
        let keys = MockDeviceKeysProvider(exists: false)
        XCTAssertFalse(keys.exists)
        XCTAssertThrowsError(try keys.signRequest(Data("msg".utf8)))

        let pub = try keys.generate()
        XCTAssertFalse(pub.request.isEmpty)
        XCTAssertFalse(pub.approval.isEmpty)
        XCTAssertTrue(keys.exists)
        XCTAssertFalse(try keys.signRequest(Data("msg".utf8)).isEmpty)
        keys.delete()
        XCTAssertFalse(keys.exists)

        let api = MockAPIClient(paired: false, deviceKeys: keys)
        XCTAssertFalse(api.isPaired)
        try await api.register(payload: PairingPayload(v: 1, url: "https://mock.local", code: "C1"), name: "Test")
        XCTAssertTrue(api.isPaired)
        let st = try await api.status()
        XCTAssertEqual(st.overall, "ok")

        let startLogin = try await api.login("start", otp: nil)
        XCTAssertEqual(startLogin.login?.state, "otp_required")
        let sendOtpLogin = try await api.login("sendotp", otp: nil)
        XCTAssertEqual(sendOtpLogin.login?.otp_sent, true)
        let cancelLogin = try await api.login("cancel", otp: nil)
        XCTAssertEqual(cancelLogin.login?.state, "cancelled")

        api.unpair()
        XCTAssertFalse(api.isPaired)
    }
}
