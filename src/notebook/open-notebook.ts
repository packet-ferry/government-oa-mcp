// Open Notebook (lfnovo/open-notebook) v1 REST API 客户端适配器。
// 支持 Bearer 鉴权、SSE 流式对话/全局问答、multipart 文件上传与 Range 音频流代理。
import { readSecret } from "../agent/llm.js";
import { OaError } from "../core/errors.js";
import type {
  AudioProxyResponse,
  CreateSourceFileInput,
  CreateSourceTextInput,
  CreateSourceUrlInput,
  KBChatMessage,
  KBChatSession,
  KBCitation,
  KBNote,
  KBPodcastEpisode,
  NotebookProvider,
  NotebookSearchHit,
  NotebookSource,
  NotebookSourceDetail,
  NotebookSummary,
} from "./types.js";

export interface OpenNotebookClientOptions {
  baseUrl: string;
  passwordEnv?: string;
  password?: string;
  timeoutMs?: number;
}

type Rec = Record<string, unknown>;

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : v == null ? fallback : String(v);
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function mapSourceStatus(raw: unknown): NotebookSource["status"] {
  const s = str(raw).toLowerCase();
  if (s === "failed" || s === "error") return "failed";
  if (s === "running" || s === "processing" || s === "in_progress") return "processing";
  if (s === "new" || s === "queued" || s === "pending") return "queued";
  return "ready";
}

function mapSourceType(r: Rec): NotebookSource["source_type"] {
  const t = str(r["type"] ?? r["source_type"]).toLowerCase();
  if (t.includes("link") || t.includes("url") || (r["asset"] && typeof (r["asset"] as Rec)["url"] === "string")) return "link";
  if (t.includes("upload") || t.includes("file") || (r["asset"] && typeof (r["asset"] as Rec)["file_path"] === "string")) return "upload";
  if (t.includes("note")) return "note";
  if (t.includes("text") || r["full_text"]) return "text";
  return "unknown";
}

function mapNotebook(r: Rec): NotebookSummary {
  return {
    id: str(r["id"]),
    name: str(r["name"] ?? r["title"]),
    description: str(r["description"]),
    archived: Boolean(r["archived"]),
    source_count: num(r["source_count"] ?? (Array.isArray(r["sources"]) ? r["sources"].length : 0)),
    note_count: num(r["note_count"] ?? (Array.isArray(r["notes"]) ? r["notes"].length : 0)),
    created_at: r["created"] ? str(r["created"]) : r["created_at"] ? str(r["created_at"]) : undefined,
    updated_at: r["updated"] ? str(r["updated"]) : r["updated_at"] ? str(r["updated_at"]) : undefined,
  };
}

function mapSource(r: Rec, fallbackNotebookId?: string): NotebookSource {
  const notebooks = Array.isArray(r["notebooks"])
    ? (r["notebooks"] as unknown[]).map((x) => (typeof x === "string" ? x : str((x as Rec)?.["id"]))).filter(Boolean)
    : fallbackNotebookId
      ? [fallbackNotebookId]
      : [];
  return {
    id: str(r["id"]),
    notebook_ids: notebooks,
    title: str(r["title"] ?? r["name"] ?? "未命名来源"),
    source_type: mapSourceType(r),
    status: mapSourceStatus(r["status"] ?? r["command_status"]),
    created_at: r["created"] ? str(r["created"]) : r["created_at"] ? str(r["created_at"]) : undefined,
    updated_at: r["updated"] ? str(r["updated"]) : r["updated_at"] ? str(r["updated_at"]) : undefined,
  };
}

function mapNote(r: Rec, fallbackNotebookId?: string): KBNote {
  const rawType = str(r["note_type"] ?? r["type"]).toLowerCase();
  return {
    id: str(r["id"]),
    notebook_id: r["notebook_id"] ? str(r["notebook_id"]) : fallbackNotebookId ?? null,
    title: str(r["title"] ?? "未命名笔记"),
    content: str(r["content"]),
    note_type: rawType === "ai" ? "ai" : "human",
    created_at: r["created"] ? str(r["created"]) : r["created_at"] ? str(r["created_at"]) : undefined,
    updated_at: r["updated"] ? str(r["updated"]) : r["updated_at"] ? str(r["updated_at"]) : undefined,
  };
}

