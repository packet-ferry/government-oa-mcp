// Google NotebookLM（Gemini Notebook）桥接客户端适配器：
// 对接本地 scripts/notebooklm-bridge.py（封装 teng-lin/notebooklm-py），实现统一的 NotebookProvider 接口。
import { readSecret } from "../agent/llm.js";
import { OaError } from "../core/errors.js";
import type {
  AudioProxyResponse,
  CreateSourceFileInput,
  CreateSourceTextInput,
  CreateSourceUrlInput,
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

export interface NotebookLMClientOptions {
  baseUrl: string;
  passwordEnv?: string;
  password?: string;
  timeoutMs?: number;
}

export class NotebookLMClient implements NotebookProvider {
  readonly name = "notebooklm";
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly opts: NotebookLMClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 180_000;
  }

  private authHeaders(): Record<string, string> {
    const token =
      this.opts.password ??
      (this.opts.passwordEnv ? process.env[this.opts.passwordEnv] || readSecret(this.opts.passwordEnv) : undefined);
    return token ? { Authorization: `Bearer ${token}` } : {};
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
      throw new OaError("INTERNAL", `连接 Google NotebookLM 桥接服务失败（${url}）：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async json<T>(p: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await this.request(p, { ...init, headers });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      /* non-JSON */
    }
    if (!res.ok) {
      const detail = typeof parsed["error"] === "string" ? parsed["error"] : text.slice(0, 300);
      throw new OaError(
        res.status === 401 || res.status === 403 ? "CLOUD_AUTH_REQUIRED" : res.status === 404 ? "INVALID_ARGUMENT" : "INTERNAL",
        `Google NotebookLM 服务返回 HTTP ${res.status}${detail ? `：${detail}` : ""}`,
      );
    }
    return parsed as T;
  }

  async health(): Promise<{ ok: boolean; error?: string }> {
    try {
      const res = await this.request("/health", { method: "GET", timeoutMs: 25_000 });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; account_email?: string };
      if (res.ok && data.ok) return { ok: true };
      return { ok: false, error: data.error || `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async reloadAuth(): Promise<{ ok: boolean; error?: string }> {
    const data = await this.json<{ ok?: boolean; error?: string }>("/reload", { method: "POST", timeoutMs: 30_000 });
    return { ok: Boolean(data.ok), ...(data.error ? { error: data.error } : {}) };
  }

  async listNotebooks(): Promise<NotebookSummary[]> {
    const data = await this.json<{ notebooks: NotebookSummary[] }>("/notebooks");
    return Array.isArray(data.notebooks) ? data.notebooks : [];
  }

  async createNotebook(name: string, _description = ""): Promise<NotebookSummary> {
    const data = await this.json<{ notebook: NotebookSummary }>("/notebooks", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    return data.notebook;
  }

  async updateNotebook(id: string, patch: { name?: string; description?: string; archived?: boolean }): Promise<NotebookSummary> {
    const data = await this.json<{ notebook: NotebookSummary }>(`/notebooks/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    return data.notebook;
  }

  async deleteNotebook(id: string): Promise<void> {
    await this.json(`/notebooks/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async listSources(notebookId?: string): Promise<NotebookSource[]> {
    const p = notebookId ? `/notebooks/${encodeURIComponent(notebookId)}/sources` : "/sources";
    const data = await this.json<{ sources: NotebookSource[] }>(p);
    return Array.isArray(data.sources) ? data.sources : [];
  }

  async getSource(sourceId: string): Promise<NotebookSourceDetail> {
    return this.json<NotebookSourceDetail>(`/sources/${encodeURIComponent(sourceId)}`);
  }

  async createTextSource(input: CreateSourceTextInput): Promise<NotebookSource> {
    const data = await this.json<{ source: NotebookSource }>(
      `/notebooks/${encodeURIComponent(input.notebook_id)}/sources/text`,
      { method: "POST", body: JSON.stringify({ title: input.title, content: input.content }) },
    );
    return data.source;
  }

  async createUrlSource(input: CreateSourceUrlInput): Promise<NotebookSource> {
    const data = await this.json<{ source: NotebookSource }>(
      `/notebooks/${encodeURIComponent(input.notebook_id)}/sources/url`,
      { method: "POST", body: JSON.stringify({ url: input.url, title: input.title }) },
    );
    return data.source;
  }

  async createFileSource(input: CreateSourceFileInput): Promise<NotebookSource> {
    const ab = new ArrayBuffer(input.data.byteLength);
    new Uint8Array(ab).set(input.data);
    const data = await this.json<{ source: NotebookSource }>(
      `/notebooks/${encodeURIComponent(input.notebook_id)}/sources/file`,
      {
        method: "POST",
        headers: {
          "Content-Type": input.mime_type || "application/octet-stream",
          "X-Filename": encodeURIComponent(input.filename),
          "X-Title": encodeURIComponent(input.title || input.filename),
        },
        body: new Blob([ab]),
        timeoutMs: 180_000,
      },
    );
    return data.source;
  }

  async updateSource(sourceId: string, patch: { title?: string; content?: string; topics?: string[] }): Promise<NotebookSource> {
    const data = await this.json<{ source: NotebookSource }>(`/sources/${encodeURIComponent(sourceId)}`, {
      method: "PATCH",
      body: JSON.stringify({ title: patch.title }),
    });
    return data.source;
  }

  async refreshSource(sourceId: string, notebookId?: string): Promise<void> {
    await this.json(`/sources/${encodeURIComponent(sourceId)}/refresh`, {
      method: "POST",
      body: JSON.stringify(notebookId ? { notebook_id: notebookId } : {}),
    });
  }

  async linkSourceToNotebook(notebookId: string, sourceId: string): Promise<void> {
    await this.json(`/notebooks/${encodeURIComponent(notebookId)}/sources/link`, {
      method: "POST",
      body: JSON.stringify({ source_id: sourceId }),
    });
  }

  async unlinkSourceFromNotebook(_notebookId: string, sourceId: string): Promise<void> {
    await this.deleteSource(sourceId);
  }

  async deleteSource(sourceId: string): Promise<void> {
    await this.json(`/sources/${encodeURIComponent(sourceId)}`, { method: "DELETE" });
  }

  async listSessions(notebookId: string): Promise<KBChatSession[]> {
    const data = await this.json<{ sessions: KBChatSession[] }>(`/sessions?notebook_id=${encodeURIComponent(notebookId)}`);
    return Array.isArray(data.sessions) ? data.sessions : [];
  }

  async createSession(notebookId: string, title?: string): Promise<KBChatSession> {
    const data = await this.json<{ session: KBChatSession }>("/sessions", {
      method: "POST",
      body: JSON.stringify({ notebook_id: notebookId, title }),
    });
    return data.session;
  }

  async getSession(sessionId: string): Promise<KBChatSession> {
    return this.json<KBChatSession>(`/sessions/${encodeURIComponent(sessionId)}`);
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.json(`/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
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
    const data = await this.json<{ answer: string; citations: KBCitation[] }>("/chat/execute", {
      method: "POST",
      body: JSON.stringify({
        notebook_id: input.notebook_id,
        session_id: input.session_id,
        message: input.message,
        ...(input.source_ids?.length ? { source_ids: input.source_ids } : {}),
      }),
      signal,
      timeoutMs: 240_000,
    });
    const answer = data.answer || "";
    if (onDelta && answer) onDelta(answer);
    return { answer, citations: Array.isArray(data.citations) ? data.citations : [] };
  }

  async search(query: string, opts: { limit?: number; notebook_id?: string } = {}): Promise<NotebookSearchHit[]> {
    const data = await this.json<{ hits: NotebookSearchHit[] }>("/search", {
      method: "POST",
      body: JSON.stringify({
        query,
        limit: opts.limit ?? 8,
        ...(opts.notebook_id ? { notebook_id: opts.notebook_id } : {}),
      }),
      timeoutMs: 90_000,
    });
    return Array.isArray(data.hits) ? data.hits : [];
  }

  async askGlobal(
    question: string,
    onDelta?: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<{ answer: string; citations: KBCitation[] }> {
    const data = await this.json<{ answer: string; citations: KBCitation[] }>("/search/ask", {
      method: "POST",
      body: JSON.stringify({ question }),
      signal,
      timeoutMs: 240_000,
    });
    const answer = data.answer || "";
    if (onDelta && answer) onDelta(answer);
    return { answer, citations: Array.isArray(data.citations) ? data.citations : [] };
  }

  async listNotes(notebookId?: string): Promise<KBNote[]> {
    const p = notebookId ? `/notes?notebook_id=${encodeURIComponent(notebookId)}` : "/notes";
    const data = await this.json<{ notes: KBNote[] }>(p);
    return Array.isArray(data.notes) ? data.notes : [];
  }

  async createNote(input: { notebook_id: string; title: string; content: string; note_type?: "human" | "ai" }): Promise<KBNote> {
    const data = await this.json<{ note: KBNote }>("/notes", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return data.note;
  }

  async updateNote(noteId: string, patch: { title?: string; content?: string }): Promise<KBNote> {
    const data = await this.json<{ note: KBNote }>(`/notes/${encodeURIComponent(noteId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    return data.note;
  }

  async deleteNote(noteId: string): Promise<void> {
    await this.json(`/notes/${encodeURIComponent(noteId)}`, { method: "DELETE" });
  }

  async listPodcasts(): Promise<KBPodcastEpisode[]> {
    const data = await this.json<{ episodes: KBPodcastEpisode[] }>("/podcasts", { timeoutMs: 90_000 });
    return Array.isArray(data.episodes) ? data.episodes : [];
  }

  async generatePodcast(input: {
    notebook_id?: string;
    source_ids?: string[];
    episode_name: string;
    instructions?: string;
    episode_profile?: string;
    speaker_profile?: string;
  }): Promise<KBPodcastEpisode> {
    const data = await this.json<{ episode: KBPodcastEpisode }>("/podcasts/generate", {
      method: "POST",
      body: JSON.stringify({
        notebook_id: input.notebook_id,
        source_ids: input.source_ids,
        episode_name: input.episode_name,
        instructions: input.instructions,
      }),
      timeoutMs: 90_000,
    });
    return data.episode;
  }

  async streamPodcastAudio(episodeId: string, rangeHeader?: string): Promise<AudioProxyResponse> {
    const headers: Record<string, string> = {};
    if (rangeHeader) headers["Range"] = rangeHeader;
    const res = await this.request(`/podcasts/${encodeURIComponent(episodeId)}/audio`, {
      method: "GET",
      headers,
      timeoutMs: 180_000,
    });
    if (!res.ok && res.status !== 206) {
      throw new OaError("INTERNAL", `下载 Google NotebookLM 音频失败（HTTP ${res.status}）`);
    }
    const outHeaders: Record<string, string> = {};
    for (const k of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const v = res.headers.get(k);
      if (v) outHeaders[k] = v;
    }
    if (!outHeaders["content-type"]) outHeaders["content-type"] = "audio/mp4";
    return { status: res.status, headers: outHeaders, body: res.body };
  }
}
