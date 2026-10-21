// 端到端离线验收：真实 Chromium（CDP）+ 模拟 OA + 完整 App。真实 OA 不参与。
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import { defaultConfig, type Config } from "../../src/core/config.js";
import { buildOfd, generatedFile } from "../fixtures/build.js";
import { TestChrome } from "../sim/chrome.js";
import { OaSim, oaNow, simLog, type SimDoc } from "../sim/oa-sim.js";

let chrome: TestChrome;
let sim: OaSim;
let app: App;
let config: Config;

function doc(id: string, title: string, over: Partial<SimDoc> = {}): SimDoc {
  return {
    requestid: id,
    title,
    sender: "测试市人民政府办公室",
    docNumber: `测政办发〔2026〕${id.slice(-2)}号`,
    receivedAt: `2026-10-${String(1 + (Number(id) % 28)).padStart(2, "0")} 09:00`,
    node: "分管领导批示",
    proposed: "建议请物业服务中心阅办。",
    attachments: [],
    actionable: true,
    logs: [simLog("900", "办公室", "呈局领导阅示。")],
    ...over,
  };
}

function makeConfig(dataDir: string): Config {
  const c = defaultConfig();
  c.data_dir = dataDir;
  c.cdp.endpoint = chrome.endpoint;
  c.oa.base_url = sim.base;
  c.oa.allowed_hosts = [new URL(sim.base).host];
  c.oa.navigation_timeout_ms = 10_000;
  c.lease.wait_ms = 3_000;
  c.submission.confirm_method = "test-auto-approve";
  c.submission.review_open_browser = false;
  c.submission.verify_timeout_ms = 6_000;
  c.submission.not_submitted_min_age_ms = 0;
  c.submission.post_click_observe_ms = 2_500;
  c.submission.auto_submit_after_approval = false; // 多数用例显式调用 submit_opinion；自动提交单独测试
  return c;
}

beforeAll(async () => {
  process.env.OA_MCP_ALLOW_TEST_CONFIRM = "1";
  chrome = new TestChrome();
  await chrome.start();
  sim = new OaSim();
  await sim.start();
  config = makeConfig(mkdtempSync(path.join(os.tmpdir(), "oa-int-")));
  app = new App({ config });
});

afterAll(async () => {
  await app?.close();
  await sim?.stop();
  await chrome?.stop();
});

beforeEach(() => {
  sim.docs.clear();
  sim.approveCalls.clear();
  sim.loggedIn = true;
  sim.user = { id: "1001", name: "测试副局长" };
  sim.listApiBroken = false;
  sim.viewerPages.clear();
  sim.readerFixedHeight = false;
  sim.viewerKind.clear();
});

/** 走审核页的真实 HTTP 流程（一次性链接 → Cookie → POST + Origin + CSRF）。测试确认方式代替 Touch ID。 */
async function approveViaReviewPage(previewId: string, pick?: (opIds: string[]) => string[]): Promise<Response> {
  const { url } = await app.requestApproval(previewId);
  const r1 = await fetch(url, { redirect: "manual" });
  const cookie = (r1.headers.get("set-cookie") ?? "").split(";")[0]!;
  const origin = new URL(url).origin;
  const page = await (await fetch(`${origin}/r/${encodeURIComponent(previewId)}`, { headers: { cookie } })).text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
  const ops = [...page.matchAll(/name="op" value="([^"]+)"/g)].map((m) => m[1]!);
  const body = new URLSearchParams({ csrf });
  for (const o of pick ? pick(ops) : ops) body.append("op", o);
  return fetch(`${origin}/r/${encodeURIComponent(previewId)}/approve`, { method: "POST", headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, body });
}

