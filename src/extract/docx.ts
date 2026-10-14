// DOCX：按文档顺序提取段落与表格（保留行列），页眉页脚单列；DOCX 未排版，不编造页码，以段落/表格编号定位。
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { OaError } from "../core/errors.js";
import { detectFromHead } from "./detect.js";
import type { ExtractContext } from "./ofd.js";
import { ocrResultToText } from "./ocrtext.js";
import { summarizeCompleteness, type ExtractionResult, type Unit } from "./types.js";
import { openZip } from "./zip.js";

export const DOCX_EXTRACTOR_VERSION = "docx/1.0.0";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  preserveOrder: true,
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  htmlEntities: true,
  processEntities: true,
});

type ONode = Record<string, unknown> & { ":@"?: Record<string, string> };

function tagOf(n: ONode): string | undefined {
  return Object.keys(n).find((k) => k !== ":@");
}

function children(n: ONode): ONode[] {
  const t = tagOf(n);
  const v = t ? n[t] : undefined;
  return Array.isArray(v) ? (v as ONode[]) : [];
}

function find(nodes: ONode[], tag: string): ONode | undefined {
  return nodes.find((n) => tagOf(n) === tag);
}

/** 段落文字：w:t、w:tab、w:br、w:cr；忽略已删除修订（w:del）。 */
export function paragraphText(p: ONode): string {
  let s = "";
  const walk = (nodes: ONode[]) => {
    for (const n of nodes) {
      const t = tagOf(n);
      if (!t) continue;
      if (t === "#text") s += String(n[t] ?? "");
      else if (t === "t") walk(children(n));
      else if (t === "tab") s += "\t";
      else if (t === "br" || t === "cr") s += "\n";
      else if (t === "del" || t === "instrText" || t === "delText") continue;
      else walk(children(n));
    }
  };
  walk(children(p));
  return s;
}

interface Block {
  kind: "p" | "tbl";
  text: string;
  merged?: boolean;
  drawings: number;
}

function countDrawings(n: ONode): number {
  let c = 0;
  const walk = (nodes: ONode[]) => {
    for (const x of nodes) {
      const t = tagOf(x);
      if (t === "drawing" || t === "pict") c++;
      walk(children(x));
    }
  };
  walk(children(n));
  return c;
}

function tableText(tbl: ONode): { text: string; merged: boolean } {
  const rows: string[] = [];
  let merged = false;
  let r = 0;
  for (const tr of children(tbl).filter((n) => tagOf(n) === "tr")) {
    r++;
    const cells: string[] = [];
    for (const tc of children(tr).filter((n) => tagOf(n) === "tc")) {
      const pr = find(children(tc), "tcPr");
      const span = pr ? find(children(pr), "gridSpan") : undefined;
      const vMerge = pr ? find(children(pr), "vMerge") : undefined;
      const parts: string[] = [];
      for (const c of children(tc)) {
        const t = tagOf(c);
        if (t === "p") parts.push(paragraphText(c));
        else if (t === "tbl") parts.push(`[嵌套表格] ${tableText(c).text.replace(/\n/g, " ; ")}`);
      }
      let text = parts.join("").trim();
      if (vMerge && vMerge[":@"]?.["@val"] !== "restart") {
        text = "〃";
        merged = true;
      }
      const n = Number(span?.[":@"]?.["@val"] ?? 1);
      cells.push(text);
      for (let k = 1; k < n && k < 64; k++) {
        cells.push("←");
        merged = true;
      }
    }
    rows.push(`R${r}: ${cells.join(" | ")}`);
  }
  return { text: rows.join("\n"), merged };
}

function bodyBlocks(nodes: ONode[], out: Block[]): void {
  for (const n of nodes) {
    const t = tagOf(n);
    if (t === "p") out.push({ kind: "p", text: paragraphText(n), drawings: countDrawings(n) });
    else if (t === "tbl") {
      const { text, merged } = tableText(n);
      out.push({ kind: "tbl", text, merged, drawings: countDrawings(n) });
    } else if (t === "sdt" || t === "sdtContent" || t === "customXml" || t === "ins") bodyBlocks(children(n), out);
  }
}

