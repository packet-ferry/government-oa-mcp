// 分层健康检查：network → cdp_http → cdp_rpc → page_rpc → login → account。每层有界超时，失败即停并给出该层错误码。
import type { Config } from "../core/config.js";
import { hostAllowed } from "../core/config.js";
import { OaError, type ErrorCode } from "../core/errors.js";
import { endpointParts, httpJson, RawCdp, rewriteWsUrl, tcpCheck, type CdpVersion, type TargetInfo } from "./cdp-raw.js";
import { LOGIN_PROBE_JS, classifyLogin, type LoginProbe } from "../oa/profile.js";

export interface LayerResult {
  name: "network" | "cdp_http" | "cdp_rpc" | "page_rpc" | "playwright" | "login" | "account";
  ok: boolean;
  ms: number;
  code?: ErrorCode;
  detail?: Record<string, unknown>;
}

export interface HealthReport {
  overall: "ok" | "degraded" | "down";
  layers: LayerResult[];
  login: { state: "logged_in" | "login_required" | "unknown"; page_path?: string };
  account: { id: string | null; name: string | null; verified: boolean; source?: string };
  browser?: string;
  targets?: { pages: number; oa_pages: number; iframes: number; other: number };
  recommendations: string[];
  checked_at: string;
}

export async function rawHealth(config: Config, opts: { preferTargetIds?: string[] } = {}): Promise<{ report: HealthReport; oaTarget?: TargetInfo; wsUrl?: string }> {
  const layers: LayerResult[] = [];
  const rec: string[] = [];
  const report: HealthReport = {
    overall: "down",
    layers,
    login: { state: "unknown" },
    account: { id: null, name: null, verified: false },
    recommendations: rec,
    checked_at: new Date().toISOString(),
  };
  const { host, port } = endpointParts(config.cdp.endpoint);

  const tcp = await tcpCheck(host, port, 2_000);
  layers.push({ name: "network", ok: tcp.ok, ms: tcp.ms, ...(tcp.ok ? {} : { code: "CDP_UNREACHABLE", detail: { error: tcp.error } }) });
  if (!tcp.ok) {
    rec.push("确认 Parallels 虚拟机已开机、Host-Only 网络正常；在 Windows 中运行 Repair-ChromeCDP.ps1 -CheckOnly 检查调试端口与转发（修复需管理员手动执行）。");
    return { report };
  }

  let version: CdpVersion;
  const t1 = Date.now();
  try {
    version = await httpJson<CdpVersion>(`${config.cdp.endpoint}/json/version`, 3_000);
    if (!version.webSocketDebuggerUrl?.startsWith("ws")) throw new Error("缺少 webSocketDebuggerUrl");
    layers.push({ name: "cdp_http", ok: true, ms: Date.now() - t1, detail: { browser: version.Browser } });
    report.browser = version.Browser;
  } catch (e) {
    layers.push({ name: "cdp_http", ok: false, ms: Date.now() - t1, code: "CDP_UNREACHABLE", detail: { error: String(e).slice(0, 120) } });
    rec.push("端口可连但 /json/version 异常：可能端口转发指向了错误进程，或 Chrome 未以远程调试方式启动。");
    return { report };
  }

  const wsUrl = rewriteWsUrl(version.webSocketDebuggerUrl, config.cdp.endpoint);
  const t2 = Date.now();
  let cdp: RawCdp | undefined;
  let targets: TargetInfo[];
  try {
    cdp = await RawCdp.connect(wsUrl, config.cdp.rpc_timeout_ms);
    const res = await cdp.send<{ targetInfos: TargetInfo[] }>("Target.getTargets", {}, config.cdp.rpc_timeout_ms);
    targets = res.targetInfos;
    const pages = targets.filter((t) => t.type === "page");
    const oaPages = pages.filter((t) => hostAllowed(config, t.url));
    report.targets = { pages: pages.length, oa_pages: oaPages.length, iframes: targets.filter((t) => t.type === "iframe").length, other: targets.filter((t) => t.type !== "page" && t.type !== "iframe").length };
    layers.push({ name: "cdp_rpc", ok: true, ms: Date.now() - t2, detail: report.targets });
  } catch (e) {
    cdp?.close();
    const code: ErrorCode = e instanceof OaError ? e.code : "CDP_RPC_TIMEOUT";
    layers.push({ name: "cdp_rpc", ok: false, ms: Date.now() - t2, code, detail: { error: e instanceof Error ? e.message : String(e) } });
    rec.push("HTTP 元信息正常但浏览器级 CDP RPC 不响应：Chrome 可能卡死或被调试器占用。可在 Windows 检查 Chrome 状态；是否重启 Chrome 需由你决定，服务不会自动重启。");
    return { report };
  }

  try {
    const pref = opts.preferTargetIds ?? [];
    const pages = targets.filter((t) => t.type === "page" && hostAllowed(config, t.url));
    const target = pages.find((t) => pref.includes(t.targetId)) ?? pages.find((t) => new URL(t.url).pathname === config.oa.portal_path) ?? pages[0];
    if (!target) {
      layers.push({ name: "page_rpc", ok: false, ms: 0, code: "LOGIN_REQUIRED", detail: { reason: "浏览器中没有 OA 页面" } });
      report.login.state = "unknown";
      rec.push(`浏览器中没有打开 OA 页面。请在虚拟机 Chrome 中打开 ${config.oa.base_url}${config.oa.portal_path} 并登录。`);
      report.overall = "degraded";
      return { report, wsUrl };
    }
    const t3 = Date.now();
    let probe: LoginProbe;
    try {
      const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId: target.targetId, flatten: true }, config.cdp.rpc_timeout_ms);
      try {
        const res = await cdp.send<{ result: { value?: LoginProbe }; exceptionDetails?: unknown }>(
          "Runtime.evaluate",
          { expression: LOGIN_PROBE_JS, returnByValue: true, awaitPromise: false, timeout: config.cdp.rpc_timeout_ms },
          config.cdp.rpc_timeout_ms,
          sessionId,
          "PAGE_UNRESPONSIVE",
        );
        if (!res.result?.value) throw new OaError("PAGE_UNRESPONSIVE", "页面执行返回异常");
        probe = res.result.value;
      } finally {
        await cdp.send("Target.detachFromTarget", { sessionId }, 2_000).catch(() => undefined);
      }
      layers.push({ name: "page_rpc", ok: true, ms: Date.now() - t3, detail: { ready_state: probe.readyState } });
    } catch (e) {
      layers.push({ name: "page_rpc", ok: false, ms: Date.now() - t3, code: "PAGE_UNRESPONSIVE", detail: { error: e instanceof Error ? e.message : String(e) } });
      rec.push("浏览器级 RPC 正常但 OA 页面不执行脚本（渲染进程无响应）。可在 Chrome 中手动刷新或关闭该页；服务只会在自己创建的新页中重试。");
      report.overall = "degraded";
      return { report, wsUrl };
    }
    let login = classifyLogin(probe, config);
    // 页面内容尚少无法判断时，以 OA 用户接口为准（只读）
    if (login === "unknown") {
      try {
        const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId: target.targetId, flatten: true }, config.cdp.rpc_timeout_ms);
        try {
          const res = await cdp.send<{ result: { value?: boolean | null } }>(
            "Runtime.evaluate",
            { expression: "fetch('/api/ecode/sync',{credentials:'include'}).then(r=>r.json()).then(d=>!!(d&&d._data&&d._data._user&&d._data._user.id)).catch(()=>null)", returnByValue: true, awaitPromise: true, timeout: config.cdp.rpc_timeout_ms },
            config.cdp.rpc_timeout_ms,
            sessionId,
            "PAGE_UNRESPONSIVE",
          );
          if (res.result?.value === true) login = "logged_in";
          else if (res.result?.value === false) login = "login_required";
        } finally {
          await cdp.send("Target.detachFromTarget", { sessionId }, 2_000).catch(() => undefined);
        }
      } catch {
        /* 保持 unknown */
      }
    }
    report.login = { state: login, page_path: probe.path };
    layers.push({ name: "login", ok: login === "logged_in", ms: 0, ...(login === "logged_in" ? {} : { code: "LOGIN_REQUIRED" as ErrorCode }), detail: { path: probe.path, has_password_input: probe.hasPassword } });
    if (login !== "logged_in") {
      rec.push(login === "login_required" ? "OA 未登录：批阅工作台请点“登录 OA”，MCP 客户端请调用 request_login（自动填充 + 手机动态密码）。" : "无法确定登录状态（页面可能仍在加载），稍后重试 check_connection。");
      report.overall = "degraded";
      return { report, oaTarget: target, wsUrl };
    }
    report.overall = "ok";
    return { report, oaTarget: target, wsUrl };
  } finally {
    cdp.close();
  }
}
