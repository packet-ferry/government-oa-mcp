import { createHash, randomUUID } from "node:crypto";
import type { Store } from "../store/db.js";
import type { ContentSource, ContentVersion, DataClass } from "./types.js";
import type { AccessContext } from "../security/context.js";
import { authorizeRead } from "../security/policy.js";
import { OaError } from "../core/errors.js";
export const digest = (v: string) =>
  createHash("sha256").update(v).digest("hex");
export class ContentStore {
  constructor(readonly store: Store) {}
  upsertSource(input: Omit<ContentSource, "source_id">): ContentSource {
    // Existing classification cannot be downgraded by ingestion or model output.
    this.store.db
      .prepare("INSERT OR IGNORE INTO content_sources VALUES(?,?,?,?,?,?)")
      .run(
        `src_${randomUUID()}`,
        input.kind,
        input.namespace,
        input.external_id,
        input.title,
        input.data_class,
      );
    return this.store.db
      .prepare(
        "SELECT * FROM content_sources WHERE kind=? AND namespace=? AND external_id=?",
      )
      .get(
        input.kind,
        input.namespace,
        input.external_id,
      ) as unknown as ContentSource;
  }
  saveVersion(
    sourceId: string,
    chunks: {
      unitId: string;
      text: string;
      cleanText?: string;
      evidence?: object;
    }[],
    metadata: object,
    completeness: string,
    dataClass?: DataClass,
  ): string {
    const hash = digest(JSON.stringify({ chunks, metadata, completeness }));
    return this.store.tx(() => {
      const old = this.store.db
        .prepare(
          "SELECT version_id FROM content_versions WHERE source_id=? AND content_hash=?",
        )
        .get(sourceId, hash) as { version_id: string } | undefined;
      if (old) return old.version_id;
      const id = `ver_${randomUUID()}`;
      this.store.db
        .prepare("INSERT INTO content_versions VALUES(?,?,?,?,?,?,?)")
        .run(
          id,
          sourceId,
          hash,
          JSON.stringify(metadata),
          completeness,
          Date.now(),
          this.store.db
            .prepare("SELECT data_class FROM content_sources WHERE source_id=?")
            .get(sourceId)!.data_class === "restricted"
            ? "restricted"
            : (dataClass ??
                (this.store.db
                  .prepare(
                    "SELECT data_class FROM content_sources WHERE source_id=?",
                  )
                  .get(sourceId)!.data_class as string)),
        );
      for (const c of chunks)
        this.store.db
          .prepare(
            "INSERT INTO content_chunks(version_id,unit_id,raw_text,clean_text,evidence_json) VALUES(?,?,?,?,?)",
          )
          .run(
            id,
            c.unitId,
            c.text,
            c.cleanText ?? null,
            JSON.stringify({
              ...c.evidence,
              sourceId,
              versionId: id,
              unitId: c.unitId,
            }),
          );
      return id;
    });
  }
  readVersion(id: string, ctx: AccessContext) {
    const v = this.store.db
      .prepare(
        "SELECT v.*,s.title,s.kind,CASE WHEN s.data_class='restricted' THEN 'restricted' WHEN s.data_class='internal' AND v.data_class='public' THEN 'internal' ELSE v.data_class END AS data_class FROM content_versions v JOIN content_sources s USING(source_id) WHERE version_id=?",
      )
      .get(id) as unknown as ContentVersion & ContentSource;
    if (!v) throw new OaError("INVALID_ARGUMENT", "内容版本不存在");
    authorizeRead(ctx, v);
    const chunks = this.store.db
      .prepare(
        "SELECT * FROM content_chunks WHERE version_id=? ORDER BY chunk_id",
      )
      .all(id);
    return { ...v, chunks };
  }
  search(query: string, ctx: AccessContext, limit = 20) {
    const rows = this.store.db
      .prepare(
        "SELECT s.source_id,s.title,CASE WHEN s.data_class='restricted' THEN 'restricted' WHEN s.data_class='internal' AND v.data_class='public' THEN 'internal' ELSE v.data_class END AS data_class,v.version_id,c.unit_id,c.raw_text,c.evidence_json FROM content_chunks c JOIN content_versions v USING(version_id) JOIN content_sources s USING(source_id) WHERE instr(c.raw_text,?)>0 ORDER BY v.created_at DESC LIMIT 200",
      )
      .all(query.slice(0, 200));
    return rows
      .filter((r) => {
        try {
          authorizeRead(ctx, r as unknown as ContentSource);
          return true;
        } catch {
          return false;
        }
      })
      .slice(0, Math.min(limit, 50))
      .map((r) => ({
        ...r,
        doc_id: `history:${r.version_id}`,
        location: String(r.unit_id),
      }));
  }
}
