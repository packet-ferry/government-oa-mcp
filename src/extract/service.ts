// 提取服务：入库（SHA-256 + 魔数）→ 缓存查找 → 独立 job 目录运行提取器 → manifest 记录每个产物。
// 后续读取只使用 manifest 中列出的文件，绝不扫描目录或按前缀通配。
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Config } from "../core/config.js";
import { OaError, withTimeout } from "../core/errors.js";
import type { Helper } from "../core/helper.js";
import type { PaddleWorker } from "../core/paddle.js";
import { log } from "../core/log.js";
import type { Store } from "../store/db.js";
import { DOC_EXTRACTOR_VERSION, extractDoc } from "./doc.js";
import { detectFromHead, readHead, refineZipFormat, type DetectedFormat } from "./detect.js";
import { DOCX_EXTRACTOR_VERSION, extractDocx } from "./docx.js";
import { OFD_EXTRACTOR_VERSION, extractOfd, type ExtractContext } from "./ofd.js";
import { ocrResultToText } from "./ocrtext.js";
import { PDF_EXTRACTOR_VERSION, extractPdf } from "./pdf.js";
import { summarizeCompleteness, type ExtractionResult, type Unit } from "./types.js";
import { layoutRuns, type ViewerCapture } from "../oa/viewer.js";
import { XLSX_EXTRACTOR_VERSION, extractXlsx } from "./xlsx.js";
import { XLS_EXTRACTOR_VERSION, extractXls, isOle2Spreadsheet } from "./xls.js";
import { openZip } from "./zip.js";

export const IMAGE_EXTRACTOR_VERSION = "image/1.0.0";
export const VIEWER_VERSION = "viewer/1.0.0";
/** PaddleOCR 行置信分值低于此值时列出供复核 */
const PADDLE_LOW = 0.8;

const VERSIONS: Record<string, string> = {
  ofd: OFD_EXTRACTOR_VERSION,
  pdf: PDF_EXTRACTOR_VERSION,
  docx: DOCX_EXTRACTOR_VERSION,
  xlsx: XLSX_EXTRACTOR_VERSION,
  xls: XLS_EXTRACTOR_VERSION,
  ole2: DOC_EXTRACTOR_VERSION,
  png: IMAGE_EXTRACTOR_VERSION,
  jpeg: IMAGE_EXTRACTOR_VERSION,
  tiff: IMAGE_EXTRACTOR_VERSION,
};

export interface BlobInfo {
  sha256: string;
  size: number;
  format: DetectedFormat;
  path: string;
}

export interface ManifestFile {
  name: string;
  unit_id: string;
  kind: "page_image" | "embedded_image";
}

export interface Manifest {
  job_id: string;
  sha256: string;
  format: string;
  extractor_version: string;
  config_hash: string;
  helper_version: string;
  created_at: string;
  files: ManifestFile[];
  unit_status: Record<string, string>;
}

export interface CachedExtraction {
  result: ExtractionResult;
  job_id: string;
  cache_hit: boolean;
  elapsed_ms: number;
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export class ExtractionService {
  private helperVersion: string | undefined;

  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly helper: Helper,
    private readonly paddle?: PaddleWorker,
  ) {}

