// OFD 提取：按 Document.xml 定义的页序，读取每页（含模板页）TextObject 字形坐标排版成行；
// 无文字但有图像的页提取图像离线 OCR；矢量转曲等无法本地处理的页如实标 failed。
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { OaError } from "../core/errors.js";
import type { Helper } from "../core/helper.js";
import { detectFromHead } from "./detect.js";
import { ocrResultToText } from "./ocrtext.js";
import { summarizeCompleteness, type ExtractionResult, type Limits, type Unit } from "./types.js";
import { openZip, resolveRef, type ZipArchive } from "./zip.js";

export const OFD_EXTRACTOR_VERSION = "ofd/1.0.0";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  textNodeName: "#text",
  processEntities: true,
  htmlEntities: true,
});

type Node = Record<string, unknown>;

function asArray<T>(v: T | T[] | undefined): T[] {
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

function nums(s: unknown): number[] {
  return typeof s === "string" ? s.trim().split(/[\s,]+/).filter(Boolean).map(Number) : [];
}

/** 展开 DeltaX/DeltaY 中的 "g 次数 值" 简写。 */
export function expandDelta(s: unknown): number[] {
  if (typeof s !== "string") return [];
  const tokens = s.trim().split(/\s+/).filter(Boolean);
  const out: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === "g" && i + 2 < tokens.length) {
      const n = Number(tokens[i + 1]);
      const v = Number(tokens[i + 2]);
      for (let k = 0; k < n && k < 100_000; k++) out.push(v);
      i += 2;
    } else {
      out.push(Number(tokens[i]));
    }
  }
  return out;
}

export interface Glyph {
  x: number;
  y: number;
  size: number;
  ch: string;
}

export interface Segment {
  dir: "h" | "v";
  /** h: y 坐标；v: x 坐标 */
  at: number;
  from: number;
  to: number;
}

interface PageScan {
  glyphs: Glyph[];
  images: { resourceId: string; area: number }[];
  pathCount: number;
  segments: Segment[];
}

/** 从 PathObject 的 AbbreviatedData（M/L 指令）提取水平/竖直线段，用于表格重建。 */
function pathSegments(child: Node, offset: [number, number]): Segment[] {
  const b = nums(child["@Boundary"]);
  const bx = (b[0] ?? 0) + offset[0];
  const by = (b[1] ?? 0) + offset[1];
  const ctm = nums(child["@CTM"]);
  const data = textOf(child["AbbreviatedData"]);
  const tokens = data.trim().split(/\s+/);
  const out: Segment[] = [];
  let cur: [number, number] | null = null;
  let start: [number, number] | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "M" || t === "L") {
      const x = Number(tokens[i + 1]);
      const y = Number(tokens[i + 2]);
      i += 2;
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const [tx, ty] = applyCtm(ctm, x, y);
      const p: [number, number] = [bx + tx, by + ty];
      if (t === "L" && cur) addSeg(out, cur, p);
      if (t === "M") start = p;
      cur = p;
    } else if (t === "C" && cur && start) {
      addSeg(out, cur, start);
      cur = start;
    } else if (t === "B" || t === "Q" || t === "A") {
      cur = null;
    }
  }
  return out;
}

function addSeg(out: Segment[], a: [number, number], b: [number, number]): void {
  const dx = Math.abs(a[0] - b[0]);
  const dy = Math.abs(a[1] - b[1]);
  if (dy < 0.3 && dx > 5) out.push({ dir: "h", at: (a[1] + b[1]) / 2, from: Math.min(a[0], b[0]), to: Math.max(a[0], b[0]) });
  else if (dx < 0.3 && dy > 5) out.push({ dir: "v", at: (a[0] + b[0]) / 2, from: Math.min(a[1], b[1]), to: Math.max(a[1], b[1]) });
}

function textOf(node: unknown): string {
  if (typeof node === "string") return node;
  if (node && typeof node === "object" && "#text" in node) return String((node as Node)["#text"] ?? "");
  return "";
}

