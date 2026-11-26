import { defaultReleaseCollection, RELEASE_COLLECTIONS } from "../cloud/collections.js";
import { analyzeRecording, stageRecordingTasks } from "../agent/recording-review.js";
import { randomUUID } from "node:crypto";
import { importMinute } from "../content/feishu-minutes.js";
import {
  extractOaCardForRelease,
  MAX_OA_RELEASE_TEXT_CHARS,
  type OaCardForRelease,
} from "../content/oa-publish.js";
import { z } from "zod";
import type { App } from "../app.js";
import { localUser } from "../security/context.js";
import { ContentDraftSchema } from "../agent/content-reviewer.js";
import { commitConfirmedDraft } from "../memory/commit.js";
import { digest } from "../content/store.js";
import { OaError } from "../core/errors.js";
import { searchHistory } from "../memory/retrieval.js";
import type { ReleasePayload } from "../cloud/publish-store.js";
const str = (v: unknown) => z.string().min(1).max(200).parse(v);
const TranscriptPublication = z.object({
  collection: z.enum(RELEASE_COLLECTIONS).optional(),
  title: z.string().trim().min(1).max(500),
  time: z.string().trim().max(100),
  domains: z.array(z.string().trim().min(1).max(50)).max(20),
  source: z.string().trim().max(500),
  keywords: z.array(z.string().trim().min(1).max(50)).max(30),
}).strict();

