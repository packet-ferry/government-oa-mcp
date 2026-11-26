// 单独批阅提交按钮端到端测试：单件自动保存意见、弹出单件确认单、仅提交本件并保留其他待批勾选、以及待核对督办拦截。
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import { defaultConfig, type Config } from "../../src/core/config.js";
import { WebServer } from "../../src/web/server.js";
import { Workbench } from "../../src/web/workbench.js";
import { TestChrome } from "../sim/chrome.js";
import { OaSim, simLog } from "../sim/oa-sim.js";

const USER = "singletest@example.com";
let chrome: TestChrome;
let sim: OaSim;
let app: App;
let server: WebServer;
let base = "";
let dataDir = "";

beforeAll(async () => {
  process.env.OA_MCP_ALLOW_TEST_CONFIRM = "1";
  chrome = new TestChrome();
  await chrome.start();
  sim = new OaSim();
  await sim.start();

  const config: Config = defaultConfig();
  dataDir = mkdtempSync(path.join(os.tmpdir(), "oa-single-submit-"));
  config.data_dir = dataDir;
  config.cdp.endpoint = chrome.endpoint;
  config.oa.base_url = sim.base;
  config.oa.allowed_hosts = [new URL(sim.base).host];
  config.oa.navigation_timeout_ms = 10_000;
  config.submission.verify_timeout_ms = 6_000;
  config.submission.post_click_observe_ms = 1_500;
  config.web.allowed_logins = [USER];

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

describe("单件批阅直接提交", () => {
  it("点击「批准并提交本件」自动保存未保存意见、单独提交当前件且保留其他勾选件；待核对件在确认单中拦截", async () => {
    sim.add({
      requestid: "29100001",
      title: "单件直提测试公文一",
      sender: "市政府办",
      docNumber: "101",
      receivedAt: "2026-11-26 10:00",
      node: "批示",
      proposed: "请阅示。",
      actionable: true,
      attachments: [],
      logs: [simLog("901", "办公室", "呈阅。")],
    });
    sim.add({
      requestid: "29100002",
      title: "保留批量勾选测试公文二",
      sender: "市发改委",
      docNumber: "102",
      receivedAt: "2026-11-26 10:05",
      node: "批示",
      proposed: "请阅示。",
      actionable: true,
      attachments: [],
      logs: [simLog("902", "办公室", "呈阅。")],
    });
    sim.add({
      requestid: "29100003",
      title: "待核对督办拦截测试公文三",
      sender: "市住建局",
      docNumber: "103",
      receivedAt: "2026-11-26 10:10",
      node: "批示",
      proposed: "请阅示。",
      actionable: true,
      attachments: [],
      logs: [simLog("903", "办公室", "呈阅。")],
    });

    const now = Date.now();
    app.store.db
      .prepare(
        "INSERT INTO web_batches(batch_id, created_by, created_at, status, limit_n, skip_json, model) VALUES('b_single_1', ?, ?, 'done', 3, '[]', 'fake')",
      )
      .run(USER, now);

    const ins = app.store.db.prepare(
      `INSERT INTO web_cards(card_id, batch_id, seq, request_id, title, sender, received_at, status, archive_status, card_json, archive_json, final_opinion, updated_at)
       VALUES (?, 'b_single_1', ?, ?, ?, ?, ?, 'ready', 'pending', ?, ?, ?, ?)`,
    );
    ins.run(
      "c_s1",
      1,
      "29100001",
      "单件直提测试公文一",
      "市政府办",
      "2026-11-26 10:00",
      JSON.stringify({ summary: "公文一摘要", relevance: { units: [], has_task: false, reason: "无任务" }, evidence: [], opinion: "已阅。", completeness_notes: "完整", needs_human_check: [] }),
      JSON.stringify({ handling: ["info"], domains: [], policy: null, tasks: [], meeting: null, task_links: [], entities: [], related: [] }),
      "已阅。",
      now,
    );
    ins.run(
      "c_s2",
      2,
      "29100002",
      "保留批量勾选测试公文二",
      "市发改委",
      "2026-11-26 10:05",
      JSON.stringify({ summary: "公文二摘要", relevance: { units: [], has_task: false, reason: "无任务" }, evidence: [], opinion: "已阅。", completeness_notes: "完整", needs_human_check: [] }),
      JSON.stringify({ handling: ["info"], domains: [], policy: null, tasks: [], meeting: null, task_links: [], entities: [], related: [] }),
      "已阅。",
      now,
    );
    ins.run(
      "c_s3",
      3,
      "29100003",
      "待核对督办拦截测试公文三",
      "市住建局",
      "2026-11-26 10:10",
      JSON.stringify({ summary: "公文三摘要", relevance: { units: [], has_task: true, reason: "需核对" }, evidence: [], opinion: "请核实。", completeness_notes: "完整", needs_human_check: [] }),
      JSON.stringify({
        handling: ["task"],
        domains: [],
        policy: null,
        tasks: [{ item: "报送排查表", units: [], direction: "up", deadline: null, quote: "按时报送", source: "表单", uncertain: true }],
        meeting: null,
        task_links: [],
        entities: [],
        related: [],
      }),
      "请核实。",
      now,
    );

    const browser = await chromium.connectOverCDP(chrome.endpoint);
    const context = await browser.newContext({
      extraHTTPHeaders: { "tailscale-user-login": USER },
    });
    try {
      const page = await context.newPage();
      await page.goto(base, { waitUntil: "networkidle" });
      await page.waitForSelector(".doc-row");

      // 先在左侧勾选第 2 件用于批量提交
      await page.locator(".doc-row").nth(1).locator('input[type="checkbox"]').check();
      await page.waitForSelector("#approve-bar:not(.hidden)");

      // 当前处于第 1 件：直接修改拟办意见（不点保存），点「批准并提交本件」
      await page.fill("#r-opinion", "已阅。请办公室抓紧落实并反馈。");
      await page.click("#r-detail-submit");

      // 应弹出单件确认单（无“移出本批”按钮）且展示刚改完的意见
      await page.waitForSelector("#modal-backdrop:not(.hidden)");
      expect(await page.locator("#modal-backdrop .modal-head h3").textContent()).toContain("批准并提交本件");
      expect(await page.locator(".approve-modal-opinion").textContent()).toBe("已阅。请办公室抓紧落实并反馈。");
      expect(await page.locator('#modal-backdrop .modal-body button:has-text("移出本批")').count()).toBe(0);

      // 点击确认提交本件
      await page.click('#modal-backdrop .modal-foot button:has-text("确认批准并提交本件")');
      await page.waitForSelector("#modal-backdrop", { state: "hidden" });

      // 等待第 1 件状态变为已提交
      await page.waitForFunction(() => {
        const btn = document.querySelector("#r-detail-submit") as HTMLButtonElement | null;
        return Boolean(btn && btn.disabled && btn.textContent === "已提交");
      }, null, { timeout: 20_000 });

      // 校验 OA 仅收到第 1 件提交，意见为修改后的最新值，且第 2 件仍保留在批量勾选栏中
      expect(sim.approveCalls.get("29100001")).toBe(1);
      expect(sim.docs.get("29100001")!.logs.at(-1)!.opinion).toBe("已阅。请办公室抓紧落实并反馈。");
      expect(sim.approveCalls.get("29100002")).toBeUndefined();
      expect(await page.locator("#approve-count").textContent()).toContain("1");

      // 切换到第 3 件（含未核对督办事项），点击「批准并提交本件」应拦截确认按钮
      await page.locator(".doc-row").nth(2).click();
      await page.click("#r-detail-submit");
      await page.waitForSelector("#modal-backdrop:not(.hidden)");
      const confirmBtn = page.locator('#modal-backdrop .modal-foot button:has-text("确认批准并提交本件")');
      expect(await confirmBtn.isDisabled()).toBe(true);
      expect(await page.locator("#modal-backdrop .modal-body .review-alert").textContent()).toContain("归档与督办");
      await page.click('#modal-backdrop .modal-foot button:has-text("取消")');
    } finally {
      await context.close();
      await browser.close();
    }
  });
});
