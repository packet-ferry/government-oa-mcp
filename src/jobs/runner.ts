import { OaError } from "../core/errors.js";
import { JobStore } from "./store.js";
export type JobHandler = (
  payload: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>;
export class JobRunner {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private controller: AbortController | undefined;
  constructor(
    private jobs: JobStore,
    private handlers: Record<string, JobHandler>,
    private leaseMs = 30000,
  ) {}
  start(intervalMs = 1000) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (!this.running)
        this.running = this.tick().finally(() => {
          this.running = undefined;
        });
    }, intervalMs);
    this.timer.unref();
  }
  async tick() {
    const j = this.jobs.claim(this.leaseMs);
    if (!j) return;
    const c = new AbortController();
    this.controller = c;
    const beat = setInterval(
      () => {
        if (!this.jobs.heartbeat(j, this.leaseMs)) c.abort();
      },
      Math.max(10, this.leaseMs / 3),
    );
    try {
      const fn = this.handlers[j.kind];
      if (!fn) throw new OaError("INVALID_ARGUMENT", "未知任务类型");
      const r = await fn(JSON.parse(j.payload_json), c.signal);
      if (!c.signal.aborted) this.jobs.finish(j, r);
    } catch (e) {
      this.jobs.fail(
        j,
        e instanceof OaError ? e.code : "INTERNAL",
        e instanceof OaError ? e.retryable : false,
      );
    } finally {
      clearInterval(beat);
      this.controller = undefined;
    }
  }
  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    await this.running;
  }
}
