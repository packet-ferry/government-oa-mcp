import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import { defaultConfig } from "../../src/core/config.js";
import { WebServer } from "../../src/web/server.js";
import { Workbench } from "../../src/web/workbench.js";

const cleanup: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  delete process.env.OA_MCP_CONFIG;
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function startFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oa-ui-stage1-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const cfgPath = path.join(dir, "config.json");
  writeFileSync(cfgPath, "{}\n", { mode: 0o600 });
  process.env.OA_MCP_CONFIG = cfgPath;

  const cfg = defaultConfig();
  cfg.data_dir = dir;
  cfg.web.allowed_logins = ["tester@example.com"];
  const app = new App({ config: cfg });
  cleanup.push(() => app.close());
  const wb = new Workbench(app);
  const server = new WebServer(app, wb);
  const port = await server.start(0);
  cleanup.push(() => server.stop());
  const localToken = readFileSync(path.join(dir, "secrets", "local-token"), "utf8").trim();
  return { base: `http://127.0.0.1:${port}`, headers: { "X-OA-Local-Token": localToken } };
}

describe("第一阶段：现代设计系统底座与模块化静态资源", () => {
  it("安全提供 /styles/* 与 /js/* 静态资源并拒绝越权或路径穿越", async () => {
    const { base, headers } = await startFixture();

    const tokensRes = await fetch(`${base}/styles/tokens.css`, { headers });
    expect(tokensRes.status).toBe(200);
    expect(tokensRes.headers.get("content-type")).toContain("text/css");
    const tokensCss = await tokensRes.text();
    expect(tokensCss).toContain('data-theme="frost"');
    expect(tokensCss).toContain('data-theme="sage"');
    expect(tokensCss).toContain('data-theme="dark"');

    const compRes = await fetch(`${base}/styles/components.css`, { headers });
    expect(compRes.status).toBe(200);

    const uiRes = await fetch(`${base}/js/ui.js`, { headers });
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get("content-type")).toContain("text/javascript");

    const revCss = await fetch(`${base}/styles/review.css`, { headers });
    expect(revCss.status).toBe(200);
    const revJs = await fetch(`${base}/js/review.js`, { headers });
    expect(revJs.status).toBe(200);
    const asstCss = await fetch(`${base}/styles/assistant.css`, { headers });
    expect(asstCss.status).toBe(200);
    const twCss = await fetch(`${base}/styles/tasks-weekly.css`, { headers });
    expect(twCss.status).toBe(200);

    // 路径穿越、多级子目录、错误后缀、不存在文件一律 404
    for (const bad of ["/styles/..%2fpackage.json", "/js/..%2f..%2fpackage.json", "/styles/sub/tokens.css", "/styles/tokens.js", "/js/tokens.css", "/js/not-found.js", "/styles/UPPER.css"]) {
      const r = await fetch(`${base}${bad}`, { headers });
      expect(r.status).toBe(404);
    }
  });

  it("首页接入三套主题（默认晴空蓝）、毛玻璃顶栏、移动底栏与全局弹窗/提醒容器", async () => {
    const { base, headers } = await startFixture();
    const html = await fetch(`${base}/`, { headers }).then((r) => r.text());

    expect(html).toContain('data-theme="frost"');
    expect(html).toContain('href="/styles/tokens.css"');
    expect(html).toContain('href="/styles/components.css"');
    expect(html).toContain('src="/js/ui.js"');
    expect(html).toContain('id="btn-notif"');
    expect(html).toContain('id="toast-stack"');
    expect(html).toContain('id="modal-backdrop"');
    expect(html).toContain('class="mobile-bar"');
    expect(html).toContain('id="sec-appearance"');
    expect(html).toContain('data-theme-pick="frost"');
    expect(html).toContain('data-theme-pick="sage"');
    expect(html).toContain('data-theme-pick="dark"');
    // 第二阶段：主从批阅工作区结构与资源
    expect(html).toContain('href="/styles/review.css"');
    expect(html).toContain('src="/js/review.js"');
    expect(html).toContain('id="review-split"');
    expect(html).toContain('id="review-filters"');
    expect(html).toContain('id="r-pick-notask"');
    expect(html).toContain('id="r-search"');
    expect(html).not.toContain('id="card-tpl"');
    // 第三阶段：素材与录音 + 知识库云端分卷整合
    expect(html).toContain('href="/styles/assistant.css"');
    expect(html).toContain("素材与录音");
    expect(html).toContain('data-kb-tab="local"');
    expect(html).toContain('data-kb-tab="cloud"');
    expect(html).toContain('id="kb-volumes"');
    // 第四阶段：督办 KPI 卡、行内操作与周报/模型用量双子页签
    expect(html).toContain('href="/styles/tasks-weekly.css"');
    expect(html).toContain('id="tasks-kpi"');
    expect(html).toContain('data-t-status="open"');
    expect(html).toContain('data-weekly-tab="report"');
    expect(html).toContain('data-weekly-tab="usage"');
  });
});
