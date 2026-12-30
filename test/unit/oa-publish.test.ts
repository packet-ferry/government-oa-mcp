import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app.js";
import { defaultConfig } from "../../src/core/config.js";
import {
  assembleOaPublishText,
  assemblePolicyPublishText,
  buildOaHandlingRecordPayload,
  extractOaCardForRelease,
  formatExtractionUnits,
  formatFormBody,
  formatPolicyFormBody,
} from "../../src/content/oa-publish.js";
import { assistantRequest } from "../../src/web/assistant.js";
import { WebServer } from "../../src/web/server.js";
import { Workbench } from "../../src/web/workbench.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function createApp(mode: "strict" | "non_sensitive" = "non_sensitive") {
  const cfg = defaultConfig();
  cfg.data_dir = mkdtempSync(path.join(os.tmpdir(), "oa-publish-unit-"));
  cfg.cloud.enabled = true;
  cfg.cloud.publish_dir = path.join(cfg.data_dir, "publish");
  cfg.security.processing_mode = mode;
  cfg.web.allowed_logins = ["tester@example.com"];
  cleanups.push(() => rmSync(cfg.data_dir, { recursive: true, force: true }));
  const app = new App({ config: cfg });
  cleanups.push(() => app.close());
  return app;
}

function seedCard(
  app: App,
  overrides: Partial<{
    card_id: string;
    request_id: string;
    title: string;
    status: string;
    archive_status: string | null;
    summary: string;
    final_opinion: string | null;
  }> = {},
) {
  const now = Date.now();
  const cardId = overrides.card_id ?? "c_pub_1";
  const requestId = overrides.request_id ?? "31000001";
  const title = overrides.title ?? "关于印发物业管理考核细则的通知";
  app.store.db
    .prepare(
      "INSERT OR IGNORE INTO web_batches(batch_id, created_by, created_at, status, limit_n, skip_json, model) VALUES('b_pub', 'tester@example.com', ?, 'done', 1, '[]', 'test')",
    )
    .run(now);
  app.store.db
    .prepare(
      `INSERT INTO web_cards(card_id, batch_id, seq, request_id, title, received_at, status, archive_status, card_json, final_opinion, updated_at)
       VALUES (?, 'b_pub', 1, ?, ?, '2026-11-26 09:00', ?, ?, ?, ?, ?)`,
    )
    .run(
      cardId,
      requestId,
      title,
      overrides.status ?? "ready",
      overrides.archive_status ?? "pending",
      JSON.stringify({ summary: overrides.summary ?? "摘要：请各单位按通知附件细则落实。" }),
      overrides.final_opinion ?? null,
      now,
    );
  return { cardId, requestId, title };
}

