#!/usr/bin/env node
// 存量政策知识库一键迁移脚本：将本地 state.sqlite 中的 kb_docs（含全文切片）幂等同步到 Open Notebook。
// 用法：node --disable-warning=ExperimentalWarning scripts/migrate-kb-to-notebook.mjs
import { App } from "../dist/src/app.js";

const app = new App();
try {
  if (!app.config.notebook.enabled) {
    console.error("[migrate] notebook.enabled 为 false，请先在 config.json 启用并配置 notebook.base_url。");
    process.exit(1);
  }
  const status = await app.notebook.status();
  if (!status.reachable) {
    console.error(`[migrate] 无法连接 Open Notebook（${status.base_url}）：${status.error || "unreachable"}`);
    process.exit(1);
  }
  console.log(`[migrate] 已连接 Open Notebook：${status.base_url}`);
  const result = await app.notebook.migrateExistingKbDocs();
  console.log(JSON.stringify(result, null, 2));
  if (result.errors.length) process.exitCode = 2;
} finally {
  app.close();
}
