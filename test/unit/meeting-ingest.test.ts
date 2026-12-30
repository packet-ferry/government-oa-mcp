import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import { defaultConfig } from "../../src/core/config.js";
import { buildMeetingRecordPayload } from "../../src/web/ingest-routes.js";
import { WebServer } from "../../src/web/server.js";
import { Workbench } from "../../src/web/workbench.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  delete process.env.MEETING_INGEST_TOKEN;
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function createApp() {
  const cfg = defaultConfig();
  cfg.data_dir = mkdtempSync(path.join(os.tmpdir(), "oa-meeting-ingest-"));
  cfg.cloud.enabled = true;
  cfg.cloud.publish_dir = path.join(cfg.data_dir, "publish");
  cfg.web.allowed_logins = ["tester@example.com"];
  cleanups.push(() => rmSync(cfg.data_dir, { recursive: true, force: true }));
  const app = new App({ config: cfg });
  cleanups.push(() => app.close());
  return app;
}

describe("外部录音 App 会议入库接口 (/api/v1/ingest/*)", () => {
  it("buildMeetingRecordPayload 结构化拼装纪要、议题、待办、批注与逐字稿并过滤敏感线索", () => {
    const payload = buildMeetingRecordPayload({
      recording_id: "rec_20261230_01",
      title: "老旧小区加装电梯推进会",
      recorded_at: "2026-12-30 14:30",
      duration_seconds: 2710,
      domains: ["老旧小区改造"],
      speakers: ["张局长", "李主任"],
      keywords: ["加装电梯"],
      conclusions: ["明确 2027 年首批申报小区清单在 1 月 15 日前汇总。"],
      topics: [{ title: "资金奖补口径", summary: "沿用自治区现行补贴标准。", start_ms: 120_000, end_ms: 480_000 }],
      action_items: [{ task: "摸排老旧小区意愿清单", owner: "房管所", due: "2027-01-15", done: false }],
      annotations: [{ text: "重点核查一楼住户同意比例", time_label: "05:20", kind: "重点" }],
      transcript: "张局长：今天我们研究加装电梯工作，内网地址 10.1.2.3 不应泄露。",
      source_app: "深核录音",
    });
    expect(payload.collection).toBe("会议与录音记录");
    expect(payload.text).toContain("录音编号：rec_20261230_01");
    expect(payload.text).toContain("发言人：张局长、李主任");
    expect(payload.text).toContain("【核心结论】");
    expect(payload.text).toContain("【议题与要点】");
    expect(payload.text).toContain("（02:00-08:00）");
    expect(payload.text).toContain("【议定待办】");
    expect(payload.text).toContain("【重点批注】");
    expect(payload.text).toContain("【整理后逐字稿】");
    expect(payload.text).not.toContain("10.1.2.3");
  });

  it("校验 Bearer Token、幂等入队到「会议与录音记录」并支持查询同步状态", async () => {
    process.env.MEETING_INGEST_TOKEN = "ingest-secret-123456";
    const app = createApp();
    const wb = new Workbench(app);
    const server = new WebServer(app, wb);
    const port = await server.start(0);
    cleanups.push(() => server.stop());
    const localToken = readFileSync(path.join(app.config.data_dir, "secrets", "local-token"), "utf8").trim();
    const base = `http://127.0.0.1:${port}`;

    // 无效 Bearer Token 被拒绝
    const badRes = await fetch(`${base}/api/v1/ingest/status`, {
      headers: { "X-OA-Local-Token": localToken, Authorization: "Bearer wrong" },
    });
    expect(badRes.status).toBe(401);

    const authHeaders = {
      "X-OA-Local-Token": localToken,
      Authorization: "Bearer ingest-secret-123456",
      "Content-Type": "application/json",
    };

    const stRes = await fetch(`${base}/api/v1/ingest/status`, { headers: authHeaders });
    expect(stRes.status).toBe(200);
    const st = (await stRes.json()) as { ok: boolean; cloud_enabled: boolean; collection: string };
    expect(st.ok).toBe(true);
    expect(st.cloud_enabled).toBe(true);
    expect(st.collection).toBe("会议与录音记录");

    const body = JSON.stringify({
      recording_id: "rec_001",
      title: "安全生产专题会",
      recorded_at: "2026-12-30",
      conclusions: ["元旦前完成燃气和施工工地全覆盖排查。"],
      action_items: [{ task: "汇总隐患台账", owner: "质安站", due: "2026-12-31" }],
    });

    const p1 = await fetch(`${base}/api/v1/ingest/meeting`, { method: "POST", headers: authHeaders, body });
    expect(p1.status).toBe(200);
    const d1 = (await p1.json()) as { ok: boolean; job_id: string; status: string };
    expect(d1.ok).toBe(true);
    expect(d1.status).toBe("queued");

    // 幂等重发返回同一 job_id
    const p2 = await fetch(`${base}/api/v1/ingest/meeting`, { method: "POST", headers: authHeaders, body });
    expect(p2.status).toBe(200);
    const d2 = (await p2.json()) as { job_id: string };
    expect(d2.job_id).toBe(d1.job_id);

    // 状态轮询接口返回任务详情
    const jRes = await fetch(`${base}/api/v1/ingest/jobs/${encodeURIComponent(d1.job_id)}`, { headers: authHeaders });
    expect(jRes.status).toBe(200);
    const jData = (await jRes.json()) as { ok: boolean; job_id: string; collection: string; status: string };
    expect(jData.ok).toBe(true);
    expect(jData.collection).toBe("会议与录音记录");
    expect(jData.status).toBe("queued");
  });
});
