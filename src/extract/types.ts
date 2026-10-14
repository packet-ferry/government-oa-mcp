// 提取结果统一模型。

export type Completeness = "complete" | "partial" | "failed" | "unknown";

/** 单元状态：text_layer 文字层；ocr 离线识别；blank 实际空白；failed 处理失败；missing 期望存在但未得到。 */
export type UnitStatus = "text_layer" | "ocr" | "structured" | "converted" | "blank" | "failed" | "missing";

export type UnitKind = "page" | "paragraph" | "table" | "sheet_rows" | "header_footer";

export interface Unit {
  /** 稳定定位：p3、para12、table2、Sheet1!A1:H40 */
  id: string;
  kind: UnitKind;
  page?: number;
  status: UnitStatus;
  text: string;
  method: string;
  /** OCR 引擎置信分值统计（不等于准确率） */
  engine_confidence?: { mean: number; min: number };
  needs_review?: string[];
  error?: string;
  /** 本次 job 内生成的页图（相对 job 目录），只来自 manifest */
  image?: string;
  table_suspected?: boolean;
  /** 疑似手写（触发 PaddleOCR 复识别） */
  handwriting_suspect?: boolean;
}

export interface ExtractionResult {
  format: string;
  extractor: string;
  extractor_version: string;
  sha256: string;
  /** 来自文档自身结构的期望页数；DOCX 等不分页格式为 null */
  expected_pages: number | null;
  units: Unit[];
  completeness: Completeness;
  completeness_reasons: string[];
  /** 文字提取 ≠ 逐页视觉核验，两者分开报告 */
  visual_verified: false;
  warnings: string[];
  meta?: Record<string, unknown>;
}

export interface Limits {
  max_zip_entries: number;
  max_unzipped_bytes: number;
  max_compression_ratio: number;
  max_pages: number;
  extraction_timeout_ms: number;
  ocr_concurrency: number;
}

export function summarizeCompleteness(units: Unit[], expectedPages: number | null, extra: string[] = []): { completeness: Completeness; reasons: string[] } {
  const reasons = [...extra];
  const failed = units.filter((u) => u.status === "failed" || u.status === "missing");
  if (units.length === 0) return { completeness: "failed", reasons: [...reasons, "没有得到任何内容单元"] };
  if (failed.length === units.length) {
    const errs = [...new Set(failed.map((u) => u.error ?? u.status))].slice(0, 5);
    return { completeness: "failed", reasons: [...reasons, `所有单元均处理失败：${errs.join("；")}`] };
  }
  if (failed.length > 0) {
    reasons.push(`未完成单元：${failed.map((u) => `${u.id}(${u.error ?? u.status})`).slice(0, 30).join("、")}${failed.length > 30 ? " 等" : ""}`);
    return { completeness: "partial", reasons };
  }
  if (expectedPages !== null) {
    const pages = new Set(units.filter((u) => u.page !== undefined).map((u) => u.page));
    if (pages.size < expectedPages) {
      reasons.push(`期望 ${expectedPages} 页，实际得到 ${pages.size} 页`);
      return { completeness: "partial", reasons };
    }
  }
  if (extra.length > 0) return { completeness: "partial", reasons };
  return { completeness: "complete", reasons };
}
