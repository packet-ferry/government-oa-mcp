import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PROJECT_ROOT } from "../core/config.js";
import { OaError } from "../core/errors.js";

export class GoogleSetup {
  private child?: ChildProcess;
  private starting = false;
  private authorizationUrl?: string;
  constructor(private dataDir: string, private permission: "drive.file" | "tasks" = "drive.file") {}

  private get credentials() {
    return path.join(this.dataDir, "secrets", this.permission === "tasks" ? "google-tasks-oauth.json" : "google-oauth.json");
  }

  async status() {
    const saved = await readFile(this.credentials, "utf8").then(
      (raw) => Boolean(JSON.parse(raw).refresh_token),
      () => false,
    ).catch(() => false);
    return { authorized: saved, pending: this.starting || !!this.child, url: this.authorizationUrl };
  }

  async startTasks() {
    const saved = await readFile(path.join(this.dataDir, "secrets", "google-oauth.json"), "utf8")
      .then((raw) => JSON.parse(raw), () => null);
    if (!saved) throw new OaError("CLOUD_AUTH_REQUIRED", "请先在工作台配置 Google Docs OAuth 客户端");
    return this.start({ installed: saved });
  }

  async start(input: unknown) {
    if (this.starting || this.child)
      throw new OaError("LOCK_BUSY", "已有授权进行中，请完成后刷新状态");
    this.starting = true;
    try {
      const client = (input as { installed?: Record<string, unknown> } | null)?.installed;
      if (typeof client?.client_id !== "string" || !client.client_id.endsWith(".apps.googleusercontent.com") ||
          typeof client.client_secret !== "string" || !client.client_secret)
        throw new OaError("INVALID_ARGUMENT", "请选择 Google 桌面应用 OAuth JSON");
      const dir = await mkdtemp(path.join(os.tmpdir(), "oa-google-setup-"));
      const file = path.join(dir, "client.json");
      try {
        await writeFile(file, JSON.stringify({ installed: {
          client_id: client.client_id, client_secret: client.client_secret,
        } }), { mode: 0o600 });
        const child = spawn(process.execPath, [
          path.join(PROJECT_ROOT, "scripts", "google-authorize.mjs"), file, this.credentials, this.permission,
        ], {
          env: { ...process.env, OA_GOOGLE_AUTH_URL_STDOUT: "1" },
          stdio: ["ignore", "pipe", "ignore"],
        });
        this.child = child;
        return await new Promise<{ url: string }>((resolve, reject) => {
          const fail = () => reject(new OaError("INTERNAL", "无法启动 Google 授权，请重试"));
          const timer = setTimeout(() => { child.kill(); fail(); }, 5000);
          const finish = () => {
            clearTimeout(timer);
            this.child = undefined;
            this.authorizationUrl = undefined;
            void rm(dir, { recursive: true, force: true }).catch(() => undefined);
            fail();
          };
          child.once("error", finish);
          child.once("close", finish);
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => {
            output += chunk.toString();
            const line = output.split("\n")[0];
            if (!output.includes("\n") || !line?.startsWith("https://accounts.google.com/o/oauth2/v2/auth?")) return;
            clearTimeout(timer);
            this.authorizationUrl = line;
            resolve({ url: line });
            output = "";
          });
        });
      } catch (err) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
    } finally {
      this.starting = false;
    }
  }

  stop() {
    this.child?.kill();
  }
}
