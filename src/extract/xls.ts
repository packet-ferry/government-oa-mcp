// 旧版 XLS 与 WPS ET（OLE2 / BIFF8）：纯离线解析工作表、行列、合并单元格与日期/数值格式；
// 公式只取缓存值，不执行宏、不计算公式。
import path from "node:path";
import { open, readFile } from "node:fs/promises";
import { OaError } from "../core/errors.js";
import type { ExtractContext } from "./ofd.js";
import { summarizeCompleteness, type ExtractionResult, type Unit } from "./types.js";
import { numToCol } from "./xlsx.js";

export const XLS_EXTRACTOR_VERSION = "xls-biff8/1.0.0";
const ROWS_PER_UNIT = 40;
const MAX_SHEETS = 200;
const MAX_CELLS = 500_000;
const MAX_MERGE_ROWS = 5000;
const MAX_MERGE_COLS = 200;

const OLE2_MAGIC_HI = 0xd0cf11e0;
const OLE2_MAGIC_LO = 0xa1b11ae1;

interface DirEntry {
  name: string;
  type: number;
  startSector: number;
  size: number;
}

interface CfbFile {
  buf: Buffer;
  sectorSize: number;
  miniSectorSize: number;
  miniCutoff: number;
  fat: number[];
  miniFat: number[];
  rootEntry: DirEntry | null;
  entries: DirEntry[];
}

function parseCfb(buf: Buffer): CfbFile {
  if (buf.length < 512 || buf.readUInt32BE(0) !== OLE2_MAGIC_HI || buf.readUInt32BE(4) !== OLE2_MAGIC_LO) {
    throw new OaError("ATTACHMENT_UNREADABLE", "不是有效的 OLE2 复合文档");
  }
  const sectorShift = buf.readUInt16LE(30);
  if (sectorShift !== 9 && sectorShift !== 12) {
    throw new OaError("ATTACHMENT_UNREADABLE", `不支持的 OLE2 扇区大小指数：${sectorShift}`);
  }
  const sectorSize = 1 << sectorShift;
  const miniSectorShift = buf.readUInt16LE(32);
  const miniSectorSize = miniSectorShift >= 4 && miniSectorShift <= 10 ? 1 << miniSectorShift : 64;
  const firstDirSector = buf.readInt32LE(48);
  const miniCutoff = buf.readUInt32LE(56) || 4096;
  const firstMiniFatSector = buf.readInt32LE(60);
  const firstDifatSector = buf.readInt32LE(68);
  const numDifatSectors = buf.readUInt32LE(72);

  const maxSectors = Math.ceil(buf.length / sectorSize) + 4;
  const fatSectorIds: number[] = [];
  for (let i = 0; i < 109; i++) {
    const s = buf.readInt32LE(76 + i * 4);
    if (s >= 0) fatSectorIds.push(s);
  }
  let difatSec = firstDifatSector;
  let difatGuard = 0;
  const difatPerSec = sectorSize / 4 - 1;
  while (difatSec >= 0 && difatGuard++ < Math.min(numDifatSectors + 2, 1024)) {
    const off = (difatSec + 1) * sectorSize;
    if (off + sectorSize > buf.length) break;
    for (let i = 0; i < difatPerSec; i++) {
      const s = buf.readInt32LE(off + i * 4);
      if (s >= 0) fatSectorIds.push(s);
    }
    difatSec = buf.readInt32LE(off + difatPerSec * 4);
  }

  const fat: number[] = [];
  for (const s of fatSectorIds) {
    const off = (s + 1) * sectorSize;
    if (off + sectorSize > buf.length) break;
    for (let i = 0; i < sectorSize / 4; i++) fat.push(buf.readInt32LE(off + i * 4));
  }

  const readChain = (start: number, expectedSize?: number): Buffer => {
    const chunks: Buffer[] = [];
    let sec = start;
    let total = 0;
    let guard = 0;
    while (sec >= 0 && guard++ < maxSectors) {
      const off = (sec + 1) * sectorSize;
      if (off >= buf.length) break;
      const slice = buf.subarray(off, Math.min(off + sectorSize, buf.length));
      chunks.push(slice);
      total += slice.length;
      if (expectedSize !== undefined && total >= expectedSize) break;
      sec = fat[sec] ?? -2;
    }
    const joined = Buffer.concat(chunks);
    return expectedSize !== undefined ? joined.subarray(0, expectedSize) : joined;
  };

  const dirBuf = readChain(firstDirSector);
  const entries: DirEntry[] = [];
  let rootEntry: DirEntry | null = null;
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const type = dirBuf[off + 66]!;
    const nameLen = dirBuf.readUInt16LE(off + 64);
    if (type === 0 || nameLen < 2 || nameLen > 64) continue;
    const name = dirBuf.subarray(off, off + nameLen - 2).toString("utf16le");
    const startSector = dirBuf.readInt32LE(off + 116);
    const sizeLo = dirBuf.readUInt32LE(off + 120);
    const sizeHi = sectorSize === 4096 ? dirBuf.readUInt32LE(off + 124) : 0;
    const size = sizeHi * 0x100000000 + sizeLo;
    const entry: DirEntry = { name, type, startSector, size };
    entries.push(entry);
    if (type === 5 && !rootEntry) rootEntry = entry;
  }

  const miniFat: number[] = [];
  if (firstMiniFatSector >= 0) {
    const mfBuf = readChain(firstMiniFatSector);
    for (let i = 0; i + 4 <= mfBuf.length; i += 4) miniFat.push(mfBuf.readInt32LE(i));
  }

  return { buf, sectorSize, miniSectorSize, miniCutoff, fat, miniFat, rootEntry, entries };
}