function mapPodcast(r: Rec): KBPodcastEpisode {
  const rawStatus = str(r["status"] ?? r["job_status"] ?? (r["audio_file"] ? "completed" : "queued")).toLowerCase();
  const status: KBPodcastEpisode["status"] =
    rawStatus === "completed" || rawStatus === "done" || rawStatus === "ready"
      ? "completed"
      : rawStatus === "failed" || rawStatus === "error"
        ? "failed"
        : rawStatus === "running" || rawStatus === "processing"
          ? "running"
          : "queued";
  const id = str(r["id"] ?? r["episode_id"] ?? r["job_id"]);
  const hasAudio = Boolean(r["audio_file"] || r["audio_url"] || status === "completed");
  return {
    id,
    name: str(r["name"] ?? r["episode_name"] ?? r["title"] ?? "音频简报"),
    notebook_id: r["notebook_id"] ? str(r["notebook_id"]) : null,
    status,
    audio_available: hasAudio && status === "completed",
    audio_url: hasAudio && id ? `/api/kb/podcasts/${encodeURIComponent(id)}/audio` : null,
    error: r["error"] ? str(r["error"]) : r["error_message"] ? str(r["error_message"]) : null,
    created_at: r["created"] ? str(r["created"]) : r["created_at"] ? str(r["created_at"]) : undefined,
  };
}

/** 从文本中抽取 Open Notebook 风格的引用标记（如 [source:xxx] 或 [1]）及结构化引用列表。 */
function extractCitations(rawCitations: unknown, answerText: string): KBCitation[] {
  const out: KBCitation[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rawCitations)) {
    for (const item of rawCitations) {
      if (!item || typeof item !== "object") continue;
      const r = item as Rec;
      const sid = str(r["source_id"] ?? r["id"] ?? r["document_id"]);
      if (!sid || seen.has(sid)) continue;
      seen.add(sid);
      out.push({
        index: out.length + 1,
        source_id: sid,
        title: str(r["title"] ?? r["source_title"] ?? sid),
        excerpt: str(r["excerpt"] ?? r["snippet"] ?? r["content"] ?? "").slice(0, 600),
        location: r["location"] ? str(r["location"]) : null,
      });
    }
  }
  // 兼容 Open Notebook 在正文中内联的 [source:xxx] / [note:xxx] 引用
  const re = /\[(source:[a-zA-Z0-9_-]+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(answerText)) !== null) {
    const sid = m[1]!;
    if (seen.has(sid)) continue;
    seen.add(sid);
    out.push({ index: out.length + 1, source_id: sid, title: sid, excerpt: "" });
  }
  return out;
}

