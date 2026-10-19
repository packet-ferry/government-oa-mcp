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
    if (fresh) chmodSync(file, 0o600);
    this.db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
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