describe("身份与读取", () => {
  it("两件同名公文按 request ID 准确读取，同名附件不串件", async () => {
    sim.add(doc("26218801", "工作提示函", { attachments: [{ fileid: "701", name: "附件1.ofd", data: buildOfd({ pages: 1, keywordPage: 1, keyword: "房管所" }) }] }));
    sim.add(doc("26218802", "工作提示函", { sender: "测试市应急管理局", attachments: [{ fileid: "702", name: "附件1.ofd", data: buildOfd({ pages: 1, keywordPage: 1, keyword: "村镇办" }) }] }));
    const a = await app.readDocument({ request_id: "26218801" });
    const b = await app.readDocument({ request_id: "26218802" });
    expect(a.request_id).toBe("26218801");
    expect(a.fields["sender"]!.value).toBe("测试市人民政府办公室");
    expect(b.fields["sender"]!.value).toBe("测试市应急管理局");
    expect(a.attachments[0]!.attachment_id).toBe("26218801:file:701");
    expect(b.attachments[0]!.attachment_id).toBe("26218802:file:702");
    const ra = await app.readAttachment({ request_id: "26218801", attachment_id: a.attachments[0]!.attachment_id });
    const rb = await app.readAttachment({ request_id: "26218802", attachment_id: b.attachments[0]!.attachment_id });
    expect(ra.text).toContain("房管所");
    expect(rb.text).toContain("村镇办");
    expect(ra.sha256).not.toBe(rb.sha256);
    // 用别的公文 ID 读附件被拒绝
    await expect(app.readAttachment({ request_id: "26218801", attachment_id: b.attachments[0]!.attachment_id })).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });
  });

  it("不存在/无权限的公文报告 DOCUMENT_NOT_FOUND 或未就绪，不返回其他公文内容", async () => {
    sim.add(doc("26000001", "存在的公文"));
    await expect(app.readDocument({ request_id: "26000999" })).rejects.toMatchObject({ code: expect.stringMatching(/DOCUMENT_NOT_FOUND|PAGE_UNRESPONSIVE/) });
  });

  it("附件第二次读取复用原文件与提取缓存", async () => {
    sim.add(doc("26300001", "缓存测试", { attachments: [{ fileid: "801", name: "扫描件.pdf", data: generatedFile("scan.pdf") }] }));
    const d = await app.readDocument({ request_id: "26300001" });
    const id = d.attachments[0]!.attachment_id;
    const first = await app.readAttachment({ request_id: "26300001", attachment_id: id });
    const second = await app.readAttachment({ request_id: "26300001", attachment_id: id });
    expect(first.cache_hit).toBe(false);
    expect(second.cache_hit).toBe(true);
    expect(second.source_reuse).toBe(true);
    expect(sim.downloads.get("801")).toBe(1);
    const ev = await app.pageEvidence({ request_id: "26300001", attachment_id: id, unit_id: "p1" });
    expect(ev.png.subarray(1, 4).toString()).toBe("PNG");
  });

  it("下载到 HTML 登录页或 404 时报错，不产生提取结果", async () => {
    sim.add(doc("26400001", "下载失败", { attachments: [{ fileid: "901", name: "a.pdf", data: Buffer.alloc(0), mode: "html_login" }, { fileid: "902", name: "b.pdf", data: Buffer.alloc(0), mode: "404" }] }));
    const d = await app.readDocument({ request_id: "26400001" });
    await expect(app.readAttachment({ request_id: "26400001", attachment_id: d.attachments[0]!.attachment_id })).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });
    await expect(app.readAttachment({ request_id: "26400001", attachment_id: d.attachments[1]!.attachment_id })).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });
  });

  it("登录失效时读取报告 LOGIN_REQUIRED", async () => {
    sim.add(doc("26500001", "登录测试"));
    sim.loggedIn = false;
    await expect(app.readDocument({ request_id: "26500001" })).rejects.toMatchObject({ code: "LOGIN_REQUIRED" });
    const h = await app.checkConnection();
    expect(h.overall).toBe("degraded");
  });
});

