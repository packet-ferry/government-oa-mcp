import XCTest
@testable import GongwenIOS

@MainActor
final class ReviewAndFeaturesTests: XCTestCase {
    func testCloudCapacityUtf16Calculations() {
        XCTAssertEqual(CloudCapacity.utf16Count("abc"), 3)
        XCTAssertEqual(CloudCapacity.utf16Count("😀"), 2)
        XCTAssertEqual(CloudCapacity.estimatedBlocks(for: String(repeating: "甲", count: 50_001)), 2)
        XCTAssertEqual(CloudCapacity.volumePercentage(units: 225_000), 50)
        XCTAssertEqual(CloudCapacity.volumePercentage(units: 500_000), 100)
        XCTAssertEqual(CloudCapacity.formattedUnits(45_000), "4.5 万")
    }

    func testArchiveHasUncheckedTasksBlocking() {
        let checked = Archive(
            handling: ["task"],
            tasks: [ArchiveTask(item: "报送台账", units: ["房管所"], direction: "down", uncertain: false)]
        )
        XCTAssertFalse(checked.hasUncheckedTasks)

        let missingUnit = Archive(
            handling: ["task"],
            tasks: [ArchiveTask(item: "报送台账", units: [], direction: "down", uncertain: false)]
        )
        XCTAssertTrue(missingUnit.hasUncheckedTasks)

        let uncertain = Archive(
            handling: ["task"],
            tasks: [ArchiveTask(item: "报送台账", units: ["房管所"], direction: "down", uncertain: true)]
        )
        XCTAssertTrue(uncertain.hasUncheckedTasks)
    }

    func testSingleSubmitLeavesOtherCardsActionable() async throws {
        let model = MockEnvironment.makeAppModel(arguments: ["-UITestMockMode", "-ResetMockState"])
        await model.refreshAll()
        let cards = try XCTUnwrap(model.currentBatch?.cards)
        let readyCards = cards.filter { $0.status == "ready" }
        XCTAssertGreaterThanOrEqual(readyCards.count, 2)

        let first = try XCTUnwrap(readyCards.first { !$0.uncertainTasks })
        let second = try XCTUnwrap(readyCards.first { $0.card_id != first.card_id })

        let saved = try await model.api.saveOpinion(first.card_id, "单件核准意见")
        XCTAssertEqual(saved.final_opinion, "单件核准意见")

        let (result, rejected) = try await model.approveCards([first.card_id]) { ch in
            "确认批准并提交本件（\(ch.items.count) 件）"
        }
        XCTAssertNotNil(result)
        XCTAssertTrue(rejected.isEmpty)

        let refreshed = try await model.api.batch(first.batch_id)
        let updatedFirst = try XCTUnwrap(refreshed.cards.first { $0.card_id == first.card_id })
        let updatedSecond = try XCTUnwrap(refreshed.cards.first { $0.card_id == second.card_id })
        XCTAssertEqual(updatedFirst.status, "submitted")
        XCTAssertEqual(updatedSecond.status, "ready")
    }

    func testTaskInlineDoneAndUndoAndSettingsSave() async throws {
        let model = MockEnvironment.makeAppModel(arguments: ["-UITestMockMode", "-ResetMockState"])
        await model.loadTasks("open")
        let firstTask = try XCTUnwrap(model.tasks.first)
        let prevStatus = firstTask.status

        _ = try await model.api.updateTask(firstTask.task_id, progress: nil, status: "done")
        let closed = try await model.api.tasks(status: "closed", direction: nil, unit: nil)
        XCTAssertTrue(closed.tasks.contains { $0.task_id == firstTask.task_id })

        _ = try await model.api.updateTask(firstTask.task_id, progress: nil, status: prevStatus)
        let reopened = try await model.api.tasks(status: "open", direction: nil, unit: nil)
        XCTAssertTrue(reopened.tasks.contains { $0.task_id == firstTask.task_id })

        let s = try await model.api.settings()
        XCTAssertFalse(s.llm.model.isEmpty)
        let updated = try await model.api.setApiKey(env: "GEMINI_API_KEY", key: "test-key")
        XCTAssertEqual(updated.keys["GEMINI_API_KEY"], "saved")
    }
}
