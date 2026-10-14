// PDF：逐页判断文字层是否可用；不可用页渲染后离线 OCR；空白页、失败页分别记录。
import path from "node:path";
import { OaError } from "../core/errors.js";
import type { ExtractContext } from "./ofd.js";
import { ocrResultToText } from "./ocrtext.js";
import { summarizeCompleteness, type ExtractionResult, type Unit } from "./types.js";

export const PDF_EXTRACTOR_VERSION = "pdf/1.0.0";

const BLANK_INK = 0.0015;

/** 文字层质量：足够长、可读字符比例高、替换字符少。 */
export function textLayerUsable(text: string): boolean {
  const t = text.replace(/\s+/g, "");
  if (t.length < 20) return false;
  const bad = (t.match(/[�\u0000-\u001F]/g) ?? []).length;
  const readable = (t.match(/[一-鿿　-〿＀-￯A-Za-z0-9.,;:!?%()\-、，。；：！？（）《》“”‘’]/g) ?? []).length;
  return bad / t.length < 0.02 && readable / t.length > 0.7;
}

export async function extractPdf(ctx: ExtractContext): Promise<ExtractionResult> {
  const info = await ctx.helper.pdfText(ctx.file);
  if (info.page_count > ctx.limits.max_pages) throw new OaError("LIMIT_EXCEEDED", "PDF 页数超过上限", { pages: info.page_count });
  const units: Unit[] = [];
  const needRender: number[] = [];
  for (let i = 1; i <= info.page_count; i++) {
    const p = info.pages.find((x) => x.index === i);
    if (!p || !p.ok) {
      units.push({ id: `p${i}`, kind: "page", page: i, status: "failed", text: "", method: "pdfkit-text", error: "页面无法读取" });
      needRender.push(i);
      continue;
    }
    const text = (p.text ?? "").replace(/\r\n?/g, "\n").trim();
    if (textLayerUsable(text)) {
      units.push({ id: `p${i}`, kind: "page", page: i, status: "text_layer", text, method: "pdfkit-text" });
    } else {
      units.push({ id: `p${i}`, kind: "page", page: i, status: "ocr", text, method: "pdfkit-render+vision-ocr" });
      needRender.push(i);
    }
  }

  // 分批渲染+OCR，批次间串行、批内由 helper 处理
  const batchSize = 8;
  const batches: number[][] = [];
  for (let i = 0; i < needRender.length; i += batchSize) batches.push(needRender.slice(i, i + batchSize));
  let next = 0;
  const workers = Array.from({ length: Math.min(ctx.limits.ocr_concurrency, batches.length) }, async () => {
    while (next < batches.length) {
      const batch = batches[next++]!;
      const rendered = await ctx.helper.pdfRender(ctx.file, ctx.jobDir, batch, 200).catch((e) => {
        for (const n of batch) markFailed(units[n - 1]!, e instanceof Error ? e.message : "渲染失败");
        return null;
      });
      if (!rendered) continue;
      const toOcr: { n: number; path: string }[] = [];
      for (const r of rendered) {
        const unit = units[r.index - 1]!;
        if (!r.ok || !r.path) {
          markFailed(unit, r.error ?? "渲染失败");
          continue;
        }
        unit.image = path.basename(r.path);
        if ((r.ink_ratio ?? 1) < BLANK_INK && !unit.text) {
          unit.status = "blank";
          unit.method = "pdfkit-render";
          continue;
        }
        toOcr.push({ n: r.index, path: r.path });
      }
      if (toOcr.length === 0) continue;
      let results;
      try {
        results = await ctx.helper.ocr(toOcr.map((x) => x.path));
      } catch (e) {
        for (const x of toOcr) markFailed(units[x.n - 1]!, e instanceof Error ? e.message : "OCR 失败");
        continue;
      }
      toOcr.forEach((x, k) => {
        const unit = units[x.n - 1]!;
        const r = results[k];
        if (!r || !r.ok) {
          markFailed(unit, r?.error ?? "OCR 失败");
          return;
        }
        const t = ocrResultToText(r, ctx.reviewThreshold);
        const layerText = unit.text;
        unit.status = "ocr";
        unit.text = t.text;
        if (layerText && layerText.replace(/\s/g, "").length > 0) {
          (unit.needs_review ??= []).push("该页文字层不完整，已改用 OCR；原文字层片段保留在 meta 中");
        }
        if (t.line_count) unit.engine_confidence = { mean: t.mean, min: t.min };
        if (t.handwriting_suspect) unit.handwriting_suspect = true;
        if (t.needs_review.length) (unit.needs_review ??= []).push(...t.needs_review);
        if (!t.text) {
          unit.status = "blank";
          (unit.needs_review ??= []).push("页面有墨迹但未识别出文字（可能是图形/印章）");
        }
      });
    }
  });
  await Promise.all(workers);

  const { completeness, reasons } = summarizeCompleteness(units, info.page_count);
  return {
    format: "pdf",
    extractor: "pdfkit+vision",
    extractor_version: PDF_EXTRACTOR_VERSION,
    sha256: ctx.sha256,
    expected_pages: info.page_count,
    units,
    completeness,
    completeness_reasons: reasons,
    visual_verified: false,
    warnings: [],
    meta: {
      text_layer_pages: units.filter((u) => u.status === "text_layer").length,
      ocr_pages: units.filter((u) => u.status === "ocr").length,
    },
  };
}

function markFailed(unit: Unit, error: string): void {
  unit.status = "failed";
  unit.error = error;
}
