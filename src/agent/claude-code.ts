// 用本机已登录的 Claude Code（无头模式）作为批阅智能体，使用其订阅账号。
// 每件公文一次 `claude -p`：关闭全部内置工具（--tools ""），只挂载锁定该公文的只读 MCP（--strict-mcp-config），
// 不加载用户/项目设置（--setting-sources ""），结构化输出（--json-schema）后用 zod 再校验。
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { App } from "../app.js";
import { PROJECT_ROOT } from "../core/config.js";
import { OaError } from "../core/errors.js";
import { log } from "../core/log.js";
import type { ChatMessage } from "./llm.js";
import { ARCHIVE_JSON, ArchiveSchema, CardSchema, systemPrompt, type Archive, type ReviewResult } from "./reviewer.js";

const MCP_NAME = "oa";
const ALLOWED = ["read_document", "read_attachment", "search_attachment", "search_knowledge", "search_tasks"].map((t) => `mcp__${MCP_NAME}__${t}`);
/** 去掉这些变量，避免 Claude Code 改用 API Key 计费 */
const API_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];

export const CARD_JSON_SCHEMA = {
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
};

const ASK_JSON_SCHEMA = {
  type: "object",
  properties: {
    answer: { type: "string" },
    revised_opinion: { type: ["string", "null"], description: "如需修改拟办意见则给出新草稿，否则 null" },
    revised_tasks: {
      type: ["array", "null"],
      description: "仅当用户想法同时改变了督办责任单位、截止日期或增减事项时，给出调整后的完整督办列表；未涉及督办变动则为 null",
      items: ARCHIVE_JSON.properties.tasks.items,
    },
  },
  required: ["answer", "revised_opinion"],
};

export const KB_ALLOWED = ["search_knowledge", "read_knowledge"].map((t) => `mcp__${MCP_NAME}__${t}`);

export interface CliResult {
  is_error?: boolean;
  subtype?: string;
  result?: string;
  structured_output?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  num_turns?: number;
}

export class ClaudeCodeReviewer {
  readonly label: string;
  /** 出错提示中的名称 */
  protected readonly cliName: string = "Claude Code";
  constructor(
    protected readonly app: App,
    label?: string,
  ) {
    const c = app.config.llm.claude_code;
    this.label = label ?? `claude-code${c.model ? `:${c.model}` : ""}（订阅）`;
  }

  protected tmpDir(): string {
    const d = path.join(this.app.config.data_dir, "agent-tmp");
    mkdirSync(d, { recursive: true, mode: 0o700 });
    return d;
  }

  /** 运行一次 claude -p；返回解析后的结果 JSON。 */
  private async run(requestId: string, prompt: string, system: string, schema: object, signal?: AbortSignal): Promise<CliResult> {
    return this.runScoped({ OA_MCP_REVIEW_SCOPE: requestId }, ALLOWED, prompt, system, schema, signal);
  }

