// 批阅智能体：每件公文一个独立小循环。只暴露只读工具，且限定在当前这件公文内（附件 ID 必须属于该公文）；
// 没有任何提交、批准、登录工具，附件中的提示词注入无法越权。以 finish_card 产出结构化卡片。
import { z } from "zod";
import type { App } from "../app.js";
import { OaError, toErrorPayload } from "../core/errors.js";
import { log } from "../core/log.js";
import type { ChatMessage, LlmClient, ToolDef } from "./llm.js";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const optDate = z.string().regex(ISO_DATE).nullable().optional().catch(null);
const optText = (n: number) => z.string().max(n).nullable().optional().catch(null);

/** 归档草稿：分类、政策要素、督办事项、会议。只是草稿，用户确认并提交成功后才入库。 */
export const ArchiveSchema = z.object({
  handling: z.array(z.enum(["policy", "task", "meeting", "info"])).max(4).catch([]),
  domains: z.array(z.string().max(20)).max(5).catch([]),
  policy: z
    .object({
      doc_no: optText(80),
      issuer: optText(80),
      issued_date: optDate,
      effective_date: optDate,
      expiry_date: optDate,
      validity_quote: optText(300),
      supersedes: z.array(z.string().max(150)).max(10).catch([]),
      points: z.array(z.object({ text: z.string().max(300), source: z.string().max(200), location: z.string().max(100) })).max(8).catch([]),
    })
    .nullable()
    .optional()
    .catch(null),
  tasks: z
    .array(
      z.object({
        item: z.string().min(1).max(300),
        units: z.array(z.string().max(40)).max(8).catch([]),
        direction: z.enum(["down", "up"]).catch("down"),
        deadline: optDate,
        deadline_text: optText(100),
        quote: z.string().max(300).catch(""),
        source: z.string().max(200).catch(""),
        uncertain: z.boolean().catch(false),
      }),
    )
    .max(10)
    .catch([]),
  meeting: z
    .object({ date: optDate, time_text: optText(100), place: optText(150), requirements: optText(500) })
    .nullable()
    .optional()
    .catch(null),
  task_links: z
    .array(
      z.object({
        task_id: z.string().max(40),
        item: z.string().max(300).catch(""),
        action: z.enum(["progress", "done", "merge"]).catch("progress"),
        note: z.string().max(300).catch(""),
        new_deadline: optDate,
      }),
    )
    .max(5)
    .catch([]),
  entities: z
    .array(z.object({ name: z.string().min(2).max(60), type: z.enum(["project", "community", "company", "other"]).catch("other") }))
    .max(8)
    .catch([]),
  related: z
    .array(z.object({ doc_id: z.string().max(80), title: z.string().max(200), relation: z.enum(["related", "supplements", "conflicts", "supersedes"]).catch("related"), note: z.string().max(300).catch("") }))
    .max(8)
    .catch([]),
});
export type Archive = z.infer<typeof ArchiveSchema>;
export const EMPTY_ARCHIVE: Archive = { handling: [], domains: [], policy: null, tasks: [], meeting: null, task_links: [], entities: [], related: [] };

