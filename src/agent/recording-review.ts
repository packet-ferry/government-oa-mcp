import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { App } from "../app.js";
import type { AccessContext } from "../security/context.js";
import { PROJECT_ROOT } from "../core/config.js";
import { OaError } from "../core/errors.js";
import { AntigravityReviewer } from "./antigravity.js";
import { ContentDraftSchema, validDate } from "./content-reviewer.js";

const recommendation = z.object({ recommended: z.boolean(), reason: z.string().min(1).max(500) });
const task = z.object({
  item: z.string().min(1).max(300),
  units: z.array(z.string().min(1).max(100)).max(8),
  deadline: z.string().nullable(),
  unitId: z.string().min(1),
  quote: z.string().min(1).max(500),
});
const resultSchema = z.object({
  tasks: z.array(task).max(30),
  taskReason: z.string().min(1).max(500),
  minutes: recommendation.extend({ draft: z.string().max(8000) }),
  knowledge: recommendation,
  publication: z.object({
    title: z.string().min(1).max(100),
    domains: z.array(z.string().min(1).max(50)).max(5),
    keywords: z.array(z.string().min(1).max(50)).max(10),
  }),
});

export function readRecording(app: App, id: string, ctx: AccessContext) {
  const version = app.content.readVersion(id, ctx);
  if (version.kind !== "audio" && version.kind !== "feishu-minutes")
    throw new OaError("INVALID_ARGUMENT", "请选择录音或妙记逐字稿");
  return version;
}

export async function analyzeRecording(app: App, id: string, ctx: AccessContext) {
  const version = readRecording(app, id, ctx);
  if (app.config.security.processing_mode !== "non_sensitive" ||
      (version.data_class !== "internal" && version.data_class !== "public"))
    throw new OaError("POLICY_DENIED", "此逐字稿不允许发送给 Antigravity");
  const input = JSON.stringify(version.chunks.map(c => ({ unitId: c.unit_id, text: c.raw_text })));
  if (input.length > app.config.llm.total_chars)
    throw new OaError("LIMIT_EXCEEDED", "逐字稿超过单次分析预算，请分段保存后分析");
  const skill = await readFile(path.join(PROJECT_ROOT, "skills", "recording-review", "SKILL.md"), "utf8");
  const reviewer = new AntigravityReviewer(app);
  const result = await reviewer.runScoped({ OA_MCP_KB_SCOPE: "1" }, [], input, skill,
    z.toJSONSchema(resultSchema, { target: "draft-7" }));
  const parsed = resultSchema.safeParse(result.structured_output);
  if (!parsed.success) throw new OaError("EXTRACTION_INCOMPLETE", "Antigravity 未返回有效分析");
  const tasks = parsed.data.tasks.filter(t => version.chunks.some(
    c => c.unit_id === t.unitId && String(c.raw_text).includes(t.quote),
  )).map(t => ({
    ...t,
    deadline: t.deadline && validDate(t.deadline) ? t.deadline : null,
  }));
  return { ...parsed.data, tasks, omittedTasks: parsed.data.tasks.length - tasks.length };
}

export function stageRecordingTasks(app: App, id: string, input: unknown, ctx: AccessContext) {
  const version = readRecording(app, id, ctx);
  const parsed = z.array(task).min(1).max(30).safeParse(input);
  if (!parsed.success) throw new OaError("INVALID_ARGUMENT", "请选择有效的督办建议");
  const tasks = parsed.data.map((t, index) => {
    if (!version.chunks.some(c => c.unit_id === t.unitId && String(c.raw_text).includes(t.quote)))
      throw new OaError("EXTRACTION_INCOMPLETE", "督办依据与逐字稿不匹配");
    return { ...t, key: String(index + 1), uncertain: true };
  });
  return ContentDraftSchema.parse({ summary: "录音督办草稿", tasks, meetings: [], needsHumanCheck: [] });
}
