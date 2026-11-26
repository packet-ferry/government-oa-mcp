// 原生客户端（iOS App、Mac 壳）的设备登记与签名认证。
// 每台设备在 Secure Enclave 生成两把 P-256 密钥（私钥不可导出）：
//   - 请求密钥：签名每个接口请求（无需 Face ID），防伪造与重放；
//   - 批准密钥：创建时要求生物识别，每次使用须 Face ID/Touch ID，只用于签名“批准内容”。
// 配对：已认证用户（网页或本机 Mac 壳）生成一次性配对码 → App 扫码后提交两把公钥 → 登记为设备。
import { createHash, createPublicKey, randomBytes, randomUUID, verify, type KeyObject } from "node:crypto";
import type { App } from "../app.js";
import { OaError } from "../core/errors.js";

export interface DeviceRow {
  device_id: string;
  name: string;
  platform: string;
  created_by: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  push_token: string | null;
  push_env: string | null;
  restricted_access?: number;
}

const PAIRING_TTL_MS = 5 * 60_000;
const CLOCK_SKEW_MS = 120_000;

export const DEVICE_SCHEMA = `
CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  request_key TEXT NOT NULL,
  approval_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER,
  push_token TEXT,
  push_env TEXT
);
CREATE TABLE IF NOT EXISTS pairing_codes (
  code_hash TEXT PRIMARY KEY,
  created_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS device_nonces (
  device_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  t INTEGER NOT NULL,
  PRIMARY KEY (device_id, nonce)
);
CREATE TABLE IF NOT EXISTS approval_challenges (
  challenge_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  preview_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  card_ids_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
`;

const sha256hex = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");

