// 提交状态机：prepared → authorized → submitting → succeeded | failed | unknown。
// 意图先持久化再动作；点击之后的任何异常都记为 unknown；unknown 只能经核验改变，绝不自动重试。
import { randomBytes, randomUUID } from "node:crypto";
import type { Config } from "../core/config.js";
import { OaError } from "../core/errors.js";
import { log } from "../core/log.js";
import type { Store } from "../store/db.js";
import { pidAlive } from "../store/lease.js";
import { normalizeOpinion, sha256 } from "./opinion.js";
import { SubmitStageError, type OperationRow, type OperationStatus, type SubmissionDriver } from "./types.js";

export interface PrepareItem {
  request_id: string;
  opinion: string;
  action: "approve";
}

export interface PreviewItem {
  operation_id: string;
  request_id: string;
  title: string | null;
  current_node: string | null;
  action: string;
  opinion: string;
  opinion_sha256: string;
  content_version: string;
}

const BLOCKING: OperationStatus[] = ["prepared", "authorized", "submitting", "unknown", "succeeded"];

export class SubmissionService {
  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly driver: SubmissionDriver,
  ) {}

  /** 启动恢复：创建者进程已不存在的 submitting 一律转 unknown。 */
  recover(): number {
    const rows = this.store.db.prepare("SELECT operation_id, owner_pid FROM operations WHERE status = 'submitting'").all() as { operation_id: string; owner_pid: number | null }[];
    let n = 0;
    for (const r of rows) {
      if (r.owner_pid && r.owner_pid !== process.pid && pidAlive(r.owner_pid)) continue;
      this.setStatus(r.operation_id, "unknown", "服务在提交过程中中断，结果未知，需核验");
      n++;
    }
    // 过期未使用的授权：对应操作回到不可提交状态
    const now = Date.now();
    const expired = this.store.db.prepare("SELECT authorization_id, operation_ids FROM authorizations WHERE used_at IS NULL AND expires_at < ?").all(now) as { authorization_id: string; operation_ids: string }[];
    for (const a of expired) {
      for (const id of JSON.parse(a.operation_ids) as string[]) {
        const op = this.op(id);
        if (op?.status === "authorized") this.setStatus(id, "expired", "授权已过期，需重新准备");
      }
    }
    return n;
  }

  op(id: string): OperationRow | undefined {
    return this.store.db.prepare("SELECT * FROM operations WHERE operation_id = ?").get(id) as OperationRow | undefined;
  }

  opsOfPreview(previewId: string): OperationRow[] {
    return this.store.db.prepare("SELECT * FROM operations WHERE preview_id = ? ORDER BY created_at, rowid").all(previewId) as unknown as OperationRow[];
  }

  private setStatus(id: string, status: OperationStatus, reason: string | null, evidence?: Record<string, unknown>): void {
    this.store.db
      .prepare("UPDATE operations SET status = ?, status_reason = ?, evidence_json = COALESCE(?, evidence_json), updated_at = ? WHERE operation_id = ?")
      .run(status, reason, evidence ? JSON.stringify(evidence) : null, Date.now(), id);
    this.store.audit("operation_status", { operation_id: id, status, reason });
    if(status === "succeeded") {
      const op=this.op(id);
      if(op) this.store.db.prepare("INSERT OR IGNORE INTO domain_events VALUES(?,?,?,?,'pending',?)").run(`submission:${id}`,`submission:${id}`,"submission-succeeded",JSON.stringify({operationId:id,requestId:op.request_id}),Date.now());
    }
  }

  async prepare(items: PrepareItem[]): Promise<{ preview_id: string; items: PreviewItem[]; rejected: { request_id: string; code: string; reason: string }[] }> {
    if (items.length === 0) throw new OaError("INVALID_ARGUMENT", "没有待冻结的意见");
    if (items.length > 30) throw new OaError("INVALID_ARGUMENT", "单次最多冻结 30 件");
    const seen = new Set<string>();
    const previewId = `pv_${randomUUID()}`;
    const accepted: PreviewItem[] = [];
    const rejected: { request_id: string; code: string; reason: string }[] = [];
    let accountId: string | null | undefined;
    for (const item of items) {
      const opinion = normalizeOpinion(item.opinion);
      if (seen.has(item.request_id)) {
        rejected.push({ request_id: item.request_id, code: "INVALID_ARGUMENT", reason: "同一预览中重复的公文" });
        continue;
      }
      seen.add(item.request_id);
      if (!opinion) {
        rejected.push({ request_id: item.request_id, code: "INVALID_ARGUMENT", reason: "意见为空" });
        continue;
      }
      if (opinion.length > 2000) {
        rejected.push({ request_id: item.request_id, code: "INVALID_ARGUMENT", reason: "意见超过 2000 字" });
        continue;
      }
      const blocking = this.store.db
        .prepare(`SELECT operation_id, status FROM operations WHERE request_id = ? AND status IN (${BLOCKING.map(() => "?").join(",")}) ORDER BY created_at DESC LIMIT 1`)
        .get(item.request_id, ...BLOCKING) as { operation_id: string; status: string } | undefined;
      if (blocking && blocking.status !== "prepared") {
        rejected.push({
          request_id: item.request_id,
          code: blocking.status === "unknown" ? "SUBMISSION_UNKNOWN" : "INVALID_ARGUMENT",
          reason: `该公文已有状态为 ${blocking.status} 的操作 ${blocking.operation_id}${blocking.status === "unknown" ? "，请先用 get_submission_status 核验" : ""}`,
        });
        continue;
      }
      if (blocking?.status === "prepared") this.setStatus(blocking.operation_id, "cancelled", "被新的预览取代");
      let snap;
      try {
        snap = await this.driver.snapshot(item.request_id);
      } catch (e) {
        rejected.push({ request_id: item.request_id, code: e instanceof OaError ? e.code : "INTERNAL", reason: e instanceof Error ? e.message : String(e) });
        continue;
      }
      if (!snap.actionable) {
        rejected.push({ request_id: item.request_id, code: "DOCUMENT_CHANGED", reason: snap.actionable_reason ?? "当前账号在该公文上没有可办理的批准操作" });
        continue;
      }
      if (accountId === undefined) accountId = snap.account?.id ?? null;
      const operationId = `op_${randomUUID()}`;
      const now = Date.now();
      this.store.db
        .prepare(
          `INSERT INTO operations(operation_id, preview_id, request_id, title, action, opinion, opinion_sha256, content_version, account_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?)`,
        )
        .run(operationId, previewId, item.request_id, snap.title, item.action, opinion, sha256(opinion), snap.content_version, snap.account?.id ?? null, now, now);
      accepted.push({
        operation_id: operationId,
        request_id: item.request_id,
        title: snap.title,
        current_node: snap.current_node,
        action: item.action,
        opinion,
        opinion_sha256: sha256(opinion),
        content_version: snap.content_version,
      });
    }
    if (accepted.length) {
      this.store.db.prepare("INSERT INTO previews(preview_id, created_at, account_id, status) VALUES (?, ?, ?, 'open')").run(previewId, Date.now(), accountId ?? null);
      this.store.audit("preview_prepared", { preview_id: previewId, count: accepted.length });
    }
    return { preview_id: accepted.length ? previewId : "", items: accepted, rejected };
  }

  /** 预览中仍待授权的项（App 签名批准时据此授权） */
  previewItems(previewId: string): { operation_id: string; request_id: string }[] {
    return this.opsOfPreview(previewId)
      .filter((o) => o.status === "prepared")
      .map((o) => ({ operation_id: o.operation_id, request_id: o.request_id }));
  }

  /** 由审核页在人工认证成功后调用：只授权用户勾选、且仍为 prepared 的项，签发一次性授权。 */
  authorize(previewId: string, operationIds: string[], method: string): { authorization_id: string; expires_at: number; authorized: string[] } {
    return this.store.tx(() => {
      const preview = this.store.db.prepare("SELECT status FROM previews WHERE preview_id = ?").get(previewId) as { status: string } | undefined;
      if (!preview || preview.status !== "open") throw new OaError("CONFIRMATION_REQUIRED", "预览不存在或已关闭");
      const ops = this.opsOfPreview(previewId);
      const chosen = ops.filter((o) => operationIds.includes(o.operation_id) && o.status === "prepared");
      if (chosen.length === 0) throw new OaError("CONFIRMATION_REQUIRED", "没有可授权的项");
      const authorizationId = `au_${randomBytes(16).toString("hex")}`;
      const expiresAt = Date.now() + this.config.submission.authorization_ttl_ms;
      for (const o of chosen) {
        this.store.db.prepare("UPDATE operations SET status = 'authorized', authorization_id = ?, updated_at = ? WHERE operation_id = ?").run(authorizationId, Date.now(), o.operation_id);
      }
      for (const o of ops) {
        if (!chosen.includes(o) && o.status === "prepared") {
          this.store.db.prepare("UPDATE operations SET status = 'cancelled', status_reason = '审核时未勾选', updated_at = ? WHERE operation_id = ?").run(Date.now(), o.operation_id);
        }
      }
      this.store.db.prepare("UPDATE previews SET status = 'approved' WHERE preview_id = ?").run(previewId);
      this.store.db
        .prepare("INSERT INTO authorizations(authorization_id, preview_id, operation_ids, approved_at, expires_at, used_at, method) VALUES (?, ?, ?, ?, ?, NULL, ?)")
        .run(authorizationId, previewId, JSON.stringify(chosen.map((o) => o.operation_id)), Date.now(), expiresAt, method);
      this.store.audit("authorized", { preview_id: previewId, authorization_id: authorizationId, count: chosen.length, method });
      return { authorization_id: authorizationId, expires_at: expiresAt, authorized: chosen.map((o) => o.operation_id) };
    });
  }

  reject(previewId: string): void {
    this.store.tx(() => {
      for (const o of this.opsOfPreview(previewId)) if (o.status === "prepared") this.setStatus(o.operation_id, "cancelled", "用户在审核页拒绝");
      this.store.db.prepare("UPDATE previews SET status = 'rejected' WHERE preview_id = ?").run(previewId);
    });
  }

  /** 串行执行某预览已授权的项。授权一次性：开始即标记 used，重放被拒。 */
  async submit(previewId: string): Promise<{ results: { operation_id: string; request_id: string; status: OperationStatus; reason: string | null }[] }> {
    const auth = this.store.tx(() => {
      const a = this.store.db.prepare("SELECT * FROM authorizations WHERE preview_id = ? ORDER BY approved_at DESC LIMIT 1").get(previewId) as
        | { authorization_id: string; operation_ids: string; expires_at: number; used_at: number | null }
        | undefined;
      if (!a) throw new OaError("CONFIRMATION_REQUIRED", "该预览没有经过人工批准（需在本机审核页勾选并通过 Touch ID/系统密码确认）");
      if (a.used_at) throw new OaError("CONFIRMATION_REQUIRED", "该授权已使用（审核页批准后可能已自动提交），不能重放；请用 get_submission_status 查看结果");
      if (a.expires_at < Date.now()) throw new OaError("CONFIRMATION_REQUIRED", "授权已过期，请重新准备并批准");
      this.store.db.prepare("UPDATE authorizations SET used_at = ? WHERE authorization_id = ?").run(Date.now(), a.authorization_id);
      return a;
    });
    const results: { operation_id: string; request_id: string; status: OperationStatus; reason: string | null }[] = [];
    for (const id of JSON.parse(auth.operation_ids) as string[]) {
      const op = this.op(id);
      if (!op) continue;
      if (op.status !== "authorized" || op.authorization_id !== auth.authorization_id) {
        results.push({ operation_id: id, request_id: op.request_id, status: op.status, reason: "状态不是 authorized，跳过" });
        continue;
      }
      await this.submitOne(op);
      const after = this.op(id)!;
      results.push({ operation_id: id, request_id: after.request_id, status: after.status, reason: after.status_reason });
    }
    return { results };
  }

  private async submitOne(op: OperationRow): Promise<void> {
    // 1) 提交前重新核对
    let snap;
    try {
      snap = await this.driver.snapshot(op.request_id);
    } catch (e) {
      this.setStatus(op.operation_id, "failed", `提交前读取公文失败：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const checks: string[] = [];
    if (snap.request_id !== op.request_id) checks.push("request ID 不一致");
    if (!snap.actionable) checks.push(snap.actionable_reason ?? "当前不可办理");
    if (snap.content_version !== op.content_version) checks.push("公文内容版本已变化");
    if (this.config.submission.require_verified_account && !snap.account) checks.push("无法验证当前登录账号");
    if ((snap.account?.id ?? null) !== op.account_id) checks.push("当前登录账号与冻结时不一致");
    if (sha256(op.opinion) !== op.opinion_sha256) checks.push("意见原文校验失败");
    if (checks.length) {
      this.setStatus(op.operation_id, "failed", `提交前核对未通过：${checks.join("；")}（未点击批准）`, { checks });
      return;
    }
    // 2) 意图先持久化
    const started = Date.now();
    this.store.db.prepare("UPDATE operations SET status = 'submitting', submit_started_at = ?, owner_pid = ?, updated_at = ? WHERE operation_id = ?").run(started, process.pid, started, op.operation_id);
    this.store.audit("submitting", { operation_id: op.operation_id, request_id: op.request_id, opinion_sha256: op.opinion_sha256 });
    let clicked = false;
    let observation: Record<string, unknown> | undefined;
    try {
      observation = (await this.driver.fillAndApprove(op.request_id, op.opinion, () => {
        clicked = true;
        this.store.audit("approve_click", { operation_id: op.operation_id });
      })) || undefined;
      if (observation) this.store.audit("post_click", { operation_id: op.operation_id, ...observation });
    } catch (e) {
      const obs = (e as { observation?: Record<string, unknown> }).observation;
      if (obs) this.store.audit("post_click", { operation_id: op.operation_id, ...obs });
      if (e instanceof SubmitStageError && e.stage === "before_click" && !clicked) {
        this.setStatus(op.operation_id, "failed", `未点击批准：${e.message}`);
        return;
      }
      this.setStatus(op.operation_id, "unknown", `点击批准后出现异常，结果未知：${e instanceof Error ? e.message : String(e)}`, obs ? { post_click: obs } : undefined);
      return;
    }
    // 3) 核验
    const outcome = await this.verifyWithin(op, started);
    const evidence = { ...outcome.evidence, ...(observation ? { post_click: observation } : {}) };
    if (outcome.result === "succeeded") {
      this.setStatus(op.operation_id, "succeeded", "已在流程记录中核验到本账号的意见", evidence);
      await this.driver.releasePages?.(op.request_id).catch(() => undefined);
    }
    else this.setStatus(op.operation_id, "unknown", outcome.result === "not_submitted" ? "点击后仍可办理且未找到意见记录，结果待核验（不会自动重试）" : "无法确认处理结果", evidence);
  }

  private async verifyWithin(op: OperationRow, since: number) {
    const deadline = Date.now() + this.config.submission.verify_timeout_ms;
    let last = { result: "unknown" as const, evidence: {} as Record<string, unknown> } as Awaited<ReturnType<SubmissionDriver["verify"]>>;
    while (Date.now() < deadline) {
      try {
        last = await this.driver.verify(op.request_id, op.opinion, op.account_id ? { id: op.account_id, name: null, source: "frozen" } : null, since);
        if (last.result === "succeeded") return last;
      } catch (e) {
        last = { result: "unknown", evidence: { error: e instanceof Error ? e.message : String(e) } };
      }
      await new Promise((r) => setTimeout(r, 5_000));
    }
    return last;
  }

  /** 查询/核验：unknown 项执行只读核验；明确未提交 → failed（可重新准备），找到记录 → succeeded。 */
  async status(ref: { operation_id?: string; preview_id?: string }, verify = true) {
    const ops = ref.operation_id ? [this.op(ref.operation_id)].filter((x): x is OperationRow => !!x) : ref.preview_id ? this.opsOfPreview(ref.preview_id) : [];
    if (ops.length === 0) throw new OaError("INVALID_ARGUMENT", "未找到对应的操作");
    for (const op of ops) {
      if (!verify || op.status !== "unknown") continue;
      try {
        const out = await this.driver.verify(op.request_id, op.opinion, op.account_id ? { id: op.account_id, name: null, source: "frozen" } : null, op.submit_started_at ?? op.created_at);
        if (out.result === "succeeded") {
          this.setStatus(op.operation_id, "succeeded", "事后核验：流程记录中已有本账号的意见", out.evidence);
          await this.driver.releasePages?.(op.request_id).catch(() => undefined);
        }
        else if (out.result === "not_submitted" && Date.now() - (op.submit_started_at ?? 0) < this.config.submission.not_submitted_min_age_ms)
          this.store.db.prepare("UPDATE operations SET evidence_json = ?, status_reason = ?, updated_at = ? WHERE operation_id = ?").run(JSON.stringify(out.evidence), "点击后时间过短，OA 可能尚未落库，暂保持 unknown", Date.now(), op.operation_id);
        else if (out.result === "not_submitted") this.setStatus(op.operation_id, "failed", "事后核验：仍可办理且无意见记录，确认未提交，可重新准备", out.evidence);
        else this.store.db.prepare("UPDATE operations SET evidence_json = ?, updated_at = ? WHERE operation_id = ?").run(JSON.stringify(out.evidence), Date.now(), op.operation_id);
      } catch (e) {
        log.warn("verify failed", { operation_id: op.operation_id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    const fresh = ops.map((o) => this.op(o.operation_id)!);
    const auth = ref.preview_id
      ? (this.store.db.prepare("SELECT approved_at, expires_at, used_at, method FROM authorizations WHERE preview_id = ? ORDER BY approved_at DESC LIMIT 1").get(ref.preview_id) as Record<string, unknown> | undefined)
      : undefined;
    return {
      operations: fresh.map((o) => ({
        operation_id: o.operation_id,
        preview_id: o.preview_id,
        request_id: o.request_id,
        title: o.title,
        status: o.status,
        reason: o.status_reason,
        opinion_sha256: o.opinion_sha256,
        evidence: o.evidence_json ? (JSON.parse(o.evidence_json) as Record<string, unknown>) : null,
        updated_at: new Date(o.updated_at).toISOString(),
      })),
      authorization: auth
        ? { approved: true, used: !!auth.used_at, expires_at: new Date(Number(auth.expires_at)).toISOString(), method: auth.method }
        : { approved: false },
    };
  }
}
