import { GEMINI_AUDIO_BODY_LIMIT, transcribeGemini } from "../audio/gemini.js";
import { RELEASE_BODY_LIMIT } from "../content/oa-publish.js";
import { GoogleSetup } from "./google-setup.js";
import { assistantRequest } from "./assistant.js";
// 批阅工作台 Web 服务：只绑定 127.0.0.1，经 `tailscale serve` 以 HTTPS 提供给 tailnet。
// 认证：Tailscale-User-Login 必须在白名单；写操作必须 POST + 允许的 Origin + CSRF 令牌。审计记录身份。
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Transcript } from "../audio/types.js";
import type { App } from "../app.js";
import type { Notifier } from "../push/notifier.js";
import QRCode from "qrcode";
import { calendarIcs, weekStart, weeklyData, weeklyMarkdown } from "../memory/report.js";
import { PROJECT_ROOT } from "../core/config.js";
import { OaError, toErrorPayload } from "../core/errors.js";
import { log } from "../core/log.js";
import type { LoginStep } from "../oa/login.js";
import type { Workbench, WorkbenchEvent } from "./workbench.js";
import { Settings } from "./settings.js";

const STATIC_DIR = path.join(PROJECT_ROOT, "web");
const STATIC: Record<string, string> = { "/": "index.html", "/app.js": "app.js", "/app.css": "app.css", "/memory.js": "memory.js", "/assistant.js": "assistant.js" };
const STATIC_SUB = /^\/(styles|js)\/([a-z0-9-]+)\.(css|js)$/;
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

function resolveStatic(pathname: string): string | null {
  const top = STATIC[pathname];
  if (top) return path.join(STATIC_DIR, top);
  const m = STATIC_SUB.exec(pathname);
  if (!m) return null;
  const [, dir, name, ext] = m;
  if ((dir === "styles" && ext !== "css") || (dir === "js" && ext !== "js")) return null;
  return path.join(STATIC_DIR, dir!, `${name}.${ext}`);
}

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function rawBody(req: http.IncomingMessage, limit = 64 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new OaError("INVALID_ARGUMENT", "请求体过大");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

function parseJson(buf: Buffer): Record<string, unknown> {
  if (!buf.length) return {};
  try {
    const v = JSON.parse(buf.toString("utf8"));
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    throw new OaError("INVALID_ARGUMENT", "请求体不是合法 JSON");
  }
}

async function body(req: http.IncomingMessage, limit = 64 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new OaError("INVALID_ARGUMENT", "请求体过大");
    chunks.push(c as Buffer);
  }
  if (!size) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    throw new OaError("INVALID_ARGUMENT", "请求体不是合法 JSON");
  }
}

export class WebServer {
  private server: http.Server | undefined;
  port = 0;
  private csrf = new Map<string, string>();
  private sse = new Set<http.ServerResponse>();
  private login: LoginStep | null = null;
  /** 推送（由入口注入；测试中可不设） */
  notifier: Notifier | null = null;
  /** 本机令牌：Mac 壳（同一用户、同一台机器）用它访问，不经 Tailscale。存数据目录 secrets/local-token（0600） */
  private localToken = "";

  private loadLocalToken(): string {
    const f = path.join(this.app.config.data_dir, "secrets", "local-token");
    try {
      const t = readFileSync(f, "utf8").trim();
      if (/^[A-Za-z0-9_-]{32,}$/.test(t)) return t;
    } catch {
      /* 新建 */
    }
    mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    const t = randomBytes(32).toString("base64url");
    writeFileSync(f, t, { mode: 0o600 });
    return t;
  }

  /**
   * 请求身份：
   *  - tailscale：经 tailscale serve，Tailscale-User-Login 在白名单；
   *  - local-native：Mac 壳原生代码，带本机令牌请求头，且来自本机回环；
   *  - local-web：Mac 壳内嵌网页，带本机令牌 Cookie、访问 127.0.0.1（不能直接批准，须经 Touch ID）。
   */
  private identify(req: http.IncomingMessage): { user: string; kind: "tailscale" | "local-native" | "local-web" } | null {
    const ts = this.user(req);
    if (ts) return { user: ts, kind: "tailscale" };
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
    if (!loopback || !this.localToken || req.headers["tailscale-user-login"]) return null;
    const localUser = this.app.config.web.allowed_logins[0] ?? "local";
    const hdr = String(req.headers["x-oa-local-token"] ?? "");
    if (hdr && safeEq(hdr, this.localToken)) return { user: localUser, kind: "local-native" };
    const cookie = /(?:^|;\s*)oa_local=([A-Za-z0-9_-]+)/.exec(String(req.headers.cookie ?? ""))?.[1];
    const host = String(req.headers.host ?? "");
    if (cookie && safeEq(cookie, this.localToken) && /^(127\.0\.0\.1|localhost):\d+$/.test(host)) return { user: localUser, kind: "local-web" };
    return null;
  }
  private loginBusy = false;
  private settings: Settings;
  private googleSetup: GoogleSetup;
  private googleTasksSetup: GoogleSetup;
  private pendingTranscripts = new Map<string, {
    user: string;
    audioHash: string;
    title: string;
    expires: number;
    result: Transcript;
  }>();

  constructor(
    private readonly app: App,
    private readonly wb: Workbench,
  ) {
    this.settings = new Settings(app, wb);
    this.googleSetup = new GoogleSetup(app.config.data_dir);
    this.googleTasksSetup = new GoogleSetup(app.config.data_dir, "tasks");
    wb.events.on("event", (e: WorkbenchEvent) => this.broadcast(e));
  }

