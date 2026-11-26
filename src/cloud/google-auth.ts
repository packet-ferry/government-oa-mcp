import { readFile, writeFile, rename, stat } from "node:fs/promises";
import { OaError } from "../core/errors.js";
export class GoogleAuth {
  constructor(private file: string) {}
  private refreshing?: Promise<string>;

  token(): Promise<string> {
    this.refreshing ??= this.readToken().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async readToken(): Promise<string> {
    const st = await stat(this.file);
    if ((st.mode & 0o077) !== 0)
      throw new OaError("CONFIG_INVALID", "Google 凭据权限必须为 0600");
    const c = JSON.parse(await readFile(this.file, "utf8"));
    if (c.access_token && c.expires_at > Date.now() + 60000)
      return c.access_token;
    if (!c.refresh_token || !c.client_id || !c.client_secret)
      throw new OaError("CLOUD_AUTH_REQUIRED", "需配置 Google OAuth 刷新凭据");
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      redirect: "error",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: c.refresh_token,
        client_id: c.client_id,
        client_secret: c.client_secret,
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new OaError("CLOUD_AUTH_REQUIRED", "Google 授权已失效");
    const t = (await res.json()) as {
      access_token: string;
      expires_in: number;
    };
    if (!t.access_token)
      throw new OaError("CLOUD_AUTH_REQUIRED", "授权响应无效");
    const tmp = this.file + `.tmp-${process.pid}`;
    await writeFile(
      tmp,
      JSON.stringify({
        ...c,
        access_token: t.access_token,
        expires_at: Date.now() + t.expires_in * 1000,
      }),
      { mode: 0o600 },
    );
    await rename(tmp, this.file);
    return t.access_token;
  }
  async request(url: string, init: RequestInit = {}) {
    const u = new URL(url);
    if (
      !["docs.googleapis.com", "www.googleapis.com"].includes(u.hostname) ||
      u.protocol !== "https:"
    )
      throw new OaError("POLICY_DENIED", "Google 地址不在白名单");
    const r = await fetch(url, {
      ...init,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${await this.token()}`,
        "Content-Type": "application/json",
        ...init.headers,
      },
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) {
      const code =
        r.status === 401
          ? "CLOUD_AUTH_REQUIRED"
          : r.status === 400
            ? "DOCUMENT_CHANGED"
            : "INTERNAL";
      const retry = r.status === 429 || r.status >= 500;
      throw new OaError(
        code,
        `Google 请求失败 (${r.status})`,
        { http_status: r.status, retry_after: r.headers.get("retry-after") },
        { retryable: retry },
      );
    }
    return r.json() as Promise<Record<string, unknown>>;
  }
}
