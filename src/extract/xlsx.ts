// XLSX：保留工作表、行列、合并单元格、表头；公式只取缓存值，无缓存值明确标注，不计算。
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { OaError } from "../core/errors.js";
import type { ExtractContext } from "./ofd.js";
import { summarizeCompleteness, type ExtractionResult, type Unit } from "./types.js";
import { openZip, resolveRef } from "./zip.js";

export const XLSX_EXTRACTOR_VERSION = "xlsx/1.0.0";
const ROWS_PER_UNIT = 40;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  htmlEntities: true,
  textNodeName: "#text",
  isArray: (name) => ["sheet", "row", "c", "si", "r", "mergeCell", "Relationship"].includes(name),
});

type Node = Record<string, unknown>;

function txt(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    const n = v as Node;
    if ("#text" in n) return String(n["#text"]);
    // 富文本 <si><r><t>..</t></r></si>
    if (Array.isArray(n["r"])) return (n["r"] as Node[]).map((r) => txt(r["t"])).join("");
    if ("t" in n) return txt(n["t"]);
  }
  return String(v);
}

export function colToNum(col: string): number {
  let n = 0;
  for (const ch of col.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

export function numToCol(n: number): string {
  let s = "";
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function parseRef(ref: string): { col: number; row: number } {
  const m = /^([A-Z]+)(\d+)$/i.exec(ref);
  if (!m) return { col: 0, row: 0 };
  return { col: colToNum(m[1]!), row: Number(m[2]) };
}

export async function extractXlsx(ctx: ExtractContext): Promise<ExtractionResult> {
  const zip = await openZip(ctx.file, ctx.limits);
  try {
    if (!zip.has("xl/workbook.xml")) throw new OaError("ATTACHMENT_UNREADABLE", "XLSX 缺少 xl/workbook.xml");
    const wb = (parser.parse(await zip.readText("xl/workbook.xml")) as Node)["workbook"] as Node;
    const sheets = (((wb["sheets"] ?? {}) as Node)["sheet"] as Node[] | undefined) ?? [];
    const rels = zip.has("xl/_rels/workbook.xml.rels")
      ? ((((parser.parse(await zip.readText("xl/_rels/workbook.xml.rels")) as Node)["Relationships"] as Node)["Relationship"] as Node[]) ?? [])
      : [];
    const shared: string[] = [];
    if (zip.has("xl/sharedStrings.xml")) {
      const sst = (parser.parse(await zip.readText("xl/sharedStrings.xml")) as Node)["sst"] as Node;
      for (const si of ((sst?.["si"] as Node[]) ?? [])) shared.push(txt(si));
    }

    const units: Unit[] = [];
    const warnings: string[] = [];
    let uncomputed = 0;
    for (const [si, sheet] of sheets.entries()) {
      const name = String(sheet["@name"] ?? `Sheet${si + 1}`);
      const state = String(sheet["@state"] ?? "visible");
      const rid = String(sheet["@id"] ?? "");
      const target = rels.find((r) => r["@Id"] === rid)?.["@Target"];
      const loc = typeof target === "string" ? resolveRef("xl", target) : null;
      if (!loc || !zip.has(loc)) {
        units.push({ id: `${name}!`, kind: "sheet_rows", status: "missing", text: "", method: "xlsx-xml", error: "工作表文件缺失" });
        continue;
      }
      const ws = (parser.parse(await zip.readText(loc)) as Node)["worksheet"] as Node;
      const rows = ((((ws["sheetData"] ?? {}) as Node)["row"] as Node[]) ?? []);
      const grid = new Map<number, Map<number, string>>();
      let maxCol = 0;
      for (const row of rows) {
        const rn = Number(row["@r"] ?? 0);
        const cells = new Map<number, string>();
        for (const c of ((row["c"] as Node[]) ?? [])) {
          const { col } = parseRef(String(c["@r"] ?? ""));
          const type = String(c["@t"] ?? "n");
          const v = c["v"] !== undefined ? txt(c["v"]) : undefined;
          let value: string;
          if (type === "s") value = shared[Number(v)] ?? "";
          else if (type === "inlineStr") value = txt((c["is"] as Node | undefined) ?? "");
          else if (type === "b") value = v === "1" ? "TRUE" : v === "0" ? "FALSE" : "";
          else if (type === "e") value = `#错误:${v ?? ""}`;
          else value = v ?? "";
          if (c["f"] !== undefined && v === undefined) {
            value = "（公式未计算）";
            uncomputed++;
          }
          if (value !== "") {
            cells.set(col, value.replace(/\r?\n/g, " ⏎ "));
            maxCol = Math.max(maxCol, col);
          }
        }
        if (cells.size) grid.set(rn, cells);
      }
      // 合并单元格：左上角保留值，其余标记
      const merges = (((ws["mergeCells"] ?? {}) as Node)["mergeCell"] as Node[] | undefined) ?? [];
      for (const m of merges) {
        const [a, b] = String(m["@ref"] ?? "").split(":");
        if (!a || !b) continue;
        const s = parseRef(a);
        const e = parseRef(b);
        for (let r = s.row; r <= e.row && r - s.row < 5000; r++) {
          for (let c = s.col; c <= e.col && c - s.col < 200; c++) {
            if (r === s.row && c === s.col) continue;
            if (!grid.has(r)) grid.set(r, new Map());
            grid.get(r)!.set(c, r === s.row ? "←" : "〃");
            maxCol = Math.max(maxCol, c);
          }
        }
      }
      const rowNums = [...grid.keys()].sort((a, b) => a - b);
      if (rowNums.length === 0) {
        units.push({ id: `${name}!`, kind: "sheet_rows", status: "blank", text: "", method: "xlsx-xml" });
        continue;
      }
      const colHeader = `列: ${Array.from({ length: maxCol }, (_, i) => numToCol(i + 1)).join(" | ")}`;
      const headerRow = rowNums[0]!;
      const fmtRow = (r: number) => {
        const cells = grid.get(r)!;
        const vals = Array.from({ length: maxCol }, (_, i) => cells.get(i + 1) ?? "");
        while (vals.length > 1 && (vals[vals.length - 1] === "" || vals[vals.length - 1] === "←")) vals.pop();
        return `R${r}: ${vals.join(" | ")}`;
      };
      for (let i = 0; i < rowNums.length; i += ROWS_PER_UNIT) {
        const chunk = rowNums.slice(i, i + ROWS_PER_UNIT);
        const lines = [`[工作表 ${name}${state !== "visible" ? `（${state}）` : ""}]`, colHeader];
        if (i > 0) lines.push(`表头 ${fmtRow(headerRow)}`);
        lines.push(...chunk.map(fmtRow));
        const first = chunk[0]!;
        const last = chunk[chunk.length - 1]!;
        units.push({
          id: `${name}!A${first}:${numToCol(maxCol)}${last}`,
          kind: "sheet_rows",
          status: "structured",
          text: lines.join("\n"),
          method: "xlsx-xml",
          table_suspected: true,
          ...(merges.length && i === 0 ? { needs_review: [`工作表含 ${merges.length} 处合并单元格，纵向合并记为 〃，横向合并记为 ←；行尾空列省略`] } : {}),
        });
      }
      if (state !== "visible") warnings.push(`工作表 ${name} 为隐藏状态（${state}）`);
    }
    if (uncomputed) warnings.push(`${uncomputed} 个公式单元格无缓存值，未计算`);
    if (zip.names().some((n) => n.startsWith("xl/drawings/") || n.startsWith("xl/media/"))) warnings.push("工作簿含图形/图片，图片内文字未识别");
    const { completeness, reasons } = summarizeCompleteness(units, null);
    return {
      format: "xlsx",
      extractor: "xlsx-xml",
      extractor_version: XLSX_EXTRACTOR_VERSION,
      sha256: ctx.sha256,
      expected_pages: null,
      units,
      completeness,
      completeness_reasons: reasons,
      visual_verified: false,
      warnings,
      meta: { sheets: sheets.map((s) => String(s["@name"] ?? "")), file: path.basename(ctx.file) },
    };
  } finally {
    zip.close();
  }
}
