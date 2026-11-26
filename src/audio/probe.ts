import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { AudioProbe } from "./types.js";
import { OaError } from "../core/errors.js";
export async function probeAudio(
  file: string,
  ffprobe: string,
): Promise<AudioProbe> {
  if (!path.isAbsolute(ffprobe))
    throw new OaError("CONFIG_INVALID", "ffprobe 必须为绝对路径");
  const text = await new Promise<string>((resolve, reject) =>
    execFile(
      ffprobe,
      ["-v", "error", "-show_format", "-show_streams", "-of", "json", file],
      { timeout: 30000, maxBuffer: 1024 * 1024 },
      (e, out) =>
        e ? reject(new OaError("AUDIO_INVALID", "音频探测失败")) : resolve(out),
    ),
  );
  let d;
  try {
    d = JSON.parse(text);
  } catch {
    throw new OaError("AUDIO_INVALID", "音频元数据无效");
  }
  if (!d.streams?.some((s: { codec_type: string }) => s.codec_type === "audio"))
    throw new OaError("AUDIO_INVALID", "文件没有音轨");
  const durationS = Number(d.format?.duration);
  if (!Number.isFinite(durationS) || durationS <= 0)
    throw new OaError("AUDIO_INVALID", "音频时长无效");
  const st = await stat(file);
  const birth = st.birthtimeMs > 0 ? st.birthtime.toISOString() : null;
  const tags = [
    d.format?.tags?.creation_time,
    ...(d.streams ?? []).map(
      (s: { tags?: { creation_time?: string } }) => s.tags?.creation_time,
    ),
  ].filter((v: unknown): v is string => typeof v === "string");
  const parsed = tags
    .filter(
      (t: string) =>
        /(Z|[+-]\d{2}:?\d{2})$/i.test(t) && Number.isFinite(Date.parse(t)),
    )
    .map((t: string) => new Date(t).toISOString());
  const conflict = new Set(parsed).size > 1;
  return {
    durationS,
    format: String(d.format?.format_name ?? "unknown"),
    recordedAt: parsed[0] ?? birth ?? new Date().toISOString(),
    timeSource: parsed.length ? "container" : birth ? "birthtime" : "import",
    timeUncertain: !parsed.length || conflict,
    birthtime: birth,
  };
}