describe("查看器截图兜底", () => {
  const vp = (n: number) => Array.from({ length: n }, (_, i) => `第${i + 1}页 查看器正文\\n请房管所负责公房安全巡查`);

  it("OFD 缺页：自动用查看器截图补齐缺失页，其余页保留文字层", async () => {
    sim.viewerPages.set("1101", vp(4));
    sim.add(doc("27100001", "缺页兜底", { attachments: [{ fileid: "1101", name: "缺页.ofd", data: buildOfd({ pages: 4, missingPage: 3 }) }] }));
    const d = await app.readDocument({ request_id: "27100001" });
    const r = await app.readAttachment({ request_id: "27100001", attachment_id: d.attachments[0]!.attachment_id, mode: "content", max_chars: 20000 });
    expect(r.viewer_used).toBe(true);
    expect(r.completeness).toBe("complete");
    expect(r.unit_status_counts).toMatchObject({ text_layer: 3, ocr: 1 });
    expect(r.text.replace(/\s/g, "")).toContain("第3页查看器正文");
    expect(r.text).toContain("第2页标题");
    const ev = await app.pageEvidence({ request_id: "27100001", attachment_id: d.attachments[0]!.attachment_id, unit_id: "p3" });
    expect(ev.png.subarray(1, 4).toString()).toBe("PNG");
    // 第二次读取命中缓存，不再截图
    const again = await app.readAttachment({ request_id: "27100001", attachment_id: d.attachments[0]!.attachment_id, mode: "content" });
    expect(again.cache_hit).toBe(true);
  });

  it("原文件无法本地解析（未知格式）：结果全部来自查看器", async () => {
    sim.viewerPages.set("1102", vp(2));
    sim.add(doc("27100002", "未知格式", { attachments: [{ fileid: "1102", name: "旧格式.wps", data: Buffer.from([0x00, 0x01, 0x02, 0x03, 0xfe, 0xff, 0x00, 0x10]) }] }));
    const d = await app.readDocument({ request_id: "27100002" });
    const r = await app.readAttachment({ request_id: "27100002", attachment_id: d.attachments[0]!.attachment_id, mode: "content" });
    expect(r.extractor).toContain("viewer");
    expect(r.expected_pages).toBe(2);
    expect(r.completeness).toBe("complete");
    expect(r.text.replace(/\s/g, "")).toContain("第2页查看器正文");
  });

  it("WPS 预览：直接读取 SVG 文字层（表格列保留），截图作为页图证据", async () => {
    sim.viewerPages.set("1104", ["序号\t任务\t责任单位\n1\t公房安全巡查\t房管所", "第二页 附则"]);
    sim.viewerKind.set("1104", "wps");
    sim.add(doc("27100004", "WPS文档", { attachments: [{ fileid: "1104", name: "通知.wps", data: Buffer.from([0x00, 0x01, 0x02, 0x03, 0xfe, 0xff, 0x00, 0x12]) }] }));
    const d = await app.readDocument({ request_id: "27100004" });
    const id = d.attachments[0]!.attachment_id;
    const r = await app.readAttachment({ request_id: "27100004", attachment_id: id, mode: "content" });
    expect(r.extractor).toContain("viewer:wps-weboffice");
    expect(r.unit_status_counts).toMatchObject({ text_layer: 2 });
    expect(r.completeness).toBe("complete");
    expect(r.text).toContain("序号 | 任务 | 责任单位");
    expect(r.text).toContain("1 | 公房安全巡查 | 房管所");
    const ev = await app.pageEvidence({ request_id: "27100004", attachment_id: id, unit_id: "p2" });
    expect(ev.png.subarray(1, 4).toString()).toBe("PNG");
    const again = await app.readAttachment({ request_id: "27100004", attachment_id: id, mode: "content" });
    expect(again.cache_hit).toBe(true);
  });

  it("OFD 文字页的页图证据：本地不渲染时到查看器截取该页并缓存；页数不一致时拒绝", async () => {
    sim.viewerPages.set("1105", vp(3));
    sim.add(doc("27100005", "文字页证据", { attachments: [{ fileid: "1105", name: "正文.ofd", data: buildOfd({ pages: 3 }) }] }));
    const d = await app.readDocument({ request_id: "27100005" });
    const id = d.attachments[0]!.attachment_id;
    const r = await app.readAttachment({ request_id: "27100005", attachment_id: id, mode: "content" });
    expect(r.viewer_used).toBe(false);
    const ev = await app.pageEvidence({ request_id: "27100005", attachment_id: id, unit_id: "p2" });
    expect(ev.png.subarray(1, 4).toString()).toBe("PNG");
    expect(ev.meta.source).toBe("viewer");
    sim.viewerPages.delete("1105"); // 第二次应命中本地缓存，不再访问查看器
    const again = await app.pageEvidence({ request_id: "27100005", attachment_id: id, unit_id: "p2" });
    expect(again.meta.source).toBe("viewer");
    // 查看器页数与文件不一致
    sim.viewerPages.set("1106", vp(5));
    sim.add(doc("27100006", "页数不一致", { attachments: [{ fileid: "1106", name: "正文.ofd", data: buildOfd({ pages: 3 }) }] }));
    const d2 = await app.readDocument({ request_id: "27100006" });
    await app.readAttachment({ request_id: "27100006", attachment_id: d2.attachments[0]!.attachment_id, mode: "content" });
    await expect(app.pageEvidence({ request_id: "27100006", attachment_id: d2.attachments[0]!.attachment_id, unit_id: "p1" })).rejects.toThrow(/不一致/);
  });

  it("显示区域容不下整页：拒绝截半页，该页记 failed 并说明原因", async () => {
    sim.viewerPages.set("1103", vp(2));
    sim.readerFixedHeight = true;
    sim.add(doc("27100003", "半页风险", { attachments: [{ fileid: "1103", name: "x.bin", data: Buffer.from([0x00, 0x01, 0x02, 0x03, 0xfe, 0xff, 0x00, 0x11]) }] }));
    const d = await app.readDocument({ request_id: "27100003" });
    const r = await app.readAttachment({ request_id: "27100003", attachment_id: d.attachments[0]!.attachment_id, mode: "content" });
    expect(r.completeness).toBe("failed");
    expect(r.completeness_reasons.join("")).toContain("未能完整显示");
  });
});

