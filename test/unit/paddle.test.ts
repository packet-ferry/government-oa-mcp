// 手写判定与 PaddleOCR 复识别路由：假进程测路由/合并/异常，真进程（已部署时）测离线识别。
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultConfig, PROJECT_ROOT, type Config } from "../../src/core/config.js";
import { Helper } from "../../src/core/helper.js";
import { PaddleWorker } from "../../src/core/paddle.js";
import { ocrResultToText } from "../../src/extract/ocrtext.js";
import { ExtractionService } from "../../src/extract/service.js";
import { Store } from "../../src/store/db.js";
import { FIXTURE_DIR } from "../fixtures/build.js";

const FAKE = path.join(PROJECT_ROOT, "test", "fixtures", "fake_paddle.py");
const SYS_PY = ["/usr/bin/python3", "/opt/homebrew/bin/python3"].find((p) => existsSync(p))!;

function setup(paddle: Partial<Config["ocr"]["paddle"]>, mode = "ok") {
  process.env.FAKE_PADDLE_MODE = mode;
  const dir = mkdtempSync(path.join(os.tmpdir(), "oa-paddle-"));
  const config = defaultConfig();
  config.data_dir = dir;
  config.ocr.paddle = { ...config.ocr.paddle, python: SYS_PY, script: FAKE, models_dir: dir, request_timeout_ms: 5_000, startup_timeout_ms: 10_000, ...paddle };
  const store = new Store(dir);
  const worker = new PaddleWorker(config.ocr.paddle);
  const svc = new ExtractionService(store, config, new Helper(config.ocr.helper_path, config.ocr.languages, true), worker);
  return { dir, svc, worker, store };
}

async function extractImage(svc: ExtractionService, dir: string, name: string) {
  const tmp = path.join(dir, `in-${Math.random()}`);
  copyFileSync(path.join(FIXTURE_DIR, name), tmp);
  const b = await svc.ingest(tmp);
  return svc.extract(b.sha256);
}

describe("手写判定", () => {
  it("极低置信行与成块未识别墨迹判为疑似手写；条码等密实图形不算", () => {
    const base = { path: "x", ok: true, lines: [{ text: "来文标题", confidence: 1, box: [0, 0, 0.1, 0.02] as [number, number, number, number] }] };
    expect(ocrResultToText({ ...base, uncovered: { uncovered_ratio: 0.01, regions: [{ box: [0.4, 0.5, 0.1, 0.05], ink: 600, density: 0.1 }] } }, 0.5).handwriting_suspect).toBe(true);
    expect(ocrResultToText({ ...base, uncovered: { uncovered_ratio: 0.01, regions: [{ box: [0.6, 0.9, 0.3, 0.05], ink: 4250, density: 0.57 }] } }, 0.5).handwriting_suspect).toBe(false);
    expect(ocrResultToText({ ...base, lines: [...base.lines, { text: "问么拟为美久。", confidence: 0.3, box: [0.4, 0.7, 0.3, 0.04] }] }, 0.5).handwriting_suspect).toBe(true);
    expect(ocrResultToText(base, 0.5).handwriting_suspect).toBe(false);
  });
});

describe("PaddleOCR 复识别路由（假进程）", () => {
  it("疑似手写页送复识别：正文替换、方法标注、保留 Vision 原文、提示查看原图", async () => {
    const { dir, svc, worker } = setup({});
    const r = (await extractImage(svc, dir, "handwriting.png")).result;
    const u = r.units[0]!;
    expect(u.handwriting_suspect).toBe(true);
    expect(u.method).toContain("+paddleocr");
    expect(u.text).toContain("领导批示：同意。");
    expect(u.needs_review!.join("")).toContain("get_page_evidence");
    expect(u.needs_review!.join("")).toContain("某某 9/10");
    expect((r.meta as { vision_text: Record<string, string> }).vision_text["p1"]).toContain("来文标题");
    worker.stop();
  });

  it("印刷体页不送复识别", async () => {
    const { dir, svc, worker } = setup({});
    const r = (await extractImage(svc, dir, "scan.png")).result;
    expect(r.units[0]!.method).not.toContain("paddleocr");
    worker.stop();
  });

  it("PaddleOCR 未部署：给出警告，保留 Vision 结果，不报错", async () => {
    const { dir, svc } = setup({ python: "/nonexistent/python" });
    const r = (await extractImage(svc, dir, "handwriting.png")).result;
    expect(r.warnings.join("")).toContain("未用 PaddleOCR 复识别");
    expect(r.units[0]!.method).not.toContain("paddleocr");
  });

  it("进程崩溃或超时：给出警告且不挂起；之后自动重启可用", async () => {
    const { dir, svc, worker } = setup({ request_timeout_ms: 1_500 }, "crash");
    const r1 = (await extractImage(svc, dir, "handwriting.png")).result;
    expect(r1.warnings.join("")).toContain("复识别失败");
    process.env.FAKE_PADDLE_MODE = "slow";
    const t0 = Date.now();
    await expect(worker.ocr([path.join(FIXTURE_DIR, "scan.png")])).rejects.toMatchObject({ code: "EXTRACTION_INCOMPLETE" });
    expect(Date.now() - t0).toBeLessThan(5_000);
    process.env.FAKE_PADDLE_MODE = "ok";
    const res = await worker.ocr([path.join(FIXTURE_DIR, "scan.png"), "/nope.png"]);
    expect(res.map((x) => x.ok)).toEqual([true, false]);
    worker.stop();
  });

  it("关闭：先关输入让进程自行退出（不发信号）；卡死的进程超时后强制结束，关闭不挂住", async () => {
    const { worker } = setup({}, "ok");
    await worker.ocr([path.join(FIXTURE_DIR, "scan.png")]);
    let t0 = Date.now();
    await worker.stop({ grace_ms: 3_000 });
    expect(Date.now() - t0).toBeLessThan(2_000); // 读到 EOF 即退出，未等到 SIGTERM

    process.env.FAKE_PADDLE_MODE = "stubborn";
    await worker.ocr([path.join(FIXTURE_DIR, "scan.png")]);
    t0 = Date.now();
    await worker.stop({ grace_ms: 300 });
    expect(Date.now() - t0).toBeLessThan(2_000); // 忽略 EOF 与 SIGTERM，最终 SIGKILL
    process.env.FAKE_PADDLE_MODE = "ok";
    expect((await worker.ocr([path.join(FIXTURE_DIR, "scan.png")]))[0]!.ok).toBe(true); // 之后可重新启动
    await worker.stop();
  });
});

const REAL = defaultConfig().ocr.paddle;
describe.skipIf(!existsSync(REAL.python) || !existsSync(REAL.models_dir))("PaddleOCR 真实进程（本机已部署时）", () => {
  it("离线加载本地模型并识别印刷样本", async () => {
    const worker = new PaddleWorker({ ...REAL, request_timeout_ms: 120_000 });
    const [r] = await worker.ocr([path.join(FIXTURE_DIR, "scan.png")]);
    // 关闭不能落入 Paddle/glog 的信号处理器（曾导致卡死并被系统记为 Python 崩溃）：读到 EOF 即正常退出
    const t0 = Date.now();
    await worker.stop({ grace_ms: 10_000 });
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(r!.ok).toBe(true);
    expect((r!.lines ?? []).map((l) => l.text).join("").replace(/\s/g, "")).toContain("房管所负责公房安全巡查");
  }, 180_000);
});
