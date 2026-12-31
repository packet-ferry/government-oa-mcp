// 文件魔数识别：后缀只是线索，以内容为准。
import { open } from "node:fs/promises";

export type DetectedFormat = "pdf" | "ofd" | "docx" | "xlsx" | "xls" | "zip" | "ole2" | "png" | "jpeg" | "tiff" | "html" | "text" | "unknown";

export async function readHead(file: string, n = 8192): Promise<Buffer> {
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** 先按魔数粗分；ZIP 类再看前部条目名（local header 文件名）。 */
export function detectFromHead(head: Buffer): DetectedFormat {
  if (head.length >= 5 && head.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) {
    const s = head.toString("latin1");
    if (/OFD\.xml/i.test(s) || /Doc_\d+\//.test(s)) return "ofd";
    if (s.includes("word/")) return "docx";
    if (s.includes("xl/")) return "xlsx";
    return "zip";
  }
  if (head.length >= 8 && head.readUInt32BE(0) === 0xd0cf11e0 && head.readUInt32BE(4) === 0xa1b11ae1) return "ole2";
  if (head.length >= 8 && head.readUInt32BE(0) === 0x89504e47) return "png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
  if (head.length >= 4 && (head.toString("latin1", 0, 4) === "II*\0" || head.toString("latin1", 0, 4) === "MM\0*")) return "tiff";
  const text = head.toString("utf8").trimStart().slice(0, 512).toLowerCase();
  if (text.startsWith("<!doctype html") || text.startsWith("<html") || /<head[\s>]|<body[\s>]|<script[\s>]/.test(text)) return "html";
  if (head.length > 0 && !head.includes(0)) return "text";
  return "unknown";
}

/** ZIP 内条目名二次确认（local header 可能不在头部 8KB 内）。 */
export function refineZipFormat(names: string[]): DetectedFormat {
  if (names.some((n) => /^ofd\.xml$/i.test(n))) return "ofd";
  if (names.includes("word/document.xml")) return "docx";
  if (names.includes("xl/workbook.xml")) return "xlsx";
  return "zip";
}
