// MCP 标准客户端握手、工具列表、调用；stdout 不得有非协议输出；重启后配置与缓存仍在。
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { smoke } from "./stdio-smoke.js";

describe("MCP stdio", () => {
  it("initialize / tools/list / 调用成功，stdout 只有协议消息", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oa-smoke-"));
    const r = await smoke({ OA_MCP_DATA_DIR: dir, OA_MCP_CDP_ENDPOINT: "http://127.0.0.1:9" }, false);
    expect(r.stdout_non_protocol).toEqual([]);
    expect(r.stdout_lines).toBeGreaterThanOrEqual(2);
    expect(r.tools).toHaveLength(16);
    expect(r.tools).toEqual(expect.arrayContaining(["search_knowledge", "read_knowledge", "list_tasks"]));
    expect(r.tools).toContain("request_login");
    expect(r.prompts).toContain("process_pending_batch");
    expect(r.resources).toContain("oa://context");
    expect(r.context_ok).toBe(true);
    const again = await smoke({ OA_MCP_DATA_DIR: dir, OA_MCP_CDP_ENDPOINT: "http://127.0.0.1:9" }, false);
    expect(again.context_ok).toBe(true);
  });
});
