// 外部录音 App（如深核）专属入库接口：
// 负责接收结构化会议纪要与清洗后逐字稿，入队写入 Google Docs「会议与录音记录」分卷并自动触发 NotebookLM 刷新。
import { timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { z } from "zod";
import { readSecret } from "../agent/llm.js";
import type { App } from "../app.js";
import type { ReleasePayload } from "../cloud/publish-store.js";
import { OaError } from "../core/errors.js";

export const MEETING_INGEST_BODY_LIMIT = 2 * 1024 * 1024;

const MeetingIngestSchema = z.object({
  recording_id: z.string().trim().min(1).max(160),
  title: z.string().trim().min(1).max(300),
  recorded_at: z.string().trim().max(100).optional(),
  duration_seconds: z.number().nonnegative().optional(),
  domains: z.array(z.string().trim().max(50)).max(20).default([]),
  speakers: z.array(z.string().trim().max(60)).max(50).default([]),
  keywords: z.array(z.string().trim().max(50)).max(30).default([]),
  conclusions: z.array(z.string().trim().max(2000)).max(50).default([]),
  topics: z
    .array(
      z.object({
        title: z.string().trim().max(300),
        summary: z.string().trim().max(8000),
        start_ms: z.number().nonnegative().optional(),
        end_ms: z.number().nonnegative().optional(),
      }),
    )
    .max(80)
    .default([]),
  action_items: z
    .array(
      z.object({
        task: z.string().trim().min(1).max(1000),
        owner: z.string().trim().max(100).nullable().optional(),
        due: z.string().trim().max(100).nullable().optional(),
        done: z.boolean().optional(),
      }),
    )
    .max(80)
    .default([]),
  annotations: z
    .array(
      z.object({
        text: z.string().trim().min(1).max(2000),
        time_label: z.string().trim().max(60).optional(),
        kind: z.string().trim().max(40).optional(),
      }),
    )
    .max(100)
    .default([]),
  transcript: z.string().max(800_000).optional(),
  source_app: z.string().trim().max(60).default("深核录音"),
});

export type MeetingIngestInput = z.infer<typeof MeetingIngestSchema>;

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function scrubSensitive(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/([?&](?:token|auth|session)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/\/Users\/[^\s"'）)\]]+/g, "[LOCAL_PATH]")
    .replace(/\b(?:10\.|192\.168\.)\d{1,3}\.\d{1,3}(?::\d+)?\b/g, "[INTERNAL_IP]");
}

function formatDuration(sec?: number): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return "";
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} 小时 ${m} 分钟`;
  if (m > 0) return `${m} 分 ${s} 秒`;
  return `${s} 秒`;
}

function formatMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function buildMeetingRecordPayload(input: MeetingIngestInput): ReleasePayload {
  const title = scrubSensitive(input.title).slice(0, 500);
  const time = scrubSensitive(input.recorded_at || new Date().toISOString().slice(0, 10)).slice(0, 100);
  const domains = input.domains.map((d) => scrubSensitive(d).slice(0, 50)).filter(Boolean).slice(0, 20);
  const speakers = [...new Set(input.speakers.map((s) => scrubSensitive(s).trim()).filter(Boolean))];
  const kwSet = new Set<string>(input.keywords.map((k) => scrubSensitive(k).slice(0, 50)).filter(Boolean));
  for (const sp of speakers.slice(0, 8)) kwSet.add(sp.slice(0, 50));
  const keywords = [...kwSet].slice(0, 30);

  const metaLines = [`录音编号：${scrubSensitive(input.recording_id)}`];
  const dur = formatDuration(input.duration_seconds);
  if (dur) metaLines.push(`录音时长：${dur}`);
  if (speakers.length) metaLines.push(`发言人：${speakers.join("、")}`);

  const sections: string[] = [metaLines.join("\n")];

  if (input.conclusions.length) {
    sections.push(
      `【核心结论】\n${input.conclusions.map((c, i) => `${i + 1}. ${scrubSensitive(c)}`).join("\n")}`,
    );
  }
  if (input.topics.length) {
    const topicBlocks = input.topics.map((t, i) => {
      const range = t.start_ms !== undefined ? `（${formatMs(t.start_ms)}${t.end_ms ? `-${formatMs(t.end_ms)}` : ""}）` : "";
      return `${i + 1}. ${scrubSensitive(t.title || "议题")}${range}\n${scrubSensitive(t.summary)}`;
    });
    sections.push(`【议题与要点】\n${topicBlocks.join("\n\n")}`);
  }
  if (input.action_items.length) {
    const lines = input.action_items.map((a, i) => {
      const meta = [a.owner ? `责任人：${a.owner}` : "", a.due ? `截止：${a.due}` : "", a.done ? "已完成" : ""]
        .filter(Boolean)
        .join("；");
      return `${i + 1}. ${scrubSensitive(a.task)}${meta ? `（${scrubSensitive(meta)}）` : ""}`;
    });
    sections.push(`【议定待办】\n${lines.join("\n")}`);
  }
  if (input.annotations.length) {
    const lines = input.annotations.map((an, i) => {
      const prefix = [an.time_label ? `[${an.time_label}]` : "", an.kind ? `(${an.kind})` : ""].filter(Boolean).join(" ");
      return `${i + 1}. ${prefix ? `${scrubSensitive(prefix)} ` : ""}${scrubSensitive(an.text)}`;
    });
    sections.push(`【重点批注】\n${lines.join("\n")}`);
  }
  const transcript = (input.transcript ?? "").trim();
  if (transcript) {
    sections.push(`【整理后逐字稿】\n${scrubSensitive(transcript)}`);
  }

  return {
    collection: "会议与录音记录",
    title,
    time,
    domains,
    source: scrubSensitive(input.source_app || "深核录音").slice(0, 500),
    keywords,
    text: sections.join("\n\n"),
  };
}

function expectedIngestToken(): string {
  return (process.env.MEETING_INGEST_TOKEN || readSecret("MEETING_INGEST_TOKEN") || "").trim();
}

function verifyBearer(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const expected = expectedIngestToken();
  if (!expected) {
    sendJson(res, 503, { error: { code: "CONFIG_INVALID", message: "服务端尚未配置 MEETING_INGEST_TOKEN，请先在工作台设置密钥" } });
    return false;
  }
  const auth = String(req.headers.authorization ?? "").trim();
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token || !safeEq(token, expected)) {
    sendJson(res, 401, { error: { code: "CLOUD_AUTH_REQUIRED", message: "同步密钥无效或缺失" } });
    return false;
  }
  return true;
}

function sendJson(res: http.ServerResponse, status: number, obj: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(obj));
}

export async function handleMeetingIngest(
  app: App,
  p: string,
  method: string,
  body: Record<string, unknown>,
  user: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<boolean> {
  if (!p.startsWith("/api/v1/ingest/")) return false;
  if (!verifyBearer(req, res)) return true;

  if (method === "GET" && p === "/api/v1/ingest/status") {
    const vols = app.publish
      ? (app.publish.volumes() as { collection: string }[]).filter((v) => v.collection === "会议与录音记录")
      : [];
    sendJson(res, 200, {
      ok: true,
      cloud_enabled: Boolean(app.publish),
      collection: "会议与录音记录",
      volumes_count: vols.length,
    });
    return true;
  }

  const jm = /^\/api\/v1\/ingest\/jobs\/([^/]+)$/.exec(p);
  if (method === "GET" && jm) {
    if (!app.publish) throw new OaError("CONFIG_INVALID", "Google Docs 云同步未启用");
    const job = app.publish.jobStatus(decodeURIComponent(jm[1]!));
    if (!job) throw new OaError("INVALID_ARGUMENT", "未找到对应同步任务");
    sendJson(res, 200, { ok: true, ...job });
    return true;
  }

  if (method === "POST" && p === "/api/v1/ingest/meeting") {
    if (!app.publish) throw new OaError("CONFIG_INVALID", "Google Docs 云同步未启用");
    const parsed = MeetingIngestSchema.safeParse(body);
    if (!parsed.success) {
      throw new OaError(
        "INVALID_ARGUMENT",
        `会议入库字段格式不正确：${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("；")}`,
      );
    }
    const input = parsed.data;
    if (
      !input.conclusions.length &&
      !input.topics.length &&
      !input.action_items.length &&
      !input.annotations.length &&
      !(input.transcript ?? "").trim()
    ) {
      throw new OaError("INVALID_ARGUMENT", "请至少提供会议纪要、议题、待办、批注或逐字稿中的一项内容");
    }
    const payload = buildMeetingRecordPayload(input);
    const job = app.publish.enqueueMeetingRecord(input.recording_id, payload) as { job_id: string; status: string };
    app.store.audit("meeting_ingest", {
      user,
      recording_id: input.recording_id,
      job_id: job.job_id,
      chars: payload.text.length,
      source_app: input.source_app,
    });
    sendJson(res, 200, {
      ok: true,
      job_id: job.job_id,
      status: job.status,
      collection: "会议与录音记录",
      chars: payload.text.length,
    });
    return true;
  }

  sendJson(res, 404, { error: { code: "INVALID_ARGUMENT", message: "未知接口" } });
  return true;
}