function readCfbStream(cfb: CfbFile, entry: DirEntry, maxBytes: number): Buffer {
  if (entry.size > maxBytes) {
    throw new OaError("LIMIT_EXCEEDED", `工作簿流大小超过上限（${entry.size} 字节）`, { size: entry.size });
  }
  const { buf, sectorSize, miniSectorSize, miniCutoff, fat, miniFat, rootEntry } = cfb;
  const maxSectors = Math.ceil(buf.length / sectorSize) + 4;

  const readRegularChain = (start: number, expectedSize: number): Buffer => {
    const chunks: Buffer[] = [];
    let sec = start;
    let total = 0;
    let guard = 0;
    while (sec >= 0 && guard++ < maxSectors) {
      const off = (sec + 1) * sectorSize;
      if (off >= buf.length) break;
      const slice = buf.subarray(off, Math.min(off + sectorSize, buf.length));
      chunks.push(slice);
      total += slice.length;
      if (total >= expectedSize) break;
      sec = fat[sec] ?? -2;
    }
    return Buffer.concat(chunks).subarray(0, expectedSize);
  };

  if (entry.size < miniCutoff && entry.type === 2 && rootEntry && rootEntry.startSector >= 0 && miniFat.length > 0) {
    const miniStream = readRegularChain(rootEntry.startSector, rootEntry.size);
    const chunks: Buffer[] = [];
    let sec = entry.startSector;
    let total = 0;
    let guard = 0;
    const maxMini = Math.ceil(miniStream.length / miniSectorSize) + 4;
    while (sec >= 0 && guard++ < maxMini) {
      const off = sec * miniSectorSize;
      if (off >= miniStream.length) break;
      const slice = miniStream.subarray(off, Math.min(off + miniSectorSize, miniStream.length));
      chunks.push(slice);
      total += slice.length;
      if (total >= entry.size) break;
      sec = miniFat[sec] ?? -2;
    }
    return Buffer.concat(chunks).subarray(0, entry.size);
  }

  return readRegularChain(entry.startSector, entry.size);
}

/** 快速判断 OLE2 文件是否为电子表格（含 Workbook 或 Book 流，适用于 .xls 与 WPS .et）。 */
export async function isOle2Spreadsheet(filePath: string): Promise<boolean> {
  try {
    const fh = await open(filePath, "r");
    let head: Buffer;
    try {
      head = Buffer.alloc(8);
      const { bytesRead } = await fh.read(head, 0, 8, 0);
      if (bytesRead < 8 || head.readUInt32BE(0) !== OLE2_MAGIC_HI || head.readUInt32BE(4) !== OLE2_MAGIC_LO) return false;
    } finally {
      await fh.close();
    }
    const buf = await readFile(filePath);
    const cfb = parseCfb(buf);
    return cfb.entries.some((e) => e.type === 2 && (e.name.toLowerCase() === "workbook" || e.name.toLowerCase() === "book"));
  } catch {
    return false;
  }
}

