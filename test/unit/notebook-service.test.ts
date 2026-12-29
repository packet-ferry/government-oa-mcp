import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import { defaultConfig } from "../../src/core/config.js";
import { EMPTY_ARCHIVE } from "../../src/memory/archive-types.js";
import { NotebookService } from "../../src/notebook/service.js";
import type {
  AudioProxyResponse,
  CreateSourceFileInput,
  CreateSourceTextInput,
  CreateSourceUrlInput,
  KBChatSession,
  KBCitation,
  KBNote,
  KBPodcastEpisode,
  NotebookProvider,
  NotebookSearchHit,
  NotebookSource,
  NotebookSourceDetail,
  NotebookSummary,
} from "../../src/notebook/types.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

class FakeNotebookProvider implements NotebookProvider {
  readonly name = "fake-open-notebook";
  failSearch = false;
  notebooks = new Map<string, NotebookSummary>();
  sources = new Map<string, NotebookSourceDetail>();
  sessions = new Map<string, KBChatSession>();
  notes = new Map<string, KBNote>();
  podcasts = new Map<string, KBPodcastEpisode>();
  lastChatMessage = "";
  lastSourceIds: string[] | undefined;
  private seq = 1;

  async health() {
    return { ok: true };
  }
  async listNotebooks() {
    return [...this.notebooks.values()];
  }
  async createNotebook(name: string, description = "") {
    const id = `notebook:${this.seq++}`;
    const nb: NotebookSummary = { id, name, description, archived: false, source_count: 0, note_count: 0 };
    this.notebooks.set(id, nb);
    return nb;
  }
  async updateNotebook(id: string, patch: { name?: string; description?: string; archived?: boolean }) {
    const nb = this.notebooks.get(id)!;
    const next = { ...nb, ...patch };
    this.notebooks.set(id, next);
    return next;
  }
  async deleteNotebook(id: string) {
    this.notebooks.delete(id);
  }
  async listSources(notebookId?: string) {
    const all = [...this.sources.values()];
    return notebookId ? all.filter((s) => s.notebook_ids.includes(notebookId)) : all;
  }
  async getSource(sourceId: string) {
    const s = this.sources.get(sourceId);
    if (!s) throw new Error("missing source");
    return s;
  }
  async createTextSource(input: CreateSourceTextInput) {
    const id = `source:${this.seq++}`;
    const detail: NotebookSourceDetail = {
      id,
      notebook_ids: [input.notebook_id],
      title: input.title,
      source_type: input.source_type ?? "text",
      status: "ready",
      full_text: input.content,
      topics: [],
      insights: [],
    };
    this.sources.set(id, detail);
    return detail;
  }
  async createUrlSource(input: CreateSourceUrlInput) {
    return this.createTextSource({ notebook_id: input.notebook_id, title: input.title || input.url, content: input.url });
  }
  async createFileSource(input: CreateSourceFileInput) {
    return this.createTextSource({ notebook_id: input.notebook_id, title: input.title || input.filename, content: input.data.toString("utf8") });
  }
  async updateSource(sourceId: string, patch: { title?: string; content?: string }) {
    const cur = this.sources.get(sourceId)!;
    const next: NotebookSourceDetail = {
      ...cur,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.content !== undefined ? { full_text: patch.content } : {}),
    };
    this.sources.set(sourceId, next);
    return next;
  }
  async linkSourceToNotebook(notebookId: string, sourceId: string) {
    const cur = this.sources.get(sourceId)!;
    if (!cur.notebook_ids.includes(notebookId)) cur.notebook_ids.push(notebookId);
  }
  async unlinkSourceFromNotebook(notebookId: string, sourceId: string) {
    const cur = this.sources.get(sourceId)!;
    cur.notebook_ids = cur.notebook_ids.filter((id) => id !== notebookId);
  }
  async deleteSource(sourceId: string) {
    this.sources.delete(sourceId);
  }
  async listSessions(notebookId: string) {
    return [...this.sessions.values()].filter((s) => s.notebook_id === notebookId);
  }
  async createSession(notebookId: string, title = "新对话") {
    const id = `chat:${this.seq++}`;
    const s: KBChatSession = { id, notebook_id: notebookId, title, messages: [] };
    this.sessions.set(id, s);
    return s;
  }
  async getSession(sessionId: string) {
    return this.sessions.get(sessionId)!;
  }
  async deleteSession(sessionId: string) {
    this.sessions.delete(sessionId);
  }
  async executeChat(input: { session_id: string; notebook_id: string; message: string; source_ids?: string[] }, onDelta?: (c: string) => void) {
    this.lastChatMessage = input.message;
    this.lastSourceIds = input.source_ids;
    const firstSrc = [...this.sources.values()][0];
    const answer = "按文件要求执行补助标准。";
    onDelta?.(answer);
    const citations: KBCitation[] = firstSrc ? [{ index: 1, source_id: firstSrc.id, title: firstSrc.title, excerpt: "补助标准" }] : [];
    return { answer, citations };
  }
  async search(query: string): Promise<NotebookSearchHit[]> {
    if (this.failSearch) throw new Error("offline");
    return [...this.sources.values()]
      .filter((s) => s.title.includes(query) || s.full_text.includes(query))
      .map((s) => ({ id: s.id, source_id: s.id, title: s.title, snippet: s.full_text.slice(0, 120), score: 0.9, kind: "source" as const }));
  }
  async askGlobal(question: string, onDelta?: (c: string) => void) {
    this.lastChatMessage = question;
    const firstSrc = [...this.sources.values()][0];
    const answer = "全局检索结果。";
    onDelta?.(answer);
    return { answer, citations: firstSrc ? [{ index: 1, source_id: firstSrc.id, title: firstSrc.title, excerpt: "片段" }] : [] };
  }
  async listNotes(notebookId?: string) {
    const all = [...this.notes.values()];
    return notebookId ? all.filter((n) => n.notebook_id === notebookId) : all;
  }
  async createNote(input: { notebook_id: string; title: string; content: string; note_type?: "human" | "ai" }) {
    const id = `note:${this.seq++}`;
    const n: KBNote = { id, notebook_id: input.notebook_id, title: input.title, content: input.content, note_type: input.note_type ?? "human" };
    this.notes.set(id, n);
    return n;
  }
  async updateNote(noteId: string, patch: { title?: string; content?: string }) {
    const cur = this.notes.get(noteId)!;
    const next = { ...cur, ...patch };
    this.notes.set(noteId, next);
    return next;
  }
  async deleteNote(noteId: string) {
    this.notes.delete(noteId);
  }
  async listPodcasts() {
    return [...this.podcasts.values()];
  }
  async generatePodcast(input: { notebook_id?: string; episode_name: string }) {
    const id = `ep:${this.seq++}`;
    const ep: KBPodcastEpisode = { id, name: input.episode_name, notebook_id: input.notebook_id ?? null, status: "queued", audio_available: false };
    this.podcasts.set(id, ep);
    return ep;
  }
  async streamPodcastAudio(): Promise<AudioProxyResponse> {
    return { status: 200, headers: { "content-type": "audio/mpeg" }, body: null };
  }
}