function publicationDefaults(row: Record<string, unknown>) {
  const metadata = JSON.parse(String(row.metadata_json ?? "{}"));
  const recorded = metadata.timeUncertain === false && typeof metadata.recordedAt === "string"
    ? Date.parse(metadata.recordedAt) : NaN;
  const hasRecorded = Number.isFinite(recorded);
  const date = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(hasRecorded ? recorded : Number(row.created_at));
  return {
    date,
    title: date + " " + String(row.title).slice(0, 450),
    time: date + (hasRecorded ? "" : "（入库时间）"),
    source: row.kind === "feishu-minutes" ? "飞书妙记逐字稿" : "本地录音转写",
  };
}
export async function assistantRequest(
  app: App,
  method: string,
  p: string,
  b: Record<string, unknown>,
  user: string,
) {
  const ctx = localUser(user);
  if (method === "GET") {
    if (p === "/assistant/contents")
      return {
        collections: RELEASE_COLLECTIONS,
        contents: app.store.db
          .prepare(
            "SELECT s.source_id,s.title,s.kind,v.data_class,v.version_id,v.completeness,v.created_at,v.metadata_json,EXISTS(SELECT 1 FROM kb_docs k WHERE k.source_id=s.source_id) AS is_policy FROM content_sources s JOIN content_versions v USING(source_id) ORDER BY v.created_at DESC LIMIT 200",
          )
          .all().map(({ metadata_json, is_policy, ...row }) => ({
            ...row,
            collection: defaultReleaseCollection(String(row.kind), Boolean(is_policy)),
            publication: row.kind === "audio" || row.kind === "feishu-minutes"
              ? publicationDefaults({ ...row, metadata_json }) : undefined,
          })),
        drafts: app.store.db
          .prepare(
            "SELECT draft_id,version_id,draft_hash,status FROM content_drafts ORDER BY rowid DESC LIMIT 200",
          )
          .all(),
        releases: app.store.db
          .prepare(
            "SELECT release_id,content_hash,status FROM release_reviews ORDER BY rowid DESC LIMIT 200",
          )
          .all(),
      };
    if (p === "/assistant/audio")
      return {
        recordings: app.store.db
          .prepare(
            "SELECT import_id,inbox_id,metadata_json,status FROM audio_imports ORDER BY rowid DESC LIMIT 200",
          )
          .all(),
      };
    if (p === "/assistant/jobs")
      return {
        jobs: app.store.db
          .prepare(
            "SELECT job_id,kind,status,error_code FROM processing_jobs ORDER BY created_at DESC LIMIT 200",
          )
          .all(),
      };
    if (p === "/assistant/reminders") {
      const remoteTasks = app.googleTasks.listId
        ? new Map((await app.googleTasks.tasks({ status: "open" })).map((task) => [task.task_id, task]))
        : undefined;
      const reminders = app.store.db
        .prepare(
          "SELECT event_id,kind,payload_json,created_at FROM domain_events WHERE status='pending' AND kind IN ('task-reminder','meeting-reminder') ORDER BY created_at DESC LIMIT 200",
        )
        .all()
        .flatMap<Record<string, unknown>>((row) => {
          const payload = JSON.parse(String(row.payload_json));
          if (row.kind === "task-reminder") {
            const task = remoteTasks ? remoteTasks.get(payload.taskId) : app.memory.task(payload.taskId);
            if (
              !task ||
              task.status === "done" ||
              task.status === "cancelled" ||
              task.updated_at !== payload.revision
            )
              return [];
            return [
              {
                ...row,
                item: task.item,
                units: task.units,
                deadline: task.deadline,
              },
            ];
          }
          const event = app.store.db
            .prepare(
              "SELECT * FROM calendar_events WHERE event_id=? AND status='confirmed' AND revision=?",
            )
            .get(payload.eventId, payload.revision);
          return event
            ? [{ ...row, title: event.title, start_at: event.start_at }]
            : [];
        });
      return { reminders };
    }
    if (p.startsWith("/assistant/sync-status/")) {
      const id = str(p.split("/").at(-1));
      const record = app.publish?.db.prepare(
        "SELECT status,error_code FROM sync_jobs WHERE job_id=?",
      ).get(id);
      if (!record) throw new OaError("INVALID_ARGUMENT", "找不到同步任务");
      const volumes = app.publish!.db.prepare(
        "SELECT DISTINCT v.seq,v.document_id FROM cloud_blocks b JOIN cloud_volumes v USING(volume_id) WHERE b.job_id=? AND b.status='synced' AND v.status<>'archived' ORDER BY v.seq",
      ).all(id);
      return { ...record, volumes };
    }
    if (p === "/assistant/volumes")
      return { collections: RELEASE_COLLECTIONS, volumes: app.publish?.volumes() ?? [] };
    if (p.startsWith("/assistant/versions/"))
      return app.content.readVersion(str(p.split("/").at(-1)), ctx);
    if (p.startsWith("/assistant/drafts/")) {
      const d = app.store.db
        .prepare("SELECT * FROM content_drafts WHERE draft_id=?")
        .get(str(p.split("/").at(-1)));
      if (!d) throw new OaError("INVALID_ARGUMENT", "草稿不存在");
      app.content.readVersion(String(d.version_id), ctx);
      return d;
    }
    if (p.startsWith("/assistant/releases/")) {
      const d = app.store.db
        .prepare("SELECT * FROM release_reviews WHERE release_id=?")
        .get(str(p.split("/").at(-1)));
      if (!d) throw new OaError("INVALID_ARGUMENT", "发布草稿不存在");
      app.content.readVersion(String(d.version_id), ctx);
      const job = app.publish?.db.prepare(
        "SELECT job_id FROM sync_jobs WHERE release_id=? ORDER BY rowid DESC LIMIT 1",
      ).get(String(d.release_id));
      return { ...d, sync_job_id: job?.job_id };
    }
    if (p.startsWith("/assistant/job-result/")) {
      const d = app.store.db
        .prepare(
          "SELECT job_id,status,result_json FROM processing_jobs WHERE job_id=?",
        )
        .get(str(p.split("/").at(-1)));
      if (!d) throw new OaError("INVALID_ARGUMENT", "任务不存在");
      return d;
    }
  }
  if (method === "POST") {
    if (p === "/assistant/feishu-minutes/import")
      return importMinute(app.content, b.url);
    if (p === "/assistant/audio/process")
      return { job_id: app.audio.enqueueInbox(str(b.inbox_id)) };
    if (p === "/assistant/sync/retry") {
      if (!app.publish) throw new OaError("CONFIG_INVALID", "云发布未启用");
      app.publish.db
        .prepare(
          "UPDATE sync_jobs SET status='queued',attempts=0,next_run_at=? WHERE job_id=? AND status IN ('uncertain','auth_required','failed')",
        )
        .run(Date.now(), str(b.job_id));
      return { ok: true };
    }
    if (p === "/assistant/audio/retry") {
      const id = str(b.import_id);
      const r = app.store.db
        .prepare("SELECT status FROM audio_imports WHERE import_id=?")
        .get(id);
      if (!r) throw new OaError("INVALID_ARGUMENT", "录音不存在");
      app.store.db
        .prepare("UPDATE audio_imports SET status='queued' WHERE import_id=?")
        .run(id);
      app.store.db
        .prepare(
          "UPDATE processing_jobs SET status='queued',attempts=0,next_run_at=? WHERE idempotency_key=? AND status='failed'",
        )
        .run(Date.now(), `audio:${id}`);
      return {
        job_id: app.jobs.enqueue("audio", `audio:${id}`, {
          importId: id,
          forceShort: true,
        }),
      };
    }
    if (p === "/assistant/search") return searchHistory(app, str(b.query), ctx);
    if (p === "/assistant/drafts/edit") {
      const id = str(b.draft_id),
        hash = str(b.hash),
        draft = ContentDraftSchema.parse(b.draft);
      const old = app.store.db
        .prepare("SELECT * FROM content_drafts WHERE draft_id=?")
        .get(id);
      if (!old || old.draft_hash !== hash || old.status !== "pending")
        throw new OaError("DOCUMENT_CHANGED", "草稿已变化或已确认");
      app.content.readVersion(String(old.version_id), ctx);
      const next = digest(JSON.stringify(draft));
      app.store.db
        .prepare(
          "UPDATE content_drafts SET result_json=?,draft_hash=? WHERE draft_id=? AND draft_hash=?",
        )
        .run(JSON.stringify(draft), next, id, hash);
      return { hash: next };
    }
    if (p === "/assistant/drafts/confirm")
      return commitConfirmedDraft(
        app.store,
        app.content,
        str(b.draft_id),
        str(b.hash),
        ctx,
      );
    if (p === "/assistant/releases/propose") {
      if (!app.releases) throw new OaError("CONFIG_INVALID", "云发布未启用");
      const id = str(b.version_id);
      app.content.readVersion(id, ctx);
      return {
        job_id: app.jobs.enqueue(
          "release-review-request",
          `release-request:${id}`,
          { versionId: id },
        ),
      };
    }
    if (p === "/assistant/recordings/analyze")
      return analyzeRecording(app, str(b.version_id), ctx);
    if (p === "/assistant/recordings/task-draft") {
      const id = str(b.version_id);
      const draft = stageRecordingTasks(app, id, b.tasks, ctx);
      const result = JSON.stringify(draft);
      const hash = digest(result);
      app.store.db.prepare(
        "INSERT INTO content_drafts(draft_id,version_id,draft_hash,result_json,status) SELECT ?,?,?,?,'pending' WHERE NOT EXISTS (SELECT 1 FROM content_drafts WHERE version_id=? AND draft_hash=?)",
      ).run(randomUUID(), id, hash, result, id, hash);
      return { ok: true };
    }
    if (p === "/assistant/releases/extract-oa-card") {
      if (!app.releases) throw new OaError("CONFIG_INVALID", "云发布未启用");
      const card = app.store.db.prepare(
        "SELECT card_id,request_id,title,status,archive_status,card_json,received_at,final_opinion FROM web_cards WHERE card_id=?",
      ).get(str(b.card_id)) as OaCardForRelease | undefined;
      if (!card?.card_json || !["ready", "submit_failed", "submitted"].includes(String(card.status)))
        throw new OaError("INVALID_ARGUMENT", "请先完成该件公文的批阅");
      if (card.archive_status === "excluded" || app.config.security.processing_mode !== "non_sensitive")
        throw new OaError("POLICY_DENIED", "这份公文不允许从批阅卡片发布");
      return extractOaCardForRelease(app, card);
    }
    if (p === "/assistant/releases/prepare-oa-card") {
      if (!app.releases) throw new OaError("CONFIG_INVALID", "云发布未启用");
      const card = app.store.db.prepare(
        "SELECT card_id,request_id,title,status,archive_status,card_json,received_at,final_opinion FROM web_cards WHERE card_id=?",
      ).get(str(b.card_id)) as OaCardForRelease | undefined;
      if (!card?.card_json || !["ready", "submit_failed", "submitted"].includes(String(card.status)))
        throw new OaError("INVALID_ARGUMENT", "请先完成该件公文的批阅");
      if (card.archive_status === "excluded" || app.config.security.processing_mode !== "non_sensitive")
        throw new OaError("POLICY_DENIED", "这份公文不允许从批阅卡片发布");
      const payload = z.object({
        ...TranscriptPublication.shape,
        collection: z.enum(["政策与办事依据", "OA 公文与办理记录"]),
        text: z.string().trim().min(1).max(MAX_OA_RELEASE_TEXT_CHARS),
      }).strict().safeParse(b.payload);
      if (!payload.success) throw new OaError("INVALID_ARGUMENT", "请核对集合、标题和发布正文");

      let versionId: string | undefined;
      if (typeof b.version_id === "string" && b.version_id.trim()) {
        const candidate = str(b.version_id.trim());
        const existing = app.store.db.prepare(
          "SELECT v.version_id FROM content_versions v JOIN content_sources s USING(source_id) WHERE v.version_id=? AND s.kind='oa' AND s.namespace='oa-reviewed-card' AND s.external_id=?",
        ).get(candidate, String(card.card_id)) as { version_id: string } | undefined;
        if (existing) versionId = existing.version_id;
      }
      if (!versionId) {
        const snapshot = JSON.parse(String(card.card_json));
        const source = app.content.upsertSource({
          kind: "oa", namespace: "oa-reviewed-card", external_id: String(card.card_id),
          title: String(card.title), data_class: "internal",
        });
        versionId = app.content.saveVersion(source.source_id, [{
          unitId: "review-summary", text: String(snapshot.summary),
        }], { requestId: card.request_id, receivedAt: card.received_at, cardStatus: card.status },
        "review-summary", "internal");
      }
      return app.releases.prepareRelease(versionId, payload.data, ctx);
    }
    if (p === "/assistant/releases/prepare-transcript") {
      if (!app.releases) throw new OaError("CONFIG_INVALID", "云发布未启用");
      const version = app.content.readVersion(str(b.version_id), ctx);
      if (version.kind !== "audio" && version.kind !== "feishu-minutes")
        throw new OaError("INVALID_ARGUMENT", "此入口仅用于录音和妙记逐字稿");
      const { title, time, source } = publicationDefaults(version);
      const fields = b.metadata === undefined
        ? { title, time, source, domains: [], keywords: [] }
        : TranscriptPublication.safeParse(b.metadata);
      if ("success" in fields && !fields.success)
        throw new OaError("INVALID_ARGUMENT", "发布字段格式或长度不符合要求，请核对标题、分类和关键词");
      return app.releases.prepareRelease(version.version_id, {
        ...("success" in fields ? fields.data : fields),
        text: version.chunks.map(chunk => String(chunk.raw_text)).join("\n"),
      }, ctx);
    }
    if (p === "/assistant/releases/prepare") {
      if (!app.releases) throw new OaError("CONFIG_INVALID", "云发布未启用");
      return app.releases.prepareRelease(
        str(b.version_id),
        b.payload as ReleasePayload,
        ctx,
      );
    }
    if (p === "/assistant/releases/approve") {
      if (!app.releases) throw new OaError("CONFIG_INVALID", "云发布未启用");
      return app.releases.approveRelease(str(b.release_id), str(b.hash), ctx);
    }
    if (p === "/assistant/reminders/ack") {
      app.store.db
        .prepare(
          "UPDATE domain_events SET status='acknowledged' WHERE event_id=? AND kind IN ('task-reminder','meeting-reminder')",
        )
        .run(str(b.event_id));
      return { ok: true };
    }
    if (p === "/assistant/draft-document") {
      const input = z
        .object({
          template_id: z.enum(["notice", "request", "minutes"]),
          source_refs: z.array(z.string().max(100)).min(1).max(20),
          instructions: z.string().max(2000).optional(),
        })
        .parse(b);
      for (const id of input.source_refs) app.content.readVersion(id, ctx);
      return {
        job_id: app.jobs.enqueue(
          "draft",
          `draft:${digest(JSON.stringify(input))}`,
          input,
        ),
      };
    }
  }
  throw new OaError("INVALID_ARGUMENT", "未找到助理接口");
}
