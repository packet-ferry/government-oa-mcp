// 本机审核页：只绑定 127.0.0.1；一次性链接换取 HttpOnly 会话 Cookie；批准只接受 POST + Origin + CSRF；
// 最终授权必须通过 macOS 设备所有者认证（Touch ID/登录密码）。智能体能拿到链接、也能伪造请求头，
// 因此页面勾选本身不被视为人类确认，系统认证才是。
import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Config } from "../core/config.js";
import { OaError } from "../core/errors.js";
import type { Helper } from "../core/helper.js";
import { log } from "../core/log.js";
import type { SubmissionService } from "../submit/service.js";
import type { LoginService, LoginStep } from "../oa/login.js";

interface ReviewSession {
  previewId: string;
  linkKey: string;
  linkUsed: boolean;
  cookie: string | null;
  csrf: string;
  expiresAt: number;
  state: "open" | "approving" | "done";
  submitting?: Promise<unknown>;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export class ReviewServer {
  private server: http.Server | undefined;
  private port = 0;
  private sessions = new Map<string, ReviewSession>();
  private loginSessions = new Map<string, { linkKey: string; linkUsed: boolean; cookie: string | null; csrf: string; expiresAt: number; busy: boolean; last: LoginStep | null; attempts: number }>();
  login: LoginService | undefined;

  constructor(
    private readonly config: Config,
    private readonly submissions: SubmissionService,
    private readonly helper: Helper,
  ) {}

  private origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        log.error("review handler error", { error: e instanceof Error ? e.message : String(e) });
        if (!res.headersSent) this.send(res, 500, "<p>内部错误</p>");
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.port = (this.server.address() as AddressInfo).port;
    log.info("review server listening", { port: this.port });
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = undefined;
  }

  /** 为某个预览开启审核会话，返回一次性链接（打开一次后失效）。 */
  async open(previewId: string): Promise<{ url: string; expires_at: string; opened_in_browser: boolean }> {
    const ops = this.submissions.opsOfPreview(previewId).filter((o) => o.status === "prepared");
    if (ops.length === 0) throw new OaError("INVALID_ARGUMENT", "该预览没有待批准的项（可能已批准、已取消或不存在）");
    await this.start();
    const linkKey = randomBytes(24).toString("base64url");
    const session: ReviewSession = {
      previewId,
      linkKey,
      linkUsed: false,
      cookie: null,
      csrf: randomBytes(24).toString("base64url"),
      expiresAt: Date.now() + 30 * 60_000,
      state: "open",
    };
    this.sessions.set(previewId, session);
    const url = `${this.origin()}/r/${encodeURIComponent(previewId)}?k=${linkKey}`;
    let opened = false;
    if (this.config.submission.review_open_browser && process.platform === "darwin") {
      opened = await new Promise((resolve) => execFile("/usr/bin/open", [url], (err) => resolve(!err)));
    }
    return { url, expires_at: new Date(session.expiresAt).toISOString(), opened_in_browser: opened };
  }