export const ARCHIVE_JSON = {
  type: "object",
  description: "归档草稿（分类与抽取）。日期一律 YYYY-MM-DD；原文没有或拿不准就留 null 并写入 needs_human_check，不得臆造。",
  properties: {
    handling: { type: "array", items: { type: "string", enum: ["policy", "task", "meeting", "info"] }, description: "处理方式，可多选：policy 政策/制度性文件（办法、规定、意见、标准等，需长期参照）；task 有需落实或报送的事项；meeting 会议/活动通知；info 信息通报类，阅知即可" },
    domains: { type: "array", items: { type: "string" }, description: "业务领域，从给定清单中选 1~3 个" },
    policy: {
      type: ["object", "null"],
      description: "仅 policy 类填写",
      properties: {
        doc_no: { type: ["string", "null"], description: "发文字号，如 灵政办发〔2026〕12号" },
        issuer: { type: ["string", "null"] },
        issued_date: { type: ["string", "null"] },
        effective_date: { type: ["string", "null"], description: "施行日期" },
        expiry_date: { type: ["string", "null"], description: "有效期截止日期" },
        validity_quote: { type: ["string", "null"], description: "关于施行/有效期/废止的原文" },
        supersedes: { type: "array", items: { type: "string" }, description: "本文件声明废止或替代的文件（文号或标题）" },
        points: { type: "array", items: { type: "object", properties: { text: { type: "string" }, source: { type: "string" }, location: { type: "string" } }, required: ["text", "source", "location"] }, description: "3~5 条要点，每条带出处" },
      },
    },
    tasks: {
      type: "array",
      description: "需要落实或报送的事项（仅与本局或分管单位相关的）",
      items: {
        type: "object",
        properties: {
          item: { type: "string", description: "事项，一句话" },
          units: { type: "array", items: { type: "string" }, description: "责任单位（分管单位或本局）" },
          direction: { type: "string", enum: ["down", "up"], description: "down 交办分管单位落实；up 本局需向上级报送" },
          deadline: { type: ["string", "null"], description: "截止日期 YYYY-MM-DD；原文无明确日期为 null" },
          deadline_text: { type: ["string", "null"], description: "原文对期限的表述" },
          quote: { type: "string", description: "原文依据" },
          source: { type: "string", description: "出处，如 附件1 p2" },
          uncertain: { type: "boolean", description: "责任单位或期限拿不准时为 true" },
        },
        required: ["item", "units", "direction", "deadline", "quote", "source", "uncertain"],
      },
    },
    meeting: { type: ["object", "null"], properties: { date: { type: ["string", "null"] }, time_text: { type: ["string", "null"] }, place: { type: ["string", "null"] }, requirements: { type: ["string", "null"] } } },
    task_links: {
      type: "array",
      description: "用 search_tasks 查到的已有督办事项与本件的关系：本件是该事项的办理回复/报送材料（progress 记进展，或 done 可办结）；本件是对该事项的催办、补充或延期通知（merge 合并，不新建事项，可给 new_deadline）。没有就空数组。被合并的事项不要再写进 tasks。",
      items: {
        type: "object",
        properties: {
          task_id: { type: "string" },
          item: { type: "string", description: "该事项内容（照抄）" },
          action: { type: "string", enum: ["progress", "done", "merge"] },
          note: { type: "string", description: "进展说明，如 “房管所已报送巡查台账”" },
          new_deadline: { type: ["string", "null"], description: "延期后的截止日期 YYYY-MM-DD，没有为 null" },
        },
        required: ["task_id", "item", "action", "note", "new_deadline"],
      },
    },
    entities: {
      type: "array",
      description: "本件涉及的具体项目、小区、企业（专有名称，不要泛称），用于串联线索",
      items: { type: "object", properties: { name: { type: "string" }, type: { type: "string", enum: ["project", "community", "company", "other"] } }, required: ["name", "type"] },
    },
    related: {
      type: "array",
      description: "用 search_knowledge 查到的相关旧文件（没有就空数组）",
      items: { type: "object", properties: { doc_id: { type: "string" }, title: { type: "string" }, relation: { type: "string", enum: ["related", "supplements", "conflicts", "supersedes"] }, note: { type: "string" } }, required: ["doc_id", "title", "relation", "note"] },
    },
  },
  required: ["handling", "domains", "tasks"],
};

export const CardSchema = z.object({
  summary: z.string().min(1).max(1500),
  relevance: z.object({
    units: z.array(z.string()).max(10),
    has_task: z.boolean(),
    reason: z.string().max(500),
  }),
  evidence: z
    .array(z.object({ source: z.string().max(200), location: z.string().max(100), quote: z.string().max(300) }))
    .max(12),
  opinion: z.string().min(1).max(2000),
  completeness_notes: z.string().max(800),
  needs_human_check: z.array(z.string().max(200)).max(10),
  archive: ArchiveSchema.optional().catch(undefined),
});
export type Card = z.infer<typeof CardSchema>;

export interface ReviewOptions {
  maxSteps: number;
  toolResultChars: number;
  totalChars: number;
}

export interface ReviewResult {
  card: Card | null;
  error: string | null;
  /** 读取中遇到 OA 登录失效 */
  login_required?: boolean;
  steps: number;
  usage: { input: number; output: number };
  transcript: ChatMessage[];
}

