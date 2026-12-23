// OA 会话保活与 SESSION Cookie 持久化：
// 1. 启动时若浏览器缺少 ecology_JSessionid，从 secrets/oa-cookies.json 恢复（避免容器重启丢会话）
// 2. 每 5 分钟通过 context.request 轻触泛微接口刷新服务端滑动超时，并将有效 Cookie 原子落盘
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BrowserContext } from "playwright-core";
import type { BrowserSession } from "../browser/session.js";
import type { Config } from "../core/config.js";
import { log } from "../core/log.js";

const KEEP_ALIVE_MS = 5 * 60_000;
const HEARTBEAT_PATH = "/api/hrm/login/getAccountInfo";

type SavedCookie = Parameters<BrowserContext["addCookies"]>[0][number];

export class OaKeepAlive {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private lastAlive: boolean | null = null;
  private readonly cookieFile: string;

  constructor(
    private readonly config: Config,
    private readonly session: BrowserSession,
  ) {
    this.cookieFile = path.join(config.data_dir, "secrets", "oa-cookies.json");
  }

  start(): void {
    if (this.timer) return;
    // 启动后 2 秒先做一次恢复+保活，之后每 5 分钟执行一次
    setTimeout(() => void this.tick(), 2_000).unref();
    this.timer = setInterval(() => void this.tick(), KEEP_ALIVE_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async restoreIfNeeded(ctx: BrowserContext): Promise<boolean> {
    if (!existsSync(this.cookieFile)) return false;
    try {
      const current = await ctx.cookies(this.config.oa.base_url);
      if (current.some((c) => c.name === "ecology_JSessionid" && c.value)) return false;
      const saved = JSON.parse(readFileSync(this.cookieFile, "utf8")) as SavedCookie[];
      if (!Array.isArray(saved) || saved.length === 0) return false;
      await ctx.addCookies(saved);
      log.info("oa session cookies restored", { count: saved.length });
      return true;
    } catch (e) {
      log.warn("oa cookie restore failed", { error: e instanceof Error ? e.message : String(e) });
      return false;
    }
  }

  private async saveCookies(ctx: BrowserContext): Promise<void> {
    try {
      const cookies = await ctx.cookies(this.config.oa.base_url);
      if (!cookies.some((c) => c.name === "ecology_JSessionid" && c.value)) return;
      const dir = path.dirname(this.cookieFile);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.cookieFile}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(cookies), { mode: 0o600 });
      renameSync(tmp, this.cookieFile);
    } catch (e) {
      log.warn("oa cookie save failed", { error: e instanceof Error ? e.message : String(e) });
    }
  }

  async tick(): Promise<{ alive: boolean; restored: boolean }> {
    if (this.running) return { alive: this.lastAlive ?? false, restored: false };
    this.running = true;
    let restored = false;
    try {
      const ctx = await this.session.context();
      restored = await this.restoreIfNeeded(ctx);
      const url = new URL(HEARTBEAT_PATH, this.config.oa.base_url).toString();
      const res = await ctx.request.get(url, { timeout: 8_000 });
      if (!res.ok()) {
        this.lastAlive = false;
        return { alive: false, restored };
      }
      const text = await res.text();
      let alive = false;
      try {
        const data = JSON.parse(text) as { status?: boolean; errorCode?: string; userid?: unknown; id?: unknown };
        alive = data.status === true || (data.errorCode !== "002" && Boolean(data.userid || data.id));
      } catch {
        alive = false;
      }
      if (alive) {
        await this.saveCookies(ctx);
        if (this.lastAlive !== true) log.info("oa keepalive active");
      } else if (this.lastAlive === true) {
        log.warn("oa session expired during keepalive");
      }
      this.lastAlive = alive;
      return { alive, restored };
    } catch {
      return { alive: false, restored };
    } finally {
      this.running = false;
    }
  }
}
