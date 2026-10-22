// Antigravity（agy）实验接入：钩子只放行指定 MCP 只读工具与结构化结果；会话清理只删本服务临时目录产生的会话。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { AGY_SERVER_NAME, GATE_JS, purgeConversation, sweepAgyConversations } from "../../src/agent/antigravity.js";

const dir = mkdtempSync(path.join(os.tmpdir(), "oa-agy-"));
const gate = path.join(dir, "gate.mjs");
writeFileSync(gate, GATE_JS);
const schemaDir = path.join(dir, "mcp", AGY_SERVER_NAME);
const denyLog = path.join(dir, "denied.log");

const brain = path.join(dir, "brain");
const CONV = "33333333-3333-3333-3333-333333333333";
function decide(toolCall: unknown): string {
  const r = spawnSync(process.execPath, [gate, JSON.stringify(["read_document", "read_attachment"]), AGY_SERVER_NAME, schemaDir, denyLog, brain], { input: JSON.stringify({ toolCall, conversationId: CONV }), encoding: "utf8" });
  return (JSON.parse(r.stdout) as { decision: string }).decision;
}

describe("Antigravity 钩子", () => {
  it("只放行本服务器的指定工具、读取其工具说明和结构化结果，其余一律拒绝并记录", () => {
    expect(decide({ name: "call_mcp_tool", args: { ServerName: AGY_SERVER_NAME, ToolName: "read_document" } })).toBe("allow");
    expect(decide({ name: "call_mcp_tool", args: { ServerName: AGY_SERVER_NAME, ToolName: "search_attachment" } })).toBe("deny");
    expect(decide({ name: "call_mcp_tool", args: { ServerName: "other_server", ToolName: "read_document" } })).toBe("deny");
    expect(decide({ name: "read_file", args: { Path: `${schemaDir}/read_document.json` } })).toBe("allow");
    expect(decide({ name: "read_file", args: { Path: `${schemaDir}/../../secret` } })).toBe("deny");
    expect(decide({ name: "read_file", args: { Path: "/etc/hosts" } })).toBe("deny");
    expect(decide({ name: "finish", args: {} })).toBe("allow");
    // agy 把长工具结果存在本次会话的 steps 目录：只放行本会话
    expect(decide({ name: "read_file", args: { Path: `${brain}/${CONV}/.system_generated/steps/4/output.txt` } })).toBe("allow");
    expect(decide({ name: "read_file", args: { Path: `${brain}/44444444-4444-4444-4444-444444444444/.system_generated/steps/4/output.txt` } })).toBe("deny");
    for (const name of ["run_command", "write_file", "write_to_file", "browser_open", "read_url", "list_dir"]) expect(decide({ name, args: {} })).toBe("deny");
    expect(decide({})).toBe("deny");
    expect(readFileSync(denyLog, "utf8").split("\n").filter(Boolean).length).toBe(12);
  });
});

describe("Antigravity 会话清理", () => {
  it("只删除工作目录在本服务临时目录下的会话；用户自己的会话不动", () => {
    const home = path.join(dir, "home");
    for (const d of ["conversations", "brain", "annotations", "presence"]) mkdirSync(path.join(home, d), { recursive: true });
    const mine = "11111111-1111-1111-1111-111111111111";
    const theirs = "22222222-2222-2222-2222-222222222222";
    for (const id of [mine, theirs]) {
      writeFileSync(path.join(home, "conversations", `${id}.db`), "x");
      mkdirSync(path.join(home, "brain", id));
      writeFileSync(path.join(home, "annotations", `${id}.pbtxt`), "x");
    }
    const db = new DatabaseSync(path.join(home, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, workspace_uris text)");
    const tmp = "/Users/x/oa/data/agent-tmp";
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run(mine, JSON.stringify([`file://${tmp}/agy-abc`]));
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run(theirs, JSON.stringify(["file:///Users/x/oa"]));
    db.close();
    expect(sweepAgyConversations(tmp, home)).toBe(1);
    expect(existsSync(path.join(home, "conversations", `${mine}.db`))).toBe(false);
    expect(existsSync(path.join(home, "brain", mine))).toBe(false);
    expect(existsSync(path.join(home, "conversations", `${theirs}.db`))).toBe(true);
    expect(existsSync(path.join(home, "brain", theirs))).toBe(true);
    const left = new DatabaseSync(path.join(home, "conversation_summaries.db")).prepare("SELECT conversation_id FROM conversation_summaries").all();
    expect(left).toEqual([{ conversation_id: theirs }]);
    purgeConversation("../../etc", home); // 非法 ID 不处理
  });
});
