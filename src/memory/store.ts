// 记忆：政策知识库、督办台账、会议。只在“用户批准且提交成功”后由 Workbench 调用 commit 入库；
// 智能体只能经只读工具检索（search/read），不能写。数据全部在本机 state.sqlite。
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { App } from "../app.js";
import { OaError } from "../core/errors.js";
import { log } from "../core/log.js";
import type { Archive } from "./archive-types.js";

export type DocStatus = "active" | "expired" | "superseded" | "repealed";
export type TaskStatus = "open" | "doing" | "done" | "cancelled";

export interface KbDoc {
  doc_id: string;
  request_id: string;
  title: string;
  doc_no: string | null;
  issuer: string | null;
  issued_date: string | null;
  effective_date: string | null;
  expiry_date: string | null;
  status: DocStatus;
  superseded_by: string | null;
  supersedes: string[];
  domains: string[];
  points: { text: string; source: string; location: string }[];
  text_status: string;
  created_by: string | null;
  created_at: number;
}

export interface TaskRow {
  task_id: string;
  request_id: string;
  source_title: string;
  item: string;
  units: string[];
  direction: "down" | "up";
  deadline: string | null;
  deadline_text: string | null;
  quote: string | null;
  source: string | null;
  status: TaskStatus;
  progress: { at: number; by: string; text: string; src?: string }[];
  created_at: number;
  updated_at: number;
  due: "overdue" | "soon" | "later" | "none" | "closed";
}

const CHUNK = 600;

