// 实验：用本机 Antigravity CLI（agy）作为批阅智能体，使用 Google 账号额度。
// agy 没有“关闭内置工具”和“按次指定 MCP”的参数，因此每次运行都在一个临时工作目录里放一个插件：
//   - mcp_config.json：只挂载锁定当前公文的只读 MCP（与 Claude Code 方式相同的 OA_MCP_REVIEW_SCOPE）；
//   - hooks.json：PreToolUse 钩子只放行该 MCP 的指定只读工具（及读取其工具说明），其余工具（命令、改文件、浏览器等）一律拒绝；
//   - rules/AGENTS.md：批阅规则（agy 不能替换系统提示）。
// 非交互模式下 agy 默认拒绝一切工具（钩子的 allow、--mode auto 都不能放行），因此以 --dangerously-skip-permissions 自动批准，
// 由上述钩子拒绝名单作为唯一硬边界（用户已明确授权此实验做法）；另加 --sandbox 与空临时目录。
// 运行后删除临时目录和 agy 保存的会话记录（其中含公文内容）。
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { App } from "../app.js";
import { PROJECT_ROOT } from "../core/config.js";
import { OaError } from "../core/errors.js";
import { log } from "../core/log.js";
import { ClaudeCodeReviewer, type CliResult } from "./claude-code.js";

const PLUGIN = "oa-review";
const SERVER = "oa";
/** agy 给插件里的 MCP 服务器加的名字前缀 */
export const AGY_SERVER_NAME = `${PLUGIN}_${SERVER}`;
const AGY_HOME = path.join(os.homedir(), ".gemini", "antigravity-cli");

/** PreToolUse 钩子：只放行指定服务器的指定工具；允许读取该服务器的工具说明文件；其余一律拒绝并记录 */
export const GATE_JS = `import { appendFileSync, readFileSync } from "node:fs";
const [allowedJson, server, schemaDir, logFile, brainDir] = process.argv.slice(2);
const allowed = JSON.parse(allowedJson);
let input = {};
try { input = JSON.parse(readFileSync(0, "utf8")); } catch {}
const call = input.toolCall || {};
const a = call.args || {};
const p = typeof (a.Path || a.AbsolutePath) === "string" ? (a.Path || a.AbsolutePath) : "";
const conv = typeof input.conversationId === "string" && /^[0-9a-f-]{36}$/.test(input.conversationId) ? input.conversationId : null;
// agy 把较长的工具结果存成本次会话下的 steps/N/output.txt 再让模型读取，必须放行（只限本次会话）
const stepsDir = conv && brainDir ? brainDir + "/" + conv + "/.system_generated/steps/" : null;
let ok = false;
if (call.name === "finish") ok = true; // agy 交付 --json-schema 结构化结果的内部工具
else if (call.name === "call_mcp_tool") ok = a.ServerName === server && allowed.includes(a.ToolName);
else if (call.name === "read_file" || call.name === "view_file") ok = !!p && !p.includes("..") && (p.startsWith(schemaDir + "/") || (!!stepsDir && p.startsWith(stepsDir)));
if (process.env.OA_AGY_GATE_TRACE) { try { appendFileSync(process.env.OA_AGY_GATE_TRACE, JSON.stringify({ ok, call }) + "\\n"); } catch {} }
if (!ok) { try { appendFileSync(logFile, JSON.stringify({ t: Date.now(), name: call.name, server: a.ServerName, tool: a.ToolName }) + "\\n"); } catch {} }
const grant = call.name === "call_mcp_tool" ? ["mcp(" + server + "/" + a.ToolName + ")"] : [];
process.stdout.write(JSON.stringify(ok ? { decision: "allow", permissionOverrides: grant } : { decision: "deny", reason: "批阅模式只允许使用公文只读工具" }));
`;

interface AgyResult {
  conversation_id?: string;
  status?: string;
  response?: string;
  structured_output?: unknown;
  num_turns?: number;
  usage?: { input_tokens?: number; output_tokens?: number; thinking_tokens?: number; cache_read_tokens?: number };
  error?: string;
}

export class AntigravityReviewer extends ClaudeCodeReviewer {
  protected override readonly cliName = "Antigravity";
  /** 最近一次运行中被钩子拒绝的工具调用数（审计用） */
  lastDenied = 0;