function applyCtm(ctm: number[], x: number, y: number): [number, number] {
  if (ctm.length !== 6) return [x, y];
  const [a, b, c, d, e, f] = ctm as [number, number, number, number, number, number];
  return [a * x + c * y + e, b * x + d * y + f];
}

function scanNode(node: unknown, acc: PageScan, offset: [number, number]): void {
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node as Node)) {
    if (key.startsWith("@") || key === "#text") continue;
    for (const child of asArray(value as Node | Node[])) {
      if (!child || typeof child !== "object") continue;
      if (key === "TextObject") {
        const boundary = nums(child["@Boundary"]);
        const bx = (boundary[0] ?? 0) + offset[0];
        const by = (boundary[1] ?? 0) + offset[1];
        const size = Number(child["@Size"] ?? 3.5) || 3.5;
        const ctm = nums(child["@CTM"]);
        let lastX = 0;
        let lastY = 0;
        for (const code of asArray(child["TextCode"] as Node | Node[])) {
          const chars = Array.from(textOf(code));
          const x0 = code && typeof code === "object" && code["@X"] !== undefined ? Number(code["@X"]) : lastX;
          const y0 = code && typeof code === "object" && code["@Y"] !== undefined ? Number(code["@Y"]) : lastY;
          const dx = expandDelta(code && typeof code === "object" ? code["@DeltaX"] : undefined);
          const dy = expandDelta(code && typeof code === "object" ? code["@DeltaY"] : undefined);
          let x = x0;
          let y = y0;
          chars.forEach((ch, i) => {
            const [tx, ty] = applyCtm(ctm, x, y);
            if (ch.trim() !== "") acc.glyphs.push({ x: bx + tx, y: by + ty, size: ctm.length === 6 ? size * Math.hypot(ctm[0]!, ctm[1]!) : size, ch });
            x += dx[i] ?? dx[dx.length - 1] ?? (dy.length ? 0 : size);
            y += dy[i] ?? (dy.length ? dy[dy.length - 1]! : 0);
          });
          lastX = x;
          lastY = y;
        }
      } else if (key === "ImageObject") {
        const b = nums(child["@Boundary"]);
        acc.images.push({ resourceId: String(child["@ResourceID"] ?? ""), area: (b[2] ?? 0) * (b[3] ?? 0) });
      } else if (key === "PathObject") {
        acc.pathCount += 1;
        acc.segments.push(...pathSegments(child, offset));
      } else if (key === "PageBlock" || key === "CompositeObject") {
        scanNode(child, acc, offset);
      } else {
        scanNode(child, acc, offset);
      }
    }
  }
}

/** 字形按基线聚类成行；行内按 x 排序；大间距插入空格或列分隔“ | ”。 */
export function layoutGlyphs(glyphs: Glyph[]): { text: string; tableSuspected: boolean; lineCount: number } {
  if (glyphs.length === 0) return { text: "", tableSuspected: false, lineCount: 0 };
  const sorted = [...glyphs].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: { y: number; size: number; items: Glyph[] }[] = [];
  for (const g of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(g.y - last.y) < Math.min(last.size, g.size) * 0.45) {
      last.items.push(g);
    } else {
      lines.push({ y: g.y, size: g.size, items: [g] });
    }
  }
  let columnLines = 0;
  const textLines = lines.map((line) => {
    const items = line.items.sort((a, b) => a.x - b.x);
    let s = "";
    let hasColumn = false;
    items.forEach((g, i) => {
      if (i > 0) {
        const prev = items[i - 1]!;
        const gap = g.x - (prev.x + prev.size);
        if (gap > prev.size * 2.5) {
          s += " | ";
          hasColumn = true;
        } else if (gap > prev.size * 0.9) {
          s += " ";
        }
      }
      s += g.ch;
    });
    if (hasColumn) columnLines += 1;
    return s;
  });
  const tableSuspected = lines.length >= 3 && columnLines / lines.length >= 0.3;
  return { text: textLines.join("\n"), tableSuspected, lineCount: lines.length };
}

