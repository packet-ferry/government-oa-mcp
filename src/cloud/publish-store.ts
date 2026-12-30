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
 CREATE TRIGGER IF NOT EXISTS policy_chunks_ai AFTER INSERT ON policy_chunks BEGIN INSERT INTO policy_fts(rowid,text) VALUES(new.chunk_id,new.text); END;
 CREATE TRIGGER IF NOT EXISTS policy_chunks_ad AFTER DELETE ON policy_chunks BEGIN DELETE FROM policy_fts WHERE rowid=old.chunk_id; END;
 CREATE TRIGGER IF NOT EXISTS policy_chunks_au AFTER UPDATE ON policy_chunks BEGIN DELETE FROM policy_fts WHERE rowid=old.chunk_id; INSERT INTO policy_fts(rowid,text) VALUES(new.chunk_id,new.text); END;
 INSERT INTO policy_fts(rowid,text) SELECT chunk_id,text FROM policy_chunks WHERE chunk_id NOT IN (SELECT rowid FROM policy_fts);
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
  /** 批办公文自动写入「OA 公文与办理记录」轻量台账（按 requestId + 内容哈希幂等去重）。 */
  enqueueOaHandlingRecord(requestId: string, payload: ReleasePayload) {
    const normalized: ReleasePayload = { ...payload, collection: "OA 公文与办理记录" };
    const hash = digest(JSON.stringify(normalized));
    const id = `oa_record_${digest(`${requestId}:${hash}`)}`;
    this.publish(id, normalized, hash);
    return this.enqueue(id, "OA 公文与办理记录");
  }
  /** 外部录音 App（如深核）推送结构化会议纪要写入「会议与录音记录」（按 recordingId + 内容哈希幂等去重）。 */
  enqueueMeetingRecord(recordingId: string, payload: ReleasePayload) {
    const normalized: ReleasePayload = { ...payload, collection: "会议与录音记录" };
    const hash = digest(JSON.stringify(normalized));
    const id = `meeting_record_${digest(`${recordingId}:${hash}`)}`;
    this.publish(id, normalized, hash);
    return this.enqueue(id, "会议与录音记录");
  }
  /** 查询同步任务状态及已写入的分卷信息（供外部录音 App 轮询反馈）。 */
  jobStatus(jobId: string) {
    const job = this.db
      .prepare("SELECT job_id, release_id, collection, status, attempts, error_code FROM sync_jobs WHERE job_id = ? LIMIT 1")
      .get(jobId) as
      | { job_id: string; release_id: string; collection: string; status: string; attempts: number; error_code: string | null }
      | undefined;
    if (!job) return null;
    const volumes = this.db
      .prepare(
        "SELECT DISTINCT v.seq, v.document_id FROM cloud_blocks b JOIN cloud_volumes v USING(volume_id) WHERE b.job_id = ? AND b.status = 'synced' AND v.document_id IS NOT NULL ORDER BY v.seq",
      )
      .all(jobId) as { seq: number; document_id: string }[];
    return {
      ...job,
      volumes: volumes.map((v) => ({
        seq: v.seq,
        document_id: v.document_id,
        url: `https://docs.google.com/document/d/${v.document_id}/edit`,
      })),
    };
  }
  enqueuePolicyStatusNotice(input: {
    oldDoc: { doc_id: string; title: string; doc_no: string | null };
    status: "superseded" | "repealed";
    newDoc?: { title: string; doc_no: string | null };
    at: string;
  }) {
    const action = input.status === "superseded" ? "已被替代" : "已废止";
    const oldRef = input.oldDoc.doc_no ? `《${input.oldDoc.title}》（${input.oldDoc.doc_no}）` : `《${input.oldDoc.title}》`;
    const newRef = input.newDoc
      ? input.newDoc.doc_no
        ? `《${input.newDoc.title}》（${input.newDoc.doc_no}）`
        : `《${input.newDoc.title}》`
      : null;
    const payload: ReleasePayload = {
      collection: "政策与办事依据",
      title: `【政策效力变更】${input.oldDoc.title}（${action}）`,
      time: input.at,
      domains: ["政策效力变更"],
      source: "本地政策库自动同步",
      keywords: [action, ...(input.oldDoc.doc_no ? [input.oldDoc.doc_no] : [])],
      text: newRef
        ? `原文件 ${oldRef} 已于 ${input.at} 标记为“${action}”，替代文件为 ${newRef}。后续引用或答复口径请以新文件为准，勿再沿用旧文规定。`
        : `原文件 ${oldRef} 已于 ${input.at} 标记为“${action}”。后续引用或答复口径请勿再沿用该文件规定。`,
    };
    const id = `policy_notice_${digest(`${input.oldDoc.doc_id}:${input.status}:${newRef ?? ""}`)}`;
    const hash = digest(JSON.stringify(payload));
    this.publish(id, payload, hash);
    return this.enqueue(id, "政策与办事依据");
  }
  search(q: string) {
    const trimmed = q.trim().slice(0, 200);
    if (!trimmed) return [];
    const terms = trimmed
      .split(/[\s,，、;；。.?？!！]+/)
      .map((t) => t.replace(/"/g, "").trim())
      .filter(Boolean)
      .slice(0, 8);
    if (!terms.length) return [];
    const long = terms.filter((t) => [...t].length >= 3);
    const short = terms.filter((t) => [...t].length < 3);
    const hits = new Map<
      number,
      { score: number; row: { chunk_id: number; document_id: string; title: string; synced_at: number; text: string } }
    >();
    const add = (
      r: { chunk_id: number; document_id: string; title: string; synced_at: number; text: string },
      score: number,
    ) => {
      const cur = hits.get(r.chunk_id);
      if (cur) cur.score += score;
      else hits.set(r.chunk_id, { score, row: r });
    };
    if (long.length) {
      const match = long.map((t) => `"${t}"`).join(" OR ");
      const rows = this.db
        .prepare(
          "SELECT c.chunk_id,d.document_id,d.title,d.synced_at,c.text,bm25(policy_fts) AS rank FROM policy_fts JOIN policy_chunks c ON c.chunk_id=policy_fts.rowid JOIN policy_documents d USING(document_id) WHERE policy_fts MATCH ? ORDER BY rank LIMIT 40",
        )
        .all(match) as { chunk_id: number; document_id: string; title: string; synced_at: number; text: string; rank: number }[];
      for (const r of rows) add(r, 1 + Math.min(5, -r.rank));
    }
    for (const t of short) {
      const rows = this.db
        .prepare(
          "SELECT c.chunk_id,d.document_id,d.title,d.synced_at,c.text FROM policy_chunks c JOIN policy_documents d USING(document_id) WHERE instr(c.text,?)>0 LIMIT 40",
        )
        .all(t) as { chunk_id: number; document_id: string; title: string; synced_at: number; text: string }[];
      for (const r of rows) add(r, 0.5);
    }
    return [...hits.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, 20)
      .map(({ row: r }) => ({
        chunk_id: r.chunk_id,
        document_id: r.document_id,
        title: r.title,
        synced_at: r.synced_at,
        text: r.text,
        doc_id: `cloud:${r.document_id}`,
        location: `chunk:${r.chunk_id}`,
      }));
  }
  close() {
    this.db.close();
  }
}
