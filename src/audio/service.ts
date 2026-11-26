import { randomUUID } from "node:crypto";
import { sha256File } from "../extract/service.js";
import type { Config } from "../core/config.js";
import type { Store } from "../store/db.js";
import { ContentStore, digest } from "../content/store.js";
import { JobStore } from "../jobs/store.js";
import { localUser } from "../security/context.js";
import { reviewContent } from "../agent/content-reviewer.js";
import { AudioInbox } from "./inbox.js";
import { AsrWorker } from "./worker.js";
import { cleanTranscript } from "./clean.js";
import type { Transcript, AudioProbe } from "./types.js";
import { OaError } from "../core/errors.js";
export class AudioService {
  readonly inbox: AudioInbox;
  readonly worker: AsrWorker;
  constructor(
    private cfg: Config,
    private store: Store,
    private content: ContentStore,
    private jobs: JobStore,
  ) {
    this.inbox = new AudioInbox(cfg, store);
    this.worker = new AsrWorker(cfg.asr);
  }
  enqueueInbox(id: string) {
    if (!this.cfg.audio.enabled || !Object.hasOwn(this.cfg.audio.inboxes, id))
      throw new OaError("CONFIG_INVALID", "收件箱未启用");
    return this.jobs.enqueue(
      "audio-scan",
      `scan:${id}:${Math.floor(Date.now() / this.cfg.audio.scan_interval_ms)}`,
      { inboxId: id },
    );
  }
  async scan(id: string) {
    const ids = await this.inbox.scanInbox(id);
    for (const importId of ids) {
      const r = this.store.db
        .prepare("SELECT status FROM audio_imports WHERE import_id=?")
        .get(importId);
      if (r?.status === "queued")
        this.jobs.enqueue("audio", `audio:${importId}`, { importId });
    }
    return { count: ids.length };
  }
  async processRecording(id: string, signal: AbortSignal) {
    const r = this.store.db
      .prepare(
        "SELECT a.*,c.path FROM audio_imports a JOIN content_assets c ON c.sha256=a.audio_sha WHERE import_id=?",
      )
      .get(id) as
      | { audio_sha: string; path: string; metadata_json: string }
      | undefined;
    if (!r) throw new OaError("AUDIO_INVALID", "录音不存在");
    const modelFingerprint = await sha256File(
      this.cfg.asr.models_dir + "/model.safetensors",
    );
    const key = digest(
      JSON.stringify({
        sha: r.audio_sha,
        modelFingerprint,
        engine: "fun-asr-nano-2512/30s",
        language: "zh",
      }),
    );
    const cached = this.store.db
      .prepare("SELECT result_json FROM transcriptions WHERE cache_key=?")
      .get(key) as { result_json: string } | undefined;
    const t: Transcript = cached
      ? JSON.parse(cached.result_json)
      : await this.worker.transcribe(r.path, signal);
    if (signal.aborted) throw new OaError("INTERNAL", "已取消");
    this.store.db
      .prepare("INSERT OR IGNORE INTO transcriptions VALUES(?,?,?,?)")
      .run(key, r.audio_sha, JSON.stringify(t), Date.now());
    if (t.speechS < this.cfg.audio.min_speech_s) {
      this.store.db
        .prepare(
          "UPDATE audio_imports SET status='skipped_silence' WHERE import_id=?",
        )
        .run(id);
      return { status: "skipped_silence" };
    }
    const metadata: AudioProbe = JSON.parse(r.metadata_json);
    const source = this.content.upsertSource({
      kind: "audio",
      namespace: "inbox",
      external_id:
        r.audio_sha +
        ":" +
        (metadata.timeSource === "container" ||
        metadata.timeSource === "manifest"
          ? metadata.recordedAt
          : "unknown"),
      title: `录音 ${metadata.recordedAt ?? "时间待核对"}`,
      data_class: this.cfg.security.processing_mode === "non_sensitive" ? "internal" : "restricted",
    });
    const version = this.content.saveVersion(
      source.source_id,
      cleanTranscript(t.segments).map((s) => ({
        unitId: s.id,
        text: s.rawText,
        cleanText: s.text,
        evidence: { startMs: s.startMs, endMs: s.endMs },
      })),
      { ...metadata, audioSha: r.audio_sha },
      "complete",
    );
    const result = await reviewContent(
      this.content,
      this.cfg,
      version,
      localUser("audio-worker"),
    );
    if (metadata.timeUncertain) {
      result.needsHumanCheck.push("录制时间不确定，请核对日期和相对期限");
      for (const x of [...result.tasks, ...result.meetings]) x.uncertain = true;
    }
    if (signal.aborted) throw new OaError("INTERNAL", "已取消");
    const hash = digest(JSON.stringify(result));
    this.store.db
      .prepare(
        "INSERT OR IGNORE INTO content_drafts(draft_id,version_id,draft_hash,result_json,status) VALUES(?,?,?,?,'pending')",
      )
      .run(`draft_${randomUUID()}`, version, hash, JSON.stringify(result));
    this.store.db
      .prepare("UPDATE audio_imports SET status='ready' WHERE import_id=?")
      .run(id);
    return { status: "ready" };
  }
}
