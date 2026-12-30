// 知识库业务编排层：双层协同（Open Notebook 全文/向量/对话/笔记/播客 + SQLite 政务元数据/效力状态/督办闭环）。
import { randomUUID } from "node:crypto";
import type { App } from "../app.js";
import { OaError } from "../core/errors.js";
import { log } from "../core/log.js";
import type { Archive } from "../memory/archive-types.js";
import { today, type DocStatus, type KbDoc, type TaskRow } from "../memory/store.js";
import { NotebookLMClient } from "./notebooklm-client.js";
import { OpenNotebookClient } from "./open-notebook.js";
import {
  buildScenarioQuestion,
  formatKbDocMarkdown,
  formatObsoleteTitle,
  prependObsoleteBanner,
  sanitizeForPersonalKb,
} from "./prompts.js";
import type {
  AudioProxyResponse,
  CreateSourceFileInput,
  CreateSourceTextInput,
  CreateSourceUrlInput,
  KBChatSession,
  KBCitation,
  KBNote,
  KBPodcastEpisode,
  KBScenarioMode,
  NotebookAskInput,
  NotebookAskResult,
  NotebookProvider,
  NotebookSearchHit,
  NotebookSource,
  NotebookSourceDetail,
  NotebookStatus,
  NotebookSummary,
} from "./types.js";

interface LinkRow {
  link_id: string;
  doc_id: string | null;
  request_id: string | null;
  notebook_id: string;
  source_id: string;
  source_title: string;
  synced_status: string;
  updated_at: number;
}

export class NotebookService {
  provider: NotebookProvider;
  private readonly customProvider: boolean;
  private defaultIds: { policy: string | null; oa: string | null } = { policy: null, oa: null };

  constructor(
    private readonly app: App,
    provider?: NotebookProvider,
  ) {
    this.customProvider = Boolean(provider);
    this.provider = provider ?? this.createProvider();
  }

  private createProvider(): NotebookProvider {
    const cfg = this.app.config.notebook;
    if (cfg.provider === "notebooklm") {
      return new NotebookLMClient({
        baseUrl: cfg.base_url,
        passwordEnv: cfg.password_env,
        timeoutMs: cfg.timeout_ms,
      });
    }
    return new OpenNotebookClient({
      baseUrl: cfg.base_url,
      passwordEnv: cfg.password_env,
      timeoutMs: cfg.timeout_ms,
    });
  }

  resetProvider(): void {
    if (this.customProvider) return;
    this.provider = this.createProvider();
    this.defaultIds = { policy: null, oa: null };
  }

  private isExternalGoogleNotebook(): boolean {
    return this.provider.name === "notebooklm";
  }

  private get db() {
    return this.app.store.db;
  }

  private get cfg() {
    return this.app.config.notebook;
  }

  /** 确保「政策与办事依据」「OA 公文与办理记录」两个默认笔记本存在，并缓存 ID。 */
  async ensureDefaultNotebooks(): Promise<{ policy: string; oa: string }> {
    const list = await this.provider.listNotebooks();
    const policyName = this.cfg.default_notebooks.policy;
    const oaName = this.cfg.default_notebooks.oa;
    let policyNb = list.find((n) => n.name === policyName);
    if (!policyNb) {
      policyNb = await this.provider.createNotebook(policyName, "自动归集政策性文件、规范性文件及办事依据（含效力变更标注）");
    }
    let oaNb = list.find((n) => n.name === oaName);
    if (!oaNb) {
      oaNb = await this.provider.createNotebook(oaName, "自动归集日常 OA 批阅公文、拟办意见与附件全文");
    }
    this.defaultIds = { policy: policyNb.id, oa: oaNb.id };
    return { policy: policyNb.id, oa: oaNb.id };
  }

  /** 仅按名称匹配默认笔记本，不自动在用户的 Google NotebookLM 中新建空笔记本。 */
  private matchDefaultNotebooks(list: NotebookSummary[]): { policy: string | null; oa: string | null } {
    const policyNb = list.find((n) => n.name === this.cfg.default_notebooks.policy);
    const oaNb = list.find((n) => n.name === this.cfg.default_notebooks.oa);
    this.defaultIds = { policy: policyNb?.id ?? null, oa: oaNb?.id ?? null };
    return this.defaultIds;
  }

