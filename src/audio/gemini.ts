import { setTimeout as sleep } from "node:timers/promises";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readSecret } from "../agent/llm.js";
import { OaError } from "../core/errors.js";

export const GEMINI_AUDIO_BODY_LIMIT = 19_000_000;
const MAX_WAV_BYTES = 14_000_000;

const SEGMENT_SECONDS = 360;
const MAX_SEGMENTS = 10;
const MODEL = "gemini-3.5-transcribe";
// A six-minute segment can use almost the whole 10K token minute.
const MIN_REQUEST_INTERVAL_MS = 62_000;
let lastRequestStart = 0;
let requestQueue: Promise<void> = Promise.resolve();

function pacedRequest<T>(request: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const result = requestQueue.then(async () => {
    const delay = lastRequestStart + MIN_REQUEST_INTERVAL_MS - Date.now();
    if (delay > 0) await sleep(delay, undefined, { signal });
    signal?.throwIfAborted();
    lastRequestStart = Date.now();
    return request();
  });
  requestQueue = result.then(() => undefined, () => undefined);
  return result;
}

class EmptyTranscript extends OaError {
  constructor() { super("INTERNAL", "Gemini 未返回转写文字"); }
}

async function transcribeM4a(input: Buffer, ffmpeg: string, key: string, startSegment: number, signal?: AbortSignal) {
  if (input.length < 12 || input.toString("ascii", 4, 8) !== "ftyp")
    throw new OaError("INVALID_ARGUMENT", "文件不是有效的 M4A 音频");
  const dir = await mkdtemp(path.join(os.tmpdir(), "oa-m4a-"));
  const source = path.join(dir, "source.m4a");
  try {
    await writeFile(source, input, { mode: 0o600 });
    try {
      await promisify(execFile)(ffmpeg, [
        "-nostdin", "-v", "error", "-protocol_whitelist", "file",
        "-f", "mov", "-i", source, "-map", "0:a:0", "-ac", "1", "-ar", "16000",
        "-c:a", "pcm_s16le", "-t", String(SEGMENT_SECONDS * MAX_SEGMENTS + 1),
        "-f", "segment", "-segment_time", String(SEGMENT_SECONDS), "-reset_timestamps", "1",
        path.join(dir, "part-%03d.wav"),
      ], { timeout: 60_000 });
    } catch {
      throw new OaError("AUDIO_INVALID", "M4A 转换失败，请检查音频文件和 ffmpeg");
    }
    const files = (await readdir(dir)).filter((name) => /^part-\d{3}\.wav$/.test(name)).sort();
    if (!files.length) throw new OaError("AUDIO_INVALID", "没有找到可转写的音频");
    if (files.length > MAX_SEGMENTS)
      throw new OaError("INVALID_ARGUMENT", "M4A 最长支持约 60 分钟");
    if (startSegment > files.length) throw new OaError("INVALID_ARGUMENT", "起始段超出录音分段数");
    const parts: string[] = [];
    const missingSegments: number[] = [];
    for (let index = startSegment - 1; index < files.length; index++) {
      const file = files[index]!;
      const wav = await readFile(path.join(dir, file));
      let text: string | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          text = await transcribeWav(wav, key, signal);
          break;
        } catch (error) {
          if (error instanceof EmptyTranscript) continue;
          const reason = error instanceof Error ? error.message : "请求失败";
          return {
            text: parts.join("\n\n"), model: MODEL, segments: files.length,
            missingSegments, nextSegment: index + 1,
            stopped: `第 ${index + 1}/${files.length} 段起未完成：${reason}`,
          };
        }
      }
      if (text === undefined) {
        missingSegments.push(index + 1);
        parts.push(`[第 ${index + 1} 段未转写，起点约 ${index * SEGMENT_SECONDS / 60} 分钟]`);
      } else {
        parts.push(text);
      }
    }
    if (missingSegments.length === parts.length)
      throw new OaError("INTERNAL", "Gemini 未返回任何段的转写文字");
    return { text: parts.join("\n\n"), model: MODEL, segments: files.length, missingSegments };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function transcribeGemini(audio: unknown, format: unknown = "wav",
  ffmpeg = "/opt/homebrew/bin/ffmpeg", startSegment: unknown = 1, signal?: AbortSignal) {
  if (typeof startSegment !== "number" || !Number.isInteger(startSegment) ||
      startSegment < 1 || startSegment > MAX_SEGMENTS || (format !== "m4a" && startSegment !== 1))
    throw new OaError("INVALID_ARGUMENT", "起始段须为 1 至 10 的整数，仅 M4A 支持续转");
  if (typeof audio !== "string" || audio.length > Math.ceil(MAX_WAV_BYTES / 3) * 4)
    throw new OaError("INVALID_ARGUMENT", "请选择 14 MB 以内的 WAV 或 M4A 文件");
  if (format !== "wav" && format !== "m4a")
    throw new OaError("INVALID_ARGUMENT", "仅支持 WAV 和 M4A");
  const input = Buffer.from(audio, "base64");
  if (input.length > MAX_WAV_BYTES)
    throw new OaError("INVALID_ARGUMENT", "音频超过 14 MB");
  const key = process.env.GEMINI_API_KEY || readSecret("GEMINI_API_KEY");
  if (!key) throw new OaError("CONFIG_INVALID", "请先在工作台设置中保存 GEMINI_API_KEY");
  if (format === "m4a") return transcribeM4a(input, ffmpeg, key, startSegment, signal);
  return { text: await transcribeWav(input, key, signal), model: MODEL, segments: 1 };
}