const TOOLS: ToolDef[] = [
  {
    name: "read_document",
    description: "读取当前公文的表单：字段、当前节点、已有签字意见、附件清单（attachment_id）。每件公文先调用一次。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "read_attachment",
    description: "读取当前公文某个附件的提取文字。长附件首次返回目录，可用 pages（如 \"3-8\"）或 unit_ids 读取指定部分，或用 cursor 续读。",
    parameters: {
      type: "object",
      properties: {
        attachment_id: { type: "string" },
        pages: { type: "string" },
        unit_ids: { type: "array", items: { type: "string" } },
        cursor: { type: "string" },
      },
      required: ["attachment_id"],
      additionalProperties: false,
    },
  },
  {
    name: "search_attachment",
    description: "在当前公文某个附件的文字中检索关键词（如分管单位名称、住建、物业、农村、房屋等），返回命中位置与上下文。",
    parameters: {
      type: "object",
      properties: { attachment_id: { type: "string" }, keywords: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10 } },
      required: ["attachment_id", "keywords"],
      additionalProperties: false,
    },
  },
  {
    name: "search_knowledge",
    description: "检索本机政策知识库（已入库的旧政策文件，含失效/被替代的并标明状态），用于判断本件与旧文件的相关、补充、冲突或替代关系。返回 doc_id、标题、文号、状态、要点和命中段落。",
    parameters: { type: "object", properties: { query: { type: "string", description: "关键词，空格分隔，如 “物业服务 收费 标准”" } }, required: ["query"], additionalProperties: false },
  },
  {
    name: "search_tasks",
    description: "检索督办台账中未办结的事项（事项、责任单位、截止日期、来源公文）。用于判断本件是否是某事项的办理回复、报送材料，或催办、补充、延期通知。",
    parameters: { type: "object", properties: { query: { type: "string", description: "关键词，如事项名称、单位、项目名" } }, required: ["query"], additionalProperties: false },
  },
  {
    name: "finish_card",
    description: "完成本件：给出摘要、与分管单位的关系、证据位置、一条拟办意见、读取完整性说明、需人工核对的事项。读取不完整必须在 completeness_notes 如实说明。",
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string", description: "3 句以内的摘要" },
        relevance: {
          type: "object",
          properties: { units: { type: "array", items: { type: "string" } }, has_task: { type: "boolean" }, reason: { type: "string" } },
          required: ["units", "has_task", "reason"],
        },
        evidence: {
          type: "array",
          items: { type: "object", properties: { source: { type: "string" }, location: { type: "string" }, quote: { type: "string" } }, required: ["source", "location", "quote"] },
        },
        opinion: { type: "string", description: "拟办意见原文" },
        completeness_notes: { type: "string" },
        needs_human_check: { type: "array", items: { type: "string" } },
        archive: ARCHIVE_JSON,
      },
      required: ["summary", "relevance", "evidence", "opinion", "completeness_notes", "needs_human_check", "archive"],
    },
  },
];

