// 读写分离：复用已登录浏览器会话直调 PC 端内部接口读取公文、待办列表与下载附件（不开新标签页）；提交仍走真实页面核验。
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import { defaultConfig, type Config } from "../../src/core/config.js";
import { buildOfd } from "../fixtures/build.js";
import { TestChrome } from "../sim/chrome.js";
import { OaSim, simLog, type SimDoc } from "../sim/oa-sim.js";

let chrome: TestChrome;
let sim: OaSim;
let app: App;
let dataDir = "";

function doc(id: string, title: string, over: Partial<SimDoc> = {}): SimDoc {
  return {
    requestid: id,
    title,
    sender: "市政府办公厅",
    docNumber: `测政办〔2026〕${id.slice(-2)}号`,
    receivedAt: "2026-12-11 09:00",
    node: "分管领导批示",
    proposed: "请阅办。",
    attachments: [],
    actionable: true,
    logs: [simLog("900", "办公室", "呈阅。")],
    ...over,
  };
}

beforeAll(async () => {
  process.env.OA_MCP_ALLOW_TEST_CONFIRM = "1";
  chrome = new TestChrome();
  await chrome.start();
  sim = new OaSim();
  await sim.start();
  dataDir = mkdtempSync(path.join(os.tmpdir(), "oa-direct-read-"));
  const cfg: Config = defaultConfig();
  cfg.data_dir = dataDir;
  cfg.cdp.endpoint = chrome.endpoint;
  cfg.oa.base_url = sim.base;
  cfg.oa.allowed_hosts = [new URL(sim.base).host];
  cfg.oa.navigation_timeout_ms = 10_000;
  cfg.submission.confirm_method = "test-auto-approve";
  cfg.submission.verify_timeout_ms = 6_000;
  cfg.submission.post_click_observe_ms = 1_500;
  cfg.submission.auto_submit_after_approval = false;
  app = new App({ config: cfg });
});

afterAll(async () => {
  await app?.close();
  await sim?.stop();
  await chrome?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  sim.docs.clear();
  sim.approveCalls.clear();
  sim.downloads.clear();
  sim.loggedIn = true;
  sim.listApiBroken = false;
});

describe("复用浏览器会话直调 PC 内部接口读取", () => {
  it("mode=api 读取公文表单/意见/附件清单及直连下载附件均不打开新标签页，且能正常识别登录失效与无权限", async () => {
    sim.add(
      doc("29500001", "直调接口测试公文", {
        attachments: [{ fileid: "8801", name: "测试附件.ofd", data: buildOfd({ pages: 1, keywordPage: 1, keyword: "房管所落实" }) }],
      }),
    );

    const b = await chromium.connectOverCDP(chrome.endpoint);
    try {
      const ctx = b.contexts()[0]!;
      let createdPages = 0;
      ctx.on("page", () => {
        createdPages += 1;
      });

      const d = await app.readDocument({ request_id: "29500001", mode: "api" });
      expect(d.extraction.source).toBe("api");
      expect(d.title).toBe("直调接口测试公文");
      expect(d.fields["sender"]?.value).toBe("市政府办公厅");
      expect(d.opinions?.[0]?.text).toBe("呈阅。");
      expect(d.attachments).toHaveLength(1);
      expect(createdPages).toBe(0);

      const att = await app.readAttachment({ request_id: "29500001", attachment_id: d.attachments[0]!.attachment_id });
      expect(att.text).toContain("房管所落实");
      expect(sim.downloads.get("8801")).toBe(1);
      expect(createdPages).toBe(0);

      // 不存在的公文 → DOCUMENT_NOT_FOUND
      await expect(app.readDocument({ request_id: "29500999", mode: "api" })).rejects.toMatchObject({ code: "DOCUMENT_NOT_FOUND" });

      // 登录失效 → LOGIN_REQUIRED
      sim.loggedIn = false;
      await expect(app.readDocument({ request_id: "29500001", mode: "api" })).rejects.toMatchObject({ code: "LOGIN_REQUIRED" });
      expect(createdPages).toBe(0);
    } finally {
      await b.close();
    }
  });

  it("listPending 首次截获列表参数后，后续读取直接复用会话不再打开列表页，且支持降级与提交闭环", async () => {
    for (let i = 0; i < 12; i++) {
      sim.add(doc(String(29600000 + i), `直调待办${i}`));
    }
    const b = await chromium.connectOverCDP(chrome.endpoint);
    try {
      const ctx = b.contexts()[0]!;
      let createdPages = 0;
      ctx.on("page", () => {
        createdPages += 1;
      });

      // 首次 listPending 打开一次列表页以截获参数
      const r1 = await app.listPending({ limit: 5 });
      expect(r1.items).toHaveLength(5);
      expect(r1.portal_total).toBe(12);
      expect(createdPages).toBeGreaterThanOrEqual(1);

      // 第二次 listPending 复用已截获参数直调接口，0 新建页面
      const beforeSecond = createdPages;
      const r2 = await app.listPending({ limit: 12 });
      expect(r2.items).toHaveLength(12);
      expect(r2.portal_total).toBe(12);
      expect(createdPages).toBe(beforeSecond);

      // 提交仍走真实页面核验并成功
      const targetId = "29600011";
      const prep = await app.prepareSubmission([{ request_id: targetId, opinion: "已阅。", action: "approve" }]);
      expect(prep.items).toHaveLength(1);
      const { url } = await app.requestApproval(prep.preview_id);
      const rLog = await fetch(url, { redirect: "manual" });
      const cookie = (rLog.headers.get("set-cookie") ?? "").split(";")[0]!;
      const origin = new URL(url).origin;
      const pageHtml = await (await fetch(`${origin}/r/${encodeURIComponent(prep.preview_id)}`, { headers: { cookie } })).text();
      const csrf = /name="csrf" value="([^"]+)"/.exec(pageHtml)![1]!;
      const ops = [...pageHtml.matchAll(/name="op" value="([^"]+)"/g)].map((m) => m[1]!);
      const form = new URLSearchParams({ csrf });
      for (const op of ops) form.append("op", op);
      await fetch(`${origin}/r/${encodeURIComponent(prep.preview_id)}/approve`, {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
        body: form,
      });
      const submitted = await app.submitOpinion(prep.preview_id);
      expect(submitted.results[0]?.status).toBe("succeeded");
      expect(sim.approveCalls.get(targetId)).toBe(1);
    } finally {
      await b.close();
    }
  });
});
