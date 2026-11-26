import { randomUUID } from "node:crypto";
import type { TaskRow } from "../memory/store.js";
import type { App } from "../app.js";
export function shanghaiTime(now: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (k: string) => parts.find((p) => p.type === k)!.value;
  return {
    day: `${get("year")}-${get("month")}-${get("day")}`,
    hhmm: `${get("hour")}:${get("minute")}`,
  };
}
export function planDueReminders(app: App, now = new Date(), tasks?: TaskRow[]) {
  const c = app.config.reminders;
  if (!c.enabled) return 0;
  const time = shanghaiTime(now);
  let n = 0;
  const event = (key: string, kind: string, payload: object) => {
    const r = app.store.db
      .prepare(
        "INSERT OR IGNORE INTO domain_events VALUES(?,?,?,?,'pending',?)",
      )
      .run(randomUUID(), key, kind, JSON.stringify(payload), now.getTime());
    n += Number(r.changes);
  };
  if (time.hhmm >= c.daily_at) {
    const end = new Date(`${time.day}T00:00:00+08:00`);
    end.setUTCDate(end.getUTCDate() + c.advance_days);
    const until = shanghaiTime(end).day;
    for (const t of tasks ?? (app.googleTasks.listId ? [] : app.memory.listTasks({ status: "open" }))) {
      if (t.deadline && t.deadline <= until)
        event(
          `task:${t.task_id}:${t.updated_at}:${time.day}`,
          "task-reminder",
          { taskId: t.task_id, revision: t.updated_at },
        );
    }
  }
  for (const row of app.store.db
    .prepare(
      "SELECT * FROM calendar_events WHERE status='confirmed' AND all_day=0",
    )
    .all()) {
    const start = Date.parse(String(row.start_at));
    if (
      start >= now.getTime() &&
      start - now.getTime() <= c.meeting_minutes * 60000
    )
      event(`meeting:${row.event_id}:${row.revision}`, "meeting-reminder", {
        eventId: row.event_id,
        revision: row.revision,
      });
  }
  return n;
}
