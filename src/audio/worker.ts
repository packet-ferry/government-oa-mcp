import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import readline from "node:readline";
import { randomUUID } from "node:crypto";
import type { Config } from "../core/config.js";
import { OaError } from "../core/errors.js";
import type { Transcript } from "./types.js";
export class AsrWorker {
  private proc: ChildProcessWithoutNullStreams | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private cfg: Config["asr"]) {}
  transcribe(file: string, signal?: AbortSignal): Promise<Transcript> {
    const run = () => this.run(file, signal);
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }
  private async run(file: string, signal?: AbortSignal): Promise<Transcript> {
    if (signal?.aborted) throw new OaError("INTERNAL", "已取消");
    for (const p of [this.cfg.python, this.cfg.script, this.cfg.models_dir])
      if (!p || !existsSync(p))
        throw new OaError("ASR_UNAVAILABLE", "ASR 环境或本地模型未配置");
    // One resident process per active serial request. Model is reused until idle shutdown.
    if (!this.proc) {
      const offline = process.platform === "darwin";
      if (offline && !existsSync("/usr/bin/sandbox-exec"))
        throw new OaError("ASR_UNAVAILABLE", "本机离线沙箱不可用");
      const command = offline ? "/usr/bin/sandbox-exec" : this.cfg.python;
      const args = [
        ...(offline
          ? ["-p", "(version 1)(allow default)(deny network*)", this.cfg.python]
          : []),
        "-I",
        this.cfg.script,
        "--models",
        this.cfg.models_dir,
      ];
      const p = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          HF_HUB_OFFLINE: "1",
          TRANSFORMERS_OFFLINE: "1",
        },
      });
      this.proc = p;
      p.stderr.on("data", () => undefined);
      try {
        await this.message(
          p,
          (m) => m.ready === true,
          this.cfg.startup_timeout_ms,
          signal,
        );
      } catch (e) {
        await this.stop();
        throw e;
      }
    }
    const p = this.proc!;
    const id = randomUUID();
    const reply = this.message(
      p,
      (m) => m.id === id,
      this.cfg.request_timeout_ms,
      signal,
    );
    p.stdin.write(JSON.stringify({ id, path: file }) + "\n");
    try {
      const m = await reply;
      if (m.error) throw new OaError("AUDIO_INVALID", "转写失败");
      const r = m.result as Transcript;
      if (
        !Array.isArray(r?.segments) ||
        !r.segments.every(
          (s) =>
            typeof s.text === "string" &&
            Number.isFinite(s.startMs) &&
            Number.isFinite(s.endMs) &&
            s.endMs >= s.startMs,
        )
      )
        throw new OaError("AUDIO_INVALID", "转写返回无效分段");
      return r;
    } catch (e) {
      await this.stop();
      throw e;
    }
  }
  private message(
    p: ChildProcessWithoutNullStreams,
    match: (m: Record<string, unknown>) => boolean,
    ms: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const rl = readline.createInterface({ input: p.stdout });
      const done = (err?: Error, msg?: Record<string, unknown>) => {
        clearTimeout(t);
        rl.close();
        p.off("exit", exit);
        p.off("error", exit);
        signal?.removeEventListener("abort", abort);
        err ? reject(err) : resolve(msg!);
      };
      const exit = () => done(new OaError("ASR_UNAVAILABLE", "ASR 进程退出"));
      const abort = () => done(new OaError("INTERNAL", "已取消"));
      const t = setTimeout(
        () => done(new OaError("ASR_UNAVAILABLE", "ASR 超时")),
        ms,
      );
      p.once("exit", exit);
      p.once("error", exit);
      signal?.addEventListener("abort", abort, { once: true });
      rl.on("line", (line) => {
        if (line.length > 16 * 1024 * 1024)
          return done(new OaError("LIMIT_EXCEEDED", "ASR 响应过大"));
        try {
          const m = JSON.parse(line);
          if (m.ready === false)
            return done(new OaError("ASR_UNAVAILABLE", "ASR 启动失败"));
          if (match(m)) done(undefined, m);
        } catch {
          done(new OaError("AUDIO_INVALID", "ASR 协议无效"));
        }
      });
    });
  }
  async stop() {
    const p = this.proc;
    this.proc = undefined;
    if (!p) return;
    p.stdin.end();
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        p.kill("SIGKILL");
        resolve();
      }, 2000);
      p.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}
