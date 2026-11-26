import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import { defaultConfig } from "../../src/core/config.js";
import { WebServer } from "../../src/web/server.js";
import { Workbench } from "../../src/web/workbench.js";

const USER = "tester@example.com";
const cleanup: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  delete process.env.OA_MCP_CONFIG;
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

class FakeDevice {
  req = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  appr = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  id = "";

  static raw(k: KeyObject): string {
    const j = k.export({ format: "jwk" }) as { x: string; y: string };
    return Buffer.concat([Buffer.from([4]), Buffer.from(j.x, "base64url"), Buffer.from(j.y, "base64url")]).toString("base64");
  }

  async register(base: string, localToken: string, name: string): Promise<void> {
    const pr = await fetch(`${base}/api/devices/pairing`, {
      method: "POST",
      headers: { "x-oa-local-token": localToken, "content-type": "application/json" },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    const code = JSON.parse(pr.payload).code as string;
    const reg = await fetch(`${base}/api/v1/devices/register`, {
      method: "POST",
      headers: { "tailscale-user-login": USER, "content-type": "application/json" },
      body: JSON.stringify({
        code,
        name,
        platform: "ios",
        request_key: FakeDevice.raw(this.req.publicKey),
        approval_key: FakeDevice.raw(this.appr.publicKey),
      }),
    }).then((r) => r.json());
    this.id = reg.device_id;
  }

  async call(
    base: string,
    p: string,
    opts: { method?: string; body?: unknown; rawBody?: Buffer; ts?: number; nonce?: string; key?: KeyObject } = {},
  ): Promise<{ status: number; data: any }> {
    const raw =
      opts.rawBody !== undefined
        ? opts.rawBody
        : opts.body !== undefined
          ? Buffer.from(JSON.stringify(opts.body))
          : Buffer.alloc(0);
    const method = opts.method ?? (opts.body !== undefined || opts.rawBody !== undefined ? "POST" : "GET");
    const ts = String(opts.ts ?? Date.now());
    const nonce = opts.nonce ?? randomBytes(16).toString("base64url");
    const msg = [method.toUpperCase(), p, ts, nonce, createHash("sha256").update(raw).digest("hex")].join("\n");
    const sig = cryptoSign("sha256", Buffer.from(msg), { key: opts.key ?? this.req.privateKey, dsaEncoding: "der" }).toString("base64");
    const headers: Record<string, string> = {
      "tailscale-user-login": USER,
      "x-oa-device": this.id,
      "x-oa-timestamp": ts,
      "x-oa-nonce": nonce,
      "x-oa-signature": sig,
    };
    if (method === "POST" || opts.body !== undefined || opts.rawBody !== undefined) {
      headers["content-type"] = "application/json";
    }
    const r = await fetch(base + p, {
      method,
      headers,
      ...(method === "POST" || opts.body !== undefined || opts.rawBody !== undefined ? { body: new Uint8Array(raw) } : {}),
    });
    return { status: r.status, data: await r.json().catch(() => null) };
  }

  signApproval(payload: string): string {
    return cryptoSign("sha256", Buffer.from(payload), { key: this.appr.privateKey, dsaEncoding: "der" }).toString("base64");
  }
}

async function startFixture(opts: { securityEnabled?: boolean; processingMode?: "strict" | "non_sensitive" } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oa-v1-parity-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const cfgPath = path.join(dir, "config.json");
  writeFileSync(cfgPath, "{}\n", { mode: 0o600 });
  process.env.OA_MCP_CONFIG = cfgPath;

  const cfg = defaultConfig();
  cfg.data_dir = dir;
  cfg.web.allowed_logins = [USER];
  cfg.security.enabled = opts.securityEnabled ?? false;
  cfg.security.processing_mode = opts.processingMode ?? "non_sensitive";

  const app = new App({ config: cfg });
  cleanup.push(() => app.close());
  const wb = new Workbench(app);
  const server = new WebServer(app, wb);
  const port = await server.start(0);
  cleanup.push(() => server.stop());
  const base = `http://127.0.0.1:${port}`;
  const localToken = readFileSync(path.join(dir, "secrets", "local-token"), "utf8").trim();
  return { base, dir, cfg, app, wb, localToken };
}

describe("/api/v1/* parity, body limits & trust boundaries", () => {
  it("enforces P-256 auth, nonce replay, clock skew & revocation across all new /api/v1/* routes", async () => {
    const { base, localToken, wb } = await startFixture({ securityEnabled: false });
    const dev = new FakeDevice();
    await dev.register(base, localToken, "Parity iPhone");

    const routes: Array<[string, unknown?]> = [
      ["/api/v1/settings"],
      ["/api/v1/settings/key", { env: "CUSTOM_TEST_KEY", key: "abc" }],
      ["/api/v1/devices"],
      ["/api/v1/devices/pairing", {}],
      ["/api/v1/assistant/audio/local", { audio: "", format: "m4a" }],
      ["/api/v1/assistant/audio/gemini", { audio: "", format: "wav" }],
      ["/api/v1/assistant/google/setup"],
      ["/api/v1/tasks/google/setup"],
    ];

    for (const [p, body] of routes) {
      const noHeaders = await fetch(base + p, {
        method: body ? "POST" : "GET",
        headers: { "tailscale-user-login": USER, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(noHeaders.status).toBe(403);

      const wrongKey = await dev.call(base, p, { ...(body !== undefined ? { body } : {}), key: dev.appr.privateKey });
      expect(wrongKey.status).toBe(403);

      const expired = await dev.call(base, p, { ...(body !== undefined ? { body } : {}), ts: Date.now() - 10 * 60_000 });
      expect(expired.status).toBe(403);
    }

    const replayNonce = randomBytes(16).toString("base64url");
    expect((await dev.call(base, "/api/v1/settings", { nonce: replayNonce })).status).toBe(200);
    expect((await dev.call(base, "/api/v1/settings", { nonce: replayNonce })).status).toBe(403);

    wb.devices.revoke(dev.id, USER);
    expect((await dev.call(base, "/api/v1/settings")).status).toBe(403);
    expect((await dev.call(base, "/api/v1/devices")).status).toBe(403);
  });

  it("enforces security.enabled trust boundaries between unapproved, restricted_access, and trusted_device_ids", async () => {
    const { base, localToken, cfg } = await startFixture({ securityEnabled: true });
    const unapproved = new FakeDevice();
    const restricted = new FakeDevice();
    const trusted = new FakeDevice();
    await unapproved.register(base, localToken, "Unapproved");
    await restricted.register(base, localToken, "Restricted");
    await trusted.register(base, localToken, "Trusted");

    // 授权 restricted_access = true（但不在 trusted_device_ids 中）
    const permit = await fetch(`${base}/api/assistant/devices/permit`, {
      method: "POST",
      headers: { "x-oa-local-token": localToken, "content-type": "application/json" },
      body: JSON.stringify({ device_id: restricted.id, allowed: true }),
    });
    expect(permit.status).toBe(200);

    // 将 trusted 加入 trusted_device_ids
    cfg.security.trusted_device_ids.push(trusted.id);

    // 未授权设备在所有新路由均返回 403 POLICY_DENIED
    expect((await unapproved.call(base, "/api/v1/settings")).status).toBe(403);
    expect((await unapproved.call(base, "/api/v1/devices")).status).toBe(403);
    expect((await unapproved.call(base, "/api/v1/assistant/google/setup")).status).toBe(403);

    // restricted_access 设备允许只读 GET，允许 push/token，拒绝 POST settings* 和 POST devices/*
    expect((await restricted.call(base, "/api/v1/settings")).status).toBe(200);
    expect((await restricted.call(base, "/api/v1/devices")).status).toBe(200);
    expect((await restricted.call(base, "/api/v1/assistant/google/setup")).status).toBe(200);
    expect((await restricted.call(base, "/api/v1/tasks/google/setup")).status).toBe(200);
    expect((await restricted.call(base, "/api/v1/push/token", { body: { token: "ab".repeat(32), env: "development" } })).status).toBe(200);

    for (const [p, body] of [
      ["/api/v1/settings", { context: { role: "绕过测试" } }],
      ["/api/v1/settings/key", { env: "CUSTOM_KEY", key: "secret" }],
      ["/api/v1/settings/test", {}],
      ["/api/v1/devices/pairing", {}],
      [`/api/v1/devices/${unapproved.id}/revoke`, {}],
      ["/api/v1/devices/test-push", {}],
    ] as const) {
      const res = await restricted.call(base, p, { body });
      expect(res.status).toBe(403);
      expect(res.data?.error?.code).toBe("POLICY_DENIED");
    }

    // trusted_device_ids 设备同时允许 GET 与 POST settings / devices
    expect((await trusted.call(base, "/api/v1/settings")).status).toBe(200);
    const upd = await trusted.call(base, "/api/v1/settings", { body: { context: { role: "分管副局长" } } });
    expect(upd.status).toBe(200);
    expect(upd.data.context.role).toBe("分管副局长");
    const pair = await trusted.call(base, "/api/v1/devices/pairing", { body: {} });
    expect(pair.status).toBe(200);
    expect(pair.data.svg).toContain("<svg");
  });

  it("applies GEMINI_AUDIO_BODY_LIMIT (19MB) to audio routes while preserving 64KiB default on settings", async () => {
    const { base, localToken, app } = await startFixture({ securityEnabled: false, processingMode: "non_sensitive" });
    const dev = new FakeDevice();
    await dev.register(base, localToken, "Audio Device");

    app.audio.worker.transcribe = async () => ({
      segments: [{ id: "seg_1", startMs: 0, endMs: 2500, text: "大文件音频测试通过" }],
      durationS: 2.5,
      speechS: 2.1,
      model: "mock-asr",
    });

    // >64 KiB 音频 JSON 可被 /api/v1/assistant/audio/local 接受
    const largeAudioB64 = Buffer.alloc(90_000, 1).toString("base64"); // ~120 KB
    const okLocal = await dev.call(base, "/api/v1/assistant/audio/local", {
      body: { audio: largeAudioB64, format: "m4a", name: "large.m4a" },
    });
    expect(okLocal.status).toBe(200);
    expect(okLocal.data.text).toBe("大文件音频测试通过");
    expect(typeof okLocal.data.save_id).toBe("string");

    // >64 KiB JSON 可到达 /api/v1/assistant/audio/gemini（触发业务校验而非 400 请求体过大 / 未找到助理接口）
    const okGemini = await dev.call(base, "/api/v1/assistant/audio/gemini", {
      body: { audio: largeAudioB64, format: "wav", startSegment: 1 },
    });
    expect(okGemini.data?.error?.message).not.toContain("请求体过大");
    expect(okGemini.data?.error?.message).not.toContain("未找到助理接口");

    // >19 MB 请求在音频路由被拒绝
    const over19Mb = Buffer.from(`{"audio":"${"A".repeat(19_050_000)}","format":"m4a"}`);
    const tooBigAudio = await dev.call(base, "/api/v1/assistant/audio/local", { rawBody: over19Mb });
    expect(tooBigAudio.status).toBe(400);
    expect(tooBigAudio.data?.error?.message).toContain("请求体过大");

    // >64 KiB 请求在 /api/v1/settings 被拒绝
    const over64Kb = Buffer.from(JSON.stringify({ context: { role: "x".repeat(70_000) } }));
    const tooBigSettings = await dev.call(base, "/api/v1/settings", { rawBody: over64Kb });
    expect(tooBigSettings.status).toBe(400);
    expect(tooBigSettings.data?.error?.message).toContain("请求体过大");
  });

  it("wires local audio transcribe/save into SQLite and enforces non_sensitive mode on gemini audio", async () => {
    const strictFixture = await startFixture({ securityEnabled: false, processingMode: "strict" });
    const strictDev = new FakeDevice();
    await strictDev.register(strictFixture.base, strictFixture.localToken, "Strict iPhone");
    const strictRes = await strictDev.call(strictFixture.base, "/api/v1/assistant/audio/gemini", {
      body: { audio: Buffer.from("abc").toString("base64"), format: "wav", startSegment: 1 },
    });
    expect(strictRes.status).toBe(403);
    expect(strictRes.data?.error?.code).toBe("POLICY_DENIED");

    const { base, localToken, app } = await startFixture({ securityEnabled: false, processingMode: "non_sensitive" });
    const dev = new FakeDevice();
    await dev.register(base, localToken, "Normal iPhone");

    app.audio.worker.transcribe = async () => ({
      segments: [{ id: "u1", startMs: 0, endMs: 1200, text: "会议纪要第一段" }],
      durationS: 1.2,
      speechS: 1.0,
      model: "mock-asr",
    });

    const tr = await dev.call(base, "/api/v1/assistant/audio/local", {
      body: { audio: Buffer.from("fake-m4a-bytes").toString("base64"), format: "m4a", name: "meeting.m4a" },
    });
    expect(tr.status).toBe(200);
    expect(tr.data).toMatchObject({ text: "会议纪要第一段", duration_s: 1.2 });

    const saved = await dev.call(base, "/api/v1/assistant/audio/local/save", {
      body: { save_id: tr.data.save_id },
    });
    expect(saved.status).toBe(200);
    expect(typeof saved.data.version_id).toBe("string");

    const row = app.store.db.prepare("SELECT version_id, data_class FROM content_versions WHERE version_id = ?").get(saved.data.version_id) as { version_id: string; data_class: string } | undefined;
    expect(row?.version_id).toBe(saved.data.version_id);
    expect(row?.data_class).toBe("internal");
  });

  it("handles settings, keys (no plaintext echo), devices, google setup GET vs POST, and preserves blocked routes", async () => {
    const { base, localToken, wb } = await startFixture({ securityEnabled: false });
    const dev = new FakeDevice();
    await dev.register(base, localToken, "Admin iPhone");
    const target = new FakeDevice();
    await target.register(base, localToken, "Secondary iPhone");

    // 设置读取 & 密钥保存（不回显明文）
    const view = await dev.call(base, "/api/v1/settings");
    expect(view.status).toBe(200);
    expect(view.data.system.security.enabled).toBe(false);

    const keySet = await dev.call(base, "/api/v1/settings/key", {
      body: { env: "CUSTOM_PARITY_KEY", key: "super-secret-token-123" },
    });
    expect(keySet.status).toBe(200);
    expect(keySet.data.keys["CUSTOM_PARITY_KEY"]).toBe("saved");
    expect(JSON.stringify(keySet.data)).not.toContain("super-secret-token-123");

    const testRes = await dev.call(base, "/api/v1/settings/test", { body: {} });
    expect(testRes.status).toBe(200);
    expect(typeof testRes.data.ok).toBe("boolean");
    expect(typeof testRes.data.message).toBe("string");

    // 设备列表（不含 push_token）、测试推送、吊销
    await target.call(base, "/api/v1/push/token", { body: { token: "cd".repeat(32), env: "development" } });
    const list = await dev.call(base, "/api/v1/devices");
    expect(list.status).toBe(200);
    const listedTarget = (list.data.devices as any[]).find((d) => d.device_id === target.id);
    expect(listedTarget.push).toBe(true);
    expect(listedTarget.push_token).toBeUndefined();

    const testPush = await dev.call(base, "/api/v1/devices/test-push", { body: {} });
    expect(testPush.status).toBe(500); // push.enabled=false -> CONFIG_INVALID
    expect(testPush.data?.error?.code).toBe("CONFIG_INVALID");

    const rev = await dev.call(base, `/api/v1/devices/${target.id}/revoke`, { body: {} });
    expect(rev.status).toBe(200);
    expect((await target.call(base, "/api/v1/me")).status).toBe(403);

    // Google Setup：GET 允许只读状态，POST 返回 403 POLICY_DENIED
    const gDocs = await dev.call(base, "/api/v1/assistant/google/setup");
    expect(gDocs.status).toBe(200);
    expect(typeof gDocs.data.authorized).toBe("boolean");
    expect(typeof gDocs.data.sync_enabled).toBe("boolean");

    const gTasks = await dev.call(base, "/api/v1/tasks/google/setup");
    expect(gTasks.status).toBe(200);
    expect(typeof gTasks.data.authorized).toBe("boolean");
    expect(typeof gTasks.data.active).toBe("boolean");

    const pDocs = await dev.call(base, "/api/v1/assistant/google/setup", { body: { client: {} } });
    expect(pDocs.status).toBe(403);
    expect(pDocs.data?.error?.code).toBe("POLICY_DENIED");

    const pTasks = await dev.call(base, "/api/v1/tasks/google/setup", { body: {} });
    expect(pTasks.status).toBe(403);
    expect(pTasks.data?.error?.code).toBe("POLICY_DENIED");

    // 保留的安全护栏：PUT/PATCH -> 405，/approve -> 403，/assistant/devices/permit & /classify -> 403
    expect((await dev.call(base, "/api/v1/settings", { method: "PUT", body: {} })).status).toBe(405);
    expect((await dev.call(base, "/api/v1/settings", { method: "PATCH", body: {} })).status).toBe(405);
    expect((await dev.call(base, "/api/v1/approve", { body: { card_ids: [] } })).status).toBe(403);
    const permit = await dev.call(base, "/api/v1/assistant/devices/permit", { body: { device_id: dev.id, allowed: true } });
    expect(permit.status).toBe(403);
    expect(permit.data?.error?.code).toBe("POLICY_DENIED");
    const classify = await dev.call(base, "/api/v1/assistant/classify", { body: { source_id: "s1", version_id: "v1", data_class: "public" } });
    expect(classify.status).toBe(403);
    expect(classify.data?.error?.code).toBe("POLICY_DENIED");

    // Face ID 批准挑战路由保持可用（空列表到达 freeze 参数校验；无效 challenge_id 到达 consumeChallenge 签名校验）
    const ch = await dev.call(base, "/api/v1/approve/challenge", { body: { card_ids: [] } });
    expect(ch.status).toBe(400);
    expect(ch.data?.error?.code).toBe("INVALID_ARGUMENT");
    const confirm = await dev.call(base, "/api/v1/approve/confirm", { body: { challenge_id: "missing", signature: "invalid" } });
    expect(confirm.status).toBe(403);
    expect(confirm.data?.error?.code).toBe("CONFIRMATION_REQUIRED");
    expect(wb.devices.get(dev.id)?.revoked_at).toBeNull();
  });
});