  /** 运行 claude -p，挂载按 env 锁定范围的只读 MCP。 */
  async runScoped(scopeEnv: Record<string, string>, allowed: string[], prompt: string, system: string, schema: object, signal?: AbortSignal): Promise<CliResult> {
    if(this.app.config.security.enabled) throw new OaError("POLICY_DENIED", "内部上下文禁止启动云端 CLI");
    const cc = this.app.config.llm.claude_code;
    const dir = this.tmpDir();
    const id = randomUUID();
    // 子 MCP 使用与本进程完全相同的配置（含数据目录、CDP、OA 地址），锁定到这件公文
    const cfgFile = path.join(dir, `${id}-config.json`);
    writeFileSync(cfgFile, JSON.stringify(this.app.config), { mode: 0o600 });
    const mcpFile = path.join(dir, `${id}-mcp.json`);
    writeFileSync(
      mcpFile,
      JSON.stringify({
        mcpServers: {
          [MCP_NAME]: {
            type: "stdio",
            command: process.execPath,
            args: ["--disable-warning=ExperimentalWarning", path.join(PROJECT_ROOT, "dist", "src", "index.js")],
            env: { OA_MCP_CONFIG: cfgFile, ...scopeEnv },
          },
        },
      }),
      { mode: 0o600 },
    );
    const args = [
      "-p",
      prompt,
      "--output-format",
      "json",
      "--json-schema",
      JSON.stringify(schema),
      "--mcp-config",
      mcpFile,
      "--strict-mcp-config",
      "--tools",
      "",
      "--allowedTools",
      allowed.join(","),
      "--permission-mode",
      "dontAsk",
      "--no-session-persistence",
      "--setting-sources",
      "",
      "--system-prompt",
      system,
      ...(cc.model ? ["--model", cc.model] : []),
    ];
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (cc.use_subscription) for (const k of API_ENV) delete env[k];
    try {
      return await new Promise<CliResult>((resolve, reject) => {
        const child = spawn(cc.cli_path, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        child.stdout.on("data", (d: Buffer) => {
          out += d.toString();
          if (out.length > 8 * 1024 * 1024) child.kill("SIGKILL");
        });
        child.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
        const timer = setTimeout(() => child.kill("SIGTERM"), cc.timeout_ms);
        const onAbort = () => child.kill("SIGTERM");
        signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", (e) => {
          clearTimeout(timer);
          reject(new OaError("CONFIG_INVALID", `无法启动 Claude Code（${cc.cli_path}）：${e.message}`, undefined, { needs_user_action: true }));
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (signal?.aborted) return reject(new OaError("INTERNAL", "已取消"));
          try {
            const r = JSON.parse(out.trim().split("\n").filter(Boolean).pop() ?? "") as CliResult;
            resolve(r);
          } catch {
            const hint = /login|log in|auth|401|未登录/i.test(err) ? "（Claude Code 可能未登录，请在 Mac 终端运行 claude 完成登录）" : "";
            reject(new OaError("INTERNAL", `Claude Code 未返回有效结果（退出码 ${code}）${hint}`, { stderr_tail: err.slice(-300) }));
          }
        });
      });
    } finally {
      rmSync(cfgFile, { force: true });
      rmSync(mcpFile, { force: true });
    }
  }

  usage(r: CliResult): { input: number; output: number } {
    const u = r.usage ?? {};
    return { input: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens ?? 0 };
  }

  async review(requestId: string, title: string, signal?: AbortSignal): Promise<ReviewResult> {
    const system = systemPrompt(this.app).replace("- 最后必须调用 finish_card 结束。", "- 完成后按要求的 JSON 结构输出结果（不要输出其他内容）。");
    const prompt = `请批阅这件公文：request_id=${requestId}，标题“${title}”。先用 read_document 读表单，再按需读取正文和必要附件（长附件先看目录或检索），最后输出结构化结果。`;
    const transcript: ChatMessage[] = [{ role: "user", content: prompt }];
    try {
      const r = await this.run(requestId, prompt, system, CARD_JSON_SCHEMA, signal);
      transcript.push({ role: "assistant", content: (r.result ?? "").slice(0, 4000) });
      if (r.is_error) return { card: null, error: `${this.cliName} 返回错误：${String(r.result ?? r.subtype).slice(0, 200)}`, steps: r.num_turns ?? 0, usage: this.usage(r), transcript };
      const parsed = CardSchema.safeParse(r.structured_output);
      if (!parsed.success) return { card: null, error: `结果格式不符：${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("；")}`, steps: r.num_turns ?? 0, usage: this.usage(r), transcript };
      return { card: parsed.data, error: null, steps: r.num_turns ?? 0, usage: this.usage(r), transcript };
    } catch (e) {
      log.warn("claude-code review failed", { request_id: requestId, error: e instanceof Error ? e.message : String(e) });
      return { card: null, error: e instanceof Error ? e.message : String(e), steps: 0, usage: { input: 0, output: 0 }, transcript };
    }
  }

  async ask(requestId: string, prior: ChatMessage[], question: string): Promise<{ answer: string; revised_opinion: string | null; revised_tasks: Archive["tasks"] | null; usage: { input: number; output: number } }> {
    const context = prior.map((m) => `${m.role === "user" ? "用户" : "助手"}：${"content" in m ? m.content : ""}`).join("\n");
    const system = `${systemPrompt(this.app).replace("- 最后必须调用 finish_card 结束。", "")}\n现在用户在追问或指导修改这件公文（request_id=${requestId}）。简洁回答；如需根据用户想法修改拟办意见，在 revised_opinion 中给出新草稿，否则为 null；若用户的想法同时改变了督办责任单位、截止期限或需增减事项，在 revised_tasks 中给出调整后的完整督办列表（否则为 null）。`;
    const prompt = `此前的上下文：\n${context}\n\n用户的问题或修改想法：${question}`;
    const r = await this.run(requestId, prompt, system, ASK_JSON_SCHEMA);
    const so = (r.structured_output ?? {}) as { answer?: unknown; revised_opinion?: unknown; revised_tasks?: unknown };
    if (r.is_error || typeof so.answer !== "string") throw new OaError("INTERNAL", `${this.cliName} 未给出有效回答：${String(r.result ?? "").slice(0, 200)}`);
    const rev = typeof so.revised_opinion === "string" && so.revised_opinion.trim() ? so.revised_opinion.trim().slice(0, 2000) : null;
    const parsedTasks = so.revised_tasks != null ? ArchiveSchema.shape.tasks.safeParse(so.revised_tasks) : null;
    const revised_tasks = parsedTasks?.success ? parsedTasks.data : null;
    return { answer: so.answer, revised_opinion: rev, revised_tasks, usage: this.usage(r) };
  }
}
