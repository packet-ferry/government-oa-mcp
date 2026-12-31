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

/** 构造最小合法 OLE2/BIFF8 电子表格（支持可选 ETExtData 流与 FILEPASS 加密标记）。 */
function buildSyntheticXls(opts: { wpsEt?: boolean; encrypted?: boolean } = {}): Buffer {
  const rec = (type: number, payload: Buffer): Buffer => {
    const h = Buffer.alloc(4);
    h.writeUInt16LE(type, 0);
    h.writeUInt16LE(payload.length, 2);
    return Buffer.concat([h, payload]);
  };
  const biffStr16 = (s: string, unicode = true): Buffer => {
    const body = unicode ? Buffer.from(s, "utf16le") : Buffer.from(s, "latin1");
    const h = Buffer.alloc(3);
    h.writeUInt16LE(s.length, 0);
    h[2] = unicode ? 1 : 0;
    return Buffer.concat([h, body]);
  };
  const biffStr8 = (s: string, unicode = true): Buffer => {
    const body = unicode ? Buffer.from(s, "utf16le") : Buffer.from(s, "latin1");
    const h = Buffer.alloc(2);
    h[0] = s.length;
    h[1] = unicode ? 1 : 0;
    return Buffer.concat([h, body]);
  };

  // Workbook Globals
  const bofWb = rec(0x0809, Buffer.from([0x00, 0x06, 0x05, 0x00, 0x00, 0x00, 0x00, 0x00]));
  // XF 0: 常规 (numFmt=0); XF 1: 日期 (numFmt=14)
  const xf0 = rec(0x00e0, Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
  const xf1 = rec(0x00e0, Buffer.from([0x00, 0x00, 0x0e, 0x00, 0x00, 0x00]));
  // SST: 5 个字符串，其中第 5 个故意跨 CONTINUE 边界拆分
  const sstHdr = Buffer.alloc(8);
  sstHdr.writeUInt32LE(5, 0);
  sstHdr.writeUInt32LE(5, 4);
  const splitPart1 = Buffer.concat([
    (() => {
      const h = Buffer.alloc(3);
      h.writeUInt16LE(6, 0); // "物业服务" (4) + "中心" (2) = 6
      h[2] = 1;
      return h;
    })(),
    Buffer.from("物业服务", "utf16le"),
  ]);
  const splitCont = Buffer.concat([Buffer.from([1]), Buffer.from("中心", "utf16le")]);
  const sstRec = rec(0x00fc, Buffer.concat([sstHdr, biffStr16("序号"), biffStr16("责任单位"), biffStr16("截止日期"), biffStr16("合计"), splitPart1]));
  const contRec = rec(0x003c, splitCont);

  const sheetName = biffStr8("台账");
  const bsPlaceholder = Buffer.alloc(6 + sheetName.length);
  bsPlaceholder[4] = 0; // visible
  bsPlaceholder[5] = 0; // worksheet
  sheetName.copy(bsPlaceholder, 6);
  const bsRec = rec(0x0085, bsPlaceholder);
  const filepassRec = opts.encrypted ? rec(0x002f, Buffer.from([0x01, 0x00])) : Buffer.alloc(0);
  const eofRec = rec(0x000a, Buffer.alloc(0));

  const globalsBeforeBs = Buffer.concat([bofWb, filepassRec, xf0, xf1]);
  const globalsAfterBs = Buffer.concat([sstRec, contRec, eofRec]);
  const sheetOffset = globalsBeforeBs.length + bsRec.length + globalsAfterBs.length;
  // 回填 BOUNDSHEET 偏移
  bsRec.writeUInt32LE(sheetOffset, 4);

  // Worksheet
  const bofWs = rec(0x0809, Buffer.from([0x00, 0x06, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00]));
  const labelSst = (r: number, c: number, idx: number) => {
    const b = Buffer.alloc(10);
    b.writeUInt16LE(r, 0);
    b.writeUInt16LE(c, 2);
    b.writeUInt16LE(0, 4);
    b.writeUInt32LE(idx, 6);
    return rec(0x00fd, b);
  };
  const rkCell = (r: number, c: number, xf: number, intVal: number) => {
    const b = Buffer.alloc(10);
    b.writeUInt16LE(r, 0);
    b.writeUInt16LE(c, 2);
    b.writeUInt16LE(xf, 4);
    b.writeInt32LE((intVal << 2) | 0x02, 6);
    return rec(0x027e, b);
  };
  // FORMULA 数值缓存值 (12.5)
  const formulaNum = (r: number, c: number, val: number) => {
    const b = Buffer.alloc(20);
    b.writeUInt16LE(r, 0);
    b.writeUInt16LE(c, 2);
    b.writeUInt16LE(0, 4);
    b.writeDoubleLE(val, 6);
    return rec(0x0006, b);
  };
  // MERGECELLS: R3 A3:B3 横向合并
  const mergeBuf = Buffer.alloc(10);
  mergeBuf.writeUInt16LE(1, 0);
  mergeBuf.writeUInt16LE(2, 2);
  mergeBuf.writeUInt16LE(2, 4);
  mergeBuf.writeUInt16LE(0, 6);
  mergeBuf.writeUInt16LE(1, 8);
  const mergeRec = rec(0x00e5, mergeBuf);

  const wsBuf = Buffer.concat([
    bofWs,
    labelSst(0, 0, 0), // R1 C1: 序号
    labelSst(0, 1, 1), // R1 C2: 责任单位
    labelSst(0, 2, 2), // R1 C3: 截止日期
    rkCell(1, 0, 0, 1), // R2 C1: 1
    labelSst(1, 1, 4), // R2 C2: 物业服务中心（跨 CONTINUE）
    rkCell(1, 2, 1, 46386), // R2 C3: 2026-12-30（Excel 1900 序列号）
    labelSst(2, 0, 3), // R3 C1: 合计
    formulaNum(2, 2, 12.5), // R3 C3: 12.5
    mergeRec,
    eofRec,
  ]);

  const wbStream = Buffer.concat([globalsBeforeBs, bsRec, globalsAfterBs, wsBuf]);

  // 打包为标准 512 字节扇区的 CFB/OLE2 容器（Workbook 始终放常规链，避免 mini-stream 复杂性）
  const sectorSize = 512;
  const wbPaddedSize = Math.max(4096, Math.ceil(wbStream.length / sectorSize) * sectorSize);
  const wbSectors = wbPaddedSize / sectorSize;
  const etSectors = opts.wpsEt ? 8 : 0; // 4096 字节
  // Sector 0 = FAT, Sector 1 = Dir, Sector 2..(2+wbSectors-1) = Workbook, 后续可选 ETExtData
  const totalSectors = 2 + wbSectors + etSectors;
  const out = Buffer.alloc((totalSectors + 1) * sectorSize, 0);

  // Header
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(out, 0);
  out.writeUInt16LE(0x003e, 24);
  out.writeUInt16LE(0x0003, 26);
  out.writeUInt16LE(0xfffe, 28);
  out.writeUInt16LE(9, 30); // sectorShift = 9 (512)
  out.writeUInt16LE(6, 32); // miniSectorShift = 6 (64)
  out.writeUInt32LE(1, 44); // numFatSectors
  out.writeInt32LE(1, 48); // firstDirSector
  out.writeUInt32LE(4096, 56); // miniCutoff
  out.writeInt32LE(-2, 60); // firstMiniFatSector
  out.writeInt32LE(-2, 68); // firstDifatSector
  for (let i = 0; i < 109; i++) out.writeInt32LE(i === 0 ? 0 : -1, 76 + i * 4);

  // FAT (sector 0)
  const fatOff = 1 * sectorSize;
  for (let i = 0; i < sectorSize / 4; i++) out.writeInt32LE(-1, fatOff + i * 4);
  out.writeInt32LE(-3, fatOff + 0 * 4); // FATSECT
  out.writeInt32LE(-2, fatOff + 1 * 4); // Dir ENDOFCHAIN
  for (let i = 0; i < wbSectors; i++) out.writeInt32LE(i === wbSectors - 1 ? -2 : 2 + i + 1, fatOff + (2 + i) * 4);
  for (let i = 0; i < etSectors; i++) out.writeInt32LE(i === etSectors - 1 ? -2 : 2 + wbSectors + i + 1, fatOff + (2 + wbSectors + i) * 4);

  // Directory (sector 1)
  const writeDirEntry = (slot: number, name: string, type: number, startSec: number, size: number) => {
    const off = 2 * sectorSize + slot * 128;
    const nameBuf = Buffer.from(name + "\0", "utf16le");
    nameBuf.copy(out, off);
    out.writeUInt16LE(nameBuf.length, off + 64);
    out[off + 66] = type;
    out.writeInt32LE(startSec, off + 116);
    out.writeUInt32LE(size, off + 120);
  };
  writeDirEntry(0, "Root Entry", 5, -2, 0);
  writeDirEntry(1, "Workbook", 2, 2, wbStream.length);
  if (opts.wpsEt) writeDirEntry(2, "ETExtData", 2, 2 + wbSectors, 4096);

  // Workbook payload (sector 2..)
  wbStream.copy(out, 3 * sectorSize);
  return out;
}

describe("XLS / WPS ET (OLE2 BIFF8)", () => {
  it("解析 XLS/ET：支持中文跨 CONTINUE、日期格式、公式缓存值与合并单元格", async () => {
    const tmp = path.join(dir, "sample.et");
    writeFileSync(tmp, buildSyntheticXls({ wpsEt: true }));
    const b = await svc.ingest(tmp);
    expect(b.format).toBe("xls");
    const r = (await svc.extract(b.sha256)).result;
    expect(r.completeness).toBe("complete");
    expect(r.extractor).toBe("xls-biff8");
    expect(r.meta?.is_wps_et).toBe(true);
    const t = r.units[0]!.text;
    expect(t).toContain("[工作表 台账]");
    expect(t).toContain("R1: 序号 | 责任单位 | 截止日期");
    expect(t).toContain("R2: 1 | 物业服务中心 | 2026-12-30");
    expect(t).toContain("R3: 合计 | ← | 12.5");
    expect(r.units[0]!.needs_review?.join("")).toContain("合并单元格");
  });

  it("兼容历史库中记为 ole2 的 XLS/ET：extract 时自动升级为 xls 并离线解析", async () => {
    const tmp = path.join(dir, "legacy.xls");
    writeFileSync(tmp, buildSyntheticXls());
    const b = await svc.ingest(tmp);
    // 模拟历史数据库状态：把 detected_format 改回 ole2
    store.db.prepare("UPDATE blobs SET detected_format = 'ole2' WHERE sha256 = ?").run(b.sha256);
    const r = (await svc.extract(b.sha256, { force: true })).result;
    expect(r.completeness).toBe("complete");
    expect(r.extractor).toBe("xls-biff8");
    expect(svc.blob(b.sha256)?.format).toBe("xls");
  });

  it("加密 XLS 工作簿返回 failed 并给出明确原因", async () => {
    const tmp = path.join(dir, "encrypted.xls");
    writeFileSync(tmp, buildSyntheticXls({ encrypted: true }));
    const b = await svc.ingest(tmp);
    const r = (await svc.extract(b.sha256)).result;
    expect(r.completeness).toBe("failed");
    expect(r.completeness_reasons.join("")).toContain("加密");
  });
});