describe("待办列表", () => {
  it("超过 30 件：接口给出准确总数，limit/skip/分页正确，skip 只做记录", async () => {
    for (let i = 0; i < 35; i++) sim.add(doc(String(26600000 + i), `待办${i}`));
    const newest = [...sim.docs.values()].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.requestid.localeCompare(a.requestid))[0]!.requestid;
    const r1 = await app.listPending({ limit: 10, skip_request_ids: [newest] });
    expect(r1.scope).toBe("pending_list_api");
    expect(r1.portal_total).toBe(35);
    expect(r1.read_count).toBe(10);
    expect(r1.items.map((x) => x.request_id)).not.toContain(newest);
    expect(r1.skipped[0]).toMatchObject({ request_id: newest, present_in_list: true });
    expect(r1.has_more).toBe(true);
    expect(r1.sort_evidence).toContain("非递增");
    expect(r1.items[0]!.sender).toBe("测试市人民政府办公室");
    const r2 = await app.listPending({ limit: 10, cursor: r1.next_cursor! });
    const r3 = await app.listPending({ limit: 10, cursor: r2.next_cursor! });
    const r4 = await app.listPending({ limit: 10, cursor: r3.next_cursor! });
    const all = [...r1.items, ...r2.items, ...r3.items, ...r4.items].map((x) => x.request_id);
    expect(new Set(all).size).toBe(34);
    expect(r4.read_count).toBe(4);
    expect(r4.has_more).toBe(false);
  });

  it("不足一页时 has_more=false", async () => {
    for (let i = 0; i < 3; i++) sim.add(doc(String(26700000 + i), `少量${i}`));
    const r = await app.listPending({ limit: 10 });
    expect(r.read_count).toBe(3);
    expect(r.portal_total).toBe(3);
    expect(r.has_more).toBe(false);
  });

  it("列表接口不可用时回退到门户小部件，并明确说明不是完整列表", async () => {
    for (let i = 0; i < 35; i++) sim.add(doc(String(26750000 + i), `回退${i}`));
    sim.listApiBroken = true;
    const r = await app.listPending({ limit: 10 });
    expect(r.scope).toBe("portal_widget");
    expect(r.visible_count).toBe(30);
    expect(r.portal_total).toBe(35);
    expect(r.warnings.join("")).toContain("不是完整待办列表");
  });
});

