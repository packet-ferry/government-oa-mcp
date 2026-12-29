// 大模型适配层：统一的“对话 + 工具调用”接口，支持 Anthropic 与 OpenAI 兼容接口（DeepSeek/通义/智谱等）。
// API Key 只从环境变量读取，不写日志、不回显。
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { readFileSync } from "node:fs";
import { OaError } from "../core/errors.js";
import { log } from "../core/log.js";

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema（object） */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  /** 服务商附带、须原样回传的字段（如 Gemini 的 extra_content.google.thought_signature） */
  extra?: Record<string, unknown>;
  name: string;
  arguments: Record<string, unknown>;
}

export type ChatMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface ChatResult {
  text: string;
  toolCalls: ToolCall[];
  usage: { input: number; output: number };
  stop: string;
}

export type ToolChoice = "auto" | "required" | { name: string };

export interface LlmClient {
  readonly label: string;
  chat(req: { system: string; messages: ChatMessage[]; tools: ToolDef[]; maxTokens?: number; toolChoice?: ToolChoice }): Promise<ChatResult>;
}

export interface LlmConfig {
  provider: "anthropic" | "openai-compatible" | "claude-code" | "antigravity";
  model: string;
  base_url?: string;
  api_key_env: string;
  max_tokens: number;
  timeout_ms: number;
  reasoning_effort?: "low" | "medium" | "high";
}

let secretsFile: string | undefined;
/** 设置密钥文件位置（数据目录内，权限 0600；网页设置页保存的 Key 存于此） */
export function setSecretsFile(file: string): void {
  secretsFile = file;
}

export function readSecret(name: string): string | undefined {
  if (!secretsFile) return undefined;
  try {
    const d = JSON.parse(readFileSync(secretsFile, "utf8")) as Record<string, string>;
    return typeof d[name] === "string" && d[name] ? d[name] : undefined;
  } catch {
    return undefined;
  }
}

function apiKey(cfg: LlmConfig): string {
  const k = process.env[cfg.api_key_env] || readSecret(cfg.api_key_env);
  if (!k) throw new OaError("CONFIG_INVALID", `未设置大模型 API Key（环境变量或设置页中的 ${cfg.api_key_env}）`, undefined, { needs_user_action: true });
  return k;
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const v = JSON.parse(raw || "{}");
      return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    } catch {
      return { __invalid_json: raw.slice(0, 500) };
    }
  }
  return {};
}

export class AnthropicClient implements LlmClient {
  readonly label: string;
  private client: Anthropic;
  constructor(private readonly cfg: LlmConfig) {
    this.label = `anthropic:${cfg.model}`;
    this.client = new Anthropic({ apiKey: apiKey(cfg), ...(cfg.base_url ? { baseURL: cfg.base_url } : {}), timeout: cfg.timeout_ms, maxRetries: 2 });
  }

  async chat(req: { system: string; messages: ChatMessage[]; tools: ToolDef[]; maxTokens?: number; toolChoice?: ToolChoice }): Promise<ChatResult> {
    // 中性消息 → Anthropic：assistant 的 tool_use 块；tool 结果合并进下一条 user 消息
    const msgs: Anthropic.MessageParam[] = [];
    for (const m of req.messages) {
      if (m.role === "user") msgs.push({ role: "user", content: m.content });
      else if (m.role === "assistant") {
        const blocks: Anthropic.ContentBlockParam[] = [];
        if (m.content) blocks.push({ type: "text", text: m.content });
        for (const c of m.toolCalls ?? []) blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments });
        msgs.push({ role: "assistant", content: blocks.length ? blocks : [{ type: "text", text: "" }] });
      } else {
        const block: Anthropic.ToolResultBlockParam = { type: "tool_result", tool_use_id: m.toolCallId, content: m.content };
        const prev = msgs[msgs.length - 1];
        if (prev && prev.role === "user" && Array.isArray(prev.content) && prev.content.every((b) => (b as { type: string }).type === "tool_result")) {
          (prev.content as Anthropic.ToolResultBlockParam[]).push(block);
        } else msgs.push({ role: "user", content: [block] });
      }
    }
    const toolChoice =
      req.toolChoice === "required"
        ? ({ type: "any" } as const)
        : req.toolChoice === "auto"
          ? ({ type: "auto" } as const)
          : req.toolChoice
            ? ({ type: "tool", name: req.toolChoice.name } as const)
            : undefined;
    const res = await this.client.messages.create({
      model: this.cfg.model,
      max_tokens: req.maxTokens ?? this.cfg.max_tokens,
      system: req.system,
      messages: msgs,
      tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters as Anthropic.Tool.InputSchema })),
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
    });
    let text = "";
    const toolCalls: ToolCall[] = [];
    for (const b of res.content) {
      if (b.type === "text") text += b.text;
      else if (b.type === "tool_use") toolCalls.push({ id: b.id, name: b.name, arguments: parseArgs(b.input) });
    }
    return { text, toolCalls, usage: { input: res.usage.input_tokens, output: res.usage.output_tokens }, stop: String(res.stop_reason) };
  }
}

