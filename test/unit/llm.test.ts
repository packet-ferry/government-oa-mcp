// LLM 适配层：用本机假接口模拟 Anthropic Messages 与 OpenAI Chat Completions，验证消息转换与工具调用解析。
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLlm, type ChatMessage } from "../../src/agent/llm.js";

let server: http.Server;
let base = "";
const seen: { path: string; body: Record<string, unknown>; auth: string }[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      seen.push({ path: req.url ?? "", body, auth: String(req.headers["x-api-key"] ?? req.headers.authorization ?? "") });
      res.setHeader("content-type", "application/json");
      if ((req.url ?? "").includes("/messages")) {
        res.end(JSON.stringify({ id: "m1", type: "message", role: "assistant", model: body.model, stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 11, output_tokens: 7 }, content: [{ type: "text", text: "先读表单" }, { type: "tool_use", id: "tu_1", name: "read_document", input: {} }] }));
      } else if (body.model === "gemini-test") {
        res.end(JSON.stringify({ id: "g1", object: "chat.completion", created: 0, model: body.model, choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "g_1", type: "function", function: { name: "read_document", arguments: "{}" }, extra_content: { google: { thought_signature: "SIG_ABC" } } }] } }] }));
      } else {
        res.end(JSON.stringify({ id: "c1", object: "chat.completion", created: 0, model: body.model, usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 }, choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "search_attachment", arguments: '{"attachment_id":"1:file:2","keywords":["房管所"]}' } }] } }] }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.TEST_LLM_KEY = "test-key-123";
});

afterAll(() => server.close());

const history: ChatMessage[] = [
  { role: "user", content: "批阅 1" },
  { role: "assistant", content: "", toolCalls: [{ id: "t0", name: "read_document", arguments: {} }] },
  { role: "tool", toolCallId: "t0", name: "read_document", content: '{"title":"x"}' },
];
const tools = [{ name: "read_document", description: "读表单", parameters: { type: "object", properties: {} } }];

describe("LLM 适配层", () => {
  it("Anthropic：工具结果并入 user 消息；解析 tool_use 与用量", async () => {
    const llm = createLlm({ provider: "anthropic", model: "claude-test", base_url: base, api_key_env: "TEST_LLM_KEY", max_tokens: 100, timeout_ms: 5000 });
    const r = await llm.chat({ system: "sys", messages: history, tools });
    expect(r.toolCalls).toEqual([{ id: "tu_1", name: "read_document", arguments: {} }]);
    expect(r.text).toBe("先读表单");
    expect(r.usage).toEqual({ input: 11, output: 7 });
    const req = seen.at(-1)!;
    expect(req.auth).toBe("test-key-123");
    expect(req.body["system"]).toBe("sys");
    const msgs = req.body["messages"] as { role: string; content: { type: string }[] }[];
    expect(msgs[1]!.content[0]!.type).toBe("tool_use");
    expect(msgs[2]!.role).toBe("user");
    expect(msgs[2]!.content[0]!.type).toBe("tool_result");
  });

  it("OpenAI 兼容：system 在首位、tool 角色消息、解析 function 调用参数", async () => {
    const llm = createLlm({ provider: "openai-compatible", model: "deepseek-test", base_url: base, api_key_env: "TEST_LLM_KEY", max_tokens: 100, timeout_ms: 5000 });
    const r = await llm.chat({ system: "sys", messages: history, tools });
    expect(r.toolCalls).toEqual([{ id: "call_1", name: "search_attachment", arguments: { attachment_id: "1:file:2", keywords: ["房管所"] } }]);
    expect(r.usage).toEqual({ input: 13, output: 5 });
    const req = seen.at(-1)!;
    expect(req.auth).toBe("Bearer test-key-123");
    const msgs = req.body["messages"] as { role: string; tool_calls?: unknown[]; tool_call_id?: string }[];
    expect(msgs.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(msgs[3]!.tool_call_id).toBe("t0");
  });

  it("Gemini：工具调用的思考签名在下一轮原样带回", async () => {
    const llm = createLlm({ provider: "openai-compatible", model: "gemini-test", base_url: base, api_key_env: "TEST_LLM_KEY", max_tokens: 100, timeout_ms: 5000 });
    const r1 = await llm.chat({ system: "sys", messages: [{ role: "user", content: "批阅" }], tools });
    expect(r1.toolCalls[0]!.extra).toEqual({ extra_content: { google: { thought_signature: "SIG_ABC" } } });
    await llm.chat({ system: "sys", messages: [{ role: "user", content: "批阅" }, { role: "assistant", content: "", toolCalls: r1.toolCalls }, { role: "tool", toolCallId: "g_1", name: "read_document", content: "{}" }], tools });
    const sent = (seen.at(-1)!.body["messages"] as { tool_calls?: { extra_content?: unknown }[] }[])[2]!.tool_calls![0]!;
    expect(sent.extra_content).toEqual({ google: { thought_signature: "SIG_ABC" } });
  });

  it("缺少 API Key 环境变量时报 CONFIG_INVALID", () => {
    expect(() => createLlm({ provider: "anthropic", model: "x", api_key_env: "NO_SUCH_KEY_ENV_XYZ", max_tokens: 10, timeout_ms: 1000 })).toThrowError(/未设置大模型 API Key/);
  });

  it("toolChoice 映射到 Anthropic 与 OpenAI 兼容格式；无 toolCalls 的空 assistant 不发 null", async () => {
    const a = createLlm({ provider: "anthropic", model: "claude-test", base_url: base, api_key_env: "TEST_LLM_KEY", max_tokens: 100, timeout_ms: 5000 });
    await a.chat({ system: "sys", messages: history, tools, toolChoice: { name: "read_document" } });
    expect(seen.at(-1)!.body["tool_choice"]).toEqual({ type: "tool", name: "read_document" });

    const o = createLlm({ provider: "openai-compatible", model: "deepseek-test", base_url: base, api_key_env: "TEST_LLM_KEY", max_tokens: 100, timeout_ms: 5000, reasoning_effort: "medium" });
    await o.chat({
      system: "sys",
      messages: [
        { role: "user", content: "批阅 1" },
        { role: "assistant", content: "" },
        { role: "user", content: "继续" },
      ],
      tools,
      toolChoice: { name: "read_document" },
    });
    const req = seen.at(-1)!;
    expect(req.body["tool_choice"]).toEqual({ type: "function", function: { name: "read_document" } });
    expect(req.body["reasoning_effort"]).toBe("medium");
    const msgs = req.body["messages"] as { role: string; content: unknown }[];
    expect(msgs[2]).toEqual({ role: "assistant", content: "" });
  });
});
