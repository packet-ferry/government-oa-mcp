// MCP stdio 冒烟：initialize → tools/list → 调用只读工具；同时检查 stdout 只有协议消息。
import { spawn } from "node:child_process";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
const entry = path.join(root, "dist", "src", "index.js");

async function rawStdoutCheck(env: Record<string, string>): Promise<{ lines: number; nonJson: string[] }> {
  // 直接起进程发 initialize，收集 stdout 每一行，确认都是 JSON-RPC
  const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", entry], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d.toString()));
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  await new Promise((r) => setTimeout(r, 1500));
  p.stdin.end();
  await new Promise((r) => p.once("exit", r));
  const lines = out.split("\n").filter(Boolean);
  const nonJson = lines.filter((l) => {
    try {
      return JSON.parse(l).jsonrpc !== "2.0";
    } catch {
      return true;
    }
  });
  return { lines: lines.length, nonJson };
}

export async function smoke(env: Record<string, string>, callLive: boolean) {
  const raw = await rawStdoutCheck(env);
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", entry], env: { ...(process.env as Record<string, string>), ...env }, stderr: "pipe" });
  const client = new Client({ name: "smoke", version: "0.0.1" });
  await client.connect(transport);
  const tools = await client.listTools();
  const prompts = await client.listPrompts();
  const resources = await client.listResources();
  const ctx = await client.callTool({ name: "get_processing_context", arguments: {} });
  const bad = await client.callTool({ name: "read_document", arguments: { request_id: "abc" } }).catch((e: Error) => ({ protocolError: e.message }));
  const live = callLive ? await client.callTool({ name: "check_connection", arguments: {} }) : null;
  await client.close();
  return {
    stdout_lines: raw.lines,
    stdout_non_protocol: raw.nonJson,
    tools: tools.tools.map((t) => t.name),
    prompts: prompts.prompts.map((p) => p.name),
    resources: resources.resources.map((r) => r.uri),
    context_ok: !ctx.isError,
    invalid_arg: bad,
    live: live ? (live.structuredContent as Record<string, unknown>)?.overall ?? live : null,
  };
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const dataDir = process.argv[2] ?? path.join(root, "data-smoke");
  smoke({ OA_MCP_DATA_DIR: dataDir }, process.argv.includes("--live")).then((r) => console.log(JSON.stringify(r, null, 1)));
}
