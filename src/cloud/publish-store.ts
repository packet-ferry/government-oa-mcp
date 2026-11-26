import type { ReleaseCollection } from "./collections.js";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync, existsSync, statSync, openSync, closeSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { digest } from "../content/store.js";
export interface ReleasePayload {
  collection?: ReleaseCollection;
  title: string;
  time: string;
  domains: string[];
  source: string;
  keywords: string[];
  text: string;
}
export class PublishStore {
  readonly db: DatabaseSync;
  constructor(dir: string) {
    const shared=process.env.OA_PUBLISH_SHARED_GROUP === "1";
    if(shared) {
      if(!existsSync(dir) || (statSync(dir).mode & 0o070) !== 0o070 || (statSync(dir).mode & 0o007) !== 0) throw new Error("Shared publish directory must be pre-provisioned with a private group and mode 2770");
    } else mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file=path.join(dir,"publish.sqlite"),mode=shared?0o660:0o600;
    if(!existsSync(file)) { try {const fd=openSync(file,"wx",mode);closeSync(fd);chmodSync(file,mode);}catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e;} }
    if((statSync(file).mode & 0o777) !== mode) throw new Error("Publish database permissions do not match isolation mode");
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS releases(release_id TEXT PRIMARY KEY,payload_json TEXT NOT NULL,content_hash TEXT NOT NULL,created_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS sync_jobs(job_id TEXT PRIMARY KEY,release_id TEXT NOT NULL,collection TEXT NOT NULL,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_run_at INTEGER NOT NULL,error_code TEXT,UNIQUE(release_id,collection));
 CREATE TABLE IF NOT EXISTS cloud_volumes(volume_id TEXT PRIMARY KEY,collection TEXT NOT NULL,seq INTEGER NOT NULL,creation_id TEXT NOT NULL UNIQUE,document_id TEXT,tab_id TEXT,status TEXT NOT NULL,units INTEGER NOT NULL DEFAULT 0,UNIQUE(collection,seq));
 CREATE TABLE IF NOT EXISTS cloud_blocks(block_id TEXT PRIMARY KEY,job_id TEXT NOT NULL,seq INTEGER NOT NULL,text TEXT NOT NULL,content_hash TEXT NOT NULL,volume_id TEXT,revision TEXT,status TEXT NOT NULL,UNIQUE(job_id,seq));
 CREATE TABLE IF NOT EXISTS policy_documents(document_id TEXT PRIMARY KEY,title TEXT NOT NULL,revision TEXT NOT NULL,synced_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS policy_chunks(chunk_id INTEGER PRIMARY KEY,document_id TEXT NOT NULL,text TEXT NOT NULL);
 CREATE VIRTUAL TABLE IF NOT EXISTS policy_fts USING fts5(text,tokenize='trigram');
 CREATE TABLE IF NOT EXISTS sync_lock(id INTEGER PRIMARY KEY CHECK(id=1),token TEXT NOT NULL,expires_at INTEGER NOT NULL);
 `);
  }
  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  publish(id: string, payload: ReleasePayload, hash: string) {
    if (digest(JSON.stringify(payload)) !== hash)
      throw new Error("Release hash mismatch");
    this.db
      .prepare("INSERT OR IGNORE INTO releases VALUES(?,?,?,?)")
      .run(id, JSON.stringify(payload), hash, Date.now());
    const old = this.db
      .prepare("SELECT content_hash FROM releases WHERE release_id=?")
      .get(id);
    if (old?.content_hash !== hash)
      throw new Error("Immutable release conflict");
  }
  enqueue(id: string, collection: string) {
    if (!this.db.prepare("SELECT 1 FROM releases WHERE release_id=?").get(id))
      throw new Error("Unknown release");
    this.db
      .prepare(
        "INSERT OR IGNORE INTO sync_jobs(job_id,release_id,collection,status,next_run_at) VALUES(?,?,?,'queued',?)",
      )
      .run(`sync_${randomUUID()}`, id, collection, Date.now());
    return this.db
      .prepare(
        "SELECT job_id,status FROM sync_jobs WHERE release_id=? AND collection=?",
      )
      .get(id, collection);
  }
  volumes() {
    return this.db
      .prepare(
        "SELECT collection,seq,document_id,status,units FROM cloud_volumes WHERE status <> 'archived' ORDER BY collection,seq",
      )
      .all();
  }
  search(q: string) {
    if (!q.trim()) return [];
    return this.db
      .prepare(
        "SELECT c.chunk_id,d.document_id,d.title,d.synced_at,c.text FROM policy_chunks c JOIN policy_documents d USING(document_id) WHERE instr(c.text,?)>0 LIMIT 20",
      )
      .all(q.slice(0, 200))
      .map((r) => ({
        ...r,
        doc_id: `cloud:${r.document_id}`,
        location: `chunk:${r.chunk_id}`,
      }));
  }
  close() {
    this.db.close();
  }
}
