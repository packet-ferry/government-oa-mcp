import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
const SQL = `
CREATE TABLE content_sources(source_id TEXT PRIMARY KEY, kind TEXT NOT NULL, namespace TEXT NOT NULL, external_id TEXT NOT NULL, title TEXT NOT NULL, data_class TEXT NOT NULL CHECK(data_class IN ('unknown','restricted','internal','public')), UNIQUE(kind,namespace,external_id));
CREATE TABLE content_versions(version_id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES content_sources(source_id), content_hash TEXT NOT NULL, metadata_json TEXT NOT NULL, completeness TEXT NOT NULL, created_at INTEGER NOT NULL, data_class TEXT NOT NULL CHECK(data_class IN ('unknown','restricted','internal','public')), UNIQUE(source_id,content_hash));
CREATE TABLE content_chunks(chunk_id INTEGER PRIMARY KEY, version_id TEXT NOT NULL REFERENCES content_versions(version_id), unit_id TEXT NOT NULL, raw_text TEXT NOT NULL, clean_text TEXT, evidence_json TEXT NOT NULL);
CREATE VIRTUAL TABLE content_fts USING fts5(raw_text, content='content_chunks', content_rowid='chunk_id', tokenize='trigram');
CREATE TRIGGER content_ai AFTER INSERT ON content_chunks BEGIN INSERT INTO content_fts(rowid,raw_text) VALUES(new.chunk_id,new.raw_text); END;
CREATE TRIGGER content_ad AFTER DELETE ON content_chunks BEGIN INSERT INTO content_fts(content_fts,rowid,raw_text) VALUES('delete',old.chunk_id,old.raw_text); END;
CREATE TRIGGER content_au AFTER UPDATE ON content_chunks BEGIN INSERT INTO content_fts(content_fts,rowid,raw_text) VALUES('delete',old.chunk_id,old.raw_text); INSERT INTO content_fts(rowid,raw_text) VALUES(new.chunk_id,new.raw_text); END;
CREATE TABLE content_assets(sha256 TEXT PRIMARY KEY, path TEXT NOT NULL, size INTEGER NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE audio_imports(import_id TEXT PRIMARY KEY, inbox_id TEXT NOT NULL, fingerprint TEXT NOT NULL, audio_sha TEXT NOT NULL, metadata_json TEXT NOT NULL, status TEXT NOT NULL, UNIQUE(inbox_id,fingerprint));
CREATE TABLE transcriptions(cache_key TEXT PRIMARY KEY, audio_sha TEXT NOT NULL, result_json TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE content_drafts(draft_id TEXT PRIMARY KEY, version_id TEXT NOT NULL REFERENCES content_versions(version_id), draft_hash TEXT NOT NULL, result_json TEXT NOT NULL, status TEXT NOT NULL, confirmed_by TEXT, confirmed_at INTEGER, UNIQUE(version_id,draft_hash));
CREATE TABLE processing_jobs(job_id TEXT PRIMARY KEY, kind TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed')), attempts INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER NOT NULL, lease_token TEXT, lease_until INTEGER, error_code TEXT, result_json TEXT, created_at INTEGER NOT NULL);
CREATE INDEX processing_due ON processing_jobs(status,next_run_at);
CREATE TABLE domain_events(event_id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL);
CREATE TABLE notification_deliveries(event_id TEXT NOT NULL, device_id TEXT NOT NULL, channel TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER NOT NULL, PRIMARY KEY(event_id,device_id,channel));
CREATE TABLE calendar_events(event_id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES content_sources(source_id), title TEXT NOT NULL, start_at TEXT, end_at TEXT, timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai', all_day INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'confirmed', evidence_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1);
CREATE TABLE release_reviews(release_id TEXT PRIMARY KEY, version_id TEXT NOT NULL REFERENCES content_versions(version_id), payload_json TEXT NOT NULL, content_hash TEXT NOT NULL, rule_version TEXT NOT NULL, status TEXT NOT NULL, approved_by TEXT, approved_at INTEGER);
`;
export function migrate(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)",
  );
  const checksum = createHash("sha256").update(SQL).digest("hex");
  db.exec("BEGIN IMMEDIATE");
  try {
    const old = db
      .prepare("SELECT checksum FROM schema_migrations WHERE version=2")
      .get() as { checksum: string } | undefined;
    if (old && old.checksum !== checksum)
      throw new Error("Migration checksum mismatch");
    if (!old) {
      db.exec(SQL);
      for (const table of ["kb_docs", "tasks", "web_cards", "entity_links"])
        db.exec(
          `ALTER TABLE ${table} ADD COLUMN source_id TEXT REFERENCES content_sources(source_id)`,
        );
      for (const [name, type] of Object.entries({
        origin_version_id: "TEXT",
        extraction_key: "TEXT",
        evidence_json: "TEXT",
        revision: "INTEGER NOT NULL DEFAULT 1",
      }))
        db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
      db.exec(
        "CREATE UNIQUE INDEX task_extraction ON tasks(source_id,extraction_key) WHERE extraction_key IS NOT NULL",
      );
      db.exec(`INSERT OR IGNORE INTO content_sources(source_id,kind,namespace,external_id,title,data_class)
        SELECT 'legacy-oa:'||request_id,'oa','legacy',request_id,title,'unknown' FROM web_cards
        UNION SELECT 'legacy-oa:'||request_id,'oa','legacy',request_id,title,'unknown' FROM kb_docs
        UNION SELECT 'legacy-oa:'||request_id,'oa','legacy',request_id,source_title,'unknown' FROM tasks;
        UPDATE web_cards SET source_id='legacy-oa:'||request_id WHERE source_id IS NULL;
        UPDATE kb_docs SET source_id='legacy-oa:'||request_id WHERE source_id IS NULL;
        UPDATE tasks SET source_id='legacy-oa:'||request_id WHERE source_id IS NULL;
        UPDATE entity_links SET source_id='legacy-oa:'||request_id WHERE source_id IS NULL AND EXISTS(SELECT 1 FROM content_sources WHERE source_id='legacy-oa:'||entity_links.request_id);`);
      db.prepare("INSERT INTO schema_migrations VALUES(2,?,?)").run(
        checksum,
        Date.now(),
      );
      db.prepare(
        "INSERT OR REPLACE INTO meta VALUES('schema_version','2')",
      ).run();
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