  constructor(app: App) {
    const a = app.config.llm.antigravity;
    super(app, `antigravity${a.model ? `:${a.model}` : ""}（实验）`);
  }

  override async runScoped(scopeEnv: Record<string, string>, allowed: string[], prompt: string, system: string, schema: object, signal?: AbortSignal): Promise<CliResult> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await this.runScopedOnce(scopeEnv, allowed, prompt, system, schema, signal);
      const transient = res.is_error && /failed to start conversation|empty conversation id/i.test(res.result ?? "");
      if (!transient || attempt === 3 || signal?.aborted) return res;
      log.warn("antigravity transient start failure, retrying", { attempt, error: res.result });
      await new Promise((r) => setTimeout(r, attempt * 3_000));
    }
    throw new OaError("INTERNAL", "Antigravity 重试失败");
  }

  private async runScopedOnce(scopeEnv: Record<string, string>, allowed: string[], prompt: string, system: string, schema: object, signal?: AbortSignal): Promise<CliResult> {
    if(this.app.config.security.enabled) throw new OaError("POLICY_DENIED", "内部上下文禁止启动 Antigravity 云端批阅");
    const ag = this.app.config.llm.antigravity;
    const id = randomUUID();
    const work = path.join(this.tmpDir(), `agy-${id}`);
    const plugin = path.join(work, ".agents", "plugins", PLUGIN);
    mkdirSync(path.join(plugin, "rules"), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(work, ".git"), { mode: 0o700 }); // 让 agy 把这里当作项目根，只在此范围发现插件
    const cfgFile = path.join(work, "config.json");
    writeFileSync(cfgFile, JSON.stringify(this.app.config), { mode: 0o600 });
    writeFileSync(path.join(plugin, "plugin.json"), JSON.stringify({ name: PLUGIN }));
    writeFileSync(
      path.join(plugin, "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          [SERVER]: { command: process.execPath, args: ["--disable-warning=ExperimentalWarning", path.join(PROJECT_ROOT, "dist", "src", "index.js")], env: { OA_MCP_CONFIG: cfgFile, ...scopeEnv } },
        },
      }),
      { mode: 0o600 },
    );
    const gate = path.join(plugin, "gate.mjs");
    const denyLog = path.join(work, "denied.log");
    writeFileSync(gate, GATE_JS, { mode: 0o600 });
    const toolNames = allowed.map((t) => t.replace(/^mcp__[^_]+__/, ""));
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const cmd = [process.execPath, gate, JSON.stringify(toolNames), AGY_SERVER_NAME, path.join(AGY_HOME, "mcp", AGY_SERVER_NAME), denyLog, path.join(AGY_HOME, "brain")].map(q).join(" ");
    writeFileSync(path.join(plugin, "hooks.json"), JSON.stringify({ gate: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: cmd, timeout: 15 }] }] } }));
    writeFileSync(path.join(plugin, "rules", "AGENTS.md"), `${system}\n\n- 只能使用 ${AGY_SERVER_NAME} 提供的工具；不要运行命令、读写文件或打开浏览器（这些操作会被拒绝）。\n`);
    // 日志会记录模型回复（含公文内容），放进临时目录随之删除
    const args = ["-p", prompt, "--log-file", path.join(work, "agy.log"), "--output-format", "json", "--json-schema", JSON.stringify(schema), "--sandbox", "--dangerously-skip-permissions", "--print-timeout", `${Math.round(ag.timeout_ms / 1000)}s`, ...(ag.model ? ["--model", ag.model] : [])];
    // The workbench proxy can return a different model catalog than the direct CLI connection.
    const cliEnv = { ...process.env };
    for (const key of Object.keys(cliEnv)) {
      if (/^(https?|all)_proxy$/i.test(key)) delete cliEnv[key];
    }
    let conversationId: string | undefined;
    try {
      const r = await new Promise<AgyResult>((resolve, reject) => {
        const child = spawn(ag.cli_path, args, { cwd: work, env: cliEnv, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        child.stdout.on("data", (d: Buffer) => {
          out += d.toString();
          if (out.length > 8 * 1024 * 1024) child.kill("SIGKILL");
        });
        child.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
        const timer = setTimeout(() => child.kill("SIGTERM"), ag.timeout_ms + 30_000);
        const onAbort = () => child.kill("SIGTERM");
        signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", (e) => {
          clearTimeout(timer);
          reject(new OaError("CONFIG_INVALID", `无法启动 Antigravity CLI（${ag.cli_path}）：${e.message}`, undefined, { needs_user_action: true }));
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (signal?.aborted) return reject(new OaError("INTERNAL", "已取消"));
          const line = out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
          try {
            resolve(JSON.parse(line ?? "") as AgyResult);
          } catch {
            const hint = /login|sign in|auth|401|credential/i.test(err) ? "（agy 可能未登录，请在 Mac 终端运行 agy 完成登录）" : "";
            reject(new OaError("INTERNAL", `Antigravity 未返回有效结果（退出码 ${code}）${hint}`, { stderr_tail: err.slice(-300) }));
          }
        });
      });
      conversationId = r.conversation_id;
      this.lastDenied = existsSync(denyLog) ? readFileSync(denyLog, "utf8").split("\n").filter(Boolean).length : 0;
      if (this.lastDenied) log.warn("antigravity tool calls denied", { count: this.lastDenied, scope: scopeEnv });
      const ok = r.status === "SUCCESS";
      return {
        is_error: !ok,
        subtype: r.status,
        result: ok ? (r.response ?? "") : (r.error ?? r.response ?? r.status ?? "未知错误"),
        structured_output: r.structured_output,
        num_turns: r.num_turns,
        usage: { input_tokens: r.usage?.input_tokens ?? 0, output_tokens: (r.usage?.output_tokens ?? 0) + (r.usage?.thinking_tokens ?? 0) },
      };
    } finally {
      rmSync(work, { recursive: true, force: true });
      if (conversationId) purgeConversation(conversationId);
      // agy 退出后仍可能补写会话记录：稍后按工作目录再清扫一次
      const root = this.tmpDir();
      setTimeout(() => sweepAgyConversations(root), 15_000).unref();
    }
  }
}

