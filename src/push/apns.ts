// 苹果推送（APNs）：Mac 服务直接经 HTTP/2 连接苹果推送服务（必要时经 HTTP 代理 CONNECT 隧道），
// 用 .p8 密钥签发 ES256 令牌（约 50 分钟换一次）。推送内容只含标题级信息，不含公文正文。
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import tls from "node:tls";
import { log } from "../core/log.js";

export interface ApnsConfig {
  key_path: string;
  key_id: string;
  team_id: string;
  topic: string;
  proxy?: string | undefined;
  /** 仅测试：替换苹果推送服务地址（如 http://127.0.0.1:端口） */
  endpoint?: string | undefined;
}

export interface PushMessage {
  title: string;
  body: string;
  /** 点击跳转用（App 内路由），如 { kind: "card", id: "c_..." } */
  data?: Record<string, string>;
  thread?: string;
  badge?: number;
}

export interface PushResult {
  ok: boolean;
  status: number;
  reason?: string;
  /** token 已失效（应从设备上清除） */
  invalid_token?: boolean;
}

const HOSTS = { production: "api.push.apple.com", development: "api.sandbox.push.apple.com" } as const;

export class Apns {
  private key: KeyObject | null = null;
  private jwt: { token: string; at: number } | null = null;
  private sessions = new Map<string, http2.ClientHttp2Session>();

  constructor(private readonly cfg: ApnsConfig) {}

  private token(): string {
    if (this.jwt && Date.now() - this.jwt.at < 50 * 60_000) return this.jwt.token;
    if (!this.key) this.key = createPrivateKey(readFileSync(this.cfg.key_path));
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const iat = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: "ES256", kid: this.cfg.key_id })}.${b64({ iss: this.cfg.team_id, iat })}`;
    const sig = sign("sha256", Buffer.from(input), { key: this.key, dsaEncoding: "ieee-p1363" }).toString("base64url");
    this.jwt = { token: `${input}.${sig}`, at: Date.now() };
    return this.jwt.token;
  }

  /** 经 HTTP 代理 CONNECT 建立 TLS（ALPN h2）连接 */
  private connectVia(host: string): Promise<tls.TLSSocket> {
    const proxy = new URL(this.cfg.proxy!);
    return new Promise((resolve, reject) => {
      const req = http.request({ host: proxy.hostname, port: Number(proxy.port || 80), method: "CONNECT", path: `${host}:443`, timeout: 10_000 });
      req.on("connect", (res, socket) => {
        if (res.statusCode !== 200) return reject(new Error(`代理 CONNECT 失败：${res.statusCode}`));
        const t = tls.connect({ socket, servername: host, ALPNProtocols: ["h2"] }, () => resolve(t));
        t.on("error", reject);
      });
      req.on("timeout", () => req.destroy(new Error("代理连接超时")));
      req.on("error", reject);
      req.end();
    });
  }

  private async session(env: "production" | "development"): Promise<http2.ClientHttp2Session> {
    const host = HOSTS[env];
    const s = this.sessions.get(host);
    if (s && !s.closed && !s.destroyed) return s;
    const sock = this.cfg.proxy && !this.cfg.endpoint ? await this.connectVia(host) : undefined;
    const ns = http2.connect(this.cfg.endpoint ?? `https://${host}`, sock ? { createConnection: () => sock } : {});
    ns.on("error", (e) => log.warn("apns session error", { error: e.message }));
    ns.on("close", () => this.sessions.delete(host));
    ns.setTimeout(10 * 60_000, () => ns.close());
    this.sessions.set(host, ns);
    return ns;
  }

  async send(token: string, env: string, msg: PushMessage): Promise<PushResult> {
    const e = env === "production" ? "production" : "development";
    const payload = JSON.stringify({
      aps: { alert: { title: msg.title.slice(0, 120), body: msg.body.slice(0, 300) }, sound: "default", ...(msg.thread ? { "thread-id": msg.thread } : {}), ...(msg.badge !== undefined ? { badge: msg.badge } : {}) },
      ...(msg.data ?? {}),
    });
    const s = await this.session(e);
    return new Promise<PushResult>((resolve) => {
      const req = s.request({
        ":method": "POST",
        ":path": `/3/device/${token}`,
        authorization: `bearer ${this.token()}`,
        "apns-topic": this.cfg.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "content-type": "application/json",
      });
      let status = 0;
      let data = "";
      req.setTimeout(15_000, () => req.close(http2.constants.NGHTTP2_CANCEL));
      req.on("response", (h) => (status = Number(h[":status"])));
      req.on("data", (d: Buffer) => (data += d.toString()));
      req.on("end", () => {
        let reason: string | undefined;
        try {
          reason = data ? (JSON.parse(data) as { reason?: string }).reason : undefined;
        } catch {
          /* ignore */
        }
        resolve({ ok: status === 200, status, ...(reason ? { reason } : {}), invalid_token: status === 410 || reason === "BadDeviceToken" || reason === "Unregistered" });
      });
      req.on("error", (err) => resolve({ ok: false, status: 0, reason: err.message }));
      req.end(payload);
    });
  }

  close(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}
