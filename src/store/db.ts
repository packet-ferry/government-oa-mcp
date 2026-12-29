import { migrate } from "./migrations.js";
// 共享 SQLite（WAL）：跨进程租约、页所有权、缓存/manifest、提交状态。
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS browser_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  holder_pid INTEGER NOT NULL,
  holder_nonce TEXT NOT NULL,
  op TEXT NOT NULL,
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS owned_pages (
  target_id TEXT PRIMARY KEY,
  owner_pid INTEGER NOT NULL,
  request_id TEXT,
  purpose TEXT NOT NULL,
  dirty INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS blobs (
  sha256 TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  detected_format TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS attachment_sources (
  attachment_key TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  name TEXT NOT NULL,
  oa_host TEXT NOT NULL,
  account_id TEXT,
  sha256 TEXT,
  source_meta TEXT,
  fetched_at INTEGER
);

CREATE TABLE IF NOT EXISTS extractions (
  cache_key TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  extractor_version TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  job_id TEXT NOT NULL,
  result_json TEXT NOT NULL,
  completeness TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  attachment_key TEXT,
  sha256 TEXT,
  manifest_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS previews (
  preview_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  account_id TEXT,
  status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS operations (
  operation_id TEXT PRIMARY KEY,
  preview_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  title TEXT,
  action TEXT NOT NULL,
  opinion TEXT NOT NULL,
  opinion_sha256 TEXT NOT NULL,
  content_version TEXT NOT NULL,
  account_id TEXT,
  status TEXT NOT NULL,
  authorization_id TEXT,
  status_reason TEXT,
  evidence_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  submit_started_at INTEGER,
  owner_pid INTEGER
);
CREATE INDEX IF NOT EXISTS operations_request ON operations(request_id, status);

CREATE TABLE IF NOT EXISTS authorizations (
  authorization_id TEXT PRIMARY KEY,
  preview_id TEXT NOT NULL,
  operation_ids TEXT NOT NULL,
  approved_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  method TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS web_batches (
  batch_id TEXT PRIMARY KEY,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  limit_n INTEGER NOT NULL,
  skip_json TEXT NOT NULL,
  model TEXT NOT NULL,
  note TEXT
);

CREATE TABLE IF NOT EXISTS web_cards (
  card_id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  title TEXT NOT NULL,
  received_at TEXT,
  sender TEXT,
  status TEXT NOT NULL,
  card_json TEXT,
  draft_opinion TEXT,
  final_opinion TEXT,
  error TEXT,
  operation_id TEXT,
  usage_json TEXT,
  transcript_json TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS web_cards_batch ON web_cards(batch_id, seq);

CREATE TABLE IF NOT EXISTS web_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL
);

-- 记忆：政策知识库、督办台账、会议
CREATE TABLE IF NOT EXISTS kb_docs (
  doc_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  doc_no TEXT,
  issuer TEXT,
  issued_date TEXT,
  effective_date TEXT,
  expiry_date TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT,
  supersedes_json TEXT NOT NULL DEFAULT '[]',
  domains_json TEXT NOT NULL DEFAULT '[]',
  points_json TEXT NOT NULL DEFAULT '[]',
  text_status TEXT NOT NULL DEFAULT 'pending',
  card_id TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kb_chunks (
  chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id TEXT NOT NULL,
  source TEXT NOT NULL,
  location TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS kb_chunks_doc ON kb_chunks(doc_id);
CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(text, content='kb_chunks', content_rowid='chunk_id', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS kb_chunks_ai AFTER INSERT ON kb_chunks BEGIN INSERT INTO kb_fts(rowid, text) VALUES (new.chunk_id, new.text); END;
CREATE TRIGGER IF NOT EXISTS kb_chunks_ad AFTER DELETE ON kb_chunks BEGIN INSERT INTO kb_fts(kb_fts, rowid, text) VALUES ('delete', old.chunk_id, old.text); END;

CREATE TABLE IF NOT EXISTS kb_notebook_links (
  link_id TEXT PRIMARY KEY,
  doc_id TEXT,
  request_id TEXT,
  notebook_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_title TEXT NOT NULL,
  synced_status TEXT NOT NULL DEFAULT 'active',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS kb_notebook_links_doc ON kb_notebook_links(doc_id);
CREATE INDEX IF NOT EXISTS kb_notebook_links_req ON kb_notebook_links(request_id);
CREATE INDEX IF NOT EXISTS kb_notebook_links_src ON kb_notebook_links(source_id);

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  source_title TEXT NOT NULL,
  seq INTEGER NOT NULL,
  item TEXT NOT NULL,
  units_json TEXT NOT NULL DEFAULT '[]',
  direction TEXT NOT NULL DEFAULT 'down',
  deadline TEXT,
  deadline_text TEXT,
  quote TEXT,
  source TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  progress_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(request_id, seq)
);

CREATE TABLE IF NOT EXISTS meetings (
  request_id TEXT PRIMARY KEY,
  source_title TEXT NOT NULL,
  time_text TEXT,
  date TEXT,
  place TEXT,
  requirements TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS opinion_edits (
  card_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  title TEXT NOT NULL,
  draft TEXT NOT NULL,
  final TEXT NOT NULL,
  changed INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS entities (
  entity_id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS entity_links (
  entity_id INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (entity_id, request_id)
);

CREATE TABLE IF NOT EXISTS weekly_reports (
  week TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  t INTEGER NOT NULL,
  pid INTEGER NOT NULL,
  event TEXT NOT NULL,
  data_json TEXT NOT NULL
);
`;

export class Store {
  readonly db: DatabaseSync;
  readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dataDir, 0o700);
    } catch {
      /* ignore */
    }
    const file = path.join(dataDir, "state.sqlite");
    const fresh = !existsSync(file);
    this.db = new DatabaseSync(file, { timeout: 5_000 } as never);
    // 先设等待超时；多个服务进程同时初始化时切换 WAL 需要排他锁，遇忙重试
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.retryBusy(() => this.db.exec("PRAGMA journal_mode = WAL;"));
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.retryBusy(() => this.db.exec(SCHEMA));
    this.retryBusy(() => this.addColumns("web_cards", { archive_json: "TEXT", archive_status: "TEXT NOT NULL DEFAULT 'none'" }));
    this.retryBusy(() => migrate(this.db));
    if (fresh) chmodSync(file, 0o600);
    this.db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  }

  /** 增量加列（旧库升级）。 */
  private addColumns(table: string, cols: Record<string, string>): void {
    const have = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name));
    for (const [c, def] of Object.entries(cols)) if (!have.has(c)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${c} ${def}`);
  }

  private retryBusy(fn: () => void): void {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        fn();
        return;
      } catch (e) {
        if (!/locked|busy/i.test(String(e)) || Date.now() > deadline) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  }

  /** BEGIN IMMEDIATE 事务：跨进程互斥写。 */
  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  audit(event: string, data: Record<string, unknown>): void {
    this.db.prepare("INSERT INTO audit(t, pid, event, data_json) VALUES (?, ?, ?, ?)").run(Date.now(), process.pid, event, JSON.stringify(data));
  }

  dir(...parts: string[]): string {
    const p = path.join(this.dataDir, ...parts);
    mkdirSync(p, { recursive: true, mode: 0o700 });
    return p;
  }

  close(): void {
    this.db.close();
  }
}
