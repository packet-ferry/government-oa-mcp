// OA 登录：仅在用户于本机确认页点击并通过 Touch ID/系统密码后执行。账号密码由虚拟机 Chrome 已保存的密码自动填充
// （服务不读取、不保存密码内容，只检查是否已填充）；手机动态密码由用户在本机确认页输入后由服务填入。
// 智能体拿不到任何凭据；日志不记录凭据与动态密码。
// 2026-10-14 现场：登录页 /wui/index.html#/ ，“账号登录”页签：#loginid、#userpassword，按钮“登 录”；页面在提交前用 RSA 加密密码；
//   图形验证码未开启；登录后需要短信动态密码（第二步页面结构待现场校准，先按通用规则识别）。
import type { Page } from "playwright-core";
import type { BrowserSession } from "../browser/session.js";
import type { Config } from "../core/config.js";
import { OaError, withTimeout } from "../core/errors.js";
import { log } from "../core/log.js";
import type { Store } from "../store/db.js";
import type { BrowserLease } from "../store/lease.js";
import { LOGIN_PROBE_JS, classifyLogin, portalUrl, type LoginProbe } from "./profile.js";

export type LoginState = "logged_in" | "otp_required" | "failed";

/** “获取动态密码”按钮（现场校准） */
const SEND_OTP_SELECTOR = "span.e9login-form-dynamic-text";

export interface LoginStep {
  state: LoginState;
  message: string;
  /** 动态密码是否已请求发送（由用户在确认页点击触发） */
  otp_sent?: boolean;
  account?: { id: string; loginid: string | null; name: string | null };
}

/** 只读检查登录框是否已有内容（浏览器自动填充或 OA“记住密码”）；不读取密码内容。 */
const FILLED_PROBE_JS = `(() => {
  const id = document.querySelector('#loginid'), pw = document.querySelector('#userpassword');
  const auto = (e) => { try { return e.matches(':autofill') || e.matches(':-webkit-autofill'); } catch (x) { return false; } };
  return { id_filled: !!id && (id.value.length > 0 || auto(id)), pw_filled: !!pw && (pw.value.length > 0 || auto(pw)) };
})()`;

/** 动态密码输入框识别（通用规则，待现场校准）：可见的文本/数字/密码输入框，排除登录名与密码框，附近文字含“动态/验证码/短信/口令”。 */
const OTP_PROBE_JS = `(() => {
  const vis = (e) => e.offsetParent !== null && e.getBoundingClientRect().height > 0;
  // 2026-10-15 现场校准：泛微 E9 登录表单在提交账号密码后出现 #dynamicPassword 与“获取动态密码”（span.e9login-form-dynamic-text）
  const dyn = document.querySelector('#dynamicPassword');
  if (dyn && vis(dyn)) return { found: true, selector: '#dynamicPassword' };
  const near = (e) => { let n = e, t = ''; for (let i = 0; i < 4 && n; i++) { t += ' ' + (n.innerText || '') + ' ' + (e.placeholder || ''); n = n.parentElement; } return t; };
  for (const e of document.querySelectorAll('input')) {
    if (!vis(e) || ['loginid', 'userpassword'].includes(e.id) || ['loginid', 'userpassword'].includes(e.name)) continue;
    if (!['text', 'tel', 'number', 'password', ''].includes(e.type)) continue;
    if (/动态|验证码|短信|口令|校验码/.test(near(e))) {
      if (!e.id) e.setAttribute('data-oa-otp', '1');
      return { found: true, selector: e.id ? '#' + CSS.escape(e.id) : 'input[data-oa-otp="1"]' };
    }
  }
  return { found: false };
})()`;

/** 登录失败提示（页面上可见的错误文字，脱敏截断） */
const ERROR_PROBE_JS = `(() => {
  const t = [...document.querySelectorAll('.ant-message, .ant-notification, .wea-error, [class*=error], [class*=Error], .ant-modal')]
    .filter(e => e.offsetParent !== null).map(e => (e.innerText || '').trim()).filter(Boolean).join(' ');
  return /错误|不正确|失败|锁定|不存在|过期|有误/.test(t) ? t.slice(0, 120) : null;
})()`;

