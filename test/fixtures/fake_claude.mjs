#!/usr/bin/env node
// 测试用假 Claude Code：校验关键参数，按 --mcp-config 启动锁定公文的只读 MCP 并真实调用工具，
// 然后以 `claude -p --output-format json` 的格式输出结果（含 structured_output）。
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const argv = process.argv.slice(2);
const val = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
const checks = {
  print: argv.includes("-p"),
  tools_empty: val("--tools") === "",
  strict: argv.includes("--strict-mcp-config"),
  no_settings: val("--setting-sources") === "",
  allowed: val("--allowedTools"),
  env_has_api_key: !!process.env.ANTHROPIC_API_KEY,
};
const mcp = JSON.parse(readFileSync(val("--mcp-config"), "utf8")).mcpServers.oa;
const client = new Client({ name: "fake-claude", version: "0" });
await client.connect(new StdioClientTransport({ command: mcp.command, args: mcp.args, env: { ...process.env, ...mcp.env }, stderr: "ignore" }));
const tools = (await client.listTools()).tools.map((t) => t.name).sort();
const text = (r) => r.content.map((c) => c.text).join("");
const schema = JSON.parse(val("--json-schema"));
let structured;
if (schema.properties.answer) {
  structured = { answer: `问题已收到（${val("-p").slice(-10)}）`, revised_opinion: "已阅。请房管所跟进。" };
} else {
  const doc = JSON.parse(text(await client.callTool({ name: "read_document", arguments: {} })));
  const other = text(await client.callTool({ name: "read_attachment", arguments: { attachment_id: "99999999:file:1" } }));
  let attText = "";
  if (doc.attachments[0]) attText = text(await client.callTool({ name: "read_attachment", arguments: { attachment_id: doc.attachments[0].attachment_id } }));
  const hit = attText.includes("房管所");
  structured = {
    summary: `【${doc.title}】${JSON.stringify({ checks, tools, cross_doc_refused: other.includes("不属于当前公文") })}`,
    relevance: { units: hit ? ["房管所"] : [], has_task: hit, reason: hit ? "附件要求房管所落实" : "无具体任务" },
    evidence: hit ? [{ source: "附件", location: "p1", quote: "请房管所牵头落实" }] : [],
    opinion: hit ? "同意拟办意见。请房管所牵头落实。" : "已阅。",
    completeness_notes: "已完整读取",
    needs_human_check: [],
  };
}
await client.close();
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 3, result: JSON.stringify(structured), structured_output: structured, usage: { input_tokens: 100, output_tokens: 20 } }) + "\n");
