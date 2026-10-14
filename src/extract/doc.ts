// 旧版 DOC（OLE2）：使用 macOS 自带 textutil 转为纯文本（不执行宏）。转换失败如实返回 failed，由调用方决定查看器回退。
import { execFile } from "node:child_process";
import type { ExtractContext } from "./ofd.js";
import type { ExtractionResult, Unit } from "./types.js";

export const DOC_EXTRACTOR_VERSION = "doc-textutil/1.0.0";

function textutil(file: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/textutil", ["-convert", "txt", "-stdout", "-encoding", "UTF-8", file], { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).slice(0, 200)));
      else resolve(stdout);
    });
  });
}

export async function extractDoc(ctx: ExtractContext): Promise<ExtractionResult> {
  const base = {
    format: "doc",
    extractor: "textutil",
    extractor_version: DOC_EXTRACTOR_VERSION,
    sha256: ctx.sha256,
    expected_pages: null,
    visual_verified: false as const,
  };
  let text: string;
  try {
    text = await textutil(ctx.file, 120_000);
  } catch (e) {
    return {
      ...base,
      units: [{ id: "para1", kind: "paragraph", status: "failed", text: "", method: "textutil", error: e instanceof Error ? e.message : "转换失败" }],
      completeness: "failed",
      completeness_reasons: ["textutil 无法转换该文件（可能是 WPS 旧格式或加密文档），需查看器页图回退"],
      warnings: [],
    };
  }
  const paras = text.replace(/\r\n?/g, "\n").split(/\n/);
  const units: Unit[] = [];
  let buf: string[] = [];
  let start = 1;
  paras.forEach((p, i) => {
    if (buf.length === 0) start = i + 1;
    buf.push(p);
    if (buf.join("\n").length > 1500 || i === paras.length - 1) {
      const t = buf.join("\n").trim();
      if (t) units.push({ id: `para${start}-${i + 1}`, kind: "paragraph", status: "converted", text: t, method: "textutil" });
      buf = [];
    }
  });
  return {
    ...base,
    units,
    completeness: "unknown",
    completeness_reasons: ["经 textutil 转换得到，表格结构、文本框、图片文字可能丢失，无法证明完整"],
    warnings: ["表格以纯文本形式输出，行列对应关系不可靠"],
  };
}
