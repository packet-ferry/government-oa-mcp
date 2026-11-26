// PaddleOCR 常驻进程客户端：按需启动（首个请求时），模型只加载一次；请求串行、有界超时；进程异常退出后下次请求自动重启。
// 只通过 stdin/stdout 管道通信，不监听端口；只从本地模型目录加载。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import readline from "node:readline";
import { OaError } from "./errors.js";
import type { OcrImageResult } from "./helper.js";
import { log } from "./log.js";

export interface PaddleConfig {
  enabled: boolean;
  python: string;
  script: string;
  models_dir: string;
  startup_timeout_ms: number;
  request_timeout_ms: number;
}

export class PaddleWorker {
  private proc: ChildProcess | undefined;
  private ready: Promise<void> | undefined;
  private pending = new Map<string, { resolve: (r: OcrImageResult[]) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private chain: Promise<unknown> = Promise.resolve();
  private seq = 0;
  info: { models?: string[]; load_s?: number } = {};

  constructor(private readonly cfg: PaddleConfig) {}

  available(): { ok: boolean; reason?: string } {
    if (!this.cfg.enabled) return { ok: false, reason: "未启用（ocr.paddle.enabled=false）" };
    if (!existsSync(this.cfg.python)) return { ok: false, reason: `Python 环境不存在：${this.cfg.python}` };
    if (!existsSync(this.cfg.script)) return { ok: false, reason: `识别脚本不存在：${this.cfg.script}` };
    if (!existsSync(this.cfg.models_dir)) return { ok: false, reason: `模型目录不存在：${this.cfg.models_dir}` };
    return { ok: true };
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const avail = this.available();
    if (!avail.ok) return Promise.reject(new OaError("HELPER_UNAVAILABLE", `PaddleOCR 不可用：${avail.reason}`));
    this.ready = new Promise<void>((resolve, reject) => {
      const proc = spawn(this.cfg.python, ["-I", this.cfg.script, "--models", this.cfg.models_dir], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK: "True", PADDLE_PDX_CACHE_HOME: this.cfg.models_dir },
      });
      this.proc = proc;
      const timer = setTimeout(() => {
        reject(new OaError("HELPER_UNAVAILABLE", "PaddleOCR 启动超时", { timeout_ms: this.cfg.startup_timeout_ms }));
        void this.stop({ force: true });
      }, this.cfg.startup_timeout_ms);
      let started = false;
      proc.stderr!.on("data", () => undefined); // 模型日志丢弃（不含业务内容）
      const rl = readline.createInterface({ input: proc.stdout! });
      rl.on("line", (line) => {
        let msg: { ready?: boolean; error?: string; id?: string; results?: OcrImageResult[]; models?: string[]; load_s?: number };
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (!started && "ready" in msg) {
          clearTimeout(timer);
          started = true;
          if (msg.ready) {
            this.info = { models: msg.models, load_s: msg.load_s };
            log.info("paddleocr ready", { load_s: msg.load_s });
            resolve();
          } else {
            reject(new OaError("HELPER_UNAVAILABLE", `PaddleOCR 启动失败：${msg.error ?? "unknown"}`));
          }
          return;
        }
        const p = msg.id ? this.pending.get(msg.id) : undefined;
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(msg.id!);
        p.resolve(msg.results ?? []);
      });
      proc.on("exit", (code) => {
        clearTimeout(timer);
        if (!started) reject(new OaError("HELPER_UNAVAILABLE", `PaddleOCR 进程退出（${code}）`));
        if (this.proc === proc || !this.proc) {
          for (const p of this.pending.values()) {
            clearTimeout(p.timer);
            p.reject(new OaError("EXTRACTION_INCOMPLETE", "PaddleOCR 进程异常退出"));
          }
          this.pending.clear();
        }
        // 只清理自己：被 stop() 替换后的旧进程晚到的退出事件不能影响新进程
        if (this.proc === proc) {
          this.proc = undefined;
          this.ready = undefined;
        }
      });
    });
    this.ready.catch(() => (this.ready = undefined));
    return this.ready;
  }

  /** 识别若干图片；结果格式与 oa-helper ocr 一致（不含 uncovered）。 */
  ocr(paths: string[]): Promise<OcrImageResult[]> {
    const run = async () => {
      await this.start();
      const id = `r${++this.seq}`;
      return new Promise<OcrImageResult[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new OaError("EXTRACTION_INCOMPLETE", "PaddleOCR 识别超时", { timeout_ms: this.cfg.request_timeout_ms }));
          void this.stop({ force: true }); // 卡住的进程直接结束重启，避免后续请求排队
        }, this.cfg.request_timeout_ms);
        if (!this.proc?.stdin) {
          clearTimeout(timer);
          reject(new OaError("EXTRACTION_INCOMPLETE", "PaddleOCR 进程不可用"));
          return;
        }
        this.pending.set(id, { resolve, reject, timer });
        this.proc.stdin.write(JSON.stringify({ id, images: paths }) + "\n");
      });
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /**
   * 结束识别进程。正常关闭：先关 stdin 让它读到 EOF 自行退出，超时再 SIGTERM、SIGKILL
   * （直接 SIGTERM 会落入 Paddle/glog 的信号处理器，打印调用栈时段错误，系统记为崩溃）。
   * force：进程卡住或启动超时，不等待，直接 SIGKILL。返回的 Promise 在进程退出（或放弃等待）后完成。
   */
  stop(opts: { force?: boolean; grace_ms?: number } = {}): Promise<void> {
    const proc = this.proc;
    this.proc = undefined;
    this.ready = undefined;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
    const grace = opts.grace_ms ?? 3000;
    return new Promise<void>((resolve) => {
      const timers: NodeJS.Timeout[] = [];
      const done = () => {
        timers.forEach(clearTimeout);
        resolve();
      };
      proc.once("exit", done);
      const kill = (sig: NodeJS.Signals) => {
        try {
          proc.kill(sig);
        } catch {
          /* ignore */
        }
      };
      if (opts.force) {
        kill("SIGKILL");
      } else {
        try {
          proc.stdin?.end();
        } catch {
          /* ignore */
        }
        timers.push(setTimeout(() => kill("SIGTERM"), grace));
        timers.push(setTimeout(() => kill("SIGKILL"), grace * 2));
      }
      timers.push(setTimeout(done, grace * 3)); // 兜底：无论如何不让关闭流程挂住
    });
  }
}
