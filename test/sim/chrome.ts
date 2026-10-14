// 测试用：启动独立的无头 Chromium（远程调试端口），模拟“已有浏览器 + CDP 连接”的生产形态。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const CANDIDATES = [
  path.join(os.homedir(), "Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

export function chromePath(): string {
  const p = process.env.OA_TEST_CHROME ?? CANDIDATES.find((c) => existsSync(c));
  if (!p) throw new Error("未找到测试用 Chromium，可设置 OA_TEST_CHROME");
  return p;
}

export async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

export class TestChrome {
  proc: ChildProcess | undefined;
  port = 0;
  private profile = "";

  get endpoint(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    this.port = await freePort();
    this.profile = mkdtempSync(path.join(os.tmpdir(), "oa-chrome-"));
    this.proc = spawn(
      chromePath(),
      [
        "--headless=new",
        `--remote-debugging-port=${this.port}`,
        "--remote-debugging-address=127.0.0.1",
        `--user-data-dir=${this.profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--disable-background-networking",
        "about:blank",
      ],
      { stdio: "ignore" },
    );
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${this.endpoint}/json/version`);
        if (r.ok) return;
      } catch {
        /* 等待启动 */
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("测试 Chromium 启动超时");
  }

  async stop(): Promise<void> {
    if (this.proc && this.proc.exitCode === null) {
      this.proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 500));
      if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
    }
    try {
      rmSync(this.profile, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