// ---- BIFF8 工具函数 ----

interface BiffRecord {
  type: number;
  offset: number;
  data: Buffer;
}

function readRecords(stream: Buffer, startOffset = 0): BiffRecord[] {
  const out: BiffRecord[] = [];
  let pos = startOffset;
  while (pos + 4 <= stream.length) {
    const type = stream.readUInt16LE(pos);
    const len = stream.readUInt16LE(pos + 2);
    const dataStart = pos + 4;
    if (dataStart + len > stream.length) break;
    out.push({ type, offset: pos, data: stream.subarray(dataStart, dataStart + len) });
    pos = dataStart + len;
  }
  return out;
}

/** 读取 BIFF8 字符串（支持 8 位或 16 位字符长度；用于 BOUNDSHEET、FORMAT、LABEL、STRING）。 */
function readBiff8String(buf: Buffer, offset: number, lenBytes: 1 | 2 = 2): { text: string; nextOffset: number } {
  if (offset + lenBytes >= buf.length) return { text: "", nextOffset: buf.length };
  const cch = lenBytes === 1 ? buf[offset]! : buf.readUInt16LE(offset);
  let pos = offset + lenBytes;
  if (pos >= buf.length) return { text: "", nextOffset: buf.length };
  const flags = buf[pos++]!;
  const isUnicode = (flags & 0x01) !== 0;
  const hasExt = (flags & 0x04) !== 0;
  const hasRich = (flags & 0x08) !== 0;
  let cRun = 0;
  let cbExt = 0;
  if (hasRich && pos + 2 <= buf.length) {
    cRun = buf.readUInt16LE(pos);
    pos += 2;
  }
  if (hasExt && pos + 4 <= buf.length) {
    cbExt = buf.readUInt32LE(pos);
    pos += 4;
  }
  const byteLen = isUnicode ? cch * 2 : cch;
  const end = Math.min(pos + byteLen, buf.length);
  const text = isUnicode ? buf.subarray(pos, end).toString("utf16le") : buf.subarray(pos, end).toString("latin1");
  pos = end + cRun * 4 + cbExt;
  return { text, nextOffset: pos };
}

/**
 * 解析 SST + 后续 CONTINUE 记录。
 * BIFF8 规范：字符串正文跨 CONTINUE 边界时，新 CONTINUE 的首字节是 1 字节压缩标志（0=latin1, 1=utf16le）；
 * 富文本格式运行表与扩展拼音数据跨 CONTINUE 边界时，不含该标志字节。
 */
function parseSst(chunks: Buffer[]): string[] {
  if (chunks.length === 0 || chunks[0]!.length < 8) return [];
  const uniqueCount = chunks[0]!.readUInt32LE(4);
  const strings: string[] = [];
  let ci = 0;
  let pos = 8;

  const ensureChunk = (): boolean => {
    while (ci < chunks.length && pos >= chunks[ci]!.length) {
      ci++;
      pos = 0;
    }
    return ci < chunks.length;
  };

  const readBytesRaw = (n: number): Buffer => {
    const out = Buffer.alloc(n);
    let written = 0;
    while (written < n && ensureChunk()) {
      const cur = chunks[ci]!;
      const take = Math.min(n - written, cur.length - pos);
      cur.copy(out, written, pos, pos + take);
      pos += take;
      written += take;
    }
    return out;
  };

  const skipRaw = (n: number): void => {
    let left = n;
    while (left > 0 && ensureChunk()) {
      const cur = chunks[ci]!;
      const take = Math.min(left, cur.length - pos);
      pos += take;
      left -= take;
    }
  };

  for (let i = 0; i < uniqueCount && strings.length < MAX_CELLS; i++) {
    if (!ensureChunk()) break;
    const hdr = readBytesRaw(3);
    if (hdr.length < 3) break;
    const cch = hdr.readUInt16LE(0);
    const flags = hdr[2]!;
    let isUnicode = (flags & 0x01) !== 0;
    const hasExt = (flags & 0x04) !== 0;
    const hasRich = (flags & 0x08) !== 0;
    const cRun = hasRich ? readBytesRaw(2).readUInt16LE(0) : 0;
    const cbExt = hasExt ? readBytesRaw(4).readUInt32LE(0) : 0;

    let charsLeft = cch;
    let text = "";
    while (charsLeft > 0) {
      if (!ensureChunk()) break;
      const cur = chunks[ci]!;
      const availBytes = cur.length - pos;
      const charSize = isUnicode ? 2 : 1;
      const takeChars = Math.min(charsLeft, Math.floor(availBytes / charSize));
      if (takeChars > 0) {
        const byteLen = takeChars * charSize;
        text += isUnicode ? cur.subarray(pos, pos + byteLen).toString("utf16le") : cur.subarray(pos, pos + byteLen).toString("latin1");
        pos += byteLen;
        charsLeft -= takeChars;
      }
      if (charsLeft > 0) {
        // 跨 CONTINUE 边界：跳到下一个块并读取 1 字节新编码标志
        ci++;
        pos = 0;
        if (ci >= chunks.length || chunks[ci]!.length === 0) break;
        const contFlags = chunks[ci]![pos++]!;
        isUnicode = (contFlags & 0x01) !== 0;
      }
    }

    if (cRun > 0) skipRaw(cRun * 4);
    if (cbExt > 0) skipRaw(cbExt);
    strings.push(text);
  }
  return strings;
}

