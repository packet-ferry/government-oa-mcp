import { randomUUID } from "node:crypto";
import { PublishStore, type ReleasePayload } from "./publish-store.js";
import { digest } from "../content/store.js";
import type { DocsDriver } from "./google-docs.js";
import type { DriveDriver } from "./google-drive.js";
import { OaError } from "../core/errors.js";
export function splitUtf16(text: string, limit: number): string[] {
  if (limit < 2) throw new Error("invalid limit");
  const out: string[] = [];
  while (text.length) {
    let n = Math.min(limit, text.length);
    if (n < text.length && /[\uD800-\uDBFF]/.test(text[n - 1]!)) n--;
    const para = text.lastIndexOf("\n", n - 1);
    if (para > n / 2) n = para + 1;
    out.push(text.slice(0, n));
    text = text.slice(n);
  }
  return out;
}
function header(p: ReleasePayload, id: string) {
  const shortId = id.slice(0, 16);
  return `## ${p.title}\n时间：${p.time}\n业务分类：${p.domains.join("、")}\n信息来源：${p.source}\n关键词：${p.keywords.join("、")}\n引用编号：${shortId}\n\n`;
}
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}
export function hasSyncedBlock(docText: string, block: { block_id: string; text: string }): boolean {
  if (docText.includes(block.text)) return true;
  const startTag = `[OA-BLOCK ${block.block_id} `;
  const endTag = `[/OA-BLOCK ${block.block_id}]`;
  const startIdx = docText.indexOf(startTag);
  if (startIdx < 0) return false;
  const headerEnd = docText.indexOf("]", startIdx);
  if (headerEnd < 0) return false;
  const endIdx = docText.indexOf(endTag, headerEnd + 1);
  if (endIdx < 0) return false;
  const remoteInner = normalizeNewlines(docText.slice(headerEnd + 1, endIdx));
  const localHeaderEnd = block.text.indexOf("]", block.text.indexOf(startTag));
  const localEndIdx = block.text.indexOf(endTag, localHeaderEnd + 1);
  if (localHeaderEnd < 0 || localEndIdx < 0) return false;
  const localInner = normalizeNewlines(block.text.slice(localHeaderEnd + 1, localEndIdx));
  return remoteInner === localInner;
}
interface Block {
  block_id: string;
  seq: number;
  text: string;
  content_hash: string;
  volume_id: string | null;
  revision: string | null;
  status: string;
}
interface Volume {
  volume_id: string;
  document_id: string | null;
  creation_id: string;
  seq: number;
  status: string;
}
function retryAfter(e: unknown, now: number): number {
  const raw = e instanceof OaError ? e.details?.retry_after : null;
  if (typeof raw !== "string") return 0;
  const seconds = Number(raw);
  return Number.isFinite(seconds)
    ? Math.max(0, seconds * 1000)
    : Math.max(0, Date.parse(raw) - now) || 0;
}
export interface VolumeCreatedEvent {
  collection: string;
  seq: number;
  volumeId: string;
  documentId: string;
  url: string;
}
export interface VolumeSyncedEvent {
  collection: string;
  seq: number;
  volumeId: string;
  documentId: string;
}
export class CloudSync {
  constructor(
    private store: PublishStore,
    private docs: DocsDriver,
    private drive: DriveDriver,
    private maxUnits = 450000,
    private chunkUnits = 50000,
    private onVolumeCreated?: (event: VolumeCreatedEvent) => void,
    private onVolumeSynced?: (event: VolumeSyncedEvent) => void | Promise<void>,
  ) {
    if (chunkUnits < 1000 || maxUnits < 1000)
      throw new Error("Invalid cloud block limits");
  }
  async tick(now = Date.now()) {
    // Global lock is renewed. Uncertain network outcomes persist before the lease can expire.
    const token = randomUUID();
    const locked = this.store.tx(() => {
      const l = this.store.db
        .prepare("SELECT * FROM sync_lock WHERE id=1")
        .get() as { expires_at: number } | undefined;
      if (l && l.expires_at > now) return false;
      this.store.db
        .prepare("INSERT OR REPLACE INTO sync_lock VALUES(1,?,?)")
        .run(token, now + 120000);
      return true;
    });
    if (!locked) return;
    const beat = setInterval(
      () =>
        this.store.db
          .prepare("UPDATE sync_lock SET expires_at=? WHERE token=?")
          .run(Date.now() + 120000, token),
      10000,
    );
    try {
      const j = this.store.db
        .prepare(
          "SELECT j.*,r.payload_json FROM sync_jobs j JOIN releases r USING(release_id) WHERE j.status IN ('queued','appending','verifying') AND j.next_run_at<=? AND NOT EXISTS(SELECT 1 FROM sync_jobs x WHERE x.collection=j.collection AND x.status IN ('uncertain','auth_required')) ORDER BY j.rowid LIMIT 1",
        )
        .get(now) as
        | {
            job_id: string;
            release_id: string;
            collection: string;
            payload_json: string;
            attempts: number;
          }
        | undefined;
      if (!j) return;
      try {
        const payload: ReleasePayload = JSON.parse(j.payload_json);
        this.store.tx(() => {
          if (
            this.store.db
              .prepare("SELECT 1 FROM cloud_blocks WHERE job_id=?")
              .get(j.job_id)
          )
            return;
          const parts = splitUtf16(
            header(payload, j.release_id) + payload.text,
            Math.min(this.chunkUnits - 250, this.maxUnits - 250),
          );
          parts.forEach((part, i) => {
            const id = digest(`${j.release_id}:${j.collection}:${i}`),
              hash = digest(part),
              text = `\n[OA-BLOCK ${id} ${hash}]\n${part}\n[/OA-BLOCK ${id}]\n`;
            this.store.db
              .prepare(
                "INSERT INTO cloud_blocks(block_id,job_id,seq,text,content_hash,status) VALUES(?,?,?,?,?,'queued')",
              )
              .run(id, j.job_id, i, text, digest(text));
          });
        });
        const blocks = this.store.db
          .prepare("SELECT * FROM cloud_blocks WHERE job_id=? ORDER BY seq")
          .all(j.job_id) as unknown as Block[];
        const touchedVolumes = new Map<string, Volume>();
        for (const b of blocks) {
          if (b.status === "synced") continue;
          let volume = b.volume_id
            ? (this.store.db
                .prepare("SELECT * FROM cloud_volumes WHERE volume_id=?")
                .get(b.volume_id) as unknown as Volume)
            : undefined;
          if (volume && b.status !== "queued") {
            const s = await this.docs.getSnapshot(volume.document_id!);
            if (hasSyncedBlock(s.text, b)) {
              this.store.db
                .prepare(
                  "UPDATE cloud_blocks SET status='synced' WHERE block_id=?",
                )
                .run(b.block_id);
              continue;
            }
            if (s.revision !== b.revision || s.text.includes(b.block_id))
              throw new OaError("SYNC_UNCERTAIN", "追加结果不明，需核验");
          }
          volume ??= await this.volume(j.collection);
          let s = await this.docs.getSnapshot(volume.document_id!);
          if (hasSyncedBlock(s.text, b)) {
            this.store.db
              .prepare(
                "UPDATE cloud_blocks SET status='synced' WHERE block_id=?",
              )
              .run(b.block_id);
            continue;
          }
          if (s.text.includes(b.block_id))
            throw new OaError("SYNC_UNCERTAIN", "远端标记存在但正文不一致");
          if (s.text.length + b.text.length > this.maxUnits) {
            this.store.db
              .prepare(
                "UPDATE cloud_volumes SET status='full',units=? WHERE volume_id=?",
              )
              .run(s.text.length, volume.volume_id);
            volume = await this.volume(j.collection);
            s = await this.docs.getSnapshot(volume.document_id!);
          }
          if (s.text.length + b.text.length > this.maxUnits)
            throw new OaError("LIMIT_EXCEEDED", "追加块超过分卷容量");
          this.store.db
            .prepare(
              "UPDATE cloud_blocks SET status='appending',volume_id=?,revision=? WHERE block_id=?",
            )
            .run(volume.volume_id, s.revision, b.block_id);
          this.store.db
            .prepare("UPDATE sync_jobs SET status='appending' WHERE job_id=?")
            .run(j.job_id);
          try {
            await this.docs.appendBlock(s, b.text);
          } catch (e) {
            if (e instanceof OaError && e.code === "DOCUMENT_CHANGED") {
              this.store.db
                .prepare(
                  "UPDATE cloud_blocks SET status='queued' WHERE block_id=?",
                )
                .run(b.block_id);
              throw e;
            } /* Verify transport failures before any replay. */
          }
          const after = await this.docs.getSnapshot(volume.document_id!);
          if (!hasSyncedBlock(after.text, b))
            throw new OaError("SYNC_UNCERTAIN", "无法核验远端追加内容");
          this.store.db
            .prepare("UPDATE cloud_blocks SET status='synced' WHERE block_id=?")
            .run(b.block_id);
          this.store.db
            .prepare(
              "UPDATE cloud_volumes SET units=?,tab_id=? WHERE volume_id=?",
            )
            .run(after.text.length, after.tabId, volume.volume_id);
          if (volume.document_id) touchedVolumes.set(volume.document_id, volume);
        }
        this.store.db
          .prepare(
            "UPDATE sync_jobs SET status='synced',error_code=NULL WHERE job_id=?",
          )
          .run(j.job_id);
        if (this.onVolumeSynced && touchedVolumes.size > 0) {
          for (const [documentId, vol] of touchedVolumes.entries()) {
            try {
              await this.onVolumeSynced({
                collection: j.collection,
                seq: vol.seq,
                volumeId: vol.volume_id,
                documentId,
              });
            } catch {
              /* 远端刷新失败不影响 Google Docs 同步完成状态 */
            }
          }
        }
      } catch (e) {
        const code = e instanceof OaError ? e.code : "INTERNAL",
          retry = e instanceof OaError ? e.retryable : true;
        const status =
          code === "CLOUD_AUTH_REQUIRED"
            ? "auth_required"
            : code === "SYNC_UNCERTAIN"
              ? "uncertain"
              : j.attempts >= 7 || (!retry && code !== "DOCUMENT_CHANGED")
                ? "failed"
                : "queued";
        this.store.db
          .prepare(
            "UPDATE sync_jobs SET status=?,attempts=attempts+1,error_code=?,next_run_at=? WHERE job_id=?",
          )
          .run(
            status,
            code,
            now +
              Math.max(
                Math.min(3600000, 1000 * 2 ** (j.attempts + 1)),
                retryAfter(e, now),
              ),
            j.job_id,
          );
      }
    } finally {
      clearInterval(beat);
      this.store.db.prepare("DELETE FROM sync_lock WHERE token=?").run(token);
    }
  }
  private async volume(collection: string): Promise<Volume> {
    let v = this.store.db
      .prepare(
        "SELECT * FROM cloud_volumes WHERE collection=? AND status IN ('active','creating','creation_uncertain') ORDER BY seq DESC LIMIT 1",
      )
      .get(collection) as unknown as Volume | undefined;
    if (v?.status === "creation_uncertain") {
      const id = await this.drive.findVolume(v.creation_id);
      if (!id) throw new OaError("SYNC_UNCERTAIN", "分卷创建结果待人工核验");
      this.store.db
        .prepare(
          "UPDATE cloud_volumes SET document_id=?,status='active' WHERE volume_id=?",
        )
        .run(id, v.volume_id);
      this.onVolumeCreated?.({
        collection,
        seq: v.seq,
        volumeId: v.volume_id,
        documentId: id,
        url: `https://docs.google.com/document/d/${id}/edit`,
      });
      return { ...v, document_id: id, status: "active" };
    }
    if (v?.status === "creating") {
      this.store.db
        .prepare(
          "UPDATE cloud_volumes SET status='creation_uncertain' WHERE volume_id=?",
        )
        .run(v.volume_id);
      throw new OaError("SYNC_UNCERTAIN", "创建中断，需查回分卷");
    }
    if (v) return v;
    v = this.store.tx(() => {
      const seq = Number(
        this.store.db
          .prepare(
            "SELECT COALESCE(MAX(seq),0)+1 AS n FROM cloud_volumes WHERE collection=?",
          )
          .get(collection)!.n,
      );
      const x = {
        volume_id: randomUUID(),
        document_id: null,
        creation_id: randomUUID(),
        seq,
        status: "creating",
      };
      this.store.db
        .prepare(
          "INSERT INTO cloud_volumes(volume_id,collection,seq,creation_id,status) VALUES(?,?,?,?,'creating')",
        )
        .run(x.volume_id, collection, seq, x.creation_id);
      return x;
    });
    try {
      const id = await this.drive.createVolume(
        `${collection}—第 ${v.seq} 卷`,
        v.creation_id,
      );
      this.store.db
        .prepare(
          "UPDATE cloud_volumes SET document_id=?,status='active' WHERE volume_id=?",
        )
        .run(id, v.volume_id);
      this.onVolumeCreated?.({
        collection,
        seq: v.seq,
        volumeId: v.volume_id,
        documentId: id,
        url: `https://docs.google.com/document/d/${id}/edit`,
      });
      return { ...v, document_id: id, status: "active" };
    } catch {
      this.store.db
        .prepare(
          "UPDATE cloud_volumes SET status='creation_uncertain' WHERE volume_id=?",
        )
        .run(v.volume_id);
      const id = await this.drive.findVolume(v.creation_id);
      if (id) {
        this.store.db
          .prepare(
            "UPDATE cloud_volumes SET document_id=?,status='active' WHERE volume_id=?",
          )
          .run(id, v.volume_id);
        return { ...v, document_id: id, status: "active" };
      }
      throw new OaError("SYNC_UNCERTAIN", "分卷创建结果不明");
    }
  }
}
