// OA 服务：只按 request ID 打开公文（服务自有页）。读取以泛微自身接口数据为主（loadForm / getRequestLogList / rightMenu，
// 在页面加载时截获，不额外发请求），页面 DOM 兜底；附件用 OA 下发的签名下载链接在页内 fetch 后分块传回；提供提交驱动。
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { writeFile, rm } from "node:fs/promises";
import path from "node:path";
import type { Frame, Page, Response } from "playwright-core";
import { BrowserSession } from "../browser/session.js";
import type { Config } from "../core/config.js";
import { hostAllowed } from "../core/config.js";
import { OaError, withTimeout } from "../core/errors.js";
import { log } from "../core/log.js";
import type { Store } from "../store/db.js";
import type { BrowserLease } from "../store/lease.js";
import { editorEquivalent, normalizeOpinion } from "../submit/opinion.js";
import { captureViewer, type ViewerCapture } from "./viewer.js";
import { SubmitStageError, type Account, type DocumentSnapshot, type SubmissionDriver, type VerifyOutcome } from "../submit/types.js";
import {
  attachments as apiAttachments,
  docBasicInfoLinks,
  formRequestId,
  htmlToText,
  listRows,
  menuNames,
  opinions as apiOpinions,
  parseBadge,
  textFields,
  type LoadForm,
  type LogItem,
  type ParsedOpinion,
} from "./ecology.js";
import {
  APPROVE_BUTTON_NAMES,
  APPROVE_BUTTON_RE,
  READ_ONLY_BUTTON_NAMES,
  READ_ONLY_BUTTON_RE,
  EDITOR_IFRAME_FALLBACK,
  EDITOR_IFRAME_SELECTOR,
  EDITOR_SELECTOR,
  FIELD_LABELS,
  FORM_PROBE_JS,
  FORM_READY_MARKERS,
  LOGIN_PROBE_JS,
  OPINION_SECTION_MARKERS,
  REQUEST_ID_RE,
  attachmentSourceId,
  classifyLogin,
  portalUrl,
  requestIdFromUrl,
  requestUrl,
  type FormProbe,
  type LoginProbe,
} from "./profile.js";

/** 登录失效提示：网页工作台会自动弹出“登录 OA”；MCP 客户端可调用 request_login */
export const LOGIN_MSG = "OA 登录已失效，请重新登录（批阅工作台点“登录 OA”；MCP 客户端调用 request_login）";

export interface OaSearchQuery {
  q?: string;
  workcode?: string;
  scope?: "all" | "doing" | "done" | "archived";
  date_range?: "all" | "today" | "week" | "month" | "quarter" | "year" | "custom";
  date_from?: string;
  date_to?: string;
  level?: "" | "0" | "1" | "2";
  page?: number;
}

export interface OaSearchItem {
  request_id: string;
  title: string;
  creator: string | null;
  created_at: string | null;
  received_at: string | null;
  operated_at: string | null;
  current_node: string | null;
  status: string | null;
  workflow_name: string | null;
  level: string | null;
  unoperators: string | null;
}

export interface OaSearchResult {
  total: number | null;
  page: number;
  page_size: number;
  has_more: boolean;
  items: OaSearchItem[];
}

export interface AttachmentRef {
  attachment_id: string;
  name: string;
  field: string | null;
  size_text: string | null;
  downloadable: boolean;
  source: "api" | "dom";
}

export interface DocumentRead {
  request_id: string;
  account: Account | null;
  title: string | null;
  fields: Record<string, { label: string; value: string; source: string }>;
  other_fields: Record<string, string>;
  missing_fields: string[];
  current_node: string | null;
  actionable: boolean;
  actionable_reason: string;
  operations: string[];
  opinions: ParsedOpinion[] | null;
  opinions_total: number | null;
  opinions_text: string | null;
  attachments: AttachmentRef[];
  form_text: string;
  content_version: string;
  read_at: string;
  connection_generation: number;
  warnings: string[];
  extraction: { source: "api" | "api+dom" | "dom"; profile_version: string; frames_read: number; frames_failed: number; api: string[] };
}

export const PROFILE_VERSION = "ecology9-api/0.2";

interface Captured {
  loadForm?: LoadForm;
  logList?: { loglist?: LogItem[]; totalCount?: number; maxrequestlogid?: string };
  rightMenu?: { rightMenus?: { menuName?: string }[] };
}

function sha(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export function validateRequestId(id: string): string {
  if (!REQUEST_ID_RE.test(id)) throw new OaError("INVALID_ARGUMENT", "request_id 必须是 4~12 位数字");
  return id;
}

/** OA 服务器时间字符串（本地时区）→ 毫秒；解析失败返回 null。 */
function oaTimeMs(s: string | null): number | null {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)).getTime();
}