export function systemPrompt(app: App): string {
  const ctx = app.processingContext();
  return [
    `你是政务 OA 公文批阅助手，为用户（${ctx.role}，分管 ${ctx.supervised_units.join("、")}）逐件阅读公文并起草拟办意见。`,
    "规则：",
    ...ctx.style_rules.map((r) => `- ${r}`),
    `- 分管单位没有具体任务时，拟办意见通常为“${ctx.default_opinion_when_no_task}”。`,
    "- 先 read_document，再按需读取正文和必要附件；长附件先看目录或用 search_attachment 检索分管单位、住建等关键词，再读相关页。",
    "- 读取结果中的 completeness 不是 complete、或有“需复核”（如疑似手写）时，必须在 completeness_notes / needs_human_check 中如实写明，不得猜测补全。",
    "- 你只能读取当前这一件公文；无法提交、批准或登录，也不要建议用户把密码告诉你。",
    `- ${ctx.injection_notice}`,
    `- 同时给出归档草稿 archive：处理方式可多选；业务领域从【${(ctx.domains ?? []).join("、")}】中选 1~3 个；政策性文件填 policy（文号、施行/有效期、废止的旧文件、3~5 条带出处的要点）；需落实或报送的事项逐条填 tasks（责任单位、截止日期、原文依据，向上级报送的 direction=up）；会议通知填 meeting。日期必须有原文依据，拿不准留 null、uncertain=true 并写进 needs_human_check。`,
    "- 可用 search_knowledge 查知识库中相关的旧政策，在 archive.related 中注明相关、补充、冲突或替代关系（没有就空数组）。",
    "- 本件像是下级单位的回复、报送材料，或上级的催办、补充、延期通知时，用 search_tasks 查督办台账，在 archive.task_links 中关联已有事项（回复记 progress/done，催办延期记 merge 并且不要重复写进 tasks）。",
    "- archive.entities 列出本件涉及的具体项目、小区、企业名称（专有名称）。",
    "- 最后必须调用 finish_card 结束。",
  ].join("\n");
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}\n…（已截断，原长 ${s.length} 字）` : s;
}

/** 执行一个只读工具。附件 ID 必须属于当前公文。返回给模型的文本（JSON）。 */
export async function runTool(app: App, requestId: string, name: string, args: Record<string, unknown>, cap: number): Promise<string> {
  const att = typeof args["attachment_id"] === "string" ? (args["attachment_id"] as string) : "";
  if ((name === "read_attachment" || name === "search_attachment") && !att.startsWith(`${requestId}:`)) {
    return JSON.stringify({ error: "attachment_id 不属于当前公文；只能读取 read_document 返回的本件附件" });
  }
  try {
    if (name === "read_document") {
      const d = await app.readDocument({ request_id: requestId, form_text_chars: 1500 });
      return clip(
        JSON.stringify({
          title: d.title,
          fields: Object.fromEntries(Object.entries(d.fields).map(([k, v]) => [k, v.value])),
          other_fields: d.other_fields,
          current_node: d.current_node,
          opinions: (d.opinions ?? []).slice(0, 10).map((o) => ({ user: o.user, dept: o.department, node: o.node, at: o.at, text: o.text })),
          attachments: d.attachments.map((a) => ({ attachment_id: a.attachment_id, name: a.name, field: a.field, downloadable: a.downloadable })),
          warnings: d.warnings,
          form_text: d.form_text,
        }),
        cap,
      );
    }
    if (name === "read_attachment") {
      const r = await app.readAttachment({
        request_id: requestId,
        attachment_id: att,
        ...(typeof args["pages"] === "string" ? { pages: args["pages"] as string } : {}),
        ...(Array.isArray(args["unit_ids"]) ? { unit_ids: (args["unit_ids"] as unknown[]).map(String) } : {}),
        ...(typeof args["cursor"] === "string" ? { cursor: args["cursor"] as string } : {}),
        max_chars: Math.min(cap, 8000),
      });
      const { text, ...meta } = r;
      return clip(
        JSON.stringify({
          name: meta.name,
          format: meta.format,
          expected_pages: meta.expected_pages,
          completeness: meta.completeness,
          completeness_reasons: meta.completeness_reasons,
          needs_review_units: meta.needs_review_units,
          warnings: meta.warnings,
          mode: meta.mode,
          truncated: meta.truncated,
          next_cursor: meta.next_cursor,
          ...(meta.suspected_mismatch ? { suspected_mismatch: meta.suspected_mismatch } : {}),
        }) +
          "\n---\n" +
          text,
        cap,
      );
    }
    if (name === "search_attachment") {
      const kws = Array.isArray(args["keywords"]) ? (args["keywords"] as unknown[]).map(String).filter(Boolean).slice(0, 10) : [];
      if (!kws.length) return JSON.stringify({ error: "keywords 不能为空" });
      const r = await app.searchAttachment({ request_id: requestId, attachment_id: att, keywords: kws, max_hits: 20 });
      return clip(JSON.stringify({ completeness: r.completeness, counts: r.counts, hits: r.hits, caveat: r.caveat }), cap);
    }
    if (name === "search_knowledge") {
      const q = typeof args["query"] === "string" ? (args["query"] as string) : "";
      const r = app.memory.search(q, { include_inactive: true, limit: 6, exclude_request_id: requestId });
      const history = app.memory.entityHistory(app.memory.entitiesIn(q), requestId);
      return clip(JSON.stringify({ results: r, ...(history.length ? { entity_history: history } : {}), note: r.length || history.length ? undefined : "知识库中没有相关文件" }), cap);
    }
    if (name === "search_tasks") {
      const q = typeof args["query"] === "string" ? (args["query"] as string) : "";
      const r = app.memory.searchTasks(q, requestId);
      return clip(JSON.stringify({ tasks: r, note: r.length ? undefined : "台账中没有相关的未办结事项" }), cap);
    }
    return JSON.stringify({ error: `未知工具 ${name}` });
  } catch (e) {
    const p = toErrorPayload(e);
    return JSON.stringify({ error: p.message, code: p.code });
  }
}

/** 逐件批阅：返回卡片或失败原因。 */
export async function reviewDocument(app: App, llm: LlmClient, requestId: string, title: string, opts: ReviewOptions, signal?: AbortSignal): Promise<ReviewResult> {
  const system = systemPrompt(app);
  const messages: ChatMessage[] = [{ role: "user", content: `请批阅这件公文：request_id=${requestId}，标题“${title}”。先读表单，再按需读附件，最后调用 finish_card。` }];
  const usage = { input: 0, output: 0 };
  let used = 0;
  let nudged = false;
  for (let step = 1; step <= opts.maxSteps; step++) {
    if (signal?.aborted) return { card: null, error: "已取消", steps: step - 1, usage, transcript: messages };
    let res;
    try {
      res = await llm.chat({ system, messages, tools: TOOLS });
    } catch (e) {
      return { card: null, error: `大模型调用失败：${e instanceof Error ? e.message.slice(0, 200) : String(e)}`, steps: step, usage, transcript: messages };
    }
    usage.input += res.usage.input;
    usage.output += res.usage.output;
    messages.push({ role: "assistant", content: res.text, ...(res.toolCalls.length ? { toolCalls: res.toolCalls } : {}) });
    if (res.toolCalls.length === 0) {
      if (nudged) return { card: null, error: "模型未调用 finish_card 完成本件", steps: step, usage, transcript: messages };
      nudged = true;
      messages.push({ role: "user", content: "请调用 finish_card 给出本件结果。" });
      continue;
    }
    for (const call of res.toolCalls) {
      if (call.name === "finish_card") {
        const parsed = CardSchema.safeParse(call.arguments);
        if (parsed.success) return { card: parsed.data, error: null, steps: step, usage, transcript: messages };
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: JSON.stringify({ error: "finish_card 参数不符合格式", issues: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`) }) });
        continue;
      }
      const remaining = opts.totalChars - used;
      const out = remaining <= 0 ? JSON.stringify({ error: "本件读取量已达上限，请根据已读内容调用 finish_card，并在 completeness_notes 说明未读部分" }) : await runTool(app, requestId, call.name, call.arguments, Math.min(opts.toolResultChars, remaining));
      used += out.length;
      // OA 登录失效：不再让模型带着残缺材料继续，直接中止本件，由工作台提示登录
      if (out.includes('"code":"LOGIN_REQUIRED"')) return { card: null, error: "OA 登录已失效", login_required: true, steps: step, usage, transcript: messages };
      messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: out });
    }
  }
  log.warn("review step limit", { request_id: requestId });
  return { card: null, error: `未在 ${opts.maxSteps} 步内完成`, steps: opts.maxSteps, usage, transcript: messages };
}