function decodeRk(rk: number): number {
  const isDiv100 = (rk & 0x01) !== 0;
  const isInt = (rk & 0x02) !== 0;
  let val: number;
  if (isInt) {
    val = rk >> 2;
  } else {
    const buf = Buffer.alloc(8);
    buf.writeUInt32LE(0, 0);
    buf.writeUInt32LE((rk & 0xfffffffc) >>> 0, 4);
    val = buf.readDoubleLE(0);
  }
  return isDiv100 ? val / 100 : val;
}

const ERR_CODES: Record<number, string> = {
  0x00: "#NULL!",
  0x07: "#DIV/0!",
  0x0f: "#VALUE!",
  0x17: "#REF!",
  0x1d: "#NAME?",
  0x24: "#NUM!",
  0x2a: "#N/A",
};

function isDateNumFmt(numFmtId: number, customFormats: Map<number, string>): boolean {
  // Excel 内置日期/时间格式 ID（含中日韩日期格式 27-36, 50-58）
  if ((numFmtId >= 14 && numFmtId <= 22) || (numFmtId >= 27 && numFmtId <= 36) || (numFmtId >= 45 && numFmtId <= 47) || (numFmtId >= 50 && numFmtId <= 58)) {
    return true;
  }
  const fmt = customFormats.get(numFmtId);
  if (!fmt) return false;
  // 去掉双引号文本、转义字符和方括号条件/颜色标记后再判断日期占位符
  const cleaned = fmt
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "")
    .toLowerCase();
  if (/[#0?%]/.test(cleaned) && !/[ymd年月日]/.test(cleaned)) return false;
  return /(?:y{2,4}|m{1,4}|d{1,4}|h{1,2}:|年|月|日)/.test(cleaned);
}

function formatExcelDate(serial: number, date1904: boolean): string {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return formatNumber(serial);
  const days = Math.floor(serial);
  const frac = serial - days;
  let utcMs: number;
  if (date1904) {
    utcMs = Date.UTC(1904, 0, 1) + days * 86_400_000;
  } else {
    // Excel 1900 闰年兼容：serial 60 对应虚构的 1900-02-29，>=60 减 1 天
    const adj = days >= 60 ? days - 1 : days;
    utcMs = Date.UTC(1899, 11, 31) + adj * 86_400_000;
  }
  const d = new Date(utcMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const datePart = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  if (frac > 1e-6) {
    const totalSec = Math.round(frac * 86400);
    const hh = Math.floor(totalSec / 3600) % 24;
    const mm = Math.floor((totalSec % 3600) / 60);
    return `${datePart} ${pad(hh)}:${pad(mm)}`;
  }
  return datePart;
}

function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return "";
  if (Object.is(n, -0)) return "0";
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toPrecision(12)));
}

interface BoundSheet {
  name: string;
  offset: number;
  state: "visible" | "hidden" | "veryHidden";
  sheetType: number;
}

