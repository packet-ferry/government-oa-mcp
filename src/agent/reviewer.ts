// 批阅智能体：每件公文一个独立小循环。只暴露只读工具，且限定在当前这件公文内（附件 ID 必须属于该公文）；
// 没有任何提交、批准、登录工具，附件中的提示词注入无法越权。以 finish_card 产出结构化卡片。
import { z } from "zod";
import type { App } from "../app.js";
import { OaError, toErrorPayload } from "../core/errors.js";
import { log } from "../core/log.js";
import type { ChatMessage, LlmClient, ToolChoice, ToolDef } from "./llm.js";

import { ArchiveSchema, ARCHIVE_JSON, EMPTY_ARCHIVE, type Archive } from "../memory/archive-types.js";
export { ArchiveSchema, ARCHIVE_JSON, EMPTY_ARCHIVE, type Archive };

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
    description: "检索督办台账中未办结的事项（事项、责任单位、截止日期、来源公文）。生成督办前必须调用，用于判断本件是否与已有督办相关联（回复、催办、补充、延期或同一工作线可合并/部分合并）；query 传空或宽泛词也可列出近期未办结事项。",
    parameters: { type: "object", properties: { query: { type: "string", description: "可选关键词，如事项名称、单位、项目名；留空返回近期未办结台账" } }, additionalProperties: false },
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
    `- 同时给出归档草稿 archive：处理方式可多选；业务领域从【${(ctx.domains ?? []).join("、")}】中选 1~3 个；政策性文件填 policy（文号、施行/有效期、废止的旧文件、3~5 条带出处的要点）；需落实或报送的事项默认整合为 1 条总督办填进 tasks（同一主题下的分步动作合并为一句话、责任单位合并列出、截止日期取最近的关键硬节点，向上级报送的 direction=up；仅当存在硬截止时间跨度极大且互不替代，或同文包含完全无关的两件事时，才拆为最多 2 条）；会议通知填 meeting；多场会议同时填 meetings，每场附 quote/source。日期必须有原文依据，拿不准留 null、uncertain=true 并写进 needs_human_check。`,
    "- 可用 search_knowledge 查知识库中相关的旧政策，在 archive.related 中注明相关、补充、冲突或替代关系（没有就空数组）。",
    "- 只要本件可能涉及督办事项、回复报送或催办延期，生成督办前必须先用 search_tasks 查未办结台账（可传关键词或空串看近期台账），判断是否有相关联的历史督办，并在 archive.task_links 中关联：回复记 progress/done；同一工作线或催办/补充/延期记 merge（可填 merged_item 融合新要求、add_units 补充单位、new_deadline 改期限）。完全合并的不要再重复写进 tasks；部分合并时 tasks 仅保留无法并入的独立新事项。",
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
      const d = await app.readDocument({ request_id: requestId, form_text_chars: 1500, mode: "api" });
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
      const notebookHits = app.config.notebook?.enabled ? await app.notebook.hybridSearch(q, { limit: 8 }) : null;
      const r = app.memory.search(q, { include_inactive: true, limit: 6, exclude_request_id: requestId });
      const history = app.memory.entityHistory(app.memory.entitiesIn(q), requestId);
      return clip(
        JSON.stringify({
          ...(notebookHits?.length ? { notebook_semantic: notebookHits } : {}),
          cloud_policies: app.publish?.search(q) ?? [],
          local_history: app.content.search(q, { principalId: "reviewer", kind: "internal-model", capabilities: ["internal:read"] }),
          results: r,
          ...(history.length ? { entity_history: history } : {}),
          note: notebookHits?.length || r.length || history.length ? undefined : "知识库中没有相关文件",
        }),
        cap,
      );
    }
    if (name === "search_tasks") {
      if (app.googleTasks.listId) await app.googleTasks.syncFromRemote().catch(() => undefined);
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

/** 尝试从模型纯文本回复中提取并校验 Card JSON（兜底处理模型未走 tool_call 而是直接吐出 JSON 的情况）。 */
function tryParseCardFromText(text: string): Card | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const raw of candidates) {
    try {
      const obj = JSON.parse(raw);
      const parsed = CardSchema.safeParse(obj);
      if (parsed.success) return parsed.data;
    } catch {
      /* continue */
    }
  }
  return null;
}

function formatNoToolCallError(stop: string, text: string, outputTokens: number): string {
  const s = stop.trim();
  if (s === "length") {
    return `模型输出被截断（finish_reason=length，输出 ${outputTokens} tokens），未完成 finish_card 调用；可调大 max_tokens 后重试`;
  }
  if (/content_filter|safety|recitation/i.test(s)) {
    return `模型触发过滤或中止（finish_reason=${s}），未调用 finish_card`;
  }
  if (!text.trim()) {
    return `模型返回空响应且未调用 finish_card（finish_reason=${s || "unknown"}，输出 ${outputTokens} tokens）`;
  }
  return `模型未调用 finish_card 完成本件（finish_reason=${s || "unknown"}）`;
}