  async status(): Promise<NotebookStatus> {
    const base: NotebookStatus = {
      enabled: this.cfg.enabled,
      provider: this.provider.name,
      reachable: false,
      base_url: this.cfg.base_url,
      ui_url: this.cfg.ui_url,
      cloud_docs_enabled: this.app.config.cloud.enabled,
      default_notebooks: {
        policy_id: this.defaultIds.policy,
        policy_name: this.cfg.default_notebooks.policy,
        oa_id: this.defaultIds.oa,
        oa_name: this.cfg.default_notebooks.oa,
      },
    };
    if (!this.cfg.enabled) return base;
    const h = await this.provider.health();
    base.reachable = h.ok;
    if (h.error) base.error = h.error;
    if (h.ok) {
      try {
        if (this.isExternalGoogleNotebook()) {
          const list = await this.provider.listNotebooks();
          const matched = this.matchDefaultNotebooks(list);
          base.default_notebooks.policy_id = matched.policy;
          base.default_notebooks.oa_id = matched.oa;
        } else {
          const defs = await this.ensureDefaultNotebooks();
          base.default_notebooks.policy_id = defs.policy;
          base.default_notebooks.oa_id = defs.oa;
        }
      } catch (e) {
        base.error = e instanceof Error ? e.message : String(e);
      }
    }
    return base;
  }

  async listNotebooks(): Promise<NotebookSummary[]> {
    if (this.isExternalGoogleNotebook()) {
      const list = await this.provider.listNotebooks();
      const matched = this.matchDefaultNotebooks(list);
      return list.map((n) => ({
        ...n,
        is_default: n.id === matched.policy ? "policy" : n.id === matched.oa ? "oa" : null,
      }));
    }
    const defs = await this.ensureDefaultNotebooks();
    const list = await this.provider.listNotebooks();
    return list.map((n) => ({
      ...n,
      is_default: n.id === defs.policy ? "policy" : n.id === defs.oa ? "oa" : null,
    }));
  }

  async reloadAuth(): Promise<{ ok: boolean; error?: string }> {
    if (this.provider instanceof NotebookLMClient) {
      return this.provider.reloadAuth();
    }
    return this.provider.health();
  }

  async refreshSource(sourceId: string, notebookId?: string): Promise<void> {
    if (this.provider instanceof NotebookLMClient) {
      await this.provider.refreshSource(sourceId, notebookId);
    }
  }

  createNotebook(name: string, description = ""): Promise<NotebookSummary> {
    const trimmed = name.trim().slice(0, 120);
    if (!trimmed) throw new OaError("INVALID_ARGUMENT", "笔记本名称不能为空");
    return this.provider.createNotebook(trimmed, description.trim().slice(0, 500));
  }

  updateNotebook(id: string, patch: { name?: string; description?: string; archived?: boolean }): Promise<NotebookSummary> {
    return this.provider.updateNotebook(id, patch);
  }

  async deleteNotebook(id: string): Promise<void> {
    if (id === this.defaultIds.policy || id === this.defaultIds.oa) {
      throw new OaError("POLICY_DENIED", "系统默认笔记本不可删除");
    }
    await this.provider.deleteNotebook(id);
  }

  /** 将本地 kb_docs 元数据叠加到来源列表上，补齐文号与失效状态。 */
  private lookupDocBySourceId(sourceId: string): { link: LinkRow; doc: KbDoc | null } | null {
    const link = this.db.prepare("SELECT * FROM kb_notebook_links WHERE source_id = ? LIMIT 1").get(sourceId) as LinkRow | undefined;
    if (!link) return null;
    if (!link.doc_id) return { link, doc: null };
    try {
      return { link, doc: this.app.memory.doc(link.doc_id) };
    } catch {
      return { link, doc: null };
    }
  }