export async function extractXls(ctx: ExtractContext): Promise<ExtractionResult> {
  const buf = await readFile(ctx.file);
  const cfb = parseCfb(buf);
  const wbEntry =
    cfb.entries.find((e) => e.type === 2 && e.name.toLowerCase() === "workbook") ??
    cfb.entries.find((e) => e.type === 2 && e.name.toLowerCase() === "book");
  if (!wbEntry) {
    throw new OaError("ATTACHMENT_UNREADABLE", "OLE2 文件不含 Workbook/Book 电子表格流");
  }
  const stream = readCfbStream(cfb, wbEntry, ctx.limits.max_unzipped_bytes);
  const warnings: string[] = [];

  // 1. 解析 Workbook Globals
  const globalRecords = readRecords(stream, 0);
  const sheets: BoundSheet[] = [];
  const customFormats = new Map<number, string>();
  const xfNumFmtIds: number[] = [];
  let sst: string[] = [];
  let date1904 = false;
  let biffVersion = 0x0600;
  let encrypted = false;

  for (let i = 0; i < globalRecords.length; i++) {
    const rec = globalRecords[i]!;
    if (rec.type === 0x0809 && rec.data.length >= 4) {
      biffVersion = rec.data.readUInt16LE(0);
    } else if (rec.type === 0x002f) {
      encrypted = true;
      break;
    } else if (rec.type === 0x0022 && rec.data.length >= 2) {
      date1904 = rec.data.readUInt16LE(0) === 1;
    } else if (rec.type === 0x041e && rec.data.length >= 5) {
      const idx = rec.data.readUInt16LE(0);
      const { text } = readBiff8String(rec.data, 2, 2);
      customFormats.set(idx, text);
    } else if (rec.type === 0x00e0 && rec.data.length >= 4) {
      xfNumFmtIds.push(rec.data.readUInt16LE(2));
    } else if (rec.type === 0x0085 && rec.data.length >= 8) {
      const offset = rec.data.readUInt32LE(0);
      const visCode = rec.data[4]! & 0x03;
      const state: BoundSheet["state"] = visCode === 1 ? "hidden" : visCode === 2 ? "veryHidden" : "visible";
      const sheetType = rec.data[5]!;
      const { text: name } = readBiff8String(rec.data, 6, 1);
      if (sheets.length < MAX_SHEETS) sheets.push({ name: name || `Sheet${sheets.length + 1}`, offset, state, sheetType });
    } else if (rec.type === 0x00fc) {
      const chunks = [rec.data];
      while (i + 1 < globalRecords.length && globalRecords[i + 1]!.type === 0x003c) {
        chunks.push(globalRecords[++i]!.data);
      }
      sst = parseSst(chunks);
    } else if (rec.type === 0x000a) {
      break;
    }
  }

  if (encrypted) {
    return {
      format: "xls",
      extractor: "xls-biff8",
      extractor_version: XLS_EXTRACTOR_VERSION,
      sha256: ctx.sha256,
      expected_pages: null,
      units: [{ id: "Workbook!", kind: "sheet_rows", status: "failed", text: "", method: "xls-biff8", error: "工作簿已加密" }],
      completeness: "failed",
      completeness_reasons: ["工作簿已加密，无法离线解析"],
      warnings,
      visual_verified: false,
    };
  }
  if (biffVersion !== 0x0600) {
    warnings.push(`工作簿 BIFF 版本为 0x${biffVersion.toString(16)}（非 BIFF8），部分文本编码可能异常`);
  }

  const formatNumericCell = (val: number, xfIdx: number): string => {
    const numFmtId = xfNumFmtIds[xfIdx] ?? 0;
    if (isDateNumFmt(numFmtId, customFormats)) return formatExcelDate(val, date1904);
    return formatNumber(val);
  };

  // 2. 逐工作表解析
  const units: Unit[] = [];
  let totalCells = 0;
  let cellLimitHit = false;

  const worksheets = sheets.filter((s) => s.sheetType === 0x00);
  for (const sheet of worksheets) {
    if (sheet.offset >= stream.length) {
      units.push({ id: `${sheet.name}!`, kind: "sheet_rows", status: "missing", text: "", method: "xls-biff8", error: "工作表偏移越界" });
      continue;
    }
    const grid = new Map<number, Map<number, string>>();
    const merges: { r1: number; r2: number; c1: number; c2: number }[] = [];
    let maxCol = 0;

    const setCell = (r0: number, c0: number, value: string) => {
      if (value === "") return;
      if (totalCells >= MAX_CELLS) {
        cellLimitHit = true;
        return;
      }
      totalCells++;
      const rn = r0 + 1;
      const cn = c0 + 1;
      let rowMap = grid.get(rn);
      if (!rowMap) {
        rowMap = new Map();
        grid.set(rn, rowMap);
      }
      rowMap.set(cn, value.replace(/\r?\n/g, " ⏎ "));
      if (cn > maxCol) maxCol = cn;
    };

    let pos = sheet.offset;
    let bofDepth = 0;
    let pendingFormulaCell: { r: number; c: number } | null = null;

    while (pos + 4 <= stream.length) {
      const type = stream.readUInt16LE(pos);
      const len = stream.readUInt16LE(pos + 2);
      const dataStart = pos + 4;
      if (dataStart + len > stream.length) break;
      const data = stream.subarray(dataStart, dataStart + len);
      pos = dataStart + len;

      if (type === 0x0809) {
        bofDepth++;
        continue;
      }
      if (type === 0x000a) {
        bofDepth--;
        if (bofDepth <= 0) break;
        continue;
      }
      if (bofDepth > 1) continue;

      if (pendingFormulaCell && type === 0x0207) {
        // STRING：紧跟 FORMULA 的字符串缓存值（支持后接 CONTINUE）
        let text = readBiff8String(data, 0, 2).text;
        while (pos + 4 <= stream.length && stream.readUInt16LE(pos) === 0x003c) {
          const cLen = stream.readUInt16LE(pos + 2);
          if (pos + 4 + cLen > stream.length) break;
          const cData = stream.subarray(pos + 4, pos + 4 + cLen);
          pos += 4 + cLen;
          if (cData.length > 1) {
            const contUnicode = (cData[0]! & 0x01) !== 0;
            text += contUnicode ? cData.subarray(1).toString("utf16le") : cData.subarray(1).toString("latin1");
          }
        }
        setCell(pendingFormulaCell.r, pendingFormulaCell.c, text);
        pendingFormulaCell = null;
        continue;
      }
      // SHRFMLA / ARRAY / TABLE 可能插在 FORMULA 和 STRING 之间
      if (pendingFormulaCell && type !== 0x04bc && type !== 0x0221 && type !== 0x0236) {
        pendingFormulaCell = null;
      }

      if (type === 0x00fd && data.length >= 10) {
        // LABELSST
        const r = data.readUInt16LE(0);
        const c = data.readUInt16LE(2);
        const sstIdx = data.readUInt32LE(6);
        setCell(r, c, sst[sstIdx] ?? "");
      } else if ((type === 0x0204 || type === 0x00d6) && data.length >= 8) {
        // LABEL / RSTRING
        const r = data.readUInt16LE(0);
        const c = data.readUInt16LE(2);
        setCell(r, c, readBiff8String(data, 6, 2).text);
      } else if (type === 0x0203 && data.length >= 14) {
        // NUMBER
        const r = data.readUInt16LE(0);
        const c = data.readUInt16LE(2);
        const xf = data.readUInt16LE(4);
        setCell(r, c, formatNumericCell(data.readDoubleLE(6), xf));
      } else if (type === 0x027e && data.length >= 10) {
        // RK
        const r = data.readUInt16LE(0);
        const c = data.readUInt16LE(2);
        const xf = data.readUInt16LE(4);
        setCell(r, c, formatNumericCell(decodeRk(data.readUInt32LE(6)), xf));
      } else if (type === 0x00bd && data.length >= 6) {
        // MULRK
        const r = data.readUInt16LE(0);
        const colFirst = data.readUInt16LE(2);
        const count = Math.floor((data.length - 6) / 6);
        for (let k = 0; k < count; k++) {
          const xf = data.readUInt16LE(4 + k * 6);
          const rk = data.readUInt32LE(6 + k * 6);
          setCell(r, colFirst + k, formatNumericCell(decodeRk(rk), xf));
        }
      } else if (type === 0x0205 && data.length >= 8) {
        // BOOLERR
        const r = data.readUInt16LE(0);
        const c = data.readUInt16LE(2);
        const val = data[6]!;
        const isErr = data[7]! !== 0;
        setCell(r, c, isErr ? (ERR_CODES[val] ?? `#错误:${val}`) : val ? "TRUE" : "FALSE");
      } else if (type === 0x0006 && data.length >= 14) {
        // FORMULA（只取缓存值，不计算）
        const r = data.readUInt16LE(0);
        const c = data.readUInt16LE(2);
        const xf = data.readUInt16LE(4);
        if (data.readUInt16LE(12) === 0xffff) {
          const kind = data[6]!;
          if (kind === 0x00) {
            pendingFormulaCell = { r, c };
          } else if (kind === 0x01) {
            setCell(r, c, data[8]! ? "TRUE" : "FALSE");
          } else if (kind === 0x02) {
            setCell(r, c, ERR_CODES[data[8]!] ?? `#错误:${data[8]!}`);
          }
          // kind === 0x03 为空字符串缓存值，忽略
        } else {
          setCell(r, c, formatNumericCell(data.readDoubleLE(6), xf));
        }
      } else if (type === 0x00e5 && data.length >= 2) {
        // MERGECELLS
        const count = data.readUInt16LE(0);
        for (let k = 0; k < count && 2 + (k + 1) * 8 <= data.length; k++) {
          const off = 2 + k * 8;
          merges.push({
            r1: data.readUInt16LE(off) + 1,
            r2: data.readUInt16LE(off + 2) + 1,
            c1: data.readUInt16LE(off + 4) + 1,
            c2: data.readUInt16LE(off + 6) + 1,
          });
        }
      }
    }

    // 合并单元格标记：左上角保留值，其余横向 ←、纵向 〃
    for (const m of merges) {
      for (let r = m.r1; r <= m.r2 && r - m.r1 < MAX_MERGE_ROWS; r++) {
        for (let c = m.c1; c <= m.c2 && c - m.c1 < MAX_MERGE_COLS; c++) {
          if (r === m.r1 && c === m.c1) continue;
          let rowMap = grid.get(r);
          if (!rowMap) {
            rowMap = new Map();
            grid.set(r, rowMap);
          }
          rowMap.set(c, r === m.r1 ? "←" : "〃");
          if (c > maxCol) maxCol = c;
        }
      }
    }

    const rowNums = [...grid.keys()].sort((a, b) => a - b);
    if (rowNums.length === 0) {
      units.push({ id: `${sheet.name}!`, kind: "sheet_rows", status: "blank", text: "", method: "xls-biff8" });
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
      const lines = [`[工作表 ${sheet.name}${sheet.state !== "visible" ? `（${sheet.state}）` : ""}]`, colHeader];
      if (i > 0) lines.push(`表头 ${fmtRow(headerRow)}`);
      lines.push(...chunk.map(fmtRow));
      const first = chunk[0]!;
      const last = chunk[chunk.length - 1]!;
      units.push({
        id: `${sheet.name}!A${first}:${numToCol(maxCol)}${last}`,
        kind: "sheet_rows",
        status: "structured",
        text: lines.join("\n"),
        method: "xls-biff8",
        table_suspected: true,
        ...(merges.length && i === 0 ? { needs_review: [`工作表含 ${merges.length} 处合并单元格，纵向合并记为 〃，横向合并记为 ←；行尾空列省略`] } : {}),
      });
    }
    if (sheet.state !== "visible") warnings.push(`工作表 ${sheet.name} 为隐藏状态（${sheet.state}）`);
  }

  if (cellLimitHit) warnings.push(`单元格数超过上限 ${MAX_CELLS}，后续单元格已截断`);
  if (cfb.entries.some((e) => e.name.toLowerCase() === "etextenddata" || e.name.toLowerCase() === "etextdata")) {
    // WPS ET 兼容提示：不计为错误，仅作元信息记录
  }
  const extraReasons = cellLimitHit ? [`单元格数超过上限 ${MAX_CELLS}，部分内容未读取`] : [];
  const { completeness, reasons } = summarizeCompleteness(units, null, extraReasons);
  return {
    format: "xls",
    extractor: "xls-biff8",
    extractor_version: XLS_EXTRACTOR_VERSION,
    sha256: ctx.sha256,
    expected_pages: null,
    units,
    completeness,
    completeness_reasons: reasons,
    visual_verified: false,
    warnings,
    meta: {
      sheets: worksheets.map((s) => s.name),
      is_wps_et: cfb.entries.some((e) => e.name.toLowerCase() === "etextdata"),
      file: path.basename(ctx.file),
    },
  };
}
