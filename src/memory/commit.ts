import { randomUUID } from "node:crypto";
import type { Store } from "../store/db.js";
import { ContentStore, digest } from "../content/store.js";
import { ContentDraftSchema } from "../agent/content-reviewer.js";
import type { AccessContext } from "../security/context.js";
import { OaError } from "../core/errors.js";
export function commitConfirmedDraft(
  store: Store,
  content: ContentStore,
  id: string,
  hash: string,
  ctx: AccessContext,
) {
  if (
    ctx.kind !== "trusted-user" ||
    !ctx.capabilities.includes("draft:confirm")
  )
    throw new OaError("POLICY_DENIED", "需要可信用户确认");
  return store.tx(() => {
    const d = store.db
      .prepare("SELECT * FROM content_drafts WHERE draft_id=?")
      .get(id) as
      | {
          version_id: string;
          draft_hash: string;
          result_json: string;
          status: string;
        }
      | undefined;
    if (!d || d.draft_hash !== hash)
      throw new OaError("DOCUMENT_CHANGED", "草稿已变化");
    if (d.status === "confirmed") return { confirmed: true };
    const v = content.readVersion(d.version_id, ctx);
    if (v.kind === "oa")
      throw new OaError("POLICY_DENIED", "OA 来源须先提交并核验");
    const draft = ContentDraftSchema.parse(JSON.parse(d.result_json));
    if (
      draft.needsHumanCheck.length ||
      draft.tasks.some((t) => t.uncertain || !t.units.length) ||
      draft.meetings.some((m) => m.uncertain)
    )
      throw new OaError(
        "CONFIRMATION_REQUIRED",
        "请先核对草稿中的责任、日期及待确认事项",
      );
    for (const t of draft.tasks) {
      const evidence = v.chunks.find((c) => c.unit_id === t.unitId);
      if (!evidence || !String(evidence.raw_text).includes(t.quote))
        throw new OaError("EXTRACTION_INCOMPLETE", "依据不匹配");
      store.db
        .prepare(
          "INSERT OR IGNORE INTO tasks(task_id,request_id,source_title,seq,item,units_json,deadline,quote,source,status,created_by,created_at,updated_at,source_id,origin_version_id,extraction_key,evidence_json) VALUES(?,?,?,?,?,?,?,?,?,'open',?,?,?,?,?,?,?)",
        )
        .run(
          `t_${randomUUID()}`,
          v.source_id,
          v.title,
          Number(
            store.db
              .prepare(
                "SELECT COALESCE(MAX(seq),0)+1 AS n FROM tasks WHERE request_id=?",
              )
              .get(v.source_id)!.n,
          ),
          t.item,
          JSON.stringify(t.units),
          t.deadline,
          t.quote,
          t.unitId,
          ctx.principalId,
          Date.now(),
          Date.now(),
          v.source_id,
          v.version_id,
          digest(
            JSON.stringify([
              t.unitId,
              t.quote.normalize("NFC"),
              t.item.normalize("NFC"),
            ]),
          ),
          String(evidence.evidence_json),
        );
    }
    for (const m of draft.meetings) {
      const evidence = v.chunks.find((c) => c.unit_id === m.unitId);
      if (!evidence || !String(evidence.raw_text).includes(m.quote))
        throw new OaError("EXTRACTION_INCOMPLETE", "会议依据不匹配");
      if (!m.date && !m.startAt) continue;
      store.db
        .prepare(
          "INSERT OR IGNORE INTO calendar_events(event_id,source_id,title,start_at,end_at,all_day,evidence_json) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          digest(v.source_id + ":" + m.key),
          v.source_id,
          m.title,
          m.startAt ?? m.date,
          m.endAt,
          m.startAt ? 0 : 1,
          JSON.stringify({ unitId: m.unitId, quote: m.quote }),
        );
    }
    store.db
      .prepare(
        "UPDATE content_drafts SET status='confirmed',confirmed_by=?,confirmed_at=? WHERE draft_id=?",
      )
      .run(ctx.principalId, Date.now(), id);
    return { confirmed: true };
  });
}
