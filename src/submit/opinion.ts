// 意见文本规范化：只做 Unicode NFC 与换行统一，不改写标点和用词；比对用同一规范化。
import { createHash } from "node:crypto";

export function normalizeOpinion(s: string): string {
  return s.normalize("NFC").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
}

/** 编辑器回读比对：编辑器可能把换行渲染成段落、加入不换行空格，这里只消除这类排版差异。 */
export function editorEquivalent(a: string): string {
  return normalizeOpinion(a.replace(/ /g, " ").replace(/​/g, "")).replace(/\n+/g, "\n");
}

export function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}
