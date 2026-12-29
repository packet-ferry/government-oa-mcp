// 远端 Notebook 底座统一类型定义（屏蔽 Open Notebook 等后端细节，供 Web / iOS / Reviewer 共用）。
import type { DocStatus } from "../memory/store.js";

export type KBScenarioMode = "free" | "policy_qa" | "diff_compare" | "entity_timeline" | "draft_material";

export interface NotebookSummary {
  id: string;
  name: string;
  description: string;
  archived: boolean;
  source_count: number;
  note_count: number;
  is_default?: "policy" | "oa" | null;
  created_at?: string;
  updated_at?: string;
}

export interface NotebookSource {
  id: string;
  notebook_ids: string[];
  title: string;
  source_type: "text" | "upload" | "link" | "note" | "unknown";
  status: "ready" | "processing" | "failed" | "queued";
  created_at?: string;
  updated_at?: string;
  /** 本地政务元数据（若关联了 kb_docs） */
  doc_id?: string | null;
  request_id?: string | null;
  doc_no?: string | null;
  issuer?: string | null;
  effective_date?: string | null;
  expiry_date?: string | null;
  doc_status?: DocStatus | null;
  superseded_by?: string | null;
  is_obsolete?: boolean;
}

export interface NotebookSourceDetail extends NotebookSource {
  full_text: string;
  topics: string[];
  insights: { id: string; insight_type: string; content: string }[];
  url?: string | null;
}

export interface KBCitation {
  index: number;
  source_id: string;
  title: string;
  excerpt: string;
  location?: string | null;
  doc_id?: string | null;
  doc_no?: string | null;
  doc_status?: DocStatus | null;
  superseded_by?: string | null;
  is_obsolete?: boolean;
}

export interface KBChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations?: KBCitation[];
  mode?: KBScenarioMode;
  created_at?: string;
}

export interface KBChatSession {
  id: string;
  notebook_id: string | null;
  title: string;
  created_at?: string;
  updated_at?: string;
  messages?: KBChatMessage[];
}

export interface KBNote {
  id: string;
  notebook_id: string | null;
  title: string;
  content: string;
  note_type: "human" | "ai";
  created_at?: string;
  updated_at?: string;
}

export interface KBPodcastEpisode {
  id: string;
  name: string;
  notebook_id?: string | null;
  status: "queued" | "running" | "completed" | "failed";
  audio_available: boolean;
  audio_url?: string | null;
  error?: string | null;
  created_at?: string;
}

export interface NotebookSearchHit {
  id: string;
  source_id: string;
  title: string;
  snippet: string;
  score: number;
  kind: "source" | "note" | "insight";
  doc_id?: string | null;
  doc_no?: string | null;
  doc_status?: DocStatus | null;
  superseded_by?: string | null;
  is_obsolete?: boolean;
}

export interface NotebookAskInput {
  session_id?: string | null;
  notebook_id?: string | null;
  question: string;
  mode?: KBScenarioMode;
  source_ids?: string[];
  global?: boolean;
}

export interface NotebookAskResult {
  session_id: string | null;
  answer: string;
  citations: KBCitation[];
  mode: KBScenarioMode;
  global: boolean;
  obsolete_warnings: string[];
}

export interface CreateSourceTextInput {
  notebook_id: string;
  title: string;
  content: string;
  source_type?: "text" | "note";
}

export interface CreateSourceUrlInput {
  notebook_id: string;
  title?: string;
  url: string;
}

export interface CreateSourceFileInput {
  notebook_id: string;
  filename: string;
  mime_type?: string;
  data: Buffer;
  title?: string;
}

export interface AudioProxyResponse {
  status: number;
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array> | null;
}

export interface NotebookStatus {
  enabled: boolean;
  provider: string;
  reachable: boolean;
  base_url: string;
  ui_url: string;
  cloud_docs_enabled: boolean;
  default_notebooks: {
    policy_id: string | null;
    policy_name: string;
    oa_id: string | null;
    oa_name: string;
  };
  error?: string;
}

export interface NotebookProvider {
  readonly name: string;
  health(): Promise<{ ok: boolean; error?: string }>;
  listNotebooks(): Promise<NotebookSummary[]>;
  createNotebook(name: string, description?: string): Promise<NotebookSummary>;
  updateNotebook(id: string, patch: { name?: string; description?: string; archived?: boolean }): Promise<NotebookSummary>;
  deleteNotebook(id: string): Promise<void>;

  listSources(notebookId?: string): Promise<NotebookSource[]>;
  getSource(sourceId: string): Promise<NotebookSourceDetail>;
  createTextSource(input: CreateSourceTextInput): Promise<NotebookSource>;
  createUrlSource(input: CreateSourceUrlInput): Promise<NotebookSource>;
  createFileSource(input: CreateSourceFileInput): Promise<NotebookSource>;
  updateSource(sourceId: string, patch: { title?: string; content?: string; topics?: string[] }): Promise<NotebookSource>;
  linkSourceToNotebook(notebookId: string, sourceId: string): Promise<void>;
  unlinkSourceFromNotebook(notebookId: string, sourceId: string): Promise<void>;
  deleteSource(sourceId: string): Promise<void>;

  listSessions(notebookId: string): Promise<KBChatSession[]>;
  createSession(notebookId: string, title?: string): Promise<KBChatSession>;
  getSession(sessionId: string): Promise<KBChatSession>;
  deleteSession(sessionId: string): Promise<void>;
  executeChat(
    input: {
      session_id: string;
      notebook_id: string;
      message: string;
      source_ids?: string[];
      note_ids?: string[];
    },
    onDelta?: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<{ answer: string; citations: KBCitation[] }>;

  search(query: string, opts?: { limit?: number; notebook_id?: string }): Promise<NotebookSearchHit[]>;
  askGlobal(
    question: string,
    onDelta?: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<{ answer: string; citations: KBCitation[] }>;

  listNotes(notebookId?: string): Promise<KBNote[]>;
  createNote(input: { notebook_id: string; title: string; content: string; note_type?: "human" | "ai" }): Promise<KBNote>;
  updateNote(noteId: string, patch: { title?: string; content?: string }): Promise<KBNote>;
  deleteNote(noteId: string): Promise<void>;

  listPodcasts(): Promise<KBPodcastEpisode[]>;
  generatePodcast(input: {
    notebook_id?: string;
    source_ids?: string[];
    episode_name: string;
    instructions?: string;
    episode_profile?: string;
    speaker_profile?: string;
  }): Promise<KBPodcastEpisode>;
  streamPodcastAudio(episodeId: string, rangeHeader?: string): Promise<AudioProxyResponse>;
}
