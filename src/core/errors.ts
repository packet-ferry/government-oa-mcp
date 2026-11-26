// 统一错误模型：稳定 code、简短 message、是否可重试、是否需要用户动作、脱敏证据。

export const ERROR_CODES = [
  "CDP_UNREACHABLE",
  "CDP_RPC_TIMEOUT",
  "PAGE_UNRESPONSIVE",
  "LOGIN_REQUIRED",
  "DOCUMENT_NOT_FOUND",
  "ATTACHMENT_UNREADABLE",
  "EXTRACTION_INCOMPLETE",
  "LOCK_BUSY",
  "CONFIRMATION_REQUIRED",
  "DOCUMENT_CHANGED",
  "SUBMISSION_UNKNOWN",
  "HOST_NOT_ALLOWED",
  "CONFIG_INVALID",
  "INVALID_ARGUMENT",
  "HELPER_UNAVAILABLE",
  "LIMIT_EXCEEDED",
  "POLICY_DENIED",
  "ASR_UNAVAILABLE",
  "AUDIO_INVALID",
  "SYNC_UNCERTAIN",
  "CLOUD_AUTH_REQUIRED",
  "INTERNAL",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

const DEFAULTS: Record<ErrorCode, { retryable: boolean; needs_user_action: boolean }> = {
  CDP_UNREACHABLE: { retryable: true, needs_user_action: true },
  CDP_RPC_TIMEOUT: { retryable: true, needs_user_action: true },
  PAGE_UNRESPONSIVE: { retryable: true, needs_user_action: false },
  LOGIN_REQUIRED: { retryable: true, needs_user_action: true },
  DOCUMENT_NOT_FOUND: { retryable: false, needs_user_action: false },
  ATTACHMENT_UNREADABLE: { retryable: true, needs_user_action: false },
  EXTRACTION_INCOMPLETE: { retryable: true, needs_user_action: false },
  LOCK_BUSY: { retryable: true, needs_user_action: false },
  CONFIRMATION_REQUIRED: { retryable: false, needs_user_action: true },
  DOCUMENT_CHANGED: { retryable: false, needs_user_action: true },
  SUBMISSION_UNKNOWN: { retryable: false, needs_user_action: true },
  HOST_NOT_ALLOWED: { retryable: false, needs_user_action: false },
  CONFIG_INVALID: { retryable: false, needs_user_action: true },
  INVALID_ARGUMENT: { retryable: false, needs_user_action: false },
  HELPER_UNAVAILABLE: { retryable: false, needs_user_action: true },
  LIMIT_EXCEEDED: { retryable: false, needs_user_action: false },
  POLICY_DENIED: { retryable: false, needs_user_action: true },
  ASR_UNAVAILABLE: { retryable: true, needs_user_action: true },
  AUDIO_INVALID: { retryable: false, needs_user_action: true },
  SYNC_UNCERTAIN: { retryable: false, needs_user_action: true },
  CLOUD_AUTH_REQUIRED: { retryable: false, needs_user_action: true },
  INTERNAL: { retryable: false, needs_user_action: false },
};

export interface ErrorPayload {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  needs_user_action: boolean;
  details?: Record<string, unknown>;
}

export class OaError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly needsUserAction: boolean;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
    overrides?: { retryable?: boolean; needs_user_action?: boolean },
  ) {
    super(message);
    this.name = "OaError";
    this.code = code;
    this.retryable = overrides?.retryable ?? DEFAULTS[code].retryable;
    this.needsUserAction = overrides?.needs_user_action ?? DEFAULTS[code].needs_user_action;
    this.details = details;
  }

  toPayload(): ErrorPayload {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      needs_user_action: this.needsUserAction,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function toErrorPayload(error: unknown): ErrorPayload {
  if (error instanceof OaError) return error.toPayload();
  const message = error instanceof Error ? error.message : String(error);
  return { code: "INTERNAL", message: redactText(message).slice(0, 500), retryable: false, needs_user_action: false };
}

/** 脱敏：去掉 URL 查询串、Cookie/Authorization 值、长 token。 */
export function redactText(text: string): string {
  return text
    .replace(/(https?:\/\/[^\s"'?#]+)\?[^\s"'#]*/g, "$1?<redacted>")
    .replace(/(cookie|authorization|set-cookie)\s*[:=]\s*[^\n;]+/gi, "$1: <redacted>")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "<redacted-token>");
}

/** 有界超时：超时后抛出指定错误，不会无限挂起。 */
export async function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => OaError): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(onTimeout()), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