export class OaService implements SubmissionDriver {
  private account: Account | null = null;
  private captured = new WeakMap<Page, Captured>();
  /** attachment_id → OA 下发的签名下载链接。只在内存中，不写数据库和日志。 */
  private links = new Map<string, string>();
  /** attachment_id → 查看器页面链接（同样带签名，只在内存中） */
  private viewLinks = new Map<string, string>();
  /** 复用的待办列表查询参数（来自最近一次列表页截获） */
  private listApiTemplate: { post: string; contentType: string; generation: number } | null = null;
  /** 最近一次 OA 条件检索的 sessionkey 缓存，用于翻页加速 */
  private searchKeyCache: { cacheKey: string; sessionkey: string; total: number | null; at: number } | null = null;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
    readonly session: BrowserSession,
    private readonly lease: BrowserLease,
  ) {}

  // ---------- 页面 ----------

  /** 截获本页加载过程中 OA 自己发出的表单/意见/菜单接口响应（不额外请求）。 */
  private attachCapture(page: Page): Captured {
    const existing = this.captured.get(page);
    if (existing) return existing;
    const cap: Captured = {};
    this.captured.set(page, cap);
    page.on("response", async (r: Response) => {
      let p: string;
      try {
        p = new URL(r.url()).pathname;
      } catch {
        return;
      }
      const key = p.endsWith("/api/workflow/reqform/loadForm") ? "loadForm" : p.endsWith("/api/workflow/reqform/getRequestLogList") ? "logList" : p.endsWith("/api/workflow/reqform/rightMenu") ? "rightMenu" : null;
      if (!key) return;
      try {
        (cap as Record<string, unknown>)[key] = JSON.parse(await r.text());
      } catch {
        /* 非 JSON 或页面关闭 */
      }
    });
    return cap;
  }

  /** 复用本服务为该公文创建的页；否则新建自有页并按 request ID 导航。 */
  private async requestPage(requestId: string, fresh = false): Promise<{ page: Page; targetId: string }> {
    if (!fresh) {
      for (const row of this.session.ownedTargets()) {
        if (row.request_id !== requestId || row.purpose !== "document" || row.owner_pid !== process.pid) continue;
        const page = await this.session.pageByTargetId(row.target_id);
        if (page && !page.isClosed() && this.captured.has(page)) return { page, targetId: row.target_id };
      }
    } else {
      await this.session.closeOwned({ requestId });
    }
    const { page, targetId } = await this.session.newOwnedPage("document", requestId);
    this.attachCapture(page);
    await this.navigate(page, requestUrl(this.config, requestId));
    return { page, targetId };
  }

  private async navigate(page: Page, url: string): Promise<void> {
    if (!hostAllowed(this.config, url)) throw new OaError("HOST_NOT_ALLOWED", "目标地址不在 OA 主机白名单内");
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: this.config.oa.navigation_timeout_ms });
    } catch (e) {
      throw new OaError("PAGE_UNRESPONSIVE", "打开 OA 页面超时或失败", { reason: e instanceof Error ? e.message.split("\n")[0]?.slice(0, 160) : String(e) });
    }
  }

  private async loginState(page: Page): Promise<LoginProbe> {
    return withTimeout(page.evaluate(LOGIN_PROBE_JS) as Promise<LoginProbe>, this.config.cdp.rpc_timeout_ms, () => new OaError("PAGE_UNRESPONSIVE", "页面脚本执行超时"));
  }

  /** 等待表单就绪：表单接口数据到达（或页面出现就绪标记）；意见与菜单接口再给少量时间。期间出现登录页立即报告。 */
  private async waitForm(page: Page): Promise<void> {
    const cap = this.attachCapture(page);
    const deadline = Date.now() + this.config.oa.navigation_timeout_ms;
    let domReadyAt: number | null = null;
    while (Date.now() < deadline) {
      const login = await this.loginState(page).catch(() => null);
      if (login && classifyLogin(login, this.config) === "login_required") throw new OaError("LOGIN_REQUIRED", LOGIN_MSG, { path: login.path });
      if (cap.loadForm) {
        const extra = Date.now() + 6_000;
        while (Date.now() < extra && (!cap.logList || !cap.rightMenu)) await page.waitForTimeout(200);
        return;
      }
      if (domReadyAt === null) {
        for (const f of page.frames()) {
          const ok = await withTimeout(
            f.evaluate((markers: string[]) => {
              const t = (document.body && document.body.innerText) || "";
              return markers.some((m) => t.includes(m)) && t.length > 30;
            }, FORM_READY_MARKERS),
            3_000,
            () => new OaError("PAGE_UNRESPONSIVE", "frame 无响应"),
          ).catch(() => false);
          if (ok) {
            domReadyAt = Date.now();
            break;
          }
        }
      } else if (Date.now() - domReadyAt > 4_000) {
        return; // 页面已就绪但没有截获表单接口：按 DOM 兜底
      }
      await page.waitForTimeout(300);
    }
    throw new OaError("PAGE_UNRESPONSIVE", "公文表单在超时内未就绪", { timeout_ms: this.config.oa.navigation_timeout_ms });
  }

  /** 身份校验：表单接口的 requestid 必须一致；URL 中出现的 request ID 也必须一致且唯一。 */
  private assertIdentity(page: Page, requestId: string): void {
    const ids = new Set<string>();
    for (const u of [page.url(), ...page.frames().map((f) => f.url())]) {
      const id = requestIdFromUrl(u);
      if (id) ids.add(id);
    }
    const lf = this.captured.get(page)?.loadForm;
    const apiId = formRequestId(lf);
    if (lf && apiId === null) throw new OaError("DOCUMENT_NOT_FOUND", "OA 没有返回该公文的表单数据（不存在、无权限或已办结）");
    if (apiId !== null && apiId !== requestId) throw new OaError("DOCUMENT_NOT_FOUND", "表单数据的 request ID 与目标不一致，拒绝使用以免串件", { api_id: apiId });
    if (!ids.has(requestId) && apiId !== requestId) throw new OaError("DOCUMENT_NOT_FOUND", "打开的页面不是目标公文，可能无权限或已办结", { seen_ids: [...ids] });
    if (ids.size > 1) throw new OaError("DOCUMENT_NOT_FOUND", "页面中出现多个 request ID，拒绝使用以免串件", { seen_ids: [...ids] });
  }

  private async probeFrames(page: Page): Promise<{ probes: { frame: Frame; probe: FormProbe }[]; failed: number }> {
    const probes: { frame: Frame; probe: FormProbe }[] = [];
    let failed = 0;
    for (const f of page.frames()) {
      if (!f.url() || f.url() === "about:blank" || !hostAllowed(this.config, f.url())) continue;
      try {
        const probe = (await withTimeout(f.evaluate(`(${FORM_PROBE_JS})(${JSON.stringify(FIELD_LABELS)})`), 8_000, () => new OaError("PAGE_UNRESPONSIVE", "frame 读取超时"))) as FormProbe;
        probes.push({ frame: f, probe });
      } catch {
        failed++;
      }
    }
    return { probes, failed };
  }

  /** 签字意见编辑器 frame：优先签字输入区内的 CKEditor；否则仅当全页恰好一个 CKEditor 时使用。 */
  private async editorFrame(page: Page): Promise<{ frame: Frame | null; reason: string }> {
    for (const sel of [EDITOR_IFRAME_SELECTOR, EDITOR_IFRAME_FALLBACK]) {
      const loc = page.mainFrame().locator(sel);
      const n = await loc.count().catch(() => 0);
      if (n === 0) continue;
      if (n > 1) return { frame: null, reason: `找到 ${n} 个意见编辑器（${sel}），不唯一` };
      const frame = await (await loc.elementHandle({ timeout: 3_000 }))?.contentFrame();
      if (frame) return { frame, reason: sel === EDITOR_IFRAME_SELECTOR ? "签字意见输入区编辑器" : "全页唯一编辑器" };
    }
    return { frame: null, reason: "没有找到意见编辑器" };
  }

  /** 出现“批准”操作后，编辑器可能比表单接口晚加载：有界等待。 */
  private async waitEditor(page: Page, timeoutMs = 10_000): Promise<{ frame: Frame | null; reason: string }> {
    const deadline = Date.now() + timeoutMs;
    let last = await this.editorFrame(page);
    while (!last.frame && Date.now() < deadline && !last.reason.includes("不唯一")) {
      await page.waitForTimeout(300);
      last = await this.editorFrame(page);
    }
    if (last.frame && (await last.frame.locator(EDITOR_SELECTOR).count().catch(() => 0)) !== 1) return { frame: null, reason: "编辑器 frame 内 body.cke_editable 不是 1 个" };
    return last;
  }

  // ---------- 读取 ----------

  /** 复用已登录浏览器上下文的会话 Cookie 直接请求 OA 内部接口（不开新标签页）。 */
  private async contextApiPost(
    pathname: string,
    body: string,
    contentType = "application/x-www-form-urlencoded",
    timeoutMs = 15_000,
  ): Promise<{ status: number; text: string }> {
    const url = new URL(pathname, this.config.oa.base_url).toString();
    if (!hostAllowed(this.config, url)) throw new OaError("HOST_NOT_ALLOWED", "目标地址不在 OA 主机白名单内");
    const ctx = await this.session.context();
    const resp = await withTimeout(
      ctx.request.post(url, {
        headers: { "Content-Type": contentType },
        data: body,
        timeout: timeoutMs,
      }),
      timeoutMs + 2_000,
      () => new OaError("PAGE_UNRESPONSIVE", `OA 接口请求超时：${pathname}`),
    );
    const status = resp.status();
    const text = await resp.text();
    if (status === 401 || /id=["']loginid["']|name=["']userpassword["']|e9login-form/i.test(text)) {
      throw new OaError("LOGIN_REQUIRED", LOGIN_MSG);
    }
    return { status, text };
  }

  private async fetchDocumentApis(requestId: string): Promise<Captured> {
    const baseBody = new URLSearchParams({ requestid: requestId }).toString();
    const lfRes = await this.contextApiPost(
      "/api/workflow/reqform/loadForm",
      baseBody,
      "application/x-www-form-urlencoded",
      this.config.oa.navigation_timeout_ms,
    );
    if (lfRes.status >= 400) {
      throw new OaError("PAGE_UNRESPONSIVE", `loadForm 接口异常：HTTP ${lfRes.status}`);
    }
    let lf: LoadForm;
    try {
      lf = JSON.parse(lfRes.text) as LoadForm;
    } catch {
      throw new OaError("PAGE_UNRESPONSIVE", "loadForm 返回非 JSON");
    }

    // 泛微 E9 getRequestLogList 需先通过 getRequestLogBaseInfo 获取 viewLogIds，
    // 再附带 loadForm.params 的签名参数与 pgnumber=1 / loadmethod=split 才能返回完整流转意见。
    const p = (lf.params ?? {}) as Record<string, unknown>;
    const baseLogParams = new URLSearchParams({ requestid: requestId });
    for (const k of [
      "requestType",
      "workflowid",
      "nodeid",
      "signatureAttributesStr",
      "signatureSecretKey",
      "authStr",
      "authSignatureStr",
      "f_weaver_belongto_userid",
      "f_weaver_belongto_usertype",
    ]) {
      if (p[k] !== undefined && p[k] !== null && String(p[k]) !== "") {
        baseLogParams.set(k, String(p[k]));
      }
    }

    const [baseInfoRes, menuRes] = await Promise.all([
      this.contextApiPost("/api/workflow/reqform/getRequestLogBaseInfo", baseLogParams.toString(), "application/x-www-form-urlencoded", 8_000).catch(() => null),
      this.contextApiPost("/api/workflow/reqform/rightMenu", baseBody, "application/x-www-form-urlencoded", 8_000).catch(() => null),
    ]);

    let baseInfo: { viewLogIds?: string; wfsignlddtcnt?: number; orderbytype?: string } | null = null;
    if (baseInfoRes && baseInfoRes.status < 400) {
      try {
        baseInfo = JSON.parse(baseInfoRes.text) as { viewLogIds?: string; wfsignlddtcnt?: number; orderbytype?: string };
      } catch {
        /* 忽略 */
      }
    }

    const logParams = new URLSearchParams(baseLogParams);
    logParams.set("isFromWfForm", "1");
    logParams.set("isprint", "0");
    logParams.set("isurger", "false");
    logParams.set("submit", "0");
    logParams.set("pgnumber", "1");
    logParams.set("maxrequestlogid", "");
    logParams.set("loadmethod", "split");
    logParams.set("wfsignlddtcnt", String(Math.max(30, Number(baseInfo?.wfsignlddtcnt ?? 30))));
    logParams.set("orderbytype", String(baseInfo?.orderbytype ?? "1"));
    if (baseInfo?.viewLogIds) logParams.set("viewLogIds", baseInfo.viewLogIds);

    const logRes = await this.contextApiPost(
      "/api/workflow/reqform/getRequestLogList",
      logParams.toString(),
      "application/x-www-form-urlencoded",
      10_000,
    ).catch(() => null);
    const cap: Captured = { loadForm: lf };
    if (logRes && logRes.status < 400) {
      try {
        cap.logList = JSON.parse(logRes.text) as Captured["logList"];
      } catch {
        /* 忽略 */
      }
    }
    if (menuRes && menuRes.status < 400) {
      try {
        cap.rightMenu = JSON.parse(menuRes.text) as Captured["rightMenu"];
      } catch {
        /* 忽略 */
      }
    }
    return cap;
  }

  /** 纯 HTTP 只读查询单件公文详情（不打开浏览器标签页，不占用页面锁，适合历史公文查询）。 */
  async readDocumentDirect(requestId: string, formTextChars = 4000): Promise<DocumentRead & { workflow_name: string | null }> {
    validateRequestId(requestId);
    const cap = await this.fetchDocumentApis(requestId);
    const doc = this.buildReadFromApis(requestId, cap, formTextChars);
    const params = (cap.loadForm?.params ?? {}) as Record<string, unknown>;
    const wfName = typeof params["workflowname"] === "string" && params["workflowname"] ? params["workflowname"] : null;
    return { ...doc, workflow_name: wfName };
  }

  /** 纯 HTTP 实时检索泛微 OA 流程公文（待办 / 已办 / 已归档 / 全部），并附带当前未操作者信息。 */
  async searchDocuments(query: OaSearchQuery): Promise<OaSearchResult> {
    const scope = query.scope ?? "all";
    const page = Math.max(1, Math.min(200, Math.floor(query.page ?? 1)));
    const q = (query.q ?? "").trim();
    const workcode = (query.workcode ?? "").trim();
    const level = (query.level ?? "").trim();
    const dateFrom = (query.date_from ?? "").trim();
    const dateTo = (query.date_to ?? "").trim();
    const dateRange = dateFrom || dateTo ? "custom" : (query.date_range ?? "all");

    const splitParams = new URLSearchParams({
      method: "all",
      offical: "",
      officalType: "-1",
      hideNoDataTab: "false",
      date2during: "0",
      actiontype: "splitpage",
    });

    if (scope === "doing") {
      splitParams.set("viewScope", "doing");
      splitParams.set("complete", "0");
    } else if (scope === "done") {
      splitParams.set("viewScope", "done");
      splitParams.set("complete", "2");
    } else if (scope === "archived") {
      splitParams.set("viewScope", "done");
      splitParams.set("complete", "2");
      splitParams.set("archivestyle", "2");
    } else {
      splitParams.set("viewScope", "all");
    }

    if (q) splitParams.set("requestname", q);
    if (workcode) splitParams.set("workcode", workcode);
    if (level === "0" || level === "1" || level === "2") splitParams.set("requestlevel", level);

    const dateSelectMap: Record<string, string> = {
      all: "0",
      today: "1",
      week: "2",
      month: "3",
      quarter: "4",
      year: "5",
      custom: "6",
    };
    const ds = dateSelectMap[dateRange] ?? "0";
    if (ds !== "0") {
      splitParams.set("createdateselect", ds);
      if (ds === "6") {
        if (dateFrom) splitParams.set("createdatefrom", dateFrom);
        if (dateTo) splitParams.set("createdateto", dateTo);
      }
    }

    const cacheKey = splitParams.toString();
    const now = Date.now();
    let sessionkey: string | null = null;
    let cachedTotal: number | null = null;
    if (page > 1 && this.searchKeyCache && this.searchKeyCache.cacheKey === cacheKey && now - this.searchKeyCache.at < 180_000) {
      sessionkey = this.searchKeyCache.sessionkey;
      cachedTotal = this.searchKeyCache.total;
    }

    if (!sessionkey) {
      const spRes = await this.contextApiPost(
        "/api/workflow/reqlist/splitPageKey",
        cacheKey,
        "application/x-www-form-urlencoded",
        15_000,
      );
      if (spRes.status >= 400) throw new OaError("PAGE_UNRESPONSIVE", `OA 查询初始化失败：HTTP ${spRes.status}`);
      let spJson: { sessionkey?: string; dataKey?: string } | null = null;
      try {
        spJson = JSON.parse(spRes.text) as { sessionkey?: string; dataKey?: string };
      } catch {
        throw new OaError("PAGE_UNRESPONSIVE", "OA 查询接口返回非 JSON");
      }
      sessionkey = spJson?.sessionkey || spJson?.dataKey || null;
      if (!sessionkey) {
        return { total: 0, page, page_size: 10, has_more: false, items: [] };
      }
    }

    const dataBody = new URLSearchParams({ dataKey: sessionkey, current: String(page), sortParams: "[]" }).toString();
    const countBody = new URLSearchParams({ dataKey: sessionkey }).toString();

    const [datasRes, countsRes] = await Promise.all([
      this.contextApiPost("/api/ec/dev/table/datas", dataBody, "application/x-www-form-urlencoded", 15_000),
      cachedTotal === null
        ? this.contextApiPost("/api/ec/dev/table/counts", countBody, "application/x-www-form-urlencoded", 10_000).catch(() => null)
        : Promise.resolve(null),
    ]);

    if (datasRes.status >= 400) throw new OaError("PAGE_UNRESPONSIVE", `OA 查询结果异常：HTTP ${datasRes.status}`);
    let rawDatas: Record<string, unknown>[] = [];
    try {
      const parsed = JSON.parse(datasRes.text) as { datas?: unknown };
      if (Array.isArray(parsed?.datas)) rawDatas = parsed.datas as Record<string, unknown>[];
    } catch {
      throw new OaError("PAGE_UNRESPONSIVE", "OA 查询结果解析失败");
    }

    let total = cachedTotal;
    if (countsRes && countsRes.status < 400) {
      try {
        const n = Number((JSON.parse(countsRes.text) as { count?: number }).count ?? NaN);
        if (Number.isFinite(n)) total = n;
      } catch {
        /* ignore */
      }
    }
    this.searchKeyCache = { cacheKey, sessionkey, total, at: Date.now() };

    // 异步补充“当前未操作者（压在谁手里）”
    const unopMap = new Map<string, string>();
    const validRows = rawDatas.filter((d) => /^\d{4,12}$/.test(String(d["requestid"] ?? "")));
    if (validRows.length > 0) {
      try {
        const payload = validRows.map((r) => ({
          requestid: String(r["requestid"]),
          userid: String(r["userid"] ?? ""),
          unoperators: String(r["requestid"]),
        }));
        const unopRes = await this.contextApiPost(
          "/api/workflow/reqlist/getUnoperators",
          new URLSearchParams({
            datas: JSON.stringify(payload),
            actiontype: "batch",
            showAll: "false",
            dataKey: sessionkey,
          }).toString(),
          "application/x-www-form-urlencoded",
          6_000,
        );
        if (unopRes.status < 400) {
          const parsed = JSON.parse(unopRes.text) as Record<string, unknown>;
          for (const r of validRows) {
            const rid = String(r["requestid"]);
            const uid = String(r["userid"] ?? "");
            const html = parsed[`${uid}${rid}loding`] ?? parsed[`${rid}loding`];
            if (typeof html === "string") {
              const cleaned = htmlToText(html).replace(/\s+/g, " ").trim();
              if (cleaned) unopMap.set(rid, cleaned);
            }
          }
        }
      } catch {
        /* 未操作者信息为增强项，失败不影响主列表 */
      }
    }

    const items: OaSearchItem[] = validRows.map((d) => {
      const rid = String(d["requestid"]);
      const createdAt = [d["createdate"], d["createtime"]].filter((x) => typeof x === "string" && x).join(" ").trim() || null;
      const receivedAt = [d["receivedate"], d["receivetime"]].filter((x) => typeof x === "string" && x).join(" ").trim() || null;
      const operatedAt = htmlToText(d["operatedateNewspan"] ?? d["operatedateNew"]) || null;
      const nodeRaw = htmlToText(d["currentnodeidspan"]);
      const statusRaw = htmlToText(d["status"]);
      // 部分待办行 currentnodeidspan 是数字 ID，此时以 status 为准
      const currentNode = nodeRaw && !/^\d+$/.test(nodeRaw) ? nodeRaw : (statusRaw || nodeRaw || null);
      const levelRaw = htmlToText(d["requestlevelspan"]) || String(d["requestlevel"] ?? "").trim();
      const level = levelRaw === "0" ? "正常" : levelRaw === "1" ? "重要" : levelRaw === "2" ? "紧急" : (levelRaw || null);
      return {
        request_id: rid,
        title: htmlToText(d["requestnamespan"] ?? d["requestname"]) || `公文 ${rid}`,
        creator: htmlToText(d["createrspan"]) || null,
        created_at: createdAt,
        received_at: receivedAt,
        operated_at: operatedAt,
        current_node: currentNode,
        status: statusRaw || null,
        workflow_name: htmlToText(d["workflowidspan"]) || null,
        level,
        unoperators: unopMap.get(rid) ?? (htmlToText(d["unoperatorsspan"]) || null),
      };
    });

    const pageSize = Math.max(10, items.length);
    const hasMore = total !== null ? page * pageSize < total : items.length >= 10;
    return { total, page, page_size: pageSize, has_more: hasMore, items };
  }

  private buildReadFromApis(requestId: string, cap: Captured, formTextChars: number): DocumentRead {
    const lf = cap.loadForm;
    const apiId = formRequestId(lf);
    if (lf && apiId === null) throw new OaError("DOCUMENT_NOT_FOUND", "OA 没有返回该公文的表单数据（不存在、无权限或已办结）");
    if (apiId !== requestId) throw new OaError("DOCUMENT_NOT_FOUND", "表单数据的 request ID 与目标不一致，拒绝使用以免串件", { api_id: apiId });

    const warnings: string[] = [];
    const apiText = lf ? textFields(lf) : {};
    const fields: DocumentRead["fields"] = {};
    for (const [key, labels] of Object.entries(FIELD_LABELS)) {
      const hit = Object.values(apiText).find((f) => labels.some((l) => f.label === l || f.label.startsWith(`${l}（`) || f.label.startsWith(`${l}(`)));
      if (hit) fields[key] = { label: hit.label, value: hit.value, source: `api:loadForm.${hit.field}` };
    }
    const params = (lf?.params ?? {}) as Record<string, unknown>;
    if (typeof params["requestname"] === "string" && params["requestname"]) fields["title"] = { label: "标题", value: String(params["requestname"]), source: "api:loadForm.params.requestname" };
    if (typeof params["nodename"] === "string" && params["nodename"]) fields["current_node"] = { label: "当前节点", value: String(params["nodename"]), source: "api:loadForm.params.nodename" };
    const usedLabels = new Set(Object.values(fields).map((f) => f.label));
    const other: Record<string, string> = {};
    for (const f of Object.values(apiText)) if (!usedLabels.has(f.label) && Object.keys(other).length < 30) other[f.label] = f.value.slice(0, 500);

    const atts: AttachmentRef[] = [];
    if (lf) {
      for (const a of apiAttachments(lf)) {
        const id = `${requestId}:${a.source_id}`;
        if (atts.some((x) => x.attachment_id === id)) continue;
        if (a.download_link) this.links.set(id, new URL(a.download_link, this.config.oa.base_url).toString());
        if (a.view_link) this.viewLinks.set(id, new URL(a.view_link, this.config.oa.base_url).toString());
        atts.push({ attachment_id: id, name: a.name, field: a.field_label, size_text: a.size_text, downloadable: !!a.download_link || a.source_id.startsWith("doc:"), source: "api" });
      }
    }
    const now = Date.now();
    for (const a of atts) {
      this.store.db
        .prepare(
          `INSERT INTO attachment_sources(attachment_key, request_id, source_id, name, oa_host, account_id, sha256, source_meta, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL)
           ON CONFLICT(attachment_key) DO UPDATE SET name = excluded.name, source_meta = excluded.source_meta`,
        )
        .run(a.attachment_id, requestId, a.attachment_id.slice(requestId.length + 1), a.name, new URL(this.config.oa.base_url).host, this.account?.id ?? null, JSON.stringify({ field: a.field, size: a.size_text, source: a.source, seen_at: now }));
    }

    const ops = cap.logList ? apiOpinions(cap.logList.loglist) : null;
    const opinionsText = ops
      ? ops.map((o) => `${o.user ?? "?"}${o.department ? `（${o.department}）` : ""}${o.node ? `[${o.node}]` : ""} ${o.at ?? ""}：${o.text}`).join("\n")
      : null;
    if (!cap.logList) warnings.push("未获取到签字意见接口数据");
    if (cap.logList && (cap.logList.totalCount ?? 0) > (cap.logList.loglist?.length ?? 0)) warnings.push(`签字意见共 ${cap.logList.totalCount} 条，接口首屏返回 ${cap.logList.loglist?.length ?? 0} 条（最新在前）`);

    const menus = menuNames(cap.rightMenu) ?? [];
    const normalizedApprove = APPROVE_BUTTON_NAMES.map((n) => n.replace(/\s+/g, ""));
    const normalizedReadOnly = READ_ONLY_BUTTON_NAMES.map((n) => n.replace(/\s+/g, ""));
    const approvable = menus.some((m) => normalizedApprove.includes(m));
    const readOnlyActionable = !approvable && menus.some((m) => normalizedReadOnly.includes(m));
    const actionable = approvable || readOnlyActionable;
    const acc =
      params["currentUserid"] !== undefined && params["currentUserid"] !== null && String(params["currentUserid"])
        ? { id: String(params["currentUserid"]), name: typeof params["lastname"] === "string" ? (params["lastname"] as string) : null, source: "loadForm.params" }
        : this.account;
    if (acc) {
      this.account = acc;
      this.store.db.prepare("INSERT INTO meta(key, value) VALUES ('last_account_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(acc.id);
    }

    const missing = Object.keys(FIELD_LABELS).filter((k) => !fields[k]);
    const formText = [
      ...Object.values(fields).map((f) => `${f.label}：${f.value}`),
      ...Object.entries(other).map(([k, v]) => `${k}：${v}`),
    ].join("\n");
    const versionBasis = JSON.stringify({
      requestId,
      title: fields["title"]?.value ?? null,
      node: params["currentnodeid"] ?? fields["current_node"]?.value ?? null,
      fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.value])),
      attachments: atts.map((a) => a.attachment_id).sort(),
      logs: ops ? ops.map((o) => o.log_id ?? `${o.user_id}|${o.at}`) : opinionsText,
      approvable,
      readOnlyActionable,
    });

    return {
      request_id: requestId,
      account: acc,
      title: fields["title"]?.value ?? null,
      fields,
      other_fields: other,
      missing_fields: missing,
      current_node: fields["current_node"]?.value ?? null,
      actionable,
      actionable_reason: approvable
        ? "接口只读读取：菜单含批准/提交操作（正式提交前将打开页面复核编辑器）"
        : readOnlyActionable
          ? "传阅件：菜单含“已阅”操作（无需输入签批意见，提交时将直接点击“已阅”）"
          : "没有“批准/提交/已阅”操作（可能已办结、非本人待办或无权限）",
      operations: menus.slice(0, 20),
      opinions: ops,
      opinions_total: cap.logList?.totalCount ?? null,
      opinions_text: opinionsText,
      attachments: atts,
      form_text: formText.slice(0, formTextChars),
      content_version: `cv2:${sha(versionBasis).slice(0, 32)}`,
      read_at: new Date(now).toISOString(),
      connection_generation: this.session.generation,
      warnings,
      extraction: {
        source: "api",
        profile_version: PROFILE_VERSION,
        frames_read: 0,
        frames_failed: 0,
        api: [lf ? "loadForm" : null, cap.logList ? "getRequestLogList" : null, cap.rightMenu ? "rightMenu" : null].filter((x): x is string => !!x),
      },
    };
  }

  async readDocument(requestId: string, opts: { refresh?: boolean; formTextChars?: number; mode?: "page" | "api" } = {}): Promise<DocumentRead> {
    validateRequestId(requestId);
    const formTextChars = opts.formTextChars ?? 3000;
    if (opts.mode === "api") {
      try {
        const cap = await this.fetchDocumentApis(requestId);
        return this.buildReadFromApis(requestId, cap, formTextChars);
      } catch (e) {
        if (e instanceof OaError && (e.code === "LOGIN_REQUIRED" || e.code === "DOCUMENT_NOT_FOUND")) throw e;
        log.warn("direct api readDocument failed, falling back to page", {
          request_id: requestId,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    return this.lease.run(`read_document:${requestId}`, async () => {
      const { page } = await this.requestPage(requestId, opts.refresh ?? true);
      await this.waitForm(page);
      this.assertIdentity(page, requestId);
      return this.buildRead(requestId, page, formTextChars);
    });
  }

  private async buildRead(requestId: string, page: Page, formTextChars: number): Promise<DocumentRead> {
    const cap = this.captured.get(page) ?? {};
    const lf = cap.loadForm;
    const warnings: string[] = [];
    const { probes, failed } = await this.probeFrames(page);
    const domFields: Record<string, { label: string; value: string; source: string }> = {};
    const buttons = new Set<string>();
    const texts: string[] = [];
    let hasEditor = false;
    for (const { frame, probe } of probes) {
      const tag = frame === page.mainFrame() ? "main" : new URL(frame.url()).pathname;
      for (const [k, v] of Object.entries(probe.fields)) if (!domFields[k]) domFields[k] = { ...v, source: `dom:${tag}` };
      for (const b of probe.buttons) buttons.add(b.replace(/\s+/g, ""));
      hasEditor ||= probe.hasEditor;
      if (probe.text.trim()) texts.push(probe.text);
    }

    // 字段：接口文本字段优先（按标签匹配），否则页面
    const apiText = lf ? textFields(lf) : {};
    const fields: DocumentRead["fields"] = {};
    for (const [key, labels] of Object.entries(FIELD_LABELS)) {
      const hit = Object.values(apiText).find((f) => labels.some((l) => f.label === l || f.label.startsWith(`${l}（`) || f.label.startsWith(`${l}(`)));
      const dom = domFields[key];
      // 接口值是选择框代码（纯数字）而页面有显示文字时，用页面显示值
      if (hit && /^\d{1,3}$/.test(hit.value) && dom && !/^\d{1,3}$/.test(dom.value)) fields[key] = { ...dom, source: `${dom.source}(接口值为代码 ${hit.value})` };
      else if (hit) fields[key] = { label: hit.label, value: hit.value, source: `api:loadForm.${hit.field}` };
      else if (dom) fields[key] = dom;
    }
    const params = (lf?.params ?? {}) as Record<string, unknown>;
    if (typeof params["requestname"] === "string" && params["requestname"]) fields["title"] = { label: "标题", value: String(params["requestname"]), source: "api:loadForm.params.requestname" };
    if (typeof params["nodename"] === "string" && params["nodename"]) fields["current_node"] = { label: "当前节点", value: String(params["nodename"]), source: "api:loadForm.params.nodename" };
    const usedLabels = new Set(Object.values(fields).map((f) => f.label));
    const other: Record<string, string> = {};
    for (const f of Object.values(apiText)) if (!usedLabels.has(f.label) && Object.keys(other).length < 30) other[f.label] = f.value.slice(0, 500);

    // 附件：接口优先（含底层文件 ID 与签名下载链接），否则页面
    const atts: AttachmentRef[] = [];
    if (lf) {
      for (const a of apiAttachments(lf)) {
        const id = `${requestId}:${a.source_id}`;
        if (atts.some((x) => x.attachment_id === id)) continue;
        if (a.download_link) this.links.set(id, new URL(a.download_link, this.config.oa.base_url).toString());
        if (a.view_link) this.viewLinks.set(id, new URL(a.view_link, this.config.oa.base_url).toString());
        atts.push({ attachment_id: id, name: a.name, field: a.field_label, size_text: a.size_text, downloadable: !!a.download_link || a.source_id.startsWith("doc:"), source: "api" });
      }
    } else {
      warnings.push("未截获表单接口数据，字段与附件来自页面解析，附件可能无法下载");
      probes.forEach(({ frame, probe }) =>
        probe.attachments.forEach((a, i) => {
          const sid = attachmentSourceId(a.attrs, a.outer);
          const id = sid ? `${requestId}:${sid}` : `${requestId}:name:${sha(`${a.name}|${frame.url()}|${i}`).slice(0, 12)}`;
          if (!atts.some((x) => x.attachment_id === id)) atts.push({ attachment_id: id, name: a.name, field: null, size_text: null, downloadable: false, source: "dom" });
        }),
      );
    }
    const now = Date.now();
    for (const a of atts) {
      this.store.db
        .prepare(
          `INSERT INTO attachment_sources(attachment_key, request_id, source_id, name, oa_host, account_id, sha256, source_meta, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL)
           ON CONFLICT(attachment_key) DO UPDATE SET name = excluded.name, source_meta = excluded.source_meta`,
        )
        .run(a.attachment_id, requestId, a.attachment_id.slice(requestId.length + 1), a.name, new URL(this.config.oa.base_url).host, this.account?.id ?? null, JSON.stringify({ field: a.field, size: a.size_text, source: a.source, seen_at: now }));
    }

    // 签字意见：接口优先
    const formText = texts.sort((a, b) => b.length - a.length)[0] ?? "";
    const ops = cap.logList ? apiOpinions(cap.logList.loglist) : null;
    const opinionsText = ops
      ? ops.map((o) => `${o.user ?? "?"}${o.department ? `（${o.department}）` : ""}${o.node ? `[${o.node}]` : ""} ${o.at ?? ""}：${o.text}`).join("\n")
      : extractSection(formText, OPINION_SECTION_MARKERS, 4000);
    if (!cap.logList) warnings.push("未截获签字意见接口数据，意见区来自页面文字");
    if (cap.logList && (cap.logList.totalCount ?? 0) > (cap.logList.loglist?.length ?? 0)) warnings.push(`签字意见共 ${cap.logList.totalCount} 条，接口首屏返回 ${cap.logList.loglist?.length ?? 0} 条（最新在前）`);

    // 可办理：支持普通“批准/提交”（需唯一签字编辑器）以及传阅件“已阅”（无需意见编辑器）
    const menus = menuNames(cap.rightMenu) ?? [...buttons];
    const normalizedApprove = APPROVE_BUTTON_NAMES.map((n) => n.replace(/\s+/g, ""));
    const normalizedReadOnly = READ_ONLY_BUTTON_NAMES.map((n) => n.replace(/\s+/g, ""));
    const approvable = menus.some((m) => normalizedApprove.includes(m));
    const readOnlyActionable = !approvable && menus.some((m) => normalizedReadOnly.includes(m));
    let editorReason = "未检查";
    let approveButtons = 0;
    let readOnlyButtons = 0;
    if (approvable) {
      const ed = await this.waitEditor(page);
      hasEditor = !!ed.frame;
      editorReason = ed.reason;
      approveButtons = await page.getByRole("button", { name: APPROVE_BUTTON_RE }).count().catch(() => 0);
    } else if (readOnlyActionable) {
      readOnlyButtons = await page.getByRole("button", { name: READ_ONLY_BUTTON_RE }).count().catch(() => 0);
    }

    const account = await this.resolveAccount(page, params, warnings);
    const missing = Object.keys(FIELD_LABELS).filter((k) => !fields[k]);
    if (!lf && !fields["title"] && atts.length === 0) throw new OaError("DOCUMENT_NOT_FOUND", "页面上没有可识别的公文表单（不存在、无权限或页面结构已变化）");
    const versionBasis = JSON.stringify({
      requestId,
      title: fields["title"]?.value ?? null,
      node: params["currentnodeid"] ?? fields["current_node"]?.value ?? null,
      fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.value])),
      attachments: atts.map((a) => a.attachment_id).sort(),
      logs: ops ? ops.map((o) => o.log_id ?? `${o.user_id}|${o.at}`) : opinionsText,
      approvable,
    });
    return {
      request_id: requestId,
      account,
      title: fields["title"]?.value ?? null,
      fields,
      other_fields: other,
      missing_fields: missing,
      current_node: fields["current_node"]?.value ?? null,
      actionable: (approvable && hasEditor && approveButtons === 1) || (readOnlyActionable && readOnlyButtons === 1),
      actionable_reason: approvable
        ? !hasEditor
          ? editorReason
          : approveButtons !== 1
            ? `页面上“批准/提交”按钮数量为 ${approveButtons}，不唯一`
            : `可办理：存在“批准/提交”操作、唯一的对应按钮和${editorReason}`
        : readOnlyActionable
          ? readOnlyButtons !== 1
            ? `传阅件：页面上“已阅”按钮数量为 ${readOnlyButtons}，不唯一`
            : "传阅件：存在唯一的“已阅”按钮（无需输入签批意见）"
          : "没有“批准/提交/已阅”操作（可能已办结、非本人待办或无权限）",
      operations: menus.slice(0, 20),
      opinions: ops,
      opinions_total: cap.logList?.totalCount ?? null,
      opinions_text: opinionsText,
      attachments: atts,
      form_text: formText.slice(0, formTextChars),
      content_version: `cv2:${sha(versionBasis).slice(0, 32)}`,
      read_at: new Date(now).toISOString(),
      connection_generation: this.session.generation,
      warnings,
      extraction: {
        source: lf ? "api+dom" : "dom",
        profile_version: PROFILE_VERSION,
        frames_read: probes.length,
        frames_failed: failed,
        api: [lf ? "loadForm" : null, cap.logList ? "getRequestLogList" : null, cap.rightMenu ? "rightMenu" : null].filter((x): x is string => !!x),
      },
    };
  }

  /** 账号：表单接口 params.currentUserid/lastname；若配置了 account_probe_js 则交叉核对，不一致视为无法验证。 */
  private async resolveAccount(page: Page, params: Record<string, unknown>, warnings: string[]): Promise<Account | null> {
    const fromForm = params["currentUserid"] !== undefined && params["currentUserid"] !== null && String(params["currentUserid"]) ? { id: String(params["currentUserid"]), name: typeof params["lastname"] === "string" ? (params["lastname"] as string) : null, source: "loadForm.params" } : null;
    const probed = await this.probeAccount(page);
    if (fromForm && probed && probed.id !== fromForm.id) {
      warnings.push("表单数据中的当前用户与账号探测结果不一致，账号视为无法验证");
      this.account = null;
      return null;
    }
    const acc = fromForm ?? probed;
    if (acc) {
      this.account = acc;
      this.store.db.prepare("INSERT INTO meta(key, value) VALUES ('last_account_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(acc.id);
    }
    return acc;
  }

  /** 在 OA 页内执行配置的只读账号探测表达式；未配置或取不到时返回 null，绝不推测。 */
  private async probeAccount(page: Page): Promise<Account | null> {
    const expr = this.config.oa.account_probe_js;
    if (!expr) return null;
    try {
      const v = (await withTimeout(page.mainFrame().evaluate(expr), 6_000, () => new OaError("PAGE_UNRESPONSIVE", "账号探测超时"))) as { id?: unknown; name?: unknown } | null;
      if (v && (typeof v.id === "string" || typeof v.id === "number") && String(v.id)) return { id: String(v.id), name: typeof v.name === "string" ? v.name : null, source: "account_probe_js" };
    } catch {
      /* 视为无法验证 */
    }
    return null;
  }

  /** 最近一次在 OA 页面上验证到的账号；无法验证时为 null。 */
  async currentAccount(): Promise<Account | null> {
    return this.account;
  }

  /** 新开自有页加载门户，判断登录状态并探测账号；用后关闭该页。只读导航。 */
  async freshLoginCheck(): Promise<{ state: "logged_in" | "login_required" | "unknown"; path: string }> {
    return this.lease.run("fresh_login_check", async () => {
      const { page, targetId } = await this.session.newOwnedPage("health", null);
      try {
        await this.navigate(page, portalUrl(this.config));
        // 等页面渲染（最多 4 秒）；仍不确定时交给下面的用户接口判断
        const deadline = Date.now() + Math.min(this.config.oa.navigation_timeout_ms, 4_000);
        let probe = await this.loginState(page);
        while (classifyLogin(probe, this.config) === "unknown" && Date.now() < deadline) {
          await page.waitForTimeout(500);
          probe = await this.loginState(page);
        }
        let state = classifyLogin(probe, this.config);
        // 以 OA 用户接口为准：只要页面不是明确的登录页，就用接口判断是否已登录（页面可能为空或内容很少）
        if (state !== "login_required") {
          const hasUser = await withTimeout(
            page.evaluate(() => fetch("/api/ecode/sync", { credentials: "include" }).then((r) => r.json()).then((d) => !!(d && d._data && d._data._user && d._data._user.id)).catch(() => null)),
            5_000,
            () => new OaError("PAGE_UNRESPONSIVE", "登录状态接口超时"),
          ).catch(() => null);
          if (hasUser === true) state = "logged_in";
          else if (hasUser === false) state = "login_required";
        }
        if (state === "logged_in") {
          const acc = await this.probeAccount(page);
          if (acc) this.account = acc;
        } else this.account = null;
        return { state, path: probe.path };
      } finally {
        await page.close().catch(() => undefined);
        this.store.db.prepare("DELETE FROM owned_pages WHERE target_id = ?").run(targetId);
      }
    });
  }

  // ---------- 列表 ----------

  async listPending(opts: { limit: number; skip: Set<string>; offset: number }): Promise<{
    items: { request_id: string; title: string; received_at: string | null; sender: string | null; current_node: string | null; source_rank: number }[];
    visible_count: number;
    available_after_skip: number;
    skipped_present: string[];
    portal_total: number | null;
    portal_total_text: string | null;
    scope: string;
    sort_evidence: string;
    warnings: string[];
  }> {
    return this.lease.run("list_pending", async () => {
      const need = opts.offset + opts.limit + opts.skip.size;
      const api = await this.listViaApi(need).catch((e) => {
        log.warn("pending list api failed", { error: e instanceof Error ? e.message : String(e) });
        if (e instanceof OaError && e.code === "LOGIN_REQUIRED") throw e;
        return null;
      });
      const warnings: string[] = [];
      let rows: { request_id: string; title: string; received_at: string | null; sender: string | null; current_node: string | null }[];
      let total: number | null;
      let totalText: string | null;
      let scope: string;
      let sortEvidence: string;
      if (api) {
        rows = api.rows;
        total = api.total;
        totalText = api.total === null ? null : String(api.total);
        scope = "pending_list_api";
        const dates = rows.map((r) => r.received_at ?? "");
        const nonIncreasing = dates.every((d, i) => i === 0 || !d || !dates[i - 1] || d <= dates[i - 1]!);
        sortEvidence = `OA 待办列表默认顺序（sortParams 为空）；已读取的 ${rows.length} 条接收日期${nonIncreasing ? "非递增，与“最新在前”一致" : "不是非递增，顺序可能不是按接收时间"}；接收日期只到日，同日内顺序以 OA 为准`;
        if (!nonIncreasing) warnings.push("列表顺序与接收日期不一致，“最新 N 件”需人工确认");
        if (api.changed) warnings.push("分页读取期间待办列表发生变化，可能有遗漏或重复，建议重新读取");
      } else {
        const dom = await this.listViaPortal();
        rows = dom.rows;
        const badge = parseBadge(dom.badge);
        total = badge.exact;
        totalText = badge.text;
        scope = "portal_widget";
        sortEvidence = "门户待办小部件的显示顺序";
        warnings.push("待办列表接口不可用，已回退到门户待办小部件：只包含门户显示的若干条，不是完整待办列表");
      }
      const seen = new Set<string>();
      const unique = rows.filter((r) => (seen.has(r.request_id) ? false : (seen.add(r.request_id), true)));
      const ranked = unique.map((r, i) => ({ ...r, source_rank: i + 1 }));
      const kept = ranked.filter((it) => !opts.skip.has(it.request_id));
      if (rows.length === 0) warnings.push("没有读到待办条目（可能没有待办，或页面结构需校准）");
      return {
        items: kept.slice(opts.offset, opts.offset + opts.limit),
        visible_count: unique.length,
        available_after_skip: total !== null && scope === "pending_list_api" ? total - ranked.filter((it) => opts.skip.has(it.request_id)).length : kept.length,
        skipped_present: ranked.filter((it) => opts.skip.has(it.request_id)).map((it) => it.request_id),
        portal_total: total,
        portal_total_text: totalText,
        scope,
        sort_evidence: sortEvidence,
        warnings,
      };
    });
  }

  /** 复用已登录浏览器会话，直接通过内部接口读取待办列表与翻页（无缓存参数时才打开列表页截获一次）。 */
  private async listViaApi(need: number): Promise<{ rows: ReturnType<typeof listRows>; total: number | null; changed: boolean }> {
    if (this.listApiTemplate && this.listApiTemplate.generation === this.session.generation) {
      try {
        return await this.listViaTemplate(need, this.listApiTemplate);
      } catch (e) {
        if (e instanceof OaError && e.code === "LOGIN_REQUIRED") throw e;
        log.warn("cached listApiTemplate failed, re-capturing via list page", {
          error: e instanceof Error ? e.message : String(e),
        });
        this.listApiTemplate = null;
      }
    }

    const { page, targetId } = await this.session.newOwnedPage("list", null);
    let capturedReq: { post: string; contentType: string } | null = null;
    let firstDatas: Record<string, unknown>[] | null = null;
    let total: number | null = null;
    try {
      let datasFailed: string | null = null;
      page.on("response", async (r) => {
        try {
          const p = new URL(r.url()).pathname;
          if (p === "/api/ec/dev/table/datas" && !capturedReq) {
            const body = r.ok() ? (JSON.parse(await r.text()) as { datas?: unknown }) : null;
            if (!body || !Array.isArray(body.datas)) {
              datasFailed = `HTTP ${r.status()}`;
              return;
            }
            capturedReq = { post: r.request().postData() ?? "", contentType: r.request().headers()["content-type"] ?? "application/x-www-form-urlencoded" };
            firstDatas = body.datas as Record<string, unknown>[];
          } else if (p === "/api/ec/dev/table/counts" && total === null) {
            total = Number((JSON.parse(await r.text()) as { count?: number }).count ?? NaN);
            if (!Number.isFinite(total)) total = null;
          }
        } catch {
          /* ignore */
        }
      });
      await this.navigate(page, new URL(this.config.oa.pending_list_url ?? "/spa/workflow/static/index.html#/main/workflow/listDoing", this.config.oa.base_url).toString());
      const deadline = Date.now() + this.config.oa.navigation_timeout_ms;
      let gotDatasAt: number | null = null;
      while (Date.now() < deadline && !datasFailed) {
        if (capturedReq && gotDatasAt === null) gotDatasAt = Date.now();
        if (gotDatasAt !== null && (total !== null || Date.now() - gotDatasAt > 3_000)) break;
        const login = await this.loginState(page).catch(() => null);
        if (login && classifyLogin(login, this.config) === "login_required") throw new OaError("LOGIN_REQUIRED", LOGIN_MSG);
        await page.waitForTimeout(300);
      }
      if (datasFailed) throw new OaError("PAGE_UNRESPONSIVE", `待办列表数据接口异常：${datasFailed}`);
      if (!capturedReq || firstDatas === null) throw new OaError("PAGE_UNRESPONSIVE", "未截获待办列表数据接口");
    } finally {
      await page.close().catch(() => undefined);
      this.store.db.prepare("DELETE FROM owned_pages WHERE target_id = ?").run(targetId);
    }

    const req = capturedReq as { post: string; contentType: string };
    this.listApiTemplate = { ...req, generation: this.session.generation };
    return this.paginateListRows(need, req, firstDatas!, total);
  }

  private async listViaTemplate(
    need: number,
    req: { post: string; contentType: string },
  ): Promise<{ rows: ReturnType<typeof listRows>; total: number | null; changed: boolean }> {
    const params = new URLSearchParams(req.post);
    params.set("current", "1");
    const [datasRes, countsRes] = await Promise.all([
      this.contextApiPost("/api/ec/dev/table/datas", params.toString(), req.contentType, 15_000),
      this.contextApiPost("/api/ec/dev/table/counts", req.post, req.contentType, 10_000).catch(() => null),
    ]);
    if (datasRes.status >= 400) throw new OaError("PAGE_UNRESPONSIVE", `待办列表数据接口异常：HTTP ${datasRes.status}`);
    const parsed = JSON.parse(datasRes.text) as { datas?: unknown };
    if (!parsed || !Array.isArray(parsed.datas)) throw new OaError("PAGE_UNRESPONSIVE", "待办列表接口返回格式无效");
    let total: number | null = null;
    if (countsRes && countsRes.status < 400) {
      try {
        const n = Number((JSON.parse(countsRes.text) as { count?: number }).count ?? NaN);
        if (Number.isFinite(n)) total = n;
      } catch {
        /* ignore */
      }
    }
    return this.paginateListRows(need, req, parsed.datas as Record<string, unknown>[], total);
  }

  private async paginateListRows(
    need: number,
    req: { post: string; contentType: string },
    firstDatas: Record<string, unknown>[],
    total: number | null,
  ): Promise<{ rows: ReturnType<typeof listRows>; total: number | null; changed: boolean }> {
    const rows = listRows(firstDatas);
    const firstIds = rows.map((r) => r.request_id);
    const pageSize = Math.max(1, firstDatas.length);
    let current = 1;
    let changed = false;
    while (rows.length < need && (total === null || rows.length < total) && current < 50) {
      current++;
      const params = new URLSearchParams(req.post);
      params.set("current", String(current));
      const res = await this.contextApiPost("/api/ec/dev/table/datas", params.toString(), req.contentType, 15_000).catch(() => null);
      if (!res || res.status >= 400) break;
      const more = listRows((JSON.parse(res.text) as { datas?: Record<string, unknown>[] }).datas);
      if (more.length === 0) break;
      if (more.some((m) => rows.some((r) => r.request_id === m.request_id))) changed = true;
      rows.push(...more);
      if (more.length < pageSize) break;
    }
    if (current > 1) {
      const params = new URLSearchParams(req.post);
      params.set("current", "1");
      const res = await this.contextApiPost("/api/ec/dev/table/datas", params.toString(), req.contentType, 15_000).catch(() => null);
      if (res && res.status < 400) {
        try {
          const again = listRows((JSON.parse(res.text) as { datas?: Record<string, unknown>[] }).datas).map((r) => r.request_id);
          if (again.join(",") !== firstIds.join(",")) changed = true;
        } catch {
          /* ignore */
        }
      }
    }
    return { rows, total, changed };
  }

  private async listViaPortal(): Promise<{ rows: { request_id: string; title: string; received_at: string | null; sender: null; current_node: null }[]; badge: string | null }> {
    const { page, targetId } = await this.session.newOwnedPage("list", null);
    try {
      await this.navigate(page, portalUrl(this.config));
      const login = await this.loginState(page);
      if (classifyLogin(login, this.config) === "login_required") throw new OaError("LOGIN_REQUIRED", LOGIN_MSG);
      const deadline = Date.now() + this.config.oa.navigation_timeout_ms;
      let rows: { request_id: string; title: string; row_text: string }[] = [];
      while (Date.now() < deadline) {
        rows = [];
        for (const f of page.frames()) rows.push(...((await withTimeout(f.evaluate(PENDING_PROBE_JS), 5_000, () => new OaError("PAGE_UNRESPONSIVE", "列表读取超时")).catch(() => [])) as typeof rows));
        if (rows.length) break;
        await page.waitForTimeout(500);
      }
      const badge = (await page.evaluate(PENDING_BADGE_JS).catch(() => null)) as string | null;
      return { rows: rows.map((r) => ({ request_id: r.request_id, title: r.title, received_at: findTime(r.row_text), sender: null, current_node: null })), badge };
    } finally {
      await page.close().catch(() => undefined);
      this.store.db.prepare("DELETE FROM owned_pages WHERE target_id = ?").run(targetId);
    }
  }

  // ---------- 附件下载 ----------

  attachmentSource(attachmentId: string): { attachment_key: string; request_id: string; source_id: string; name: string; sha256: string | null } | undefined {
    return this.store.db.prepare("SELECT attachment_key, request_id, source_id, name, sha256 FROM attachment_sources WHERE attachment_key = ?").get(attachmentId) as never;
  }

  /** 通过泛微 /api/doc/detail/basicInfo 解析“正文”文档字段（doc:<docid>）的底层下载与查看链接。 */
  private async resolveDocAttachment(requestId: string, attachmentId: string, docId: string): Promise<{ downloadUrl: string | null; viewUrl: string | null }> {
    const apiUrl = new URL(`/api/doc/detail/basicInfo?docid=${encodeURIComponent(docId)}&isrequest=1&requestid=${encodeURIComponent(requestId)}`, this.config.oa.base_url).toString();
    const ctx = await this.session.context();
    const resp = await withTimeout(ctx.request.get(apiUrl, { timeout: 15_000 }), 17_000, () => new OaError("ATTACHMENT_UNREADABLE", "读取正文文档信息超时", { attachment_id: attachmentId }));
    if (resp.status() === 401) throw new OaError("LOGIN_REQUIRED", LOGIN_MSG);
    const info = resp.ok() ? await resp.json().catch(() => null) : null;
    const links = docBasicInfoLinks(info, requestId);
    const downloadUrl = links.downloadLink ? new URL(links.downloadLink, this.config.oa.base_url).toString() : null;
    const viewUrl = links.viewLink ? new URL(links.viewLink, this.config.oa.base_url).toString() : null;
    if (downloadUrl) this.links.set(attachmentId, downloadUrl);
    if (viewUrl) this.viewLinks.set(attachmentId, viewUrl);
    return { downloadUrl, viewUrl };
  }

  /** 优先复用已登录浏览器上下文直连下载原文件；失败时回退到页内 fetch 分块传输。 */
  async downloadAttachment(requestId: string, attachmentId: string): Promise<{ tmpPath: string; size: number; content_type: string | null; filename_hint: string | null }> {
    validateRequestId(requestId);
    const src = this.attachmentSource(attachmentId);
    if (!src) throw new OaError("ATTACHMENT_UNREADABLE", "未知附件：请先调用 read_document 获取附件清单", { attachment_id: attachmentId });
    if (src.request_id !== requestId) throw new OaError("ATTACHMENT_UNREADABLE", "附件不属于该公文，拒绝读取以免串件", { attachment_id: attachmentId });
    return this.lease.run(`download:${attachmentId}`, async () => {
      let url = this.links.get(attachmentId);
      if (!url && src.source_id.startsWith("doc:")) {
        const resolved = await this.resolveDocAttachment(requestId, attachmentId, src.source_id.slice(4));
        url = resolved.downloadUrl ?? undefined;
        if (!url) throw new OaError("ATTACHMENT_UNREADABLE", "正文文档信息中没有可用的下载链接", { attachment_id: attachmentId });
      }
      if (!url) {
        // 优先走内部接口快速取得签名下载链接，失败再回退打开页面
        const cap = await this.fetchDocumentApis(requestId).catch(() => null);
        if (cap?.loadForm) {
          this.buildReadFromApis(requestId, cap, 0);
          url = this.links.get(attachmentId);
        }
      }
      if (!url) {
        const { page } = await this.requestPage(requestId, true);
        await this.waitForm(page);
        this.assertIdentity(page, requestId);
        await this.buildRead(requestId, page, 0);
        url = this.links.get(attachmentId);
        if (!url) throw new OaError("ATTACHMENT_UNREADABLE", "表单数据中没有该附件的下载链接（附件可能已被替换或删除）", { attachment_id: attachmentId });
      }
      if (!hostAllowed(this.config, url)) throw new OaError("HOST_NOT_ALLOWED", "下载地址不在白名单内");

      try {
        const ctx = await this.session.context();
        const resp = await withTimeout(ctx.request.get(url, { timeout: 120_000 }), 122_000, () => new OaError("ATTACHMENT_UNREADABLE", "附件下载超时"));
        const status = resp.status();
        if (status === 401) throw new OaError("LOGIN_REQUIRED", LOGIN_MSG);
        if (!resp.ok()) throw new OaError("ATTACHMENT_UNREADABLE", `附件下载失败：HTTP ${status}`, { status }, { retryable: status >= 500 });
        const headers = resp.headers();
        const buf = await resp.body();
        if (buf.length > this.config.limits.max_download_bytes) {
          throw new OaError("LIMIT_EXCEEDED", "附件超过大小上限", { size: buf.length });
        }
        const tmpPath = path.join(this.store.dir("downloads"), `${randomUUID()}.part`);
        await writeFile(tmpPath, buf, { mode: 0o600 });
        return {
          tmpPath,
          size: buf.length,
          content_type: headers["content-type"] ?? null,
          filename_hint: parseFilename(headers["content-disposition"] ?? null),
        };
      } catch (e) {
        if (e instanceof OaError) throw e;
        log.warn("direct attachment download failed, falling back to page fetch", {
          attachment_id: attachmentId,
          error: e instanceof Error ? e.message : String(e),
        });
      }

      const { page } = await this.requestPage(requestId, false);
      const head = (await withTimeout(
        page.evaluate(async (u: string) => {
          const r = await fetch(u, { credentials: "include" });
          const ct = r.headers.get("content-type");
          const cd = r.headers.get("content-disposition");
          if (!r.ok) return { ok: false, status: r.status, ct, cd, size: 0, key: "" };
          const buf = new Uint8Array(await r.arrayBuffer());
          const key = "__oa_dl_" + Math.random().toString(36).slice(2);
          (window as unknown as Record<string, Uint8Array>)[key] = buf;
          return { ok: true, status: r.status, ct, cd, size: buf.length, key };
        }, url),
        120_000,
        () => new OaError("ATTACHMENT_UNREADABLE", "附件下载超时"),
      )) as { ok: boolean; status: number; ct: string | null; cd: string | null; size: number; key: string };
      if (!head.ok) throw new OaError("ATTACHMENT_UNREADABLE", `附件下载失败：HTTP ${head.status}`, { status: head.status }, { retryable: head.status >= 500 });
      const cleanup = () => page.evaluate((k: string) => delete (window as unknown as Record<string, unknown>)[k], head.key).catch(() => undefined);
      if (head.size > this.config.limits.max_download_bytes) {
        await cleanup();
        throw new OaError("LIMIT_EXCEEDED", "附件超过大小上限", { size: head.size });
      }
      const tmpPath = path.join(this.store.dir("downloads"), `${randomUUID()}.part`);
      const out = createWriteStream(tmpPath, { mode: 0o600 });
      try {
        const chunk = 2 * 1024 * 1024;
        for (let off = 0; off < head.size; off += chunk) {
          const b64 = (await withTimeout(
            page.evaluate(
              ({ k, o, n }: { k: string; o: number; n: number }) => {
                const b = (window as unknown as Record<string, Uint8Array>)[k]!.subarray(o, o + n);
                let s = "";
                for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, Array.from(b.subarray(i, i + 0x8000)));
                return btoa(s);
              },
              { k: head.key, o: off, n: chunk },
            ),
            60_000,
            () => new OaError("ATTACHMENT_UNREADABLE", "附件分块传输超时"),
          )) as string;
          if (!out.write(Buffer.from(b64, "base64"))) await new Promise((r) => out.once("drain", r));
        }
        await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
      } catch (e) {
        out.destroy();
        await rm(tmpPath, { force: true });
        throw e;
      } finally {
        await cleanup();
      }
      return { tmpPath, size: head.size, content_type: head.ct, filename_hint: parseFilename(head.cd) };
    });
  }

  /** 在服务自有页打开附件查看器，逐页截图到 outDir（job 目录）。只读：只滚动和截图，不操作查看器的下载/打印等功能。 */
  async captureAttachmentViewer(requestId: string, attachmentId: string, outDir: string, pages: number[]): Promise<ViewerCapture> {
    validateRequestId(requestId);
    const src = this.attachmentSource(attachmentId);
    if (!src || src.request_id !== requestId) throw new OaError("ATTACHMENT_UNREADABLE", "附件不属于该公文，拒绝读取以免串件", { attachment_id: attachmentId });
    return this.lease.run(`viewer:${attachmentId}`, async () => {
      let url = this.viewLinks.get(attachmentId);
      if (src.source_id.startsWith("doc:") && (!url || url.includes("/spa/document/index.jsp"))) {
        const resolved = await this.resolveDocAttachment(requestId, attachmentId, src.source_id.slice(4));
        if (resolved.viewUrl) url = resolved.viewUrl;
      }
      if (!url) {
        const { page } = await this.requestPage(requestId, true);
        await this.waitForm(page);
        this.assertIdentity(page, requestId);
        await this.buildRead(requestId, page, 0);
        url = this.viewLinks.get(attachmentId);
        if (!url) throw new OaError("ATTACHMENT_UNREADABLE", "表单数据中没有该附件的查看链接");
      }
      if (!hostAllowed(this.config, url)) throw new OaError("HOST_NOT_ALLOWED", "查看器地址不在白名单内");
      const { page, targetId } = await this.session.newOwnedPage("viewer", requestId);
      try {
        await this.navigate(page, url);
        const login = await this.loginState(page).catch(() => null);
        if (login && classifyLogin(login, this.config) === "login_required") throw new OaError("LOGIN_REQUIRED", LOGIN_MSG);
        // 查看器内各 frame 也必须在白名单内
        const bad = page.frames().map((f) => f.url()).filter((u) => u.startsWith("http") && !hostAllowed(this.config, u));
        if (bad.length) throw new OaError("HOST_NOT_ALLOWED", "查看器加载了白名单外的主机", { hosts: [...new Set(bad.map((u) => new URL(u).host))] });
        return await captureViewer(page, outDir, { pages, maxPages: this.config.limits.max_pages, perPageTimeoutMs: this.config.viewer.per_page_timeout_ms, loadTimeoutMs: this.config.viewer.load_timeout_ms });
      } finally {
        await page.close().catch(() => undefined);
        this.store.db.prepare("DELETE FROM owned_pages WHERE target_id = ?").run(targetId);
      }
    });
  }

  recordAttachmentSha(attachmentId: string, sha256: string): void {
    this.store.db.prepare("UPDATE attachment_sources SET sha256 = ?, fetched_at = ? WHERE attachment_key = ?").run(sha256, Date.now(), attachmentId);
  }

  // ---------- 提交驱动 ----------

  async snapshot(requestId: string): Promise<DocumentSnapshot> {
    const d = await this.readDocument(requestId, { refresh: true });
    return {
      request_id: d.request_id,
      title: d.title,
      current_node: d.current_node,
      actionable: d.actionable,
      actionable_reason: d.actionable_reason,
      content_version: d.content_version,
      account: d.account,
    };
  }

  async fillAndApprove(requestId: string, opinion: string, onBeforeClick: () => void): Promise<Record<string, unknown>> {
    return this.lease.run(`submit:${requestId}`, async () => {
      let page: Page;
      let targetId: string;
      try {
        ({ page, targetId } = await this.requestPage(requestId, false));
        this.assertIdentity(page, requestId);
      } catch (e) {
        throw new SubmitStageError("before_click", e instanceof Error ? e.message : String(e));
      }
      let actionKind: "approve" | "read_only" = "approve";
      try {
        const approveCount = await page.getByRole("button", { name: APPROVE_BUTTON_RE }).count();
        const readOnlyCount = approveCount === 0 ? await page.getByRole("button", { name: READ_ONLY_BUTTON_RE }).count() : 0;
        if (approveCount === 1) {
          actionKind = "approve";
        } else if (approveCount === 0 && readOnlyCount === 1) {
          actionKind = "read_only";
        } else {
          throw new SubmitStageError(
            "before_click",
            `未找到唯一的“批准/提交”或“已阅”按钮（approve=${approveCount}, read_only=${readOnlyCount}），未点击`,
          );
        }
        if (actionKind === "approve") {
          const ed = await this.waitEditor(page);
          if (!ed.frame) throw new SubmitStageError("before_click", ed.reason);
          const editor = ed.frame.locator(EDITOR_SELECTOR);
          if ((await editor.count()) !== 1) throw new SubmitStageError("before_click", "意见编辑器数量不是 1");
          this.session.markDirty(targetId, true);
          await editor.fill(opinion, { timeout: 10_000 });
          const back = await editor.innerText({ timeout: 5_000 });
          if (editorEquivalent(back) !== editorEquivalent(normalizeOpinion(opinion))) {
            await editor.fill("", { timeout: 5_000 }).catch(() => undefined);
            throw new SubmitStageError("before_click", "编辑器回读与冻结意见不一致，已清空，未点击批准");
          }
        } else {
          this.session.markDirty(targetId, true);
          log.info("submitting circulated doc via read-only button (no opinion entered)", { request_id: requestId });
        }
      } catch (e) {
        if (e instanceof SubmitStageError) throw e;
        throw new SubmitStageError("before_click", e instanceof Error ? e.message.split("\n")[0]! : String(e));
      }

      // 点击后观察：原生对话框（Playwright 默认会自动“取消”，必须显式处理）、页内弹窗、OA 发出的写请求
      const obs: { dialogs: { type: string; message: string; action: string }[]; requests: { path: string; status: number }[]; modal: string | null; page_closed: boolean } = { dialogs: [], requests: [], modal: null, page_closed: false };
      const onDialog = async (d: import("playwright-core").Dialog) => {
        const message = d.message().slice(0, 200);
        const accept = d.type() === "alert" || (d.type() === "confirm" && CONFIRM_ACCEPT.test(message) && !CONFIRM_REJECT.test(message));
        obs.dialogs.push({ type: d.type(), message, action: accept ? "accept" : "dismiss" });
        await (accept ? d.accept() : d.dismiss()).catch(() => undefined);
      };
      const onResponse = (r: Response) => {
        try {
          const u = new URL(r.url());
          if (r.request().method() === "POST" && u.pathname.startsWith("/api/workflow/") && !/loadForm|getRequestLogList|rightMenu|label|Attention|communication|loadAssgin/.test(u.pathname)) obs.requests.push({ path: u.pathname, status: r.status() });
        } catch {
          /* ignore */
        }
      };
      page.on("dialog", onDialog);
      page.on("response", onResponse);
      page.once("close", () => (obs.page_closed = true));
      // 后台标签页的动画帧会被浏览器暂停，点击前的“稳定”检查可能一直等不到；先把本页切到前台
      await page.bringToFront().catch(() => undefined);
      onBeforeClick();
      const btn = page.getByRole("button", { name: actionKind === "read_only" ? READ_ONLY_BUTTON_RE : APPROVE_BUTTON_RE });
      try {
        try {
          await btn.click({ timeout: 10_000, noWaitAfter: true });
        } catch (e) {
          // 只在“等待稳定”超时（未点下）时兜底：按钮可见、可用且按钮中心没有被遮挡，才直接点击一次
          if (!(e instanceof Error) || !/Timeout/.test(e.message)) throw e;
          const clear = await btn
            .evaluate((el) => {
              const b = el as HTMLButtonElement;
              b.scrollIntoView({ block: "center" });
              const r = b.getBoundingClientRect();
              const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return !b.disabled && r.width > 0 && r.height > 0 && (top === b || b.contains(top));
            })
            .catch(() => false);
          if (!clear) throw e;
          log.warn("approve click: stability wait timed out, button clear; clicking directly", { request_id: requestId });
          await btn.click({ force: true, timeout: 5_000, noWaitAfter: true });
        }
      } catch (e) {
        page.off("response", onResponse);
        throw new SubmitStageError("after_click", e instanceof Error ? e.message.split("\n")[0]! : String(e));
      }
      const until = Date.now() + this.config.submission.post_click_observe_ms;
      while (Date.now() < until && !obs.page_closed) {
        await page.waitForTimeout(400).catch(() => undefined);
        if (obs.page_closed) break;
        const modal = (await page.evaluate(MODAL_PROBE_JS).catch(() => null)) as string | null;
        if (modal) obs.modal = modal;
      }
      page.off("response", onResponse);
      if (obs.modal && SUCCESS_MODAL.test(obs.modal)) {
        // OA 的“流程处理成功”提示：只作辅助证据，最终仍以签字记录核验为准；页面在核验成功后由服务关闭
        this.session.markDirty(targetId, false);
        return { ...obs, success_modal: true };
      }
      if (obs.modal && !obs.page_closed) {
        // 页内弹窗（如选择下一节点处理人）不由服务代为操作：保留页面供人工处理
        throw Object.assign(new SubmitStageError("after_click", `OA 弹出了需要人工处理的对话框：${obs.modal.slice(0, 120)}；页面已保留在 Chrome 中，请人工完成或取消后再用 get_submission_status 核验`), { observation: obs });
      }
      if (obs.dialogs.some((d) => d.action === "dismiss")) {
        this.session.markDirty(targetId, false);
        throw Object.assign(new SubmitStageError("after_click", `OA 的确认对话框不在自动确认范围内，已取消：${obs.dialogs.map((d) => d.message).join("；")}`), { observation: obs });
      }
      this.session.markDirty(targetId, false);
      return obs;
    });
  }

  /** 核验成功后关闭本服务为该公文打开的页面（含提交后被 OA 跳转到的页）。只动自有页。 */
  async releasePages(requestId: string): Promise<void> {
    await this.lease.run(`release:${requestId}`, async () => {
      for (const row of this.session.ownedTargets()) {
        if (row.request_id !== requestId) continue;
        const page = await this.session.pageByTargetId(row.target_id);
        if (page) await page.close({ runBeforeUnload: false }).catch(() => undefined);
        this.store.db.prepare("DELETE FROM owned_pages WHERE target_id = ?").run(row.target_id);
      }
    });
  }

  /** 核验用独立的自有页：不关闭、不刷新提交所在的页面。 */
  private async verifyRead(requestId: string): Promise<DocumentRead> {
    const { page, targetId } = await this.session.newOwnedPage("verify", requestId);
    try {
      this.attachCapture(page);
      await this.navigate(page, requestUrl(this.config, requestId));
      await this.waitForm(page);
      this.assertIdentity(page, requestId);
      return await this.buildRead(requestId, page, 60_000);
    } finally {
      await page.close().catch(() => undefined);
      this.store.db.prepare("DELETE FROM owned_pages WHERE target_id = ?").run(targetId);
    }
  }

  /**
   * 只读核验：新开自有页重新打开公文，在签字意见记录中查找【本账号 ID + 意见原文 + 提交开始之后的时间】。
   * succeeded 需同时满足：找到该记录、且本人已不可办理。没有接口数据时只用页面文字做弱核验，最多得出 unknown。
   */
  async verify(requestId: string, opinion: string, account: Account | null, sinceMs: number): Promise<VerifyOutcome> {
    return this.lease.run(`verify:${requestId}`, async () => {
      let read: DocumentRead;
      try {
        read = await this.verifyRead(requestId);
      } catch (e) {
        if (e instanceof OaError && e.code === "DOCUMENT_NOT_FOUND") return { result: "unknown", evidence: { error: "公文已无法打开（可能已办结且无查看权限），需人工核对" } };
        return { result: "unknown", evidence: { error: e instanceof Error ? e.message : String(e) } };
      }
      const target = editorEquivalent(normalizeOpinion(opinion)).replace(/\s+/g, "");
      const skew = 5 * 60_000;
      const checked_at = new Date().toISOString();
      if (read.opinions) {
        const match = read.opinions.find((o) => {
          const sameText = editorEquivalent(o.text).replace(/\s+/g, "") === target;
          const sameUser = account ? o.user_id === account.id : false;
          const t = oaTimeMs(o.at);
          const recent = t === null ? false : t >= sinceMs - skew;
          return sameText && sameUser && recent;
        });
        const evidence = { source: "getRequestLogList", matched_log_id: match?.log_id ?? null, matched_at: match?.at ?? null, still_actionable: read.actionable, operations: read.operations, checked_at };
        if (match && !read.actionable) return { result: "succeeded", evidence };
        // 传阅件点击“已阅”后可能不产生带意见文字的签字日志，只记录本人已不可再办理
        if (!read.actionable && !match) {
          const readOnlyDone = read.opinions.some((o) => {
            const sameUser = account ? o.user_id === account.id : false;
            const t = oaTimeMs(o.at);
            return sameUser && t !== null && t >= sinceMs - skew && (o.text.trim() === "" || /已阅|阅知/.test(o.operation ?? ""));
          });
          if (readOnlyDone) return { result: "succeeded", evidence: { ...evidence, read_only_done: true } };
        }
        if (!match && read.actionable) return { result: "not_submitted", evidence };
        return { result: "unknown", evidence };
      }
      const found = (read.opinions_text ?? "").replace(/\s+/g, "").includes(target);
      return { result: found || !read.actionable ? "unknown" : "not_submitted", evidence: { source: "dom_text", opinion_found: found, still_actionable: read.actionable, checked_at } };
    });
  }
}