interface ResIndex {
  media: Map<string, string>; // ResourceID -> zip 内路径
}

async function loadRes(zip: ZipArchive, docDir: string, refs: string[], index: ResIndex): Promise<void> {
  for (const ref of refs) {
    const p = resolveRef(docDir, ref);
    if (!p || !zip.has(p)) continue;
    const res = parser.parse(await zip.readText(p)) as Node;
    const root = (res["Res"] ?? {}) as Node;
    const base = typeof root["@BaseLoc"] === "string" ? resolveRef(path.posix.dirname(p), root["@BaseLoc"] as string) ?? path.posix.dirname(p) : path.posix.dirname(p);
    for (const mm of asArray(((root["MultiMedias"] ?? {}) as Node)["MultiMedia"] as Node | Node[])) {
      const file = textOf(mm["MediaFile"]).trim();
      const id = String(mm["@ID"] ?? "");
      const loc = file ? resolveRef(base, file) : null;
      if (id && loc) index.media.set(id, loc);
    }
  }
}

export interface ExtractContext {
  file: string;
  sha256: string;
  jobDir: string;
  helper: Helper;
  limits: Limits;
  reviewThreshold: number;
}

export async function extractOfd(ctx: ExtractContext): Promise<ExtractionResult> {
  const zip = await openZip(ctx.file, ctx.limits);
  const warnings: string[] = [];
  try {
    if (!zip.has("OFD.xml")) throw new OaError("ATTACHMENT_UNREADABLE", "OFD 缺少 OFD.xml");
    const ofd = parser.parse(await zip.readText("OFD.xml")) as Node;
    const docBodies = asArray(((ofd["OFD"] ?? {}) as Node)["DocBody"] as Node | Node[]);
    if (docBodies.length === 0) throw new OaError("ATTACHMENT_UNREADABLE", "OFD 缺少 DocBody");
    if (docBodies.length > 1) warnings.push(`OFD 含 ${docBodies.length} 个文档，仅提取第一个`);
    const docRootRef = textOf(docBodies[0]!["DocRoot"]).trim();
    const docRoot = resolveRef("", docRootRef);
    if (!docRoot || !zip.has(docRoot)) throw new OaError("ATTACHMENT_UNREADABLE", "OFD DocRoot 无法定位");
    const docDir = path.posix.dirname(docRoot);
    const doc = (parser.parse(await zip.readText(docRoot)) as Node)["Document"] as Node;
    const common = (doc["CommonData"] ?? {}) as Node;
    const pageEntries = asArray(((doc["Pages"] ?? {}) as Node)["Page"] as Node | Node[]);
    if (pageEntries.length > ctx.limits.max_pages) throw new OaError("LIMIT_EXCEEDED", "OFD 页数超过上限", { pages: pageEntries.length });

    const resIndex: ResIndex = { media: new Map() };
    await loadRes(zip, docDir, [...asArray(common["PublicRes"] as unknown), ...asArray(common["DocumentRes"] as unknown)].map(textOf), resIndex);

    const templates = new Map<string, string>();
    for (const t of asArray(common["TemplatePage"] as Node | Node[])) {
      const loc = resolveRef(docDir, String(t["@BaseLoc"] ?? ""));
      if (loc) templates.set(String(t["@ID"] ?? ""), loc);
    }

    const units: Unit[] = [];
    const toOcr: { unitIndex: number; files: string[] }[] = [];
    for (let i = 0; i < pageEntries.length; i++) {
      const pageNo = i + 1;
      const entry = pageEntries[i]!;
      const loc = resolveRef(docDir, String(entry["@BaseLoc"] ?? ""));
      if (!loc || !zip.has(loc)) {
        units.push({ id: `p${pageNo}`, kind: "page", page: pageNo, status: "missing", text: "", method: "ofd-xml", error: "页面内容文件缺失" });
        continue;
      }
      try {
        const pageXml = parser.parse(await zip.readText(loc)) as Node;
        const pageNode = (pageXml["Page"] ?? {}) as Node;
        const scan: PageScan = { glyphs: [], images: [], pathCount: 0, segments: [] };
        for (const tpl of asArray(pageNode["Template"] as Node | Node[])) {
          const tloc = templates.get(String(tpl["@TemplateID"] ?? ""));
          if (tloc && zip.has(tloc)) scanNode(((parser.parse(await zip.readText(tloc)) as Node)["Page"] ?? {}) as Node, scan, [0, 0]);
        }
        await loadRes(zip, path.posix.dirname(loc), asArray(pageNode["PageRes"] as unknown).map(textOf), resIndex);
        scanNode(pageNode["Content"], scan, [0, 0]);
        const layout = layoutPage(scan.glyphs, scan.segments);
        const unit: Unit = { id: `p${pageNo}`, kind: "page", page: pageNo, status: "text_layer", text: layout.text, method: layout.tables > 0 ? "ofd-xml+table-lines" : "ofd-xml" };
        if (layout.tables > 0 || layout.tableSuspected) unit.table_suspected = true;
        if (layout.review.length) unit.needs_review = layout.review;
        const bigImages = scan.images.filter((im) => im.area > 1000); // mm² 量级，过滤小图标
        if (scan.glyphs.length === 0) {
          if (bigImages.length > 0) {
            unit.status = "ocr";
            unit.method = "ofd-image-ocr";
          } else if (scan.pathCount > 50) {
            unit.status = "failed";
            unit.error = "无文字对象，疑似文字转曲（矢量路径），需页图 OCR 回退";
          } else {
            unit.status = "blank";
            unit.method = "ofd-xml";
          }
        }
        // 提取需要 OCR 的图像：无文字页的大图，或文字页上的大幅图像（可能含扫描内容）
        if (bigImages.length > 0) {
          const files: string[] = [];
          for (const [k, im] of bigImages.entries()) {
            const mediaLoc = resIndex.media.get(im.resourceId);
            if (!mediaLoc || !zip.has(mediaLoc)) {
              (unit.needs_review ??= []).push(`图像资源 ${im.resourceId} 缺失`);
              continue;
            }
            const data = await zip.read(mediaLoc);
            const fmt = detectFromHead(data.subarray(0, 64));
            if (fmt !== "png" && fmt !== "jpeg" && fmt !== "tiff") {
              (unit.needs_review ??= []).push(`图像格式不受本地 OCR 支持（${path.posix.extname(mediaLoc) || fmt}），需页图回退`);
              continue;
            }
            const out = path.join(ctx.jobDir, `ofd-p${String(pageNo).padStart(5, "0")}-img${k + 1}.${fmt === "jpeg" ? "jpg" : fmt}`);
            await writeFile(out, data, { mode: 0o600 });
            files.push(out);
          }
          if (files.length > 0) toOcr.push({ unitIndex: units.length, files });
          else if (unit.status === "ocr") {
            unit.status = "failed";
            unit.error = "页面只有图像且无法本地识别";
          }
        }
        units.push(unit);
      } catch (e) {
        units.push({ id: `p${pageNo}`, kind: "page", page: pageNo, status: "failed", text: "", method: "ofd-xml", error: e instanceof Error ? e.message.slice(0, 200) : "解析失败" });
      }
    }

    // 有界并发 OCR
    let cursor = 0;
    const workers = Array.from({ length: Math.min(ctx.limits.ocr_concurrency, toOcr.length) }, async () => {
      while (cursor < toOcr.length) {
        const job = toOcr[cursor++]!;
        const unit = units[job.unitIndex]!;
        try {
          const results = await ctx.helper.ocr(job.files);
          const texts: string[] = [];
          const means: number[] = [];
          const mins: number[] = [];
          for (const r of results) {
            if (!r.ok) {
              (unit.needs_review ??= []).push(`图像识别失败：${r.error}`);
              if (unit.status === "ocr") {
                unit.status = "failed";
                unit.error = `图像识别失败：${r.error}`;
              }
              continue;
            }
            const t = ocrResultToText(r, ctx.reviewThreshold);
            if (t.handwriting_suspect && job.files.length === 1) unit.handwriting_suspect = true;
            texts.push(t.text);
            if (t.line_count) {
              means.push(t.mean);
              mins.push(t.min);
            }
            if (t.needs_review.length) (unit.needs_review ??= []).push(...t.needs_review);
          }
          const ocrText = texts.filter(Boolean).join("\n");
          if (unit.status === "ocr") {
            unit.text = ocrText;
            if (!ocrText) {
              unit.status = "blank";
              (unit.needs_review ??= []).push("图像页未识别出文字");
            }
          } else if (ocrText) {
            unit.text += `\n[页内图像文字]\n${ocrText}`;
            unit.method += "+image-ocr";
          }
          if (means.length) unit.engine_confidence = { mean: Math.round((means.reduce((a, b) => a + b, 0) / means.length) * 1000) / 1000, min: Math.min(...mins) };
          unit.image = path.basename(job.files[0]!);
        } catch (e) {
          unit.status = "failed";
          unit.error = e instanceof Error ? e.message : "OCR 失败";
        }
      }
    });
    await Promise.all(workers);

    const { completeness, reasons } = summarizeCompleteness(units, pageEntries.length);
    return {
      format: "ofd",
      extractor: "ofd-xml",
      extractor_version: OFD_EXTRACTOR_VERSION,
      sha256: ctx.sha256,
      expected_pages: pageEntries.length,
      units,
      completeness,
      completeness_reasons: reasons,
      visual_verified: false,
      warnings,
    };
  } finally {
    zip.close();
  }
}