  private send(res: http.ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      "Referrer-Policy": "same-origin",
      ...headers,
    });
    res.end(page(body));
  }

  private cookieOf(req: http.IncomingMessage, name = "oa_review"): string | null {
    const m = new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_-]+)`).exec(req.headers.cookie ?? "");
    return m ? m[1]! : null;
  }

  /** 最近一次登录会话的状态（供调用方轮询，不含任何凭据） */
  loginStatus(): LoginStep | null {
    let latest: LoginStep | null = null;
    for (const s of this.loginSessions.values()) if (s.last) latest = s.last;
    return latest;
  }

  /** 开启一次登录确认会话（一次性链接）。登录本身要等用户在页面上点击并通过系统认证后才执行。 */
  async openLogin(): Promise<{ url: string; expires_at: string; opened_in_browser: boolean }> {
    if (!this.login) throw new OaError("CONFIG_INVALID", "登录功能未启用");
    await this.start();
    const sid = `lg_${randomBytes(8).toString("hex")}`;
    const linkKey = randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + 15 * 60_000;
    this.loginSessions.set(sid, { linkKey, linkUsed: false, cookie: null, csrf: randomBytes(24).toString("base64url"), expiresAt, busy: false, last: null, attempts: 0 });
    const url = `${this.origin()}/l/${sid}?k=${linkKey}`;
    let opened = false;
    if (this.config.submission.review_open_browser && process.platform === "darwin") {
      opened = await new Promise((resolve) => execFile("/usr/bin/open", [url], (err) => resolve(!err)));
    }
    return { url, expires_at: new Date(expiresAt).toISOString(), opened_in_browser: opened };
  }

  private renderLogin(sid: string, s: { csrf: string; last: LoginStep | null; busy: boolean }): string {
    const label: Record<string, string> = { start: "登录 OA", sendotp: "发送动态密码到手机", otp: "提交动态密码", cancel: "取消" };
    const form = (action: string, inner: string, cls = "") => `<form method="post" action="/l/${sid}/${action}"><input type="hidden" name="csrf" value="${esc(s.csrf)}">${inner}<button type="submit" class="${cls}">${label[action]}</button></form>`;
    const last = s.last;
    if (last?.state === "logged_in") return `<h1>已登录 OA</h1><p>${esc(last.message)}${last.account?.name ? `（${esc(last.account.name)}）` : ""}。可以关闭此页，回到智能体继续。</p>`;
    if (last?.state === "otp_required")
      return last.otp_sent
        ? `<h1>输入手机动态密码</h1><p>${esc(last.message)}。请输入手机收到的动态密码：</p>${form("otp", '<p><input name="otp" inputmode="numeric" autocomplete="one-time-code" maxlength="10" required style="font-size:20px;padding:6px;width:10em"></p>')}<p class="meta">没收到？可以重新发送：</p>${form("sendotp", "", "secondary")}${form("cancel", "", "secondary")}`
        : `<h1>需要手机动态密码</h1><p>${esc(last.message)}。点击下方按钮，OA 会向你的手机发送动态密码：</p>${form("sendotp", "")}${form("cancel", "", "secondary")}`;
    const failed = last?.state === "failed" ? `<p class="warn">上次结果：${esc(last.message)}</p>` : "";
    return `<h1>登录 OA</h1>${failed}<p>点击下方按钮后，系统会要求 Touch ID（或登录密码）确认；确认后服务在虚拟机 Chrome 中打开 OA 登录页，由 Chrome 自动填充已保存的账号密码并提交。随后 OA 会向手机发送动态密码，请在本页输入。</p>${form("start", "")}`;
  }

  private async handleLogin(req: http.IncomingMessage, res: http.ServerResponse, sid: string, action: string | undefined, url: URL): Promise<void> {
    const s = this.loginSessions.get(sid);
    if (!s || s.expiresAt < Date.now()) return this.send(res, 410, "<p>登录链接已失效，请让智能体重新调用 request_login。</p>");
    if (req.method === "GET" && !action) {
      const k = url.searchParams.get("k");
      if (k) {
        if (s.linkUsed || !safeEq(k, s.linkKey)) return this.send(res, 403, "<p>一次性链接已使用或无效。</p>");
        s.linkUsed = true;
        s.cookie = randomBytes(24).toString("base64url");
        res.writeHead(303, { Location: `/l/${sid}`, "Set-Cookie": `oa_login=${s.cookie}; HttpOnly; SameSite=Strict; Path=/l/`, "Cache-Control": "no-store" });
        res.end();
        return;
      }
      if (!s.cookie || this.cookieOf(req, "oa_login") !== s.cookie) return this.send(res, 403, "<p>会话无效：请使用智能体给出的一次性链接打开。</p>");
      return this.send(res, 200, this.renderLogin(sid, s));
    }
    if (req.method !== "POST" || !action) return this.send(res, 405, "<p>方法不允许</p>");
    if (req.headers.origin !== this.origin()) return this.send(res, 403, "<p>来源校验失败</p>");
    if (!s.cookie || this.cookieOf(req, "oa_login") !== s.cookie) return this.send(res, 403, "<p>会话无效</p>");
    const form = new URLSearchParams(await readBody(req, 8 * 1024));
    if (!safeEq(form.get("csrf") ?? "", s.csrf)) return this.send(res, 403, "<p>CSRF 校验失败</p>");
    if (s.busy) return this.send(res, 409, "<p>正在处理，请稍候刷新。</p>");
    s.busy = true;
    try {
      if (action === "/cancel") {
        await this.login!.cancel();
        s.last = { state: "failed", message: "已取消" };
      } else if (action === "/start") {
        if (++s.attempts > 3) {
          s.last = { state: "failed", message: "本链接登录尝试次数过多，请让智能体重新调用 request_login" };
        } else {
          const ok = await this.humanConfirm("登录 OA");
          s.last = ok.ok ? await this.login!.start() : { state: "failed", message: `系统认证未通过：${ok.message ?? ""}` };
        }
      } else if (action === "/sendotp") {
        if (s.last?.state !== "otp_required") s.last = { state: "failed", message: "当前不需要动态密码，请重新开始" };
        else s.last = await this.login!.sendOtp();
      } else if (action === "/otp") {
        if (s.last?.state !== "otp_required") s.last = { state: "failed", message: "当前不需要动态密码，请重新开始" };
        else s.last = await this.login!.submitOtp((form.get("otp") ?? "").trim());
      }
    } catch (e) {
      s.last = { state: "failed", message: e instanceof Error ? e.message.slice(0, 160) : String(e) };
    } finally {
      s.busy = false;
    }
    log.info("login step", { state: s.last?.state });
    res.writeHead(303, { Location: `/l/${sid}`, "Cache-Control": "no-store" });
    res.end();
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.headers.host !== `127.0.0.1:${this.port}`) return this.send(res, 400, "<p>Host 不允许</p>");
    const url = new URL(req.url ?? "/", this.origin());
    const lm = /^\/l\/(lg_[0-9a-f]{16})(\/start|\/sendotp|\/otp|\/cancel)?$/.exec(url.pathname);
    if (lm) return this.handleLogin(req, res, lm[1]!, lm[2], url);
    const m = /^\/r\/([^/]+)(\/approve|\/reject|\/status)?$/.exec(url.pathname);
    if (!m) return this.send(res, 404, "<p>未找到</p>");
    const previewId = decodeURIComponent(m[1]!);
    const s = this.sessions.get(previewId);
    if (!s || s.expiresAt < Date.now()) return this.send(res, 410, "<p>审核链接已失效，请让智能体重新调用 request_approval。</p>");

    if (req.method === "GET" && !m[2]) {
      const k = url.searchParams.get("k");
      if (k) {
        if (s.linkUsed || !safeEq(k, s.linkKey)) return this.send(res, 403, "<p>一次性链接已使用或无效。</p>");
        s.linkUsed = true;
        s.cookie = randomBytes(24).toString("base64url");
        res.writeHead(303, { Location: `/r/${encodeURIComponent(previewId)}`, "Set-Cookie": `oa_review=${s.cookie}; HttpOnly; SameSite=Strict; Path=/r/`, "Cache-Control": "no-store" });
        res.end();
        return;
      }
      if (!s.cookie || this.cookieOf(req) !== s.cookie) return this.send(res, 403, "<p>会话无效：请使用智能体给出的一次性链接打开。</p>");
      return this.send(res, 200, this.renderReview(s));
    }

    if (req.method === "GET" && m[2] === "/status") {
      if (!s.cookie || this.cookieOf(req) !== s.cookie) return this.send(res, 403, "<p>会话无效</p>");
      return this.renderStatus(res, s);
    }

    if (req.method === "POST" && (m[2] === "/approve" || m[2] === "/reject")) {
      // 状态改变只接受 POST；校验 Origin、会话 Cookie、CSRF
      if (req.headers.origin !== this.origin()) return this.send(res, 403, "<p>来源校验失败</p>");
      if (!s.cookie || this.cookieOf(req) !== s.cookie) return this.send(res, 403, "<p>会话无效</p>");
      const form = new URLSearchParams(await readBody(req, 64 * 1024));
      if (!safeEq(form.get("csrf") ?? "", s.csrf)) return this.send(res, 403, "<p>CSRF 校验失败</p>");
      if (s.state !== "open") return this.send(res, 409, "<p>该审核已处理。</p>");
      if (m[2] === "/reject") {
        s.state = "done";
        this.submissions.reject(previewId);
        return this.send(res, 200, "<h2>已拒绝</h2><p>本次预览的意见均不会提交。可以关闭此页。</p>");
      }
      const selected = form.getAll("op");
      if (selected.length === 0) return this.send(res, 400, "<p>没有勾选任何公文。</p><p><a href=\"\">返回</a></p>");
      s.state = "approving";
      const confirmed = await this.humanConfirm(`批准提交 ${selected.length} 件公文的审批意见`);
      if (!confirmed.ok) {
        s.state = "open";
        return this.send(res, 403, `<h2>系统认证未通过</h2><p>${esc(confirmed.message ?? "")}</p><p>未授权任何提交。<a href="/r/${encodeURIComponent(previewId)}">返回审核页</a></p>`);
      }
      const result = this.submissions.authorize(previewId, selected, confirmed.method);
      s.state = "done";
      if (this.config.submission.auto_submit_after_approval) {
        // 认证通过即串行提交，不需要再回到智能体下指令；结果页自动刷新
        s.submitting = this.submissions.submit(previewId).catch((e) => log.error("auto submit failed", { error: e instanceof Error ? e.message : String(e) }));
        res.writeHead(303, { Location: `/r/${encodeURIComponent(previewId)}/status`, "Cache-Control": "no-store" });
        res.end();
        return;
      }
      return this.send(
        res,
        200,
        `<h2>已授权 ${result.authorized.length} 件</h2><p>授权有效期至 ${esc(new Date(result.expires_at).toLocaleString("zh-CN"))}，只能使用一次。</p><p>请回到智能体，告诉它“已批准，可以提交”。可以关闭此页。</p>`,
      );
    }
    return this.send(res, 405, "<p>方法不允许</p>");
  }

  private renderStatus(res: http.ServerResponse, s: ReviewSession): void {
    const LABEL: Record<string, string> = { authorized: "等待提交", submitting: "提交中…", succeeded: "✅ 已提交并核验", failed: "❌ 未提交", unknown: "⚠️ 结果待核验", cancelled: "未勾选", expired: "授权已过期", prepared: "待批准" };
    const ops = this.submissions.opsOfPreview(s.previewId).filter((o) => o.status !== "cancelled");
    const running = ops.some((o) => o.status === "authorized" || o.status === "submitting");
    const rows = ops
      .map((o, i) => `<li><b>${i + 1}. ${esc(o.title ?? "（无标题）")}</b><div class="meta">request ID ${esc(o.request_id)}</div><div>${esc(LABEL[o.status] ?? o.status)}${o.status_reason && o.status !== "succeeded" ? `：${esc(o.status_reason)}` : ""}</div></li>`)
      .join("");
    const tail = running
      ? "<p>正在 OA 中串行提交，本页每 3 秒自动刷新。请勿在 OA 中手动操作这些公文。</p>"
      : ops.some((o) => o.status === "unknown")
        ? "<p class=\"warn\">有结果待核验的件：请不要重新提交，让智能体调用 get_submission_status 核验，或到 OA 中人工查看。</p>"
        : "<p>全部处理完毕，可以关闭此页。</p>";
    this.send(res, 200, `<h1>提交结果</h1><ol>${rows}</ol>${tail}`, running ? { Refresh: "3" } : {});
  }

  private async humanConfirm(reason: string): Promise<{ ok: boolean; method: string; message?: string }> {
    if (this.config.submission.confirm_method === "trusted-web") {
      return { ok: true, method: "trusted-web" };
    }
    if (this.config.submission.confirm_method === "test-auto-approve") {
      // 仅供离线测试：必须同时满足测试环境变量与 OA 地址为本机回环，否则拒绝
      const host = new URL(this.config.oa.base_url).hostname;
      if (process.env.OA_MCP_ALLOW_TEST_CONFIRM === "1" && (host === "127.0.0.1" || host === "localhost")) return { ok: true, method: "test-auto-approve" };
      return { ok: false, method: "test-auto-approve", message: "测试确认方式在当前环境被禁止" };
    }
    const r = await this.helper.confirm(reason);
    return r.ok ? { ok: true, method: r.method ?? "system-auth" } : { ok: false, method: "system-auth", message: r.message ?? r.code };
  }

  private renderReview(s: ReviewSession): string {
    const ops = this.submissions.opsOfPreview(s.previewId).filter((o) => o.status === "prepared");
    const rows = ops
      .map(
        (o, i) => `<li><label><input type="checkbox" name="op" value="${esc(o.operation_id)}" checked>
        <b>${i + 1}. ${esc(o.title ?? "（无标题）")}</b></label>
        <div class="meta">request ID ${esc(o.request_id)} · 动作：批准 · 意见 SHA-256 ${esc(o.opinion_sha256.slice(0, 12))} · 版本 ${esc(o.content_version.slice(0, 12))}</div>
        <pre>${esc(o.opinion)}</pre></li>`,
      )
      .join("");
    const confirmHint = this.config.submission.confirm_method === "trusted-web"
      ? "当前为内网可信免密模式：点击“批准所选”后将直接授权并在 OA 中提交，本页显示结果。"
      : "点击“批准所选”后，系统会要求 Touch ID（未录入指纹时为登录密码）；认证通过后立即在 OA 中提交，本页显示结果。";
    return `<h1>批准公文意见</h1>
      <p class="warn">只勾选你确认要提交的公文。${confirmHint}批准后意见原文不可再改；如需修改，请让智能体重新准备预览。</p>
      <form method="post" action="/r/${encodeURIComponent(s.previewId)}/approve">
        <input type="hidden" name="csrf" value="${esc(s.csrf)}"><ol>${rows}</ol>
        <button type="submit">批准所选</button>
      </form>
      <form method="post" action="/r/${encodeURIComponent(s.previewId)}/reject"><input type="hidden" name="csrf" value="${esc(s.csrf)}"><button type="submit" class="secondary">全部拒绝</button></form>`;
  }
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function page(body: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>公文意见审核</title>
<style>
:root{--bg:#fff;--fg:#1d1d1f;--muted:#6e6e73;--line:#d2d2d7;--accent:#0a5bd3;--warn:#8a5300;--card:#f5f5f7}
@media (prefers-color-scheme: dark){:root{--bg:#1c1c1e;--fg:#f2f2f7;--muted:#a1a1a6;--line:#3a3a3c;--accent:#4c8dff;--warn:#ffb340;--card:#2c2c2e}}
body{background:var(--bg);color:var(--fg);font:16px/1.6 -apple-system,"PingFang SC",sans-serif;max-width:820px;margin:0 auto;padding:24px 16px}
h1{font-size:22px}ol{padding-left:0;list-style:none}li{border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin:12px 0;background:var(--card)}
pre{white-space:pre-wrap;word-break:break-word;font:inherit;margin:8px 0 0;padding:8px;border-left:3px solid var(--accent)}
.meta{color:var(--muted);font-size:13px}.warn{color:var(--warn)}
button{font:inherit;padding:8px 18px;border-radius:8px;border:0;background:var(--accent);color:#fff;margin:8px 8px 0 0;cursor:pointer}
button.secondary{background:transparent;color:var(--fg);border:1px solid var(--line)}
</style></head><body>${body}</body></html>`;
}