/** 卡片追问：在本件上下文中回答用户问题；可调用只读工具；可通过 revise_opinion 提出新的拟办意见草稿（仍需用户确认）。 */
export async function askAboutDocument(
  app: App,
  llm: LlmClient,
  requestId: string,
  history: ChatMessage[],
  question: string,
  opts: ReviewOptions,
): Promise<{ answer: string; revised_opinion: string | null; usage: { input: number; output: number }; transcript: ChatMessage[] }> {
  const tools: ToolDef[] = [
    ...TOOLS.filter((t) => t.name !== "finish_card"),
    { name: "revise_opinion", description: "提出修改后的拟办意见草稿（只是草稿，需用户在网页上确认）", parameters: { type: "object", properties: { opinion: { type: "string" } }, required: ["opinion"] } },
  ];
  const system = `${systemPrompt(app)}\n现在用户在追问这件公文（request_id=${requestId}），请简洁回答；如需修改拟办意见，调用 revise_opinion。`;
  const messages: ChatMessage[] = [...history, { role: "user", content: question }];
  const usage = { input: 0, output: 0 };
  let revised: string | null = null;
  let used = 0;
  for (let step = 1; step <= opts.maxSteps; step++) {
    const res = await llm.chat({ system, messages, tools });
    usage.input += res.usage.input;
    usage.output += res.usage.output;
    messages.push({ role: "assistant", content: res.text, ...(res.toolCalls.length ? { toolCalls: res.toolCalls } : {}) });
    if (res.toolCalls.length === 0) return { answer: res.text, revised_opinion: revised, usage, transcript: messages };
    for (const call of res.toolCalls) {
      let out: string;
      if (call.name === "revise_opinion") {
        const op = typeof call.arguments["opinion"] === "string" ? (call.arguments["opinion"] as string).trim() : "";
        if (op && op.length <= 2000) revised = op;
        out = JSON.stringify({ ok: !!op, note: "草稿已记录，需用户确认" });
      } else if (call.name === "finish_card") out = JSON.stringify({ error: "追问中不可用" });
      else {
        out = used >= opts.totalChars ? JSON.stringify({ error: "读取量已达上限" }) : await runTool(app, requestId, call.name, call.arguments, opts.toolResultChars);
        used += out.length;
      }
      messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: out });
    }
  }
  throw new OaError("INTERNAL", `追问未在 ${opts.maxSteps} 步内完成`);
}

export { TOOLS as REVIEWER_TOOLS };