  private enrichSource<T extends NotebookSource>(s: T): T {
    const found = this.lookupDocBySourceId(s.id);
    const titleObsolete = /^【(?:已废止|已被[^】]+替代)】/.test(s.title);
    if (!found) {
      return titleObsolete ? { ...s, is_obsolete: true } : s;
    }
    const d = found.doc;
    const isObsolete = titleObsolete || (d ? d.status !== "active" : false);
    return {
      ...s,
      doc_id: found.link.doc_id,
      request_id: found.link.request_id,
      doc_no: d?.doc_no ?? null,
      issuer: d?.issuer ?? null,
      effective_date: d?.effective_date ?? null,
      expiry_date: d?.expiry_date ?? null,
      doc_status: d?.status ?? null,
      superseded_by: d?.superseded_by ?? null,
      is_obsolete: isObsolete,
    };
  }

  private enrichCitations(citations: KBCitation[]): { citations: KBCitation[]; warnings: string[] } {
    const warnings: string[] = [];
    const enriched = citations.map((c, idx) => {
      const found = this.lookupDocBySourceId(c.source_id);
      const d = found?.doc ?? null;
      const title = d?.title || c.title;
      const isObsolete = /^【(?:已废止|已被[^】]+替代)】/.test(c.title) || (d ? d.status !== "active" : false);
      if (isObsolete) {
        const reason = d?.status === "repealed" ? "已废止" : d?.status === "superseded" ? "已被新文替代" : d?.status === "expired" ? "已过期" : "已失效";
        warnings.push(`引用 [${idx + 1}]《${title}》${d?.doc_no ? `（${d.doc_no}）` : ""}状态为【${reason}】，请勿直接作为现行口径依据。`);
      }
      return {
        ...c,
        index: idx + 1,
        title,
        doc_id: found?.link.doc_id ?? c.doc_id ?? null,
        doc_no: d?.doc_no ?? c.doc_no ?? null,
        doc_status: d?.status ?? c.doc_status ?? null,
        superseded_by: d?.superseded_by ?? c.superseded_by ?? null,
        is_obsolete: isObsolete,
      };
    });
    return { citations: enriched, warnings: [...new Set(warnings)] };
  }

  async listSources(notebookId?: string): Promise<NotebookSource[]> {
    const list = await this.provider.listSources(notebookId);
    return list.map((s) => this.enrichSource(s));
  }

  async getSource(sourceId: string): Promise<NotebookSourceDetail> {
    const d = await this.provider.getSource(sourceId);
    return this.enrichSource(d);
  }

  async addTextSource(input: CreateSourceTextInput): Promise<NotebookSource> {
    const src = await this.provider.createTextSource({
      ...input,
      title: input.title.trim().slice(0, 300),
      content: sanitizeForPersonalKb(input.content),
    });
    return this.enrichSource(src);
  }

  async addUrlSource(input: CreateSourceUrlInput): Promise<NotebookSource> {
    const src = await this.provider.createUrlSource(input);
    return this.enrichSource(src);
  }

  async addFileSource(input: CreateSourceFileInput): Promise<NotebookSource> {
    const src = await this.provider.createFileSource(input);
    return this.enrichSource(src);
  }

  linkSource(notebookId: string, sourceId: string): Promise<void> {
    return this.provider.linkSourceToNotebook(notebookId, sourceId);
  }

  unlinkSource(notebookId: string, sourceId: string): Promise<void> {
    return this.provider.unlinkSourceFromNotebook(notebookId, sourceId);
  }

  async deleteSource(sourceId: string): Promise<void> {
    await this.provider.deleteSource(sourceId);
    this.db.prepare("DELETE FROM kb_notebook_links WHERE source_id = ?").run(sourceId);
  }

  // ---------- OA 公文自动入库 & 政策效力原地标注 ----------

