#!/usr/bin/env node
// 批阅工作台入口：npm run web。常驻运行（建议 launchd），经 `tailscale serve` 对 tailnet 提供 HTTPS。
import { App } from "../app.js";
import { log } from "../core/log.js";
import { WebServer } from "./server.js";
import { Workbench } from "./workbench.js";

async function main(): Promise<void> {
  const app = new App();
  if (!app.config.web.allowed_logins.length) {
    process.stderr.write("配置缺少 web.allowed_logins（允许访问的 Tailscale 登录名），服务将拒绝所有请求。\n");
  }
  const wb = new Workbench(app);
  const server = new WebServer(app, wb);
  const port = await server.start();
  process.stderr.write(`批阅工作台已启动：http://127.0.0.1:${port}（请用 tailscale serve 暴露给 tailnet）\n`);
  const shutdown = async (reason: string) => {
    log.info("web shutting down", { reason });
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
