// 断网对照：在 sandbox-exec 禁止一切对外网络连接的环境中，完整跑一遍各格式附件的提取。
// 证明附件内容的提取（PDFKit、Vision OCR、OFD/DOCX/XLSX 解析、PaddleOCR 复识别）全部在本机完成，不依赖、也不能访问网络。
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PROJECT_ROOT, defaultConfig } from "../../src/core/config.js";

const PROFILE = "(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote unix-socket))";
const RUNNER = path.join(PROJECT_ROOT, "dist", "test", "offline", "run-extract.js");
const FILES = ["scan.pdf", "mixed.pdf", "long.ofd", "image.ofd", "table.ofd", "plan.docx", "tasks.xlsx", "scan.png", "handwriting.png"];
const paddleReady = existsSync(defaultConfig().ocr.paddle.python) && existsSync(defaultConfig().ocr.paddle.models_dir);

interface Out {
  network: { tcp: string; http: string };
  paddle_available: { ok: boolean };
  results: { file: string; ok: boolean; completeness?: string; methods?: string[]; text?: string; error?: string }[];
}

describe.skipIf(!existsSync("/usr/bin/sandbox-exec"))("断网对照", () => {
  it("禁止联网时各格式提取全部完成，结果与联网时一致", () => {
    const r = spawnSync("/usr/bin/sandbox-exec", ["-p", PROFILE, process.execPath, "--disable-warning=ExperimentalWarning", RUNNER, ...FILES], { encoding: "utf8", timeout: 280_000, maxBuffer: 32 * 1024 * 1024 });
    const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith('{"network"'));
    expect(line, r.stderr?.slice(-2000)).toBeDefined();
    const out = JSON.parse(line!) as Out;
    // 沙盒确实断网：TCP 与 HTTPS 都被系统拒绝
    expect(out.network.tcp).toMatch(/^error:/);
    expect(out.network.http).toMatch(/^error:/);
    const by = (f: string) => out.results.find((x) => x.file === f)!;
    for (const x of out.results) {
      expect(x.ok, `${x.file}: ${x.error}`).toBe(true);
      expect(x.completeness, x.file).toBe("complete");
    }
    expect(by("scan.pdf").methods).toContain("pdfkit-render+vision-ocr");
    expect(by("scan.pdf").text).toContain("房管所负责公房安全巡查");
    expect(by("mixed.pdf").methods).toEqual(expect.arrayContaining(["pdfkit-text", "pdfkit-render+vision-ocr"]));
    expect(by("long.ofd").text).toContain("第137页标题");
    expect(by("image.ofd").methods).toContain("ofd-image-ocr");
    expect(by("table.ofd").methods).toContain("ofd-xml+table-lines");
    expect(by("plan.docx").methods).toEqual(["docx-xml"]);
    expect(by("tasks.xlsx").methods).toEqual(["xlsx-xml"]);
    expect(by("scan.png").methods).toEqual(["vision-ocr"]);
    if (paddleReady) {
      expect(out.paddle_available.ok).toBe(true);
      expect(by("handwriting.png").methods).toEqual(["vision-ocr+paddleocr"]);
      expect(by("handwriting.png").text).toContain("文件处理专用单");
    }
  }, 300_000);
});
