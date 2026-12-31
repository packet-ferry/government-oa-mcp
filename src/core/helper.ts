// oa-helper 调用封装：参数数组 execFile（不经 shell），有界超时，结构化错误。
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OaError } from "./errors.js";

export interface OcrLine {
  text: string;
  confidence: number;
  box: [number, number, number, number]; // 归一化 x,y,w,h，左上角原点
}

export interface OcrImageResult {
  path: string;
  ok: boolean;
  error?: string;
  width?: number;
  height?: number;
  ink_ratio?: number;
  lines?: OcrLine[];
  params?: Record<string, unknown>;
  /** 未被识别文字覆盖的墨迹块（已排除红色线条/印章与长表格线） */
  uncovered?: { uncovered_ratio: number; regions: { box: [number, number, number, number]; ink: number; density: number }[] };
}

export interface PdfTextPage {
  index: number;
  ok: boolean;
  text?: string;
  width?: number;
  height?: number;
}

export interface RenderResult {
  index: number;
  ok: boolean;
  path?: string;
  width?: number;
  height?: number;
  ink_ratio?: number;
  error?: string;
}

interface HelperOutput {
  ok: boolean;
  helper_version?: string;
  error?: { code: string; message: string };
  [k: string]: unknown;
}

const _here = path.dirname(fileURLToPath(import.meta.url));
const LINUX_HELPER_SCRIPT =
  [
    path.resolve(_here, "..", "..", "..", "helper", "linux-helper.py"),
    path.resolve(_here, "..", "..", "helper", "linux-helper.py"),
  ].find((p) => existsSync(p)) ?? path.resolve(_here, "..", "..", "..", "helper", "linux-helper.py");

export class Helper {
  private readonly isDarwin = process.platform === "darwin";
  private ocrFallback?: (paths: string[]) => Promise<OcrImageResult[]>;

  constructor(
    readonly path: string,
    private readonly ocrLanguages: string[],
    private readonly languageCorrection: boolean,
  ) {}

  setOcrFallback(fn: (paths: string[]) => Promise<OcrImageResult[]>): void {
    this.ocrFallback = fn;
  }

  available(): boolean {
    if (!this.isDarwin) {
      return existsSync(LINUX_HELPER_SCRIPT);
    }
    try {
      accessSync(this.path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  private run(args: string[], timeoutMs: number): Promise<{ out: HelperOutput; exitCode: number }> {
    if (!this.available()) {
      return Promise.reject(new OaError("HELPER_UNAVAILABLE", this.isDarwin ? "oa-helper 未编译或不可执行，请运行 npm run build:helper" : "Linux helper 脚本不存在", { path: this.isDarwin ? this.path : LINUX_HELPER_SCRIPT }));
    }
    const cmd = this.isDarwin ? this.path : (process.env.OA_MCP_PYTHON ?? "python3");
    const cmdArgs = this.isDarwin ? args : [LINUX_HELPER_SCRIPT, ...args];
    return new Promise((resolve, reject) => {
      execFile(cmd, cmdArgs, { timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, encoding: "utf8" }, (error, stdout) => {
        const exitCode = error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? Number((error as { code: number }).code) : error ? -1 : 0;
        if (error && (error as { killed?: boolean }).killed) {
          reject(new OaError("EXTRACTION_INCOMPLETE", "oa-helper 超时", { args0: args[0], timeout_ms: timeoutMs }));
          return;
        }
        let out: HelperOutput;
        try {
          out = JSON.parse(stdout.trim().split("\n").pop() ?? "") as HelperOutput;
        } catch {
          reject(new OaError("INTERNAL", "oa-helper 输出无法解析", { args0: args[0], exit: exitCode }));
          return;
        }
        resolve({ out, exitCode });
      });
    });
  }

  async version(): Promise<string> {
    const { out } = await this.run(["version"], 10_000);
    return String(out.helper_version ?? "unknown");
  }

  /** 识别多张图片；单张失败不会变成空文字，而是 ok:false 并带错误。 */
  async ocr(paths: string[], timeoutMs = 120_000): Promise<OcrImageResult[]> {
    if (paths.length === 0) return [];
    if (!this.isDarwin && this.ocrFallback) {
      return this.ocrFallback(paths);
    }
    const { out } = await this.run(
      ["ocr", "--lang", this.ocrLanguages.join(","), "--correction", this.languageCorrection ? "1" : "0", ...paths],
      timeoutMs,
    );
    const results = out.results as OcrImageResult[] | undefined;
    if (!results) throw new OaError("INTERNAL", "OCR 返回缺少 results", { error: out.error });
    return results;
  }

  async pdfText(file: string, timeoutMs = 120_000): Promise<{ page_count: number; pages: PdfTextPage[] }> {
    const { out } = await this.run(["pdf-text", file], timeoutMs);
    if (!out.ok) throw new OaError("ATTACHMENT_UNREADABLE", `PDF 无法读取：${out.error?.code ?? "unknown"}`, { reason: out.error?.message });
    return { page_count: Number(out.page_count), pages: out.pages as PdfTextPage[] };
  }

  async pdfRender(file: string, outDir: string, pages: number[], dpi = 200, timeoutMs = 300_000): Promise<RenderResult[]> {
    const { out } = await this.run(["pdf-render", file, outDir, "--pages", pages.join(","), "--dpi", String(dpi)], timeoutMs);
    const results = out.results as RenderResult[] | undefined;
    if (!results) throw new OaError("ATTACHMENT_UNREADABLE", `PDF 渲染失败：${out.error?.code ?? "unknown"}`);
    return results;
  }

  async imageCrop(input: string, output: string, maxEdge: number, box?: [number, number, number, number]): Promise<{ width: number; height: number }> {
    const args = ["image-crop", input, output, "--max-edge", String(maxEdge)];
    if (box) args.push("--box", box.join(","));
    const { out } = await this.run(args, 60_000);
    if (!out.ok) throw new OaError("INTERNAL", "图片处理失败", { reason: out.error?.message });
    return { width: Number(out.width), height: Number(out.height) };
  }

  /** Touch ID / 登录密码确认。返回 true 仅当系统认证成功。 */
  async confirm(reason: string, timeoutMs = 180_000): Promise<{ ok: boolean; method?: string; code?: string; message?: string }> {
    if (!this.isDarwin) {
      return { ok: false, code: "UNSUPPORTED", message: "Linux 环境不支持 Touch ID，请将 submission.confirm_method 设为 trusted-web" };
    }
    const { out } = await this.run(["confirm", "--reason", reason], timeoutMs);
    return out.ok ? { ok: true, method: String(out.method ?? "unknown") } : { ok: false, code: out.error?.code, message: out.error?.message };
  }

  /** Touch ID 状态（不弹窗）：available=false 时系统只会提供密码验证。 */
  async authInfo(): Promise<{ available: boolean; hardware: string; reason: string } | null> {
    if (!this.isDarwin) return null;
    try {
      const { out } = await this.run(["auth-info"], 10_000);
      return (out.touchid as { available: boolean; hardware: string; reason: string }) ?? null;
    } catch {
      return null;
    }
  }
}
