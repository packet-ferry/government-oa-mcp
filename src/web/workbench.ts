// 批阅工作台：批次编排（逐件串行调用批阅智能体）、卡片存取、追问、批准提交。事件经 EventEmitter 推给 SSE。
// 批准只来自已认证用户的网页操作；智能体没有任何批准通道。
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { App } from "../app.js";
import { createLlm, type ChatMessage, type LlmClient } from "../agent/llm.js";
import { askAboutDocument, reviewDocument, type Card, type ReviewOptions, type ReviewResult } from "../agent/reviewer.js";
import { ClaudeCodeReviewer } from "../agent/claude-code.js";
import { OaError } from "../core/errors.js";
import { log } from "../core/log.js";
import { normalizeOpinion } from "../submit/opinion.js";

export type CardStatus = "queued" | "reviewing" | "ready" | "failed" | "submitting" | "submitted" | "submit_failed" | "unknown" | "skipped";

export interface CardRow {
  card_id: string;
  batch_id: string;
  seq: number;
  request_id: string;
  title: string;
  received_at: string | null;
  sender: string | null;
  status: CardStatus;
  card: Card | null;
  draft_opinion: string | null;
  final_opinion: string | null;
  error: string | null;
  operation_id: string | null;
  usage: { input: number; output: number } | null;
  updated_at: number;
}

export interface WorkbenchEvent {
  type: "batch" | "card" | "log";
  batch_id?: string;
  card_id?: string;
  status?: string;
  message?: string;
}

/** 批阅智能体的统一接口：进程内 LLM（API）或 Claude Code（订阅）。 */
export interface Reviewer {
  readonly label: string;
  review(requestId: string, title: string, signal?: AbortSignal): Promise<ReviewResult>;
  ask(requestId: string, prior: ChatMessage[], question: string): Promise<{ answer: string; revised_opinion: string | null; usage: { input: number; output: number } }>;
}

class LlmReviewer implements Reviewer {
  readonly label: string;
  constructor(
    private readonly app: App,
    private readonly llm: LlmClient,
    private readonly opts: () => ReviewOptions,
  ) {
    this.label = llm.label;
  }
  review(requestId: string, title: string, signal?: AbortSignal): Promise<ReviewResult> {
    return reviewDocument(this.app, this.llm, requestId, title, this.opts(), signal);
  }
  async ask(requestId: string, prior: ChatMessage[], question: string) {
    const r = await askAboutDocument(this.app, this.llm, requestId, prior, question, this.opts());
    return { answer: r.answer, revised_opinion: r.revised_opinion, usage: r.usage };
  }
}

export class Workbench {
  readonly events = new EventEmitter();
  private running: { batchId: string; abort: AbortController } | null = null;
  private reviewerInstance: Reviewer | undefined;

  constructor(
    private readonly app: App,
    private readonly llmFactory?: () => LlmClient,
  ) {
    this.events.setMaxListeners(50);
    // 进程重启：未完成的批次与卡片如实标记，不自动重跑
    const db = app.store.db;
    db.prepare("UPDATE web_batches SET status = 'interrupted' WHERE status = 'running'").run();
    db.prepare("UPDATE web_cards SET status = 'failed', error = '服务重启，批阅中断（可点“重新批阅失败件”）', updated_at = ? WHERE status IN ('queued','reviewing')").run(Date.now());
    // 提交中被打断：OA 侧可能已生效，标为待核验，由用户点“核验结果”按日志确认，绝不自动重提
    db.prepare("UPDATE web_cards SET status = 'unknown', error = '服务重启时正在提交，结果未知，请核验', updated_at = ? WHERE status = 'submitting'").run(Date.now());
  }

  /** 当前批阅智能体（按配置创建；设置变更后调用 resetReviewer 重新创建） */
  private reviewer(): Reviewer {
    if (!this.reviewerInstance) {
      if (this.llmFactory) this.reviewerInstance = new LlmReviewer(this.app, this.llmFactory(), () => this.opts());
      else if (this.app.config.llm.provider === "claude-code") this.reviewerInstance = new ClaudeCodeReviewer(this.app);
      else this.reviewerInstance = new LlmReviewer(this.app, createLlm(this.app.config.llm), () => this.opts());
    }
    return this.reviewerInstance;
  }

  resetReviewer(): void {
    this.reviewerInstance = undefined;
  }

  reviewerLabel(): string {
    try {
      return this.reviewer().label;
    } catch (e) {
      return `未就绪：${e instanceof Error ? e.message : String(e)}`;
    }
  }

  private opts(): ReviewOptions {
    const c = this.app.config.llm;
    return { maxSteps: c.max_steps, toolResultChars: c.tool_result_chars, totalChars: c.total_chars };
  }

  private emit(e: WorkbenchEvent): void {
    this.events.emit("event", e);
  }

