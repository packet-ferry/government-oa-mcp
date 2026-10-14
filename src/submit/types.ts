// 提交链路与 OA 驱动之间的接口：便于用模拟驱动做离线验收。

export interface Account {
  id: string;
  name: string | null;
  source: string;
}

export interface DocumentSnapshot {
  request_id: string;
  title: string | null;
  current_node: string | null;
  actionable: boolean;
  actionable_reason?: string;
  content_version: string;
  account: Account | null;
}

export type SubmitStage = "before_click" | "after_click";

export class SubmitStageError extends Error {
  constructor(
    readonly stage: SubmitStage,
    message: string,
  ) {
    super(message);
  }
}

export interface VerifyOutcome {
  /** succeeded：找到本账号 + 意见原文的签字记录且已不可办理；not_submitted：仍可办理且无该记录；unknown：其他 */
  result: "succeeded" | "not_submitted" | "unknown";
  evidence: Record<string, unknown>;
}

export interface SubmissionDriver {
  snapshot(requestId: string): Promise<DocumentSnapshot>;
  /** 打开可办理页面 → 填写意见 → 回读逐字比对 → 仅一致时点击批准。点击前出错抛 SubmitStageError("before_click")。 */
  fillAndApprove(requestId: string, opinion: string, onBeforeClick: () => void): Promise<Record<string, unknown> | void>;
  verify(requestId: string, opinion: string, account: Account | null, sinceMs: number): Promise<VerifyOutcome>;
  /** 核验成功后释放（关闭）服务为该公文打开的页面 */
  releasePages?(requestId: string): Promise<void>;
}

export type OperationStatus = "prepared" | "authorized" | "submitting" | "succeeded" | "failed" | "unknown" | "cancelled" | "expired";

export interface OperationRow {
  operation_id: string;
  preview_id: string;
  request_id: string;
  title: string | null;
  action: string;
  opinion: string;
  opinion_sha256: string;
  content_version: string;
  account_id: string | null;
  status: OperationStatus;
  authorization_id: string | null;
  status_reason: string | null;
  evidence_json: string | null;
  created_at: number;
  updated_at: number;
  submit_started_at: number | null;
  owner_pid: number | null;
}
