import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { App } from "../../src/app.js";
import { defaultConfig } from "../../src/core/config.js";
import { Workbench } from "../../src/web/workbench.js";
import { WebServer } from "../../src/web/server.js";
import { dispatchAssistant } from "../../src/mcp/assistant-broker.js";
import { planDueReminders } from "../../src/reminders/service.js";
import { calendarIcs } from "../../src/memory/report.js";
import { localUser, externalAgent } from "../../src/security/context.js";
import { buildServer } from "../../src/mcp/server.js";
import { requireIsolatedIdentity } from "../../src/security/isolation.js";
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
function fixture() {
  const cfg = defaultConfig();
  cfg.data_dir = mkdtempSync(path.join(os.tmpdir(), "oa-assistant-api-"));
  cfg.security.enabled = true;
  cfg.web.allowed_logins = ["test@example.com"];
  cleanup.push(() => rmSync(cfg.data_dir, { recursive: true, force: true }));
  const app = new App({ config: cfg });
  cleanup.push(() => app.close());
  return app;
}
describe("assistant trust boundaries", () => {
  it("denies legacy full MCP and requires OS isolation evidence", async () => {
    const app = fixture();
    expect(() => buildServer(app)).toThrow("assistant-entry");
    await expect(requireIsolatedIdentity({})).rejects.toThrow();
    await expect(
      requireIsolatedIdentity({
        OA_PRIVATE_DIR: app.config.data_dir,
        OA_MODEL_CREDENTIALS: app.config.data_dir,
      }),
    ).rejects.toThrow("read protected");
  });
  it("broker provides only opaque status and cannot approve releases", async () => {
    const app = fixture();
    const s = app.content.upsertSource({
      kind: "audio",
      namespace: "test",
      external_id: "secret",
      title: "SECRET",
      data_class: "restricted",
    });
    const v = app.content.saveVersion(
      s.source_id,
      [{ unitId: "1", text: "SECRET" }],
      {},
      "complete",
    );
    expect(
      await dispatchAssistant(app, "search_history", { query: "SECRET" }),
    ).toEqual({ results: [], policies: [] });
    const result = (await dispatchAssistant(app, "generate_document_draft", {
      template_id: "notice",
      source_refs: [v],
    })) as { job_id: string };
    const status = (await dispatchAssistant(
      app,
      "get_processing_job",
      result,
    )) as object;
    expect(JSON.stringify(status)).not.toContain("SECRET");
    expect(Object.keys(status).sort()).toEqual([
      "error_code",
      "job_id",
      "status",
    ]);
    await expect(
      dispatchAssistant(app, "approve_release", {}),
    ).rejects.toThrow();
  });
  it("classifies exact versions only from local clients; remote Tailscale cannot read internal APIs", async () => {
    const app = fixture(),
      wb = new Workbench(app),
      server = new WebServer(app, wb);
    const port = await server.start(0);
    cleanup.push(() => server.stop());
    const token = readFileSync(
      path.join(app.config.data_dir, "secrets", "local-token"),
      "utf8",
    ).trim();
    const base = `http://127.0.0.1:${port}`;
    const source = app.content.upsertSource({
      kind: "report",
      namespace: "test",
      external_id: "1",
      title: "Internal",
      data_class: "unknown",
    });
    const v = app.content.saveVersion(
      source.source_id,
      [{ unitId: "1", text: "internal first" }],
      {},
      "complete",
    );
    const remote = await fetch(base + "/api/assistant/contents", {
      headers: { "Tailscale-User-Login": "test@example.com" },
    });
    expect(remote.status).toBe(403);
    const headers = {
      "X-OA-Local-Token": token,
      "Content-Type": "application/json",
    };
    const stale = await fetch(base + "/api/assistant/classify", {
      method: "POST",
      headers,
      body: JSON.stringify({
        source_id: source.source_id,
        version_id: "stale",
        data_class: "public",
      }),
    });
    expect(stale.status).not.toBe(200);
    const good = await fetch(base + "/api/assistant/classify", {
      method: "POST",
      headers,
      body: JSON.stringify({
        source_id: source.source_id,
        version_id: v,
        data_class: "public",
      }),
    });
    expect(good.status).toBe(200);
    expect(app.content.readVersion(v, externalAgent).data_class).toBe("public");
    const next = app.content.saveVersion(
      source.source_id,
      [{ unitId: "1", text: "new secret" }],
      {},
      "complete",
      "unknown",
    );
    expect(() => app.content.readVersion(next, externalAgent)).toThrow();
    const contents = await fetch(base + "/api/assistant/contents", { headers });
    expect(contents.status).toBe(200);
    expect(JSON.stringify(await contents.json())).not.toContain("new secret");
  });
  it("persists daily reminders across restart-style repeated planning without APNs", () => {
    const app = fixture();
    app.config.reminders.enabled = true;
    const source = app.content.upsertSource({
      kind: "audio",
      namespace: "test",
      external_id: "1",
      title: "SECRET",
      data_class: "restricted",
    });
    app.store.db
      .prepare(
        "INSERT INTO tasks(task_id,request_id,source_title,seq,item,deadline,status,created_at,updated_at,source_id) VALUES('t1','r','SECRET',1,'SECRET','2026-11-18','open',0,1,?)",
      )
      .run(source.source_id);
    expect(planDueReminders(app, new Date("2026-11-18T01:00:00Z"))).toBe(1);
    expect(planDueReminders(app, new Date("2026-11-18T02:00:00Z"))).toBe(0);
    expect(calendarIcs(app)).not.toContain("SECRET");
    app.store.db
      .prepare("UPDATE tasks SET status='done' WHERE task_id='t1'")
      .run();
    expect(planDueReminders(app, new Date("2026-11-19T01:00:00Z"))).toBe(0);
  });
});
