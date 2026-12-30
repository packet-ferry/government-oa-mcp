// 知识库（Open Notebook 底座）统一 HTTP 路由：供 Web 与 iOS (/api/v1/kb/*) 共享。
import type http from "node:http";
import type { App } from "../app.js";
import { OaError } from "../core/errors.js";
import { SCENARIO_META } from "../notebook/prompts.js";
import type { KBScenarioMode } from "../notebook/types.js";

/** 上传文件 JSON（base64）最大体积：20 MB 原文件 ≈ 28 MB base64 */
export const KB_UPLOAD_BODY_LIMIT = Math.ceil((20 * 1024 * 1024) / 3) * 4 + 64 * 1024;

function json(res: http.ServerResponse, status: number, obj: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(obj));
}

function dec(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    throw new OaError("INVALID_ARGUMENT", "路径参数编码无效");
  }
}

function requireEnabled(app: App): void {
  if (!app.config.notebook.enabled) {
    throw new OaError("CONFIG_INVALID", "Open Notebook 知识库尚未启用，请先在设置中配置并开启 notebook.enabled");
  }
}

/** 处理 GET /api/kb/* 新路由；返回 true 表示已处理，false 交给旧路由。 */
export async function handleKbGet(
  app: App,
  p: string,
  url: URL,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<boolean> {
  const q = url.searchParams;

  if (p === "/api/kb/status") {
    const status = await app.notebook.status();
    json(res, 200, { ...status, scenarios: SCENARIO_META });
    return true;
  }

  if (p === "/api/kb/notebooks") {
    requireEnabled(app);
    json(res, 200, { notebooks: await app.notebook.listNotebooks() });
    return true;
  }

  let m = /^\/api\/kb\/notebooks\/([^/]+)\/sources$/.exec(p);
  if (m) {
    requireEnabled(app);
    json(res, 200, { sources: await app.notebook.listSources(dec(m[1]!)) });
    return true;
  }

  if (p === "/api/kb/sources") {
    requireEnabled(app);
    const nbId = q.get("notebook_id") || undefined;
    json(res, 200, { sources: await app.notebook.listSources(nbId) });
    return true;
  }

  m = /^\/api\/kb\/sources\/([^/]+)$/.exec(p);
  if (m) {
    requireEnabled(app);
    json(res, 200, await app.notebook.getSource(dec(m[1]!)));
    return true;
  }

  if (p === "/api/kb/sessions") {
    requireEnabled(app);
    const nbId = q.get("notebook_id") ?? "";
    if (!nbId) throw new OaError("INVALID_ARGUMENT", "缺少 notebook_id");
    json(res, 200, { sessions: await app.notebook.listSessions(nbId) });
    return true;
  }

  m = /^\/api\/kb\/sessions\/([^/]+)$/.exec(p);
  if (m) {
    requireEnabled(app);
    json(res, 200, await app.notebook.getSession(dec(m[1]!)));
    return true;
  }

  if (p === "/api/kb/notes") {
    requireEnabled(app);
    const nbId = q.get("notebook_id") || undefined;
    json(res, 200, { notes: await app.notebook.listNotes(nbId) });
    return true;
  }

  if (p === "/api/kb/podcasts") {
    requireEnabled(app);
    json(res, 200, { episodes: await app.notebook.listPodcasts() });
    return true;
  }

  m = /^\/api\/kb\/podcasts\/([^/]+)\/audio$/.exec(p);
  if (m) {
    requireEnabled(app);
    const range = typeof req.headers.range === "string" ? req.headers.range : undefined;
    const proxied = await app.notebook.streamPodcastAudio(dec(m[1]!), range);
    res.writeHead(proxied.status, {
      ...proxied.headers,
      "Cache-Control": "no-store",
    });
    if (!proxied.body) {
      res.end();
      return true;
    }
    const reader = proxied.body.getReader();
    const onClose = () => void reader.cancel().catch(() => undefined);
    res.once("close", onClose);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || res.destroyed) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise<void>((resolve) => res.once("drain", resolve));
        }
      }
      if (!res.destroyed) res.end();
    } finally {
      res.off("close", onClose);
    }
    return true;
  }

  return false;
}

