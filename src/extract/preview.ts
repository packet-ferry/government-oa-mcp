// 统一附件 PDF 原版预览生成与按 sha256 缓存：
// - PDF：直出原文件
// - Office / WPS（docx/xlsx/ole2）：Linux 无头 LibreOffice 转为 PDF
// - 图片（png/jpeg/tiff）：Pillow 转为 PDF
// - OFD：优先 easyofd 转矢量 PDF，失败时回退 OA 查看器页图合成 PDF
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OaError } from "../core/errors.js";
import type { DetectedFormat } from "./detect.js";

const _here = path.dirname(fileURLToPath(import.meta.url));
const OFD_TO_PDF_SCRIPT =
  [
    path.resolve(_here, "..", "..", "..", "helper", "ofd-to-pdf.py"),
    path.resolve(_here, "..", "..", "helper", "ofd-to-pdf.py"),
  ].find((p) => existsSync(p)) ?? path.resolve(_here, "..", "..", "..", "helper", "ofd-to-pdf.py");

export interface PreviewPdfResult {
  pdfPath: string;
  source: "native" | "cache" | "libreoffice" | "easyofd" | "image" | "viewer";
}

async function runPythonConverter(args: string[], timeoutMs = 120_000): Promise<void> {
  if (!existsSync(OFD_TO_PDF_SCRIPT)) {
    throw new OaError("HELPER_UNAVAILABLE", "缺少 ofd-to-pdf.py 转换脚本", { path: OFD_TO_PDF_SCRIPT });
  }
  const py = process.env.OA_MCP_PYTHON ?? "python3";
  await new Promise<void>((resolve, reject) => {
    execFile(py, [OFD_TO_PDF_SCRIPT, ...args], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
      const lastLine = (stdout ?? "").trim().split("\n").pop() ?? "";
      let parsed: { ok?: boolean; error?: string } | null = null;
      try {
        parsed = JSON.parse(lastLine) as { ok?: boolean; error?: string };
      } catch {
        /* ignore */
      }
      if (parsed?.ok) return resolve();
      reject(new Error(parsed?.error || (stderr || err?.message || "PDF 转换失败").slice(0, 240)));
    });
  });
}

async function sofficeToPdf(file: string, outDir: string, targetPath: string, timeoutMs = 120_000): Promise<void> {
  const profileDir = path.join(outDir, `.lo-pdf-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const workDir = path.join(outDir, `.lo-work-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  await mkdir(profileDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  const generated = path.join(workDir, `${path.basename(file)}.pdf`);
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
          "pdf",
          "--outdir",
          workDir,
          file,
        ],
        { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (err, _stdout, stderr) => {
          if (err) reject(new Error((stderr || err.message).slice(0, 240)));
          else resolve();
        },
      );
    });
    if (!existsSync(generated)) throw new Error("LibreOffice 未输出 PDF");
    await rename(generated, targetPath);
  } finally {
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function canPreviewPdfFormat(format: DetectedFormat): boolean {
  return ["pdf", "ofd", "docx", "xlsx", "ole2", "png", "jpeg", "tiff"].includes(format);
}

export async function ensurePreviewPdf(opts: {
  file: string;
  sha256: string;
  format: DetectedFormat;
  previewDir: string;
  viewerFallback?: () => Promise<string[]>;
}): Promise<PreviewPdfResult> {
  if (opts.format === "pdf") {
    return { pdfPath: opts.file, source: "native" };
  }
  await mkdir(opts.previewDir, { recursive: true, mode: 0o700 });
  const cached = path.join(opts.previewDir, `${opts.sha256}.pdf`);
  if (existsSync(cached)) {
    const st = await stat(cached).catch(() => null);
    if (st && st.size > 100) return { pdfPath: cached, source: "cache" };
  }

  const tmp = path.join(opts.previewDir, `${opts.sha256}.tmp-${process.pid}-${Date.now()}.pdf`);
  try {
    if (opts.format === "docx" || opts.format === "xlsx" || opts.format === "ole2") {
      await sofficeToPdf(opts.file, opts.previewDir, tmp);
      await rename(tmp, cached);
      return { pdfPath: cached, source: "libreoffice" };
    }

    if (opts.format === "png" || opts.format === "jpeg" || opts.format === "tiff") {
      await runPythonConverter(["--images-to-pdf", tmp, opts.file]);
      await rename(tmp, cached);
      return { pdfPath: cached, source: "image" };
    }

    if (opts.format === "ofd") {
      let ofdErr: string | null = null;
      try {
        await runPythonConverter(["--ofd-to-pdf", opts.file, tmp]);
        const st = await stat(tmp).catch(() => null);
        if (st && st.size > 100) {
          await rename(tmp, cached);
          return { pdfPath: cached, source: "easyofd" };
        }
        ofdErr = "生成的 PDF 为空";
      } catch (e) {
        ofdErr = e instanceof Error ? e.message : String(e);
        await rm(tmp, { force: true }).catch(() => {});
      }

      if (opts.viewerFallback) {
        const imgs = await opts.viewerFallback();
        if (imgs.length > 0) {
          await runPythonConverter(["--images-to-pdf", tmp, ...imgs]);
          await rename(tmp, cached);
          return { pdfPath: cached, source: "viewer" };
        }
      }
      throw new OaError("ATTACHMENT_UNREADABLE", `OFD 无法转为原版 PDF 预览（${ofdErr ?? "未知错误"}），请切换精排正文阅读`);
    }

    throw new OaError("ATTACHMENT_UNREADABLE", `当前格式（${opts.format}）暂不支持原版 PDF 预览`);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    if (e instanceof OaError) throw e;
    throw new OaError("ATTACHMENT_UNREADABLE", `生成 PDF 预览失败：${e instanceof Error ? e.message : String(e)}`);
  }
}