async function describeRateLimit(response: Response) {
  const payload = await response.json().catch(() => null);
  const notes: string[] = [];
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter && /^\d{1,8}$/.test(retryAfter)) notes.push(`建议等待 ${retryAfter} 秒`);
  const details: unknown = payload?.error?.details;
  if (Array.isArray(details)) {
    for (const item of details.slice(0, 10)) {
      if (item?.["@type"] === "type.googleapis.com/google.rpc.QuotaFailure") {
        for (const v of (Array.isArray(item.violations) ? item.violations.slice(0, 5) : [])) {
          if (typeof v?.quotaId === "string" && /^[a-zA-Z0-9_./-]{1,160}$/.test(v.quotaId))
            notes.push("配额项 " + v.quotaId);
        }
      }
      if (item?.["@type"] === "type.googleapis.com/google.rpc.RetryInfo" &&
          !retryAfter && typeof item.retryDelay === "string" && /^\d+(?:\.\d+)?s$/.test(item.retryDelay))
        notes.push("建议等待 " + item.retryDelay);
      if (item?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" &&
          typeof item.reason === "string" && /^[A-Z0-9_]{1,100}$/.test(item.reason))
        notes.push("原因 " + item.reason);
    }
  }
  return notes.length ? notes.join("，") : "Google 未提供具体配额项，请在 AI Studio 查看该项目的用量和限额";
}

async function transcribeWav(wav: Buffer, key: string, signal?: AbortSignal) {
  if (wav.length > MAX_WAV_BYTES || wav.length < 44 ||
      wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE")
    throw new OaError("INVALID_ARGUMENT", "文件不是有效的 WAV 音频");
  return pacedRequest(async () => {
    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-transcribe:generateContent",
      {
        method: "POST",
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ contents: [{ parts: [{
          inlineData: { mimeType: "audio/wav", data: wav.toString("base64") },
        }] }] }),
      },
    );
    if (response.status === 429)
      throw new OaError("INTERNAL", "Gemini 转写失败（HTTP 429）：" + await describeRateLimit(response));
    if (!response.ok)
      throw new OaError("INTERNAL", `Gemini 转写失败（HTTP ${response.status}）`);
    const result = await response.json();
    const text = result.candidates?.[0]?.content?.parts
      ?.map((part: { text?: unknown }) => typeof part.text === "string" ? part.text : "")
      .join("").trim();
    if (!text) throw new EmptyTranscript();
    return text;
  }, signal);
}
