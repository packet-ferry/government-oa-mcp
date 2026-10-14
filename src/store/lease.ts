// 跨进程浏览器租约：所有浏览器 UI 操作必须持有；心跳续期；持有者进程死亡或过期才可接管。
import { randomUUID } from "node:crypto";
import { OaError } from "../core/errors.js";
import { log } from "../core/log.js";
import type { Store } from "./db.js";

export function pidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface LeaseRow {
  holder_pid: number;
  holder_nonce: string;
  op: string;
  expires_at: number;
}

export class BrowserLease {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: Store,
    private readonly ttlMs: number,
    private readonly waitMs: number,
  ) {}

  /** 进程内串行 + 跨进程租约。fn 期间每 ttl/3 心跳；若续期失败，abort 信号置位。 */
  async run<T>(op: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const prev = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((r) => (release = r));
    try {
      await prev.catch(() => undefined);
      return await this.runExclusive(op, fn);
    } finally {
      release();
    }
  }

  private tryAcquire(nonce: string, op: string): { ok: true } | { ok: false; holder: LeaseRow } {
    return this.store.tx(() => {
      const now = Date.now();
      const row = this.store.db.prepare("SELECT holder_pid, holder_nonce, op, expires_at FROM browser_lease WHERE id = 1").get() as LeaseRow | undefined;
      if (row && row.expires_at > now && pidAlive(row.holder_pid)) return { ok: false as const, holder: row };
      if (row && !(row.expires_at > now && pidAlive(row.holder_pid))) {
        this.store.audit("lease_takeover", { from_pid: row.holder_pid, op: row.op, expired: row.expires_at <= now });
      }
      this.store.db
        .prepare(
          `INSERT INTO browser_lease(id, holder_pid, holder_nonce, op, acquired_at, heartbeat_at, expires_at)
           VALUES (1, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET holder_pid=excluded.holder_pid, holder_nonce=excluded.holder_nonce, op=excluded.op,
             acquired_at=excluded.acquired_at, heartbeat_at=excluded.heartbeat_at, expires_at=excluded.expires_at`,
        )
        .run(process.pid, nonce, op, now, now, now + this.ttlMs);
      return { ok: true as const };
    });
  }

  private heartbeat(nonce: string): boolean {
    const now = Date.now();
    const res = this.store.db
      .prepare("UPDATE browser_lease SET heartbeat_at = ?, expires_at = ? WHERE id = 1 AND holder_nonce = ?")
      .run(now, now + this.ttlMs, nonce);
    return Number(res.changes) === 1;
  }

  private releaseLease(nonce: string): void {
    this.store.db.prepare("DELETE FROM browser_lease WHERE id = 1 AND holder_nonce = ?").run(nonce);
  }

  private async runExclusive<T>(op: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const nonce = randomUUID();
    const deadline = Date.now() + this.waitMs;
    let holder: LeaseRow | undefined;
    for (;;) {
      const r = this.tryAcquire(nonce, op);
      if (r.ok) break;
      holder = r.holder;
      if (Date.now() >= deadline) {
        throw new OaError("LOCK_BUSY", "共享浏览器正被另一服务进程使用", { holder_pid: holder.holder_pid, holder_op: holder.op });
      }
      await new Promise((res) => setTimeout(res, 200));
    }
    const controller = new AbortController();
    const timer = setInterval(() => {
      if (!this.heartbeat(nonce)) {
        log.warn("lease lost during operation", { op });
        controller.abort(new OaError("LOCK_BUSY", "浏览器租约丢失"));
      }
    }, Math.max(500, Math.floor(this.ttlMs / 3)));
    try {
      return await fn(controller.signal);
    } finally {
      clearInterval(timer);
      this.releaseLease(nonce);
    }
  }
}
