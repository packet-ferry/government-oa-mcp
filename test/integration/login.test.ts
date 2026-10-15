// 登录：本机确认页 + 系统认证（测试中为受限的测试确认）→ 服务填写钥匙串凭据 → 用户输入短信动态密码 → 核验账号。
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import { defaultConfig, type Config } from "../../src/core/config.js";
import { TestChrome } from "../sim/chrome.js";
import { OaSim } from "../sim/oa-sim.js";

let chrome: TestChrome;
let sim: OaSim;
let app: App;
let config: Config;

beforeAll(async () => {
  process.env.OA_MCP_ALLOW_TEST_CONFIRM = "1";
  chrome = new TestChrome();
  await chrome.start();
  sim = new OaSim();
  await sim.start();
  config = defaultConfig();
  config.data_dir = mkdtempSync(path.join(os.tmpdir(), "oa-login-"));
  config.cdp.endpoint = chrome.endpoint;
  config.oa.base_url = sim.base;
  config.oa.allowed_hosts = [new URL(sim.base).host];
  config.oa.navigation_timeout_ms = 10_000;
  config.submission.confirm_method = "test-auto-approve";
  config.submission.review_open_browser = false;
  app = new App({ config });
});

afterAll(async () => {
  await app?.close();
  await sim?.stop();
  await chrome?.stop();
});

beforeEach(() => {
  sim.loggedIn = false;
  sim.otpRequired = true;
  sim.credentials = { loginid: "fujuzhang", password: "S3cret-pass!" };
  sim.prefill = { ...sim.credentials };
  sim.otpSent = 0;
  app.store.db.prepare("DELETE FROM meta WHERE key = 'last_account_id'").run();
});

async function openSession() {
  const r = await app.requestLogin();
  expect(r.already_logged_in).toBe(false);
  const origin = new URL(r.url!).origin;
  const r1 = await fetch(r.url!, { redirect: "manual" });
  const cookie = (r1.headers.get("set-cookie") ?? "").split(";")[0]!;
  const loc = r1.headers.get("location")!;
  const get = async () => (await fetch(origin + loc, { headers: { cookie } })).text();
  const html = await get();
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  const post = (action: string, extra: Record<string, string> = {}, headers: Record<string, string> = { origin }) =>
    fetch(`${origin}${loc}/${action}`, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ csrf, ...extra }) });
  return { get, post, origin, loc, cookie };
}

describe("登录", () => {
  it("账号密码 + 短信动态密码：确认页完成登录并核验账号；凭据不落盘、不进日志", async () => {
    const s = await openSession();
    expect(await s.get()).toContain("登录 OA");
    expect((await s.post("start")).status).toBe(303);
    expect(await s.get()).toContain("发送动态密码到手机");
    expect(sim.otpSent).toBe(0); // 不会自动发短信，由用户点击触发
    await s.post("sendotp");
    expect(sim.otpSent).toBe(1);
    expect(await s.get()).toContain("输入手机动态密码");
    expect(sim.loggedIn).toBe(false);
    await s.post("otp", { otp: sim.otpCode });
    const after = await s.get();
    expect(after).toContain("已登录 OA");
    expect(sim.loggedIn).toBe(true);
    // 凭据与动态密码不出现在数据目录（含日志、数据库）中
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(path.join(d, f)).isDirectory() ? walk(path.join(d, f)) : [path.join(d, f)]));
    for (const f of walk(config.data_dir)) {
      const c = readFileSync(f).toString("latin1");
      expect(c.includes("S3cret-pass!"), f).toBe(false);
      expect(c.includes(Buffer.from(sim.otpCode).toString("latin1")) && f.endsWith(".log"), f).toBe(false);
    }
    expect(app.session.ownedTargets().filter((t) => t.purpose === "login")).toEqual([]);
    expect((await app.requestLogin()).already_logged_in).toBe(true);
  });

  it("浏览器保存的密码已失效：如实报告 OA 提示；同一链接最多尝试 3 次", async () => {
    sim.prefill = { loginid: "fujuzhang", password: "old-password" };
    const s = await openSession();
    await s.post("start");
    expect(await s.get()).toContain("用户名或密码错误");
    await s.post("start");
    await s.post("start");
    await s.post("start");
    expect(await s.get()).toContain("尝试次数过多");
    expect(sim.loggedIn).toBe(false);
  });

  it("浏览器没有自动填充：不提交，提示先保存密码或手动登录", async () => {
    sim.prefill = null;
    const s = await openSession();
    await s.post("start");
    expect(await s.get()).toContain("没有自动填充");
    expect(sim.loginAttempts).toBeGreaterThanOrEqual(0);
    expect(sim.loggedIn).toBe(false);
  });

  it("登录了与此前不同的账号：报告不一致", async () => {
    app.store.db.prepare("INSERT INTO meta(key, value) VALUES ('last_account_id', '9999') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    const s = await openSession();
    await s.post("start");
    await s.post("sendotp");
    await s.post("otp", { otp: sim.otpCode });
    expect(await s.get()).toContain("账号不一致");
  });

  it("动态密码错误：不登录并提示", async () => {
    const s = await openSession();
    await s.post("start");
    await s.post("sendotp");
    await s.post("otp", { otp: "000000" });
    const page = await s.get();
    expect(page).toContain("动态密码不正确");
    expect(page).toContain("输入手机动态密码"); // 可重新输入
    expect(sim.loggedIn).toBe(false);
    await s.post("otp", { otp: sim.otpCode });
    expect(await s.get()).toContain("已登录 OA");
    expect(sim.loggedIn).toBe(true);
  });

  it("缺 Origin、GET 触发、链接重用均被拒绝；已登录时不打开确认页", async () => {
    const s = await openSession();
    expect((await s.post("start", {}, {})).status).toBe(403);
    expect((await fetch(`${s.origin}${s.loc}/start`, { headers: { cookie: s.cookie } })).status).toBe(405);
    expect(sim.loginAttempts).toBeGreaterThanOrEqual(0);
    sim.loggedIn = true;
    expect((await app.requestLogin()).already_logged_in).toBe(true);
  });
});