export class OpenAiCompatibleClient implements LlmClient {
  readonly label: string;
  private client: OpenAI;
  constructor(private readonly cfg: LlmConfig) {
    this.label = `openai-compatible:${cfg.model}`;
    this.client = new OpenAI({ apiKey: apiKey(cfg), ...(cfg.base_url ? { baseURL: cfg.base_url } : {}), timeout: cfg.timeout_ms, maxRetries: 2 });
  }

  async chat(req: { system: string; messages: ChatMessage[]; tools: ToolDef[]; maxTokens?: number; toolChoice?: ToolChoice }): Promise<ChatResult> {
    const msgs: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: "system", content: req.system }];
    for (const m of req.messages) {
      if (m.role === "user") msgs.push({ role: "user", content: m.content });
      else if (m.role === "assistant") {
        msgs.push({
          role: "assistant",
          content: m.toolCalls?.length ? m.content || null : m.content,
          ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.arguments) }, ...(c.extra ?? {}) })) } : {}),
        });
      } else msgs.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
    }
    const toolChoice =
      req.toolChoice === "required"
        ? ("required" as const)
        : req.toolChoice === "auto"
          ? ("auto" as const)
          : req.toolChoice
            ? ({ type: "function" as const, function: { name: req.toolChoice.name } })
            : undefined;
    const reqBody = {
      model: this.cfg.model,
      max_tokens: req.maxTokens ?? this.cfg.max_tokens,
      messages: msgs,
      tools: req.tools.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.parameters } })),
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
    };
    const effort = this.cfg.reasoning_effort;
    let res: OpenAI.Chat.Completions.ChatCompletion;
    try {
      res = await this.client.chat.completions.create(effort ? ({ ...reqBody, reasoning_effort: effort } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming) : reqBody);
    } catch (e) {
      if (effort && /reasoning_effort/i.test(e instanceof Error ? e.message : String(e))) {
        res = await this.client.chat.completions.create(reqBody);
      } else {
        throw e;
      }
    }
    const choice = res.choices[0];
    const msg = choice?.message;
    const toolCalls: ToolCall[] = [];
    for (const c of msg?.tool_calls ?? []) {
      if (c.type !== "function") continue;
      // Gemini 要求下一轮原样带回思考签名，否则 400
      const ec = (c as unknown as { extra_content?: unknown }).extra_content;
      toolCalls.push({ id: c.id, name: c.function.name, arguments: parseArgs(c.function.arguments), ...(ec ? { extra: { extra_content: ec } } : {}) });
    }
    const text = msg?.content ?? "";
    const stop = String(choice?.finish_reason ?? "");
    const usage = { input: res.usage?.prompt_tokens ?? 0, output: res.usage?.completion_tokens ?? 0 };
    if (!text.trim() && toolCalls.length === 0) {
      log.warn("llm empty response", { label: this.label, model: this.cfg.model, finish_reason: stop || null, in_usage: usage.input, out_usage: usage.output });
    }
    return { text, toolCalls, usage, stop };
  }
}

export function createLlm(cfg: LlmConfig): LlmClient {
  if (cfg.provider === "claude-code" || cfg.provider === "antigravity") throw new OaError("CONFIG_INVALID", `${cfg.provider} 不经此适配层，由对应的 CLI 批阅器处理`);
  return cfg.provider === "anthropic" ? new AnthropicClient(cfg) : new OpenAiCompatibleClient(cfg);
}
