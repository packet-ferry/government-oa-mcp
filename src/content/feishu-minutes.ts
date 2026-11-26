import { execFile } from "node:child_process";
import { mkdtemp, readFile, lstat, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { OaError } from "../core/errors.js";
import type { ContentStore } from "./store.js";

const run = promisify(execFile);
const MAX_TRANSCRIPT = 2_000_000;

export function parseMinuteLink(input: unknown) {
  if (typeof input !== "string" || input.length > 2048)
    throw new OaError("INVALID_ARGUMENT", "请粘贴飞书妙记链接");
  try {
    const url = new URL(input.trim());
    const match = /^\/minutes\/([a-zA-Z0-9_-]{8,128})\/?$/.exec(url.pathname);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
        /^(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com|larkoffice\.com)$/.test(url.hostname) && match?.[1])
      return { token: match[1], sourceUrl: url.origin + "/minutes/" + match[1] };
  } catch {
    // Invalid URL.
  }
  throw new OaError("INVALID_ARGUMENT", "请输入飞书妙记的 HTTPS 链接");
}

export async function importMinute(store: ContentStore, input: unknown) {
  const { token, sourceUrl } = parseMinuteLink(input);
  const work = await mkdtemp(path.join(os.tmpdir(), "oa-minute-"));
  try {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/^(https?|all)_proxy$/i.test(name)),
    );
    let output: string;
    try {
      ({ stdout: output } = await run("/opt/homebrew/bin/lark-cli", [
        "vc", "+notes", "--as", "user", "--minute-tokens", token, "--format", "json",
      ], { cwd: work, env, timeout: 45_000, maxBuffer: 2_000_000 }));
    } catch {
      throw new OaError("INTERNAL", "飞书妙记读取失败，请检查飞书 CLI 用户授权及该妙记的逐字稿下载权限");
    }
    const file = path.join(work, "minutes", token, "transcript.txt");
    const info = await lstat(file).catch(() => undefined);
    if (!info?.isFile() || info.size > MAX_TRANSCRIPT)
      throw new OaError("INVALID_ARGUMENT", "未取得可导入的逐字稿，可能尚未生成、无下载权限或文件过大");
    const text = (await readFile(file, "utf8")).trim();
    if (!text) throw new OaError("INVALID_ARGUMENT", "飞书妙记逐字稿为空");
    const notes = JSON.parse(output).data?.notes;
    const title = Array.isArray(notes) && typeof notes[0]?.title === "string"
      ? notes[0].title.trim().slice(0, 300) : "";
    const source = store.upsertSource({
      kind: "feishu-minutes", namespace: "feishu-minutes", external_id: token,
      title: title || "飞书妙记逐字稿", data_class: "internal",
    });
    const versionId = store.saveVersion(source.source_id, [{
      unitId: "transcript", text, evidence: { sourceUrl },
    }], { sourceUrl }, "complete", "internal");
    return { version_id: versionId };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