function mergeClose(values: number[], tol: number): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of sorted) {
    if (out.length && v - out[out.length - 1]! < tol) continue;
    out.push(v);
  }
  return out;
}

interface TableRegion {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
  cols: number[];
  hs: Segment[];
}

/** 竖线按 y 区间重叠分组，每组（≥3 条不同 x 的竖线、≥2 条横线）视为一个表格。 */
export function findTables(segments: Segment[]): TableRegion[] {
  const vs = segments.filter((s) => s.dir === "v").sort((a, b) => a.from - b.from);
  const groups: Segment[][] = [];
  for (const v of vs) {
    const g = groups.find((grp) => grp.some((o) => v.from < o.to + 1 && o.from < v.to + 1));
    if (g) g.push(v);
    else groups.push([v]);
  }
  const tables: TableRegion[] = [];
  for (const g of groups) {
    const cols = mergeClose(g.map((v) => v.at), 1.0);
    if (cols.length < 3) continue; // 至少两列
    const y1 = Math.min(...g.map((v) => v.from));
    const y2 = Math.max(...g.map((v) => v.to));
    const x1 = cols[0]!;
    const x2 = cols[cols.length - 1]!;
    const hs = segments.filter((s) => s.dir === "h" && s.at >= y1 - 1 && s.at <= y2 + 1 && s.to > x1 && s.from < x2);
    if (hs.length < 2) continue;
    tables.push({ x1, x2, y1, y2, cols, hs });
  }
  return tables;
}

