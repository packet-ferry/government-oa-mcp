import { randomUUID } from "node:crypto";
import type { Store } from "../store/db.js";
export interface Job {
  job_id: string;
  kind: string;
  payload_json: string;
  status: string;
  attempts: number;
  lease_token: string;
  lease_until: number;
  error_code: string | null;
  result_json: string | null;
}
export class JobStore {
  constructor(readonly store: Store) {}
  enqueue(
    kind: string,
    key: string,
    payload: object,
    now = Date.now(),
  ): string {
    this.store.db
      .prepare(
        "INSERT OR IGNORE INTO processing_jobs(job_id,kind,idempotency_key,payload_json,status,next_run_at,created_at) VALUES(?,?,?,?,'queued',?,?)",
      )
      .run(`job_${randomUUID()}`, kind, key, JSON.stringify(payload), now, now);
    return (
      this.store.db
        .prepare("SELECT job_id FROM processing_jobs WHERE idempotency_key=?")
        .get(key) as { job_id: string }
    ).job_id;
  }
  claim(leaseMs: number, now = Date.now()): Job | undefined {
    return this.store.tx(() => {
      const j = this.store.db
        .prepare(
          "SELECT * FROM processing_jobs WHERE (status='queued' AND next_run_at<=?) OR (status='running' AND lease_until<?) ORDER BY created_at LIMIT 1",
        )
        .get(now, now) as unknown as Job | undefined;
      if (!j) return;
      const token = randomUUID();
      this.store.db
        .prepare(
          "UPDATE processing_jobs SET status='running',attempts=attempts+1,lease_token=?,lease_until=? WHERE job_id=?",
        )
        .run(token, now + leaseMs, j.job_id);
      return {
        ...j,
        status: "running",
        attempts: j.attempts + 1,
        lease_token: token,
        lease_until: now + leaseMs,
      };
    });
  }
  heartbeat(j: Job, leaseMs: number, now = Date.now()): boolean {
    return (
      Number(
        this.store.db
          .prepare(
            "UPDATE processing_jobs SET lease_until=? WHERE job_id=? AND lease_token=? AND status='running' AND lease_until>=?",
          )
          .run(now + leaseMs, j.job_id, j.lease_token, now).changes,
      ) === 1
    );
  }
  finish(j: Job, result: unknown, now = Date.now()): boolean {
    return (
      Number(
        this.store.db
          .prepare(
            "UPDATE processing_jobs SET status='succeeded',result_json=?,lease_token=NULL WHERE job_id=? AND lease_token=? AND status='running' AND lease_until>=?",
          )
          .run(JSON.stringify(result ?? null), j.job_id, j.lease_token, now)
          .changes,
      ) === 1
    );
  }
  fail(j: Job, code: string, retry: boolean, now = Date.now()): void {
    this.store.db
      .prepare(
        "UPDATE processing_jobs SET status=?,error_code=?,next_run_at=?,lease_token=NULL WHERE job_id=? AND lease_token=? AND status='running' AND lease_until>=?",
      )
      .run(
        retry && j.attempts < 8 ? "queued" : "failed",
        code,
        now + Math.min(3600000, 1000 * 2 ** j.attempts),
        j.job_id,
        j.lease_token,
        now,
      );
  }
  status(id: string) {
    const j = this.store.db
      .prepare(
        "SELECT job_id,status,error_code FROM processing_jobs WHERE job_id=?",
      )
      .get(id);
    return j ?? null;
  }
}