export class LoginService {
  private page: Page | undefined;
  private targetId: string | undefined;
  private otpSelector: string | undefined;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly session: BrowserSession,
    private readonly lease: BrowserLease,
  ) {}

  /** 之前在 OA 页面上核验过的账号 ID（用于登录后核对是否登录了同一账号） */
  private lastAccountId(): string | null {
    const r = this.store.db.prepare("SELECT value FROM meta WHERE key = 'last_account_id'").get() as { value: string } | undefined;
    return r?.value ?? null;
  }

  rememberAccount(id: string): void {
    this.store.db.prepare("INSERT INTO meta(key, value) VALUES ('last_account_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(id);
  }

  private async probe(page: Page): Promise<LoginProbe> {
    return withTimeout(page.evaluate(LOGIN_PROBE_JS) as Promise<LoginProbe>, this.config.cdp.rpc_timeout_ms, () => new OaError("PAGE_UNRESPONSIVE", "登录页无响应"));
  }

  /** 已登录时返回账号；用 /api/ecode/sync 的当前用户核对 */
  private async loggedInAccount(page: Page): Promise<LoginStep["account"] | null> {
    // 明确是登录页才判未登录；其余情况（含页面尚空）以 OA 用户接口为准
    const st = await this.probe(page).catch(() => null);
    if (!st || classifyLogin(st, this.config) === "login_required") return null;
    const u = (await withTimeout(page
      .evaluate(() =>
        fetch("/api/ecode/sync", { credentials: "include" })
          .then((r) => r.json())
          .then((d) => {
            const x = d && d._data && d._data._user;
            return x && x.id ? { id: String(x.id), loginid: x.loginId ?? null, name: x.lastName ?? null } : null;
          })
          .catch(() => null),
      ), 5_000, () => new OaError("PAGE_UNRESPONSIVE", "账号查询超时"))
      .catch(() => null)) as LoginStep["account"] | null;
    return u;
  }

  private async closePage(): Promise<void> {
    // 关闭有界：页面刚跳转时 close 可能挂起
    if (this.page) await withTimeout(this.page.close({ runBeforeUnload: false }), 5_000, () => new OaError("PAGE_UNRESPONSIVE", "关闭登录页超时")).catch(() => undefined);
    if (this.targetId) this.store.db.prepare("DELETE FROM owned_pages WHERE target_id = ?").run(this.targetId);
    this.page = undefined;
    this.targetId = undefined;
    this.otpSelector = undefined;
  }

  /** 等待登录结果：已登录 / 需要动态密码 / 出错。 */
  private async awaitOutcome(page: Page, timeoutMs: number, afterOtp = false, staleError: string | null = null): Promise<LoginStep> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const err = (await page.evaluate(ERROR_PROBE_JS).catch(() => null)) as string | null;
      // 只认新出现的错误提示（上一次的提示可能仍留在页面上）
      if (err && err !== staleError) {
        // 动态密码错误：保留输入框，允许用户重新输入
        if (afterOtp && this.otpSelector) return { state: "otp_required", message: `OA 提示：${err}，请重新输入动态密码`, otp_sent: true };
        return { state: "failed", message: `OA 提示：${err}` };
      }
      const otp = (await page.evaluate(OTP_PROBE_JS).catch(() => ({ found: false }))) as { found: boolean; selector?: string };
      // 提交动态密码后输入框在页面跳转前仍可见：不能据此判为“又要动态密码”，继续等待结果
      if (otp.found && !afterOtp) {
        this.otpSelector = otp.selector;
        return { state: "otp_required", message: "OA 已要求输入手机动态密码" };
      }
      const acc = await this.loggedInAccount(page);
      if (acc) {
        const prev = this.lastAccountId();
        if (prev && prev !== acc.id) {
          return { state: "failed", message: "已登录，但登录的账号与此前使用的账号不一致；在核对之前服务不会继续提交任何意见", account: acc };
        }
        this.rememberAccount(acc.id);
        return { state: "logged_in", message: "已登录", account: acc };
      }
      await page.waitForTimeout(500);
    }
    return { state: "failed", message: "等待登录结果超时（页面结构可能需要校准），请在虚拟机 Chrome 中查看" };
  }

  /** 第一步：填入登录名和密码并提交。已登录则直接返回。 */
  async start(): Promise<LoginStep> {
    return this.lease.run("login:start", async () => {
      await this.closePage();
      // 关闭以前流程遗留的登录页（只关本服务登记、且创建进程已不存在或就是本进程的）
      await this.session.closeOwned({ purpose: "login" }).catch(() => undefined);
      const { page, targetId } = await this.session.newOwnedPage("login", null);
      this.page = page;
      this.targetId = targetId;
      await page.goto(portalUrl(this.config), { waitUntil: "domcontentloaded", timeout: this.config.oa.navigation_timeout_ms });
      // 等待登录表单或已登录状态
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if ((await page.locator("#loginid").count()) > 0) break;
        const acc = await this.loggedInAccount(page);
        if (acc) {
          await this.closePage();
          return { state: "logged_in", message: "OA 已处于登录状态，无需登录", account: acc };
        }
        await page.waitForTimeout(400);
      }
      if ((await page.locator("#loginid").count()) === 0) {
        await this.closePage();
        return { state: "failed", message: "没有找到登录表单" };
      }
      const tab = page.getByText("账号登录", { exact: true });
      if (await tab.count()) await tab.first().click({ timeout: 3_000 }).catch(() => undefined);
      // 等待浏览器自动填充（Chrome 已保存的密码）；只检查是否已填充，不读取内容
      let filled = { id_filled: false, pw_filled: false };
      const fillDeadline = Date.now() + 6_000;
      while (Date.now() < fillDeadline) {
        filled = (await page.evaluate(FILLED_PROBE_JS).catch(() => filled)) as typeof filled;
        if (filled.id_filled && filled.pw_filled) break;
        await page.waitForTimeout(300);
      }
      if (!filled.id_filled || !filled.pw_filled) {
        await this.closePage();
        return { state: "failed", message: "浏览器没有自动填充登录名或密码（请先在虚拟机 Chrome 中登录一次并让 Chrome 保存密码，或手动登录）" };
      }
      const btn = page.getByRole("button", { name: /^登\s*录$/ });
      if ((await btn.count()) !== 1) {
        await this.closePage();
        return { state: "failed", message: "登录按钮不唯一或不存在" };
      }
      await btn.click({ timeout: 5_000 });
      log.info("login submitted");
      const r = await this.awaitOutcome(page, 20_000);
      if (r.state !== "otp_required") await this.closePage();
      return r;
    });
  }

  /** 用户在确认页点击后，点击 OA 的“获取动态密码”，触发短信发送。返回按钮变化后的文字（如倒计时）。 */
  async sendOtp(): Promise<LoginStep> {
    return this.lease.run("login:send-otp", async () => {
      const page = this.page;
      if (!page || page.isClosed() || !this.otpSelector) return { state: "failed", message: "登录流程已失效，请重新开始" };
      const btn = page.locator(SEND_OTP_SELECTOR);
      if ((await btn.count()) !== 1) return { state: "otp_required", message: "没有找到唯一的“获取动态密码”按钮，请在虚拟机 Chrome 中手动点击", otp_sent: false };
      const before = (await btn.innerText().catch(() => "")).trim();
      await btn.click({ timeout: 5_000 });
      log.info("login otp requested");
      await page.waitForTimeout(1_500);
      const err = (await page.evaluate(ERROR_PROBE_JS).catch(() => null)) as string | null;
      if (err) return { state: "otp_required", message: `OA 提示：${err}`, otp_sent: false };
      const after = (await btn.innerText().catch(() => "")).trim();
      return { state: "otp_required", message: after && after !== before ? `已请求发送动态密码（${after}），请查看手机短信` : "已点击“获取动态密码”，请查看手机短信", otp_sent: true };
    });
  }

  /** 第二步：填入用户提供的动态密码并提交。 */
  async submitOtp(code: string): Promise<LoginStep> {
    if (!/^[0-9A-Za-z]{4,10}$/.test(code)) return { state: "otp_required", message: "动态密码格式不正确（4~10 位数字或字母）" };
    return this.lease.run("login:otp", async () => {
      const page = this.page;
      if (!page || page.isClosed() || !this.otpSelector) return { state: "failed", message: "登录流程已失效，请重新开始" };
      const staleError = (await page.evaluate(ERROR_PROBE_JS).catch(() => null)) as string | null;
      await page.locator(this.otpSelector).fill(code, { timeout: 5_000 });
      // 提交：优先回车；若有“确定/登录/验证/提交”按钮则点击
      const btn = page.getByRole("button", { name: /^(确\s*定|登\s*录|验\s*证|提\s*交)$/ });
      const n = await btn.count();
      if (n >= 1) await btn.last().click({ timeout: 5_000 });
      else await page.locator(this.otpSelector).press("Enter");
      log.info("login otp submitted");
      const r = await this.awaitOutcome(page, 20_000, true, staleError);
      if (r.state === "failed" && r.message.startsWith("等待登录结果超时")) r.message = "提交动态密码后未能确认登录结果，请在虚拟机 Chrome 中查看";
      if (r.state !== "otp_required") await this.closePage();
      return r;
    });
  }

  async cancel(): Promise<void> {
    await this.lease.run("login:cancel", () => this.closePage());
  }
}
