// 提取与缓存验收：文字层优先、扫描页 OCR、混合 PDF 逐页、长 OFD 后部页、空白页与失败页区分、表格行列、缓存命中与失效、旧文件不混入。
import { copyFileSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultConfig, type Config } from "../../src/core/config.js";
import { Helper } from "../../src/core/helper.js";
import { searchUnits, readSlice, indexView } from "../../src/core/output.js";
import { ExtractionService } from "../../src/extract/service.js";
import { Store } from "../../src/store/db.js";
import { FIXTURE_DIR, buildOfd } from "../fixtures/build.js";

let dir: string;
let config: Config;
let store: Store;
let svc: ExtractionService;

async function ingestFixture(name: string) {
  const tmp = path.join(dir, `in-${Math.random()}.tmp`);
  copyFileSync(path.join(FIXTURE_DIR, name), tmp);
  return svc.ingest(tmp);
}

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "oa-extract-"));
  config = defaultConfig();
  config.data_dir = dir;
  store = new Store(dir);
  svc = new ExtractionService(store, config, new Helper(config.ocr.helper_path, config.ocr.languages, true));
});

afterAll(() => store.close());

describe("PDF", () => {
  it("文字层 PDF 直接提取，不做 OCR", async () => {
    const b = await ingestFixture("text.pdf");
    const r = (await svc.extract(b.sha256)).result;
    expect(r.completeness).toBe("complete");
    expect(r.units.map((u) => u.status)).toEqual(["text_layer", "text_layer", "text_layer"]);
    expect(r.units[0]!.text).toContain("物业服务中心");
  });

  it("扫描 PDF 用离线 OCR", async () => {
    const b = await ingestFixture("scan.pdf");
    const r = (await svc.extract(b.sha256)).result;
    expect(r.units.map((u) => u.status)).toEqual(["ocr", "ocr"]);
    expect(r.units[1]!.text.replace(/\s/g, "")).toContain("房管所");
    expect(r.units[0]!.engine_confidence).toBeDefined();
    expect(r.completeness).toBe("complete");
  });

  it("混合 PDF 逐页选择方法，空白页单独标记", async () => {
    const b = await ingestFixture("mixed.pdf");
    const r = (await svc.extract(b.sha256)).result;
    expect(r.units.map((u) => u.status)).toEqual(["text_layer", "ocr", "blank"]);
    expect(r.completeness).toBe("complete");
  });
});

describe("OFD", () => {
  it("按 Document.xml 页序组织，长文后部页可读，跨对象分字合并", async () => {
    const b = await ingestFixture("long.ofd");
    const r = (await svc.extract(b.sha256)).result;
    expect(r.expected_pages).toBe(140);
    expect(r.units).toHaveLength(140);
    expect(r.completeness).toBe("complete");
    expect(r.units[1]!.text.split("\n")[0]).toBe("第2页标题");
    expect(r.units[136]!.text).toContain("市住建局（物业服务中心）");
    const s = searchUnits(r.units, ["物业服务中心"], 20, 10);
    expect(s.hits[0]!.page).toBe(137);
  });

  it("缺页报告 partial 并指出缺失页", async () => {
    const b = await ingestFixture("missing.ofd");
    const r = (await svc.extract(b.sha256)).result;
    expect(r.completeness).toBe("partial");
    expect(r.units[2]!.status).toBe("missing");
    expect(r.completeness_reasons.join("")).toContain("p3");
  });

  it("纯图像页提取图像本地 OCR", async () => {
    const b = await ingestFixture("image.ofd");
    const r = (await svc.extract(b.sha256)).result;
    expect(r.units[1]!.status).toBe("ocr");
    expect(r.units[1]!.text.replace(/\s/g, "")).toContain("房管所负责公房安全巡查");
    expect(r.units[1]!.image).toBeTruthy();
  });

  it("表格线重建行列，合并单元格标记 〃 并要求复核", async () => {
    const b = await ingestFixture("table.ofd");
    const r = (await svc.extract(b.sha256)).result;
    const t = r.units[1]!.text;
    expect(t).toContain("R1: 序号 | 任务 | 责任单位");
    expect(t).toMatch(/R2\.1: 一 \| 物业小区消防通道专项整治 \| 物业服务中心/);
    expect(t).toMatch(/R2\.2: 〃 \| 农村危房改造 \| 村镇办/);
    expect(r.units[1]!.needs_review?.length).toBeGreaterThan(0);
  });
});

describe("DOCX / XLSX", () => {
  it("DOCX 保留段落与表格结构，不编造页码", async () => {
    const b = await ingestFixture("plan.docx");
    const r = (await svc.extract(b.sha256)).result;
    expect(r.expected_pages).toBeNull();
    const table = r.units.find((u) => u.kind === "table")!;
    expect(table.text).toContain("R2: 一 | 消防通道整治 | 物业服务中心");
    expect(table.text).toContain("R3: 〃 | 危房排查 | 村镇办");
    expect(r.units.every((u) => u.page === undefined)).toBe(true);
  });

  it("XLSX 保留表头与行列，公式无缓存值明确标注", async () => {
    const b = await ingestFixture("tasks.xlsx");
    const r = (await svc.extract(b.sha256)).result;
    const t = r.units[0]!.text;
    expect(t).toContain("R1: 序号 | 单位 | 任务 | 完成率");
    expect(t).toContain("R2: 1 | 物业服务中心 | 小区巡查 | 0.8");
    expect(t).toContain("R4: 合计 | ← | ← | （公式未计算）");
    expect(r.warnings.join("")).toContain("公式");
  });
});