  async start(port = this.app.config.web.port): Promise<number> {
    this.localToken = this.loadLocalToken();
    this.wb.events.on("event", (e: { type: string }) => {
      if (e.type === "login_required") this.forgetLogin();
    });
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        const p = toErrorPayload(e);
        if (!res.headersSent) this.json(res, p.code === "INVALID_ARGUMENT" ? 400 : p.code === "LOCK_BUSY" ? 409 : p.code === "LOGIN_REQUIRED" ? 401 : p.code === "CONFIRMATION_REQUIRED" || p.code === "POLICY_DENIED" ? 403 : 500, { error: p });
      });
    });
    await new Promise<void>((r) => this.server!.listen(port, this.app.config.web.host, r));
    this.port = (this.server.address() as AddressInfo).port;
    log.info("web workbench listening", { port: this.port });
    return this.port;
  }

  async stop(): Promise<void> {
    this.googleSetup.stop();
    this.googleTasksSetup.stop();
    for (const r of this.sse) r.end();
    this.server?.closeAllConnections();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  private broadcast(e: WorkbenchEvent | Record<string, unknown>): void {
    const data = `data: ${JSON.stringify(e)}\n\n`;
    for (const r of this.sse) r.write(data);
  }

  private json(res: http.ServerResponse, status: number, obj: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(JSON.stringify(obj));
  }

  /** 已认证用户（Tailscale 登录名），否则 null */
  private user(req: http.IncomingMessage): string | null {
    const login = String(req.headers["tailscale-user-login"] ?? "").trim();
    if (!login) return null;
    return this.app.config.web.allowed_logins.includes(login) ? login : null;
  }

  /** OA 实际已掉登录：清掉内存里过时的“已登录”步骤，网页与 App 不再据此显示已登录 */
  private forgetLogin(): void {
    if (this.login?.state === "logged_in") this.login = null;
    this.loginNeeded = true;
  }
  /** 最近一次实测/操作发现 OA 未登录，登录成功后清除 */
  private loginNeeded = false;

  /** 对外地址（Tailscale HTTPS），用于配对二维码 */
  private publicOrigin(): string {
    return this.app.config.web.allowed_origins[0] ?? `http://127.0.0.1:${this.app.config.web.port}`;
  }

  private originOk(req: http.IncomingMessage): boolean {
    const origin = String(req.headers.origin ?? "");
    if (!origin) return false;
    const allowed = this.app.config.web.allowed_origins;
    if (allowed.length) return allowed.includes(origin);
    // 未配置时：Origin 的主机必须与请求 Host 一致（tailscale serve 转发时保留 Host）
    try {
      return new URL(origin).host === String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "");
    } catch {
      return false;
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const p = url.pathname;
    // Mac 客户端内嵌网页首次打开：/?local_login=<本机令牌> → 由服务端下发 HttpOnly Cookie 后跳回首页（只认本机回环、本机地址）
    const ll = url.searchParams.get("local_login");
    if (ll && p === "/" && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") && !req.headers["tailscale-user-login"] && /^(127\.0\.0\.1|localhost):\d+$/.test(String(req.headers.host ?? "")) && this.localToken && safeEq(ll, this.localToken)) {
      res.writeHead(302, { Location: "/", "Set-Cookie": `oa_local=${this.localToken}; Path=/; HttpOnly; SameSite=Strict`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
      res.end();
      return;
    }
    const who = this.identify(req);
    const user = who?.user ?? null;
    if (!who || !user) {
      log.warn("web unauthorized", { has_header: !!req.headers["tailscale-user-login"] });
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("未授权：请通过 Tailscale（tailscale serve）以白名单账号访问。");
      return;
    }
    if (p === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    // 静态页面与模块化样式/脚本
    if (req.method === "GET") {
      const file = resolveStatic(p);
      if (file) {
        let data: Buffer;
        try {
          data = await readFile(file);
        } catch {
          return this.json(res, 404, { error: { code: "INVALID_ARGUMENT", message: "未找到" } });
        }
        res.writeHead(200, {
          "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream",
          "Cache-Control": "no-store",
          "X-Frame-Options": "DENY",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": "default-src 'self'; img-src 'self' blob: data:; frame-src 'self' blob:; object-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
        });
        res.end(data);
        return;
      }
    }
    if (!p.startsWith("/api/")) return this.json(res, 404, { error: { code: "INVALID_ARGUMENT", message: "未找到" } });

    if (this.app.config.security.enabled && who.kind === "tailscale" && !p.startsWith("/api/v1/")) return this.json(res,403,{error:{code:"POLICY_DENIED",message:"内部内容请使用已授权设备或本机工作台"}});
    if (p === "/api/tasks/google/setup" && req.method === "GET")
      return this.json(res, 200, { ...await this.googleTasksSetup.status(), active: Boolean(this.app.googleTasks.listId) });
    if (p === "/api/assistant/google/setup" && req.method === "GET")
      return this.json(res, 200, { ...await this.googleSetup.status(), sync_enabled: this.app.config.cloud.enabled });
    if (p.startsWith("/api/v1/")) return this.v1(p, url, user, req, res);
    if (req.method === "GET") return this.get(p, url, user, req, res, who.kind);
    if (req.method !== "POST") return this.json(res, 405, { error: { code: "INVALID_ARGUMENT", message: "方法不允许" } });
    const limit =
      p === "/api/assistant/audio/gemini" || p === "/api/assistant/audio/local"
        ? GEMINI_AUDIO_BODY_LIMIT
        : p === "/api/assistant/releases/prepare-oa-card" || p === "/api/assistant/releases/prepare"
          ? RELEASE_BODY_LIMIT
          : undefined;
    if (who.kind === "local-native") return this.post(p, await body(req, limit), user, res, who.kind);
    // 写操作：Origin + CSRF
    const token = String(req.headers["x-csrf-token"] ?? "");
    const expect = this.csrf.get(user);
    const originOk = who.kind === "local-web" ? String(req.headers.origin ?? "") === `http://${String(req.headers.host ?? "")}` : this.originOk(req);
    if (!originOk || !expect || !safeEq(token, expect)) {
      log.warn("web csrf/origin rejected", { user });
      return this.json(res, 403, { error: { code: "CONFIRMATION_REQUIRED", message: "来源或 CSRF 校验失败，请刷新页面" } });
    }
    const b = await body(req, limit);
    return this.post(p, b, user, res, who.kind);
  }

  /**
   * 原生客户端接口 /api/v1/*：在 Tailscale 身份之外，每个请求都要有登记设备的签名（不用 Cookie/CSRF）。
   * 大多数接口与网页端共用实现（/api/v1/x → /api/x）；批准只能走“挑战 + Face ID 签名”两步，不能用网页端的直接批准。
   */
  private async v1(p: string, url: URL, user: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "POST") return this.json(res, 405, { error: { code: "INVALID_ARGUMENT", message: "方法不允许" } });
    const v1Limit =
      p === "/api/v1/assistant/audio/gemini" || p === "/api/v1/assistant/audio/local"
        ? GEMINI_AUDIO_BODY_LIMIT
        : p === "/api/v1/assistant/releases/prepare-oa-card" || p === "/api/v1/assistant/releases/prepare"
          ? RELEASE_BODY_LIMIT
          : undefined;
    const raw = method === "POST" ? await rawBody(req, v1Limit) : Buffer.alloc(0);
    const b = parseJson(raw);
    // 配对登记：凭一次性配对码，不需要设备签名
    if (p === "/api/v1/devices/register" && method === "POST") {
      const r = this.wb.devices.register({ code: String(b["code"] ?? ""), name: String(b["name"] ?? ""), platform: String(b["platform"] ?? ""), request_key: String(b["request_key"] ?? ""), approval_key: String(b["approval_key"] ?? "") });
      return this.json(res, 200, { ...r, user });
    }
    const h = (k: string) => (req.headers[k] as string | undefined) ?? undefined;
    const device = this.wb.devices.authenticate({ device: h("x-oa-device"), ts: h("x-oa-timestamp"), nonce: h("x-oa-nonce"), sig: h("x-oa-signature") }, method, `${p}${url.search}`, raw);
    if (this.app.config.security.enabled && !this.app.config.security.trusted_device_ids.includes(device.device_id) && !device.restricted_access)
      return this.json(res, 403, { error: { code: "POLICY_DENIED", message: "请在本机配置中授权此设备读取内部内容" } });
    if (method === "GET") {
      if (p === "/api/v1/me") return this.json(res, 200, { user, device: { device_id: device.device_id, name: device.name, platform: device.platform }, model: this.wb.reviewerLabel(), running_batch: this.wb.runningBatch(), reminders: await this.app.googleTasks.reminders() });
      if (p === "/api/v1/tasks/google/setup") return this.json(res, 200, { ...await this.googleTasksSetup.status(), active: Boolean(this.app.googleTasks.listId) });
      if (p === "/api/v1/assistant/google/setup") return this.json(res, 200, { ...await this.googleSetup.status(), sync_enabled: this.app.config.cloud.enabled });
      return this.get(p.replace("/api/v1/", "/api/"), url, user, req, res);
    }
    if (p === "/api/v1/tasks/google/setup") throw new OaError("POLICY_DENIED", "请在 Mac 工作台配置 Google Tasks");
    if (p === "/api/v1/assistant/google/setup") throw new OaError("POLICY_DENIED", "请在 Mac 工作台配置 Google Docs");
    if (p === "/api/v1/approve/challenge") {
      const ids = Array.isArray(b["card_ids"]) ? (b["card_ids"] as unknown[]).map(String).slice(0, 50) : [];
      return this.json(res, 200, await this.wb.approveChallenge(ids, device.device_id));
    }
    if (p === "/api/v1/approve/confirm") return this.json(res, 200, this.wb.approveConfirm(device.device_id, String(b["challenge_id"] ?? ""), String(b["signature"] ?? ""), user));
    if (p === "/api/v1/push/token") {
      this.wb.devices.setPushToken(device.device_id, String(b["token"] ?? ""), String(b["env"] ?? ""));
      return this.json(res, 200, { ok: true });
    }
    if (p === "/api/v1/approve") {
      return this.json(res, 403, { error: { code: "CONFIRMATION_REQUIRED", message: "该操作不能从 App 直接调用" } });
    }
    if ((p.startsWith("/api/v1/settings") || p.startsWith("/api/v1/devices")) && this.app.config.security.enabled && !this.app.config.security.trusted_device_ids.includes(device.device_id)) {
      return this.json(res, 403, { error: { code: "POLICY_DENIED", message: "仅可信设备可修改工作台设置或管理设备" } });
    }
    return this.post(p.replace("/api/v1/", "/api/"), b, user, res);
  }

  private async get(p: string, url: URL, user: string, req: http.IncomingMessage, res: http.ServerResponse, kind: "tailscale" | "local-native" | "local-web" = "tailscale"): Promise<void> {
    if(p.startsWith("/api/assistant/")) return this.json(res,200,await assistantRequest(this.app,"GET",p.replace("/api/","/"),{},user));
    if (p === "/api/session") {
      let t = this.csrf.get(user);
      if (!t) {
        t = randomBytes(24).toString("base64url");
        this.csrf.set(user, t);
      }
      return this.json(res, 200, { user, csrf: t, local: kind === "local-native" || kind === "local-web", model: this.wb.reviewerLabel(), running_batch: this.wb.runningBatch(), login: this.login, login_needed: this.loginNeeded });
    }
    if (p === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      res.write(`data: ${JSON.stringify({ type: "hello" })}\n\n`);
      this.sse.add(res);
      const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
      req.on("close", () => {
        clearInterval(ping);
        this.sse.delete(res);
      });
      return;
    }
    if (p === "/api/status") {
      const h = await this.app.checkConnection();
      if (h.login.state === "login_required") this.forgetLogin();
      else if (h.login.state === "logged_in") this.loginNeeded = false;
      return this.json(res, 200, { overall: h.overall, login: h.login, account: h.account, recommendations: h.recommendations, layers: h.layers.map((l) => ({ name: l.name, ok: l.ok, code: l.code })) });
    }
    if (p === "/api/batches") return this.json(res, 200, { batches: this.wb.listBatches(), running: this.wb.runningBatch() });
    if (p === "/api/settings") return this.json(res, 200, this.settings.view());
    const q = url.searchParams;
    if (p === "/api/usage") return this.json(res, 200, this.wb.usageStats(Number(q.get("days") ?? 30) || 30));
    if (p === "/api/summary") {
      const ready = (this.app.store.db.prepare("SELECT COUNT(*) AS n FROM web_cards WHERE status IN ('ready','submit_failed')").get() as { n: number }).n;
      const unknown = (this.app.store.db.prepare("SELECT COUNT(*) AS n FROM web_cards WHERE status = 'unknown'").get() as { n: number }).n;
      return this.json(res, 200, { ready, unknown, running_batch: this.wb.runningBatch(), reminders: await this.app.googleTasks.reminders(), model: this.wb.reviewerLabel(), push: !!this.notifier?.enabled(), devices: this.wb.devices.list().filter((d) => !d.revoked_at).length });
    }
    if (p === "/api/devices") return this.json(res, 200, { devices: this.wb.devices.list().map(({ push_token, ...d }) => ({ ...d, push: !!push_token })) });
    if (p === "/api/reminders") return this.json(res, 200, await this.app.googleTasks.reminders());
    if (p === "/api/tasks") {
      const st = q.get("status");
      const dir = q.get("direction");
      return this.json(res, 200, {
        source: this.app.googleTasks.listId ? "google" : "local",
        tasks: await this.app.googleTasks.tasks({
          ...(st === "closed" || st === "all" || st === "open" ? { status: st } : {}),
          ...(q.get("unit") ? { unit: q.get("unit")! } : {}),
          ...(dir === "up" || dir === "down" ? { direction: dir } : {}),
        }),
        units: this.app.config.context.supervised_units,
      });
    }
    if (p === "/api/weekly") return this.json(res, 200, weeklyData(this.app, weekStart(q.get("week") ?? undefined), await this.app.googleTasks.tasks({ status: "all" })));
    if (p === "/api/weekly.md") {
      const w = weekStart(q.get("week") ?? undefined);
      const markdown = weeklyMarkdown(weeklyData(this.app, w, await this.app.googleTasks.tasks({ status: "all" })));
      res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": `attachment; filename="weekly-${w}.md"`, "Cache-Control": "no-store" });
      res.end(markdown);
      return;
    }
    if (p === "/api/calendar.ics") {
      const calendar = calendarIcs(this.app, await this.app.googleTasks.tasks({ status: "open" }));
      res.writeHead(200, { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'inline; filename="oa-calendar.ics"', "Cache-Control": "no-store" });
      res.end(calendar);
      return;
    }
    if (p === "/api/entities") {
      const names = (q.get("names") ?? "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 10);
      return this.json(res, 200, { history: this.app.memory.entityHistory(names, q.get("exclude") ?? undefined) });
    }
    if (p === "/api/meetings") return this.json(res, 200, { meetings: this.app.memory.listMeetings() });
    if (p === "/api/kb") {
      const st = q.get("status");
      return this.json(res, 200, { docs: this.app.memory.listDocs({ ...(q.get("domain") ? { domain: q.get("domain")! } : {}), status: st === "inactive" || st === "all" ? st : "active" }), domains: this.app.config.context.domains });
    }
    if (p === "/api/kb/search") return this.json(res, 200, { results: this.app.memory.search(q.get("q") ?? "", { include_inactive: q.get("inactive") === "1", limit: 20 }) });
    if (p === "/api/kb/export.md" || p === "/api/kb/export.json") {
      const md = p.endsWith(".md");
      const body = md ? this.app.memory.exportMarkdown() : JSON.stringify(this.app.memory.exportJson(), null, 1);
      this.app.store.audit("kb_export", { user, format: md ? "md" : "json" });
      res.writeHead(200, { "Content-Type": md ? "text/markdown; charset=utf-8" : "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="knowledge-${new Date().toISOString().slice(0, 10)}.${md ? "md" : "json"}"`, "Cache-Control": "no-store" });
      res.end(body);
      return;
    }
    let m = /^\/api\/kb\/([\w-]+)$/.exec(p);
    if (m) return this.json(res, 200, this.app.memory.read(m[1]!, Number(q.get("from") ?? 0), 20000));
    m = /^\/api\/batches\/([\w-]+)$/.exec(p);
    if (m) return this.json(res, 200, this.wb.batch(m[1]!));
    m = /^\/api\/cards\/([\w-]+)\/messages$/.exec(p);
    if (m) return this.json(res, 200, { messages: this.wb.messages(m[1]!) });
    m = /^\/api\/cards\/([\w-]+)\/document$/.exec(p);
    if (m) {
      const c = this.wb.card(m[1]!);
      const d = await this.app.readDocument({ request_id: c.request_id, form_text_chars: 0, mode: "api" });
      return this.json(res, 200, {
        title: d.title,
        fields: Object.fromEntries(Object.entries(d.fields).map(([k, v]) => [v.label, v.value])),
        current_node: d.current_node,
        actionable: d.actionable,
        opinions: (d.opinions ?? []).slice(0, 20),
        attachments: d.attachments.map((a) => ({ attachment_id: a.attachment_id, name: a.name, field: a.field, downloadable: a.downloadable })),
      });
    }
    m = /^\/api\/cards\/([\w-]+)\/attachment\/preview$/.exec(p);
    if (m) {
      const c = this.wb.card(m[1]!);
      const att = url.searchParams.get("id") ?? "";
      if (!att.startsWith(`${c.request_id}:`)) throw new OaError("INVALID_ARGUMENT", "附件不属于该公文");
      const pv = await this.app.previewAttachment({ request_id: c.request_id, attachment_id: att });
      const pdf = await readFile(pv.pdfPath);
      const pdfName = pv.name.replace(/\.[^.]+$/, "") + ".pdf";
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Length": String(pdf.length),
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(pdfName)}`,
        "X-Preview-Source": pv.source,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(pdf);
      return;
    }
    m = /^\/api\/cards\/([\w-]+)\/attachment\/reader$/.exec(p);
    if (m) {
      const c = this.wb.card(m[1]!);
      const att = url.searchParams.get("id") ?? "";
      if (!att.startsWith(`${c.request_id}:`)) throw new OaError("INVALID_ARGUMENT", "附件不属于该公文");
      const offsetRaw = url.searchParams.get("offset");
      const limitRaw = url.searchParams.get("limit");
      const fromPageRaw = url.searchParams.get("from_page");
      const r = await this.app.readAttachmentReader({
        request_id: c.request_id,
        attachment_id: att,
        ...(offsetRaw !== null && /^\d+$/.test(offsetRaw) ? { offset: Number(offsetRaw) } : {}),
        ...(limitRaw !== null && /^\d+$/.test(limitRaw) ? { limit: Number(limitRaw) } : {}),
        ...(fromPageRaw !== null && /^\d+$/.test(fromPageRaw) ? { from_page: Number(fromPageRaw) } : {}),
      });
      return this.json(res, 200, r);
    }
    m = /^\/api\/cards\/([\w-]+)\/attachment$/.exec(p);
    if (m) {
      const c = this.wb.card(m[1]!);
      const att = url.searchParams.get("id") ?? "";
      if (!att.startsWith(`${c.request_id}:`)) throw new OaError("INVALID_ARGUMENT", "附件不属于该公文");
      const pages = url.searchParams.get("pages");
      const cursor = url.searchParams.get("cursor");
      const r = await this.app.readAttachment({ request_id: c.request_id, attachment_id: att, max_chars: 12_000, ...(pages ? { pages } : {}), ...(cursor ? { cursor } : {}) });
      return this.json(res, 200, r);
    }
    m = /^\/api\/cards\/([\w-]+)\/evidence$/.exec(p);
    if (m) {
      const c = this.wb.card(m[1]!);
      const att = url.searchParams.get("id") ?? "";
      const unit = url.searchParams.get("unit") ?? "";
      if (!att.startsWith(`${c.request_id}:`) || !/^[\w.!:-]{1,100}$/.test(unit)) throw new OaError("INVALID_ARGUMENT", "参数无效");
      const ev = await this.app.pageEvidence({ request_id: c.request_id, attachment_id: att, unit_id: unit, max_edge: 1600 });
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      res.end(ev.png);
      return;
    }
    if (p === "/api/oa/search") {
      const scopeRaw = q.get("scope") ?? "all";
      const scope = scopeRaw === "doing" || scopeRaw === "done" || scopeRaw === "archived" ? scopeRaw : "all";
      const dateRaw = q.get("date_range") ?? "all";
      const dateRange =
        dateRaw === "today" || dateRaw === "week" || dateRaw === "month" || dateRaw === "quarter" || dateRaw === "year" || dateRaw === "custom"
          ? dateRaw
          : "all";
      const levelRaw = q.get("level") ?? "";
      const level = levelRaw === "0" || levelRaw === "1" || levelRaw === "2" ? levelRaw : "";
      const pageRaw = q.get("page");
      const r = await this.app.searchOaDocuments({
        q: q.get("q") ?? "",
        workcode: q.get("workcode") ?? "",
        scope,
        date_range: dateRange,
        date_from: q.get("date_from") ?? "",
        date_to: q.get("date_to") ?? "",
        level,
        page: pageRaw && /^\d+$/.test(pageRaw) ? Number(pageRaw) : 1,
      });
      return this.json(res, 200, r);
    }
    m = /^\/api\/oa\/docs\/(\d{4,12})$/.exec(p);
    if (m) {
      const requestId = m[1]!;
      const d = await this.app.readOaDocumentReadOnly(requestId);
      const mergedFields: Record<string, string> = {};
      for (const v of Object.values(d.fields)) mergedFields[v.label] = v.value;
      for (const [k, v] of Object.entries(d.other_fields ?? {})) {
        if (!(k in mergedFields) && v) mergedFields[k] = v;
      }
      return this.json(res, 200, {
        request_id: requestId,
        title: d.title,
        workflow_name: d.workflow_name,
        fields: mergedFields,
        current_node: d.current_node,
        actionable: d.actionable,
        opinions: (d.opinions ?? []).slice(0, 50),
        attachments: d.attachments.map((a) => ({ attachment_id: a.attachment_id, name: a.name, field: a.field, downloadable: a.downloadable })),
      });
    }
    m = /^\/api\/oa\/docs\/(\d{4,12})\/attachment\/preview$/.exec(p);
    if (m) {
      const requestId = m[1]!;
      const att = url.searchParams.get("id") ?? "";
      if (!att.startsWith(`${requestId}:`)) throw new OaError("INVALID_ARGUMENT", "附件不属于该公文");
      const pv = await this.app.previewAttachment({ request_id: requestId, attachment_id: att });
      const pdf = await readFile(pv.pdfPath);
      const pdfName = pv.name.replace(/\.[^.]+$/, "") + ".pdf";
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Length": String(pdf.length),
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(pdfName)}`,
        "X-Preview-Source": pv.source,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(pdf);
      return;
    }
    m = /^\/api\/oa\/docs\/(\d{4,12})\/attachment\/reader$/.exec(p);
    if (m) {
      const requestId = m[1]!;
      const att = url.searchParams.get("id") ?? "";
      if (!att.startsWith(`${requestId}:`)) throw new OaError("INVALID_ARGUMENT", "附件不属于该公文");
      const offsetRaw = url.searchParams.get("offset");
      const limitRaw = url.searchParams.get("limit");
      const fromPageRaw = url.searchParams.get("from_page");
      const r = await this.app.readAttachmentReader({
        request_id: requestId,
        attachment_id: att,
        ...(offsetRaw !== null && /^\d+$/.test(offsetRaw) ? { offset: Number(offsetRaw) } : {}),
        ...(limitRaw !== null && /^\d+$/.test(limitRaw) ? { limit: Number(limitRaw) } : {}),
        ...(fromPageRaw !== null && /^\d+$/.test(fromPageRaw) ? { from_page: Number(fromPageRaw) } : {}),
      });
      return this.json(res, 200, r);
    }
    m = /^\/api\/oa\/docs\/(\d{4,12})\/evidence$/.exec(p);
    if (m) {
      const requestId = m[1]!;
      const att = url.searchParams.get("id") ?? "";
      const unit = url.searchParams.get("unit") ?? "";
      if (!att.startsWith(`${requestId}:`) || !/^[\w.!:-]{1,100}$/.test(unit)) throw new OaError("INVALID_ARGUMENT", "参数无效");
      const ev = await this.app.pageEvidence({ request_id: requestId, attachment_id: att, unit_id: unit, max_edge: 1600 });
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      res.end(ev.png);
      return;
    }
    return this.json(res, 404, { error: { code: "INVALID_ARGUMENT", message: "未找到" } });
  }

  private async post(p: string, b: Record<string, unknown>, user: string, res: http.ServerResponse, kind: "tailscale" | "local-native" | "local-web" = "tailscale"): Promise<void> {
    if (p === "/api/assistant/audio/local/save") {
      const pending = typeof b.save_id === "string" ? this.pendingTranscripts.get(b.save_id) : undefined;
      if (!pending || pending.user !== user || pending.expires < Date.now())
        throw new OaError("INVALID_ARGUMENT", "转写会话已过期，请重新转写后保存");
      const dataClass = this.app.config.security.processing_mode === "non_sensitive" ? "internal" : "restricted";
      const source = this.app.content.upsertSource({
        kind: "audio", namespace: "manual-upload", external_id: pending.audioHash,
        title: pending.title, data_class: dataClass,
      });
      const versionId = this.app.content.saveVersion(
        source.source_id,
        pending.result.segments.map(segment => ({
          unitId: segment.id, text: segment.text.trim(),
          evidence: { startMs: segment.startMs, endMs: segment.endMs },
        })),
        { audioSha: pending.audioHash, model: pending.result.model, durationS: pending.result.durationS },
        "complete",
        dataClass,
      );
      return this.json(res, 200, { version_id: versionId });
    }
    if (p === "/api/assistant/audio/local") {
      if (typeof b.audio !== "string" || b.audio.length > Math.ceil(14_000_000 / 3) * 4)
        throw new OaError("INVALID_ARGUMENT", "请选择 14 MB 以内的录音");
      const audio = Buffer.from(b.audio, "base64");
      if (!audio.length || audio.length > 14_000_000 || (b.format !== "m4a" && b.format !== "wav" && b.format !== "ogg"))
        throw new OaError("INVALID_ARGUMENT", "仅支持 14 MB 以内的 M4A、WAV 和 OGG");
      const dir = await mkdtemp(path.join(os.tmpdir(), "oa-local-asr-"));
      const abort = new AbortController();
      const onClose = () => abort.abort();
      res.once("close", onClose);
      try {
        const file = path.join(dir, "recording." + b.format);
        await writeFile(file, audio, { mode: 0o600 });
        const result = await this.app.audio.worker.transcribe(file, abort.signal);
        const text = result.segments.map((segment) => segment.text.trim()).filter(Boolean).join("\n");
        if (!text) throw new OaError("AUDIO_INVALID", "没有识别到可转写的语音");
        if (!abort.signal.aborted) {
          const now = Date.now();
          for (const [id, pending] of this.pendingTranscripts) {
            if (pending.expires < now) this.pendingTranscripts.delete(id);
          }
          while (this.pendingTranscripts.size >= 20)
            this.pendingTranscripts.delete(this.pendingTranscripts.keys().next().value!);
          const saveId = randomUUID();
          const title = typeof b.name === "string"
            ? b.name.split(/[\\/]/).pop()?.trim().slice(0, 200) : undefined;
          this.pendingTranscripts.set(saveId, {
            user, title: title || "本地录音逐字稿", result,
            audioHash: createHash("sha256").update(audio).digest("hex"),
            expires: now + 30 * 60_000,
          });
          return this.json(res, 200, { text, duration_s: result.durationS, save_id: saveId });
        }
      } finally {
        res.off("close", onClose);
        await rm(dir, { recursive: true, force: true });
      }
      return;
    }
    if (p === "/api/assistant/audio/gemini") {
      if (this.app.config.security.processing_mode !== "non_sensitive")
        throw new OaError("POLICY_DENIED", "仅非涉密模式可使用 Gemini 转写");
      const abort = new AbortController();
      const onClose = () => abort.abort();
      res.once("close", onClose);
      try {
        const ffmpeg = path.join(path.dirname(this.app.config.audio.ffprobe), "ffmpeg");
        const result = await transcribeGemini(b.audio, b.format, ffmpeg, b.startSegment, abort.signal);
        if (!abort.signal.aborted) return this.json(res, 200, result);
      } finally {
        res.off("close", onClose);
      }
      return;
    }
    if (p === "/api/tasks/google/setup")
      return this.json(res, 200, await this.googleTasksSetup.startTasks());
    if (p === "/api/assistant/google/setup")
      return this.json(res, 200, await this.googleSetup.start(b.client));
    if(p === "/api/assistant/devices/permit") {
      if(kind !== "local-native" && kind !== "local-web") throw new OaError("POLICY_DENIED","设备授权只能在本机完成");
      if(typeof b.allowed !== "boolean") throw new OaError("INVALID_ARGUMENT","授权值无效");
      this.app.store.db.prepare("UPDATE devices SET restricted_access=? WHERE device_id=? AND revoked_at IS NULL").run(b.allowed?1:0,String(b.device_id));
      this.app.store.audit("device_restricted_access",{device_id:String(b.device_id),allowed:b.allowed,user});
      return this.json(res,200,{ok:true});
    }
    if(p === "/api/assistant/classify") {
      if(kind !== "local-native" && kind !== "local-web") throw new OaError("POLICY_DENIED","分级仅能在本机设置");
      const id=String(b.source_id ?? ""),level=String(b.data_class ?? "");
      if(!["restricted","internal","public"].includes(level)) throw new OaError("INVALID_ARGUMENT","级别无效");
      const old=this.app.store.db.prepare("SELECT * FROM content_sources WHERE source_id=?").get(id);
      const latest=this.app.store.db.prepare("SELECT version_id FROM content_versions WHERE source_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(id);
      if(!latest || latest.version_id !== b.version_id) throw new OaError("DOCUMENT_CHANGED","请刷新并核对当前内容版本再分级");
      if(old?.kind === "oa" && level === "public") throw new OaError("POLICY_DENIED","OA 原件含内部流转信息，请审核独立发布副本");
      if(!old || old.data_class === "restricted" && level !== "restricted") throw new OaError("POLICY_DENIED","涉密原件不可直接降级");
      this.app.store.db.prepare("UPDATE content_sources SET data_class=? WHERE source_id=?").run(level,id);
      this.app.store.db.prepare("UPDATE content_versions SET data_class=? WHERE version_id=(SELECT version_id FROM content_versions WHERE source_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1)").run(level,id);
      this.app.store.audit("content_classified",{source_id:id,level,user});
      if(level === "public" && this.app.releases && this.app.config.security.public_sources.includes(`${old.namespace}:${old.external_id}`)) {
        const v=this.app.store.db.prepare("SELECT version_id FROM content_versions WHERE source_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(id);
        if(v)this.app.releases.autoPublish(String(v.version_id),{principalId:user,kind:"trusted-user",capabilities:["internal:read"]});
      }
      return this.json(res,200,{ok:true});
    }
    if(p.startsWith("/api/assistant/")) return this.json(res,200,await assistantRequest(this.app,"POST",p.replace("/api/","/"),b,user));
    // Mac 壳：原生代码在 Touch ID 通过后调用；内嵌网页不能直接批准
    if (p === "/api/local/approve") {
      if (kind !== "local-native") throw new OaError("CONFIRMATION_REQUIRED", "仅限 Mac 客户端在 Touch ID 验证后调用");
      const ids = Array.isArray(b["card_ids"]) ? (b["card_ids"] as unknown[]).map(String) : [];
      return this.json(res, 200, await this.wb.approve(ids, user, "local:touchid"));
    }
    if (p === "/api/approve" && kind === "local-web") throw new OaError("CONFIRMATION_REQUIRED", "Mac 客户端中请用 Touch ID 批准");
    if (p === "/api/batches") {
      const limit = Number(b["limit"] ?? 10);
      const skip = Array.isArray(b["skip"]) ? (b["skip"] as unknown[]).map(String).filter((x) => /^\d{4,12}$/.test(x)) : [];
      return this.json(res, 200, { batch_id: await this.wb.startBatch(user, limit, skip) });
    }
    if (p === "/api/devices/test-push") {
      if (!this.notifier?.enabled()) throw new OaError("CONFIG_INVALID", "推送未启用：请在配置中填写 push.enabled、key_id、team_id、topic");
      return this.json(res, 200, await this.notifier.broadcast({ title: "推送测试", body: "公文批阅工作台的推送已接通。", data: { kind: "test" } }));
    }
    if (p === "/api/devices/pairing") {
      const r = this.wb.devices.createPairing(user);
      // 二维码内容：服务地址 + 配对码（App 扫码后登记）
      const payload = JSON.stringify({ v: 1, url: this.publicOrigin(), code: r.code });
      const svg = await QRCode.toString(payload, { type: "svg", errorCorrectionLevel: "M", margin: 2, width: 240 });
      return this.json(res, 200, { expires_at: r.expires_at, payload, svg });
    }
    let m = /^\/api\/devices\/([\w-]+)\/revoke$/.exec(p);
    if (m) {
      this.wb.devices.revoke(m[1]!, user);
      return this.json(res, 200, { ok: true });
    }
    m = /^\/api\/batches\/([\w-]+)\/cancel$/.exec(p);
    if (m) {
      this.wb.cancelBatch(m[1]!, user);
      return this.json(res, 200, { ok: true });
    }
    m = /^\/api\/batches\/([\w-]+)\/retry$/.exec(p);
    if (m) return this.json(res, 200, { count: await this.wb.retryFailed(m[1]!, user) });
    m = /^\/api\/cards\/([\w-]+)\/opinion$/.exec(p);
    if (m) return this.json(res, 200, this.wb.updateOpinion(m[1]!, String(b["opinion"] ?? ""), user));
    m = /^\/api\/cards\/([\w-]+)\/ask$/.exec(p);
    if (m) return this.json(res, 200, await this.wb.ask(m[1]!, String(b["question"] ?? ""), user));
    m = /^\/api\/cards\/([\w-]+)\/recheck$/.exec(p);
    if (m) return this.json(res, 200, await this.wb.recheck(m[1]!, user));
    m = /^\/api\/cards\/([\w-]+)\/archive$/.exec(p);
    if (m) return this.json(res, 200, this.wb.updateArchive(m[1]!, b["archive"], b["excluded"] === true, user));
    m = /^\/api\/cards\/([\w-]+)\/commit$/.exec(p);
    if (m) return this.json(res, 200, this.wb.commitArchive(m[1]!, user));
    m = /^\/api\/tasks\/([\w-]+)$/.exec(p);
    if (m && this.app.googleTasks.listId)
      return this.json(res, 200, await this.app.googleTasks.update(m[1]!, b));
    if (m)
      return this.json(
        res,
        200,
        this.app.memory.updateTask(
          m[1]!,
          {
            ...(typeof b["status"] === "string" ? { status: b["status"] as never } : {}),
            ...(b["deadline"] === null || typeof b["deadline"] === "string" ? { deadline: (b["deadline"] as string | null) || null } : {}),
            ...(typeof b["progress"] === "string" ? { progress: b["progress"] as string } : {}),
            ...(typeof b["item"] === "string" ? { item: b["item"] as string } : {}),
            ...(Array.isArray(b["units"]) ? { units: (b["units"] as unknown[]).map(String) } : {}),
          },
          user,
        ),
      );
    m = /^\/api\/kb\/([\w-]+)\/status$/.exec(p);
    if (m) return this.json(res, 200, this.app.memory.setDocStatus(m[1]!, String(b["status"]) as never, user));
    m = /^\/api\/kb\/([\w-]+)\/refill$/.exec(p);
    if (m) {
      await this.app.memory.fillText(m[1]!);
      return this.json(res, 200, this.app.memory.doc(m[1]!));
    }
    if (p === "/api/weekly/summary") return this.json(res, 200, await this.wb.weeklySummary(weekStart(typeof b["week"] === "string" ? (b["week"] as string) : undefined), user));
    if (p === "/api/style/summarize") return this.json(res, 200, await this.wb.summarizeStyle(user));
    if (p === "/api/kb/ask") return this.json(res, 200, await this.wb.askKnowledge(String(b["question"] ?? ""), user));
    if (p === "/api/settings") return this.json(res, 200, this.settings.update(b, user));
    if (p === "/api/settings/key") return this.json(res, 200, this.settings.setKey(String(b["env"] ?? ""), String(b["key"] ?? ""), user));
    if (p === "/api/settings/test") return this.json(res, 200, await this.settings.test());
    if (p === "/api/approve") {
      const ids = Array.isArray(b["card_ids"]) ? (b["card_ids"] as unknown[]).map(String) : [];
      return this.json(res, 200, await this.wb.approve(ids, user));
    }
    // 登录：用户在网页上逐步操作；动态密码只经网页→服务→OA
    if (p.startsWith("/api/login/")) {
      if (this.loginBusy) throw new OaError("LOCK_BUSY", "登录操作进行中，请稍候");
      this.loginBusy = true;
      try {
        const step = p.slice("/api/login/".length);
        if (step === "start") {
          this.app.store.audit("web_login_start", { user });
          this.login = await this.app.login.start();
        } else if (step === "sendotp") {
          if (this.login?.state !== "otp_required") throw new OaError("INVALID_ARGUMENT", "当前不需要动态密码");
          this.login = await this.app.login.sendOtp();
        } else if (step === "otp") {
          if (this.login?.state !== "otp_required") throw new OaError("INVALID_ARGUMENT", "当前不需要动态密码");
          this.login = await this.app.login.submitOtp(String(b["otp"] ?? "").trim());
        } else if (step === "cancel") {
          await this.app.login.cancel();
          this.login = { state: "failed", message: "已取消" };
        } else throw new OaError("INVALID_ARGUMENT", "未知登录步骤");
        log.info("web login step", { user, state: this.login.state });
        if (this.login.state === "logged_in") this.loginNeeded = false;
        this.broadcast({ type: "login", state: this.login.state });
        return this.json(res, 200, { login: this.login });
      } finally {
        this.loginBusy = false;
      }
    }
    return this.json(res, 404, { error: { code: "INVALID_ARGUMENT", message: "未找到" } });
  }
}