export async function extractDocx(ctx: ExtractContext): Promise<ExtractionResult> {
  const zip = await openZip(ctx.file, ctx.limits);
  try {
    if (!zip.has("word/document.xml")) throw new OaError("ATTACHMENT_UNREADABLE", "DOCX 缺少 word/document.xml");
    const doc = parser.parse(await zip.readText("word/document.xml")) as ONode[];
    const document = find(doc, "document");
    const body = document ? find(children(document), "body") : undefined;
    if (!body) throw new OaError("ATTACHMENT_UNREADABLE", "DOCX 正文结构无法识别");
    const blocks: Block[] = [];
    bodyBlocks(children(body), blocks);

    const units: Unit[] = [];
    // 连续段落合并成约 1500 字的块，定位为 para起-止（段落序号从 1 起，仅计正文段落）
    let paraNo = 0;
    let tblNo = 0;
    let buf: string[] = [];
    let bufStart = 0;
    const flush = () => {
      if (buf.length === 0) return;
      const text = buf.join("\n").replace(/\n{3,}/g, "\n\n").trim();
      if (text) units.push({ id: bufStart === paraNo ? `para${bufStart}` : `para${bufStart}-${paraNo}`, kind: "paragraph", status: "structured", text, method: "docx-xml" });
      buf = [];
    };
    let drawings = 0;
    for (const b of blocks) {
      drawings += b.drawings;
      if (b.kind === "p") {
        paraNo++;
        if (buf.length === 0) bufStart = paraNo;
        buf.push(b.text);
        if (buf.join("\n").length > 1500) flush();
      } else {
        flush();
        tblNo++;
        units.push({
          id: `table${tblNo}`,
          kind: "table",
          status: "structured",
          text: b.text,
          method: "docx-xml",
          table_suspected: true,
          ...(b.merged ? { needs_review: ["表格含合并单元格，纵向合并记为 〃，横向合并记为 ←"] } : {}),
        });
      }
    }
    flush();

    // 页眉页脚
    const hf = zip.names().filter((n) => /^word\/(header|footer)\d*\.xml$/.test(n)).sort();
    const hfTexts: string[] = [];
    for (const name of hf) {
      const nodes = parser.parse(await zip.readText(name)) as ONode[];
      const root = nodes.find((n) => tagOf(n) === "hdr" || tagOf(n) === "ftr");
      if (!root) continue;
      const bs: Block[] = [];
      bodyBlocks(children(root), bs);
      const t = bs.map((b) => b.text).join("\n").trim();
      if (t) hfTexts.push(`${path.posix.basename(name, ".xml")}: ${t}`);
    }
    if (hfTexts.length) units.push({ id: "header_footer", kind: "header_footer", status: "structured", text: hfTexts.join("\n"), method: "docx-xml" });

    // 嵌入图片：较大的图片做离线 OCR，避免漏掉图片里的文字
    const warnings: string[] = [];
    const media = zip.names().filter((n) => n.startsWith("word/media/"));
    const imgFiles: string[] = [];
    for (const [k, name] of media.entries()) {
      const data = await zip.read(name);
      if (data.length < 30 * 1024) continue;
      const fmt = detectFromHead(data.subarray(0, 64));
      if (fmt !== "png" && fmt !== "jpeg" && fmt !== "tiff") {
        warnings.push(`嵌入图像 ${path.posix.basename(name)} 格式不支持本地 OCR`);
        continue;
      }
      const out = path.join(ctx.jobDir, `docx-img${String(k + 1).padStart(3, "0")}.${fmt === "jpeg" ? "jpg" : fmt}`);
      await writeFile(out, data, { mode: 0o600 });
      imgFiles.push(out);
    }
    if (imgFiles.length) {
      const results = await ctx.helper.ocr(imgFiles);
      results.forEach((r, i) => {
        const id = `img${i + 1}`;
        if (!r.ok) {
          units.push({ id, kind: "paragraph", status: "failed", text: "", method: "docx-image-ocr", error: r.error ?? "OCR 失败", image: path.basename(imgFiles[i]!) });
          return;
        }
        const t = ocrResultToText(r, ctx.reviewThreshold);
        if (!t.text && !t.handwriting_suspect) return;
        units.push({
          id,
          kind: "paragraph",
          status: "ocr",
          text: `[嵌入图像文字]\n${t.text}`,
          method: "docx-image-ocr",
          engine_confidence: { mean: t.mean, min: t.min },
          image: path.basename(imgFiles[i]!),
          ...(t.needs_review.length ? { needs_review: t.needs_review } : {}),
          ...(t.handwriting_suspect ? { handwriting_suspect: true } : {}),
        });
      });
    }

    const { completeness, reasons } = summarizeCompleteness(units, null);
    return {
      format: "docx",
      extractor: "docx-xml",
      extractor_version: DOCX_EXTRACTOR_VERSION,
      sha256: ctx.sha256,
      expected_pages: null,
      units,
      completeness: units.length === 0 ? "complete" : completeness,
      completeness_reasons: units.length === 0 ? ["文档无文字内容"] : reasons,
      visual_verified: false,
      warnings: drawings > imgFiles.length ? [...warnings, `文档含 ${drawings} 个图形对象，小图或矢量图未识别`] : warnings,
      meta: { paragraphs: paraNo, tables: tblNo },
    };
  } finally {
    zip.close();
  }
}