  private row(r: Record<string, unknown>): CardRow {
    return {
      card_id: String(r["card_id"]),
      batch_id: String(r["batch_id"]),
      seq: Number(r["seq"]),
      request_id: String(r["request_id"]),
      title: String(r["title"]),
      received_at: (r["received_at"] as string | null) ?? null,
      sender: (r["sender"] as string | null) ?? null,
      status: r["status"] as CardStatus,
      card: r["card_json"] ? (JSON.parse(String(r["card_json"])) as Card) : null,
      draft_opinion: (r["draft_opinion"] as string | null) ?? null,
      final_opinion: (r["final_opinion"] as string | null) ?? null,
      error: (r["error"] as string | null) ?? null,
      operation_id: (r["operation_id"] as string | null) ?? null,
      usage: r["usage_json"] ? (JSON.parse(String(r["usage_json"])) as { input: number; output: number }) : null,
      updated_at: Number(r["updated_at"]),
    };
  }

  card(cardId: string): CardRow {
    const r = this.app.store.db.prepare("SELECT * FROM web_cards WHERE card_id = ?").get(cardId) as Record<string, unknown> | undefined;
    if (!r) throw new OaError("INVALID_ARGUMENT", "卡片不存在");
    return this.row(r);
  }

  private setCard(cardId: string, patch: Partial<Record<string, string | number | null>>): void {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    this.app.store.db.prepare(`UPDATE web_cards SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE card_id = ?`).run(...keys.map((k) => patch[k] ?? null), Date.now(), cardId);
    const c = this.card(cardId);
    this.emit({ type: "card", card_id: cardId, batch_id: c.batch_id, status: c.status });
  }

  listBatches(limit = 20): Record<string, unknown>[] {
    return this.app.store.db.prepare("SELECT batch_id, created_by, created_at, status, limit_n, model, note FROM web_batches ORDER BY created_at DESC LIMIT ?").all(limit) as Record<string, unknown>[];
  }

  batch(batchId: string): { batch: Record<string, unknown>; cards: CardRow[] } {
    const b = this.app.store.db.prepare("SELECT * FROM web_batches WHERE batch_id = ?").get(batchId) as Record<string, unknown> | undefined;
    if (!b) throw new OaError("INVALID_ARGUMENT", "批次不存在");
    const cards = (this.app.store.db.prepare("SELECT * FROM web_cards WHERE batch_id = ? ORDER BY seq").all(batchId) as Record<string, unknown>[]).map((r) => this.row(r));
    return { batch: b, cards };
  }

  runningBatch(): string | null {
    return this.running?.batchId ?? null;
  }

