import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import type { App } from "../../src/app.js";
import { GoogleTasks } from "../../src/cloud/google-tasks.js";
import type { TaskRow } from "../../src/memory/store.js";

test("migration resumes after an unconfirmed insert and reads cloud edits", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "oa-tasks-"));
  const db = new DatabaseSync(":memory:");
  const local = {
    task_id: "local-id", request_id: "request", source_title: "来源", item: "待办",
    units: ["办公室"], direction: "down", deadline: "2099-12-30", status: "open",
    due: "later", created_at: 50,
  } as TaskRow;
  let remote: Record<string, unknown> | undefined;
  let insertions = 0;
  try {
    mkdirSync(path.join(dir, "secrets"));
    writeFileSync(path.join(dir, "secrets", "google-tasks-oauth.json"), JSON.stringify({
      access_token: "fixture", expires_at: Date.now() + 300000,
    }), { mode: 0o600 });
    db.exec("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const app = { config: { data_dir: dir, security: { enabled: false } }, store: { db }, memory: {
      listTasks: ({ status }: { status?: string }) => status === "closed" ? [] : [local],
    } } as unknown as App;
    const service = new GoogleTasks(app);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const route = new URL(url).pathname;
      if (route.endsWith("/users/@me/lists")) return Response.json({ items: [{ id: "list", title: "政务督办" }] });
      if (init.method === "POST") {
        insertions++;
        remote = { ...JSON.parse(String(init.body)), id: "remote-id", status: "needsAction" };
        throw new Error("response lost");
      }
      if (init.method === "PATCH") {
        remote = { ...remote, ...JSON.parse(String(init.body)) };
        return Response.json(remote);
      }
      return Response.json({ items: remote ? [remote] : [] });
    }));
    await expect(service.activate()).rejects.toThrow("response lost");
    expect(service.listId).toBeUndefined();
    expect(await service.activate()).toBe(1);
    expect(await service.activate()).toBe(0);
    expect(insertions).toBe(1);
    const [task] = await service.tasks();
    expect(task).toMatchObject({ item: "待办", deadline: "2099-12-30", units: ["办公室"] });
    await service.update(task!.task_id, { status: "done" });
    expect(await service.tasks()).toEqual([]);
    expect(await service.tasks({ status: "closed" })).toMatchObject([{ status: "done" }]);
  } finally {
    vi.unstubAllGlobals();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