describe("OA 发布到 Google Docs：正文与附件识别拼装", () => {
  it("formatFormBody 合并表单字段与补充正文且不重复已有字段值", () => {
    const out = formatFormBody({
      fields: {
        title: { label: "标题", value: "关于开展安全排查的通知", source: "api" },
        sender: { label: "来文单位", value: "市政府办公厅", source: "api" },
      },
      other_fields: { 文号: "测政办〔2026〕18号" },
      form_text: "关于开展安全排查的通知\n市政府办公厅\n请各区县在 12 月 10 日前报送排查整改台账，并附主要负责同志签字。",
    });
    expect(out).toContain("标题：关于开展安全排查的通知");
    expect(out).toContain("文号：测政办〔2026〕18号");
    expect(out).toContain("请各区县在 12 月 10 日前报送排查整改台账");
    expect(out.match(/市政府办公厅/g)?.length).toBe(1);
  });

  it("formatExtractionUnits 如实标注多页与识别失败页", () => {
    const text = formatExtractionUnits({
      units: [
        { id: "p1", kind: "page", page: 1, text: "第一条 总则内容", status: "text_layer", method: "ofd" },
        { id: "p2", kind: "page", page: 2, text: "", status: "failed", method: "ocr" },
      ],
    });
    expect(text).toContain("[第 1 页]\n第一条 总则内容");
    expect(text).toContain("[第 2 页]\n（该页未能识别或提取失败）");
  });

  it("assembleOaPublishText 拼接摘要、正文与多附件及完整度标签", () => {
    const text = assembleOaPublishText({
      summaryText: "这是批阅摘要",
      formText: "这是公文表单正文",
      attachments: [
        {
          attachment_id: "1:a1",
          name: "考核细则.ofd",
          field: "正文",
          downloadable: true,
          format: "ofd",
          expected_pages: 3,
          unit_count: 3,
          completeness: "complete",
          completeness_reasons: [],
          warnings: [],
          chars: 12,
          text: "第一条 考核标准正文。",
        },
        {
          attachment_id: "1:a2",
          name: "扫描件.pdf",
          field: "附件",
          downloadable: true,
          format: "pdf",
          expected_pages: 2,
          unit_count: 2,
          completeness: "partial",
          completeness_reasons: ["第 2 页模糊"],
          warnings: [],
          chars: 8,
          text: "第一页清晰内容。",
        },
      ],
    });
    expect(text).toContain("【批阅摘要】\n这是批阅摘要");
    expect(text).toContain("【公文正文】\n这是公文表单正文");
    expect(text).toContain("【附件 1：考核细则.ofd（完整识别 · 3 页）】");
    expect(text).toContain("第一条 考核标准正文。");
    expect(text).toContain("【附件 2：扫描件.pdf（部分识别 · 2 页）】\n说明：第 2 页模糊\n第一页清晰内容。");
  });

  it("extract-oa-card 识别正文与全部附件，并如实记录部分失败而不丢弃其他附件", async () => {
    const app = createApp("non_sensitive");
    const { cardId, requestId } = seedCard(app, {
      status: "submitted",
      final_opinion: "请房管所按附件细则执行。",
    });

    vi.spyOn(app.oa, "readDocument").mockResolvedValue({
      request_id: requestId,
      title: "关于印发物业管理考核细则的通知",
      fields: {
        title: { label: "标题", value: "关于印发物业管理考核细则的通知", source: "api" },
        sender: { label: "来文单位", value: "市住建局", source: "api" },
      },
      other_fields: { 文号: "住建发〔2026〕9号" },
      form_text: "现将《物业管理考核细则》印发你们，请结合实际认真抓好贯彻落实。",
      attachments: [
        { attachment_id: `${requestId}:f1`, name: "物业管理考核细则.ofd", field: "正文", size_text: "120KB", downloadable: true, source: "api" },
        { attachment_id: `${requestId}:f2`, name: "评分标准表.xlsx", field: "附件", size_text: "45KB", downloadable: true, source: "api" },
        { attachment_id: `${requestId}:f3`, name: "外链附件.pdf", field: "附件", size_text: null, downloadable: false, source: "dom" },
      ],
      opinions: [],
      opinions_text: "",
      current_node: "办结",
      actionable: false,
      actionable_detail: { approvable_menu: false, approve_buttons: 0, has_editor: false, editor_reason: "已办结" },
      content_version: "v1",
      warnings: [],
      account: null,
    } as never);

    vi.spyOn(app, "attachmentSnapshot").mockImplementation(async (_rid, attId) => {
      if (attId === `${requestId}:f1`) {
        return {
          jobId: "j1",
          name: "物业管理考核细则.ofd",
          result: {
            sha256: "a".repeat(64),
            format: "ofd",
            extractor: "ofd",
            extractor_version: "1",
            expected_pages: 2,
            completeness: "complete",
            completeness_reasons: [],
            visual_verified: false,
            warnings: [],
            units: [
              { id: "p1", kind: "page", page: 1, text: "第一章 总则：规范住宅物业服务考核。", status: "text_layer", method: "ofd" },
              { id: "p2", kind: "page", page: 2, text: "第二章 考核指标：满意率不低于 90%。", status: "text_layer", method: "ofd" },
            ],
          },
        };
      }
      throw new Error("表格文件损坏");
    });
    vi.spyOn(app, "closeOwnedPages").mockResolvedValue(undefined as never);

    const bundle = (await assistantRequest(
      app,
      "POST",
      "/assistant/releases/extract-oa-card",
      { card_id: cardId },
      "tester@example.com",
    )) as Awaited<ReturnType<typeof extractOaCardForRelease>>;

    expect(bundle.completeness).toBe("partial");
    expect(bundle.summary_text).toContain("已提交意见：\n请房管所按附件细则执行。");
    expect(bundle.form.text).toContain("住建发〔2026〕9号");
    expect(bundle.form.text).toContain("请结合实际认真抓好贯彻落实");
    expect(bundle.attachments).toHaveLength(3);
    expect(bundle.attachments[0]!.completeness).toBe("complete");
    expect(bundle.attachments[0]!.text).toContain("满意率不低于 90%");
    expect(bundle.attachments[1]!.completeness).toBe("failed");
    expect(bundle.attachments[1]!.error).toContain("表格文件损坏");
    expect(bundle.attachments[2]!.downloadable).toBe(false);
    expect(bundle.assembled_text).toContain("【公文正文】");
    expect(bundle.assembled_text).toContain("【附件 1：物业管理考核细则.ofd（完整识别 · 2 页）】");
    expect(bundle.assembled_text).toContain("第一章 总则：规范住宅物业服务考核。");
    expect(bundle.assembled_text).toContain("第二章 考核指标：满意率不低于 90%。");

    // 验证已持久化包含表单与附件单元的 content_versions，并在 prepare-oa-card 时复用该 version_id
    const ver = app.content.readVersion(bundle.version_id, {
      principalId: "tester@example.com",
      kind: "trusted-user",
      capabilities: ["internal:read"],
    });
    expect(ver.completeness).toBe("partial");
    expect(ver.chunks.some((c) => c.unit_id === "form")).toBe(true);
    expect(ver.chunks.some((c) => String(c.unit_id).startsWith(`${requestId}:f1:`))).toBe(true);

    const prepared = (await assistantRequest(
      app,
      "POST",
      "/assistant/releases/prepare-oa-card",
      {
        card_id: cardId,
        version_id: bundle.version_id,
        payload: {
          collection: "政策与办事依据",
          title: bundle.title,
          time: "2026-11-26 09:00",
          source: "市住建局",
          domains: ["物业管理"],
          keywords: ["考核细则"],
          text: bundle.assembled_text,
        },
      },
      "tester@example.com",
    )) as { release_id: string; hash: string; payload: { text: string } };
    expect(prepared.payload.text).toContain("满意率不低于 90%");
    const reviewRow = app.store.db
      .prepare("SELECT version_id FROM release_reviews WHERE release_id=?")
      .get(prepared.release_id) as { version_id: string };
    expect(reviewRow.version_id).toBe(bundle.version_id);
  });

  it("prepare-oa-card 通过 HTTP 支持超过 64KB / 50000 字的多附件全文，并继续拦截涉密/排除件与内网线索", async () => {
    const app = createApp("non_sensitive");
    const { cardId } = seedCard(app, { card_id: "c_large" });
    seedCard(app, { card_id: "c_excluded", request_id: "31000002", archive_status: "excluded" });

    const wb = new Workbench(app);
    const server = new WebServer(app, wb);
    const port = await server.start(0);
    cleanups.push(() => server.stop());
    const token = readFileSync(path.join(app.config.data_dir, "secrets", "local-token"), "utf8").trim();
    const base = `http://127.0.0.1:${port}`;
    const headers = { "X-OA-Local-Token": token, "Content-Type": "application/json" };

    // 约 85,000 字（UTF-8 超过 250 KB，远超旧版 64 KB 请求体与 50,000 字限制）
    const largeAttachmentText = "【公文正文】通知正文。\n\n【附件 1：长篇细则.ofd（完整识别）】\n" + "考核条款内容。".repeat(12_000);
    expect(largeAttachmentText.length).toBeGreaterThan(70_000);
    expect(Buffer.byteLength(largeAttachmentText, "utf8")).toBeGreaterThan(200_000);

    const okRes = await fetch(`${base}/api/assistant/releases/prepare-oa-card`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        card_id: cardId,
        payload: {
          collection: "政策与办事依据",
          title: "长附件测试文件",
          time: "2026-11-26",
          source: "市住建局",
          domains: ["物业管理"],
          keywords: [],
          text: largeAttachmentText,
        },
      }),
    });
    expect(okRes.status).toBe(200);
    const okData = (await okRes.json()) as { release_id: string; payload: { text: string } };
    expect(okData.payload.text.length).toBe(largeAttachmentText.length);

    // 排除不入库的卡片必须拒绝提取和发布
    const exRes = await fetch(`${base}/api/assistant/releases/extract-oa-card`, {
      method: "POST",
      headers,
      body: JSON.stringify({ card_id: "c_excluded" }),
    });
    expect(exRes.status).toBe(403);

    // 包含内网 IP 或本地路径的正文必须被 ReleaseService 安全策略拦截
    const leakRes = await fetch(`${base}/api/assistant/releases/prepare-oa-card`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        card_id: cardId,
        payload: {
          collection: "OA 公文与办理记录",
          title: "含内网地址测试",
          time: "2026-11-26",
          source: "测试",
          domains: [],
          keywords: [],
          text: "附件下载于 10.20.30.40 或 /Users/test/a.pdf",
        },
      }),
    });
    expect(leakRes.status).toBe(403);

    // strict 模式下禁止提取和发布
    const strictApp = createApp("strict");
    seedCard(strictApp, { card_id: "c_strict", request_id: "31000003" });
    await expect(
      assistantRequest(strictApp, "POST", "/assistant/releases/extract-oa-card", { card_id: "c_strict" }, "tester@example.com"),
    ).rejects.toThrow("不允许从批阅卡片发布");
  });

  it("新规则：OA 办理记录仅写轻量台账、政策入库清洗 OA 杂项并带效力状态、会议与录音记录只读禁止写入", async () => {
    const oaPayload = buildOaHandlingRecordPayload({
      request_id: "320001",
      title: "关于老旧小区改造进度督查的通知",
      sender: "市政府办",
      received_at: "2026-12-30",
      summary: "要求本周五前报送老旧小区改造进度。",
      opinion: "请房管所按期汇总报送。",
      archive: {
        domains: ["住房保障"],
        handling: ["task"],
        tasks: [{ item: "汇总老旧小区改造进度", units: ["房管所"], direction: "down", deadline: "2027-01-03", deadline_text: null, quote: "本周五前报送", source: "正文", uncertain: false }],
        meetings: [],
        policy: null,
        entities: [],
        task_links: [],
        related: [],
      },
      attachments: [{ name: "改造进度统计表.xlsx", pages: 3 }],
    });
    expect(oaPayload.collection).toBe("OA 公文与办理记录");
    expect(oaPayload.text).toContain("OA 编号：320001");
    expect(oaPayload.text).toContain("【批阅摘要】");
    expect(oaPayload.text).toContain("【批办意见】\n请房管所按期汇总报送。");
    expect(oaPayload.text).toContain("【督办事项】");
    expect(oaPayload.text).toContain("【附件目录】\n1. 改造进度统计表.xlsx（3 页）");
    expect(oaPayload.text).not.toContain("【公文正文】");

    const cleanPolicyForm = formatPolicyFormBody({
      fields: {
        title: { label: "标题", value: "重复标题", source: "api" },
        sender: { label: "来文单位", value: "自治区住建厅", source: "api" },
      },
      other_fields: { 来文字号: "0", 打印次数: "0", 当前节点: "批办", 文号: "宁建发〔2026〕88号" },
      form_text: "流程表单\n批 准\n退 回\n短信提醒\n第一条 为规范住宅专项维修资金使用，制定本办法。",
    });
    expect(cleanPolicyForm).not.toContain("打印次数");
    expect(cleanPolicyForm).not.toContain("流程表单");
    expect(cleanPolicyForm).not.toContain("批 准");
    expect(cleanPolicyForm).toContain("文号：宁建发〔2026〕88号");
    expect(cleanPolicyForm).toContain("第一条 为规范住宅专项维修资金使用");

    const policyText = assemblePolicyPublishText({
      policyMeta: { doc_no: "宁建发〔2026〕88号", issuer: "自治区住建厅", effective_date: "2026-12-01", status: "active" },
      policyFormText: cleanPolicyForm,
      attachments: [
        {
          attachment_id: "a1",
          name: "维修资金办法.ofd",
          field: "正文",
          downloadable: true,
          format: "ofd",
          expected_pages: 5,
          unit_count: 5,
          completeness: "complete",
          completeness_reasons: [],
          warnings: [],
          chars: 20,
          text: "完整政策附件正文条款。",
        },
      ],
    });
    expect(policyText).toContain("【政策要素】");
    expect(policyText).toContain("效力状态：现行有效");
    expect(policyText).toContain("完整政策附件正文条款。");

    const app = createApp("non_sensitive");
    // 1) enqueueOaHandlingRecord 幂等入队到「OA 公文与办理记录」
    const job1 = app.publish!.enqueueOaHandlingRecord("320001", oaPayload) as { job_id: string };
    const job2 = app.publish!.enqueueOaHandlingRecord("320001", oaPayload) as { job_id: string };
    expect(job1.job_id).toBe(job2.job_id);

    // 2) 「会议与录音记录」写入接口必须被拒绝
    await expect(
      assistantRequest(app, "POST", "/assistant/releases/prepare-transcript", { version_id: "v_any" }, "tester@example.com"),
    ).rejects.toThrow("外部录音 App");
  });
});
