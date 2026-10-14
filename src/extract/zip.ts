// 带安全限额的 ZIP 读取：条目数、解压总量、压缩比、路径规范化（防目录穿越）。只读入内存，不落盘解压。
import path from "node:path";
import yauzl from "yauzl";
import { OaError } from "../core/errors.js";
import type { Limits } from "./types.js";

export interface ZipArchive {
  names(): string[];
  has(name: string): boolean;
  read(name: string): Promise<Buffer>;
  readText(name: string): Promise<string>;
  close(): void;
}

/** 规范化 ZIP 内路径；拒绝绝对路径、盘符和 .. 穿越。 */
export function normalizeZipPath(name: string): string | null {
  const unified = name.replace(/\\/g, "/");
  if (unified.startsWith("/") || /^[A-Za-z]:/.test(unified)) return null;
  const norm = path.posix.normalize(unified);
  if (norm === ".." || norm.startsWith("../") || norm.includes("/../")) return null;
  return norm.replace(/^\.\//, "");
}

/** 解析相对引用（OFD BaseLoc 可能是相对或以 / 开头的包内绝对路径）。 */
export function resolveRef(baseDir: string, ref: string): string | null {
  const r = ref.replace(/\\/g, "/").trim();
  const joined = r.startsWith("/") ? r.slice(1) : path.posix.join(baseDir, r);
  return normalizeZipPath(joined);
}

export async function openZip(file: string, limits: Limits): Promise<ZipArchive> {
  let zip: yauzl.ZipFile;
  try {
    zip = await yauzl.openPromise(file, { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: false, decodeStrings: true });
  } catch (e) {
    throw new OaError("ATTACHMENT_UNREADABLE", "ZIP 容器无法打开", { reason: String(e).slice(0, 200) });
  }
  const entries = new Map<string, yauzl.Entry>();
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    zip.on("entry", (entry: yauzl.Entry) => {
      if (entries.size >= limits.max_zip_entries) {
        reject(new OaError("LIMIT_EXCEEDED", "ZIP 条目数超过上限", { limit: limits.max_zip_entries }));
        return;
      }
      const norm = normalizeZipPath(entry.fileName);
      if (norm === null) {
        reject(new OaError("ATTACHMENT_UNREADABLE", "ZIP 含非法路径（疑似目录穿越）"));
        return;
      }
      if (!norm.endsWith("/")) {
        total += entry.uncompressedSize;
        if (total > limits.max_unzipped_bytes) {
          reject(new OaError("LIMIT_EXCEEDED", "ZIP 解压总量超过上限", { limit: limits.max_unzipped_bytes }));
          return;
        }
        if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > limits.max_compression_ratio && entry.uncompressedSize > 1024 * 1024) {
          reject(new OaError("LIMIT_EXCEEDED", "ZIP 条目压缩比异常", { entry: norm }));
          return;
        }
        entries.set(norm, entry);
      }
      zip.readEntry();
    });
    zip.on("end", () => resolve());
    zip.on("error", (e) => reject(new OaError("ATTACHMENT_UNREADABLE", "ZIP 读取失败", { reason: String(e).slice(0, 200) })));
    zip.readEntry();
  }).catch((e) => {
    zip.close();
    throw e;
  });

  const lower = new Map<string, string>();
  for (const k of entries.keys()) lower.set(k.toLowerCase(), k);
  const find = (name: string) => entries.get(name) ?? entries.get(lower.get(name.toLowerCase()) ?? "");

  const read = async (name: string): Promise<Buffer> => {
      const entry = find(name);
      if (!entry) throw new OaError("ATTACHMENT_UNREADABLE", `ZIP 中缺少条目：${name}`);
      const stream = await zip.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stream) {
        size += (chunk as Buffer).length;
        if (size > entry.uncompressedSize + 1024) throw new OaError("LIMIT_EXCEEDED", "ZIP 条目实际大小超出声明");
        chunks.push(chunk as Buffer);
      }
      return Buffer.concat(chunks);
  };

  return {
    names: () => [...entries.keys()],
    has: (name) => find(name) !== undefined,
    read,
    readText: async (name) => (await read(name)).toString("utf8"),
    close: () => zip.close(),
  };
}
