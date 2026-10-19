#!/usr/bin/env node
// stdio 入口：stdout 只输出 MCP 协议消息；任何日志走 stderr。
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { App } from "./app.js";
import { log } from "./core/log.js";
import { buildServer } from "./mcp/server.js";
import { buildReviewServer } from "./mcp/review-scope.js";
import { buildKnowledgeServer } from "./mcp/knowledge.js";

// 防止依赖库误写 stdout 污染协议流
console.log = (...args: unknown[]) => process.stderr.write(args.map(String).join(" ") + "\n");
console.info = console.log;
console.debug = console.log;

async function main(): Promise<void> {
  const app = new App();
  // 批阅专用模式：只读工具、锁定一件公文（由 Web 工作台为 Claude Code 无头模式启动）
  const scope = process.env.OA_MCP_REVIEW_SCOPE;
  if (scope !== undefined && !/^\d{4,12}$/.test(scope)) throw new Error("OA_MCP_REVIEW_SCOPE 必须是 request ID");
  const server = scope ? buildReviewServer(app, scope) : process.env.OA_MCP_KB_SCOPE === "1" ? buildKnowledgeServer(app) : buildServer(app);
  const transport = new StdioServerTransport();
  let closing = false;
  const shutdown = async (reason: string) => {
    if (closing) return;
    closing = true;
    log.info("shutting down", { reason });
    await server.close().catch(() => undefined);
    await app.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.stdin.on("close", () => void shutdown("stdin closed"));
  await server.connect(transport);
  log.info("government-oa-mcp started", { data_dir: app.config.data_dir });
}

main().catch((e) => {
  process.stderr.write(`启动失败：${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