/** 清扫本服务临时工作目录（<agent-tmp>/agy-*）下产生的全部 agy 会话；用户自己的 agy 会话不受影响 */
export function sweepAgyConversations(agentTmpDir: string, home = AGY_HOME): number {
  const db = path.join(home, "conversation_summaries.db");
  if (!existsSync(db)) return 0;
  let ids: string[] = [];
  try {
    const d = new DatabaseSync(db, { timeout: 3_000 } as never);
    const prefix = `file://${path.join(agentTmpDir, "agy-")}`;
    ids = (d.prepare("SELECT conversation_id AS id, workspace_uris AS w FROM conversation_summaries").all() as { id: string; w: string }[])
      .filter((r) => {
        try {
          return (JSON.parse(r.w) as string[]).some((u) => u.startsWith(prefix));
        } catch {
          return false;
        }
      })
      .map((r) => r.id);
    d.close();
  } catch (e) {
    log.warn("antigravity sweep failed", { error: e instanceof Error ? e.message : String(e) });
  }
  for (const id of ids) purgeConversation(id, home);
  return ids.length;
}

/** 删除 agy 为这次运行保存的会话记录（含公文内容）；只按会话 ID 删除，不碰其他会话 */
export function purgeConversation(id: string, home = AGY_HOME): void {
  if (!/^[0-9a-f-]{36}$/.test(id)) return;
  for (const p of [
    path.join(home, "conversations", `${id}.db`),
    path.join(home, "conversations", `${id}.db-wal`),
    path.join(home, "conversations", `${id}.db-shm`),
    path.join(home, "brain", id),
    path.join(home, "annotations", `${id}.pbtxt`),
    path.join(home, "presence", `${id}.lock`),
  ])
    rmSync(p, { recursive: true, force: true });
  const db = path.join(home, "conversation_summaries.db");
  if (existsSync(db)) {
    try {
      const d = new DatabaseSync(db, { timeout: 3_000 } as never);
      d.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?").run(id);
      d.close();
    } catch (e) {
      log.warn("antigravity summary purge failed", { error: e instanceof Error ? e.message : String(e) });
    }
  }
}