/** 公钥：接受 X9.63 未压缩点（65 字节，SecKeyCopyExternalRepresentation 的输出）或 SPKI DER，均为 base64 */
export function parsePublicKey(b64: string): KeyObject {
  const raw = Buffer.from(b64, "base64");
  if (raw.length === 65 && raw[0] === 0x04) {
    return createPublicKey({ key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") }, format: "jwk" });
  }
  const k = createPublicKey({ key: raw, format: "der", type: "spki" });
  if (k.asymmetricKeyType !== "ec" || k.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new OaError("INVALID_ARGUMENT", "公钥须为 P-256");
  return k;
}

/** ECDSA P-256 / SHA-256 验签；签名为 DER（Secure Enclave 的 ecdsaSignatureMessageX962SHA256 输出） */
export function verifySig(keyB64: string, message: string, sigB64: string): boolean {
  try {
    return verify("sha256", Buffer.from(message, "utf8"), { key: parsePublicKey(keyB64), dsaEncoding: "der" }, Buffer.from(sigB64, "base64"));
  } catch {
    return false;
  }
}

/** 请求签名原文：方法、路径（含查询）、时间戳、随机数、正文 SHA-256，换行连接 */
export function requestMessage(method: string, pathWithQuery: string, ts: string, nonce: string, rawBody: Buffer): string {
  return [method.toUpperCase(), pathWithQuery, ts, nonce, sha256hex(rawBody)].join("\n");
}

export class Devices {
  constructor(private readonly app: App) {
    app.store.db.exec(DEVICE_SCHEMA);
    if(!(app.store.db.prepare("PRAGMA table_info(devices)").all() as {name:string}[]).some(c=>c.name==="restricted_access")) app.store.db.exec("ALTER TABLE devices ADD COLUMN restricted_access INTEGER NOT NULL DEFAULT 0");
  }

  private get db() {
    return this.app.store.db;
  }

  /** 生成一次性配对码（5 分钟有效）；只给已认证用户 */
  createPairing(user: string): { code: string; expires_at: number } {
    const code = randomBytes(18).toString("base64url");
    const expires = Date.now() + PAIRING_TTL_MS;
    this.db.prepare("DELETE FROM pairing_codes WHERE expires_at < ?").run(Date.now());
    this.db.prepare("INSERT INTO pairing_codes(code_hash, created_by, expires_at) VALUES (?, ?, ?)").run(sha256hex(code), user, expires);
    this.app.store.audit("device_pairing_created", { user });
    return { code, expires_at: expires };
  }

  /** App 提交配对码与两把公钥，登记设备 */
  register(input: { code: string; name: string; platform: string; request_key: string; approval_key: string }): { device_id: string } {
    const name = String(input.name ?? "").trim().slice(0, 60);
    const platform = ["ios", "macos"].includes(input.platform) ? input.platform : "";
    if (!name || !platform) throw new OaError("INVALID_ARGUMENT", "设备名称或平台不正确");
    for (const k of [input.request_key, input.approval_key]) {
      if (typeof k !== "string" || k.length > 400) throw new OaError("INVALID_ARGUMENT", "公钥格式不正确");
      parsePublicKey(k);
    }
    if (input.request_key === input.approval_key) throw new OaError("INVALID_ARGUMENT", "请求密钥与批准密钥必须不同");
    const row = this.db.prepare("SELECT * FROM pairing_codes WHERE code_hash = ?").get(sha256hex(String(input.code ?? ""))) as { created_by: string; expires_at: number; used_at: number | null } | undefined;
    if (!row || row.used_at || row.expires_at < Date.now()) throw new OaError("CONFIRMATION_REQUIRED", "配对码无效或已过期，请重新生成");
    const deviceId = `dev_${randomUUID().slice(0, 12)}`;
    this.app.store.tx(() => {
      this.db.prepare("UPDATE pairing_codes SET used_at = ? WHERE code_hash = ?").run(Date.now(), sha256hex(input.code));
      this.db
        .prepare("INSERT INTO devices(device_id, name, platform, request_key, approval_key, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(deviceId, name, platform, input.request_key, input.approval_key, row.created_by, Date.now());
    });
    this.app.store.audit("device_registered", { device_id: deviceId, name, platform, user: row.created_by });
    return { device_id: deviceId };
  }

  list(): DeviceRow[] {
    return this.db.prepare("SELECT device_id, name, platform, created_by, created_at, last_seen_at, revoked_at, push_token, push_env, restricted_access FROM devices ORDER BY created_at DESC").all() as unknown as DeviceRow[];
  }

  get(deviceId: string): (DeviceRow & { request_key: string; approval_key: string }) | undefined {
    return this.db.prepare("SELECT * FROM devices WHERE device_id = ?").get(deviceId) as (DeviceRow & { request_key: string; approval_key: string }) | undefined;
  }

  revoke(deviceId: string, user: string): void {
    const r = this.db.prepare("UPDATE devices SET revoked_at = ?, push_token = NULL WHERE device_id = ? AND revoked_at IS NULL").run(Date.now(), deviceId);
    if (!r.changes) throw new OaError("INVALID_ARGUMENT", "设备不存在或已吊销");
    this.app.store.audit("device_revoked", { device_id: deviceId, user });
  }

  /** 校验设备签名请求：设备有效、时间窗内、随机数未用过、签名正确。返回设备。 */
  authenticate(h: { device?: string; ts?: string; nonce?: string; sig?: string }, method: string, pathWithQuery: string, rawBody: Buffer): DeviceRow {
    const deviceId = String(h.device ?? "");
    const ts = String(h.ts ?? "");
    const nonce = String(h.nonce ?? "");
    const sig = String(h.sig ?? "");
    const d = deviceId ? this.get(deviceId) : undefined;
    const fail = (why: string) => {
      this.app.store.audit("device_auth_failed", { device_id: deviceId || null, why, path: pathWithQuery.split("?")[0] });
      return new OaError("CONFIRMATION_REQUIRED", `设备认证失败：${why}`);
    };
    if (!d) throw fail("未登记的设备");
    if (d.revoked_at) throw fail("设备已吊销");
    const t = Number(ts);
    if (!Number.isFinite(t) || Math.abs(Date.now() - t) > CLOCK_SKEW_MS) throw fail("时间戳超出允许范围（请检查手机时间）");
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) throw fail("随机数格式不正确");
    if (!verifySig(d.request_key, requestMessage(method, pathWithQuery, ts, nonce, rawBody), sig)) throw fail("签名不正确");
    // 防重放：同一设备的随机数只能用一次
    this.db.prepare("DELETE FROM device_nonces WHERE t < ?").run(Date.now() - 2 * CLOCK_SKEW_MS);
    const ins = this.db.prepare("INSERT OR IGNORE INTO device_nonces(device_id, nonce, t) VALUES (?, ?, ?)").run(deviceId, nonce, Date.now());
    if (!ins.changes) throw fail("请求重放");
    this.db.prepare("UPDATE devices SET last_seen_at = ? WHERE device_id = ?").run(Date.now(), deviceId);
    return d;
  }

  setPushToken(deviceId: string, token: string, env: string): void {
    if (!/^[0-9a-fA-F]{32,200}$/.test(token)) throw new OaError("INVALID_ARGUMENT", "推送 token 格式不正确");
    if (!["development", "production"].includes(env)) throw new OaError("INVALID_ARGUMENT", "推送环境不正确");
    this.db.prepare("UPDATE devices SET push_token = ?, push_env = ? WHERE device_id = ?").run(token.toLowerCase(), env, deviceId);
  }

  clearPushToken(token: string): void {
    this.db.prepare("UPDATE devices SET push_token = NULL WHERE push_token = ?").run(token);
  }

  pushTargets(): { device_id: string; token: string; env: string }[] {
    return (this.db.prepare("SELECT device_id, push_token, push_env FROM devices WHERE revoked_at IS NULL AND push_token IS NOT NULL").all() as { device_id: string; push_token: string; push_env: string }[]).map((r) => ({
      device_id: r.device_id,
      token: r.push_token,
      env: r.push_env,
    }));
  }

  // ---------- 批准挑战 ----------
  /** 为已冻结的批准生成挑战：原文绑定预览编号、每件公文的版本与意见哈希；5 分钟内有效、只能用一次 */
  createChallenge(deviceId: string, previewId: string, cardIds: string[], items: { request_id: string; content_version: string; opinion_sha256: string }[]): { challenge_id: string; payload: string; expires_at: number } {
    const challengeId = `ch_${randomUUID()}`;
    const expires = Date.now() + PAIRING_TTL_MS;
    const payload = JSON.stringify({ v: 1, challenge_id: challengeId, device_id: deviceId, preview_id: previewId, items: [...items].sort((a, b) => a.request_id.localeCompare(b.request_id)), expires_at: expires });
    this.db
      .prepare("INSERT INTO approval_challenges(challenge_id, device_id, preview_id, payload, card_ids_json, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(challengeId, deviceId, previewId, payload, JSON.stringify(cardIds), expires);
    return { challenge_id: challengeId, payload, expires_at: expires };
  }

  /** 校验批准签名（批准密钥，须 Face ID 才能签出）；成功则消费挑战并返回预览编号与卡片 */
  consumeChallenge(deviceId: string, challengeId: string, sigB64: string): { preview_id: string; card_ids: string[] } {
    const d = this.get(deviceId);
    const c = this.db.prepare("SELECT * FROM approval_challenges WHERE challenge_id = ?").get(challengeId) as { device_id: string; preview_id: string; payload: string; card_ids_json: string; expires_at: number; used_at: number | null } | undefined;
    if (!d || d.revoked_at || !c || c.device_id !== deviceId) throw new OaError("CONFIRMATION_REQUIRED", "批准请求无效");
    if (c.used_at) throw new OaError("CONFIRMATION_REQUIRED", "该批准已使用过，不能重放");
    if (c.expires_at < Date.now()) throw new OaError("CONFIRMATION_REQUIRED", "批准已过期，请重新发起");
    if (!verifySig(d.approval_key, c.payload, sigB64)) {
      this.app.store.audit("device_approval_bad_signature", { device_id: deviceId, challenge_id: challengeId });
      throw new OaError("CONFIRMATION_REQUIRED", "批准签名不正确");
    }
    const r = this.db.prepare("UPDATE approval_challenges SET used_at = ? WHERE challenge_id = ? AND used_at IS NULL").run(Date.now(), challengeId);
    if (!r.changes) throw new OaError("CONFIRMATION_REQUIRED", "该批准已使用过，不能重放");
    return { preview_id: c.preview_id, card_ids: JSON.parse(c.card_ids_json) as string[] };
  }
}
