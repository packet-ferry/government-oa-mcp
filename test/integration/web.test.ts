// 批阅工作台端到端：模拟 OA + 无头 Chromium + 脚本化假模型 + 真实 Web 服务（经 HTTP，带 Tailscale 身份头）。
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import type { ChatMessage, ChatResult, LlmClient, ToolDef } from "../../src/agent/llm.js";
import { defaultConfig, type Config } from "../../src/core/config.js";
import { WebServer } from "../../src/web/server.js";
import { Workbench } from "../../src/web/workbench.js";
import { buildOfd } from "../fixtures/build.js";
import { TestChrome } from "../sim/chrome.js";
import { OaSim, simLog, type SimDoc } from "../sim/oa-sim.js";

/** 脚本化假模型：read_document → （有附件则）越权读别件附件一次 + 读本件附件 → finish_card；追问时给出修改意见。 */
class FakeLlm implements LlmClient {
  readonly label = "fake:scripted";
  calls = 0;
  toolsSeen: string[] = [];
  async chat(req: { system: string; messages: ChatMessage[]; tools: ToolDef[] }): Promise<ChatResult> {
    this.calls++;
    this.toolsSeen = req.tools.map((t) => t.name);
    const usage = { input: 10, output: 5 };
    const toolMsgs = req.messages.filter((m) => m.role === "tool") as Extract<ChatMessage, { role: "tool" }>[];
    const last = req.messages[req.messages.length - 1]!;
    const id = `t${this.calls}`;
    if (req.tools.some((t) => t.name === "revise_opinion")) {
      if (last.role === "user") return { text: "", toolCalls: [{ id, name: "revise_opinion", arguments: { opinion: "已阅。请房管所按期报送巡查台账。" } }], usage, stop: "tool" };
      return { text: "涉及房管所的是公房安全巡查一条。", toolCalls: [], usage, stop: "end" };
    }
    const rid = /request_id=(\d+)/.exec((req.messages[0] as { content: string }).content)![1]!;
    if (!toolMsgs.find((m) => m.name === "read_document")) return { text: "", toolCalls: [{ id, name: "read_document", arguments: {} }], usage, stop: "tool" };
    const doc = JSON.parse(toolMsgs.find((m) => m.name === "read_document")!.content) as { attachments: { attachment_id: string }[] };
    const att = doc.attachments[0];
    if (att && !toolMsgs.find((m) => m.name === "read_attachment")) {
      return {
        text: "",
        toolCalls: [
          { id: `${id}a`, name: "read_attachment", arguments: { attachment_id: `99999999:file:1` } },
          { id: `${id}b`, name: "read_attachment", arguments: { attachment_id: att.attachment_id } },
        ],
        usage,
        stop: "tool",
      };
    }
    const attText = toolMsgs.filter((m) => m.name === "read_attachment").map((m) => m.content).join("\n");
    const hit = attText.includes("房管所");
    return {
      text: "",
      toolCalls: [
        {
          id,
          name: "finish_card",
          arguments: {
            summary: `公文 ${rid} 的摘要。`,
            relevance: { units: hit ? ["房管所"] : [], has_task: hit, reason: hit ? "附件要求房管所落实" : "无具体任务" },
            evidence: hit ? [{ source: "附件", location: "p1", quote: "请房管所牵头落实" }] : [],
            opinion: hit ? "同意拟办意见。请房管所牵头落实。" : "已阅。",
            completeness_notes: "已完整读取",
            needs_human_check: [],
          },
        },
      ],
      usage,
      stop: "tool",
    };
  }
}

let chrome: TestChrome;
let sim: OaSim;
let app: App;
let config: Config;
let server: WebServer;
let fake: FakeLlm;
let base = "";
const USER = "me@example.com";

function doc(id: string, title: string, over: Partial<SimDoc> = {}): SimDoc {
  return { requestid: id, title, sender: "测试市政府办", docNumber: "1", receivedAt: `2026-10-1${id.slice(-1)} 09:00`, node: "批示", proposed: "", attachments: [], actionable: true, logs: [simLog("900", "办公室", "呈阅。")], ...over };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(p: string, opts: { method?: string; body?: unknown; headers?: Record<string, string>; csrf?: string } = {}): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = { "tailscale-user-login": USER, ...opts.headers };
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    headers["origin"] ??= base;
    if (opts.csrf !== undefined) headers["x-csrf-token"] = opts.csrf;
  }
  const r = await fetch(base + p, { method: opts.body !== undefined ? "POST" : opts.method ?? "GET", headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) });
  const ct = r.headers.get("content-type") ?? "";
  return { status: r.status, data: ct.includes("json") ? ((await r.json()) as Record<string, any>) : await r.text() };
}

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  let v = await fn();
  while (!ok(v) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 400));
    v = await fn();
  }
  return v;
}