export function today(): string {
  const p = new Intl.DateTimeFormat("en-CA", {timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date());
  const get=(k:string)=>p.find(x=>x.type===k)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function json<T>(v: unknown, d: T): T {
  try {
    return v ? (JSON.parse(String(v)) as T) : d;
  } catch {
    return d;
  }
}

/** 把文字切成约 CHUNK 字的块（尽量按段落） */
export function chunkText(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (const para of text.split(/\n+/)) {
    const p = para.trim();
    if (!p) continue;
    if (cur.length + p.length + 1 > CHUNK && cur) {
      out.push(cur);
      cur = "";
    }
    if (p.length > CHUNK) {
      for (let i = 0; i < p.length; i += CHUNK) out.push(p.slice(i, i + CHUNK));
    } else cur = cur ? `${cur}\n${p}` : p;
  }
  if (cur) out.push(cur);
  return out;
}

/** FTS5 trigram 查询：每个 ≥3 字的词作短语，OR 连接；短词走 LIKE */
function ftsQuery(q: string): { match: string | null; likes: string[] } {
  const terms = q
    .split(/[\s,，、;；。.?？!！]+/)
    .map((t) => t.replace(/"/g, "").trim())
    .filter(Boolean)
    .slice(0, 8);
  const long = terms.filter((t) => [...t].length >= 3);
  const short = terms.filter((t) => [...t].length < 3);
  return { match: long.length ? long.map((t) => `"${t}"`).join(" OR ") : null, likes: short };
}

export class Memory {
  constructor(private readonly app: App) {}

  private get db() {
    return this.app.store.db;
  }

  // ---------- 知识库 ----------
  private docRow(r: Record<string, unknown>): KbDoc {
    let status = r["status"] as DocStatus;
    const expiry = (r["expiry_date"] as string | null) ?? null;
    if (status === "active" && expiry && expiry < today()) status = "expired";
    return {
      doc_id: String(r["doc_id"]),
      request_id: String(r["request_id"]),
      title: String(r["title"]),
      doc_no: (r["doc_no"] as string | null) ?? null,
      issuer: (r["issuer"] as string | null) ?? null,
      issued_date: (r["issued_date"] as string | null) ?? null,
      effective_date: (r["effective_date"] as string | null) ?? null,
      expiry_date: expiry,
      status,
      superseded_by: (r["superseded_by"] as string | null) ?? null,
      supersedes: json(r["supersedes_json"], []),
      domains: json(r["domains_json"], []),
      points: json(r["points_json"], []),
      text_status: String(r["text_status"]),
      created_by: (r["created_by"] as string | null) ?? null,
      created_at: Number(r["created_at"]),
    };
  }

  doc(docId: string): KbDoc {
    const r = this.db.prepare("SELECT * FROM kb_docs WHERE doc_id = ?").get(docId) as Record<string, unknown> | undefined;
    if (!r) throw new OaError("INVALID_ARGUMENT", "知识库中没有这份文件");
    return this.docRow(r);
  }

  listDocs(opts: { domain?: string; status?: "active" | "inactive" | "all"; limit?: number } = {}): KbDoc[] {
    const rows = (this.db.prepare("SELECT * FROM kb_docs ORDER BY COALESCE(issued_date, '') DESC, created_at DESC LIMIT ?").all(Math.min(opts.limit ?? 200, 1000)) as Record<string, unknown>[]).map((r) => this.docRow(r));
    return rows.filter((d) => (!opts.domain || d.domains.includes(opts.domain)) && (opts.status === "all" || !opts.status ? true : opts.status === "active" ? d.status === "active" : d.status !== "active"));
  }

  /** 检索：标题/文号/要点 + 正文全文。默认只返回有效文件；include_inactive 时附带失效/被替代的（标明状态）。 */
  search(query: string, opts: { domains?: string[]; include_inactive?: boolean; limit?: number; exclude_request_id?: string } = {}) {
    const q = query.trim().slice(0, 200);
    if (!q) throw new OaError("INVALID_ARGUMENT", "检索词不能为空");
    const limit = Math.min(opts.limit ?? 8, 20);
    const { match, likes } = ftsQuery(q);
    const hits = new Map<string, { score: number; snippets: { chunk_id: number; source: string; location: string; text: string }[] }>();
    const add = (docId: string, score: number, snip?: { chunk_id: number; source: string; location: string; text: string }) => {
      const h = hits.get(docId) ?? { score: 0, snippets: [] };
      h.score += score;
      if (snip && h.snippets.length < 3) h.snippets.push(snip);
      hits.set(docId, h);
    };
    if (match) {
      const rows = this.db
        .prepare("SELECT c.chunk_id, c.doc_id, c.source, c.location, snippet(kb_fts, 0, '【', '】', '…', 40) AS snip, bm25(kb_fts) AS rank FROM kb_fts JOIN kb_chunks c ON c.chunk_id = kb_fts.rowid WHERE kb_fts MATCH ? ORDER BY rank LIMIT 60")
        .all(match) as { chunk_id: number; doc_id: string; source: string; location: string; snip: string; rank: number }[];
      for (const r of rows) add(r.doc_id, 1 + Math.min(5, -r.rank), { chunk_id: r.chunk_id, source: r.source, location: r.location, text: r.snip });
    }
    for (const t of likes) {
      const rows = this.db.prepare("SELECT chunk_id, doc_id, source, location, substr(text, max(1, instr(text, ?) - 30), 100) AS snip FROM kb_chunks WHERE text LIKE ? LIMIT 40").all(t, `%${t}%`) as { chunk_id: number; doc_id: string; source: string; location: string; snip: string }[];
      for (const r of rows) add(r.doc_id, 0.5, { chunk_id: r.chunk_id, source: r.source, location: r.location, text: r.snip });
    }
    // 元数据命中（标题、文号、要点）加权
    const all = this.db.prepare("SELECT * FROM kb_docs").all() as Record<string, unknown>[];
    const terms = q.split(/[\s,，、]+/).filter(Boolean);
    for (const r of all) {
      const meta = `${r["title"]} ${r["doc_no"] ?? ""} ${r["points_json"]}`;
      const n = terms.filter((t) => meta.includes(t)).length;
      if (n) add(String(r["doc_id"]), 3 * n);
    }
    const byId = new Map(all.map((x) => [String(x["doc_id"]), x]));
    const docs = [...hits.entries()]
      .map(([id, h]) => {
        const r = byId.get(id);
        return r ? { doc: this.docRow(r), ...h } : null;
      })
      .filter((x): x is NonNullable<typeof x> => !!x)
      .filter((x) => x.doc.request_id !== opts.exclude_request_id)
      .filter((x) => opts.include_inactive || x.doc.status === "active")
      .filter((x) => !opts.domains?.length || x.doc.domains.some((d) => opts.domains!.includes(d)))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    return docs.map((x) => ({
      doc_id: x.doc.doc_id,
      title: x.doc.title,
      doc_no: x.doc.doc_no,
      issuer: x.doc.issuer,
      issued_date: x.doc.issued_date,
      status: x.doc.status,
      superseded_by: x.doc.superseded_by,
      domains: x.doc.domains,
      points: x.doc.points.slice(0, 5),
      snippets: x.snippets,
    }));
  }

  /** 读一份文件的正文块（按 chunk 序号，分页） */
  read(docId: string, fromChunk = 0, maxChars = 6000) {
    const d = this.doc(docId);
    const rows = this.db.prepare("SELECT chunk_id, source, location, text FROM kb_chunks WHERE doc_id = ? ORDER BY chunk_id").all(docId) as { chunk_id: number; source: string; location: string; text: string }[];
    const out: typeof rows = [];
    let n = 0;
    let i = Math.max(0, rows.findIndex((r) => r.chunk_id >= fromChunk));
    for (; i < rows.length && n < maxChars; i++) {
      out.push(rows[i]!);
      n += rows[i]!.text.length;
    }
    return { doc: d, chunks: out, next_chunk: i < rows.length ? rows[i]!.chunk_id : null, total_chunks: rows.length };
  }

  // ---------- 督办 ----------
  private taskRow(r: Record<string, unknown>): TaskRow {
    const status = r["status"] as TaskStatus;
    const deadline = (r["deadline"] as string | null) ?? null;
    const t = today();
    const due: TaskRow["due"] = status === "done" || status === "cancelled" ? "closed" : !deadline ? "none" : deadline < t ? "overdue" : deadline <= addDays(t, 3) ? "soon" : "later";
    return {
      task_id: String(r["task_id"]),
      request_id: String(r["request_id"]),
      source_title: String(r["source_title"]),
      item: String(r["item"]),
      units: json(r["units_json"], []),
      direction: (r["direction"] as "down" | "up") ?? "down",
      deadline,
      deadline_text: (r["deadline_text"] as string | null) ?? null,
      quote: (r["quote"] as string | null) ?? null,
      source: (r["source"] as string | null) ?? null,
      status,
      progress: json(r["progress_json"], []),
      created_at: Number(r["created_at"]),
      updated_at: Number(r["updated_at"]),
      due,
    };
  }

  task(taskId: string): TaskRow {
    const r = this.db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as Record<string, unknown> | undefined;
    if (!r) throw new OaError("INVALID_ARGUMENT", "督办事项不存在");
    return this.taskRow(r);
  }

  listTasks(opts: { status?: "open" | "closed" | "all"; unit?: string; direction?: "down" | "up" } = {}): TaskRow[] {
    const rows = (this.db.prepare("SELECT * FROM tasks ORDER BY CASE WHEN deadline IS NULL THEN 1 ELSE 0 END, deadline, created_at").all() as Record<string, unknown>[]).map((r) => this.taskRow(r));
    return rows.filter(
      (t) =>
        (opts.status === "all" ? true : opts.status === "closed" ? t.due === "closed" : t.due !== "closed") &&
        (!opts.unit || t.units.includes(opts.unit)) &&
        (!opts.direction || t.direction === opts.direction),
    );
  }

  reminders(): { overdue: number; soon: number; open: number } {
    const open = this.listTasks({ status: "open" });
    return { overdue: open.filter((t) => t.due === "overdue").length, soon: open.filter((t) => t.due === "soon").length, open: open.length };
  }

  updateTask(taskId: string, patch: { status?: TaskStatus; deadline?: string | null; progress?: string; item?: string; units?: string[] }, user: string): TaskRow {
    const t = this.task(taskId);
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    if (patch.status) {
      if (!["open", "doing", "done", "cancelled"].includes(patch.status)) throw new OaError("INVALID_ARGUMENT", "状态不正确");
      sets.push("status = ?");
      vals.push(patch.status);
    }
    if (patch.deadline !== undefined) {
      if (patch.deadline !== null && !/^\d{4}-\d{2}-\d{2}$/.test(patch.deadline)) throw new OaError("INVALID_ARGUMENT", "截止日期格式应为 YYYY-MM-DD");
      sets.push("deadline = ?");
      vals.push(patch.deadline);
    }
    if (patch.item !== undefined) {
      const it = patch.item.trim();
      if (!it || it.length > 300) throw new OaError("INVALID_ARGUMENT", "事项不能为空且不超过 300 字");
      sets.push("item = ?");
      vals.push(it);
    }
    if (patch.units) {
      sets.push("units_json = ?");
      vals.push(JSON.stringify(patch.units.map((u) => u.trim()).filter(Boolean).slice(0, 8)));
    }
    const progress = [...t.progress];
    const note = [patch.progress?.trim(), patch.status && patch.status !== t.status ? `状态改为${{ open: "待办", doing: "办理中", done: "已办结", cancelled: "已取消" }[patch.status]}` : "", patch.deadline !== undefined && patch.deadline !== t.deadline ? `截止日期改为 ${patch.deadline ?? "无"}` : ""]
      .filter(Boolean)
      .join("；");
    if (note) {
      if (note.length > 1000) throw new OaError("INVALID_ARGUMENT", "进展说明过长");
      progress.push({ at: Date.now(), by: user, text: note });
      sets.push("progress_json = ?");
      vals.push(JSON.stringify(progress));
    }
    if (!sets.length) return t;
    this.db.prepare(`UPDATE tasks SET ${sets.join(", ")}, updated_at = ? WHERE task_id = ?`).run(...vals, Date.now(), taskId);
    this.app.store.audit("task_update", { task_id: taskId, user, fields: Object.keys(patch) });
    return this.task(taskId);
  }

  listMeetings(): Record<string, unknown>[] {
    const legacy = this.db.prepare("SELECT * FROM meetings ORDER BY COALESCE(date, '') DESC LIMIT 200").all() as Record<string, unknown>[];
    const seen = new Set(legacy.map((m) => `${m["date"] ?? ""}|${m["source_title"] ?? ""}`));
    const events = this.db
      .prepare("SELECT event_id, source_id, title, start_at, end_at, evidence_json FROM calendar_events ORDER BY COALESCE(start_at, '') DESC LIMIT 200")
      .all() as { event_id: string; source_id: string; title: string; start_at: string | null; end_at: string | null; evidence_json: string | null }[];
    const merged = [...legacy];
    for (const ev of events) {
      const date = ev.start_at ? ev.start_at.slice(0, 10) : null;
      const key = `${date ?? ""}|${ev.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({
        request_id: ev.source_id,
        source_title: ev.title,
        time_text: ev.start_at,
        date,
        place: null,
        requirements: null,
        event_id: ev.event_id,
      });
    }
    return merged
      .sort((a, b) => String(b["date"] ?? "").localeCompare(String(a["date"] ?? "")))
      .slice(0, 200);
  }

  /** 智能体用：检索未办结事项（关键词命中优先，同时附带近期未办结台账，避免换词漏召回） */
  searchTasks(query = "", excludeRequestId?: string) {
    const terms = query.split(/[\s,，、;；]+/).map((t) => t.trim()).filter((t) => [...t].length >= 2).slice(0, 10);
    const open = this.listTasks({ status: "open" }).filter((t) => t.request_id !== excludeRequestId);
    const format = (t: TaskRow, matched: boolean) => ({
      task_id: t.task_id,
      item: t.item,
      units: t.units,
      direction: t.direction,
      deadline: t.deadline,
      source_title: t.source_title,
      status: t.status,
      last_progress: t.progress.at(-1)?.text ?? null,
      matched,
    });
    if (!terms.length) {
      return [...open]
        .sort((a, b) => b.updated_at - a.updated_at)
        .slice(0, 20)
        .map((t) => format(t, false));
    }
    const scored = open.map((t) => {
      const hay = `${t.item} ${t.units.join(" ")} ${t.source_title} ${t.quote ?? ""}`;
      return { t, n: terms.filter((x) => hay.includes(x)).length };
    });
    const matched = scored
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n || b.t.updated_at - a.t.updated_at)
      .slice(0, 15)
      .map((x) => format(x.t, true));
    const matchedIds = new Set(matched.map((x) => x.task_id));
    const rest = open
      .filter((t) => !matchedIds.has(t.task_id))
      .sort((a, b) => b.updated_at - a.updated_at)
      .slice(0, Math.max(0, 20 - matched.length))
      .map((t) => format(t, false));
    return [...matched, ...rest];
  }

  /** 线索：这些名称此前出现在哪些已入库公文中 */
  entityHistory(names: string[], excludeRequestId?: string): { name: string; type: string; count: number; docs: { request_id: string; title: string; at: number }[] }[] {
    const out = [];
    for (const name of [...new Set(names.map((n) => n.trim()).filter(Boolean))].slice(0, 10)) {
      const e = this.db.prepare("SELECT entity_id, type FROM entities WHERE name = ?").get(name) as { entity_id: number; type: string } | undefined;
      if (!e) continue;
      const docs = (this.db.prepare("SELECT request_id, title, created_at AS at FROM entity_links WHERE entity_id = ? ORDER BY created_at DESC LIMIT 20").all(e.entity_id) as { request_id: string; title: string; at: number }[]).filter((d) => d.request_id !== excludeRequestId);
      if (docs.length) out.push({ name, type: e.type, count: docs.length, docs });
    }
    return out;
  }

  /** 查询文字中出现的已知名称 */
  entitiesIn(text: string): string[] {
    return (this.db.prepare("SELECT name FROM entities").all() as { name: string }[]).map((r) => r.name).filter((n) => text.includes(n)).slice(0, 10);
  }

  // ---------- 入库 ----------
  /** 入库前校验：拿不准的截止日期/责任单位必须由用户确认或填写。返回问题列表（空 = 可入库）。 */
  static problems(a: Archive): string[] {
    const p: string[] = [];
    a.tasks.forEach((t, i) => {
      if (t.uncertain) p.push(`事项 ${i + 1} 标记为“需核对”，请确认责任单位和期限后取消该标记`);
      if (!t.units.length) p.push(`事项 ${i + 1} 没有责任单位`);
    });
    return p;
  }

  /** 提交成功后入库（幂等：按 request_id 覆盖文件与会议；事项按序号插入一次，已有进展不覆盖）。 */
  commit(card: { card_id: string; request_id: string; title: string }, a: Archive, user: string): { doc_id: string | null; tasks: number } {
    const now = Date.now();
    const source = this.app.content.upsertSource({kind:"oa",namespace:this.app.config.oa.base_url,external_id:card.request_id,title:card.title,data_class:"unknown"});
    let docId: string | null = null;
    this.app.store.tx(() => {
      if (a.handling.includes("policy")) {
        const existing = this.db.prepare("SELECT doc_id FROM kb_docs WHERE request_id = ?").get(card.request_id) as { doc_id: string } | undefined;
        docId = existing?.doc_id ?? `kb_${randomUUID().slice(0, 8)}`;
        const p = a.policy ?? null;
        this.db
          .prepare(
            `INSERT INTO kb_docs(doc_id, request_id, title, doc_no, issuer, issued_date, effective_date, expiry_date, status, supersedes_json, domains_json, points_json, text_status, card_id, created_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 'pending', ?, ?, ?, ?)
             ON CONFLICT(request_id) DO UPDATE SET title = excluded.title, doc_no = excluded.doc_no, issuer = excluded.issuer, issued_date = excluded.issued_date,
               effective_date = excluded.effective_date, expiry_date = excluded.expiry_date, supersedes_json = excluded.supersedes_json, domains_json = excluded.domains_json,
               points_json = excluded.points_json, card_id = excluded.card_id, updated_at = excluded.updated_at`,
          )
          .run(docId, card.request_id, card.title, p?.doc_no ?? null, p?.issuer ?? null, p?.issued_date ?? null, p?.effective_date ?? null, p?.expiry_date ?? null, JSON.stringify(p?.supersedes ?? []), JSON.stringify(a.domains), JSON.stringify(p?.points ?? []), card.card_id, user, now, now);
        // 本文件声明废止/替代的旧文件：按文号或标题匹配，标为被替代
        const targets = [...(p?.supersedes ?? []), ...a.related.filter((r) => r.relation === "supersedes").map((r) => r.doc_id)];
        const supersededDocs: { doc_id: string; title: string; doc_no: string | null }[] = [];
        for (const t of targets) {
          const key = t.trim();
          if (!key) continue;
          const old = this.db.prepare("SELECT doc_id, title, doc_no, status FROM kb_docs WHERE doc_id != ? AND (doc_id = ? OR doc_no = ? OR title LIKE ?)").all(docId, key, key, `%${key.replace(/[《》]/g, "")}%`) as { doc_id: string; title: string; doc_no: string | null; status: string }[];
          for (const o of old) {
            this.db.prepare("UPDATE kb_docs SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE doc_id = ?").run(docId, now, o.doc_id);
            if (o.status !== "superseded") supersededDocs.push({ doc_id: o.doc_id, title: o.title, doc_no: o.doc_no });
          }
        }
        if (supersededDocs.length && this.app.publish) {
          for (const o of supersededDocs) {
            try {
              this.app.publish.enqueuePolicyStatusNotice({
                oldDoc: o,
                status: "superseded",
                newDoc: { title: card.title, doc_no: p?.doc_no ?? null },
                at: today(),
              });
            } catch (err) {
              log.warn("enqueue policy superseded notice failed", { doc_id: o.doc_id, error: err instanceof Error ? err.message : String(err) });
            }
          }
        }
        if (supersededDocs.length && this.app.config.notebook.enabled) {
          for (const o of supersededDocs) {
            void this.app.notebook
              .markPolicyStatus(o, "superseded", { title: card.title, doc_no: p?.doc_no ?? null })
              .catch((err) => log.warn("notebook mark superseded failed", { doc_id: o.doc_id, error: err instanceof Error ? err.message : String(err) }));
          }
        }
      }
      a.tasks.forEach((t, i) => {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO tasks(task_id, request_id, source_title, seq, item, units_json, direction, deadline, deadline_text, quote, source, status, progress_json, created_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', '[]', ?, ?, ?)`,
          )
          .run(`t_${randomUUID().slice(0, 8)}`, card.request_id, card.title, i + 1, t.item, JSON.stringify(t.units), t.direction, t.deadline ?? null, t.deadline_text ?? null, t.quote, t.source, user, now, now);
      });
      // 已有事项：回复记进展/办结，合并/补充改标题、单位与期限。同一来源公文只记一次（幂等）
      for (const l of a.task_links ?? []) {
        const r = this.db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(l.task_id) as Record<string, unknown> | undefined;
        if (!r) continue;
        const t = this.taskRow(r);
        if (t.progress.some((p) => p.src === card.request_id)) continue;
        const verb = { progress: "办理回复", done: "办理回复（办结）", merge: "合并/补充" }[l.action];
        const mergedItem = l.action === "merge" ? l.merged_item?.trim().slice(0, 300) : "";
        const itemChanged = !!mergedItem && mergedItem !== t.item;
        const nextItem = itemChanged ? mergedItem : t.item;
        const addUnits = l.action === "merge" && l.add_units?.length ? l.add_units.map((u) => u.trim()).filter(Boolean) : [];
        const nextUnits = [...new Set([...t.units, ...addUnits])].slice(0, 8);
        const unitsAdded = nextUnits.filter((u) => !t.units.includes(u));
        const changes = [
          l.note || "",
          itemChanged ? `事项更新为：${nextItem}` : "",
          unitsAdded.length ? `补充单位：${unitsAdded.join("、")}` : "",
          l.action === "merge" && l.new_deadline ? `截止日期改为 ${l.new_deadline}` : "",
        ].filter(Boolean).join("；");
        const note = `${verb}《${card.title}》${changes ? `：${changes}` : ""}`;
        const progress = [...t.progress, { at: now, by: user, text: note, src: card.request_id }];
        const status = l.action === "done" ? "done" : t.status === "open" && l.action === "progress" ? "doing" : t.status;
        const deadline = l.action === "merge" && l.new_deadline ? l.new_deadline : t.deadline;
        this.db.prepare("UPDATE tasks SET item = ?, units_json = ?, progress_json = ?, status = ?, deadline = ?, updated_at = ? WHERE task_id = ?").run(nextItem, JSON.stringify(nextUnits), JSON.stringify(progress), status, deadline, now, t.task_id);
      }
      for (const e of a.entities ?? []) {
        this.db.prepare("INSERT OR IGNORE INTO entities(name, type, created_at) VALUES (?, ?, ?)").run(e.name.trim(), e.type, now);
        const id = (this.db.prepare("SELECT entity_id FROM entities WHERE name = ?").get(e.name.trim()) as { entity_id: number }).entity_id;
        this.db.prepare("INSERT OR IGNORE INTO entity_links(entity_id, request_id, title, created_at) VALUES (?, ?, ?, ?)").run(id, card.request_id, card.title, now);
      }
      for(const m of a.meetings ?? []) {
        if(!m.date || !m.quote) continue;
        const key = `${source.source_id}:${m.date}:${m.time_text ?? ""}:${m.place ?? ""}`;
        this.db.prepare("INSERT OR IGNORE INTO calendar_events(event_id,source_id,title,start_at,evidence_json) VALUES(?,?,?,?,?)").run(key,source.source_id,card.title,m.date,JSON.stringify({quote:m.quote,source:m.source}));
      }
      for(const table of ["tasks","kb_docs","web_cards","entity_links"]) this.db.prepare(`UPDATE ${table} SET source_id=? WHERE request_id=? AND source_id IS NULL`).run(source.source_id,card.request_id);
      if (a.handling.includes("meeting") && a.meeting) {
        const m = a.meeting;
        this.db
          .prepare("INSERT INTO meetings(request_id, source_title, time_text, date, place, requirements, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO UPDATE SET time_text = excluded.time_text, date = excluded.date, place = excluded.place, requirements = excluded.requirements")
          .run(card.request_id, card.title, m.time_text ?? null, m.date ?? null, m.place ?? null, m.requirements ?? null, now);
      }
    });
    this.app.store.audit("memory_commit", { request_id: card.request_id, user, doc_id: docId, tasks: a.tasks.length, links: (a.task_links ?? []).length, handling: a.handling });
    if (docId) void this.fillText(docId).catch(() => undefined);
    return { doc_id: docId, tasks: a.tasks.length };
  }

  /** 把政策正文和附件的提取文字切块写入全文索引（走提取缓存；失败可稍后重试）。 */
  async fillText(docId: string): Promise<void> {
    const d = this.doc(docId);
    try {
      const doc = await this.app.readDocument({ request_id: d.request_id, form_text_chars: 3000, mode: "api" });
      let partial = false;
      const pieces: { source: string; location: string; text: string }[] = [];
      if (doc.form_text) for (const c of chunkText(doc.form_text)) pieces.push({ source: "表单", location: "表单", text: c });
      for (const att of doc.attachments.filter((x) => x.downloadable)) {
        try {
          const u = await this.app.attachmentUnits(d.request_id, att.attachment_id);
          if(u.completeness !== "complete") partial=true;
          for (const unit of u.units) for (const c of chunkText(unit.text)) pieces.push({ source: u.name, location: unit.page ? `p${unit.page}` : unit.id, text: c });
        } catch (e) {
          partial=true;
          log.warn("kb attachment text failed", { doc_id: docId, attachment: att.name, error: e instanceof Error ? e.message : String(e) });
        }
      }
      this.app.store.tx(() => {
        this.db.prepare("DELETE FROM kb_chunks WHERE doc_id = ?").run(docId);
        const ins = this.db.prepare("INSERT INTO kb_chunks(doc_id, source, location, text) VALUES (?, ?, ?, ?)");
        for (const p of pieces) ins.run(docId, p.source, p.location, p.text);
        this.db.prepare("UPDATE kb_docs SET text_status = ?, updated_at = ? WHERE doc_id = ?").run(partial ? "partial" : pieces.length ? "ready" : "empty", Date.now(), docId);
      });
    } catch (e) {
      this.db.prepare("UPDATE kb_docs SET text_status = 'failed', updated_at = ? WHERE doc_id = ?").run(Date.now(), docId);
      throw e;
    } finally {
      // 只关闭本件的页，不能误关同时进行中的提交页
      await this.app.closeOwnedPages(d.request_id).catch(() => undefined);
    }
  }

  /** 手工修改文件状态（如“已废止”） */
  setDocStatus(docId: string, status: DocStatus, user: string): KbDoc {
    if (!["active", "superseded", "repealed"].includes(status)) throw new OaError("INVALID_ARGUMENT", "状态不正确");
    const prev = this.doc(docId);
    this.db.prepare("UPDATE kb_docs SET status = ?, updated_at = ? WHERE doc_id = ?").run(status, Date.now(), docId);
    this.app.store.audit("kb_status", { doc_id: docId, status, user });
    if ((status === "superseded" || status === "repealed") && prev.status !== status && this.app.publish) {
      try {
        this.app.publish.enqueuePolicyStatusNotice({
          oldDoc: { doc_id: prev.doc_id, title: prev.title, doc_no: prev.doc_no },
          status,
          at: today(),
        });
      } catch (err) {
        log.warn("enqueue policy status notice failed", { doc_id: docId, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if ((status === "superseded" || status === "repealed") && prev.status !== status && this.app.config.notebook.enabled) {
      void this.app.notebook
        .markPolicyStatus({ doc_id: prev.doc_id, title: prev.title, doc_no: prev.doc_no }, status)
        .catch((err) => log.warn("notebook mark policy status failed", { doc_id: docId, error: err instanceof Error ? err.message : String(err) }));
    }
    return this.doc(docId);
  }

  // ---------- 导出、备份 ----------
  exportJson(): Record<string, unknown> {
    const docs = this.listDocs({ status: "all", limit: 1000 }).map((d) => ({ ...d, text: this.read(d.doc_id, 0, 1_000_000).chunks.map((c) => ({ source: c.source, location: c.location, text: c.text })) }));
    return { exported_at: new Date().toISOString(), docs, tasks: this.listTasks({ status: "all" }), meetings: this.listMeetings() };
  }

  exportMarkdown(): string {
    const S = { active: "有效", expired: "已过有效期", superseded: "已被替代", repealed: "已废止" };
    const parts = ["# 政策知识库", "", `导出时间：${new Date().toLocaleString("zh-CN")}`, ""];
    for (const d of this.listDocs({ status: "all", limit: 1000 })) {
      parts.push(`## ${d.title}`, "");
      parts.push(`- 文号：${d.doc_no ?? "—"}；发文机关：${d.issuer ?? "—"}；成文日期：${d.issued_date ?? "—"}`);
      parts.push(`- 施行：${d.effective_date ?? "—"}；有效期至：${d.expiry_date ?? "—"}；状态：${S[d.status]}${d.superseded_by ? `（被 ${d.superseded_by} 替代）` : ""}`);
      parts.push(`- 领域：${d.domains.join("、") || "—"}；OA 编号：${d.request_id}`, "");
      if (d.points.length) {
        parts.push("### 要点", "");
        for (const p of d.points) parts.push(`- ${p.text}（${p.source} ${p.location}）`);
        parts.push("");
      }
      const body = this.read(d.doc_id, 0, 1_000_000).chunks;
      if (body.length) {
        parts.push("### 正文", "");
        let last = "";
        for (const c of body) {
          const head = `${c.source} ${c.location}`;
          if (head !== last) parts.push(`**${head}**`, "");
          last = head;
          parts.push(c.text, "");
        }
      }
    }
    return parts.join("\n");
  }

  /** 每日备份：VACUUM INTO 到备份目录，保留最近 keep 份 */
  backup(): string {
    const dir = this.app.config.backup.dir || path.join(this.app.config.data_dir, "backups");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `state-${today()}.sqlite`);
    rmSync(file, { force: true });
    this.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    const old = readdirSync(dir)
      .filter((f) => /^state-\d{4}-\d{2}-\d{2}\.sqlite$/.test(f))
      .sort()
      .reverse()
      .slice(this.app.config.backup.keep);
    for (const f of old) rmSync(path.join(dir, f), { force: true });
    this.app.store.audit("backup", { file });
    return file;
  }
}