/** 逐件批阅：返回卡片或失败原因。 */
export async function reviewDocument(app: App, llm: LlmClient, requestId: string, title: string, opts: ReviewOptions, signal?: AbortSignal): Promise<ReviewResult> {
  const system = systemPrompt(app);
  const messages: ChatMessage[] = [{ role: "user", content: `请批阅这件公文：request_id=${requestId}，标题“${title}”。先读表单，再按需读附件，最后调用 finish_card。` }];
  const usage = { input: 0, output: 0 };
  let used = 0;
  let emptyRetries = 0;
  const maxEmptyRetries = 3;
  let lastStop = "";
  for (let step = 1; step <= opts.maxSteps; step++) {
    if (signal?.aborted) return { card: null, error: "已取消", steps: step - 1, usage, transcript: messages };
    let res;
    const forcing = emptyRetries > 0;
    const tools = forcing ? TOOLS.filter((t) => t.name === "finish_card") : TOOLS;
    // Google Gemini OpenAI 兼容层在 tool_choice 指定具名 function 时偶发空回：
    // 第 1 次重试用 "required"（工具池仅剩 finish_card），第 2 次起退回 "auto" 并允许纯 JSON 文本兜底。
    const toolChoice: ToolChoice | undefined =
      emptyRetries === 1 ? "required" : emptyRetries >= 2 ? "auto" : undefined;
    try {
      res = await llm.chat({
        system,
        messages,
        tools,
        ...(lastStop === "length" ? { maxTokens: 32768 } : {}),
        ...(toolChoice ? { toolChoice } : {}),
      });
    } catch (e) {
      if (toolChoice && /tool_choice/i.test(e instanceof Error ? e.message : String(e))) {
        try {
          res = await llm.chat({
            system,
            messages,
            tools,
            ...(lastStop === "length" ? { maxTokens: 32768 } : {}),
          });
        } catch (e2) {
          return { card: null, error: `大模型调用失败：${e2 instanceof Error ? e2.message.slice(0, 200) : String(e2)}`, steps: step, usage, transcript: messages };
        }
      } else {
        return { card: null, error: `大模型调用失败：${e instanceof Error ? e.message.slice(0, 200) : String(e)}`, steps: step, usage, transcript: messages };
      }
    }
    lastStop = res.stop;
    usage.input += res.usage.input;
    usage.output += res.usage.output;
    if (res.text.trim() || res.toolCalls.length > 0) {
      messages.push({ role: "assistant", content: res.text, ...(res.toolCalls.length ? { toolCalls: res.toolCalls } : {}) });
    }
    if (res.toolCalls.length === 0) {
      const fallbackCard = tryParseCardFromText(res.text);
      if (fallbackCard) {
        log.info("review finish_card recovered from text json", { request_id: requestId, step, stop: res.stop });
        return { card: fallbackCard, error: null, steps: step, usage, transcript: messages };
      }
      emptyRetries++;
      log.warn("review missing finish_card", {
        request_id: requestId,
        step,
        emptyRetries,
        stop: res.stop,
        text_len: res.text.length,
        text_head: res.text.slice(0, 120),
        out_usage: res.usage.output,
      });
      if (emptyRetries > maxEmptyRetries) {
        return {
          card: null,
          error: formatNoToolCallError(lastStop, res.text, res.usage.output),
          steps: step,
          usage,
          transcript: messages,
        };
      }
      const prompt =
        emptyRetries >= 2
          ? "请立刻给出本件最终批阅结果：优先调用 finish_card；如果无法调用工具，请直接输出一个符合 finish_card 参数格式的合法 JSON 对象（含 summary、relevance、evidence、opinion、completeness_notes、needs_human_check、archive）。"
          : "请调用 finish_card 给出本件结果。";
      if (messages[messages.length - 1]?.role !== "user") {
        messages.push({ role: "user", content: prompt });
      }
      continue;
    }
    emptyRetries = 0;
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
): Promise<{ answer: string; revised_opinion: string | null; revised_tasks: Archive["tasks"] | null; usage: { input: number; output: number }; transcript: ChatMessage[] }> {
  const tools: ToolDef[] = [
    ...TOOLS.filter((t) => t.name !== "finish_card"),
    {
      name: "revise_opinion",
      description: "提出修改后的拟办意见草稿（只是草稿，需用户在网页上确认）。若用户的修改想法同时改变了督办责任单位、截止期限或事项内容，可一并传入调整后的完整 tasks 数组。",
      parameters: {
        type: "object",
        properties: {
          opinion: { type: "string" },
          tasks: ARCHIVE_JSON.properties.tasks,
        },
        required: ["opinion"],
      },
    },
  ];
  const system = `${systemPrompt(app)}\n现在用户在追问这件公文（request_id=${requestId}），请简洁回答；如需根据用户想法修改拟办意见，调用 revise_opinion（若同时涉及督办责任单位、期限或事项调整，一并传入 tasks）。`;
  const messages: ChatMessage[] = [...history, { role: "user", content: question }];
  const usage = { input: 0, output: 0 };
  let revised: string | null = null;
  let revisedTasks: Archive["tasks"] | null = null;
  let used = 0;
  for (let step = 1; step <= opts.maxSteps; step++) {
    const res = await llm.chat({ system, messages, tools });
    usage.input += res.usage.input;
    usage.output += res.usage.output;
    messages.push({ role: "assistant", content: res.text, ...(res.toolCalls.length ? { toolCalls: res.toolCalls } : {}) });
    if (res.toolCalls.length === 0) return { answer: res.text, revised_opinion: revised, revised_tasks: revisedTasks, usage, transcript: messages };
    for (const call of res.toolCalls) {
      let out: string;
      if (call.name === "revise_opinion") {
        const op = typeof call.arguments["opinion"] === "string" ? (call.arguments["opinion"] as string).trim() : "";
        if (op && op.length <= 2000) revised = op;
        if (call.arguments["tasks"] !== undefined) {
          const parsedTasks = ArchiveSchema.shape.tasks.safeParse(call.arguments["tasks"]);
          if (parsedTasks.success) revisedTasks = parsedTasks.data;
        }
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