function createTestEnv() {
  const cfg = defaultConfig();
  cfg.data_dir = mkdtempSync(path.join(os.tmpdir(), "oa-notebook-test-"));
  cfg.notebook.enabled = true;
  cleanups.push(() => rmSync(cfg.data_dir, { recursive: true, force: true }));
  const app = new App({ config: cfg });
  cleanups.push(() => app.close());
  const provider = new FakeNotebookProvider();
  const service = new NotebookService(app, provider);
  (app as unknown as { notebook: NotebookService }).notebook = service;
  return { app, provider, service };
}

describe("NotebookService 业务编排", () => {
  it("存量迁移幂等、原地标注失效政策并带失效预警、笔记可反向转来源", async () => {
    const { app, provider, service } = createTestEnv();

    // 1. 本地先写入一条政策
    const committed = app.memory.commit(
      { card_id: "c1", request_id: "req1", title: "2024年老旧小区改造奖补办法" },
      {
        ...EMPTY_ARCHIVE,
        handling: ["policy"],
        domains: ["物业管理"],
        policy: {
          doc_no: "灵住建发〔2024〕1号",
          issuer: "市住建局",
          issued_date: "2024-03-01",
          effective_date: "2024-03-01",
          expiry_date: null,
          validity_quote: null,
          supersedes: [],
          points: [{ text: "每平方米补助 100 元", source: "正文", location: "第2条" }],
        },
      },
      "tester",
    );

    // 2. 首次存量迁移应创建 1 条，再次迁移应跳过
    const m1 = await service.migrateExistingKbDocs();
    expect(m1.created).toBe(1);
    expect(m1.errors).toEqual([]);
    const m2 = await service.migrateExistingKbDocs();
    expect(m2.created).toBe(0);
    expect(m2.skipped).toBe(1);

    const defs = await service.ensureDefaultNotebooks();
    const sourcesBefore = await service.listSources(defs.policy);
    expect(sourcesBefore).toHaveLength(1);
    expect(sourcesBefore[0]!.doc_no).toBe("灵住建发〔2024〕1号");
    expect(sourcesBefore[0]!.is_obsolete).toBe(false);

    // 3. 原地标注失效政策（不挪动笔记本）
    app.store.db.prepare("UPDATE kb_docs SET status = 'superseded' WHERE doc_id = ?").run(committed.doc_id!);
    const marked = await service.markPolicyStatus(
      { doc_id: committed.doc_id!, title: "2024年老旧小区改造奖补办法", doc_no: "灵住建发〔2024〕1号" },
      "superseded",
      { title: "2026年新版办法", doc_no: "灵住建发〔2026〕8号" },
    );
    expect(marked).toBe(true);

    const sourcesAfter = await service.listSources(defs.policy);
    expect(sourcesAfter).toHaveLength(1);
    const updatedDetail = await service.getSource(sourcesAfter[0]!.id);
    expect(updatedDetail.notebook_ids).toEqual([defs.policy]); // 原地保留不挪本
    expect(updatedDetail.title).toContain("【已被《2026年新版办法（灵住建发〔2026〕8号）》替代】");
    expect(updatedDetail.full_text).toContain("政策效力变更（已被替代）");
    expect(updatedDetail.is_obsolete).toBe(true);

    // 4. 问答引用到该失效来源时自动生成失效预警
    const askRes = await service.ask({ notebook_id: defs.policy, question: "老旧小区补助多少", mode: "policy_qa", source_ids: [updatedDetail.id] });
    expect(provider.lastChatMessage).toContain("【场景：查现行政策口径】");
    expect(askRes.obsolete_warnings.length).toBeGreaterThan(0);
    expect(askRes.citations[0]!.is_obsolete).toBe(true);

    // 5. 笔记沉淀并反向转为该笔记本的新来源
    const note = await service.createNote({ notebook_id: defs.policy, title: "改造口径整理", content: "2026年起按新办法执行。" });
    const promoted = await service.promoteNoteToSource(defs.policy, note.id);
    expect(promoted.title).toBe("【沉淀笔记】改造口径整理");
    expect(promoted.notebook_ids).toContain(defs.policy);

    // 6. 问答结论一键转督办
    const task = service.createTaskFromAnswer(
      { item: "核对老旧小区奖补申报台账", units: ["物业服务中心"], deadline: "2026-12-31", quote: "按新办法核对" },
      "tester",
    );
    expect(task.item).toBe("核对老旧小区奖补申报台账");
    expect(task.units).toEqual(["物业服务中心"]);
    expect(app.memory.listTasks({ status: "open" }).some((t) => t.task_id === task.task_id)).toBe(true);

    // 7. 远端不可达时 hybridSearch 平滑返回 null 供上层降级
    provider.failSearch = true;
    expect(await service.hybridSearch("改造")).toBeNull();
  });
});
