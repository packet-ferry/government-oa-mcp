import XCTest
@testable import GongwenIOS

final class DTODecodingTests: XCTestCase {
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    func testArchivePreservesUnknownExtraKeysAndSupportsThreeArgTaskInit() throws {
        let task = ArchiveTask(item: "测试", units: [], direction: "down")
        XCTAssertNil(task.deadline)

        let json = """
        {
          "handling": ["policy", "task"],
          "domains": ["住房保障"],
          "tasks": [
            { "item": "核实情况", "units": [], "direction": "down", "uncertain": true }
          ],
          "policy": {
            "doc_no": "政办发〔2026〕1号",
            "issuer": "市政府办公厅",
            "issued_date": "2026-01-10",
            "points": [{ "text": "要点1", "source": "正文", "location": "第1条" }]
          },
          "task_links": [
            {
              "task_id": "t_1",
              "item": "旧事项",
              "action": "merge",
              "note": "已合并",
              "new_deadline": "2026-12-20",
              "merged_item": "合并后的总督办事项",
              "add_units": ["房管所"]
            }
          ],
          "entities": [{ "name": "阳光小区", "type": "community" }],
          "related": [{ "doc_id": "kb_1", "title": "旧文件", "relation": "supplements", "note": "补充" }],
          "custom_unknown_flag": "keep_me",
          "custom_nested": { "count": 42 }
        }
        """

        let decoded = try decoder.decode(Archive.self, from: Data(json.utf8))
        XCTAssertTrue(decoded.hasUncheckedTasks)
        XCTAssertEqual(decoded.policy?.doc_no, "政办发〔2026〕1号")
        XCTAssertEqual(decoded.task_links?.first?.task_id, "t_1")
        XCTAssertEqual(decoded.task_links?.first?.merged_item, "合并后的总督办事项")
        XCTAssertEqual(decoded.task_links?.first?.add_units, ["房管所"])
        XCTAssertEqual(decoded.entities?.first?.name, "阳光小区")
        XCTAssertEqual(decoded.related?.first?.doc_id, "kb_1")
        XCTAssertEqual(decoded.extra["custom_unknown_flag"]?.stringValue, "keep_me")
        XCTAssertEqual(decoded.extra["custom_nested"]?.objectValue?["count"]?.intValue, 42)

        let reencoded = try encoder.encode(decoded)
        let roundTripped = try decoder.decode(Archive.self, from: reencoded)
        XCTAssertEqual(roundTripped.extra["custom_unknown_flag"]?.stringValue, "keep_me")
        XCTAssertEqual(roundTripped.extra["custom_nested"]?.objectValue?["count"]?.intValue, 42)
        let askJson = """
        {
          "answer": "已按要求调整。",
          "revised_opinion": "请房管所牵头抓紧落实。",
          "revised_tasks": [
            { "item": "牵头落实排查", "units": ["房管所"], "direction": "down", "deadline": "2026-12-25", "uncertain": false }
          ]
        }
        """
        let ask = try decoder.decode(AskAnswer.self, from: Data(askJson.utf8))
        XCTAssertEqual(ask.revised_opinion, "请房管所牵头抓紧落实。")
        XCTAssertEqual(ask.revised_tasks?.first?.units, ["房管所"])
    }