describe("页面所有权", () => {
  it("cleanup 只关闭服务自有页，不触碰用户页面", async () => {
    sim.add(doc("26800001", "页面测试"));
    const b = await chromium.connectOverCDP(chrome.endpoint);
    const userPage = await b.contexts()[0]!.newPage();
    await userPage.goto(`${sim.base}/wui/index.html`);
    await app.readDocument({ request_id: "26800001" });
    const before = b.contexts()[0]!.pages().length;
    const r = await app.closeOwnedPages();
    expect(r.closed.length).toBeGreaterThan(0);
    const after = b.contexts()[0]!.pages();
    expect(after).toContain(userPage);
    expect(after.length).toBeLessThan(before);
    await userPage.close();
    await b.close();
  });
});

describe("提交", () => {
  const OPINION = "同意拟办意见。请物业服务中心于10月31日前完成检查并报送台账。";

  it("未经审核页批准（模型自称已确认）不能提交", async () => {
    sim.add(doc("26900001", "提交测试1"));
    const p = await app.prepareSubmission([{ request_id: "26900001", opinion: OPINION, action: "approve" }]);
    expect(p.items).toHaveLength(1);
    await expect(app.submitOpinion(p.preview_id)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect(sim.approveCalls.get("26900001")).toBeUndefined();
  });

  it("批准后串行提交成功、只点击一次；授权不可重放；已成功的件不能重新准备", async () => {
    sim.add(doc("26900002", "提交测试2"));
    sim.add(doc("26900003", "提交测试3"));
    const p = await app.prepareSubmission([
      { request_id: "26900002", opinion: OPINION, action: "approve" },
      { request_id: "26900003", opinion: "已阅。", action: "approve" },
    ]);
    const res = await approveViaReviewPage(p.preview_id);
    expect(res.status).toBe(200);
    const r = await app.submitOpinion(p.preview_id);
    expect(r.results.map((x) => x.status)).toEqual(["succeeded", "succeeded"]);
    expect(sim.approveCalls.get("26900002")).toBe(1);
    expect(sim.docs.get("26900002")!.logs.at(-1)!.opinion).toBe(OPINION);
    await expect(app.submitOpinion(p.preview_id)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    const again = await app.prepareSubmission([{ request_id: "26900002", opinion: OPINION, action: "approve" }]);
    expect(again.rejected[0]!.reason).toContain("succeeded");
    expect(sim.approveCalls.get("26900002")).toBe(1);
  });

  it("只提交审核页勾选的件", async () => {
    sim.add(doc("26900004", "勾选A"));
    sim.add(doc("26900005", "勾选B"));
    const p = await app.prepareSubmission([
      { request_id: "26900004", opinion: "已阅。", action: "approve" },
      { request_id: "26900005", opinion: "已阅。", action: "approve" },
    ]);
    await approveViaReviewPage(p.preview_id, (ops) => ops.slice(1));
    const r = await app.submitOpinion(p.preview_id);
    expect(r.results.map((x) => x.request_id)).toEqual(["26900005"]);
    expect(sim.approveCalls.get("26900004")).toBeUndefined();
  });

  it("批准后公文内容变化或账号变化：拒绝提交且不点击", async () => {
    sim.add(doc("26900006", "版本变化"));
    sim.add(doc("26900007", "账号变化"));
    const p1 = await app.prepareSubmission([{ request_id: "26900006", opinion: OPINION, action: "approve" }]);
    await approveViaReviewPage(p1.preview_id);
    sim.docs.get("26900006")!.logs.push(simLog("777", "其他领导", "请抓紧办理。", "2026-10-14 10:00:00"));
    const r1 = await app.submitOpinion(p1.preview_id);
    expect(r1.results[0]!.status).toBe("failed");
    expect(r1.results[0]!.reason).toContain("内容版本");
    const p2 = await app.prepareSubmission([{ request_id: "26900007", opinion: OPINION, action: "approve" }]);
    await approveViaReviewPage(p2.preview_id);
    sim.user = { id: "2002", name: "别人" };
    const r2 = await app.submitOpinion(p2.preview_id);
    expect(r2.results[0]!.status).toBe("failed");
    expect(r2.results[0]!.reason).toContain("账号");
    expect(sim.approveCalls.get("26900006")).toBeUndefined();
    expect(sim.approveCalls.get("26900007")).toBeUndefined();
  });

  it("响应丢失：页面不关闭、请求挂起，仍按流程记录核验为成功，只点击一次", async () => {
    sim.add(doc("26900008", "响应丢失", { approveMode: "drop_response" }));
    const p = await app.prepareSubmission([{ request_id: "26900008", opinion: OPINION, action: "approve" }]);
    await approveViaReviewPage(p.preview_id);
    const r = await app.submitOpinion(p.preview_id);
    expect(r.results[0]!.status).toBe("succeeded");
    expect(sim.approveCalls.get("26900008")).toBe(1);
  });

  it("OA 拒绝：结果先记 unknown，不自动重试；核验后转 failed 才允许重新准备", async () => {
    sim.add(doc("26900009", "OA拒绝", { approveMode: "reject" }));
    const p = await app.prepareSubmission([{ request_id: "26900009", opinion: OPINION, action: "approve" }]);
    await approveViaReviewPage(p.preview_id);
    const r = await app.submitOpinion(p.preview_id);
    expect(r.results[0]!.status).toBe("unknown");
    const blocked = await app.prepareSubmission([{ request_id: "26900009", opinion: OPINION, action: "approve" }]);
    expect(blocked.rejected[0]!.code).toBe("SUBMISSION_UNKNOWN");
    const s = await app.submissionStatus({ preview_id: p.preview_id });
    expect(s.operations[0]!.status).toBe("failed");
    expect(sim.approveCalls.get("26900009")).toBe(1);
  });

  it("延迟落库：在核验窗口内确认成功", async () => {
    sim.add(doc("26900010", "延迟落库", { approveMode: "delay_commit" }));
    const p = await app.prepareSubmission([{ request_id: "26900010", opinion: OPINION, action: "approve" }]);
    await approveViaReviewPage(p.preview_id);
    const r = await app.submitOpinion(p.preview_id);
    expect(r.results[0]!.status).toBe("succeeded");
    expect(sim.approveCalls.get("26900010")).toBe(1);
  });

  it("服务中途崩溃（submitting 遗留）：重启后转 unknown，不会重新点击；核验得到真实结果", async () => {
    sim.add(doc("26900011", "崩溃恢复"));
    const p = await app.prepareSubmission([{ request_id: "26900011", opinion: OPINION, action: "approve" }]);
    await approveViaReviewPage(p.preview_id);
    // 模拟：另一个已退出的进程把它置为 submitting 后崩溃，而 OA 实际已落库
    const opId = p.items[0]!.operation_id;
    app.store.db.prepare("UPDATE operations SET status='submitting', owner_pid=?, submit_started_at=? WHERE operation_id=?").run(999_999, Date.now(), opId);
    sim.docs.get("26900011")!.logs.push({ userid: sim.user.id, user: sim.user.name, opinion: OPINION, ...oaNow() });
    sim.docs.get("26900011")!.actionable = false;
    const app2 = new App({ config });
    expect(app2.submissions.op(opId)!.status).toBe("unknown");
    const again = await app2.submitOpinion(p.preview_id);
    expect(again.results[0]!.status).toBe("unknown"); // 跳过，不点击
    const s = await app2.submissionStatus({ operation_id: opId });
    expect(s.operations[0]!.status).toBe("succeeded");
    expect(sim.approveCalls.get("26900011")).toBeUndefined();
    await app2.session.disconnect();
  });

  it("点击后弹出“确定要提交吗？”原生确认框：自动确认并成功（Playwright 默认会取消，必须显式处理）", async () => {
    sim.add(doc("26900013", "原生确认", { clickUi: "native_confirm" }));
    const p = await app.prepareSubmission([{ request_id: "26900013", opinion: OPINION, action: "approve" }]);
    await approveViaReviewPage(p.preview_id);
    const r = await app.submitOpinion(p.preview_id);
    expect(r.results[0]!.status).toBe("succeeded");
    expect(sim.approveCalls.get("26900013")).toBe(1);
    const ev = app.submissions.op(p.items[0]!.operation_id)!.evidence_json!;
    expect(ev).toContain("确定要提交吗");
  });

  it("确认框内容不是提交类（如退回）：取消且不提交，记录对话框文字", async () => {
    sim.add(doc("26900014", "其他确认", { clickUi: "native_confirm_other" }));
    const p = await app.prepareSubmission([{ request_id: "26900014", opinion: OPINION, action: "approve" }]);
    await approveViaReviewPage(p.preview_id);
    const r = await app.submitOpinion(p.preview_id);
    expect(r.results[0]!.status).toBe("unknown");
    expect(r.results[0]!.reason).toContain("已取消");
    expect(sim.approveCalls.get("26900014")).toBeUndefined();
  });

  it("页内弹窗（选择下一节点等）：服务不代为操作，保留页面给人工，结果 unknown 且不重复点击", async () => {
    sim.add(doc("26900015", "页内弹窗", { clickUi: "modal" }));
    const p = await app.prepareSubmission([{ request_id: "26900015", opinion: OPINION, action: "approve" }]);
    await approveViaReviewPage(p.preview_id);
    const r = await app.submitOpinion(p.preview_id);
    expect(r.results[0]!.status).toBe("unknown");
    expect(r.results[0]!.reason).toContain("请选择下一节点操作者");
    const b = await chromium.connectOverCDP(chrome.endpoint);
    const kept = b.contexts()[0]!.pages().some((pg) => pg.url().includes("requestid=26900015"));
    await b.close();
    expect(kept).toBe(true);
    const owned = app.session.ownedTargets().find((t) => t.request_id === "26900015" && t.purpose === "document");
    expect(owned?.dirty).toBe(1);
  });

  it("提交成功提示框 + 页面跳转（脚本无法关闭标签页）：判定成功并由服务关闭自有页", async () => {
    sim.add(doc("26900016", "成功提示", { clickUi: "success_modal" }));
    const p = await app.prepareSubmission([{ request_id: "26900016", opinion: OPINION, action: "approve" }]);
    await approveViaReviewPage(p.preview_id);
    const r = await app.submitOpinion(p.preview_id);
    expect(r.results[0]!.status).toBe("succeeded");
    expect(sim.approveCalls.get("26900016")).toBe(1);
    expect(app.session.ownedTargets().filter((t) => t.request_id === "26900016")).toEqual([]);
    const b = await chromium.connectOverCDP(chrome.endpoint);
    const left = b.contexts()[0]!.pages().filter((pg) => /requestid=26900016|requestId=26900016/i.test(pg.url()));
    await b.close();
    expect(left).toEqual([]);
  });

  it("审核页认证通过后自动提交：无需再调用 submit_opinion，结果页显示状态；之后再调用不会重复点击", async () => {
    sim.add(doc("26900017", "自动提交"));
    config.submission.auto_submit_after_approval = true;
    try {
      const p = await app.prepareSubmission([{ request_id: "26900017", opinion: OPINION, action: "approve" }]);
      const { url } = await app.requestApproval(p.preview_id);
      const origin = new URL(url).origin;
      const r1 = await fetch(url, { redirect: "manual" });
      const cookie = (r1.headers.get("set-cookie") ?? "").split(";")[0]!;
      const page = await (await fetch(`${origin}/r/${p.preview_id}`, { headers: { cookie } })).text();
      const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
      const body = new URLSearchParams({ csrf, op: p.items[0]!.operation_id });
      const res = await fetch(`${origin}/r/${p.preview_id}/approve`, { method: "POST", redirect: "manual", headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, body });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toContain("/status");
      let html = "";
      for (let i = 0; i < 60; i++) {
        html = await (await fetch(`${origin}/r/${p.preview_id}/status`, { headers: { cookie } })).text();
        if (html.includes("已提交并核验")) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(html).toContain("已提交并核验");
      expect(app.submissions.op(p.items[0]!.operation_id)!.status).toBe("succeeded");
      await expect(app.submitOpinion(p.preview_id)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
      expect(sim.approveCalls.get("26900017")).toBe(1);
    } finally {
      config.submission.auto_submit_after_approval = false;
    }
  });

  it("办理节点的按钮叫“提交”（与“批准”同为同意流转）：可办理并提交成功，不碰转办等其他按钮", async () => {
    sim.add(doc("26900018", "办理节点", { approveLabel: "提交" }));
    const d = await app.readDocument({ request_id: "26900018" });
    expect(d.actionable).toBe(true);
    const p = await app.prepareSubmission([{ request_id: "26900018", opinion: "已阅。", action: "approve" }]);
    await approveViaReviewPage(p.preview_id);
    const r = await app.submitOpinion(p.preview_id);
    expect(r.results[0]!.status).toBe("succeeded");
    expect(sim.approveCalls.get("26900018")).toBe(1);
    expect(sim.wrongButtonClicks).toBe(0);
  });

  it("审核页：GET 不能批准；缺 Origin、错 CSRF、重复使用一次性链接均被拒绝", async () => {
    sim.add(doc("26900012", "审核页安全"));
    const p = await app.prepareSubmission([{ request_id: "26900012", opinion: OPINION, action: "approve" }]);
    const { url } = await app.requestApproval(p.preview_id);
    const origin = new URL(url).origin;
    const r1 = await fetch(url, { redirect: "manual" });
    const cookie = (r1.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect((await fetch(url, { redirect: "manual" })).status).toBe(403); // 链接已用
    expect((await fetch(`${origin}/r/${p.preview_id}/approve`, { headers: { cookie } })).status).toBe(405);
    const body = new URLSearchParams({ csrf: "wrong", op: p.items[0]!.operation_id });
    expect((await fetch(`${origin}/r/${p.preview_id}/approve`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body })).status).toBe(403);
    expect((await fetch(`${origin}/r/${p.preview_id}/approve`, { method: "POST", headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, body })).status).toBe(403);
    expect(app.submissions.op(p.items[0]!.operation_id)!.status).toBe("prepared");
  });

  it("测试确认方式在非本机 OA 地址下被禁止", async () => {
    const c = { ...config, oa: { ...config.oa, base_url: "http://172.28.49.236:8089" } };
    const { ReviewServer } = await import("../../src/review/server.js");
    const rs = new ReviewServer(c, app.submissions, app.helper);
    const r = await (rs as unknown as { humanConfirm(s: string): Promise<{ ok: boolean }> }).humanConfirm("x");
    expect(r.ok).toBe(false);
  });
});