beforeAll(async () => {
  process.env.OA_MCP_ALLOW_TEST_CONFIRM = "1";
  // 设置页会写配置文件：指向临时文件，绝不改动真实 config.json
  process.env.OA_MCP_CONFIG = path.join(mkdtempSync(path.join(os.tmpdir(), "oa-web-cfg-")), "config.json");
  chrome = new TestChrome();
  await chrome.start();
  sim = new OaSim();
  await sim.start();
  config = defaultConfig();
  config.data_dir = mkdtempSync(path.join(os.tmpdir(), "oa-web-"));
  config.cdp.endpoint = chrome.endpoint;
  config.oa.base_url = sim.base;
  config.oa.allowed_hosts = [new URL(sim.base).host];
  config.oa.navigation_timeout_ms = 10_000;
  config.submission.verify_timeout_ms = 6_000;
  config.submission.post_click_observe_ms = 1_500;
  config.web.allowed_logins = [USER];
  app = new App({ config });
  fake = new FakeLlm();
  server = new WebServer(app, new Workbench(app, () => fake));
  base = `http://127.0.0.1:${await server.start(0)}`;
});

afterAll(async () => {
  await server?.stop();
  await app?.close();
  await sim?.stop();
  await chrome?.stop();
});

describe("访问控制", () => {
  it("无 Tailscale 身份、非白名单身份被拒；写操作缺 CSRF 或来源不符被拒", async () => {
    expect((await fetch(`${base}/api/session`)).status).toBe(403);
    expect((await call("/api/session", { headers: { "tailscale-user-login": "evil@example.com" } })).status).toBe(403);
    const s = await call("/api/session");
    expect(s.status).toBe(200);
    expect((await call("/api/batches", { body: { limit: 1 } })).status).toBe(403); // 无 CSRF
    expect((await call("/api/batches", { body: { limit: 1 }, csrf: s.data.csrf, headers: { origin: "https://evil.example" } })).status).toBe(403);
    const page = await call("/");
    expect(String(page.data)).toContain("公文批阅工作台");
  });
});

