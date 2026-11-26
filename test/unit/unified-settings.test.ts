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
  const dir = mkdtempSync(path.join(os.tmpdir(), "oa-unified-settings-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const cfgPath = path.join(dir, "config.json");
  writeFileSync(cfgPath, "{}\n", { mode: 0o600 });
  process.env.OA_MCP_CONFIG = cfgPath;

  const cfg = defaultConfig();
  cfg.data_dir = dir;
  cfg.web.allowed_logins = ["tester@example.com"];
  cfg.web.allowed_origins = ["https://oa.tailnet.ts.net"];
  cfg.audio.inboxes = { bean: path.join(dir, "bean") };
  cfg.security.processing_mode = "non_sensitive";
  cfg.push.enabled = true;
  cfg.push.daily_at = "09:00";

  const app = new App({ config: cfg });
  cleanup.push(() => app.close());
  const wb = new Workbench(app);
  const server = new WebServer(app, wb);
  const port = await server.start(0);
  cleanup.push(() => server.stop());
  const base = `http://127.0.0.1:${port}`;
  const localToken = readFileSync(path.join(dir, "secrets", "local-token"), "utf8").trim();
  return { base, dir, localToken };
}

describe("统一设置页与配置接口", () => {
  it("返回完整只读系统状态、统一管理所有密钥且绝不回显明文", async () => {
    const { base, localToken } = await startFixture();

    const tsSess = await fetch(`${base}/api/session`, { headers: { "Tailscale-User-Login": "tester@example.com" } }).then((r) => r.json());
    expect(tsSess.local).toBe(false);

    const localSess = await fetch(`${base}/api/session`, { headers: { "X-OA-Local-Token": localToken } }).then((r) => r.json());
    expect(localSess.local).toBe(true);

    const initView = await fetch(`${base}/api/settings`, { headers: { "X-OA-Local-Token": localToken } }).then((r) => r.json());
    expect(initView.keys).toMatchObject({
      ANTHROPIC_API_KEY: expect.any(String),
      GEMINI_API_KEY: expect.any(String),
      DEEPSEEK_API_KEY: expect.any(String),
      DASHSCOPE_API_KEY: expect.any(String),
      OPENAI_API_KEY: expect.any(String),
    });
    expect(initView.system).toMatchObject({
      security: { enabled: false, processing_mode: "non_sensitive" },
      audio: { enabled: false, inboxes: ["bean"] },
      push: { enabled: true, daily_at: "09:00" },
      backup: { keep: 30 },
    });

    const saved = await fetch(`${base}/api/settings/key`, {
      method: "POST",
      headers: { "X-OA-Local-Token": localToken, "Content-Type": "application/json" },
      body: JSON.stringify({ env: "CUSTOM_UNIT_KEY", key: "secret-value-xyz" }),
    }).then((r) => r.json());
    expect(saved.keys["CUSTOM_UNIT_KEY"]).toBe("saved");
    expect(JSON.stringify(saved)).not.toContain("secret-value-xyz");

    const cleared = await fetch(`${base}/api/settings/key`, {
      method: "POST",
      headers: { "X-OA-Local-Token": localToken, "Content-Type": "application/json" },
      body: JSON.stringify({ env: "CUSTOM_UNIT_KEY", key: "" }),
    }).then((r) => r.json());
    expect(cleared.keys["CUSTOM_UNIT_KEY"]).toBeUndefined();

    // 越权修改安全或内网边界字段仍被拒绝
    for (const bad of [{ security: { enabled: true } }, { internal_llm: { model: "x" } }, { oa: { base_url: "http://evil.invalid" } }]) {
      const r = await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { "X-OA-Local-Token": localToken, "Content-Type": "application/json" },
        body: JSON.stringify(bad),
      });
      expect(r.status).toBe(400);
    }
  });

  it("前端将所有分散配置统一集中到设置页，并移除原分散表单", async () => {
    const { base, localToken } = await startFixture();
    const headers = { "X-OA-Local-Token": localToken };
    const [html, assistantJs, memoryJs] = await Promise.all([
      fetch(`${base}/`, { headers }).then((r) => r.text()),
      fetch(`${base}/assistant.js`, { headers }).then((r) => r.text()),
      fetch(`${base}/memory.js`, { headers }).then((r) => r.text()),
    ]);

    // 统一设置页签与 6 大分区齐全，旧浮层已移除
    expect(html).toContain('data-view="settings"');
    expect(html).toContain('id="view-settings"');
    expect(html).not.toContain('id="settings-panel"');
    for (const id of ["sec-model", "sec-keys", "sec-context", "sec-ocr", "sec-google", "sec-devices", "sec-calendar", "sec-system"]) {
      expect(html).toContain(`id="${id}"`);
    }

    // 督办页不再夹带 Google Tasks 授权和日历订阅表单，改为跳转统一设置页
    const tasksSlice = html.slice(html.indexOf('id="view-tasks"'), html.indexOf('id="view-kb"'));
    expect(tasksSlice).not.toContain('id="cal-copy"');
    expect(tasksSlice).not.toContain('id="tasks-google-connect"');
    expect(tasksSlice).toContain('id="tasks-open-google"');
    expect(tasksSlice).toContain('id="tasks-open-cal"');
    expect(memoryJs).toContain('OA.openSettings("sec-google")');
    expect(memoryJs).toContain('OA.openSettings("sec-calendar")');

    // 工作助理页不再夹带 Gemini Key 输入框和 Google Docs OAuth 上传表单，改为跳转统一设置页
    expect(assistantJs).not.toContain("保存 Gemini Key");
    expect(assistantJs).not.toContain("/api/settings/key");
    expect(assistantJs).not.toContain("Google 桌面应用 OAuth 凭据");
    expect(assistantJs).not.toContain("准备授权");
    expect(assistantJs).toContain('window.OA.openSettings("sec-keys")');
    expect(assistantJs).toContain('window.OA.openSettings("sec-google")');
  });
});
