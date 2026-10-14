// 分层健康检查与跨进程租约验收。
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rawHealth } from "../../src/browser/health.js";
import { defaultConfig, type Config } from "../../src/core/config.js";
import { Store } from "../../src/store/db.js";
import { BrowserLease } from "../../src/store/lease.js";
import { TestChrome, freePort } from "../sim/chrome.js";
import { OaSim } from "../sim/oa-sim.js";

let chrome: TestChrome;
let sim: OaSim;

function cfg(dataDir: string): Config {
  const c = defaultConfig();
  c.data_dir = dataDir;
  c.cdp.endpoint = chrome.endpoint;
  c.cdp.rpc_timeout_ms = 2_000;
  c.oa.base_url = sim.base;
  c.oa.allowed_hosts = [new URL(sim.base).host];
  c.oa.navigation_timeout_ms = 10_000;
  c.lease.wait_ms = 1_500;
  return c;
}

beforeAll(async () => {
  chrome = new TestChrome();
  await chrome.start();
  sim = new OaSim();
  await sim.start();
});

afterAll(async () => {
  await sim.stop();
  await chrome.stop();
});

describe("分层健康检查", () => {
  it("端口无人监听 → network 层 CDP_UNREACHABLE", async () => {
    const c = cfg(mkdtempSync(path.join(os.tmpdir(), "oa-h-")));
    c.cdp.endpoint = `http://127.0.0.1:${await freePort()}`;
    const { report } = await rawHealth(c);
    expect(report.overall).toBe("down");
    expect(report.layers.at(-1)).toMatchObject({ name: "network", ok: false, code: "CDP_UNREACHABLE" });
  });

  it("HTTP 元信息正常但 WebSocket 不响应 → cdp_rpc 层 CDP_RPC_TIMEOUT，且在超时内返回", async () => {
    const fake = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      const port = (fake.address() as AddressInfo).port;
      res.end(JSON.stringify({ Browser: "Fake/1", "Protocol-Version": "1.3", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x` }));
    });
    fake.on("upgrade", () => {
      /* 接受连接但永不完成握手 */
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    const c = cfg(mkdtempSync(path.join(os.tmpdir(), "oa-h-")));
    c.cdp.endpoint = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    const t0 = Date.now();
    const { report } = await rawHealth(c);
    expect(Date.now() - t0).toBeLessThan(6_000);
    expect(report.layers.find((l) => l.name === "cdp_http")?.ok).toBe(true);
    expect(report.layers.at(-1)).toMatchObject({ name: "cdp_rpc", ok: false, code: "CDP_RPC_TIMEOUT" });
    fake.closeAllConnections();
    fake.close();
  });

  it("渲染进程卡死 → page_rpc 层 PAGE_UNRESPONSIVE；登录页 → LOGIN_REQUIRED", async () => {
    const b = await chromium.connectOverCDP(chrome.endpoint);
    const ctx = b.contexts()[0]!;
    for (const p of ctx.pages()) await p.close();
    const busy = await ctx.newPage();
    await busy.goto(`${sim.base}/wui/index.html`);
    void busy.evaluate("setTimeout(() => { for(;;){} }, 50)").catch(() => undefined);
    await new Promise((r) => setTimeout(r, 300));
    const c = cfg(mkdtempSync(path.join(os.tmpdir(), "oa-h-")));
    const t0 = Date.now();
    const { report } = await rawHealth(c);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(report.layers.at(-1)).toMatchObject({ name: "page_rpc", ok: false, code: "PAGE_UNRESPONSIVE" });
    // 关闭卡死页（浏览器级命令）
    const cdp = await b.newBrowserCDPSession();
    const { targetInfos } = (await cdp.send("Target.getTargets")) as { targetInfos: { targetId: string; type: string }[] };
    for (const t of targetInfos.filter((x) => x.type === "page")) await cdp.send("Target.closeTarget", { targetId: t.targetId }).catch(() => undefined);
    // 登录页
    sim.loggedIn = false;
    const login = await ctx.newPage();
    await login.goto(`${sim.base}/wui/index.html`);
    const r2 = await rawHealth(c);
    expect(r2.report.layers.at(-1)).toMatchObject({ name: "login", ok: false, code: "LOGIN_REQUIRED" });
    sim.loggedIn = true;
    await login.goto(`${sim.base}/wui/index.html`);
    const r3 = await rawHealth(c);
    expect(r3.report.overall).toBe("ok");
    await login.close();
    await b.close();
  });
});

function runChild(configPath: string, mode: string, arg: string): Promise<{ out: string; code: number | null; proc: ReturnType<typeof spawn> }> {
  const child = path.join(import.meta.dirname, "child-reader.js");
  const proc = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", child, configPath, mode, arg], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  proc.stdout!.on("data", (d) => (out += d.toString()));
  proc.stderr!.on("data", (d) => (err += d.toString()));
  return new Promise((resolve) => proc.once("exit", (code) => resolve({ out: out || JSON.stringify({ stderr: err.slice(-1500) }), code, proc })));
}

describe("跨进程", () => {
  it("两个服务进程同时读取不同公文：不串页，结果各自正确", async () => {
    sim.add({ requestid: "27000001", title: "并发A", sender: "单位甲", docNumber: "1", receivedAt: "2026-10-01 09:00", node: "批示", proposed: "", attachments: [], actionable: true, logs: [] });
    sim.add({ requestid: "27000002", title: "并发B", sender: "单位乙", docNumber: "2", receivedAt: "2026-10-02 09:00", node: "批示", proposed: "", attachments: [], actionable: true, logs: [] });
    const dir = mkdtempSync(path.join(os.tmpdir(), "oa-x-"));
    const c = cfg(dir);
    c.lease.wait_ms = 30_000;
    const cp = path.join(dir, "config.json");
    writeFileSync(cp, JSON.stringify(c));
    const [a, b] = await Promise.all([runChild(cp, "read", "27000001"), runChild(cp, "read", "27000002")]);
    const ra = JSON.parse(a.out.trim().split("\n").pop()!);
    const rb = JSON.parse(b.out.trim().split("\n").pop()!);
    expect(ra).toMatchObject({ request_id: "27000001", sender: "单位甲" });
    expect(rb).toMatchObject({ request_id: "27000002", sender: "单位乙" });
    expect(ra.pid).not.toBe(rb.pid);
  });

  it("另一进程持有租约时返回 LOCK_BUSY（有界等待）；持有者进程被杀后立即可接管", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oa-l-"));
    const c = cfg(dir);
    const cp = path.join(dir, "config.json");
    writeFileSync(cp, JSON.stringify(c));
    const childPath = path.join(import.meta.dirname, "child-reader.js");
    const holder = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", childPath, cp, "hold", "60000"], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise<void>((r) => holder.stdout!.on("data", (d) => d.toString().includes("held") && r()));
    const store = new Store(dir);
    const lease = new BrowserLease(store, 15_000, 1_000);
    const t0 = Date.now();
    await expect(lease.run("probe", async () => "x")).rejects.toMatchObject({ code: "LOCK_BUSY" });
    expect(Date.now() - t0).toBeLessThan(3_000);
    holder.kill("SIGKILL");
    await new Promise((r) => holder.once("exit", r));
    await expect(lease.run("probe", async () => "ok")).resolves.toBe("ok");
    store.close();
  });
});
