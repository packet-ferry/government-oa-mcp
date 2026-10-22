// APNs 发送：ES256 令牌、请求头、载荷；失效 token 识别。用本机 h2c 假服务器代替苹果推送服务。
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Apns } from "../../src/push/apns.js";

describe("APNs", () => {
  it("带 ES256 令牌与正确的 topic 发送；410 识别为失效 token", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const dir = mkdtempSync(path.join(os.tmpdir(), "oa-apns-"));
    const keyPath = path.join(dir, "k.p8");
    writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
    const seen: { path: string; headers: http2.IncomingHttpHeaders; body: string }[] = [];
    const server = http2.createServer((req, res) => {
      let b = "";
      req.on("data", (d) => (b += d));
      req.on("end", () => {
        seen.push({ path: req.url, headers: req.headers, body: b });
        if (req.url.endsWith("/dead")) {
          res.writeHead(410);
          res.end(JSON.stringify({ reason: "Unregistered" }));
        } else {
          res.writeHead(200);
          res.end();
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const apns = new Apns({ key_path: keyPath, key_id: "KEY1234567", team_id: "TEAM123456", topic: "com.example.oa", endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    const r1 = await apns.send("abcdef0123456789abcdef0123456789", "development", { title: "批阅完成：2 件待批准", body: "《甲》、《乙》", data: { kind: "batch", id: "b1" }, badge: 2 });
    expect(r1).toMatchObject({ ok: true, status: 200 });
    const r2 = await apns.send("dead", "development", { title: "t", body: "b" });
    expect(r2).toMatchObject({ ok: false, status: 410, invalid_token: true });
    apns.close();
    server.close();
    const h = seen[0]!.headers;
    expect(seen[0]!.path).toBe("/3/device/abcdef0123456789abcdef0123456789");
    expect(h["apns-topic"]).toBe("com.example.oa");
    expect(h["apns-push-type"]).toBe("alert");
    const jwt = String(h["authorization"]).replace(/^bearer /, "");
    const [hd, pl, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(hd!, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEY1234567" });
    expect(JSON.parse(Buffer.from(pl!, "base64url").toString()).iss).toBe("TEAM123456");
    expect(verify("sha256", Buffer.from(`${hd}.${pl}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig!, "base64url"))).toBe(true);
    const body = JSON.parse(seen[0]!.body);
    expect(body.aps.alert).toEqual({ title: "批阅完成：2 件待批准", body: "《甲》、《乙》" });
    expect(body.aps.badge).toBe(2);
    expect(body.kind).toBe("batch");
  });
});