  /**
   * 疑似手写的 OCR 页交给 PaddleOCR 复识别（Vision 对手写漏识别/误识别严重；PaddleOCR CPU 约 12 秒/页，故只处理疑似页）。
   * 复识别结果替换正文，Vision 原结果保存在 meta.vision_text；签名等无法辨认的内容如实标记需复核。
   */
  private async refineHandwriting(result: ExtractionResult, jobId: string): Promise<void> {
    const cands = result.units.filter((u) => u.handwriting_suspect && u.image && (u.status === "ocr" || u.status === "blank" || u.status === "failed"));
    if (cands.length === 0) return;
    const avail = this.paddle?.available() ?? { ok: false, reason: "未配置" };
    if (!avail.ok) {
      result.warnings.push(`${cands.length} 页疑似手写，未用 PaddleOCR 复识别（${avail.reason}），手写内容可能漏识别或错字，请查看页图`);
      return;
    }
    const limit = this.config.ocr.paddle.max_pages_per_attachment;
    const todo = cands.slice(0, limit);
    if (cands.length > limit) result.warnings.push(`疑似手写页 ${cands.length} 页，超过单附件复识别上限 ${limit} 页，其余页仅有 Vision 结果`);
    const visionText: Record<string, string> = {};
    for (let i = 0; i < todo.length; i += 4) {
      const batch = todo.slice(i, i + 4);
      let res;
      try {
        res = await this.paddle!.ocr(batch.map((u) => path.join(this.jobDir(jobId), u.image!)));
      } catch (e) {
        result.warnings.push(`PaddleOCR 复识别失败（${e instanceof Error ? e.message : String(e)}），相关页仅有 Vision 结果`);
        break;
      }
      batch.forEach((u, k) => {
        const r = res[k];
        if (!r || !r.ok) {
          (u.needs_review ??= []).push(`PaddleOCR 复识别失败：${r?.error ?? "无结果"}`);
          return;
        }
        const t = ocrResultToText(r, this.config.ocr.review_confidence_threshold);
        visionText[u.id] = u.text.slice(0, 3000);
        const low = (r.lines ?? []).filter((l) => l.confidence < PADDLE_LOW).map((l) => l.text).slice(0, 8);
        u.text = u.kind === "paragraph" && u.text.startsWith("[嵌入图像文字]") ? `[嵌入图像文字]\n${t.text}` : t.text;
        if (t.text && (u.status === "blank" || u.status === "failed")) {
          u.status = "ocr";
          delete u.error;
        }
        u.method = `${u.method}+paddleocr`;
        if (t.line_count) u.engine_confidence = { mean: t.mean, min: t.min };
        u.needs_review = [
          ...(u.needs_review ?? []).filter((n) => !n.startsWith("识别置信分值极低") && !n.startsWith("低置信分值")),
          "疑似手写页已用 PaddleOCR 复识别：手写字可能有错字，签名通常无法辨认；关键批示（如是否同意）请用 get_page_evidence 查看原图确认",
          ...(low.length ? [`PaddleOCR 低置信行：${low.map((x) => `「${x.slice(0, 20)}」`).join("")}`] : []),
        ];
      });
    }
    result.meta = { ...(result.meta ?? {}), vision_text: visionText, paddle: this.paddle!.info };
    const { completeness, reasons } = summarizeCompleteness(result.units, result.expected_pages, result.completeness === "unknown" ? result.completeness_reasons : []);
    if (result.completeness !== "unknown") {
      result.completeness = completeness;
      result.completeness_reasons = reasons;
    }
  }

  configHash(): string {
    const relevant = {
      ocr: { backend: this.config.ocr.backend, languages: this.config.ocr.languages, correction: this.config.ocr.language_correction, threshold: this.config.ocr.review_confidence_threshold },
      max_pages: this.config.limits.max_pages,
      handwriting: this.paddle?.available().ok ? "paddle/PP-OCRv6_medium" : "none",
    };
    return createHash("sha256").update(JSON.stringify(relevant)).digest("hex").slice(0, 16);
  }

  /** 把下载完成的文件入库：计算哈希、识别格式，移入 blobs/。源文件被移走。 */
  async ingest(srcPath: string): Promise<BlobInfo> {
    const st = await stat(srcPath);
    if (st.size === 0) throw new OaError("ATTACHMENT_UNREADABLE", "下载文件为空");
    const sha256 = await sha256File(srcPath);
    let format = detectFromHead(await readHead(srcPath));
    if (format === "zip" || format === "docx" || format === "xlsx" || format === "ofd") {
      const zip = await openZip(srcPath, this.config.limits);
      try {
        format = refineZipFormat(zip.names());
      } finally {
        zip.close();
      }
    } else if (format === "ole2" && (await isOle2Spreadsheet(srcPath))) {
      format = "xls";
    }
    if (format === "html") throw new OaError("ATTACHMENT_UNREADABLE", "下载内容是 HTML 页面（可能是登录页或错误页），不是附件", { size: st.size }, { needs_user_action: true });
    const dir = this.store.dir("blobs");
    const dest = path.join(dir, sha256);
    if (!existsSync(dest)) {
      await rename(srcPath, dest).catch(async () => {
        await copyFile(srcPath, dest);
        await rm(srcPath, { force: true });
      });
    } else {
      await rm(srcPath, { force: true });
    }
    const now = Date.now();
    this.store.db
      .prepare(
        `INSERT INTO blobs(sha256, size, detected_format, path, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(sha256) DO UPDATE SET size = excluded.size, detected_format = excluded.detected_format, path = excluded.path, last_used_at = excluded.last_used_at`,
      )
      .run(sha256, st.size, format, dest, now, now);
    return { sha256, size: st.size, format, path: dest };
  }