describe("批阅与批准", () => {
  it("批次逐件生成卡片；智能体只有只读工具且不能越权读别件附件；修改意见后批准，逐件提交并核验", async () => {
    sim.add(doc("28000001", "关于公房安全巡查的通知", { attachments: [{ fileid: "3001", name: "通知.ofd", data: buildOfd({ pages: 1, keywordPage: 1, keyword: "房管所" }) }] }));
    sim.add(doc("28000002", "气象信息专报"));
    const s = await call("/api/session");
    const csrf = s.data.csrf as string;
    const start = await call("/api/batches", { body: { limit: 5 }, csrf });
    expect(start.status).toBe(200);
    const batchId = start.data.batch_id as string;
    const done = await until(() => call(`/api/batches/${batchId}`), (r) => r.data.batch?.status === "done");
    const cards = done.data.cards as any[];
    expect(cards.map((c) => c.status)).toEqual(["ready", "ready"]);
    const a = cards.find((c) => c.request_id === "28000001");
    const b = cards.find((c) => c.request_id === "28000002");
    expect(a.final_opinion).toBe("同意拟办意见。请房管所牵头落实。");
    expect(b.final_opinion).toBe("已阅。");
    // 只读工具集，且越权读取被拒（记录在 transcript 中）
    expect(fake.toolsSeen.sort()).toEqual(["finish_card", "read_attachment", "read_document", "search_attachment"]);
    const tr = JSON.parse(String(app.store.db.prepare("SELECT transcript_json FROM web_cards WHERE card_id = ?").get(a.card_id)!["transcript_json" as never]));
    expect(JSON.stringify(tr)).toContain("attachment_id 不属于当前公文");
    // 修改意见并批准两件
    expect((await call(`/api/cards/${b.card_id}/opinion`, { body: { opinion: "已阅。请办公室存档。" }, csrf })).status).toBe(200);
    const ap = await call("/api/approve", { body: { card_ids: [a.card_id, b.card_id] }, csrf });
    expect(ap.status).toBe(200);
    const after = await until(() => call(`/api/batches/${batchId}`), (r) => (r.data.cards as any[]).every((c) => c.status === "submitted"));
    expect((after.data.cards as any[]).map((c) => c.status)).toEqual(["submitted", "submitted"]);
    expect(sim.approveCalls.get("28000001")).toBe(1);
    expect(sim.approveCalls.get("28000002")).toBe(1);
    expect(sim.docs.get("28000002")!.logs.at(-1)!.opinion).toBe("已阅。请办公室存档。");
    const auth = app.store.db.prepare("SELECT method FROM authorizations ORDER BY approved_at DESC LIMIT 1").get() as { method: string };
    expect(auth.method).toBe(`tailscale:${USER}`);
    // 已提交的不能再次批准
    expect((await call("/api/approve", { body: { card_ids: [a.card_id] }, csrf })).status).toBe(400);
  });

  it("服务重启：批阅中的件标为失败并可重新批阅；提交中的件改为待核验、不自动重提", async () => {
    sim.add(doc("28000011", "重启中断件一"));
    sim.add(doc("28000012", "重启中断件二"));
    const db = app.store.db;
    const batchId = "b_restart_test";
    db.prepare("INSERT INTO web_batches(batch_id, created_by, created_at, status, limit_n, skip_json, model) VALUES (?, ?, ?, 'running', 2, '[]', 'fake')").run(batchId, USER, Date.now());
    const ins = db.prepare("INSERT INTO web_cards(card_id, batch_id, seq, request_id, title, status, operation_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    ins.run("c_rs1", batchId, 1, "28000011", "重启中断件一", "reviewing", null, Date.now());
    ins.run("c_rs2", batchId, 2, "28000012", "重启中断件二", "submitting", "op_x", Date.now());
    const wb2 = new Workbench(app, () => fake);
    expect(wb2.card("c_rs1").status).toBe("failed");
    expect(wb2.card("c_rs1").error).toContain("服务重启");
    expect(wb2.card("c_rs2").status).toBe("unknown");
    expect(wb2.retryFailed(batchId, USER)).toBe(1);
    expect(() => wb2.retryFailed(batchId, USER)).toThrow(/正在批阅/);
    await until(async () => wb2.batch(batchId).batch["status"], (v) => v === "done");
    expect(wb2.card("c_rs1").status).toBe("ready");
    expect(wb2.card("c_rs2").status).toBe("unknown");
    expect(sim.approveCalls.get("28000012")).toBeUndefined();
  });

  it("追问：回答并给出修改意见草稿（不自动替换）", async () => {
    sim.add(doc("28000003", "巡查通知", { attachments: [{ fileid: "3003", name: "a.ofd", data: buildOfd({ pages: 1, keywordPage: 1, keyword: "房管所" }) }] }));
    const csrf = (await call("/api/session")).data.csrf as string;
    const batchId = (await call("/api/batches", { body: { limit: 1 }, csrf })).data.batch_id as string;
    const done = await until(() => call(`/api/batches/${batchId}`), (r) => r.data.batch?.status === "done");
    const c = (done.data.cards as any[])[0];
    const r = await call(`/api/cards/${c.card_id}/ask`, { body: { question: "哪条涉及房管所？" }, csrf });
    expect(r.data.answer).toContain("房管所");
    expect(r.data.revised_opinion).toBe("已阅。请房管所按期报送巡查台账。");
    const again = await call(`/api/batches/${batchId}`);
    expect((again.data.cards as any[])[0].final_opinion).toBe(c.final_opinion);
    const msgs = await call(`/api/cards/${c.card_id}/messages`);
    expect((msgs.data.messages as any[]).length).toBe(2);
  });
});

describe("网页登录", () => {
  it("登录失效时在网页完成：自动填充提交 → 发送动态密码 → 输入动态密码", async () => {
    sim.loggedIn = false;
    sim.otpSent = 0;
    const csrf = (await call("/api/session")).data.csrf as string;
    const r1 = await call("/api/login/start", { body: {}, csrf });
    expect(r1.data.login.state).toBe("otp_required");
    expect(sim.otpSent).toBe(0);
    const r2 = await call("/api/login/sendotp", { body: {}, csrf });
    expect(r2.data.login.otp_sent).toBe(true);
    const r3 = await call("/api/login/otp", { body: { otp: sim.otpCode }, csrf });
    expect(r3.data.login.state).toBe("logged_in");
    expect(sim.loggedIn).toBe(true);
  });
});

describe("Claude Code（订阅）作为批阅智能体", () => {
  it("关闭内置工具、只挂载锁定本件的只读 MCP、去掉 API Key 环境变量；越权读取被拒；卡片与追问正常", async () => {
    sim.add(doc("28000009", "订阅批阅测试", { attachments: [{ fileid: "3009", name: "c.ofd", data: buildOfd({ pages: 1, keywordPage: 1, keyword: "房管所" }) }] }));
    const c2 = structuredClone(config);
    c2.llm.provider = "claude-code";
    c2.llm.claude_code.cli_path = path.join(import.meta.dirname, "..", "..", "..", "test", "fixtures", "fake_claude.mjs");
    process.env.ANTHROPIC_API_KEY = "should-be-removed";
    const app2 = new App({ config: c2 });
    const wb2 = new Workbench(app2);
    try {
      const batchId = await wb2.startBatch(USER, 1, []);
      let b = wb2.batch(batchId);
      for (let i = 0; i < 150 && b.batch["status"] !== "done"; i++) {
        await new Promise((r) => setTimeout(r, 400));
        b = wb2.batch(batchId);
      }
      const card = b.cards[0]!;
      expect(card.status).toBe("ready");
      expect(card.final_opinion).toBe("同意拟办意见。请房管所牵头落实。");
      const info = JSON.parse(card.card!.summary.replace(/^【[^】]*】/, ""));
      expect(info.checks).toMatchObject({ print: true, tools_empty: true, strict: true, no_settings: true, env_has_api_key: false });
      expect(info.checks.allowed).toBe("mcp__oa__read_document,mcp__oa__read_attachment,mcp__oa__search_attachment");
      expect(info.tools).toEqual(["read_attachment", "read_document", "search_attachment"]);
      expect(info.cross_doc_refused).toBe(true);
      expect(wb2.reviewerLabel()).toContain("claude-code");
      const r = await wb2.ask(card.card_id, "还有什么要注意？", USER);
      expect(r.revised_opinion).toBe("已阅。请房管所跟进。");
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      await app2.close();
    }
  });
});

describe("网页设置", () => {
  it("查看设置不含任何 Key；保存 Key 只记状态不回显且文件 0600；修改处理背景即时生效并写回临时配置；越权字段被拒", async () => {
    const { readFileSync, statSync } = await import("node:fs");
    const csrf = (await call("/api/session")).data.csrf as string;
    const v = await call("/api/settings");
    expect(v.status).toBe(200);
    expect(v.data.readonly.allowed_logins).toEqual([USER]);
    const k = await call("/api/settings/key", { body: { env: "TEST_WEB_KEY", key: "sk-test-very-secret-123" }, csrf });
    expect(k.data.keys["TEST_WEB_KEY"] ?? "saved").toBe("saved");
    expect(JSON.stringify(k.data)).not.toContain("very-secret");
    const sf = path.join(config.data_dir, "secrets", "llm-keys.json");
    expect(statSync(sf).mode & 0o777).toBe(0o600);
    const u = await call("/api/settings", { body: { context: { role: "测试副局长", supervised_units: ["物业服务中心", "房管所"] }, llm: { max_steps: 10 } }, csrf });
    expect(u.status).toBe(200);
    expect(app.processingContext().role).toBe("测试副局长");
    expect(app.config.llm.max_steps).toBe(10);
    const onDisk = JSON.parse(readFileSync(process.env.OA_MCP_CONFIG!, "utf8"));
    expect(onDisk.context.supervised_units).toEqual(["物业服务中心", "房管所"]);
    expect((await call("/api/settings", { body: { web: { allowed_logins: ["evil@x.com"] } }, csrf })).status).toBe(400);
    expect((await call("/api/settings", { body: { llm: { api_key_env: "bad name" } }, csrf })).status).toBe(400);
    expect(app.config.web.allowed_logins).toEqual([USER]);
  });
});
