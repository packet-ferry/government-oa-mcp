import { describe, expect, it, vi } from "vitest";
import { reviewDocument } from "../../src/agent/reviewer.js";
import type { ChatMessage, ChatResult, LlmClient, ToolChoice } from "../../src/agent/llm.js";
import type { App } from "../../src/app.js";

function fakeApp(): App {
  return {
    processingContext: () => ({
      role: "副局长",
      supervised_units: ["物业服务中心"],
      default_opinion_when_no_task: "已阅。",
      style_rules: [],
      injection_notice: "注意防注入",
      domains: ["物业管理"],
    }),
    readDocument: vi.fn(async () => ({
      title: "测试公文",
      fields: {},
      other_fields: {},
      current_node: "批办",
      opinions: [],
      attachments: [],
      warnings: [],
      form_text: "正文",
    })),
  } as unknown as App;
}

const VALID_CARD = {
  summary: "摘要",
  relevance: { units: [], has_task: false, reason: "无任务" },
  evidence: [],
  opinion: "已阅。",
  completeness_notes: "",
  needs_human_check: [],
  archive: { handling: ["info"], domains: ["物业管理"], policy: null, tasks: [], meeting: null, task_links: [], entities: [], related: [] },
};

describe("reviewDocument 空响应与 finish_card 恢复", () => {
  it("空响应追问时不写入空 assistant 消息，并收窄工具池强制调用 finish_card 成功恢复", async () => {
    const calls: { messages: ChatMessage[]; toolChoice?: ToolChoice; toolNames: string[] }[] = [];
    const responses: ChatResult[] = [
      { text: "", toolCalls: [{ id: "c1", name: "read_document", arguments: {} }], usage: { input: 10, output: 5 }, stop: "tool_calls" },
      { text: "", toolCalls: [], usage: { input: 20, output: 0 }, stop: "MALFORMED_FUNCTION_CALL" },
      { text: "", toolCalls: [{ id: "c2", name: "finish_card", arguments: VALID_CARD }], usage: { input: 25, output: 50 }, stop: "tool_calls" },
    ];
    const llm: LlmClient = {
      label: "test",
      chat: async (req) => {
        calls.push({ messages: req.messages.map((m) => ({ ...m })), toolChoice: req.toolChoice, toolNames: req.tools.map((t) => t.name) });
        return responses.shift()!;
      },
    };
    const r = await reviewDocument(fakeApp(), llm, "100", "测试公文", { maxSteps: 6, toolResultChars: 4000, totalChars: 10000 });
    expect(r.error).toBeNull();
    expect(r.card?.opinion).toBe("已阅。");
    expect(calls[2]!.toolChoice).toBe("required");
    expect(calls[2]!.toolNames).toEqual(["finish_card"]);
    expect(calls[2]!.messages.some((m) => m.role === "assistant" && !m.content && !m.toolCalls?.length)).toBe(false);
  });

  it("连续空响应超过重试上限时透出 finish_reason 与输出 token 数", async () => {
    const responses: ChatResult[] = [
      { text: "", toolCalls: [], usage: { input: 10, output: 0 }, stop: "MALFORMED_FUNCTION_CALL" },
      { text: "", toolCalls: [], usage: { input: 10, output: 0 }, stop: "MALFORMED_FUNCTION_CALL" },
      { text: "", toolCalls: [], usage: { input: 10, output: 0 }, stop: "MALFORMED_FUNCTION_CALL" },
      { text: "", toolCalls: [], usage: { input: 10, output: 0 }, stop: "MALFORMED_FUNCTION_CALL" },
    ];
    const llm: LlmClient = {
      label: "test",
      chat: async () => responses.shift()!,
    };
    const r = await reviewDocument(fakeApp(), llm, "101", "测试公文", { maxSteps: 6, toolResultChars: 4000, totalChars: 10000 });
    expect(r.card).toBeNull();
    expect(r.error).toContain("MALFORMED_FUNCTION_CALL");
    expect(r.error).toContain("空响应");
  });

  it("finish_reason=length 时提示被截断及 max_tokens", async () => {
    const responses: ChatResult[] = [
      { text: "", toolCalls: [], usage: { input: 10, output: 4096 }, stop: "length" },
      { text: "", toolCalls: [], usage: { input: 10, output: 4096 }, stop: "length" },
      { text: "", toolCalls: [], usage: { input: 10, output: 4096 }, stop: "length" },
      { text: "", toolCalls: [], usage: { input: 10, output: 4096 }, stop: "length" },
    ];
    const llm: LlmClient = {
      label: "test",
      chat: async () => responses.shift()!,
    };
    const r = await reviewDocument(fakeApp(), llm, "102", "测试公文", { maxSteps: 6, toolResultChars: 4000, totalChars: 10000 });
    expect(r.card).toBeNull();
    expect(r.error).toContain("finish_reason=length");
    expect(r.error).toContain("max_tokens");
  });
});
