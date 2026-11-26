// 批阅工作台端到端：模拟 OA + 无头 Chromium + 脚本化假模型 + 真实 Web 服务（经 HTTP，带 Tailscale 身份头）。
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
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
    if (req.tools.length === 0 && req.system.includes("周报综述")) {
      const overdue = /已逾期：\n- (.+)/.exec((req.messages[0] as { content: string }).content)?.[1] ?? "无";
      return { text: `本周工作总体平稳。逾期事项：${overdue}。`, toolCalls: [], usage, stop: "end" };
    }
    if (req.tools.some((t) => t.name === "propose_rules")) {
      return { text: "", toolCalls: [{ id, name: "propose_rules", arguments: { rules: ["无具体任务时只写“已阅。”", "点名单位时写全称"] } }], usage, stop: "tool" };
    }
    if (req.tools.some((t) => t.name === "answer")) {
      // 知识库问答：先检索，再带出处回答；没命中就说没有
      const found = toolMsgs.find((m) => m.name === "search_knowledge");
      if (!found) return { text: "", toolCalls: [{ id, name: "search_knowledge", arguments: { query: (req.messages[0] as { content: string }).content } }], usage, stop: "tool" };
      const r = JSON.parse(found.content) as { results: { doc_id: string; title: string }[] };
      const top = r.results[0];
      return { text: "", toolCalls: [{ id, name: "answer", arguments: top ? { answer: `依据《${top.title}》作答。`, citations: [{ doc_id: top.doc_id, title: top.title, location: "表单" }] } : { answer: "知识库中没有找到相关规定", citations: [] } }], usage, stop: "tool" };
    }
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
    const title = /标题“(.+)”/.exec((req.messages[0] as { content: string }).content)?.[1] ?? "";
    const isPolicy = title.includes("办法");
    // 政策件先查一次知识库
    if (isPolicy && !toolMsgs.find((m) => m.name === "search_knowledge")) return { text: "", toolCalls: [{ id, name: "search_knowledge", arguments: { query: "物业服务 管理办法" } }], usage, stop: "tool" };
    const isReply = title.includes("报送") && title.includes("回复");
    const isUrge = title.includes("催办");
    if ((isReply || isUrge) && !toolMsgs.find((m) => m.name === "search_tasks")) return { text: "", toolCalls: [{ id, name: "search_tasks", arguments: { query: "幸福小区 公房安全巡查" } }], usage, stop: "tool" };
    const ts = toolMsgs.find((m) => m.name === "search_tasks");
    const openTasks = (ts ? (JSON.parse(ts.content) as { tasks?: { task_id: string; item: string; source_title: string }[] }).tasks ?? [] : []).filter((t) => t.source_title.includes("幸福小区"));
    const kb = toolMsgs.find((m) => m.name === "search_knowledge");
    const kbHits = kb ? (JSON.parse(kb.content) as { results?: { doc_id: string; title: string }[] }).results ?? [] : [];
    const archive = {
      handling: [...(isPolicy ? ["policy"] : []), ...(hit || title.includes("核对") ? ["task"] : []), ...(!isPolicy && !hit ? ["info"] : [])],
      domains: ["物业管理"],
      policy: isPolicy ? { doc_no: `测政发〔2026〕${rid.slice(-2)}号`, issuer: "测试市政府", issued_date: "2026-10-01", effective_date: "2026-11-01", expiry_date: null, supersedes: title.includes("修订") ? ["测政发〔2026〕21号"] : [], points: [{ text: "物业服务收费实行政府指导价", source: "表单", location: "表单" }] } : null,
      tasks: hit && !isReply && !isUrge
        ? [{ item: "开展公房安全巡查", units: ["房管所"], direction: "down", deadline: "2020-01-01", deadline_text: "立即", quote: "请房管所牵头落实", source: "附件 p1", uncertain: false }]
        : title.includes("核对")
          ? [{ item: "报送统计表", units: [], direction: "up", deadline: null, quote: "按时报送", source: "表单", uncertain: true }]
          : [],
      meeting: null,
      task_links: openTasks.slice(0, 1).map((t) => ({ task_id: t.task_id, item: t.item, action: isReply ? "done" : "merge", note: isReply ? "房管所已报送巡查台账" : "上级催办", new_deadline: isUrge ? "2099-12-31" : null })),
      entities: title.includes("幸福小区") ? [{ name: "幸福小区", type: "community" }] : [],
      related: kbHits.slice(0, 1).map((h) => ({ doc_id: h.doc_id, title: h.title, relation: title.includes("修订") ? "supersedes" : "related", note: "同一事项" })),
    };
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
            archive,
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
    expect(fake.toolsSeen.sort()).toEqual(["finish_card", "read_attachment", "read_document", "search_attachment", "search_knowledge", "search_tasks"]);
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
    expect(await wb2.retryFailed(batchId, USER)).toBe(1);
    await expect(wb2.retryFailed(batchId, USER)).rejects.toThrow(/正在批阅/);
    await until(async () => wb2.batch(batchId).batch["status"], (v) => v === "done");
    expect(wb2.card("c_rs1").status).toBe("ready");
    expect(wb2.card("c_rs2").status).toBe("unknown");
    expect(sim.approveCalls.get("28000012")).toBeUndefined();
  });

  it("追问：回答并给出修改意见草稿（不自动替换）", async () => {
    sim.add(doc("28000003", "巡查通知", { attachments: [{ fileid: "3003", name: "a.ofd", data: buildOfd({ pages: 1, keywordPage: 1, keyword: "房管所" }) }] }));
    const csrf = (await call("/api/session")).data.csrf as string;
    const batchId = (await call("/api/batches", { body: { limit: 1, skip: [...sim.docs.keys()].filter((k) => k !== "28000003") }, csrf })).data.batch_id as string;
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

  it("未登录时开批次、重新批阅、批准都先提示登录（不产生失败卡片）；批阅途中掉登录则中止并可在登录后重新批阅", async () => {
    const csrf = (await call("/api/session")).data.csrf as string;
    const events: any[] = [];
    const wbEvents = (server as unknown as { wb: Workbench }).wb.events;
    const onEv = (e: any) => events.push(e);
    wbEvents.on("event", onEv);
    try {
      // 1) 开批次
      sim.loggedIn = false;
      const before = ((await call("/api/batches")).data.batches as any[]).length;
      const s1 = await call("/api/batches", { body: { limit: 1 }, csrf });
      expect(s1.status).toBe(401);
      expect(s1.data.error.code).toBe("LOGIN_REQUIRED");
      expect(s1.data.error.message).toContain("登录 OA");
      expect(((await call("/api/batches")).data.batches as any[]).length).toBe(before);
      expect(events.some((e) => e.type === "login_required")).toBe(true);
      // 会话要如实告知“需要登录”，不能沿用上次“已登录”
      const sess = (await call("/api/session")).data;
      expect(sess.login_needed).toBe(true);
      expect(sess.login?.state).not.toBe("logged_in");
      // 2) 批准：卡片保持可批准
      sim.loggedIn = true;
      sim.add(doc("28000041", "登录测试件一"));
      sim.add(doc("28000042", "登录测试件二"));
      sim.add(doc("28000043", "登录测试件三"));
      const ids = ["28000041", "28000042", "28000043"];
      const b = (await call("/api/batches", { body: { limit: 3, skip: [...sim.docs.keys()].filter((k) => !ids.includes(k)) }, csrf })).data.batch_id as string;
      const done = await until(() => call(`/api/batches/${b}`), (r) => r.data.batch?.status === "done");
      const c1 = (done.data.cards as any[])[0];
      sim.loggedIn = false;
      const ap = await call("/api/approve", { body: { card_ids: [c1.card_id] }, csrf });
      expect(ap.data.error.code).toBe("LOGIN_REQUIRED");
      expect((await call(`/api/batches/${b}`)).data.cards[0].status).toBe("ready");
      // 3) 批阅途中掉登录：当前件和后续件标失败（提示登录后重新批阅），不让模型带着残缺材料出卡片
      sim.loggedIn = true;
      sim.add(doc("28000044", "途中掉登录一"));
      sim.add(doc("28000045", "途中掉登录二"));
      const ids2 = ["28000044", "28000045"];
      const fl = fake as unknown as { chat: FakeLlm["chat"] };
      const orig = fl.chat.bind(fake);
      fl.chat = async (req) => {
        sim.loggedIn = false; // 第一次调用模型后 OA 会话失效
        return orig(req);
      };
      const b2 = (await call("/api/batches", { body: { limit: 2, skip: [...sim.docs.keys()].filter((k) => !ids2.includes(k)) }, csrf })).data.batch_id as string;
      const d2 = await until(() => call(`/api/batches/${b2}`), (r) => r.data.batch?.status === "done");
      fl.chat = orig;
      const cs = d2.data.cards as any[];
      expect(cs.map((c) => c.status)).toEqual(["failed", "failed"]);
      expect(cs.every((c) => /登录/.test(c.error))).toBe(true);
      expect(cs.every((c) => c.card === null)).toBe(true);
      // 重新批阅前也先检查登录
      const rt = await call(`/api/batches/${b2}/retry`, { body: {}, csrf });
      expect(rt.data.error.code).toBe("LOGIN_REQUIRED");
      sim.loggedIn = true;
      expect((await call(`/api/batches/${b2}/retry`, { body: {}, csrf })).data.count).toBe(2);
      const d3 = await until(() => call(`/api/batches/${b2}`), (r) => r.data.batch?.status === "done");
      expect((d3.data.cards as any[]).map((c) => c.status)).toEqual(["ready", "ready"]);
    } finally {
      wbEvents.off("event", onEv);
      sim.loggedIn = true;
    }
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
      expect(info.checks.allowed).toBe("mcp__oa__read_document,mcp__oa__read_attachment,mcp__oa__search_attachment,mcp__oa__search_knowledge,mcp__oa__search_tasks");
      expect(info.tools).toEqual(["read_attachment", "read_document", "search_attachment", "search_knowledge", "search_tasks"]);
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
    expect(v.data.system.security.enabled).toBe(false);
    const k = await call("/api/settings/key", { body: { env: "TEST_WEB_KEY", key: "sk-test-very-secret-123" }, csrf });
    expect(k.data.keys["TEST_WEB_KEY"]).toBe("saved");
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

  it("浏览器端统一设置页无报错，支持跨页跳转且保存密钥不覆盖未保存表单", async () => {
    const { chromium } = await import("playwright-core");
    const browser = await chromium.connectOverCDP(chrome.endpoint);
    const ctx = await browser.newContext({ extraHTTPHeaders: { "tailscale-user-login": USER } });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    try {
      await page.goto(base, { waitUntil: "domcontentloaded" });
      await page.waitForSelector(".tab[data-view='settings']");

      // 验证默认晴空蓝配色、三套主题切换与持久化、全局提醒弹窗
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("frost");
      await page.click(".theme-seg [data-theme-pick='sage']");
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("sage");
      await page.click(".theme-seg [data-theme-pick='dark']");
      expect(await page.evaluate(() => localStorage.getItem("oa_theme"))).toBe("dark");
      await page.reload({ waitUntil: "domcontentloaded" });
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
      await page.click(".theme-seg [data-theme-pick='frost']");
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("frost");

      await page.click("#btn-notif");
      await page.waitForSelector("#modal-backdrop:not(.hidden)");
      expect(await page.textContent("#modal-dialog .modal-title")).toBe("提醒中心");
      await page.keyboard.press("Escape");
      await page.waitForSelector("#modal-backdrop", { state: "hidden" });

      // 验证批阅工作区主从分栏、筛选、快捷键、证据直达与结构化审批确认弹窗
      await page.click(".tab[data-view='review']");
      await page.waitForSelector("#review-split");
      await page.waitForSelector("#review-list .doc-row");
      const totalRows = await page.locator("#review-list .doc-row").count();
      expect(totalRows).toBeGreaterThanOrEqual(1);
      await page.click("#review-filters [data-filter='all']");
      // 切换子页签：追问助手 / 归档与督办 / 原文与附件
      await page.click(".review-subbar [data-subtab='chat']");
      await page.waitForSelector("#r-subbody .chat-stream");
      await page.click(".review-subbar [data-subtab='archive']");
      await page.waitForSelector("#r-subbody .archive");
      await page.click(".review-subbar [data-subtab='doc']");
      // 若有证据胶囊，点击可直达原文与附件
      if ((await page.locator(".ev-btn").count()) > 0) {
        await page.locator(".ev-btn").first().click();
        await page.waitForSelector("#r-doc-fields");
      }

      // 从督办页验证 KPI 卡片、状态分段切换并跳转到统一设置页的 Google 集成
      await page.click(".tab[data-view='tasks']");
      await page.waitForSelector("#tasks-kpi .kpi-card");
      expect(await page.locator("#tasks-kpi .kpi-card").count()).toBe(3);
      await page.click("[data-t-status='all']");
      await page.click("[data-t-status='open']");
      await page.waitForSelector("#tasks-open-google");
      await page.click("#tasks-open-google");
      await page.waitForSelector("body.v-settings");
      await page.waitForFunction(() => document.querySelectorAll("#s-keys-list .key-row").length >= 5);
      expect(await page.locator("#s-system-grid .kv-item").count()).toBeGreaterThanOrEqual(6);
      expect(await page.locator("#s-readonly-grid .kv-item").count()).toBe(6);

      // 修改处理背景后不点保存，先单独保存一个 API Key，未保存的职务输入不应被冲掉
      await page.fill("#s-role", "临时未保存职务");
      await page.fill("#s-key-edit-env", "GEMINI_API_KEY");
      await page.fill("#s-key", "test-gemini-key-only");
      await page.click("#s-key-save");
      await page.waitForFunction(() => /已保存到本机/.test(document.querySelector("#s-key-status")?.textContent || ""));
      expect(await page.inputValue("#s-role")).toBe("临时未保存职务");

      // 从素材与录音页打开统一导入弹窗并跳转到密钥设置
      await page.click(".tab[data-view='assistant']");
      await page.waitForSelector("#view-assistant #mat-split");
      await page.getByRole("button", { name: "＋ 导入录音 / 飞书妙记" }).first().click();
      await page.waitForSelector("#modal-backdrop:not(.hidden)");
      await page.click("[data-import-tab='gemini']");
      await page.getByRole("button", { name: "前往配置密钥" }).click();
      await page.waitForSelector("body.v-settings");

      // 从知识库云端分卷子页签跳转到 Google Docs 设置
      await page.click(".tab[data-view='kb']");
      await page.click("[data-kb-tab='cloud']");
      await page.waitForSelector("#kb-volumes .vol-card");
      expect(await page.locator("#kb-volumes .vol-card").count()).toBe(3);
      await page.click("#kb-vol-settings");
      await page.waitForSelector("body.v-settings");

      // 验证周报与模型用量统计双子页签切换无报错
      await page.click(".tab[data-view='weekly']");
      await page.waitForSelector("#weekly-pane-report:not(.hidden)");
      await page.click("[data-weekly-tab='usage']");
      await page.waitForSelector("#weekly-pane-usage:not(.hidden)");
      await page.click("[data-u-days='7']");
      await page.click("[data-weekly-tab='report']");
      await page.waitForSelector("#weekly-pane-report:not(.hidden)");
      expect(errors).toEqual([]);
    } finally {
      await ctx.close();
    }
  });
});

describe("记忆：归档、督办、知识库", () => {
  it("提交成功后才入库；拿不准的事项须先核对；不入库的件不进台账；替代关系与问答出处", async () => {
    const csrf = (await call("/api/session")).data.csrf as string;
    sim.add(doc("28000021", "关于开展公房安全巡查的通知", { attachments: [{ fileid: "3021", name: "通知.ofd", data: buildOfd({ pages: 1, keywordPage: 1, keyword: "房管所" }) }] }));
    sim.add(doc("28000022", "测试市物业服务管理办法"));
    sim.add(doc("28000023", "报送统计表（需核对）"));
    sim.add(doc("28000024", "涉密通知（不入库）", { attachments: [{ fileid: "3024", name: "通知.ofd", data: buildOfd({ pages: 1, keywordPage: 1, keyword: "房管所" }) }] }));
    const start = await call("/api/batches", { body: { limit: 4, skip: [...sim.docs.keys()].filter((k) => !["28000021", "28000022", "28000023", "28000024"].includes(k)) }, csrf });
    const batchId = start.data.batch_id as string;
    const done = await until(() => call(`/api/batches/${batchId}`), (r) => r.data.batch?.status === "done");
    const cards = done.data.cards as any[];
    const by = (rid: string) => cards.find((c) => c.request_id === rid);
    const inspect = by("28000021"), policy = by("28000022"), unsure = by("28000023"), secret = by("28000024");
    expect(inspect.archive.tasks[0].units).toEqual(["房管所"]);
    expect(policy.archive.handling).toContain("policy");
    // 未提交前不入库
    expect((await call("/api/tasks?status=all")).data.tasks.filter((t: any) => t.request_id === "28000021")).toHaveLength(0);
    // 需核对的事项挡住批准
    const blocked = await call("/api/approve", { body: { card_ids: [unsure.card_id] }, csrf });
    expect(blocked.status).toBe(400);
    expect(blocked.data.error.message).toContain("核对");
    const fixed = { ...unsure.archive, tasks: [{ ...unsure.archive.tasks[0], units: ["本局"], uncertain: false, deadline: "2099-01-01" }] };
    expect((await call(`/api/cards/${unsure.card_id}/archive`, { body: { archive: fixed, excluded: false }, csrf })).status).toBe(200);
    // 标“不入库”
    expect((await call(`/api/cards/${secret.card_id}/archive`, { body: { archive: secret.archive, excluded: true }, csrf })).status).toBe(200);
    const ap = await call("/api/approve", { body: { card_ids: [inspect.card_id, policy.card_id, unsure.card_id, secret.card_id] }, csrf });
    expect(ap.status).toBe(200);
    await until(() => call(`/api/batches/${batchId}`), (r) => (r.data.cards as any[]).every((c) => c.status === "submitted"));
    const after = (await call(`/api/batches/${batchId}`)).data.cards as any[];
    expect(after.find((c) => c.request_id === "28000024").archive_status).toBe("excluded");
    expect(after.find((c) => c.request_id === "28000021").archive_status).toBe("committed");
    const tasks = (await call("/api/tasks?status=all")).data.tasks as any[];
    expect(tasks.map((t) => t.request_id).filter((r) => r >= "28000021").sort()).toEqual(["28000021", "28000023"]);
    const up = tasks.find((t) => t.request_id === "28000023");
    expect(up.direction).toBe("up");
    expect(tasks.find((t) => t.request_id === "28000021").due).toBe("overdue");
    expect((await call("/api/reminders")).data.overdue).toBeGreaterThanOrEqual(1);
    // 重复核验不重复入库
    await call(`/api/cards/${inspect.card_id}/commit`, { body: {}, csrf });
    expect(((await call("/api/tasks?status=all")).data.tasks as any[]).filter((t) => t.request_id === "28000021")).toHaveLength(1);
    // 记进展、办结
    const t1 = tasks.find((t) => t.request_id === "28000021");
    const upd = await call(`/api/tasks/${t1.task_id}`, { body: { progress: "已督促房管所", status: "done" }, csrf });
    expect(upd.data.status).toBe("done");
    expect(upd.data.progress.at(-1).text).toContain("已督促房管所");
    // 知识库：政策已入库，正文写入全文索引
    const kb = await until(() => call("/api/kb?status=all"), (r) => (r.data.docs as any[]).some((d) => d.request_id === "28000022" && d.text_status === "ready"));
    const pdoc = (kb.data.docs as any[]).find((d) => d.request_id === "28000022");
    expect(pdoc.doc_no).toBe("测政发〔2026〕22号");
    expect((await call(`/api/kb/search?q=${encodeURIComponent("物业服务管理办法")}`)).data.results[0].doc_id).toBe(pdoc.doc_id);
    // 第二份“修订”办法替代第一份
    sim.add(doc("28000025", "测试市物业服务管理办法（修订）"));
    const b2 = (await call("/api/batches", { body: { limit: 1, skip: [...sim.docs.keys()].filter((k) => k !== "28000025") }, csrf })).data.batch_id as string;
    const d2 = await until(() => call(`/api/batches/${b2}`), (r) => r.data.batch?.status === "done");
    const c2 = (d2.data.cards as any[])[0];
    expect(c2.request_id).toBe("28000025");
    expect(c2.archive.related[0]).toMatchObject({ doc_id: pdoc.doc_id, relation: "supersedes" });
    await call("/api/approve", { body: { card_ids: [c2.card_id] }, csrf });
    await until(() => call(`/api/kb/${pdoc.doc_id}`), (r) => r.data.doc.status === "superseded");
    // 问答：带出处；没有的说没有
    const a1 = await call("/api/kb/ask", { body: { question: "物业服务 管理办法" }, csrf });
    expect(a1.data.citations.length).toBe(1);
    const a2 = await call("/api/kb/ask", { body: { question: "量子计算机采购" }, csrf });
    expect(a2.data.answer).toContain("没有找到");
    // 导出与备份
    const md = await fetch(`${base}/api/kb/export.md`, { headers: { "Tailscale-User-Login": USER } }).then((r) => r.text());
    expect(md).toContain("测试市物业服务管理办法");
    expect(md).not.toContain("涉密通知");
    const file = app.memory.backup();
    expect(file).toMatch(/state-\d{4}-\d{2}-\d{2}\.sqlite$/);
  });
});

describe("第二期：回文对账、催办合并、线索、批示习惯", () => {
  it("回复件办结原事项、催办件改期限且不新建事项；同一线索提示历史；从修改记录总结规则", async () => {
    const csrf = (await call("/api/session")).data.csrf as string;
    const run = async (ids: string[]) => {
      const b = (await call("/api/batches", { body: { limit: ids.length, skip: [...sim.docs.keys()].filter((k) => !ids.includes(k)) }, csrf })).data.batch_id as string;
      const d = await until(() => call(`/api/batches/${b}`), (r) => r.data.batch?.status === "done");
      return { b, cards: d.data.cards as any[] };
    };
    const submit = async (b: string, cards: any[]) => {
      expect((await call("/api/approve", { body: { card_ids: cards.map((c) => c.card_id) }, csrf })).status).toBe(200);
      await until(() => call(`/api/batches/${b}`), (r) => (r.data.cards as any[]).every((c) => c.status === "submitted"));
    };
    // 1) 交办：幸福小区公房巡查 → 新事项
    const att = (n: string) => [{ fileid: n, name: "通知.ofd", data: buildOfd({ pages: 1, keywordPage: 1, keyword: "房管所" }) }];
    sim.add(doc("28000031", "关于幸福小区公房安全巡查的通知", { attachments: att("3031") }));
    const r1 = await run(["28000031"]);
    // 改一下意见（供学习习惯）
    await call(`/api/cards/${r1.cards[0].card_id}/opinion`, { body: { opinion: "同意。请房管所牵头落实幸福小区巡查。" }, csrf });
    await submit(r1.b, r1.cards);
    const before = ((await call("/api/tasks?status=all")).data.tasks as any[]).filter((t) => t.request_id === "28000031");
    expect(before).toHaveLength(1);
    // 2) 催办：合并、改期限，不新建
    sim.add(doc("28000032", "关于公房安全巡查的催办通知（幸福小区）", { attachments: att("3032") }));
    const r2 = await run(["28000032"]);
    expect(r2.cards[0].archive.task_links[0]).toMatchObject({ action: "merge" });
    expect(r2.cards[0].archive.tasks).toHaveLength(0);
    // 线索提示
    const hist = await call(`/api/entities?names=${encodeURIComponent("幸福小区")}&exclude=28000032`);
    expect(hist.data.history[0].count).toBe(1);
    await call(`/api/cards/${r2.cards[0].card_id}/opinion`, { body: { opinion: "已阅。请房管所抓紧。" }, csrf });
    await submit(r2.b, r2.cards);
    let t = (await call(`/api/tasks?status=all`)).data.tasks.find((x: any) => x.task_id === before[0].task_id);
    expect(t.deadline).toBe("2099-12-31");
    expect(t.progress.at(-1).text).toContain("催办");
    // 3) 回复：办结
    sim.add(doc("28000033", "房管所关于报送幸福小区巡查台账的回复", { attachments: att("3033") }));
    const r3 = await run(["28000033"]);
    expect(r3.cards[0].archive.task_links[0]).toMatchObject({ task_id: before[0].task_id, action: "done" });
    await call(`/api/cards/${r3.cards[0].card_id}/opinion`, { body: { opinion: "已阅。办结。" }, csrf });
    await submit(r3.b, r3.cards);
    t = (await call(`/api/tasks?status=all`)).data.tasks.find((x: any) => x.task_id === before[0].task_id);
    expect(t.status).toBe("done");
    // 重复核验不重复记进展
    const n = t.progress.length;
    await call(`/api/cards/${r3.cards[0].card_id}/commit`, { body: {}, csrf });
    t = (await call(`/api/tasks?status=all`)).data.tasks.find((x: any) => x.task_id === before[0].task_id);
    expect(t.progress.length).toBe(n);
    expect(((await call("/api/tasks?status=all")).data.tasks as any[]).filter((x) => ["28000032", "28000033"].includes(x.request_id))).toHaveLength(0);
    // 4) 批示习惯：有 ≥3 条修改后可总结；只返回建议，不改规则
    const rulesBefore = (await call("/api/settings")).data.context.style_rules.length;
    const st = await call("/api/style/summarize", { body: {}, csrf });
    expect(st.status).toBe(200);
    expect(st.data.changed).toBeGreaterThanOrEqual(3);
    expect(st.data.rules).toHaveLength(2);
    expect((await call("/api/settings")).data.context.style_rules.length).toBe(rulesBefore);
  });
});

describe("第三期：周报与日历", () => {
  it("周报统计本周数据、综述只依据统计且可导出；日历含未办结事项截止日并按规范折行", async () => {
    const csrf = (await call("/api/session")).data.csrf as string;
    const w = (await call("/api/weekly")).data;
    expect(w.week).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Date(`${w.week}T00:00:00`).getDay()).toBe(1);
    expect(w.submitted.length).toBeGreaterThan(0);
    expect(w.new_tasks.length).toBeGreaterThan(0);
    expect(w.overdue.length).toBeGreaterThan(0);
    expect(w.summary).toBeNull();
    const g = await call("/api/weekly/summary", { body: { week: w.week }, csrf });
    expect(g.status).toBe(200);
    expect(g.data.summary).toContain("逾期事项：");
    const md = await fetch(`${base}/api/weekly.md?week=${w.week}`, { headers: { "Tailscale-User-Login": USER } }).then((r) => r.text());
    expect(md).toContain("# 工作周报");
    expect(md).toContain("## 综述");
    // 上一周没有数据
    const prev = new Date(`${w.week}T00:00:00`);
    prev.setDate(prev.getDate() - 7);
    const pw = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, "0")}-${String(prev.getDate()).padStart(2, "0")}`;
    expect((await call(`/api/weekly?week=${pw}`)).data.submitted).toHaveLength(0);
    // 日历
    const r = await fetch(`${base}/api/calendar.ics`, { headers: { "Tailscale-User-Login": USER } });
    expect(r.headers.get("content-type")).toContain("text/calendar");
    const ics = await r.text();
    expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(ics).toContain("SUMMARY:【督办截止】");
    expect(ics).toContain("TRIGGER:-PT15H");
    expect(ics.split("\r\n").every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
    const open = ((await call("/api/tasks")).data.tasks as any[]).filter((t) => t.deadline);
    expect((ics.match(/BEGIN:VEVENT/g) ?? []).length).toBeGreaterThanOrEqual(open.length);
    // 用量统计：按模型汇总，最耗用的件排在前
    const u = (await call("/api/usage?days=30")).data;
    expect(u.docs).toBeGreaterThan(0);
    expect(u.models[0]).toMatchObject({ model: "fake:scripted" });
    expect(u.models[0].avg_input).toBeGreaterThan(0);
    expect(u.top[0].total).toBeGreaterThanOrEqual(u.top.at(-1).total);
    // 无身份不能取日历
    expect((await fetch(`${base}/api/calendar.ics`)).status).toBe(403);
  });
});

/** 模拟 iPhone：两把 P-256 密钥（请求、批准），按 App 的方式签名请求 */
class FakeDevice {
  req = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  appr = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  id = "";
  static raw(k: KeyObject): string {
    const j = k.export({ format: "jwk" }) as { x: string; y: string };
    return Buffer.concat([Buffer.from([4]), Buffer.from(j.x, "base64url"), Buffer.from(j.y, "base64url")]).toString("base64");
  }
  async call(p: string, opts: { body?: unknown; ts?: number; nonce?: string; key?: KeyObject } = {}): Promise<{ status: number; data: any; headers: Record<string, string> }> {
    const raw = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body)) : Buffer.alloc(0);
    const method = opts.body !== undefined ? "POST" : "GET";
    const ts = String(opts.ts ?? Date.now());
    const nonce = opts.nonce ?? randomBytes(16).toString("base64url");
    const msg = [method, p, ts, nonce, createHash("sha256").update(raw).digest("hex")].join("\n");
    const sig = cryptoSign("sha256", Buffer.from(msg), { key: opts.key ?? this.req.privateKey, dsaEncoding: "der" }).toString("base64");
    const headers = { "tailscale-user-login": USER, "x-oa-device": this.id, "x-oa-timestamp": ts, "x-oa-nonce": nonce, "x-oa-signature": sig, ...(opts.body !== undefined ? { "content-type": "application/json" } : {}) };
    const r = await fetch(base + p, { method, headers, ...(opts.body !== undefined ? { body: raw } : {}) });
    return { status: r.status, data: await r.json().catch(() => null), headers };
  }
  signApproval(payload: string): string {
    return cryptoSign("sha256", Buffer.from(payload), { key: this.appr.privateKey, dsaEncoding: "der" }).toString("base64");
  }
}

describe("原生客户端：设备配对、签名请求、Face ID 签名批准", () => {
  it("配对后签名访问；重放、错签、时间偏差被拒；App 只能用挑战签名批准；吊销后拒绝", async () => {
    const csrf = (await call("/api/session")).data.csrf as string;
    // 配对码（网页端生成，含二维码）
    const pr = await call("/api/devices/pairing", { body: {}, csrf });
    expect(pr.data.svg).toContain("<svg");
    const code = JSON.parse(pr.data.payload).code as string;
    const dev = new FakeDevice();
    const reg = await fetch(`${base}/api/v1/devices/register`, { method: "POST", headers: { "tailscale-user-login": USER, "content-type": "application/json" }, body: JSON.stringify({ code, name: "测试 iPhone", platform: "ios", request_key: FakeDevice.raw(dev.req.publicKey), approval_key: FakeDevice.raw(dev.appr.publicKey) }) }).then((r) => r.json());
    dev.id = reg.device_id;
    expect(dev.id).toMatch(/^dev_/);
    // 配对码只能用一次
    const again = await fetch(`${base}/api/v1/devices/register`, { method: "POST", headers: { "tailscale-user-login": USER, "content-type": "application/json" }, body: JSON.stringify({ code, name: "x", platform: "ios", request_key: FakeDevice.raw(dev.req.publicKey), approval_key: FakeDevice.raw(dev.appr.publicKey) }) });
    expect(again.status).toBe(403);
    // 签名请求
    const me = await dev.call("/api/v1/me");
    expect(me.status).toBe(200);
    expect(me.data.device.name).toBe("测试 iPhone");
    // 重放同一随机数
    const n = randomBytes(16).toString("base64url");
    expect((await dev.call("/api/v1/me", { nonce: n })).status).toBe(200);
    expect((await dev.call("/api/v1/me", { nonce: n })).status).toBe(403);
    // 用批准密钥签请求（错误密钥）、时间偏差
    expect((await dev.call("/api/v1/me", { key: dev.appr.privateKey })).status).toBe(403);
    expect((await dev.call("/api/v1/me", { ts: Date.now() - 10 * 60_000 })).status).toBe(403);
    // 没有设备头
    expect((await fetch(`${base}/api/v1/me`, { headers: { "tailscale-user-login": USER } })).status).toBe(403);
    // 批阅一件，然后批准
    sim.add(doc("28000051", "App 批准测试"));
    const b = await dev.call("/api/v1/batches", { body: { limit: 1, skip: [...sim.docs.keys()].filter((k) => k !== "28000051") } });
    expect(b.status).toBe(200);
    const done = await until(() => dev.call(`/api/v1/batches/${b.data.batch_id}`), (r) => r.data?.batch?.status === "done");
    const card = done.data.cards[0];
    expect(card.status).toBe("ready");
    // App 不能走网页端的直接批准
    expect((await dev.call("/api/v1/approve", { body: { card_ids: [card.card_id] } })).status).toBe(403);
    // 挑战 → 签名 → 确认
    const ch = await dev.call("/api/v1/approve/challenge", { body: { card_ids: [card.card_id] } });
    expect(ch.status).toBe(200);
    const payload = JSON.parse(ch.data.challenge.payload);
    expect(payload.items[0]).toMatchObject({ request_id: "28000051" });
    expect(payload.items[0].opinion_sha256).toMatch(/^[0-9a-f]{64}$/);
    // 用请求密钥签批准（不是须 Face ID 的批准密钥）→ 拒绝
    const wrong = cryptoSign("sha256", Buffer.from(ch.data.challenge.payload), { key: dev.req.privateKey, dsaEncoding: "der" }).toString("base64");
    expect((await dev.call("/api/v1/approve/confirm", { body: { challenge_id: ch.data.challenge.challenge_id, signature: wrong } })).status).toBe(403);
    const ok = await dev.call("/api/v1/approve/confirm", { body: { challenge_id: ch.data.challenge.challenge_id, signature: dev.signApproval(ch.data.challenge.payload) } });
    expect(ok.status).toBe(200);
    // 同一挑战不能重放
    expect((await dev.call("/api/v1/approve/confirm", { body: { challenge_id: ch.data.challenge.challenge_id, signature: dev.signApproval(ch.data.challenge.payload) } })).status).toBe(403);
    await until(() => dev.call(`/api/v1/batches/${b.data.batch_id}`), (r) => r.data.cards[0].status === "submitted");
    expect(sim.approveCalls.get("28000051")).toBe(1);
    const auth = app.store.db.prepare("SELECT method FROM authorizations ORDER BY approved_at DESC LIMIT 1").get() as { method: string };
    expect(auth.method).toBe(`device:${dev.id}+biometric`);
    // 推送 token
    expect((await dev.call("/api/v1/push/token", { body: { token: "ab".repeat(32), env: "development" } })).status).toBe(200);
    expect(((await call("/api/devices")).data.devices as any[]).find((d) => d.device_id === dev.id).push).toBe(true);
    // 已配对设备可读取设置，但不能触发桌面 Google OAuth 流程或直接批准
    expect((await dev.call("/api/v1/settings")).status).toBe(200);
    expect((await dev.call("/api/v1/tasks/google/setup", { body: {} })).status).toBe(403);
    // 吊销
    expect((await call(`/api/devices/${dev.id}/revoke`, { body: {}, csrf })).status).toBe(200);
    expect((await dev.call("/api/v1/me")).status).toBe(403);
  });
});

describe("Mac 客户端：本机令牌访问与 Touch ID 批准", () => {
  it("原生令牌可访问；内嵌网页（Cookie）不能直接批准；只有原生调用的本机批准记为 local:touchid；无令牌拒绝", async () => {
    const token = readFileSync(path.join(config.data_dir, "secrets", "local-token"), "utf8").trim();
    const native = (p: string, b?: unknown) => fetch(base + p, { method: b ? "POST" : "GET", headers: { "x-oa-local-token": token, ...(b ? { "content-type": "application/json" } : {}) }, ...(b ? { body: JSON.stringify(b) } : {}) });
    expect((await fetch(`${base}/api/summary`)).status).toBe(403);
    expect((await fetch(`${base}/api/summary`, { headers: { "x-oa-local-token": "x".repeat(43) } })).status).toBe(403);
    // 内嵌网页首次打开：凭令牌换 HttpOnly Cookie；错误令牌不给
    const ll = await fetch(`${base}/?local_login=${token}`, { redirect: "manual" });
    expect(ll.status).toBe(302);
    expect(ll.headers.get("set-cookie")).toMatch(/^oa_local=.+HttpOnly; SameSite=Strict/);
    expect((await fetch(`${base}/?local_login=${"y".repeat(43)}`, { redirect: "manual" })).status).toBe(403);
    expect((await fetch(`${base}/?local_login=${token}`, { redirect: "manual", headers: { "tailscale-user-login": USER } })).status).toBe(200);
    const sum = await native("/api/summary").then((r) => r.json());
    expect(typeof sum.ready).toBe("number");
    // 内嵌网页：Cookie + CSRF + 本机 Origin
    const cookie = `oa_local=${token}`;
    const sess = await fetch(`${base}/api/session`, { headers: { cookie } }).then((r) => r.json());
    sim.add(doc("28000061", "Mac 批准测试"));
    const b = await native("/api/batches", { limit: 1, skip: [...sim.docs.keys()].filter((k) => k !== "28000061") }).then((r) => r.json());
    const done = await until(() => native(`/api/batches/${b.batch_id}`).then((r) => r.json()), (r: any) => r.batch?.status === "done");
    const card = (done as any).cards[0];
    const webPost = (p: string, body: unknown) => fetch(base + p, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": sess.csrf, origin: base }, body: JSON.stringify(body) });
    expect((await webPost(`/api/cards/${card.card_id}/opinion`, { opinion: "已阅。" })).status).toBe(200);
    expect((await webPost("/api/approve", { card_ids: [card.card_id] })).status).toBe(403);
    expect((await webPost("/api/local/approve", { card_ids: [card.card_id] })).status).toBe(403);
    // 原生（Touch ID 通过后）
    expect((await native("/api/local/approve", { card_ids: [card.card_id] })).status).toBe(200);
    await until(() => native(`/api/batches/${b.batch_id}`).then((r) => r.json()), (r: any) => r.cards[0].status === "submitted");
    const auth = app.store.db.prepare("SELECT method FROM authorizations ORDER BY approved_at DESC LIMIT 1").get() as { method: string };
    expect(auth.method).toBe("local:touchid");
  });
});
