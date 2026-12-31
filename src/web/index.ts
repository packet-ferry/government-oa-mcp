#!/usr/bin/env node
import { startAssistantBroker } from "../mcp/assistant-broker.js";
// 批阅工作台入口：npm run web。常驻运行（建议 launchd），经 `tailscale serve` 对 tailnet 提供 HTTPS。
import { App } from "../app.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { log } from "../core/log.js";
import { today } from "../memory/store.js";
import { sweepAgyConversations } from "../agent/antigravity.js";
import { WebServer } from "./server.js";
import { Notifier } from "../push/notifier.js";
import { Workbench } from "./workbench.js";

async function main(): Promise<void> {
  const app = new App();
  if (!app.config.web.allowed_logins.length) {
    process.stderr.write("配置缺少 web.allowed_logins（允许访问的 Tailscale 登录名），服务将拒绝所有请求。\n");
  }
  app.startAssistant();
  app.startOaKeepAlive();
  const broker = process.env.OA_ASSISTANT_SOCKET ? await startAssistantBroker(app, process.env.OA_ASSISTANT_SOCKET) : null;
  const wb = new Workbench(app);
  const server = new WebServer(app, wb);
  const notifier = new Notifier(app, wb, wb.devices);
  notifier.start();
  server.notifier = notifier;
  const port = await server.start();
  process.stderr.write(`批阅工作台已启动：http://127.0.0.1:${port}（请用 tailscale serve 暴露给 tailnet）\n`);
  // 每日备份：启动时及每小时检查一次，当天没有备份就做一份
  const backupIfDue = () => {
    try {
      const dir = app.config.backup.dir || path.join(app.config.data_dir, "backups");
      if (!existsSync(path.join(dir, `state-${today()}.sqlite`))) log.info("backup done", { file: app.memory.backup() });
    } catch (e) {
      log.error("backup failed", { error: e instanceof Error ? e.message : String(e) });
    }
  };
  backupIfDue();
  // 清理 Antigravity 实验运行可能残留的会话记录（只清本服务临时目录下产生的）
  try {
    const n = sweepAgyConversations(path.join(app.config.data_dir, "agent-tmp"));
    if (n) log.info("antigravity conversations swept", { count: n });
  } catch {
    /* 忽略 */
  }
  const publishTasks = () => void app.googleTasks.publish().catch(() => log.warn("Google Tasks export pending"));
  const tasksTimer = setInterval(publishTasks, 30_000);
  tasksTimer.unref();
  publishTasks();
  const backupTimer = setInterval(backupIfDue, 3_600_000);
  backupTimer.unref();
  const shutdown = async (reason: string) => {
    log.info("web shutting down", { reason });
    clearInterval(tasksTimer);
    notifier.stop();
    await app.googleTasks.publish().catch(() => undefined);
    await broker?.close();
    await server.stop().catch(() => undefined);
    await app.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((e) => {
  process.stderr.write(`启动失败：${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