/** 从表单文本中截取意见区（从第一个标记开始）。 */
export function extractSection(text: string, markers: string[], maxChars: number): string | null {
  let idx = -1;
  for (const m of markers) {
    const i = text.indexOf(m);
    if (i >= 0 && (idx < 0 || i < idx)) idx = i;
  }
  return idx < 0 ? null : text.slice(idx, idx + maxChars);
}

function findTime(s: string): string | null {
  const m = /(\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2}(?::\d{2})?)?)/.exec(s);
  return m ? m[1]! : null;
}

function parseFilename(cd: string | null): string | null {
  if (!cd) return null;
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(cd);
  if (star) {
    try {
      return decodeURIComponent(star[1]!.replace(/"/g, ""));
    } catch {
      /* ignore */
    }
  }
  const m = /filename="?([^";]+)"?/i.exec(cd);
  return m ? m[1]! : null;
}

/** OA 提交成功后的提示框文字 */
const SUCCESS_MODAL = /流程处理成功|提交成功|办理成功|操作成功/;

/** 只确认“是否提交/批准”类原生确认框；涉及退回、删除等一律取消。 */
const CONFIRM_ACCEPT = /(确定|确认|是否).{0,15}(提交|批准|办理)/;
const CONFIRM_REJECT = /退回|删除|作废|撤回|撤销|强制归档/;

