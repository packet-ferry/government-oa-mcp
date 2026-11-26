import http from "node:http";
import https from "node:https";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Config } from "../core/config.js";
import { OaError } from "../core/errors.js";
import type { DataClass } from "../content/types.js";
import {
  createLlm,
  readSecret,
  type LlmClient,
  type ChatResult,
} from "./llm.js";
function privateAddress(ip: string): boolean {
  if (ip === "::1" || /^f[cd][0-9a-f]*:/i.test(ip)) return true;
  const a = ip.split(".").map(Number);
  return (
    a.length === 4 &&
    (a[0] === 127 ||
      a[0] === 10 ||
      (a[0] === 192 && a[1] === 168) ||
      (a[0] === 172 && a[1]! >= 16 && a[1]! <= 31))
  );
}
export class InternalClient implements LlmClient {
  readonly label: string;
  constructor(private cfg: Config) {
    this.label = `internal:${cfg.internal_llm.model}`;
  }
  async chat(req: Parameters<LlmClient["chat"]>[0]): Promise<ChatResult> {
    const c = this.cfg.internal_llm;
    if (!c.base_url || !c.model)
      throw new OaError("CONFIG_INVALID", "需配置可信内网模型，禁止回退云端");
    const u = new URL(c.base_url.replace(/\/$/, "") + "/chat/completions");
    if (
      !this.cfg.security.trusted_model_origins.includes(u.origin) ||
      u.username ||
      u.password
    )
      throw new OaError("POLICY_DENIED", "模型地址未获信任");
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host)
      ? [{ address: host, family: isIP(host) }]
      : await lookup(host, { all: true });
    const trusted = this.cfg.security.trusted_model_ips;
    if (
      !addresses.length ||
      addresses.some(
        (a) => !trusted.includes(a.address) || !privateAddress(a.address),
      )
    )
      throw new OaError("POLICY_DENIED", "模型 IP 未获信任");
    const address = addresses[0]!;
    const messages: object[] = [
      { role: "system", content: req.system },
      ...req.messages.map((m) =>
        m.role === "assistant"
          ? {
              role: m.role,
              content: m.content,
              tool_calls: m.toolCalls?.map((t) => ({
                id: t.id,
                type: "function",
                function: {
                  name: t.name,
                  arguments: JSON.stringify(t.arguments),
                },
              })),
            }
          : m.role === "tool"
            ? { role: "tool", tool_call_id: m.toolCallId, content: m.content }
            : { role: m.role, content: m.content },
      ),
    ];
    const body = JSON.stringify({
      model: c.model,
      messages,
      max_tokens: req.maxTokens ?? this.cfg.llm.max_tokens,
      ...(req.tools.length
        ? {
            tools: req.tools.map((t) => ({
              type: "function",
              function: {
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              },
            })),
          }
        : {}),
    });
    const key = c.api_key_env
      ? process.env[c.api_key_env] || readSecret(c.api_key_env)
      : undefined;
    const raw = await new Promise<string>((resolve, reject) => {
      const transport = u.protocol === "https:" ? https : http;
      const r = transport.request(
        u,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(key ? { Authorization: `Bearer ${key}` } : {}),
          },
          lookup: ((_h: unknown, _o: unknown, cb: Function) =>
            cb(null, address.address, address.family)) as never,
          timeout: c.timeout_ms,
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            reject(
              new OaError("INTERNAL", "内网模型请求失败", undefined, {
                retryable: true,
              }),
            );
            return;
          }
          let out = "";
          res.on("data", (b: Buffer) => {
            out += b.toString();
            if (out.length > 8 * 1024 * 1024) r.destroy(new Error("limit"));
          });
          res.on("end", () => resolve(out));
          res.on("error", () =>
            reject(
              new OaError("INTERNAL", "内网模型连接中断", undefined, {
                retryable: true,
              }),
            ),
          );
        },
      );
      r.on("timeout", () => r.destroy(new Error("timeout")));
      r.on("error", () =>
        reject(
          new OaError("INTERNAL", "内网模型不可用", undefined, {
            retryable: true,
          }),
        ),
      );
      r.end(body);
    });
    try {
      const d = JSON.parse(raw);
      const m = d.choices?.[0]?.message;
      if (!m) throw new Error();
      return {
        text: m.content ?? "",
        toolCalls: (m.tool_calls ?? []).map(
          (t: {
            id: string;
            function: { name: string; arguments: string };
          }) => ({
            id: t.id,
            name: t.function.name,
            arguments: JSON.parse(t.function.arguments),
          }),
        ),
        usage: {
          input: d.usage?.prompt_tokens ?? 0,
          output: d.usage?.completion_tokens ?? 0,
        },
        stop: d.choices[0].finish_reason ?? "",
      };
    } catch {
      throw new OaError("INTERNAL", "内网模型返回无效结构");
    }
  }
}
export function forContent(cfg: Config, dataClass: DataClass): LlmClient {
  if (dataClass === "restricted" || (cfg.security.enabled && dataClass !== "public" && cfg.security.processing_mode !== "non_sensitive"))
    return new InternalClient(cfg);
  return createLlm(cfg.llm);
}
