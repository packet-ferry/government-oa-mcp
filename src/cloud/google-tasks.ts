import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { App } from "../app.js";
import { OaError } from "../core/errors.js";
import { today, type TaskRow } from "../memory/store.js";
import { GoogleAuth } from "./google-auth.js";

interface RemoteTask {
  id: string;
  title: string;
  notes?: string;
  status: "needsAction" | "completed";
  due?: string;
  updated?: string;
  completed?: string;
}

const base = "https://tasks.googleapis.com/tasks/v1";
const label = "政务督办";
const marker = (id: string) => `[government-oa:${id}]`;

export class GoogleTasks {
  private auth: GoogleAuth;
  private publishing?: Promise<number>;

  constructor(private app: App) {
    this.auth = new GoogleAuth(path.join(app.config.data_dir, "secrets", "google-tasks-oauth.json"));
  }

  private get db() { return this.app.store.db; }

  get listId(): string | undefined {
    if (this.app.config.security.enabled) return undefined;
    return this.db.prepare("SELECT value FROM meta WHERE key='google_tasks_active'").get()?.value as string | undefined;
  }

  private async request<T>(route: string, method = "GET", body?: object): Promise<T> {
    const response = await fetch(base + route, {
      method, redirect: "error", signal: AbortSignal.timeout(20000),
      headers: { Authorization: `Bearer ${await this.auth.token()}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const status = response.status;
      const payload = await response.json().catch(() => null) as { error?: { errors?: { reason: string }[]; status?: string } } | null;
      const reason = payload?.error?.errors?.[0]?.reason ?? payload?.error?.status;
      const retryable = status === 429 || (status === 403 && /^(rateLimitExceeded|userRateLimitExceeded|quotaExceeded|RESOURCE_EXHAUSTED)$/.test(reason ?? ""));
      throw new OaError(status === 401 ? "CLOUD_AUTH_REQUIRED" : "INTERNAL",
        `Google Tasks 请求失败（HTTP ${status}）`, { http_status: status, reason }, { retryable });
    }
    return response.json() as Promise<T>;
  }

  private async list<T>(route: string, parameters: Record<string, string>): Promise<T[]> {
    const rows: T[] = [];
    const query = new URLSearchParams(parameters);
    do {
      const page = await this.request<{ items?: T[]; nextPageToken?: string }>(`${route}?${query}`);
      rows.push(...(page.items ?? []));
      if (!page.nextPageToken) break;
      query.set("pageToken", page.nextPageToken);
    } while (true);
    return rows;
  }

  private route(id: string) { return `/lists/${encodeURIComponent(id)}/tasks`; }

  private remote(id: string) {
    return this.list<RemoteTask>(this.route(id), { maxResults: "100", showCompleted: "true", showHidden: "true" });
  }

  async activate(): Promise<number> {
    if (this.app.config.security.enabled) throw new OaError("POLICY_DENIED", "启用内容分级时不能迁移督办到 Google Tasks");
    let id = this.listId ?? this.db.prepare("SELECT value FROM meta WHERE key='google_tasks_destination'").get()?.value as string | undefined;
    if (!id) {
      const matches = (await this.list<{ id: string; title: string }>("/users/@me/lists", { maxResults: "100" })).filter((list) => list.title === label);
      if (matches.length > 1) throw new OaError("INVALID_ARGUMENT", "存在多个同名政务督办清单");
      id = matches[0]?.id ?? (await this.request<{ id: string }>("/users/@me/lists", "POST", { title: label })).id;
      this.db.prepare("INSERT INTO meta VALUES ('google_tasks_destination', ?)").run(id);
    }
    const n = await this.publish(id);
    this.db.prepare("INSERT OR REPLACE INTO meta VALUES ('google_tasks_active', ?)").run(id);
    return n;
  }

  publish(id = this.listId): Promise<number> {
    if (!id || this.app.config.security.enabled) return Promise.resolve(0);
    if (!this.publishing) this.publishing = this.exportOpen(id).finally(() => { this.publishing = undefined; });
    return this.publishing;
  }

  private async exportOpen(id: string): Promise<number> {
    const pending = this.app.memory.listTasks({ status: "open" }).filter((task) =>
      !this.db.prepare("SELECT 1 FROM meta WHERE key=? AND value<>'pending'").get(`google_task:${task.task_id}`));
    if (!pending.length) return 0;
    const remote = await this.remote(id);
    const save = this.db.prepare("UPDATE meta SET value=? WHERE key=? AND value='pending'");
    const reserve = this.db.prepare("INSERT OR IGNORE INTO meta VALUES (?, 'pending')");
    let count = 0;
    for (const task of pending) {
      const key = `google_task:${task.task_id}`;
      const tag = marker(task.task_id);
      const found = remote.filter((row) => row.notes?.split("\n").includes(tag));
      if (found.length > 1) throw new OaError("SYNC_UNCERTAIN", "Google Tasks 出现重复迁移标记");
      if (found[0]) {
        reserve.run(key);
        save.run(found[0].id, key);
        count++;
        continue;
      }
      if (!reserve.run(key).changes) throw new OaError("SYNC_UNCERTAIN", "上次创建结果待核对，请检查 Google Tasks 清单");
      const details = [
        task.units.length ? `责任单位：${task.units.join("、")}` : "",
        task.deadline_text ? `原期限：${task.deadline_text}` : "",
        task.source_title ? `来源：${task.source_title}` : "",
        task.status === "doing" ? "迁移前状态：办理中" : "",
      ].filter(Boolean).join("\n");
      let created: RemoteTask;
      try {
        created = await this.request<RemoteTask>(this.route(id), "POST", {
          title: task.item.slice(0, 300),
          notes: `${tag}\n${details.slice(0, 8000)}`,
          ...(task.deadline ? { due: `${task.deadline}T00:00:00.000Z` } : {}),
        });
      } catch (err) {
        const status = err instanceof OaError ? (err.details as { http_status?: number } | undefined)?.http_status : undefined;
        if (status && status >= 400 && status < 500)
          this.db.prepare("DELETE FROM meta WHERE key=? AND value='pending'").run(key);
        throw err;
      }
      save.run(created.id, key);
      count++;
      await delay(350);
    }
    return count;
  }

  async tasks(options: Parameters<App["memory"]["listTasks"]>[0] = {}): Promise<TaskRow[]> {
    const id = this.listId;
    if (!id) return this.app.memory.listTasks(options);
    const local = this.app.memory.listTasks({ status: "all" });
    const mapped = new Map<string, TaskRow>();
    const history: TaskRow[] = [];
    for (const task of local) {
      const remote = this.db.prepare("SELECT value FROM meta WHERE key=?").get(`google_task:${task.task_id}`);
      if (remote?.value && remote.value !== "pending") mapped.set(String(remote.value), task);
      else if (task.due === "closed") history.push(task);
    }
    const day = today();
    const soon = new Date(Date.parse(day) + 3 * 86400000).toISOString().slice(0, 10);
    const result = (await this.remote(id)).map((task): TaskRow => {
      const origin = mapped.get(task.id);
      const deadline = task.due?.slice(0, 10) ?? null;
      const done = task.status === "completed";
      const note = task.notes?.split("\n").filter((line) => !line.startsWith("[government-oa:")).join("\n").trim();
      const updated = Date.parse((done ? task.completed : task.updated) ?? "") || 0;
      return {
        task_id: `gt_${Buffer.from(task.id).toString("base64url")}`,
        request_id: origin?.request_id ?? "", source_title: origin?.source_title ?? "Google Tasks",
        item: task.title, units: origin?.units ?? [], direction: origin?.direction ?? "down",
        deadline, deadline_text: null, quote: null, source: null,
        status: done ? "done" : "open", created_at: origin?.created_at ?? 0, updated_at: updated,
        progress: [...(origin?.progress ?? []), ...(note ? [{ at: updated, by: "Google Tasks", text: note }] : [])],
        due: done ? "closed" : !deadline ? "none" : deadline < day ? "overdue" : deadline <= soon ? "soon" : "later",
      };
    });
    return [...result, ...history].sort((a, b) => (a.deadline ?? "9999").localeCompare(b.deadline ?? "9999")).filter((task) =>
      (options.status === "all" || (options.status === "closed") === (task.due === "closed")) &&
      (!options.direction || task.direction === options.direction) &&
      (!options.unit || task.units.includes(options.unit)));
  }

  async reminders() {
    const open = await this.tasks({ status: "open" });
    return { overdue: open.filter((t) => t.due === "overdue").length, soon: open.filter((t) => t.due === "soon").length, open: open.length };
  }

  async update(key: string, input: Record<string, unknown>) {
    const id = this.listId;
    if (!id || !key.startsWith("gt_")) throw new OaError("INVALID_ARGUMENT", "仅可修改 Google Tasks 清单中的事项");
    const route = `${this.route(id)}/${encodeURIComponent(Buffer.from(key.slice(3), "base64url").toString())}`;
    const patch: Record<string, unknown> = {};
    if (input.status !== undefined) {
      if (input.status !== "open" && input.status !== "done") throw new OaError("INVALID_ARGUMENT", "Google Tasks 支持待办和已办结");
      patch.status = input.status === "done" ? "completed" : "needsAction";
    }
    if (input.deadline !== undefined) {
      if (input.deadline !== null && (typeof input.deadline !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(input.deadline)))
        throw new OaError("INVALID_ARGUMENT", "截止日期格式应为 YYYY-MM-DD");
      patch.due = input.deadline ? `${input.deadline}T00:00:00.000Z` : null;
    }
    if (typeof input.progress === "string" && input.progress.trim()) {
      const task = await this.request<RemoteTask>(route);
      patch.notes = [task.notes, input.progress.trim()].filter(Boolean).join("\n");
      if (String(patch.notes).length > 8192) throw new OaError("INVALID_ARGUMENT", "Google Tasks 备注超过长度限制");
    }
    await this.request(route, "PATCH", patch);
    return { ok: true };
  }
}