  /** 新建批次：读最新 N 件（跳过指定件），逐件批阅。同一时刻只运行一个批次。 */
  async startBatch(user: string, limit: number, skip: string[]): Promise<string> {
    if (this.running) throw new OaError("LOCK_BUSY", "已有批次正在批阅，请等待完成或取消");
    if (!Number.isInteger(limit) || limit < 1 || limit > 30) throw new OaError("INVALID_ARGUMENT", "件数需在 1~30 之间");
    const model = this.reviewer().label;
    const batchId = `b_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    this.app.store.db
      .prepare("INSERT INTO web_batches(batch_id, created_by, created_at, status, limit_n, skip_json, model) VALUES (?, ?, ?, 'running', ?, ?, ?)")
      .run(batchId, user, Date.now(), limit, JSON.stringify(skip), model);
    this.app.store.audit("web_batch_start", { batch_id: batchId, user, limit, skip_count: skip.length, model });
    const abort = new AbortController();
    this.running = { batchId, abort };
    void this.runBatch(batchId, limit, skip, abort.signal).finally(() => {
      this.running = null;
    });
    return batchId;
  }

  cancelBatch(batchId: string, user: string): void {
    if (this.running?.batchId !== batchId) throw new OaError("INVALID_ARGUMENT", "该批次不在运行中");
    this.running.abort.abort();
    this.app.store.audit("web_batch_cancel", { batch_id: batchId, user });
  }

  /** 逐件批阅（串行）。取消后余下的件标为已跳过。 */
  private async reviewCards(cards: CardRow[], signal: AbortSignal): Promise<void> {
    for (const c of cards) {
      if (signal.aborted) {
        this.setCard(c.card_id, { status: "skipped", error: "批次已取消" });
        continue;
      }
      this.setCard(c.card_id, { status: "reviewing" });
      const r = await this.reviewer().review(c.request_id, c.title, signal);
      if (r.card) {
        const op = normalizeOpinion(r.card.opinion);
        this.setCard(c.card_id, { status: "ready", card_json: JSON.stringify(r.card), draft_opinion: op, final_opinion: op, usage_json: JSON.stringify(r.usage), transcript_json: JSON.stringify(r.transcript.slice(-40)), error: null });
      } else {
        this.setCard(c.card_id, { status: signal.aborted ? "skipped" : "failed", error: r.error, usage_json: JSON.stringify(r.usage), transcript_json: JSON.stringify(r.transcript.slice(-40)) });
      }
    }
  }

  private async runBatch(batchId: string, limit: number, skip: string[], signal: AbortSignal): Promise<void> {
    const db = this.app.store.db;
    const setBatch = (status: string, note?: string) => {
      db.prepare("UPDATE web_batches SET status = ?, note = COALESCE(?, note) WHERE batch_id = ?").run(status, note ?? null, batchId);
      this.emit({ type: "batch", batch_id: batchId, status, ...(note ? { message: note } : {}) });
    };
    try {
      this.emit({ type: "log", batch_id: batchId, message: "正在读取待办列表…" });
      const list = await this.app.listPending({ limit, skip_request_ids: skip });
      const items = list.items;
      const now = Date.now();
      items.forEach((it, i) => {
        db.prepare("INSERT INTO web_cards(card_id, batch_id, seq, request_id, title, received_at, sender, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)").run(
          `c_${randomUUID()}`,
          batchId,
          i + 1,
          it.request_id,
          it.title,
          it.received_at ?? null,
          it.sender ?? null,
          now,
        );
      });
      const note = `待办共 ${list.portal_total ?? "?"} 件，本批 ${items.length} 件${list.warnings.length ? `；${list.warnings.join("；")}` : ""}`;
      setBatch("running", note);
      await this.reviewCards(this.batch(batchId).cards, signal);
      await this.app.closeOwnedPages().catch(() => undefined);
      setBatch(signal.aborted ? "cancelled" : "done");
    } catch (e) {
      log.error("batch failed", { batch_id: batchId, error: e instanceof Error ? e.message : String(e) });
      setBatch("failed", e instanceof Error ? e.message.slice(0, 200) : String(e));
    }
  }


  /** 重新批阅本批中失败或跳过的件（如服务重启中断、模型超时）；已就绪/已提交的件不动。 */
  retryFailed(batchId: string, user: string): number {
    if (this.running) throw new OaError("LOCK_BUSY", "已有批次正在批阅，请等待完成或取消");
    const cards = this.batch(batchId).cards.filter((c) => c.status === "failed" || c.status === "skipped");
    if (!cards.length) throw new OaError("INVALID_ARGUMENT", "本批没有失败或跳过的件");
    const db = this.app.store.db;
    for (const c of cards) this.setCard(c.card_id, { status: "queued", error: null });
    db.prepare("UPDATE web_batches SET status = 'running' WHERE batch_id = ?").run(batchId);
    this.emit({ type: "batch", batch_id: batchId, status: "running" });
    this.app.store.audit("web_batch_retry", { batch_id: batchId, user, count: cards.length });
    const abort = new AbortController();
    this.running = { batchId, abort };
    void (async () => {
      let status = "done";
      try {
        await this.reviewCards(cards, abort.signal);
        await this.app.closeOwnedPages().catch(() => undefined);
        if (abort.signal.aborted) status = "cancelled";
      } catch (e) {
        log.error("batch retry failed", { batch_id: batchId, error: e instanceof Error ? e.message : String(e) });
        status = "failed";
      }
      db.prepare("UPDATE web_batches SET status = ? WHERE batch_id = ?").run(status, batchId);
      this.emit({ type: "batch", batch_id: batchId, status });
    })().finally(() => {
      this.running = null;
    });
    return cards.length;
  }

  /** 用户修改拟办意见（只改本地草稿，提交前需批准）。 */
  updateOpinion(cardId: string, opinion: string, user: string): CardRow {
    const c = this.card(cardId);
    if (c.status !== "ready" && c.status !== "submit_failed") throw new OaError("INVALID_ARGUMENT", `当前状态（${c.status}）不能修改意见`);
    const op = normalizeOpinion(opinion);
    if (!op || op.length > 2000) throw new OaError("INVALID_ARGUMENT", "意见不能为空且不超过 2000 字");
    this.setCard(cardId, { final_opinion: op, ...(c.status === "submit_failed" ? { status: "ready", error: null } : {}) });
    this.app.store.audit("web_opinion_edit", { card_id: cardId, user, len: op.length });
    return this.card(cardId);
  }

  messages(cardId: string): { role: string; content: string; created_at: number }[] {
    return this.app.store.db.prepare("SELECT role, content, created_at FROM web_messages WHERE card_id = ? ORDER BY id").all(cardId) as never;
  }

  /** 追问：基于该件卡片上下文回答；模型可提出修改后的意见草稿（不自动替换，需用户采纳）。 */
  async ask(cardId: string, question: string, user: string): Promise<{ answer: string; revised_opinion: string | null }> {
    const c = this.card(cardId);
    const q = question.trim().slice(0, 2000);
    if (!q) throw new OaError("INVALID_ARGUMENT", "问题不能为空");
    const prior: ChatMessage[] = [
      { role: "user", content: `这件公文（request_id=${c.request_id}，标题“${c.title}”）此前的批阅结果如下：${JSON.stringify(c.card)}；当前拟办意见：${c.final_opinion ?? ""}` },
      { role: "assistant", content: "已了解这件公文的批阅结果。" },
    ];
    for (const m of this.messages(cardId).slice(-10)) prior.push(m.role === "user" ? { role: "user", content: m.content } : { role: "assistant", content: m.content });
    this.app.store.db.prepare("INSERT INTO web_messages(card_id, role, content, created_by, created_at) VALUES (?, 'user', ?, ?, ?)").run(cardId, q, user, Date.now());
    const r = await this.reviewer().ask(c.request_id, prior, q);
    const answer = r.answer || (r.revised_opinion ? "已给出修改后的意见草稿。" : "（无回答）");
    this.app.store.db.prepare("INSERT INTO web_messages(card_id, role, content, created_by, created_at) VALUES (?, 'assistant', ?, NULL, ?)").run(cardId, answer + (r.revised_opinion ? `\n\n【建议意见】${r.revised_opinion}` : ""), Date.now());
    this.emit({ type: "card", card_id: cardId, batch_id: c.batch_id, status: c.status });
    return { answer, revised_opinion: r.revised_opinion };
  }

  /**
   * 批准并提交：用用户最终意见冻结（prepare，重新取内容版本）→ 以 Tailscale 身份授权 → 串行提交并核验。
   * 返回后在后台进行，结果经事件推送。
   */
  async approve(cardIds: string[], user: string): Promise<{ preview_id: string | null; rejected: { card_id: string; reason: string }[] }> {
    if (!cardIds.length) throw new OaError("INVALID_ARGUMENT", "没有选择公文");
    const cards = cardIds.map((id) => this.card(id));
    const bad = cards.filter((c) => (c.status !== "ready" && c.status !== "submit_failed") || !c.final_opinion);
    if (bad.length) throw new OaError("INVALID_ARGUMENT", `以下公文不可批准：${bad.map((c) => `${c.title}（${c.status}）`).join("；")}`);
    const prep = await this.app.prepareSubmission(cards.map((c) => ({ request_id: c.request_id, opinion: c.final_opinion!, action: "approve" as const })));
    const rejected: { card_id: string; reason: string }[] = [];
    for (const r of prep.rejected) {
      const c = cards.find((x) => x.request_id === r.request_id)!;
      rejected.push({ card_id: c.card_id, reason: r.reason });
      this.setCard(c.card_id, { status: "submit_failed", error: `未能冻结：${r.reason}` });
    }
    if (!prep.items.length) return { preview_id: null, rejected };
    const auth = this.app.submissions.authorize(prep.preview_id, prep.items.map((i) => i.operation_id), `tailscale:${user}`);
    for (const it of prep.items) {
      const c = cards.find((x) => x.request_id === it.request_id)!;
      this.setCard(c.card_id, { status: "submitting", operation_id: it.operation_id, error: null });
    }
    this.app.store.audit("web_approve", { user, preview_id: prep.preview_id, count: auth.authorized.length });
    void this.app.submitOpinion(prep.preview_id).then(
      (res) => {
        for (const r of res.results) {
          const c = cards.find((x) => x.request_id === r.request_id);
          if (!c) continue;
          const status: CardStatus = r.status === "succeeded" ? "submitted" : r.status === "unknown" ? "unknown" : "submit_failed";
          this.setCard(c.card_id, { status, error: r.status === "succeeded" ? null : r.reason });
        }
      },
      (e) => {
        for (const it of prep.items) {
          const c = cards.find((x) => x.request_id === it.request_id)!;
          this.setCard(c.card_id, { status: "unknown", error: `提交过程异常：${e instanceof Error ? e.message : String(e)}` });
        }
      },
    );
    return { preview_id: prep.preview_id, rejected };
  }

  /** 对结果待核验的件做只读核验。 */
  async recheck(cardId: string): Promise<CardRow> {
    const c = this.card(cardId);
    if (!c.operation_id) throw new OaError("INVALID_ARGUMENT", "该件没有提交记录");
    const s = await this.app.submissionStatus({ operation_id: c.operation_id });
    const op = s.operations[0];
    if (op) {
      const status: CardStatus = op.status === "succeeded" ? "submitted" : op.status === "unknown" ? "unknown" : op.status === "failed" ? "submit_failed" : c.status;
      this.setCard(cardId, { status, error: op.status === "succeeded" ? null : op.reason });
    }
    return this.card(cardId);
  }
}
