import type { App } from "../app.js";
import { copyFile, stat } from "node:fs/promises";
import path from "node:path";
import { sha256File } from "../extract/service.js";
import { ContentStore } from "./store.js";
export async function captureDocument(
  app: App,
  content: ContentStore,
  requestId: string,
) {
  const doc = await app.oa.readDocument(requestId, {
    refresh: true,
    formTextChars: 40000,
    mode: "api",
  });
  const source = content.upsertSource({
    kind: "oa",
    namespace: app.config.oa.base_url,
    external_id: requestId,
    title: doc.title ?? requestId,
    data_class: app.config.security.processing_mode === "non_sensitive" ? "internal" : "unknown",
  });
  const chunks: { unitId: string; text: string; evidence?: object }[] = [
    { unitId: "form", text: doc.form_text },
  ];
  const reasons: string[] =
    doc.form_text.length >= 40000 ? ["form_budget_reached"] : [];
  for (const att of doc.attachments) {
    if (!att.downloadable) {
      reasons.push("attachment_unavailable");
      continue;
    }
    try {
      const snapshot = await app.attachmentSnapshot(
        requestId,
        att.attachment_id,
      );
      const r = snapshot.result;
      for (const u of r.units) {
        let imageSha: string | undefined;
        if (u.image) {
          const image = app.extraction.manifestFile(snapshot.jobId, u.id);
          if (image) {
            imageSha = await sha256File(image);
            const dest = path.join(app.store.dir("content-assets"), imageSha);
            await copyFile(image, dest);
            app.store.db
              .prepare("INSERT OR IGNORE INTO content_assets VALUES(?,?,?,?,?)")
              .run(
                imageSha,
                dest,
                (await stat(dest)).size,
                "evidence",
                Date.now(),
              );
          }
        }
        chunks.push({
          unitId: `${att.attachment_id}:${u.id}`,
          text: u.text,
          evidence: { page: u.page, attachmentId: att.attachment_id, imageSha },
        });
      }
      const row = app.store.db
        .prepare("SELECT sha256 FROM attachment_sources WHERE attachment_key=?")
        .get(att.attachment_id);
      if (row?.sha256) {
        const blob = app.extraction.blob(String(row.sha256));
        if (blob) {
          const dest = path.join(app.store.dir("content-assets"), blob.sha256);
          await copyFile(blob.path, dest);
          app.store.db
            .prepare("INSERT OR IGNORE INTO content_assets VALUES(?,?,?,?,?)")
            .run(
              blob.sha256,
              dest,
              (await stat(dest)).size,
              "document",
              Date.now(),
            );
        }
      }
      if (
        r.completeness !== "complete" ||
        r.units.some((u) => u.status === "failed" || u.status === "missing")
      )
        reasons.push("attachment_partial");
    } catch {
      reasons.push("attachment_failed");
    }
  }
  return content.saveVersion(
    source.source_id,
    chunks,
    { requestId, contentVersion: doc.content_version, reasons },
    reasons.length ? "partial" : "complete",
    app.config.security.processing_mode === "non_sensitive" ? "internal" : "unknown",
  );
}
