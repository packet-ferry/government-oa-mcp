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

    func testToastDurationsActionCallbackAndImmediateDismissal() async {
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

        let actionToastId = model.toasts[1].id
        model.triggerToastAction(actionToastId)
        XCTAssertTrue(undone)
        XCTAssertEqual(model.toasts.count, 1)

        model.dismissToast(model.toasts[0].id)
        XCTAssertTrue(model.toasts.isEmpty)

        // Verify short custom duration auto-dismisses genuinely
        model.showToast("瞬时提示", tone: .info, durationMs: 40)
        XCTAssertEqual(model.toasts.count, 1)
        try? await Task.sleep(for: .milliseconds(120))
        XCTAssertTrue(model.toasts.isEmpty)
    }

    func testConfirmAsyncResolvesTrueAndFalse() async {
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

        let cancelTask = Task { @MainActor in
            await model.confirm(message: "继续吗？")
        }
        await Task.yield()
        XCTAssertNotNil(model.pendingConfirm)
        model.resolveConfirm(false)
        let cancelled = await cancelTask.value
        XCTAssertFalse(cancelled)
        XCTAssertNil(model.pendingConfirm)
    }

    func testNavigatePushRoutingAndUnpairReset() async {
        let (suiteName, defaults, cacheDir, model) = makeFixture()
        defer {
            model.stop()
            try? FileManager.default.removeItem(at: cacheDir)
            defaults.removePersistentDomain(forName: suiteName)
        }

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
    }
}