/** 只读：页面上可见的弹窗（antd Modal / 泛微 Dialog）文字。 */
const MODAL_PROBE_JS = `(() => {
  const els = [...document.querySelectorAll('.ant-modal-wrap, .ant-modal, .wea-dialog, .ant-confirm, [role=dialog]')].filter(e => e.offsetParent !== null || getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().height > 0);
  const t = els.map(e => (e.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean).join(' | ');
  return t ? t.slice(0, 300) : null;
})()`;

/** 只读：门户待办链接（a[data-requestid]），带所在行文字以便取时间。 */
const PENDING_PROBE_JS = `(() => {
  const out = [];
  for (const a of document.querySelectorAll('a[data-requestid]')) {
    if (a.offsetParent === null) continue;
    const id = a.getAttribute('data-requestid');
    if (!/^\\d{4,12}$/.test(id || '')) continue;
    const row = a.closest('tr, li, .wea-list-item, [class*=row]') || a.parentElement;
    out.push({ request_id: id, title: (a.getAttribute('title') || a.textContent || '').trim().slice(0, 300), row_text: (row && row.innerText || '').replace(/\\s+/g, ' ').slice(0, 400) });
  }
  return out;
})()`;

/** 只读：门户上“待办事项(99+)”之类的计数原文。 */
const PENDING_BADGE_JS = `(() => {
  const t = (document.body && document.body.innerText) || '';
  const m = /待办(?:事项)?\\s*[（(]\\s*(\\d{1,5}\\+?)\\s*[)）]/.exec(t);
  return m ? m[1] : null;
})()`;
