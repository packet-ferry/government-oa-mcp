// OCR 结果整理：按版面行聚类排序，统计引擎置信分值，标记需复核的行（日期/金额/人名所在且分值低）。
import type { OcrImageResult, OcrLine } from "../core/helper.js";

/** Vision 对手写的识别分值通常落在 0.3 左右（2026-10-14 实测手写批示样本） */
const HANDWRITING_SUSPECT = 0.35;

/** 未识别墨迹块：墨迹量下限与密度上限（条形码等密实图形密度约 0.57，手写笔画 0.04~0.22；2026-10-14 实测校准） */
const INK_MIN = 150;
const INK_MAX_DENSITY = 0.35;

const SENSITIVE = /\d{4}\s*年|\d{1,2}\s*月\s*\d{1,2}\s*日|\d+(\.\d+)?\s*(万元|元|亿元|%|％)|[〔\[]\d{4}[〕\]]|同志/;

export interface OcrText {
  /** 疑似手写：存在极低置信行，或有成块的未识别墨迹（非条码等密实图形） */
  handwriting_suspect: boolean;
  text: string;
  mean: number;
  min: number;
  needs_review: string[];
  line_count: number;
}

export function orderOcrLines(lines: OcrLine[]): OcrLine[][] {
  const sorted = [...lines].sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
  const rows: { y: number; h: number; items: OcrLine[] }[] = [];
  for (const line of sorted) {
    const cy = line.box[1] + line.box[3] / 2;
    const row = rows.find((r) => Math.abs(r.y - cy) < Math.max(r.h, line.box[3]) * 0.5);
    if (row) {
      row.items.push(line);
    } else {
      rows.push({ y: cy, h: line.box[3], items: [line] });
    }
  }
  return rows.sort((a, b) => a.y - b.y).map((r) => r.items.sort((a, b) => a.box[0] - b.box[0]));
}

export function ocrResultToText(result: OcrImageResult, reviewThreshold: number): OcrText {
  const lines = result.lines ?? [];
  const inkRegions = (result.uncovered?.regions ?? []).filter((r) => r.ink >= INK_MIN && r.density < INK_MAX_DENSITY);
  const inkNote = inkRegions.length ? [`页面有 ${inkRegions.length} 处未被识别的墨迹区域（疑似手写批示/签名），请查看页图`] : [];
  if (lines.length === 0) return { text: "", mean: 0, min: 0, needs_review: inkNote, line_count: 0, handwriting_suspect: inkRegions.length > 0 };
  const rows = orderOcrLines(lines);
  const needs: string[] = [];
  const textRows = rows.map((row) => {
    const t = row.map((l) => l.text).join(row.length > 1 ? " | " : "");
    const low = row.some((l) => l.confidence < reviewThreshold);
    const veryLow = row.some((l) => l.confidence <= HANDWRITING_SUSPECT);
    if (veryLow) needs.push(`识别置信分值极低，疑似手写或识别不可靠：「${t.slice(0, 40)}」`);
    else if (low && SENSITIVE.test(t)) needs.push(`低置信分值且含日期/金额/人名等关键信息：「${t.slice(0, 40)}」`);
    return t;
  });
  const confs = lines.map((l) => l.confidence);
  const mean = confs.reduce((a, b) => a + b, 0) / confs.length;
  const veryLowAny = lines.some((l) => l.confidence <= HANDWRITING_SUSPECT);
  return {
    text: textRows.join("\n"),
    mean: round(mean),
    min: round(Math.min(...confs)),
    needs_review: [...needs, ...inkNote],
    line_count: lines.length,
    handwriting_suspect: veryLowAny || inkRegions.length > 0,
  };
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