  blob(sha256: string): BlobInfo | undefined {
    const row = this.store.db.prepare("SELECT sha256, size, detected_format, path FROM blobs WHERE sha256 = ?").get(sha256) as
      | { sha256: string; size: number; detected_format: DetectedFormat; path: string }
      | undefined;
    if (!row || !existsSync(row.path)) return undefined;
    return { sha256: row.sha256, size: row.size, format: row.detected_format, path: row.path };
  }

  cacheKey(sha256: string, format: string): string {
    return `${sha256}:${VERSIONS[format] ?? "none"}:${this.configHash()}`;
  }

  async extract(sha256: string, opts: { force?: boolean } = {}): Promise<CachedExtraction> {
    const blob = this.blob(sha256);
    if (!blob) throw new OaError("ATTACHMENT_UNREADABLE", "本地原文件不存在，需要重新下载", { sha256 });
    if (blob.format === "ole2" && (await isOle2Spreadsheet(blob.path))) {
      blob.format = "xls";
      this.store.db.prepare("UPDATE blobs SET detected_format = 'xls' WHERE sha256 = ?").run(sha256);
    }
    const version = VERSIONS[blob.format];
    if (!version) {
      throw new OaError("ATTACHMENT_UNREADABLE", `不支持的文件格式：${blob.format}`, { format: blob.format, hint: "可尝试查看器页图回退" });
    }
    const key = this.cacheKey(sha256, blob.format);
    const t0 = Date.now();
    if (!opts.force) {
      const row = this.store.db.prepare("SELECT job_id, result_json FROM extractions WHERE cache_key = ?").get(key) as { job_id: string; result_json: string } | undefined;
      if (row && this.manifestIntact(row.job_id)) {
        this.store.db.prepare("UPDATE extractions SET last_used_at = ? WHERE cache_key = ?").run(Date.now(), key);
        return { result: JSON.parse(row.result_json) as ExtractionResult, job_id: row.job_id, cache_hit: true, elapsed_ms: Date.now() - t0 };
      }
    }
    this.helperVersion ??= this.helper.available() ? await this.helper.version().catch(() => "unavailable") : "unavailable";
    const jobId = `job_${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}_${randomUUID().slice(0, 8)}`;
    const jobDir = path.join(this.store.dir("jobs"), jobId);
    await mkdir(jobDir, { recursive: true, mode: 0o700 });
    const ctx: ExtractContext = {
      file: blob.path,
      sha256,
      jobDir,
      helper: this.helper,
      limits: this.config.limits,
      reviewThreshold: this.config.ocr.review_confidence_threshold,
    };
    const run = async (): Promise<ExtractionResult> => {
      switch (blob.format) {
        case "ofd":
          return extractOfd(ctx);
        case "pdf":
          return extractPdf(ctx);
        case "docx":
          return extractDocx(ctx);
        case "xlsx":
          return extractXlsx(ctx);
        case "xls":
          return extractXls(ctx);
        case "ole2":
          return extractDoc(ctx);
        default:
          return this.extractImage(ctx, blob.format);
      }
    };
    const result = await withTimeout(run(), this.config.limits.extraction_timeout_ms, () => new OaError("EXTRACTION_INCOMPLETE", "提取超时", { timeout_ms: this.config.limits.extraction_timeout_ms }));
    await this.refineHandwriting(result, jobId);
    const manifest: Manifest = {
      job_id: jobId,
      sha256,
      format: blob.format,
      extractor_version: version,
      config_hash: this.configHash(),
      helper_version: this.helperVersion,
      created_at: new Date().toISOString(),
      files: result.units.filter((u) => u.image).map((u) => ({ name: u.image!, unit_id: u.id, kind: u.kind === "page" ? "page_image" : "embedded_image" })),
      unit_status: Object.fromEntries(result.units.map((u) => [u.id, u.status])),
    };
    this.store.tx(() => {
      this.store.db
        .prepare("INSERT INTO jobs(job_id, kind, attachment_key, sha256, manifest_json, created_at) VALUES (?, 'extract', NULL, ?, ?, ?)")
        .run(jobId, sha256, JSON.stringify(manifest), Date.now());
      // 只缓存非 failed 结果；partial 也缓存但带状态，force 可重跑
      this.store.db
        .prepare(
          `INSERT INTO extractions(cache_key, sha256, extractor_version, config_hash, job_id, result_json, completeness, created_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET job_id=excluded.job_id, result_json=excluded.result_json, completeness=excluded.completeness, created_at=excluded.created_at, last_used_at=excluded.last_used_at`,
        )
        .run(key, sha256, version, this.configHash(), jobId, JSON.stringify(result), result.completeness, Date.now(), Date.now());
    });
    log.info("extraction done", { job_id: jobId, format: blob.format, completeness: result.completeness, units_count: result.units.length, elapsed_ms: Date.now() - t0 });
    return { result, job_id: jobId, cache_hit: false, elapsed_ms: Date.now() - t0 };
  }