    func testReviewDocumentAndAttachmentAndExtractedBundleDecode() throws {
        let docJson = """
        {
          "title": "关于开展专项检查的通知",
          "fields": { "来文单位": "市住建局", "文号": "建字〔2026〕9号" },
          "current_node": "分管领导批示",
          "actionable": true,
          "opinions": [{ "user": "张三", "node": "拟办", "at": "2026-11-20", "text": "呈领导阅示。" }],
          "attachments": [{ "attachment_id": "280001:att1", "name": "附件1.pdf", "field": "附件", "downloadable": true }]
        }
        """
        let doc = try decoder.decode(CardDocumentResponse.self, from: Data(docJson.utf8))
        XCTAssertEqual(doc.fields["来文单位"], "市住建局")
        XCTAssertEqual(doc.attachments.first?.id, "280001:att1")

        let sliceJson = """
        {
          "attachment_id": "280001:att1",
          "name": "附件1.pdf",
          "format": "pdf",
          "expected_pages": 12,
          "unit_count": 12,
          "completeness": "complete",
          "completeness_reasons": [],
          "warnings": [],
          "mode": "content",
          "text": "第1页正文",
          "units_returned": ["p1"],
          "chars_returned": 5,
          "total_chars": 5,
          "truncated": false,
          "next_cursor": null
        }
        """
        let slice = try decoder.decode(CardAttachmentSlice.self, from: Data(sliceJson.utf8))
        XCTAssertEqual(slice.mode, "content")
        XCTAssertEqual(slice.expected_pages, 12)

        let bundleJson = """
        {
          "card_id": "c_1",
          "request_id": "280001",
          "title": "通知",
          "version_id": "v_1",
          "completeness": "complete",
          "warnings": [],
          "summary_text": "摘要",
          "form": { "text": "表单文本", "chars": 4, "truncated": false },
          "attachments": [{
            "attachment_id": "280001:att1",
            "name": "附件1.pdf",
            "field": "附件",
            "downloadable": true,
            "format": "pdf",
            "expected_pages": 3,
            "unit_count": 3,
            "completeness": "complete",
            "completeness_reasons": [],
            "warnings": [],
            "chars": 100,
            "text": "附件正文"
          }],
          "assembled_text": "完整正文"
        }
        """
        let bundle = try decoder.decode(ExtractedOaCardBundle.self, from: Data(bundleJson.utf8))
        XCTAssertEqual(bundle.form.chars, 4)
        XCTAssertEqual(bundle.attachments.count, 1)
    }

    func testAssistantKBVolumesAndCloudCapacityUTF16() throws {
        let contentsJson = """
        {
          "collections": ["政策与办事依据", "OA 公文与办理记录", "会议与录音记录"],
          "contents": [{
            "source_id": "s1",
            "title": "工作例会录音",
            "kind": "audio",
            "data_class": "internal",
            "version_id": "v1",
            "completeness": "complete",
            "created_at": 1700000000000,
            "collection": "会议与录音记录",
            "publication": { "date": "2026-11-26 10:00", "title": "2026-11-26 10:00 工作例会录音", "time": "2026-11-26 10:00", "source": "本地录音转写" }
          }],
          "drafts": [{ "draft_id": "d1", "version_id": "v1", "draft_hash": "abc", "status": "pending" }],
          "releases": [{ "release_id": "r1", "content_hash": "def", "status": "pending" }]
        }
        """
        let contents = try decoder.decode(AssistantDraftIndex.self, from: Data(contentsJson.utf8))
        XCTAssertEqual(contents.contents?.first?.collection, "会议与录音记录")
        XCTAssertEqual(contents.releases?.first?.id, "r1")

        // Surrogate-pair emoji takes 2 UTF-16 code units, matching JavaScript String.length
        let textWithEmoji = "公文😀测试"
        XCTAssertEqual(CloudCapacity.utf16Count(textWithEmoji), 6)
        XCTAssertEqual(CloudCapacity.estimatedBlocks(for: String(repeating: "a", count: 50_001)), 2)
        XCTAssertEqual(CloudCapacity.volumePercentage(units: 225_000), 50)
        XCTAssertEqual(CloudCapacity.volumePercentage(units: 500_000), 100)
        XCTAssertEqual(CloudCapacity.formattedUnits(45_000), "4.5 万")
        XCTAssertEqual(CloudCapacity.formattedUnits(800), "800")

        let volsJson = """
        {
          "collections": ["政策与办事依据"],
          "volumes": [{ "collection": "政策与办事依据", "seq": 1, "document_id": "doc123", "status": "active", "units": 90000 }]
        }
        """
        let vols = try decoder.decode(CloudVolumesResponse.self, from: Data(volsJson.utf8))
        XCTAssertEqual(vols.volumes.first?.units, 90_000)

        let remJson = """
        {
          "reminders": [
            { "event_id": "e1", "kind": "task-reminder", "payload_json": "{}", "created_at": 1000, "item": "报送材料", "units": ["办公室"], "deadline": "2026-11-30" },
            { "event_id": "e2", "kind": "meeting-reminder", "payload_json": "{}", "created_at": 2000, "title": "专题会", "start_at": "2026-11-27T09:00:00+08:00" }
          ]
        }
        """
        let reminders = try decoder.decode(AssistantRemindersResponse.self, from: Data(remJson.utf8))
        XCTAssertEqual(reminders.reminders.count, 2)
        XCTAssertEqual(reminders.reminders[0].item, "报送材料")
        XCTAssertEqual(reminders.reminders[1].title, "专题会")
    }

