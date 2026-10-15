// Playwright 会话：连接代次、按 CDP targetId 识别页面、服务自有页登记与安全清理。
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import type { Config } from "../core/config.js";
import { OaError, withTimeout } from "../core/errors.js";
import { log } from "../core/log.js";
import type { Store } from "../store/db.js";
import { pidAlive } from "../store/lease.js";

export class BrowserSession {
  private browser: Browser | undefined;
  private connecting: Promise<Browser> | undefined;
  private ids = new WeakMap<Page, string>();
  private closing = false;
  generation = 0;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
  ) {}

  async browserHandle(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      try {
        const b = await withTimeout(
          chromium.connectOverCDP(this.config.cdp.endpoint, { timeout: this.config.cdp.connect_timeout_ms }),
          this.config.cdp.connect_timeout_ms + 2_000,
          () => new OaError("CDP_RPC_TIMEOUT", "Playwright 建立 CDP 会话超时", { timeout_ms: this.config.cdp.connect_timeout_ms }),
        );
        this.generation += 1;
        b.on("disconnected", () => {
          (this.closing ? log.info : log.warn)(this.closing ? "browser connection closed" : "browser disconnected unexpectedly", { generation: this.generation });
          if (this.browser === b) this.browser = undefined;
        });
        this.browser = b;
        return b;
      } catch (e) {
        if (e instanceof OaError) throw e;
        throw new OaError("CDP_RPC_TIMEOUT", "Playwright 无法连接浏览器", { reason: e instanceof Error ? e.message.split("\n")[0]?.slice(0, 200) : String(e) });
      } finally {
        this.connecting = undefined;
      }
    })();
    return this.connecting;
  }

  /** 已登录会话所在的默认上下文（connectOverCDP 时唯一的持久上下文），不是“第一个页面”。 */
  async context(): Promise<BrowserContext> {
    const b = await this.browserHandle();
    const ctx = b.contexts()[0];
    if (!ctx) throw new OaError("CDP_RPC_TIMEOUT", "浏览器没有可用的默认上下文");
    return ctx;
  }

  async targetIdOf(page: Page): Promise<string> {
    const cached = this.ids.get(page);
    if (cached) return cached;
    const cdp = await page.context().newCDPSession(page);
    try {
      const info = (await withTimeout(cdp.send("Target.getTargetInfo"), this.config.cdp.rpc_timeout_ms, () => new OaError("PAGE_UNRESPONSIVE", "读取页面 target 信息超时"))) as {
        targetInfo: { targetId: string };
      };
      this.ids.set(page, info.targetInfo.targetId);
      return info.targetInfo.targetId;
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  }

  async pageByTargetId(targetId: string): Promise<Page | undefined> {
    const ctx = await this.context();
    for (const p of ctx.pages()) {
      if (p.isClosed()) continue;
      const id = await this.targetIdOf(p).catch(() => undefined);
      if (id === targetId) return p;
    }
    return undefined;
  }

  /** 新建并登记服务自有页。 */
  async newOwnedPage(purpose: string, requestId: string | null): Promise<{ page: Page; targetId: string }> {
    const ctx = await this.context();
    const page = await withTimeout(ctx.newPage(), this.config.cdp.connect_timeout_ms, () => new OaError("PAGE_UNRESPONSIVE", "新建页面超时"));
    const targetId = await this.targetIdOf(page);
    this.store.db
      .prepare("INSERT OR REPLACE INTO owned_pages(target_id, owner_pid, request_id, purpose, dirty, created_at) VALUES (?, ?, ?, ?, 0, ?)")
      .run(targetId, process.pid, requestId, purpose, Date.now());
    return { page, targetId };
  }

  isOwned(targetId: string): boolean {
    return !!this.store.db.prepare("SELECT 1 FROM owned_pages WHERE target_id = ?").get(targetId);
  }

  markDirty(targetId: string, dirty: boolean): void {
    this.store.db.prepare("UPDATE owned_pages SET dirty = ? WHERE target_id = ?").run(dirty ? 1 : 0, targetId);
  }

  ownedTargets(): { target_id: string; owner_pid: number; request_id: string | null; purpose: string; dirty: number }[] {
    return this.store.db.prepare("SELECT target_id, owner_pid, request_id, purpose, dirty FROM owned_pages").all() as never;
  }

  /**
   * 只关闭服务登记的页：本进程创建的，或创建它的进程已不存在的；dirty（可能有未提交修改）的页不关。
   * 浏览器中已不存在的登记会被清除。用户自己的页从不触碰。
   */
  async closeOwned(filter: { requestId?: string; purpose?: string } = {}): Promise<{ closed: string[]; kept: { target_id: string; reason: string }[] }> {
    const closed: string[] = [];
    const kept: { target_id: string; reason: string }[] = [];
    for (const row of this.ownedTargets()) {
      if (filter.requestId && row.request_id !== filter.requestId) continue;
      if (filter.purpose && row.purpose !== filter.purpose) continue;
      if (row.owner_pid !== process.pid && pidAlive(row.owner_pid)) {
        kept.push({ target_id: row.target_id, reason: "由另一个运行中的服务进程创建" });
        continue;
      }
      if (row.dirty) {
        kept.push({ target_id: row.target_id, reason: "页面可能有未提交的修改" });
        continue;
      }
      const page = await this.pageByTargetId(row.target_id);
      if (page) await page.close({ runBeforeUnload: false }).catch(() => undefined);
      this.store.db.prepare("DELETE FROM owned_pages WHERE target_id = ?").run(row.target_id);
      closed.push(row.target_id);
    }
    return { closed, kept };
  }

  async disconnect(): Promise<void> {
    // connectOverCDP 下 close() 只断开连接，不会关闭用户浏览器
    this.closing = true;
    await this.browser?.close().catch(() => undefined);
    this.closing = false;
    this.browser = undefined;
  }
}
