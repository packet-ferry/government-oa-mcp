// 旧版 OLE2（.doc / .wps / .xls / .et）：macOS 使用 textutil；Linux 使用无头 LibreOffice 转为 xlsx / docx / txt 后结构化提取（不执行宏）。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { extractDocx } from "./docx.js";
import type { ExtractContext } from "./ofd.js";
import type { ExtractionResult, Unit } from "./types.js";
import { extractXlsx } from "./xlsx.js";

export const DOC_EXTRACTOR_VERSION = process.platform === "darwin" ? "doc-textutil/1.0.0" : "ole2-libreoffice/1.0.0";

function textutil(file: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/textutil", ["-convert", "txt", "-stdout", "-encoding", "UTF-8", file], { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).slice(0, 200)));
      else resolve(stdout);
    });
  });
}

async function detectOle2Kind(file: string): Promise<"sheet" | "doc"> {
  try {
    const buf = await readFile(file);
    // OLE2 目录项使用 UTF-16LE 存储流名：Workbook / Book（表格）vs WordDocument（文档）
    const workbookUtf16 = Buffer.from("Workbook", "utf16le");
    const bookUtf16 = Buffer.from("Book", "utf16le");
    const wordUtf16 = Buffer.from("WordDocument", "utf16le");
    if (buf.includes(workbookUtf16) || buf.includes(bookUtf16)) return "sheet";
    if (buf.includes(wordUtf16)) return "doc";
  } catch {
    /* ignore */
  }
  return "doc";
}

async function sofficeConvert(file: string, outDir: string, targetExt: "xlsx" | "docx" | "txt", timeoutMs: number): Promise<string> {
  const profileDir = path.join(outDir, `.lo-profile-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  await mkdir(profileDir, { recursive: true });
  const outFile = path.join(outDir, `${path.basename(file)}.${targetExt}`);
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        process.env.OA_MCP_SOFFICE ?? "soffice",
        [
          "--headless",
          "--norestore",
          "--nolockcheck",
          `-env:UserInstallation=file://${profileDir}`,
          "--convert-to",
          targetExt === "txt" ? "txt:Text (encoded):UTF8" : targetExt,
          "--outdir",
          outDir,
          file,
        ],
        { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (err, _stdout, stderr) => {
          if (err) reject(new Error((stderr || err.message).slice(0, 240)));
          else resolve();
        },
      );
    });
    if (!existsSync(outFile)) throw new Error(`soffice 未生成目标文件 ${path.basename(outFile)}`);
    return outFile;
  } finally {
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

function splitPlainTextUnits(text: string, method: string): Unit[] {
  const paras = text.replace(/\r\n?/g, "\n").split(/\n/);
  const units: Unit[] = [];
  let buf: string[] = [];
  let start = 1;
  paras.forEach((p, i) => {
    if (buf.length === 0) start = i + 1;
    buf.push(p);
    if (buf.join("\n").length > 1500 || i === paras.length - 1) {
      const t = buf.join("\n").trim();
      if (t) units.push({ id: `para${start}-${i + 1}`, kind: "paragraph", status: "converted", text: t, method });
      buf = [];
    }
  });
  return units;
}

async function extractOle2Linux(ctx: ExtractContext): Promise<ExtractionResult> {
  const kind = await detectOle2Kind(ctx.file);
  const tryOrder: ("xlsx" | "docx" | "txt")[] = kind === "sheet" ? ["xlsx", "txt"] : ["docx", "xlsx", "txt"];
  let lastErr = "转换失败";

  for (const target of tryOrder) {
    try {
      const outPath = await sofficeConvert(ctx.file, ctx.jobDir, target, 120_000);
      if (target === "xlsx") {
        const res = await extractXlsx({ ...ctx, file: outPath });
        return {
          ...res,
          format: "xls/et",
          extractor: "libreoffice+xlsx",
          extractor_version: DOC_EXTRACTOR_VERSION,
          sha256: ctx.sha256,
          warnings: [...res.warnings, "由旧版表格（.xls/.et）经 LibreOffice 转换提取"],
        };
      }
      if (target === "docx") {
        const res = await extractDocx({ ...ctx, file: outPath });
        return {
          ...res,
          format: "doc/wps",
          extractor: "libreoffice+docx",
          extractor_version: DOC_EXTRACTOR_VERSION,
          sha256: ctx.sha256,
          warnings: [...res.warnings, "由旧版文档（.doc/.wps）经 LibreOffice 转换提取"],
        };
      }
      const text = await readFile(outPath, "utf8");
      const units = splitPlainTextUnits(text, "libreoffice-txt");
      return {
        format: kind === "sheet" ? "xls/et" : "doc/wps",
        extractor: "libreoffice-txt",
        extractor_version: DOC_EXTRACTOR_VERSION,
        sha256: ctx.sha256,
        expected_pages: null,
        visual_verified: false,
        units,
        completeness: "unknown",
        completeness_reasons: ["经 LibreOffice 转为纯文本，表格结构与图片文字可能丢失"],
        warnings: ["以纯文本形式输出，行列对应关系请结合原件核对"],
      };
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
  }

  return {
    format: kind === "sheet" ? "xls/et" : "doc/wps",
    extractor: "libreoffice",
    extractor_version: DOC_EXTRACTOR_VERSION,
    sha256: ctx.sha256,
    expected_pages: null,
    visual_verified: false,
    units: [{ id: "para1", kind: "paragraph", status: "failed", text: "", method: "libreoffice", error: lastErr }],
    completeness: "failed",
    completeness_reasons: [`LibreOffice 无法转换该文件（${lastErr}），需查看器页图回退`],
    warnings: [],
  };
}

export async function extractDoc(ctx: ExtractContext): Promise<ExtractionResult> {
  if (process.platform !== "darwin") {
    return extractOle2Linux(ctx);
  }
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
  const units = splitPlainTextUnits(text, "textutil");
  return {
    ...base,
    units,
    completeness: "unknown",
    completeness_reasons: ["经 textutil 转换得到，表格结构、文本框、图片文字可能丢失，无法证明完整"],
    warnings: ["表格以纯文本形式输出，行列对应关系不可靠"],
  };
}
