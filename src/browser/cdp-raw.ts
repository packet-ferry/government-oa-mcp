// 原始 CDP：不依赖 Playwright 的有界只读诊断（HTTP 元信息、浏览器级 RPC、目标页只读 evaluate）。
import http from "node:http";
import net from "node:net";
import WebSocket from "ws";
import { OaError } from "../core/errors.js";

export interface CdpVersion {
  Browser: string;
  "Protocol-Version": string;
  webSocketDebuggerUrl: string;
}

export interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached: boolean;
  browserContextId?: string;
}

export function endpointParts(endpoint: string): { host: string; port: number } {
  const u = new URL(endpoint);
  return { host: u.hostname, port: Number(u.port || (u.protocol === "https:" ? 443 : 80)) };
}

export function tcpCheck(host: string, port: number, timeoutMs: number): Promise<{ ok: boolean; ms: number; error?: string }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok: boolean, error?: string) => {
      sock.destroy();
      resolve({ ok, ms: Date.now() - t0, ...(error ? { error } : {}) });
    };
    sock.setTimeout(timeoutMs, () => done(false, "timeout"));
    sock.once("connect", () => done(true));
    sock.once("error", (e) => done(false, (e as NodeJS.ErrnoException).code ?? e.message));
  });
}

export function httpJson<T>(url: string, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > 4 * 1024 * 1024) req.destroy(new Error("response too large"));
        else chunks.push(c);
      });
      res.on("end", () => {
        if ((res.statusCode ?? 0) >= 400) return reject(new Error(`HTTP ${res.statusCode}`));
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T);
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

/** 把 /json/version 返回的 ws 地址改写为配置的 CDP 主机端口（代理场景下浏览器可能报告 127.0.0.1）。 */
export function rewriteWsUrl(wsUrl: string, endpoint: string): string {
  const ws = new URL(wsUrl);
  const ep = new URL(endpoint);
  ws.hostname = ep.hostname;
  ws.port = ep.port;
  return ws.toString();
}

/** 一次性浏览器级 CDP 会话：发送若干命令后关闭；每个命令有界超时。 */
export class RawCdp {
  private ws: WebSocket | undefined;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  static async connect(wsUrl: string, timeoutMs: number): Promise<RawCdp> {
    const c = new RawCdp();
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { handshakeTimeout: timeoutMs, perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new OaError("CDP_RPC_TIMEOUT", "CDP WebSocket 握手超时", { timeout_ms: timeoutMs }));
      }, timeoutMs);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (e) => {
        clearTimeout(timer);
        reject(new OaError("CDP_RPC_TIMEOUT", "CDP WebSocket 连接失败", { reason: e.message }));
      });
      ws.on("message", (data) => c.onMessage(data.toString()));
      ws.on("close", () => {
        for (const p of c.pending.values()) p.reject(new Error("socket closed"));
        c.pending.clear();
      });
      c.ws = ws;
    });
    return c;
  }

  private onMessage(raw: string): void {
    let msg: { id?: number; result?: unknown; error?: { message: string } };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.id === undefined) return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  }

  send<T>(method: string, params: Record<string, unknown>, timeoutMs: number, sessionId?: string, timeoutCode: "CDP_RPC_TIMEOUT" | "PAGE_UNRESPONSIVE" = "CDP_RPC_TIMEOUT"): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new OaError(timeoutCode, `${method} 无响应`, { timeout_ms: timeoutMs }));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws!.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close(): void {
    try {
      this.ws?.terminate();
    } catch {
      /* ignore */
    }
  }
}
