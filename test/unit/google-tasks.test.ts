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

test("merges push PATCH to Google Tasks and remote completion reconciles locally", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "oa-tasks-sync-"));
  const db = new DatabaseSync(":memory:");
  let remote: Record<string, unknown> = {};
  let patchCount = 0;
  try {
    mkdirSync(path.join(dir, "secrets"));
    writeFileSync(path.join(dir, "secrets", "google-tasks-oauth.json"), JSON.stringify({
      access_token: "fixture", expires_at: Date.now() + 300000,
    }), { mode: 0o600 });
    db.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE tasks(task_id TEXT PRIMARY KEY, item TEXT NOT NULL, units_json TEXT NOT NULL, direction TEXT NOT NULL, deadline TEXT, deadline_text TEXT, quote TEXT, source TEXT, status TEXT NOT NULL, progress_json TEXT NOT NULL, request_id TEXT NOT NULL, source_title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    `);
    db.prepare("INSERT INTO meta VALUES ('google_tasks_active', 'list')").run();
    db.prepare("INSERT INTO tasks VALUES ('t_1', '初始事项', '[\"物业科\"]', 'down', '2026-05-01', NULL, NULL, NULL, 'open', '[]', 'req1', '通知1', 100, 100)").run();

    const listTasks = () => (db.prepare("SELECT * FROM tasks").all() as Record<string, unknown>[]).map((r) => ({
      task_id: String(r["task_id"]),
      request_id: String(r["request_id"]),
      source_title: String(r["source_title"]),
      item: String(r["item"]),
      units: JSON.parse(String(r["units_json"])) as string[],
      direction: "down" as const,
      deadline: (r["deadline"] as string | null) ?? null,
      deadline_text: null,
      quote: null,
      source: null,
      status: String(r["status"]) as TaskRow["status"],
      progress: JSON.parse(String(r["progress_json"])) as TaskRow["progress"],
      created_at: Number(r["created_at"]),
      updated_at: Number(r["updated_at"]),
      due: r["status"] === "done" ? ("closed" as const) : ("later" as const),
    }));

    const app = { config: { data_dir: dir, security: { enabled: false } }, store: { db }, memory: { listTasks } } as unknown as App;
    const service = new GoogleTasks(app);
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === "POST") {
        remote = { ...JSON.parse(String(init.body)), id: "remote-1", status: "needsAction" };
        return Response.json(remote);
      }
      if (init.method === "PATCH") {
        patchCount++;
        remote = { ...remote, ...JSON.parse(String(init.body)) };
        return Response.json(remote);
      }
      return Response.json({ items: remote.id ? [remote] : [] });
    }));

    // 1. 首次导出
    expect(await service.publish()).toBe(1);
    expect(remote.title).toBe("初始事项");

    // 2. 本地合并更新后再次 publish，应 PATCH 更新标题、期限和进展
    db.prepare("UPDATE tasks SET item = ?, units_json = ?, deadline = ?, progress_json = ?, updated_at = ? WHERE task_id = 't_1'").run(
      "合并后事项",
      JSON.stringify(["物业科", "房管所"]),
      "2026-06-10",
      JSON.stringify([{ at: 200, by: "u", text: "合并/补充《补充通知》" }]),
      200,
    );
    expect(await service.publish()).toBe(1);
    expect(patchCount).toBe(1);
    expect(remote.title).toBe("合并后事项");
    expect(remote.due).toBe("2026-06-10T00:00:00.000Z");
    expect(String(remote.notes)).toContain("合并/补充《补充通知》");

    // 3. 再次 publish 无变更不应重复 PATCH
    expect(await service.publish()).toBe(0);

    // 4. 远端被用户在手机端勾选完成，syncFromRemote 应校准回本地，且不会反向触发 PATCH
    remote = { ...remote, status: "completed" };
    expect(await service.syncFromRemote({ force: true })).toBe(1);
    const row = db.prepare("SELECT status, updated_at FROM tasks WHERE task_id = 't_1'").get() as { status: string; updated_at: number };
    expect(row.status).toBe("done");
    expect(await service.publish()).toBe(0);
  } finally {
    vi.unstubAllGlobals();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