    func testTaskUpdateResponseDecodesBothGoogleOkAndLocalTaskRow() throws {
        let googleResp = try decoder.decode(TaskUpdateResponse.self, from: Data(#"{"ok": true}"#.utf8))
        XCTAssertEqual(googleResp.ok, true)
        XCTAssertNil(googleResp.task)

        let localJson = """
        {
          "task_id": "t_1",
          "request_id": "280001",
          "source_title": "通知",
          "item": "落实整改",
          "units": ["住建科"],
          "direction": "down",
          "deadline": "2026-12-01",
          "deadline_text": "12月1日前",
          "quote": "请住建科落实",
          "source": "正文",
          "status": "done",
          "progress": [{ "at": 1700000000000, "by": "tester", "text": "已办结" }],
          "created_at": 1700000000000,
          "updated_at": 1700000001000,
          "due": "closed"
        }
        """
        let localResp = try decoder.decode(TaskUpdateResponse.self, from: Data(localJson.utf8))
        XCTAssertEqual(localResp.ok, true)
        XCTAssertEqual(localResp.task?.task_id, "t_1")
        XCTAssertEqual(localResp.task?.status, "done")

        let taskListJson = """
        { "source": "google", "tasks": [], "units": ["住建科"] }
        """
        let list = try decoder.decode(TaskList.self, from: Data(taskListJson.utf8))
        XCTAssertEqual(list.source, "google")

        XCTAssertThrowsError(try decoder.decode(TaskUpdateResponse.self, from: Data("{}".utf8)))
    }

    func testWeeklyUsageSettingsDevicesAndGoogleSetupDecode() throws {
        let weeklyJson = """
        {
          "week": "2026-11-23",
          "range": { "from": "2026-11-23", "to": "2026-11-29" },
          "reviewed": 5,
          "submitted": [{ "request_id": "101", "title": "公文1", "opinion": "已阅。" }],
          "new_policies": [],
          "new_tasks": [],
          "closed_tasks": [],
          "progress": [],
          "due_this_week": [],
          "overdue": [],
          "hot_entities": [{ "name": "城南片区", "count": 3 }],
          "meetings": [{ "title": "例会", "date": "2026-11-24", "place": "301室" }],
          "summary": "本周共批阅5件。"
        }
        """
        let weekly = try decoder.decode(WeeklyData.self, from: Data(weeklyJson.utf8))
        XCTAssertEqual(weekly.reviewed, 5)
        XCTAssertEqual(weekly.hot_entities.first?.name, "城南片区")

        let usageJson = """
        {
          "days": 30,
          "docs": 12,
          "models": [{ "model": "claude-sonnet", "docs": 12, "ok": 11, "input": 12000, "output": 3000, "avg_input": 1000, "avg_output": 250, "success_rate": 92 }],
          "top": [{ "request_id": "101", "title": "大件公文", "model": "claude-sonnet", "input": 4000, "output": 1000, "total": 5000, "at": 1700000000000 }]
        }
        """
        let usage = try decoder.decode(UsageStatsResponse.self, from: Data(usageJson.utf8))
        XCTAssertEqual(usage.models.first?.success_rate, 92)

        let settingsJson = """
        {
          "llm": {
            "provider": "anthropic",
            "model": "claude-sonnet",
            "base_url": "",
            "api_key_env": "ANTHROPIC_API_KEY",
            "max_steps": 12,
            "tool_result_chars": 8000,
            "total_chars": 120000,
            "claude_code": { "cli_path": "/usr/local/bin/claude", "model": "", "timeout_ms": 300000, "use_subscription": true },
            "antigravity": { "cli_path": "/usr/local/bin/agy", "model": "", "timeout_ms": 300000 }
          },
          "keys": { "ANTHROPIC_API_KEY": "env", "GEMINI_API_KEY": "none" },
          "context": {
            "role": "分管副局长",
            "supervised_units": ["住建科"],
            "domains": ["住房保障"],
            "style_rules": ["简洁明确"],
            "default_opinion_when_no_task": "已阅。"
          },
          "ocr": { "paddle": { "enabled": true, "max_pages_per_attachment": 30, "available": true } },
          "readonly": {
            "allowed_logins": ["u@example.com"],
            "allowed_origins": [],
            "oa_base_url": "https://oa.internal",
            "cdp_endpoint": "http://127.0.0.1:9222",
            "data_dir": "/data",
            "config_file": "/config.json"
          },
          "system": {
            "security": { "enabled": true, "processing_mode": "non_sensitive", "trusted_devices_count": 1, "public_sources_count": 0 },
            "internal_llm": { "configured": false, "base_url": "", "model": "" },
            "audio": { "enabled": false, "inboxes": [], "ffprobe_exists": true },
            "asr": { "python_configured": false, "python_exists": false, "models_exists": false },
            "cloud": { "enabled": true, "collection": "政策与办事依据" },
            "scheduler": { "enabled": true },
            "reminders": { "enabled": true, "daily_at": "09:00", "advance_days": 3, "meeting_minutes": 30 },
            "push": { "enabled": false, "daily_at": "09:00" },
            "backup": { "keep": 30 }
          },
          "status": { "claude_cli_exists": true, "agy_cli_exists": false, "reviewer": "anthropic/claude-sonnet" }
        }
        """
        let settings = try decoder.decode(SettingsViewResponse.self, from: Data(settingsJson.utf8))
        XCTAssertEqual(settings.system.security.processing_mode, "non_sensitive")
        XCTAssertEqual(settings.keys["ANTHROPIC_API_KEY"], "env")

        let googleJson = """
        { "authorized": true, "pending": false, "sync_enabled": true }
        """
        let g = try decoder.decode(GoogleSetupStatus.self, from: Data(googleJson.utf8))
        XCTAssertTrue(g.authorized)
        XCTAssertEqual(g.sync_enabled, true)
    }

    func testNotebookModelsDecode() throws {
        let decoder = JSONDecoder()
        let statusJson = """
        {
          "enabled": true,
          "provider": "open-notebook",
          "reachable": true,
          "base_url": "http://127.0.0.1:5055",
          "ui_url": "http://127.0.0.1:8502",
          "cloud_docs_enabled": false,
          "default_notebooks": {
            "policy_id": "notebook:1",
            "policy_name": "政策与办事依据",
            "oa_id": "notebook:2",
            "oa_name": "OA 公文与办理记录"
          }
        }
        """
        let st = try decoder.decode(NotebookStatusResponse.self, from: Data(statusJson.utf8))
        XCTAssertTrue(st.enabled)
        XCTAssertEqual(st.default_notebooks.policy_id, "notebook:1")

        let askJson = """
        {
          "session_id": "chat:1",
          "answer": "依据现行政策执行。",
          "citations": [{
            "index": 1,
            "source_id": "source:1",
            "title": "老旧小区改造办法",
            "excerpt": "每平方米补助100元",
            "doc_no": "灵住建发〔2024〕1号",
            "doc_status": "superseded",
            "is_obsolete": true
          }],
          "mode": "policy_qa",
          "global": false,
          "obsolete_warnings": ["引用 [1] 已失效"]
        }
        """
        let ask = try decoder.decode(NotebookAskResult.self, from: Data(askJson.utf8))
        XCTAssertEqual(ask.mode, .policyQA)
        XCTAssertEqual(ask.citations.first?.obsolete, true)
        XCTAssertEqual(ask.obsolete_warnings.count, 1)
    }
}