export class OpenNotebookClient implements NotebookProvider {
  readonly name = "open-notebook";
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly opts: OpenNotebookClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 120_000;
  }

  private authHeaders(): Record<string, string> {
    const pwd =
      this.opts.password ??
      (this.opts.passwordEnv ? process.env[this.opts.passwordEnv] || readSecret(this.opts.passwordEnv) : undefined);
    return pwd ? { Authorization: `Bearer ${pwd}` } : {};
  }

  private async request(
    p: string,
    init: RequestInit & { timeoutMs?: number } = {},
  ): Promise<Response> {
    const url = `${this.baseUrl}${p.startsWith("/") ? p : `/${p}`}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? this.timeoutMs);
    if (init.signal) {
      if (init.signal.aborted) ctrl.abort();
      else init.signal.addEventListener("abort", () => ctrl.abort(), { once: true });
    }
    try {
      const headers = new Headers(init.headers);
      for (const [k, v] of Object.entries(this.authHeaders())) {
        if (!headers.has(k)) headers.set(k, v);
      }
      return await fetch(url, { ...init, headers, signal: ctrl.signal });
    } catch (e) {
      throw new OaError("INTERNAL", `连接 Open Notebook 失败（${url}）：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async json<T>(p: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await this.request(p, { ...init, headers });
    if (!res.ok) {
      const txt = (await res.text().catch(() => "")).slice(0, 300);
      throw new OaError(
        res.status === 401 || res.status === 403 ? "LOGIN_REQUIRED" : res.status === 404 ? "INVALID_ARGUMENT" : "INTERNAL",
        `Open Notebook 接口错误（${res.status} ${p}）：${txt || res.statusText}`,
      );
    }
    if (res.status === 204) return undefined as T;
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.includes("json")) {
      const txt = await res.text();
      return (txt ? JSON.parse(txt) : undefined) as T;
    }
    return (await res.json()) as T;
  }

  async health(): Promise<{ ok: boolean; error?: string }> {
    try {
      const res = await this.request("/health", { method: "GET", timeoutMs: 5_000 });
      if (res.ok) return { ok: true };
      // 某些版本没有 /health，用 /api/notebooks 探测
      const res2 = await this.request("/api/notebooks", { method: "GET", timeoutMs: 5_000 });
      return res2.ok ? { ok: true } : { ok: false, error: `HTTP ${res2.status}` };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async listNotebooks(): Promise<NotebookSummary[]> {
    const rows = await this.json<unknown>("/api/notebooks");
    const list = Array.isArray(rows) ? rows : Array.isArray((rows as Rec)?.["notebooks"]) ? ((rows as Rec)["notebooks"] as unknown[]) : [];
    return list.filter((x): x is Rec => !!x && typeof x === "object").map(mapNotebook);
  }

  async createNotebook(name: string, description = ""): Promise<NotebookSummary> {
    const r = await this.json<Rec>("/api/notebooks", { method: "POST", body: JSON.stringify({ name, description }) });
    return mapNotebook(r);
  }

  async updateNotebook(id: string, patch: { name?: string; description?: string; archived?: boolean }): Promise<NotebookSummary> {
    const r = await this.json<Rec>(`/api/notebooks/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(patch) });
    return mapNotebook(r);
  }

  async deleteNotebook(id: string): Promise<void> {
    await this.json<void>(`/api/notebooks/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async listSources(notebookId?: string): Promise<NotebookSource[]> {
    const out: NotebookSource[] = [];
    const pageSize = 100; // Open Notebook enforces limit <= 100
    for (let offset = 0; offset < 500; offset += pageSize) {
      const q = notebookId
        ? `?notebook_id=${encodeURIComponent(notebookId)}&limit=${pageSize}&offset=${offset}`
        : `?limit=${pageSize}&offset=${offset}`;
      const rows = await this.json<unknown>(`/api/sources${q}`);
      const list = Array.isArray(rows) ? rows : Array.isArray((rows as Rec)?.["sources"]) ? ((rows as Rec)["sources"] as unknown[]) : [];
      const mapped = list.filter((x): x is Rec => !!x && typeof x === "object").map((r) => mapSource(r, notebookId));
      out.push(...mapped);
      if (mapped.length < pageSize) break;
    }
    return out;
  }

  async getSource(sourceId: string): Promise<NotebookSourceDetail> {
    const r = await this.json<Rec>(`/api/sources/${encodeURIComponent(sourceId)}`);
    const base = mapSource(r);
    const asset = (r["asset"] && typeof r["asset"] === "object" ? (r["asset"] as Rec) : null);
    let insights: NotebookSourceDetail["insights"] = [];
    if (Array.isArray(r["insights"])) {
      insights = (r["insights"] as Rec[]).map((x) => ({
        id: str(x["id"]),
        insight_type: str(x["insight_type"] ?? x["type"]),
        content: str(x["content"]),
      }));
    } else {
      try {
        const ins = await this.json<unknown>(`/api/sources/${encodeURIComponent(sourceId)}/insights`, { timeoutMs: 10_000 });
        if (Array.isArray(ins)) {
          insights = (ins as Rec[]).map((x) => ({
            id: str(x["id"]),
            insight_type: str(x["insight_type"] ?? x["type"]),
            content: str(x["content"]),
          }));
        }
      } catch {
        /* optional */
      }
    }
    return {
      ...base,
      full_text: str(r["full_text"] ?? r["content"]),
      topics: Array.isArray(r["topics"]) ? (r["topics"] as unknown[]).map((x) => str(x)).filter(Boolean) : [],
      insights,
      url: asset?.["url"] ? str(asset["url"]) : null,
    };
  }

  async createTextSource(input: CreateSourceTextInput): Promise<NotebookSource> {
    const r = await this.json<Rec>("/api/sources/json", {
      method: "POST",
      body: JSON.stringify({
        type: "text",
        title: input.title,
        content: input.content,
        notebooks: [input.notebook_id],
        embed: true,
        async_processing: false,
      }),
    });
    return mapSource(r, input.notebook_id);
  }

  async createUrlSource(input: CreateSourceUrlInput): Promise<NotebookSource> {
    const r = await this.json<Rec>("/api/sources/json", {
      method: "POST",
      body: JSON.stringify({
        type: "link",
        url: input.url,
        ...(input.title ? { title: input.title } : {}),
        notebooks: [input.notebook_id],
        embed: true,
        async_processing: true,
      }),
    });
    return mapSource(r, input.notebook_id);
  }

  async createFileSource(input: CreateSourceFileInput): Promise<NotebookSource> {
    const form = new FormData();
    form.set("type", "upload");
    form.set("notebooks", JSON.stringify([input.notebook_id]));
    form.set("embed", "true");
    form.set("async_processing", "true");
    if (input.title) form.set("title", input.title);
    const ab = new ArrayBuffer(input.data.byteLength);
    new Uint8Array(ab).set(input.data);
    form.set("file", new Blob([ab], { type: input.mime_type || "application/octet-stream" }), input.filename);
    const r = await this.json<Rec>("/api/sources", { method: "POST", body: form });
    return mapSource(r, input.notebook_id);
  }

  async updateSource(sourceId: string, patch: { title?: string; content?: string; topics?: string[] }): Promise<NotebookSource> {
    const payload: Rec = {};
    if (patch.title !== undefined) payload["title"] = patch.title;
    if (patch.topics !== undefined) payload["topics"] = patch.topics;
    const r = await this.json<Rec>(`/api/sources/${encodeURIComponent(sourceId)}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    return mapSource(r);
  }

  async linkSourceToNotebook(notebookId: string, sourceId: string): Promise<void> {
    await this.json<unknown>(`/api/notebooks/${encodeURIComponent(notebookId)}/sources/${encodeURIComponent(sourceId)}`, {
      method: "POST",
    });
  }

  async unlinkSourceFromNotebook(notebookId: string, sourceId: string): Promise<void> {
    await this.json<unknown>(`/api/notebooks/${encodeURIComponent(notebookId)}/sources/${encodeURIComponent(sourceId)}`, {
      method: "DELETE",
    });
  }

  async deleteSource(sourceId: string): Promise<void> {
    await this.json<void>(`/api/sources/${encodeURIComponent(sourceId)}`, { method: "DELETE" });
  }

  async listSessions(notebookId: string): Promise<KBChatSession[]> {
    const rows = await this.json<unknown>(`/api/chat/sessions?notebook_id=${encodeURIComponent(notebookId)}`);
    const list = Array.isArray(rows) ? rows : Array.isArray((rows as Rec)?.["sessions"]) ? ((rows as Rec)["sessions"] as unknown[]) : [];
    return list
      .filter((x): x is Rec => !!x && typeof x === "object")
      .map((r) => ({
        id: str(r["id"]),
        notebook_id: r["notebook_id"] ? str(r["notebook_id"]) : notebookId,
        title: str(r["title"] ?? "新对话"),
        created_at: r["created"] ? str(r["created"]) : r["created_at"] ? str(r["created_at"]) : undefined,
        updated_at: r["updated"] ? str(r["updated"]) : r["updated_at"] ? str(r["updated_at"]) : undefined,
      }));
  }

  async createSession(notebookId: string, title = "新对话"): Promise<KBChatSession> {
    const r = await this.json<Rec>("/api/chat/sessions", {
      method: "POST",
      body: JSON.stringify({ notebook_id: notebookId, title }),
    });
    return {
      id: str(r["id"]),
      notebook_id: r["notebook_id"] ? str(r["notebook_id"]) : notebookId,
      title: str(r["title"] ?? title),
      created_at: r["created"] ? str(r["created"]) : undefined,
      updated_at: r["updated"] ? str(r["updated"]) : undefined,
      messages: [],
    };
  }

  async getSession(sessionId: string): Promise<KBChatSession> {
    const r = await this.json<Rec>(`/api/chat/sessions/${encodeURIComponent(sessionId)}`);
    const rawMsgs = Array.isArray(r["messages"]) ? (r["messages"] as Rec[]) : [];
    const messages: KBChatMessage[] = rawMsgs.map((m, idx) => {
      const role = str(m["type"] ?? m["role"]).toLowerCase() === "human" || str(m["role"]).toLowerCase() === "user" ? "user" : "assistant";
      const content = str(m["content"]);
      return {
        id: str(m["id"] ?? `${sessionId}_${idx}`),
        role,
        content,
        citations: role === "assistant" ? extractCitations(m["citations"], content) : undefined,
        created_at: m["timestamp"] ? str(m["timestamp"]) : m["created_at"] ? str(m["created_at"]) : undefined,
      };
    });
    return {
      id: str(r["id"] ?? sessionId),
      notebook_id: r["notebook_id"] ? str(r["notebook_id"]) : null,
      title: str(r["title"] ?? "对话"),
      created_at: r["created"] ? str(r["created"]) : undefined,
      updated_at: r["updated"] ? str(r["updated"]) : undefined,
      messages,
    };
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.json<void>(`/api/chat/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  }

  private async readStreamOrJson(
    res: Response,
    onDelta?: (chunk: string) => void,
  ): Promise<{ answer: string; citations: KBCitation[] }> {
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (ct.includes("text/event-stream") && res.body) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let answer = "";
      let rawCitations: unknown = undefined;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const ev = JSON.parse(payload) as Rec;
            const delta =
              typeof ev["delta"] === "string"
                ? ev["delta"]
                : typeof ev["content"] === "string"
                  ? ev["content"]
                  : typeof ev["token"] === "string"
                    ? ev["token"]
                    : typeof ev["answer"] === "string" && !answer
                      ? ev["answer"]
                      : "";
            if (delta) {
              answer += delta;
              onDelta?.(delta);
            }
            if (ev["final_answer"] && typeof ev["final_answer"] === "string") {
              const fa = ev["final_answer"] as string;
              if (!answer) {
                answer = fa;
                onDelta?.(fa);
              }
            }
            if (Array.isArray(ev["citations"])) rawCitations = ev["citations"];
          } catch {
            answer += payload;
            onDelta?.(payload);
          }
        }
      }
      return { answer: answer.trim(), citations: extractCitations(rawCitations, answer) };
    }
    const data = (await res.json()) as Rec;
    let answer = "";
    let rawCitations: unknown = data["citations"];
    if (typeof data["answer"] === "string") {
      answer = data["answer"];
    } else if (typeof data["response"] === "string") {
      answer = data["response"];
    } else if (Array.isArray(data["messages"])) {
      const msgs = data["messages"] as Rec[];
      const lastAi = [...msgs].reverse().find((m) => str(m["type"] ?? m["role"]).toLowerCase() !== "human" && str(m["role"]).toLowerCase() !== "user");
      answer = lastAi ? str(lastAi["content"]) : "";
      if (!rawCitations && lastAi?.["citations"]) rawCitations = lastAi["citations"];
    }
    if (answer) onDelta?.(answer);
    return { answer: answer.trim(), citations: extractCitations(rawCitations, answer) };
  }

  async executeChat(
    input: {
      session_id: string;
      notebook_id: string;
      message: string;
      source_ids?: string[];
      note_ids?: string[];
    },
    onDelta?: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<{ answer: string; citations: KBCitation[] }> {
    // 1. 构建 Open Notebook /api/chat/execute 必需的 context 对象
    const contextConfig = {
      sources: Object.fromEntries((input.source_ids ?? []).map((id) => [id, "full content"])),
      notes: Object.fromEntries((input.note_ids ?? []).map((id) => [id, "full content"])),
    };
    let contextPayload: Record<string, unknown> = { sources: [], notes: [] };
    if ((input.source_ids?.length ?? 0) > 0 || (input.note_ids?.length ?? 0) > 0) {
      try {
        const ctxRes = await this.json<Rec>("/api/chat/context", {
          method: "POST",
          body: JSON.stringify({ notebook_id: input.notebook_id, context_config: contextConfig }),
          signal,
        });
        if (ctxRes["context"] && typeof ctxRes["context"] === "object") {
          contextPayload = ctxRes["context"] as Record<string, unknown>;
        }
      } catch {
        /* 保持空上下文兜底，避免 422 */
      }
    }

    const body = JSON.stringify({
      session_id: input.session_id,
      message: input.message,
      context: contextPayload,
    });

    const res = await this.request("/api/chat/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream, application/json" },
      body,
      signal,
    });
    if (!res.ok) {
      const txt = (await res.text().catch(() => "")).slice(0, 300);
      throw new OaError("INTERNAL", `Open Notebook 对话失败（${res.status}）：${txt || res.statusText}`);
    }
    return this.readStreamOrJson(res, onDelta);
  }

  private async resolveDefaultChatModel(): Promise<string> {
    try {
      const defs = await this.json<Rec>("/api/models/defaults", { timeoutMs: 10_000 });
      const id = str(defs["default_chat_model"] ?? defs["large_context_model"] ?? defs["default_transformation_model"]);
      if (id) return id;
    } catch {
      /* fallback to model list */
    }
    const models = await this.json<unknown>("/api/models", { timeoutMs: 10_000 });
    const list = Array.isArray(models) ? (models as Rec[]) : [];
    const lang = list.find((m) => str(m["type"]).toLowerCase() === "language") ?? list[0];
    const id = lang ? str(lang["id"]) : "";
    if (!id) throw new OaError("CONFIG_INVALID", "Open Notebook 尚未配置默认对话模型，请先在后台设置模型与凭据");
    return id;
  }

  async search(query: string, opts: { limit?: number; notebook_id?: string } = {}): Promise<NotebookSearchHit[]> {
    const r = await this.json<Rec>("/api/search", {
      method: "POST",
      body: JSON.stringify({
        query,
        type: "vector",
        limit: opts.limit ?? 10,
        search_sources: true,
        search_notes: true,
        ...(opts.notebook_id ? { notebook_id: opts.notebook_id } : {}),
      }),
    });
    const list = Array.isArray(r["results"]) ? (r["results"] as Rec[]) : Array.isArray(r) ? (r as unknown as Rec[]) : [];
    return list.map((item) => {
      const id = str(item["id"] ?? item["parent_id"] ?? item["source_id"]);
      const sourceId = str(item["parent_id"] ?? item["source_id"] ?? id);
      const rawKind = str(item["type"] ?? item["kind"]).toLowerCase();
      return {
        id,
        source_id: sourceId,
        title: str(item["title"] ?? item["name"] ?? sourceId),
        snippet: str(item["matches"] ?? item["content"] ?? item["snippet"] ?? "").slice(0, 600),
        score: num(item["relevance"] ?? item["similarity"] ?? item["score"], 0),
        kind: rawKind.includes("note") ? "note" : rawKind.includes("insight") ? "insight" : "source",
      };
    });
  }

  async askGlobal(
    question: string,
    onDelta?: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<{ answer: string; citations: KBCitation[] }> {
    const modelId = await this.resolveDefaultChatModel();
    const res = await this.request("/api/search/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream, application/json" },
      body: JSON.stringify({
        question,
        strategy_model: modelId,
        answer_model: modelId,
        final_answer_model: modelId,
      }),
      signal,
    });
    if (!res.ok) {
      const txt = (await res.text().catch(() => "")).slice(0, 300);
      throw new OaError("INTERNAL", `Open Notebook 全局问答失败（${res.status}）：${txt || res.statusText}`);
    }
    return this.readStreamOrJson(res, onDelta);
  }

  async listNotes(notebookId?: string): Promise<KBNote[]> {
    const q = notebookId ? `?notebook_id=${encodeURIComponent(notebookId)}` : "";
    const rows = await this.json<unknown>(`/api/notes${q}`);
    const list = Array.isArray(rows) ? rows : Array.isArray((rows as Rec)?.["notes"]) ? ((rows as Rec)["notes"] as unknown[]) : [];
    return list.filter((x): x is Rec => !!x && typeof x === "object").map((r) => mapNote(r, notebookId));
  }

  async createNote(input: { notebook_id: string; title: string; content: string; note_type?: "human" | "ai" }): Promise<KBNote> {
    const r = await this.json<Rec>("/api/notes", {
      method: "POST",
      body: JSON.stringify({
        notebook_id: input.notebook_id,
        title: input.title,
        content: input.content,
        note_type: input.note_type ?? "human",
      }),
    });
    return mapNote(r, input.notebook_id);
  }

  async updateNote(noteId: string, patch: { title?: string; content?: string }): Promise<KBNote> {
    const r = await this.json<Rec>(`/api/notes/${encodeURIComponent(noteId)}`, {
      method: "PUT",
      body: JSON.stringify(patch),
    });
    return mapNote(r);
  }

  async deleteNote(noteId: string): Promise<void> {
    await this.json<void>(`/api/notes/${encodeURIComponent(noteId)}`, { method: "DELETE" });
  }

  async listPodcasts(): Promise<KBPodcastEpisode[]> {
    let rows: unknown;
    try {
      rows = await this.json<unknown>("/api/podcasts/episodes");
    } catch {
      rows = await this.json<unknown>("/api/podcasts");
    }
    const list = Array.isArray(rows) ? rows : Array.isArray((rows as Rec)?.["episodes"]) ? ((rows as Rec)["episodes"] as unknown[]) : [];
    return list.filter((x): x is Rec => !!x && typeof x === "object").map(mapPodcast);
  }

  async generatePodcast(input: {
    notebook_id?: string;
    source_ids?: string[];
    episode_name: string;
    instructions?: string;
    episode_profile?: string;
    speaker_profile?: string;
  }): Promise<KBPodcastEpisode> {
    let episodeProfile = input.episode_profile;
    let speakerProfile = input.speaker_profile;
    if (!episodeProfile) {
      const eps = await this.json<unknown>("/api/episode-profiles", { timeoutMs: 10_000 }).catch(() => []);
      const first = Array.isArray(eps) ? (eps[0] as Rec | undefined) : undefined;
      episodeProfile = first ? str(first["name"] ?? first["id"]) : undefined;
      if (!speakerProfile && first?.["speaker_config"]) speakerProfile = str(first["speaker_config"]);
    }
    if (!speakerProfile) {
      const sps = await this.json<unknown>("/api/speaker-profiles", { timeoutMs: 10_000 }).catch(() => []);
      const first = Array.isArray(sps) ? (sps[0] as Rec | undefined) : undefined;
      speakerProfile = first ? str(first["name"] ?? first["id"]) : undefined;
    }
    if (!episodeProfile || !speakerProfile) {
      throw new OaError("CONFIG_INVALID", "Open Notebook 尚未配置播客 Episode/Speaker Profile，请先在后台 Podcasts 设置默认主播配置");
    }
    const r = await this.json<Rec>("/api/podcasts/generate", {
      method: "POST",
      body: JSON.stringify({
        episode_name: input.episode_name,
        episode_profile: episodeProfile,
        speaker_profile: speakerProfile,
        ...(input.notebook_id ? { notebook_id: input.notebook_id } : {}),
        ...(input.instructions ? { briefing_suffix: input.instructions } : {}),
      }),
    });
    return mapPodcast({ ...r, name: r["name"] ?? input.episode_name, notebook_id: input.notebook_id });
  }

  async streamPodcastAudio(episodeId: string, rangeHeader?: string): Promise<AudioProxyResponse> {
    const headers: Record<string, string> = {};
    if (rangeHeader) headers["Range"] = rangeHeader;
    const res = await this.request(`/api/podcasts/episodes/${encodeURIComponent(episodeId)}/audio`, {
      method: "GET",
      headers,
      timeoutMs: 300_000,
    });
    if (!res.ok && res.status !== 206) {
      throw new OaError(res.status === 404 ? "INVALID_ARGUMENT" : "INTERNAL", `无法读取播客音频（HTTP ${res.status}）`);
    }
    const outHeaders: Record<string, string> = {};
    for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const v = res.headers.get(h);
      if (v) outHeaders[h] = v;
    }
    if (!outHeaders["content-type"]) outHeaders["content-type"] = "audio/mpeg";
    return { status: res.status, headers: outHeaders, body: res.body };
  }
}
