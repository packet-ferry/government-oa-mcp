// OA 公文发布到 Google Docs 端到端测试：真实模拟 OA + 双 OFD 附件提取 + 网页工作台 UI 验证。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import { defaultConfig, type Config } from "../../src/core/config.js";
import { WebServer } from "../../src/web/server.js";
import { Workbench } from "../../src/web/workbench.js";
import { buildOfd } from "../fixtures/build.js";
import { TestChrome } from "../sim/chrome.js";
import { OaSim, simLog } from "../sim/oa-sim.js";

const USER = "pubtester@example.com";
let chrome: TestChrome;
let sim: OaSim;
let app: App;
let server: WebServer;
let base = "";
let dataDir = "";

beforeAll(async () => {
  chrome = new TestChrome();
  await chrome.start();
  sim = new OaSim();
  await sim.start();

  const config: Config = defaultConfig();
  dataDir = mkdtempSync(path.join(os.tmpdir(), "oa-publish-e2e-"));
  config.data_dir = dataDir;
  config.cdp.endpoint = chrome.endpoint;
  config.oa.base_url = sim.base;
  config.oa.allowed_hosts = [new URL(sim.base).host];
  config.oa.navigation_timeout_ms = 10_000;
  config.web.allowed_logins = [USER];
  config.cloud.enabled = true;
  config.cloud.publish_dir = path.join(dataDir, "publish");
  config.security.processing_mode = "non_sensitive";

  app = new App({ config });
  server = new WebServer(app, new Workbench(app));
  base = `http://127.0.0.1:${await server.start(0)}`;
});

afterAll(async () => {
  await server?.stop();
  await app?.close();
  await sim?.stop();
  await chrome?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

describe("OA 公文发布 Docs 端到端：正文与全部附件自动识别入稿", () => {
  it("从真实模拟 OA 提取公文表单与全部两个 OFD 附件并在网页端拼入发布正文", async () => {
    const rid = "29000011";
    const title = "关于印发城市更新专项行动方案的通知";
    sim.add({
      requestid: rid,
      title,
      sender: "市住建委",
      docNumber: "住建发〔2026〕66号",
      receivedAt: "2026-11-26 10:30",
      node: "批示",
      proposed: "请分管领导阅示，按附件一、附件二细则推进实施。",
      actionable: true,
      logs: [simLog("901", "办公室", "呈阅。")],
      attachments: [
        {
          fileid: "6601",
          name: "附件1_行动方案正文.ofd",
          data: buildOfd({ pages: 2, keywordPage: 2, keyword: "老旧小区改造资金保障机制" }),
        },
        {
          fileid: "6602",
          name: "附件2_任务分工明细表.ofd",
          data: buildOfd({ pages: 1, keywordPage: 1, keyword: "房管所牵头完成年度排查台账" }),
        },
      ],
    });

    const now = Date.now();
    app.store.db
      .prepare(
        "INSERT INTO web_batches(batch_id, created_by, created_at, status, limit_n, skip_json, model) VALUES('b_e2e_pub', ?, ?, 'done', 1, '[]', 'fake')",
      )
      .run(USER, now);
    app.store.db
      .prepare(
        `INSERT INTO web_cards(card_id, batch_id, seq, request_id, title, sender, received_at, status, card_json, final_opinion, updated_at)
         VALUES ('c_e2e_pub', 'b_e2e_pub', 1, ?, ?, '市住建委', '2026-11-26 10:30', 'ready', ?, '同意拟办意见。', ?)`,
      )
      .run(
        rid,
        title,
        JSON.stringify({
          summary: "印发城市更新专项行动方案，含方案正文及任务分工两个重要附件。",
          relevance: { units: ["房管所"], has_task: true, reason: "涉及台账报送" },
          evidence: [],
          opinion: "同意拟办意见。",
          completeness_notes: "已完整读取",
          needs_human_check: [],
        }),
        now,
      );

    // 1. 校验后端接口：自动识别表单正文 + 两个此前从未读取过的 OFD 附件
    const token = readFileSync(path.join(dataDir, "secrets", "local-token"), "utf8").trim();
    const headers = { "X-OA-Local-Token": token, "Content-Type": "application/json" };
    const extractRes = await fetch(`${base}/api/assistant/releases/extract-oa-card`, {
      method: "POST",
      headers,
      body: JSON.stringify({ card_id: "c_e2e_pub" }),
    });
    expect(extractRes.status).toBe(200);
    const bundle = (await extractRes.json()) as {
      completeness: string;
      version_id: string;
      form: { text: string };
      attachments: { name: string; completeness: string; text: string }[];
      assembled_text: string;
    };
    expect(bundle.completeness).toBe("complete");
    expect(bundle.form.text).toContain("住建发〔2026〕66号");
    expect(bundle.attachments).toHaveLength(2);
    expect(bundle.attachments.every((a) => a.completeness === "complete")).toBe(true);
    expect(bundle.assembled_text).toContain("老旧小区改造资金保障机制");
    expect(bundle.assembled_text).toContain("房管所牵头完成年度排查台账");

    // 2. 校验浏览器 UI：打开批阅页 → 点击「发布到 Docs」子页签 → 自动加载正文与双附件勾选列表及发布正文
    const browser = await chromium.connectOverCDP(chrome.endpoint);
    const context = await browser.newContext({
      extraHTTPHeaders: { "tailscale-user-login": USER },
    });
    try {
      const page = await context.newPage();
      await page.goto(base, { waitUntil: "networkidle" });
      await page.waitForSelector(".doc-row");
      await page.click('[data-subtab="publish"]');
      await page.waitForSelector(".oa-pub-part-row");
      await page.waitForFunction(() => {
        const ta = document.querySelector('#r-subbody textarea[aria-label="发布正文（含正文与附件）"]') as HTMLTextAreaElement | null;
        return Boolean(ta && ta.value.includes("老旧小区改造资金保障机制") && ta.value.includes("房管所牵头完成年度排查台账"));
      });
      const partTexts = await page.locator(".oa-pub-part-row").allTextContents();
      expect(partTexts.some((t: string) => t.includes("附件1_行动方案正文.ofd") && t.includes("完整识别"))).toBe(true);
      expect(partTexts.some((t: string) => t.includes("附件2_任务分工明细表.ofd") && t.includes("完整识别"))).toBe(true);

      // 点击「预览发布内容」确认生成包含全部正文与附件的待发布预览
      await page.click('#r-subbody button:has-text("预览发布内容")');
      await page.waitForSelector("#r-subbody pre.mat-transcript");
      const previewText = await page.locator("#r-subbody pre.mat-transcript").textContent();
      expect(previewText).toContain("老旧小区改造资金保障机制");
      expect(previewText).toContain("房管所牵头完成年度排查台账");
      expect(previewText).toContain("住建发〔2026〕66号");
    } finally {
      await context.close();
      await browser.close();
    }
  });
});
