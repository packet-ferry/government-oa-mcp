import {
  lstat,
  readdir,
  realpath,
  mkdir,
  copyFile,
  rename,
  rm,
  readFile,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID, createHmac, timingSafeEqual } from "node:crypto";
import type { Config } from "../core/config.js";
import type { Store } from "../store/db.js";
import { sha256File } from "../extract/service.js";
import { digest } from "../content/store.js";
import { OaError } from "../core/errors.js";
import { probeAudio } from "./probe.js";
export class AudioInbox {
  private seen = new Map<string, { fingerprint: string; since: number }>();
  constructor(
    private cfg: Config,
    private store: Store,
  ) {}
  async scanInbox(inboxId: string, now = Date.now()) {
    const root = this.cfg.audio.inboxes[inboxId];
    if (!this.cfg.audio.enabled || !root || !path.isAbsolute(root))
      throw new OaError("CONFIG_INVALID", "录音收件箱未启用或未配置");
    const rootStat = await lstat(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
      throw new OaError("AUDIO_INVALID", "收件箱必须为真实目录");
    const base = await realpath(root);
    const imports: string[] = [];
    for (const name of await readdir(base)) {
      if (!/\.(wav|mp3|m4a|aac|flac|ogg|opus|mp4)$/i.test(name)) continue;
      const file = path.join(base, name),
        st = await lstat(file);
      if (
        st.isSymbolicLink() ||
        !st.isFile() ||
        st.size <= 0 ||
        st.size > this.cfg.audio.max_bytes
      )
        continue;
      const fingerprint = digest(
        JSON.stringify([name, st.dev, st.ino, st.size, st.mtimeMs]),
      );
      const prev = this.seen.get(file);
      if (!prev || prev.fingerprint !== fingerprint) {
        this.seen.set(file, { fingerprint, since: now });
        continue;
      }
      if (now - prev.since < this.cfg.audio.stable_ms) continue;
      const existing = this.store.db
        .prepare(
          "SELECT import_id FROM audio_imports WHERE inbox_id=? AND fingerprint=?",
        )
        .get(inboxId, fingerprint) as { import_id: string } | undefined;
      if (existing) {
        imports.push(existing.import_id);
        continue;
      }
      const dir = this.store.dir("content-assets"),
        tmp = path.join(dir, `.${randomUUID()}.part`);
      try {
        await copyFile(file, tmp);
        const after = await lstat(file);
        if (
          st.size !== after.size ||
          st.mtimeMs !== after.mtimeMs ||
          after.isSymbolicLink()
        )
          continue;
        const sha = await sha256File(tmp);
        const probe = await probeAudio(tmp, this.cfg.audio.ffprobe);
        if (probe.timeSource === "birthtime") {
          probe.birthtime =
            st.birthtimeMs > 0 ? st.birthtime.toISOString() : null;
          probe.recordedAt = probe.birthtime ?? new Date(now).toISOString();
          probe.timeSource = probe.birthtime ? "birthtime" : "import";
        }
        if (
          this.cfg.audio.filename_time_rule === "yyyymmdd_hhmmss" &&
          probe.timeSource !== "container"
        ) {
          const match =
            /^(\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})(?:[_.-]|$)/.exec(
              name,
            );
          if (match) {
            const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}+08:00`;
            if (Number.isFinite(Date.parse(iso))) {
              probe.recordedAt = new Date(iso).toISOString();
              probe.timeSource = "filename";
              probe.timeUncertain = true;
            }
          }
        }
        const hmacKey = this.cfg.audio.metadata_hmac_env
          ? process.env[this.cfg.audio.metadata_hmac_env]
          : undefined;
        if (hmacKey) {
          const companion = file + ".json";
          const info = await lstat(companion).catch(() => null);
          if (
            info &&
            info.isFile() &&
            !info.isSymbolicLink() &&
            info.size < 8192
          ) {
            try {
              const m = JSON.parse(await readFile(companion, "utf8"));
              const signed = JSON.stringify({
                audio_sha256: m.audio_sha256,
                recorded_at: m.recorded_at,
              });
              const signature = Buffer.from(String(m.signature), "hex");
              const expected = createHmac("sha256", hmacKey)
                .update(signed)
                .digest();
              if (
                m.audio_sha256 === sha &&
                signature.length === expected.length &&
                timingSafeEqual(signature, expected) &&
                typeof m.recorded_at === "string" &&
                /(Z|[+-]\d{2}:?\d{2})$/i.test(m.recorded_at) &&
                Number.isFinite(Date.parse(m.recorded_at))
              ) {
                const recordedAt = new Date(m.recorded_at).toISOString();
                const conflict =
                  probe.timeSource === "container" &&
                  probe.recordedAt !== recordedAt;
                probe.recordedAt = recordedAt;
                probe.timeSource = "manifest";
                probe.timeUncertain = conflict;
              }
            } catch {
              /* Invalid or unsigned companion data is never trusted. */
            }
          }
        }
        if (probe.durationS > this.cfg.audio.max_duration_s)
          throw new OaError("AUDIO_INVALID", "录音超过时长上限");
        const dest = path.join(dir, sha);
        await rename(tmp, dest);
        const id = `audio_${randomUUID()}`,
          status =
            probe.durationS < this.cfg.audio.min_duration_s
              ? "skipped_short"
              : "queued";
        this.store.tx(() => {
          this.store.db
            .prepare("INSERT OR IGNORE INTO content_assets VALUES(?,?,?,?,?)")
            .run(sha, dest, st.size, "audio", now);
          this.store.db
            .prepare("INSERT OR IGNORE INTO audio_imports VALUES(?,?,?,?,?,?)")
            .run(id, inboxId, fingerprint, sha, JSON.stringify(probe), status);
        });
        const saved = this.store.db
          .prepare(
            "SELECT import_id FROM audio_imports WHERE inbox_id=? AND fingerprint=?",
          )
          .get(inboxId, fingerprint) as { import_id: string };
        imports.push(saved.import_id);
      } finally {
        await rm(tmp, { force: true });
      }
    }
    return imports;
  }
}