  manifest(jobId: string): Manifest | undefined {
    const row = this.store.db.prepare("SELECT manifest_json FROM jobs WHERE job_id = ?").get(jobId) as { manifest_json: string } | undefined;
    return row ? (JSON.parse(row.manifest_json) as Manifest) : undefined;
  }

  /** manifest 中的文件都还在 → 缓存可用（页图被清理时重新提取）。 */
  manifestIntact(jobId: string): boolean {
    const m = this.manifest(jobId);
    if (!m) return false;
    const dir = path.join(this.store.dataDir, "jobs", jobId);
    return m.files.every((f) => existsSync(path.join(dir, f.name)));
  }

  /** 只按 manifest 返回某单元的产物路径。 */
  manifestFile(jobId: string, unitId: string): string | undefined {
    const m = this.manifest(jobId);
    const f = m?.files.find((x) => x.unit_id === unitId);
    if (!f) return undefined;
    const p = path.join(this.store.dataDir, "jobs", jobId, f.name);
    return existsSync(p) ? p : undefined;
  }

  /** 新建 job 目录（查看器兜底等非标准提取使用）。 */
  async newJob(): Promise<{ jobId: string; dir: string }> {
    const jobId = `job_${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}_${randomUUID().slice(0, 8)}`;
    const dir = path.join(this.store.dir("jobs"), jobId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return { jobId, dir };
  }

  /** 已应用查看器兜底的缓存结果（原文件无法本地解析时）。 */
  viewerCached(sha256: string): CachedExtraction | undefined {
    const key = `${sha256}:${VIEWER_VERSION}:${this.configHash()}`;
    const row = this.store.db.prepare("SELECT job_id, result_json FROM extractions WHERE cache_key = ?").get(key) as { job_id: string; result_json: string } | undefined;
    if (!row || !this.manifestIntact(row.job_id)) return undefined;
    return { result: JSON.parse(row.result_json) as ExtractionResult, job_id: row.job_id, cache_hit: true, elapsed_ms: 0 };
  }

  /**
   * 查看器截图 → 离线 OCR → 并入结果。截图文件已写在 jobId 的目录中。
   * base 存在且页数一致：只替换 failed/missing 页（force 时替换全部）；base 不存在：结果全部来自查看器。
   */
  async applyViewer(sha256: string, format: string, jobIdIn: string, base: ExtractionResult | null, cap: ViewerCapture, force: boolean): Promise<CachedExtraction> {
    const t0 = Date.now();
    let jobId = jobIdIn;
    // 有文字层（WPS SVG text）且有文字的页直接用文字层（页内只有图片的页取不到文字，转 OCR），不做 OCR；其余页 OCR
    const layerText = new Map<number, string>();
    for (const p of cap.pages) {
      if (!p.ok || !p.text_runs?.length) continue;
      const t = layoutRuns(p.text_runs);
      if (t.replace(/\s/g, "").length > 0) layerText.set(p.index, t);
    }
    const okPages = cap.pages.filter((p) => p.ok && p.file && !layerText.has(p.index));
    const ocr = new Map<number, Awaited<ReturnType<Helper["ocr"]>>[number]>();
    for (let i = 0; i < okPages.length; i += 8) {
      const batch = okPages.slice(i, i + 8);
      const res = await this.helper.ocr(batch.map((p) => p.file!));
      batch.forEach((p, k) => res[k] && ocr.set(p.index, res[k]!));
    }
    const vUnits = new Map<number, Unit>();
    for (const p of cap.pages) {
      const id = `p${p.index}`;
      if (!p.ok) {
        vUnits.set(p.index, { id, kind: "page", page: p.index, status: "failed", text: "", method: "viewer-capture", error: p.error ?? "截图失败" });
        continue;
      }
      const lt = layerText.get(p.index);
      if (lt !== undefined) {
        vUnits.set(p.index, { id, kind: "page", page: p.index, status: "text_layer", text: lt, method: "viewer-text-layer", image: path.basename(p.file!), needs_review: ["来自查看器页面文字层（按坐标排版），表格对应关系请结合页图核对"] });
        continue;
      }
      const r = ocr.get(p.index);
      if (!r || !r.ok) {
        vUnits.set(p.index, { id, kind: "page", page: p.index, status: "failed", text: "", method: "viewer-capture+vision-ocr", error: r?.error ?? "OCR 失败", image: path.basename(p.file!) });
        continue;
      }
      const t = ocrResultToText(r, this.config.ocr.review_confidence_threshold);
      vUnits.set(p.index, {
        id,
        kind: "page",
        page: p.index,
        status: t.text ? "ocr" : (r.ink_ratio ?? 1) < 0.0015 ? "blank" : "failed",
        text: t.text,
        method: "viewer-capture+vision-ocr",
        image: path.basename(p.file!),
        ...(t.line_count ? { engine_confidence: { mean: t.mean, min: t.min } } : {}),
        needs_review: ["来自查看器截图 OCR：版面与表格对应关系请结合页图核对", ...t.needs_review],
        ...(!t.text && (r.ink_ratio ?? 1) >= 0.0015 ? { error: "页面有内容但未识别出文字" } : {}),
        ...(t.handwriting_suspect ? { handwriting_suspect: true } : {}),
      });
    }
    const viewerExpected = cap.expected_pages ?? cap.dom_pages;
    const warnings = [...cap.warnings];
    let result: ExtractionResult;
    const extra: string[] = [];
    if (cap.expected_pages === null) extra.push("查看器未提供页码控件，期望页数仅来自页面元素数量，无法独立证明完整");
    if (base && base.expected_pages === viewerExpected) {
      const replaced: string[] = [];
      const units = base.units.map((u) => {
        const v = u.page !== undefined ? vUnits.get(u.page) : undefined;
        if (v && v.status !== "failed" && (force || u.status === "failed" || u.status === "missing")) {
          replaced.push(u.id);
          return { ...v, needs_review: [...(v.needs_review ?? []), `原文件解析为 ${u.status}${u.error ? `（${u.error}）` : ""}，已用查看器截图替换`] };
        }
        return u;
      });
      const { completeness, reasons } = summarizeCompleteness(units, base.expected_pages, extra);
      result = { ...base, units, completeness, completeness_reasons: reasons, warnings: [...base.warnings, ...warnings, `查看器兜底替换了 ${replaced.length} 页：${replaced.join("、") || "无"}`], meta: { ...(base.meta ?? {}), viewer: { profile: cap.profile, replaced, expected: cap.expected_pages, dom_pages: cap.dom_pages } } };
    } else {
      if (base && base.expected_pages === null) warnings.push(`原文件本地转换结果没有页码（${base.extractor}，完整性 ${base.completeness}），以查看器按页结果为主；本地转换文本可用 viewer_fallback=never 读取`);
      else if (base) warnings.push(`查看器页数（${viewerExpected}）与原文件页数（${base.expected_pages}）不一致，查看器结果单独返回，未与原文件结果合并`);
      const units = [...vUnits.values()].sort((a, b) => (a.page ?? 0) - (b.page ?? 0));
      const { completeness, reasons } = summarizeCompleteness(units, viewerExpected, extra);
      result = {
        format,
        extractor: `viewer:${cap.profile}`,
        extractor_version: VIEWER_VERSION,
        sha256,
        expected_pages: viewerExpected,
        units,
        completeness,
        completeness_reasons: reasons,
        visual_verified: false,
        warnings,
        meta: { viewer: { profile: cap.profile, expected: cap.expected_pages, dom_pages: cap.dom_pages }, ...(base ? { base_completeness: base.completeness } : {}) },
      };
    }
    await this.refineHandwriting(result, jobId);
    // manifest：base 的文件 + 本次截图文件（都在同一 job 目录）
    // force 时写入独立 job，避免改动原文件提取的 manifest
    if (force && base) {
      const fresh = await this.newJob();
      for (const u of result.units) {
        if (u.image && u.method.startsWith("viewer")) {
          await copyFile(path.join(this.jobDir(jobId), u.image), path.join(fresh.dir, u.image));
          await rm(path.join(this.jobDir(jobId), u.image), { force: true });
        }
      }
      jobId = fresh.jobId;
    }
    const prev = force && base ? undefined : this.manifest(jobId);
    const files = [
      ...((prev?.files ?? []).filter((f) => !result.units.some((u) => u.id === f.unit_id && u.image !== f.name)) ?? []),
      ...result.units.filter((u) => u.image && u.method.startsWith("viewer")).map((u) => ({ name: u.image!, unit_id: u.id, kind: "page_image" as const })),
    ];
    const manifest: Manifest = {
      job_id: jobId,
      sha256,
      format,
      extractor_version: result.extractor_version,
      config_hash: this.configHash(),
      helper_version: this.helperVersion ?? "unknown",
      created_at: prev?.created_at ?? new Date().toISOString(),
      files,
      unit_status: Object.fromEntries(result.units.map((u) => [u.id, u.status])),
    };
    // 只有自动兜底（只替换失败/缺失页）才写回原文件缓存；force 的全量截图结果单独存放，不覆盖文字层结果
    const key = !force && base && result.extractor_version === base.extractor_version ? this.cacheKey(sha256, format) : `${sha256}:${VIEWER_VERSION}:${this.configHash()}`;
    this.store.tx(() => {
      this.store.db
        .prepare("INSERT INTO jobs(job_id, kind, attachment_key, sha256, manifest_json, created_at) VALUES (?, 'extract', NULL, ?, ?, ?) ON CONFLICT(job_id) DO UPDATE SET manifest_json = excluded.manifest_json")
        .run(jobId, sha256, JSON.stringify(manifest), Date.now());
      this.store.db
        .prepare(
          `INSERT INTO extractions(cache_key, sha256, extractor_version, config_hash, job_id, result_json, completeness, created_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET job_id=excluded.job_id, result_json=excluded.result_json, completeness=excluded.completeness, last_used_at=excluded.last_used_at`,
        )
        .run(key, sha256, result.extractor_version, this.configHash(), jobId, JSON.stringify(result), result.completeness, Date.now(), Date.now());
    });
    return { result, job_id: jobId, cache_hit: false, elapsed_ms: Date.now() - t0 };
  }

  jobDir(jobId: string): string {
    return path.join(this.store.dataDir, "jobs", jobId);
  }

  private async extractImage(ctx: ExtractContext, format: string): Promise<ExtractionResult> {
    const target = path.join(ctx.jobDir, `image-00001.${format === "jpeg" ? "jpg" : format}`);
    await copyFile(ctx.file, target);
    const [r] = await ctx.helper.ocr([target]);
    const units: ExtractionResult["units"] = [];
    if (!r || !r.ok) {
      units.push({ id: "p1", kind: "page", page: 1, status: "failed", text: "", method: "vision-ocr", error: r?.error ?? "OCR 失败", image: path.basename(target) });
    } else {
      const t = ocrResultToText(r, ctx.reviewThreshold);
      units.push({
        id: "p1",
        kind: "page",
        page: 1,
        status: t.text ? "ocr" : "blank",
        text: t.text,
        method: "vision-ocr",
        image: path.basename(target),
        ...(t.line_count ? { engine_confidence: { mean: t.mean, min: t.min } } : {}),
        ...(t.needs_review.length ? { needs_review: t.needs_review } : {}),
        ...(t.handwriting_suspect ? { handwriting_suspect: true } : {}),
      });
    }
    const { completeness, reasons } = summarizeCompleteness(units, 1);
    return {
      format,
      extractor: "vision-ocr",
      extractor_version: IMAGE_EXTRACTOR_VERSION,
      sha256: ctx.sha256,
      expected_pages: 1,
      units,
      completeness,
      completeness_reasons: reasons,
      visual_verified: false,
      warnings: [],
    };
  }
}