  private upsertLink(input: {
    doc_id: string | null;
    request_id: string | null;
    notebook_id: string;
    source_id: string;
    source_title: string;
    synced_status: string;
  }): void {
    const existing = this.db
      .prepare("SELECT link_id FROM kb_notebook_links WHERE source_id = ? OR (doc_id IS NOT NULL AND doc_id = ?) OR (request_id IS NOT NULL AND request_id = ?) LIMIT 1")
      .get(input.source_id, input.doc_id, input.request_id) as { link_id: string } | undefined;
    const now = Date.now();
    if (existing) {
      this.db
        .prepare("UPDATE kb_notebook_links SET doc_id = COALESCE(?, doc_id), request_id = COALESCE(?, request_id), notebook_id = ?, source_id = ?, source_title = ?, synced_status = ?, updated_at = ? WHERE link_id = ?")
        .run(input.doc_id, input.request_id, input.notebook_id, input.source_id, input.source_title, input.synced_status, now, existing.link_id);
    } else {
      this.db
        .prepare("INSERT INTO kb_notebook_links(link_id, doc_id, request_id, notebook_id, source_id, source_title, synced_status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(`nbl_${randomUUID().slice(0, 10)}`, input.doc_id, input.request_id, input.notebook_id, input.source_id, input.source_title, input.synced_status, now);
    }
  }

  /** 公文批阅入库后自动路由推送到对应默认笔记本（政策 → 政策与办事依据；其余 → OA 公文与办理记录）。 */
  async syncCommittedCard(input: {
    card_id: string;
    request_id: string;
    title: string;
    summary?: string;
    opinion?: string;
    archive: Archive;
    doc_id?: string | null;
  }): Promise<NotebookSource | null> {
    if (!this.cfg.enabled) return null;
    // 映射到 Google NotebookLM 且已启用 Google Docs 云同步时，默认不重复创建散条文本来源（避免重复入库）
    const shouldAutoSync =
      this.cfg.auto_sync_cards ?? !(this.isExternalGoogleNotebook() && this.app.config.cloud.enabled);
    if (!shouldAutoSync) return null;
    const defs = await this.ensureDefaultNotebooks();
    const isPolicy = input.archive.handling.includes("policy") || Boolean(input.doc_id);
    const notebookId = isPolicy ? defs.policy : defs.oa;

    let markdown = "";
    let status: DocStatus = "active";
    if (input.doc_id) {
      const doc = this.app.memory.doc(input.doc_id);
      status = doc.status;
      const chunks = this.db
        .prepare("SELECT source, location, text FROM kb_chunks WHERE doc_id = ? ORDER BY chunk_id")
        .all(input.doc_id) as { source: string; location: string; text: string }[];
      markdown = formatKbDocMarkdown(doc, chunks, { summary: input.summary, opinion: input.opinion });
    } else {
      // 普通流转公文：尽量从本地缓存提取正文与附件全文
      const parts = [
        `# ${input.title}`,
        "",
        `- OA 公文编号：${input.request_id}`,
        `- 业务领域：${(input.archive.domains ?? []).join("、") || "未分类"}`,
        `- 处理类型：${(input.archive.handling ?? []).join("、") || "一般阅办"}`,
        `- 入库日期：${today()}`,
      ];
      if (input.summary?.trim()) parts.push(`\n## 批阅摘要\n${input.summary.trim()}`);
      if (input.opinion?.trim()) parts.push(`\n## 拟办意见\n${input.opinion.trim()}`);
      if (input.archive.tasks.length) {
        parts.push(
          `\n## 督办事项\n${input.archive.tasks.map((t, i) => `${i + 1}. ${t.item}（责任单位：${t.units.join("、") || "待定"}${t.deadline ? `；截止：${t.deadline}` : ""}）`).join("\n")}`,
        );
      }
      try {
        const d = await this.app.readDocument({ request_id: input.request_id, form_text_chars: 12_000 });
        if (d.form_text?.trim()) parts.push(`\n## 公文正文\n${d.form_text.trim()}`);
        for (const a of d.attachments.slice(0, 6)) {
          if (!a.downloadable) continue;
          try {
            const r = await this.app.readAttachment({ request_id: input.request_id, attachment_id: a.attachment_id, max_chars: 15_000 });
            const txt = r.text.trim();
            if (txt) parts.push(`\n### 附件：${a.name}\n${txt}`);
          } catch {
            /* skip unreadable attachment */
          }
        }
      } catch {
        /* 仅用摘要和意见也可入库 */
      }
      markdown = sanitizeForPersonalKb(parts.join("\n"));
    }

    const existing = this.db
      .prepare("SELECT * FROM kb_notebook_links WHERE (doc_id IS NOT NULL AND doc_id = ?) OR request_id = ? LIMIT 1")
      .get(input.doc_id ?? null, input.request_id) as LinkRow | undefined;

    let src: NotebookSource;
    if (existing) {
      src = await this.provider.updateSource(existing.source_id, { title: input.title, content: markdown });
    } else {
      src = await this.provider.createTextSource({ notebook_id: notebookId, title: input.title, content: markdown });
    }
    this.upsertLink({
      doc_id: input.doc_id ?? null,
      request_id: input.request_id,
      notebook_id: existing?.notebook_id ?? notebookId,
      source_id: src.id,
      source_title: src.title,
      synced_status: status,
    });
    return this.enrichSource(src);
  }

  /** 原地标注失效政策：不挪动笔记本，在原笔记本重建带失效横幅的新版本（同步更新向量索引）并替换旧来源映射。 */
  async markPolicyStatus(
    oldDoc: { doc_id: string; title: string; doc_no?: string | null },
    status: "superseded" | "repealed",
    newDoc?: { title: string; doc_no?: string | null },
  ): Promise<boolean> {
    if (!this.cfg.enabled) return false;
    const link = this.db.prepare("SELECT * FROM kb_notebook_links WHERE doc_id = ? LIMIT 1").get(oldDoc.doc_id) as LinkRow | undefined;
    if (!link) return false;
    const detail = await this.provider.getSource(link.source_id);
    const nextTitle = formatObsoleteTitle(detail.title || oldDoc.title, status, newDoc);
    const nextContent = prependObsoleteBanner(detail.full_text || "", status, today(), newDoc);
    const targetNotebooks = detail.notebook_ids.length ? detail.notebook_ids : [link.notebook_id];
    const primaryNb = targetNotebooks[0]!;
    // Open Notebook 的 PUT /api/sources/{id} 仅改标题/标签，因此重建带失效横幅的文本源以同步向量，再挂回原笔记本并删除旧源
    const created = await this.provider.createTextSource({ notebook_id: primaryNb, title: nextTitle, content: nextContent });
    for (const nbId of targetNotebooks.slice(1)) {
      await this.provider.linkSourceToNotebook(nbId, created.id).catch(() => undefined);
    }
    await this.provider.deleteSource(link.source_id).catch(() => undefined);
    this.db
      .prepare("UPDATE kb_notebook_links SET source_id = ?, source_title = ?, synced_status = ?, updated_at = ? WHERE link_id = ?")
      .run(created.id, nextTitle, status, Date.now(), link.link_id);
    return true;
  }

  /** 存量迁移：幂等将本地 kb_docs 同步到「政策与办事依据」笔记本。 */
  async migrateExistingKbDocs(): Promise<{ total: number; created: number; updated: number; skipped: number; errors: string[] }> {
    if (!this.cfg.enabled) throw new OaError("CONFIG_INVALID", "Open Notebook 尚未启用");
    const defs = await this.ensureDefaultNotebooks();
    const docs = this.app.memory.listDocs({ status: "all" });
    let created = 0;
    let updated = 0;
    let skipped = 0;
    const errors: string[] = [];

    for (const doc of docs) {
      try {
        const link = this.db.prepare("SELECT * FROM kb_notebook_links WHERE doc_id = ? LIMIT 1").get(doc.doc_id) as LinkRow | undefined;
        const chunks = this.db
          .prepare("SELECT source, location, text FROM kb_chunks WHERE doc_id = ? ORDER BY chunk_id")
          .all(doc.doc_id) as { source: string; location: string; text: string }[];
        let supersededByTitle: string | null = null;
        if (doc.superseded_by) {
          try {
            supersededByTitle = this.app.memory.doc(doc.superseded_by).title;
          } catch {
            /* ignore */
          }
        }
        const md = formatKbDocMarkdown(doc, chunks, { supersededByTitle });
        const title =
          doc.status === "superseded" || doc.status === "repealed"
            ? formatObsoleteTitle(doc.title, doc.status, supersededByTitle ? { title: supersededByTitle } : undefined)
            : doc.title;

        if (link) {
          if (link.synced_status === doc.status && link.source_title === title) {
            skipped++;
            continue;
          }
          await this.provider.updateSource(link.source_id, { title, content: md });
          this.upsertLink({
            doc_id: doc.doc_id,
            request_id: doc.request_id,
            notebook_id: link.notebook_id,
            source_id: link.source_id,
            source_title: title,
            synced_status: doc.status,
          });
          updated++;
        } else {
          const src = await this.provider.createTextSource({ notebook_id: defs.policy, title, content: md });
          this.upsertLink({
            doc_id: doc.doc_id,
            request_id: doc.request_id,
            notebook_id: defs.policy,
            source_id: src.id,
            source_title: title,
            synced_status: doc.status,
          });
          created++;
        }
      } catch (e) {
        errors.push(`${doc.doc_id}（${doc.title}）：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { total: docs.length, created, updated, skipped, errors };
  }

  // ---------- 多轮流式问答、全局检索与场景模式 ----------

  listSessions(notebookId: string): Promise<KBChatSession[]> {
    return this.provider.listSessions(notebookId);
  }

  createSession(notebookId: string, title?: string): Promise<KBChatSession> {
    return this.provider.createSession(notebookId, title);
  }

  async getSession(sessionId: string): Promise<KBChatSession> {
    const s = await this.provider.getSession(sessionId);
    if (s.messages) {
      s.messages = s.messages.map((m) => (m.citations ? { ...m, citations: this.enrichCitations(m.citations).citations } : m));
    }
    return s;
  }

  deleteSession(sessionId: string): Promise<void> {
    return this.provider.deleteSession(sessionId);
  }

  async ask(
    input: NotebookAskInput,
    onDelta?: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<NotebookAskResult> {
    const q = input.question.trim().slice(0, 2000);
    if (!q) throw new OaError("INVALID_ARGUMENT", "问题不能为空");
    const mode: KBScenarioMode = input.mode ?? "free";
    const isGlobal = Boolean(input.global || !input.notebook_id);
    const wrapped = buildScenarioQuestion(q, mode, this.app.config.context.role);

    if (isGlobal) {
      const res = await this.provider.askGlobal(wrapped, onDelta, signal);
      const { citations, warnings } = this.enrichCitations(res.citations);
      return {
        session_id: null,
        answer: res.answer,
        citations,
        mode,
        global: true,
        obsolete_warnings: warnings,
      };
    }

    const notebookId = input.notebook_id!;
    let sessionId = input.session_id || null;
    if (!sessionId) {
      const created = await this.provider.createSession(notebookId, q.slice(0, 40));
      sessionId = created.id;
    }
    const res = await this.provider.executeChat(
      {
        session_id: sessionId,
        notebook_id: notebookId,
        message: wrapped,
        ...(input.source_ids ? { source_ids: input.source_ids } : {}),
      },
      onDelta,
      signal,
    );
    const { citations, warnings } = this.enrichCitations(res.citations);
    return {
      session_id: sessionId,
      answer: res.answer,
      citations,
      mode,
      global: false,
      obsolete_warnings: warnings,
    };
  }

  /** 混合语义检索（供公文批阅 Agent 与全局搜索调用；不可用时平滑降级返回 null 让调用方回退本地 FTS5）。 */
  async hybridSearch(query: string, opts: { limit?: number; notebook_id?: string } = {}): Promise<NotebookSearchHit[] | null> {
    if (!this.cfg.enabled) return null;
    try {
      const hits = await this.provider.search(query, opts);
      return hits.map((h) => {
        const found = this.lookupDocBySourceId(h.source_id);
        const d = found?.doc ?? null;
        const isObsolete = /^【(?:已废止|已被[^】]+替代)】/.test(h.title) || (d ? d.status !== "active" : false);
        return {
          ...h,
          doc_id: found?.link.doc_id ?? null,
          doc_no: d?.doc_no ?? null,
          doc_status: d?.status ?? null,
          superseded_by: d?.superseded_by ?? null,
          is_obsolete: isObsolete,
        };
      });
    } catch (e) {
      log.warn("open-notebook hybrid search failed, falling back to local SQLite", {
        error: e instanceof Error ? e.message : String(e),
      });
      return null;
    }
  }

  // ---------- 笔记沉淀 & 反向转来源 ----------

  listNotes(notebookId?: string): Promise<KBNote[]> {
    return this.provider.listNotes(notebookId);
  }

  createNote(input: { notebook_id: string; title: string; content: string; note_type?: "human" | "ai" }): Promise<KBNote> {
    const title = input.title.trim().slice(0, 200);
    const content = input.content.trim();
    if (!title || !content) throw new OaError("INVALID_ARGUMENT", "笔记标题与内容不能为空");
    return this.provider.createNote({ ...input, title, content: sanitizeForPersonalKb(content) });
  }

  updateNote(noteId: string, patch: { title?: string; content?: string }): Promise<KBNote> {
    return this.provider.updateNote(noteId, {
      ...(patch.title !== undefined ? { title: patch.title.trim().slice(0, 200) } : {}),
      ...(patch.content !== undefined ? { content: sanitizeForPersonalKb(patch.content) } : {}),
    });
  }

  deleteNote(noteId: string): Promise<void> {
    return this.provider.deleteNote(noteId);
  }

  /** 将已沉淀的笔记反向写入该笔记本作为新来源（形成知识复利）。 */
  async promoteNoteToSource(notebookId: string, noteId: string): Promise<NotebookSource> {
    const notes = await this.provider.listNotes(notebookId);
    const note = notes.find((n) => n.id === noteId);
    if (!note) throw new OaError("INVALID_ARGUMENT", "未找到对应笔记");
    const src = await this.provider.createTextSource({
      notebook_id: notebookId,
      title: `【沉淀笔记】${note.title}`,
      content: note.content,
      source_type: "note",
    });
    return this.enrichSource(src);
  }

  // ---------- 音频播客生成与播放 ----------

  listPodcasts(): Promise<KBPodcastEpisode[]> {
    return this.provider.listPodcasts();
  }

  generatePodcast(input: {
    notebook_id?: string;
    source_ids?: string[];
    episode_name: string;
    instructions?: string;
    episode_profile?: string;
    speaker_profile?: string;
  }): Promise<KBPodcastEpisode> {
    const name = input.episode_name.trim().slice(0, 120);
    if (!name) throw new OaError("INVALID_ARGUMENT", "播客标题不能为空");
    return this.provider.generatePodcast({ ...input, episode_name: name });
  }

  streamPodcastAudio(episodeId: string, rangeHeader?: string): Promise<AudioProxyResponse> {
    return this.provider.streamPodcastAudio(episodeId, rangeHeader);
  }

  // ---------- 问答结论一键转为督办事项 ----------

  createTaskFromAnswer(
    input: {
      item: string;
      units: string[];
      direction?: "down" | "up";
      deadline?: string | null;
      source_title?: string;
      quote?: string;
    },
    user: string,
  ): TaskRow {
    const item = input.item.trim().slice(0, 300);
    if (!item) throw new OaError("INVALID_ARGUMENT", "督办事项内容不能为空");
    const units = input.units.map((u) => u.trim()).filter(Boolean).slice(0, 8);
    if (!units.length) throw new OaError("INVALID_ARGUMENT", "请至少指定一个责任单位");
    const deadline = input.deadline && /^\d{4}-\d{2}-\d{2}$/.test(input.deadline) ? input.deadline : null;
    const taskId = `t_${randomUUID().slice(0, 8)}`;
    const reqId = `kb_${Date.now()}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO tasks(task_id, request_id, source_title, seq, item, units_json, direction, deadline, deadline_text, quote, source, status, progress_json, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?, NULL, ?, '知识库问答', 'open', '[]', ?, ?, ?)`,
      )
      .run(
        taskId,
        reqId,
        (input.source_title || "知识库问答转督办").slice(0, 200),
        item,
        JSON.stringify(units),
        input.direction === "up" ? "up" : "down",
        deadline,
        input.quote ? input.quote.slice(0, 500) : null,
        user,
        now,
        now,
      );
    this.app.store.audit("kb_to_task", { task_id: taskId, user });
    if (this.app.googleTasks.listId) void this.app.googleTasks.publish().catch(() => undefined);
    return this.app.memory.task(taskId);
  }
}
