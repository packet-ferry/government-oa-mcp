import type { TaskRow } from "./store.js";
import { shanghaiTime } from "../reminders/service.js";
// 周报与日历：数据由代码统计（不经模型），模型只写一段综述；日历导出 iCalendar（.ics）。
import type { App } from "../app.js";
import { OaError } from "../core/errors.js";

export interface WeeklyData {
  week: string;
  range: { from: string; to: string };
  reviewed: number;
  submitted: { request_id: string; title: string; opinion: string | null }[];
  new_policies: { doc_id: string; title: string; doc_no: string | null }[];
  new_tasks: { task_id: string; item: string; units: string[]; deadline: string | null; direction: string }[];
  closed_tasks: { task_id: string; item: string }[];
  progress: { task_id: string; item: string; text: string }[];
  due_this_week: { task_id: string; item: string; units: string[]; deadline: string | null }[];
  overdue: { task_id: string; item: string; units: string[]; deadline: string | null }[];
  hot_entities: { name: string; count: number }[];
  meetings: { title: string; date: string | null; place: string | null }[];
  summary: string | null;
}

const pad = (n: number) => String(n).padStart(2, "0");
const iso = (d: Date) => shanghaiTime(d).day;

/** 给定任意日期，返回该周周一（YYYY-MM-DD） */
export function weekStart(date?: string): string {
  const d = new Date(`${date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : iso(new Date())}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new OaError("INVALID_ARGUMENT", "日期格式应为 YYYY-MM-DD");
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return iso(d);
}

export function weeklyData(app: App, week: string, all: TaskRow[] = app.memory.listTasks({ status: "all" })): WeeklyData {
  const from = new Date(`${week}T00:00:00+08:00`);
  const to = new Date(from);
  to.setUTCDate(to.getUTCDate() + 7);
  const t0 = from.getTime();
  const t1 = to.getTime();
  const last = new Date(t1 - 86_400_000);
  const db = app.store.db;
  const reviewed = (db.prepare("SELECT COUNT(*) AS n FROM web_cards WHERE card_json IS NOT NULL AND updated_at >= ? AND updated_at < ?").get(t0, t1) as { n: number }).n;
  const submitted = db.prepare("SELECT request_id, title, final_opinion AS opinion FROM web_cards WHERE status = 'submitted' AND updated_at >= ? AND updated_at < ? ORDER BY updated_at").all(t0, t1) as WeeklyData["submitted"];
  const new_policies = db.prepare("SELECT doc_id, title, doc_no FROM kb_docs WHERE created_at >= ? AND created_at < ? ORDER BY created_at").all(t0, t1) as WeeklyData["new_policies"];
  const new_tasks = all.filter((t) => t.created_at >= t0 && t.created_at < t1).map((t) => ({ task_id: t.task_id, item: t.item, units: t.units, deadline: t.deadline, direction: t.direction }));
  const progress = all.flatMap((t) => t.progress.filter((p) => p.at >= t0 && p.at < t1).map((p) => ({ task_id: t.task_id, item: t.item, text: p.text })));
  const closed_tasks = all.filter((t) => (t.status === "done" || t.status === "cancelled") && t.updated_at >= t0 && t.updated_at < t1).map((t) => ({ task_id: t.task_id, item: t.item }));
  const open = all.filter((t) => t.due !== "closed");
  const due_this_week = open.filter((t) => t.deadline && t.deadline >= week && t.deadline <= iso(last)).map((t) => ({ task_id: t.task_id, item: t.item, units: t.units, deadline: t.deadline }));
  const overdue = open.filter((t) => t.due === "overdue").map((t) => ({ task_id: t.task_id, item: t.item, units: t.units, deadline: t.deadline }));
  const hot_entities = db
    .prepare("SELECT e.name AS name, COUNT(*) AS count FROM entity_links l JOIN entities e ON e.entity_id = l.entity_id WHERE l.created_at >= ? AND l.created_at < ? GROUP BY e.entity_id ORDER BY count DESC LIMIT 8")
    .all(t0, t1) as WeeklyData["hot_entities"];
  const meetings = db.prepare("SELECT source_title AS title, date, place FROM meetings WHERE date >= ? AND date <= ? ORDER BY date").all(week, iso(last)) as WeeklyData["meetings"];
  for(const m of db.prepare("SELECT title,start_at FROM calendar_events WHERE status='confirmed' AND date(start_at,'+8 hours') BETWEEN ? AND ? ORDER BY start_at").all(week,iso(last))) meetings.push({title:String(m.title),date:String(m.start_at).slice(0,10),place:null});
  const s = db.prepare("SELECT summary FROM weekly_reports WHERE week = ?").get(week) as { summary: string } | undefined;
  return { week, range: { from: week, to: iso(last) }, reviewed, submitted, new_policies, new_tasks, closed_tasks, progress, due_this_week, overdue, hot_entities, meetings, summary: s?.summary ?? null };
}

/** 交给模型写综述的事实材料（只含统计结果，不含公文正文） */
export function weeklyFacts(d: WeeklyData): string {
  const list = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "- 无");
  return [
    `周期：${d.range.from} 至 ${d.range.to}`,
    `批阅 ${d.reviewed} 件，提交 ${d.submitted.length} 件。`,
    `新入库政策：\n${list(d.new_policies.map((p) => `${p.title}${p.doc_no ? `（${p.doc_no}）` : ""}`))}`,
    `新增督办事项：\n${list(d.new_tasks.map((t) => `${t.item}（${t.units.join("、") || "—"}，截止 ${t.deadline ?? "未定"}${t.direction === "up" ? "，向上报送" : ""}）`))}`,
    `本周办结：\n${list(d.closed_tasks.map((t) => t.item))}`,
    `本周进展：\n${list(d.progress.slice(0, 20).map((p) => `${p.item}：${p.text}`))}`,
    `本周到期：\n${list(d.due_this_week.map((t) => `${t.item}（${t.units.join("、")}，${t.deadline}）`))}`,
    `已逾期：\n${list(d.overdue.map((t) => `${t.item}（${t.units.join("、")}，${t.deadline}）`))}`,
    `高频线索：\n${list(d.hot_entities.map((e) => `${e.name}（${e.count} 份）`))}`,
    `会议：\n${list(d.meetings.map((m) => `${m.date} ${m.title}${m.place ? `（${m.place}）` : ""}`))}`,
  ].join("\n\n");
}

export function weeklyMarkdown(d: WeeklyData): string {
  const sec = (h: string, xs: string[]) => [`## ${h}`, "", ...(xs.length ? xs.map((x) => `- ${x}`) : ["- 无"]), ""];
  return [
    `# 工作周报（${d.range.from} 至 ${d.range.to}）`,
    "",
    ...(d.summary ? ["## 综述", "", d.summary, ""] : []),
    `本周批阅 ${d.reviewed} 件，提交 ${d.submitted.length} 件。`,
    "",
    ...sec("已逾期事项", d.overdue.map((t) => `${t.item}（${t.units.join("、") || "—"}，截止 ${t.deadline}）`)),
    ...sec("本周到期", d.due_this_week.map((t) => `${t.item}（${t.units.join("、") || "—"}，截止 ${t.deadline}）`)),
    ...sec("新增督办事项", d.new_tasks.map((t) => `${t.item}（${t.units.join("、") || "—"}，截止 ${t.deadline ?? "未定"}${t.direction === "up" ? "，向上报送" : ""}）`)),
    ...sec("本周办结", d.closed_tasks.map((t) => t.item)),
    ...sec("办理进展", d.progress.map((p) => `${p.item}：${p.text}`)),
    ...sec("新入库政策", d.new_policies.map((p) => `${p.title}${p.doc_no ? `（${p.doc_no}）` : ""}`)),
    ...sec("会议活动", d.meetings.map((m) => `${m.date ?? ""} ${m.title}${m.place ? `（${m.place}）` : ""}`)),
    ...sec("高频线索", d.hot_entities.map((e) => `${e.name}（${e.count} 份）`)),
    ...sec("已提交公文", d.submitted.map((s) => `《${s.title}》：${s.opinion ?? ""}`)),
  ].join("\n");
}

// ---------- iCalendar ----------
function esc(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** 按 RFC 5545 折行（75 字节） */
function fold(line: string): string {
  const out: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > 74) {
      out.push(cur);
      cur = " ";
      bytes = 1;
    }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join("\r\n");
}

function vevent(uid: string, date: string, summary: string, description: string, trigger: string | null): string[] {
  const d = date.replace(/-/g, "");
  const next = new Date(`${date}T00:00:00`);
  next.setDate(next.getDate() + 1);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return [
    "BEGIN:VEVENT",
    `UID:${uid}@government-oa`,
    `DTSTAMP:${stamp}`,
    `DTSTART;VALUE=DATE:${d}`,
    `DTEND;VALUE=DATE:${iso(next).replace(/-/g, "")}`,
    `SUMMARY:${esc(summary)}`,
    `DESCRIPTION:${esc(description)}`,
    ...(trigger ? ["BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${esc(summary)}`, `TRIGGER:${trigger}`, "END:VALARM"] : []),
    "END:VEVENT",
  ];
}

/** 未办结督办事项的截止日与会议；都在前一天 9:00 提醒（全天事件相对当天 0 点） */
export function calendarIcs(app: App, open: TaskRow[] = app.memory.listTasks({ status: "open" })): string {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//government-oa//workbench//CN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:公文督办与会议", "X-WR-TIMEZONE:Asia/Shanghai", "REFRESH-INTERVAL;VALUE=DURATION:PT1H", "X-PUBLISHED-TTL:PT1H"];
  for (const t of open) {
    if(app.config.security.enabled && !app.store.db.prepare("SELECT 1 FROM tasks t JOIN content_sources s USING(source_id) WHERE t.task_id=? AND s.data_class='public'").get(t.task_id)) continue;
    if (!t.deadline) continue;
    lines.push(...vevent(`task-${t.task_id}`, t.deadline, `【督办截止】${t.item}`, `责任单位：${t.units.join("、") || "—"}\n${t.direction === "up" ? "向上报送" : "交办分管单位"}\n来源：${t.source_title}（${t.request_id}）${t.quote ? `\n依据：${t.quote}` : ""}`, "-PT15H"));
  }
  for (const m of app.memory.listMeetings() as { request_id: string; source_title: string; date: string | null; time_text: string | null; place: string | null; requirements: string | null }[]) {
    if(app.config.security.enabled && !app.store.db.prepare("SELECT 1 FROM content_sources WHERE kind='oa' AND external_id=? AND data_class='public'").get(m.request_id)) continue;
    if (!m.date) continue;
    lines.push(...vevent(`meeting-${m.request_id}`, m.date, `【会议】${m.source_title}`, [m.time_text && `时间：${m.time_text}`, m.place && `地点：${m.place}`, m.requirements && `要求：${m.requirements}`, `来源：${m.request_id}`].filter(Boolean).join("\n"), "-PT15H"));
  }
  const newMeetings=app.store.db.prepare("SELECT e.*,s.data_class FROM calendar_events e JOIN content_sources s USING(source_id) WHERE e.status='confirmed'").all();
  for(const m of newMeetings) {
    if(app.config.security.enabled && m.data_class !== "public") continue;
    const start=String(m.start_at ?? "");if(!start)continue;
    if(m.all_day) lines.push(...vevent(`event-${m.event_id}`,start.slice(0,10),String(m.title),"", "-PT15H"));
    else { const stamp=(s:string)=>new Date(s).toISOString().replace(/[-:]/g,"").replace(/\.\d+Z$/,"Z");
      if(!Number.isFinite(Date.parse(start)))continue;
      lines.push("BEGIN:VEVENT",`UID:event-${m.event_id}@government-oa`,`DTSTAMP:${stamp(new Date().toISOString())}`,`DTSTART:${stamp(start)}`,...(m.end_at?[`DTEND:${stamp(String(m.end_at))}`]:[]),`SUMMARY:${esc(String(m.title))}`,"BEGIN:VALARM","ACTION:DISPLAY",`DESCRIPTION:${esc(String(m.title))}`,"TRIGGER:-PT30M","END:VALARM","END:VEVENT");
    }
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}