/** 处理 POST /api/kb/* 新路由；返回 true 表示已处理，false 交给旧路由。 */
export async function handleKbPost(
  app: App,
  p: string,
  b: Record<string, unknown>,
  user: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<boolean> {
  if (p === "/api/kb/notebooks") {
    requireEnabled(app);
    const nb = await app.notebook.createNotebook(String(b["name"] ?? ""), typeof b["description"] === "string" ? b["description"] : "");
    app.store.audit("kb_notebook_create", { user, notebook_id: nb.id, name: nb.name });
    json(res, 200, { notebook: nb });
    return true;
  }

  let m = /^\/api\/kb\/notebooks\/([^/]+)\/update$/.exec(p);
  if (m) {
    requireEnabled(app);
    const nb = await app.notebook.updateNotebook(dec(m[1]!), {
      ...(typeof b["name"] === "string" ? { name: b["name"] } : {}),
      ...(typeof b["description"] === "string" ? { description: b["description"] } : {}),
      ...(typeof b["archived"] === "boolean" ? { archived: b["archived"] } : {}),
    });
    json(res, 200, { notebook: nb });
    return true;
  }

  m = /^\/api\/kb\/notebooks\/([^/]+)\/delete$/.exec(p);
  if (m) {
    requireEnabled(app);
    await app.notebook.deleteNotebook(dec(m[1]!));
    app.store.audit("kb_notebook_delete", { user, notebook_id: dec(m[1]!) });
    json(res, 200, { ok: true });
    return true;
  }

  m = /^\/api\/kb\/notebooks\/([^/]+)\/sources\/text$/.exec(p);
  if (m) {
    requireEnabled(app);
    const title = String(b["title"] ?? "").trim();
    const content = String(b["content"] ?? "").trim();
    if (!title || !content) throw new OaError("INVALID_ARGUMENT", "标题和正文不能为空");
    const src = await app.notebook.addTextSource({ notebook_id: dec(m[1]!), title, content });
    app.store.audit("kb_source_add", { user, kind: "text", source_id: src.id });
    json(res, 200, { source: src });
    return true;
  }

  m = /^\/api\/kb\/notebooks\/([^/]+)\/sources\/url$/.exec(p);
  if (m) {
    requireEnabled(app);
    const urlStr = String(b["url"] ?? "").trim();
    if (!/^https?:\/\//i.test(urlStr)) throw new OaError("INVALID_ARGUMENT", "请输入有效的 http/https 链接");
    const src = await app.notebook.addUrlSource({
      notebook_id: dec(m[1]!),
      url: urlStr,
      ...(typeof b["title"] === "string" && b["title"].trim() ? { title: b["title"].trim() } : {}),
    });
    app.store.audit("kb_source_add", { user, kind: "url", source_id: src.id });
    json(res, 200, { source: src });
    return true;
  }

  m = /^\/api\/kb\/notebooks\/([^/]+)\/sources\/file$/.exec(p);
  if (m) {
    requireEnabled(app);
    const filename = String(b["filename"] ?? "").split(/[\\/]/).pop()?.trim() || "";
    const dataB64 = typeof b["data_base64"] === "string" ? b["data_base64"] : "";
    if (!filename || !dataB64) throw new OaError("INVALID_ARGUMENT", "缺少文件名或文件内容");
    const buf = Buffer.from(dataB64, "base64");
    if (!buf.length || buf.length > 20 * 1024 * 1024) throw new OaError("INVALID_ARGUMENT", "文件大小须在 20 MB 以内");
    const src = await app.notebook.addFileSource({
      notebook_id: dec(m[1]!),
      filename,
      mime_type: typeof b["mime_type"] === "string" ? b["mime_type"] : undefined,
      data: buf,
      title: typeof b["title"] === "string" && b["title"].trim() ? b["title"].trim() : filename,
    });
    app.store.audit("kb_source_add", { user, kind: "file", source_id: src.id, filename });
    json(res, 200, { source: src });
    return true;
  }

  m = /^\/api\/kb\/notebooks\/([^/]+)\/sources\/link$/.exec(p);
  if (m) {
    requireEnabled(app);
    const sourceId = String(b["source_id"] ?? "").trim();
    if (!sourceId) throw new OaError("INVALID_ARGUMENT", "缺少 source_id");
    await app.notebook.linkSource(dec(m[1]!), sourceId);
    json(res, 200, { ok: true });
    return true;
  }

  m = /^\/api\/kb\/notebooks\/([^/]+)\/sources\/unlink$/.exec(p);
  if (m) {
    requireEnabled(app);
    const sourceId = String(b["source_id"] ?? "").trim();
    if (!sourceId) throw new OaError("INVALID_ARGUMENT", "缺少 source_id");
    await app.notebook.unlinkSource(dec(m[1]!), sourceId);
    json(res, 200, { ok: true });
    return true;
  }

  m = /^\/api\/kb\/sources\/([^/]+)\/refresh$/.exec(p);
  if (m) {
    requireEnabled(app);
    await app.notebook.refreshSource(dec(m[1]!), typeof b["notebook_id"] === "string" ? b["notebook_id"] : undefined);
    json(res, 200, { ok: true });
    return true;
  }

  if (p === "/api/kb/reload") {
    requireEnabled(app);
    const st = await app.notebook.reloadAuth();
    json(res, 200, st);
    return true;
  }

  m = /^\/api\/kb\/sources\/([^/]+)\/delete$/.exec(p);
  if (m) {
    requireEnabled(app);
    await app.notebook.deleteSource(dec(m[1]!));
    app.store.audit("kb_source_delete", { user, source_id: dec(m[1]!) });
    json(res, 200, { ok: true });
    return true;
  }

  if (p === "/api/kb/sessions") {
    requireEnabled(app);
    const notebookId = String(b["notebook_id"] ?? "").trim();
    if (!notebookId) throw new OaError("INVALID_ARGUMENT", "缺少 notebook_id");
    const session = await app.notebook.createSession(notebookId, typeof b["title"] === "string" ? b["title"] : undefined);
    json(res, 200, { session });
    return true;
  }

  m = /^\/api\/kb\/sessions\/([^/]+)\/delete$/.exec(p);
  if (m) {
    requireEnabled(app);
    await app.notebook.deleteSession(dec(m[1]!));
    json(res, 200, { ok: true });
    return true;
  }

  if (p === "/api/kb/chat") {
    requireEnabled(app);
    const question = String(b["question"] ?? "").trim();
    if (!question) throw new OaError("INVALID_ARGUMENT", "问题不能为空");
    const rawMode = String(b["mode"] ?? "free");
    const mode: KBScenarioMode =
      rawMode === "policy_qa" || rawMode === "diff_compare" || rawMode === "entity_timeline" || rawMode === "draft_material"
        ? rawMode
        : "free";
    const sourceIds = Array.isArray(b["source_ids"]) ? (b["source_ids"] as unknown[]).map(String).filter(Boolean) : undefined;
    const notebookId = typeof b["notebook_id"] === "string" && b["notebook_id"].trim() ? b["notebook_id"].trim() : null;
    const sessionId = typeof b["session_id"] === "string" && b["session_id"].trim() ? b["session_id"].trim() : null;
    const isGlobal = b["global"] === true || !notebookId;
    const wantStream = b["stream"] === true || String(req.headers.accept ?? "").includes("text/event-stream");

    app.store.audit("kb_chat", { user, mode, global: isGlobal, chars: question.length });

    if (!wantStream) {
      const result = await app.notebook.ask({ session_id: sessionId, notebook_id: notebookId, question, mode, source_ids: sourceIds, global: isGlobal });
      json(res, 200, result);
      return true;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.once("close", onClose);
    try {
      const result = await app.notebook.ask(
        { session_id: sessionId, notebook_id: notebookId, question, mode, source_ids: sourceIds, global: isGlobal },
        (delta) => {
          if (!res.destroyed) res.write(`data: ${JSON.stringify({ type: "delta", text: delta })}\n\n`);
        },
        abort.signal,
      );
      if (!res.destroyed) {
        res.write(`data: ${JSON.stringify({ type: "done", result })}\n\n`);
        res.end();
      }
    } catch (e) {
      if (!res.destroyed) {
        res.write(`data: ${JSON.stringify({ type: "error", message: e instanceof Error ? e.message : String(e) })}\n\n`);
        res.end();
      }
    } finally {
      res.off("close", onClose);
    }
    return true;
  }

  if (p === "/api/kb/notes") {
    requireEnabled(app);
    const notebookId = String(b["notebook_id"] ?? "").trim();
    if (!notebookId) throw new OaError("INVALID_ARGUMENT", "缺少 notebook_id");
    const note = await app.notebook.createNote({
      notebook_id: notebookId,
      title: String(b["title"] ?? ""),
      content: String(b["content"] ?? ""),
      note_type: b["note_type"] === "ai" ? "ai" : "human",
    });
    json(res, 200, { note });
    return true;
  }

  m = /^\/api\/kb\/notes\/([^/]+)\/update$/.exec(p);
  if (m) {
    requireEnabled(app);
    const note = await app.notebook.updateNote(dec(m[1]!), {
      ...(typeof b["title"] === "string" ? { title: b["title"] } : {}),
      ...(typeof b["content"] === "string" ? { content: b["content"] } : {}),
    });
    json(res, 200, { note });
    return true;
  }

  m = /^\/api\/kb\/notes\/([^/]+)\/delete$/.exec(p);
  if (m) {
    requireEnabled(app);
    await app.notebook.deleteNote(dec(m[1]!));
    json(res, 200, { ok: true });
    return true;
  }

  m = /^\/api\/kb\/notes\/([^/]+)\/promote$/.exec(p);
  if (m) {
    requireEnabled(app);
    const notebookId = String(b["notebook_id"] ?? "").trim();
    if (!notebookId) throw new OaError("INVALID_ARGUMENT", "缺少 notebook_id");
    const source = await app.notebook.promoteNoteToSource(notebookId, dec(m[1]!));
    app.store.audit("kb_note_promote", { user, note_id: dec(m[1]!), source_id: source.id });
    json(res, 200, { source });
    return true;
  }

  if (p === "/api/kb/podcasts/generate") {
    requireEnabled(app);
    const ep = await app.notebook.generatePodcast({
      notebook_id: typeof b["notebook_id"] === "string" ? b["notebook_id"] : undefined,
      source_ids: Array.isArray(b["source_ids"]) ? (b["source_ids"] as unknown[]).map(String).filter(Boolean) : undefined,
      episode_name: String(b["episode_name"] ?? ""),
      instructions: typeof b["instructions"] === "string" ? b["instructions"] : undefined,
      episode_profile: typeof b["episode_profile"] === "string" ? b["episode_profile"] : undefined,
      speaker_profile: typeof b["speaker_profile"] === "string" ? b["speaker_profile"] : undefined,
    });
    app.store.audit("kb_podcast_generate", { user, episode_id: ep.id, name: ep.name });
    json(res, 200, { episode: ep });
    return true;
  }

  if (p === "/api/kb/actions/to-task") {
    const task = app.notebook.createTaskFromAnswer(
      {
        item: String(b["item"] ?? ""),
        units: Array.isArray(b["units"]) ? (b["units"] as unknown[]).map(String) : [],
        direction: b["direction"] === "up" ? "up" : "down",
        deadline: typeof b["deadline"] === "string" ? b["deadline"] : null,
        source_title: typeof b["source_title"] === "string" ? b["source_title"] : undefined,
        quote: typeof b["quote"] === "string" ? b["quote"] : undefined,
      },
      user,
    );
    json(res, 200, { task });
    return true;
  }

  if (p === "/api/kb/migrate") {
    requireEnabled(app);
    const report = await app.notebook.migrateExistingKbDocs();
    app.store.audit("kb_migrate_notebook", { user, ...report, errors: report.errors.length });
    json(res, 200, report);
    return true;
  }

  return false;
}