function cellText(glyphs: Glyph[]): string {
  // 单元格内折行直接相连（中文），保留行内间距规则
  return layoutGlyphs(glyphs).text.split("\n").join("");
}

/** 页面布局：表格区域按单元格重建，其余按行排版，按纵向位置合并。 */
export function layoutPage(glyphs: Glyph[], segments: Segment[]): { text: string; tables: number; tableSuspected: boolean; review: string[] } {
  const tables = findTables(segments);
  const review: string[] = [];
  const inTable = (g: Glyph, t: TableRegion) => g.x >= t.x1 - 0.5 && g.x <= t.x2 + 0.5 && g.y - g.size * 0.4 >= t.y1 - 0.5 && g.y - g.size * 0.4 <= t.y2 + 0.5;
  const rest: Glyph[] = [];
  const perTable: Glyph[][] = tables.map(() => []);
  for (const g of glyphs) {
    const idx = tables.findIndex((t) => inTable(g, t));
    if (idx >= 0) perTable[idx]!.push(g);
    else rest.push(g);
  }
  const blocks: { y: number; text: string }[] = [];
  // 非表格文字：按行聚类后逐行成块，便于与表格按 y 交错
  if (rest.length) {
    const sorted = [...rest].sort((a, b) => a.y - b.y || a.x - b.x);
    let line: Glyph[] = [];
    let lineY = 0;
    let lineSize = 0;
    const flush = () => {
      if (line.length) blocks.push({ y: lineY, text: layoutGlyphs(line).text });
      line = [];
    };
    for (const g of sorted) {
      if (line.length && Math.abs(g.y - lineY) < Math.min(lineSize, g.size) * 0.45) line.push(g);
      else {
        flush();
        line = [g];
        lineY = g.y;
        lineSize = g.size;
      }
    }
    flush();
  }
  let suspected = false;
  tables.forEach((t, ti) => {
    const ncol = t.cols.length - 1;
    const fullRows = mergeClose(
      t.hs.filter((h) => h.from <= t.x1 + 1.5 && h.to >= t.x2 - 1.5).map((h) => h.at).concat([t.y1, t.y2]),
      1.0,
    );
    const lines: string[] = [`[表格${ti + 1}：${ncol} 列，按表格线重建]`];
    let merged = false;
    for (let r = 0; r + 1 < fullRows.length; r++) {
      const top = fullRows[r]!;
      const bottom = fullRows[r + 1]!;
      // 各列自身的单元格边界（只认覆盖该列中点的横线）
      const colBounds: number[][] = [];
      for (let c = 0; c < ncol; c++) {
        const mid = (t.cols[c]! + t.cols[c + 1]!) / 2;
        colBounds.push(
          mergeClose(t.hs.filter((h) => h.at > top + 1 && h.at < bottom - 1 && h.from <= mid && h.to >= mid).map((h) => h.at).concat([top, bottom]), 1.0),
        );
      }
      const union = mergeClose(colBounds.flat(), 1.0);
      if (union.length > 2) merged = true;
      for (let k = 0; k + 1 < union.length; k++) {
        const st = union[k]!;
        const cells: string[] = [];
        for (let c = 0; c < ncol; c++) {
          const b = colBounds[c]!;
          let ci = 0;
          while (ci + 1 < b.length - 1 && b[ci + 1]! <= st + 0.5) ci++;
          const cellTop = b[ci]!;
          const cellBottom = b[ci + 1]!;
          if (Math.abs(cellTop - st) > 0.5) {
            cells.push("〃");
            continue;
          }
          const left = t.cols[c]!;
          const right = t.cols[c + 1]!;
          const gs = perTable[ti]!.filter((g) => g.x >= left - 0.3 && g.x < right - 0.3 && g.y - g.size * 0.4 >= cellTop - 0.5 && g.y - g.size * 0.4 < cellBottom);
          cells.push(cellText(gs));
        }
        const label = union.length > 2 ? `R${r + 1}.${k + 1}` : `R${r + 1}`;
        if (cells.some((c) => c && c !== "〃")) lines.push(`${label}: ${cells.join(" | ")}`);
      }
    }
    lines.push(`[表格${ti + 1}结束]`);
    if (merged) review.push(`表格${ti + 1}含合并单元格，纵向合并的单元格在后续子行记为“〃”，跨页续表与对应关系请结合页图核对`);
    blocks.push({ y: t.y1, text: lines.join("\n") });
  });
  if (tables.length === 0) {
    suspected = layoutGlyphs(glyphs).tableSuspected;
    if (suspected) review.push("疑似无边框表格：列以“ | ”分隔，跨行单元格对应关系可能不准确，请结合页图核对");
  }
  blocks.sort((a, b) => a.y - b.y);
  return { text: blocks.map((b) => b.text).join("\n"), tables: tables.length, tableSuspected: suspected, review };
}