describe("缓存与 manifest", () => {
  it("同一文件第二次命中缓存；提取配置变化后失效", async () => {
    const b = await ingestFixture("scan.pdf");
    const first = await svc.extract(b.sha256);
    const second = await svc.extract(b.sha256);
    expect(second.cache_hit).toBe(true);
    expect(second.job_id).toBe(first.job_id);
    const changed = { ...config, ocr: { ...config.ocr, review_confidence_threshold: 0.42 } };
    const svc2 = new ExtractionService(store, changed, new Helper(config.ocr.helper_path, config.ocr.languages, true));
    const third = await svc2.extract(b.sha256);
    expect(third.cache_hit).toBe(false);
  });

  it("内容不同即哈希不同，不会复用旧结果", async () => {
    const tmpA = path.join(dir, "a.ofd");
    const tmpB = path.join(dir, "b.ofd");
    writeFileSync(tmpA, buildOfd({ pages: 2, keywordPage: 1, keyword: "房管所" }));
    writeFileSync(tmpB, buildOfd({ pages: 2, keywordPage: 1, keyword: "村镇办" }));
    const a = await svc.ingest(tmpA);
    const b = await svc.ingest(tmpB);
    expect(a.sha256).not.toBe(b.sha256);
    expect((await svc.extract(b.sha256)).result.units[0]!.text).toContain("村镇办");
  });

  it("job 目录残留同名历史 PNG 时，结果只引用 manifest 中本次生成的文件", async () => {
    const b = await ingestFixture("scan.pdf");
    const r = await svc.extract(b.sha256, { force: true });
    const jobDir = svc.jobDir(r.job_id);
    // 模拟历史残留：放入一张不属于本次 job 的同前缀 PNG
    writeFileSync(path.join(jobDir, "page-00099.png"), Buffer.from("stale"));
    const m = svc.manifest(r.job_id)!;
    expect(m.files.map((f) => f.name).sort()).toEqual(["page-00001.png", "page-00002.png"]);
    expect(svc.manifestFile(r.job_id, "p99")).toBeUndefined();
    expect(readdirSync(jobDir)).toContain("page-00099.png");
  });

  it("页图被删除后缓存视为不完整并重新提取", async () => {
    const b = await ingestFixture("scan.pdf");
    const r = await svc.extract(b.sha256);
    const img = svc.manifestFile(r.job_id, "p1")!;
    expect(existsSync(img)).toBe(true);
    (await import("node:fs")).rmSync(img);
    const again = await svc.extract(b.sha256);
    expect(again.cache_hit).toBe(false);
  });

  it("HTML 登录页伪装成附件被拒绝；空文件被拒绝", async () => {
    const html = path.join(dir, "fake.pdf");
    writeFileSync(html, "<!DOCTYPE html><html><body><form><input type=password></form></body></html>");
    await expect(svc.ingest(html)).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });
    const empty = path.join(dir, "empty.pdf");
    writeFileSync(empty, "");
    await expect(svc.ingest(empty)).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });
  });

  it("OCR 对不存在的文件报错而不是返回空文字", async () => {
    const h = new Helper(config.ocr.helper_path, config.ocr.languages, true);
    const [r] = await h.ocr([path.join(dir, "nope.png")]);
    expect(r!.ok).toBe(false);
    expect(r!.error).toBeTruthy();
  });
});

describe("输出预算", () => {
  it("长文默认目录，分页游标续读不丢字", async () => {
    const b = await ingestFixture("long.ofd");
    const r = (await svc.extract(b.sha256)).result;
    const idx = indexView(r, 3000);
    expect(idx.mode).toBe("index");
    expect(idx.chars_returned).toBeLessThanOrEqual(3000);
    // 目录也可续读，直到覆盖全部单元
    const seen = [...idx.units_returned];
    let ic = idx.next_cursor;
    while (ic) {
      const more = indexView(r, 3000, ic);
      seen.push(...more.units_returned);
      ic = more.next_cursor;
    }
    expect(seen).toEqual(r.units.map((u) => u.id));
    let cursor: string | undefined;
    let all = "";
    let guard = 0;
    do {
      const s = readSlice(r.units, "sig", 2000, cursor);
      expect(s.chars_returned).toBeLessThanOrEqual(2100);
      all += s.text;
      cursor = s.next_cursor ?? undefined;
    } while (cursor && ++guard < 500);
    for (const u of r.units) expect(all).toContain(u.text.split("\n")[0]!);
  });
});
