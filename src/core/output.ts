// 输出预算：字符预算、游标分页、长文目录、检索。字符数 ≠ token 数。
import { OaError } from "./errors.js";
import type { ExtractionResult, Unit } from "../extract/types.js";

export interface ReadSlice {
  mode: "content" | "index";
  text: string;
  units_returned: string[];
  chars_returned: number;
  truncated: boolean;
  next_cursor: string | null;
}

interface CursorState {
  sel: string; // 选择条件签名，防止换参数复用游标
  u: number; // 已选单元列表中的下标
  o: number; // 单元内字符偏移
}

function encodeCursor(c: CursorState): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

function decodeCursor(s: string): CursorState {
  try {
    const c = JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as CursorState;
    if (typeof c.u !== "number" || typeof c.o !== "number" || typeof c.sel !== "string") throw new Error();
    return c;
  } catch {
    throw new OaError("INVALID_ARGUMENT", "cursor 无效");
  }
}

/** "3-8,10" → Set{3..8,10} */
export function parsePageSpec(spec: string, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of spec.split(/[,，\s]+/).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) throw new OaError("INVALID_ARGUMENT", `页范围格式错误：${part}（示例：3-8,10）`);
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    for (let i = Math.max(1, a); i <= Math.min(b, max); i++) out.add(i);
  }
  return out;
}

function unitHeader(u: Unit): string {
  const flags: string[] = [u.status];
  if (u.engine_confidence) flags.push(`OCR置信均值${u.engine_confidence.mean}`);
  if (u.needs_review?.length) flags.push("需复核");
  if (u.error) flags.push(`错误:${u.error}`);
  return `【${u.id}｜${flags.join("｜")}】`;
}

export function selectUnits(result: ExtractionResult, sel: { pages?: string; unit_ids?: string[] }): Unit[] {
  if (sel.unit_ids?.length) {
    const want = new Set(sel.unit_ids);
    const found = result.units.filter((u) => want.has(u.id));
    const missing = sel.unit_ids.filter((id) => !found.some((u) => u.id === id));
    if (missing.length) throw new OaError("INVALID_ARGUMENT", `不存在的单元：${missing.join("、")}`);
    return found;
  }
  if (sel.pages) {
    const max = result.expected_pages ?? result.units.length;
    const pages = parsePageSpec(sel.pages, max);
    if (result.expected_pages === null) throw new OaError("INVALID_ARGUMENT", "该格式没有可靠页码，请用 unit_ids 指定段落/表格/工作表单元");
    return result.units.filter((u) => u.page !== undefined && pages.has(u.page));
  }
  return result.units;
}

export function totalChars(units: Unit[]): number {
  return units.reduce((n, u) => n + u.text.length, 0);
}

/** 目录视图：每个单元一行（状态、字数、首行），用于长附件首次读取。 */
export function isIndexCursor(cursor: string | undefined): boolean {
  if (!cursor) return false;
  try {
    return decodeCursor(cursor).sel === INDEX_SEL;
  } catch {
    return false;
  }
}

const INDEX_SEL = "__index__";

export function indexView(result: ExtractionResult, maxChars: number, cursor?: string): ReadSlice {
  const lines: string[] = [];
  let used = 0;
  const ids: string[] = [];
  let truncated = false;
  let start = 0;
  if (cursor) {
    const c = decodeCursor(cursor);
    if (c.sel !== INDEX_SEL) throw new OaError("INVALID_ARGUMENT", "不是目录游标");
    start = c.u;
  }
  let next = result.units.length;
  for (let i = start; i < result.units.length; i++) {
    const u = result.units[i]!;
    const first = u.text.split("\n").find((l) => l.trim() && !/^-\s*\d+\s*-$/.test(l.trim()))?.trim().slice(0, 40) ?? "";
    const line = `${u.id}｜${u.status}｜${u.text.length}字${u.table_suspected ? "｜表格" : ""}${u.needs_review?.length ? "｜需复核" : ""}｜${first}`;
    if (used + line.length + 1 > maxChars && lines.length > 0) {
      truncated = true;
      next = i;
      break;
    }
    lines.push(line);
    ids.push(u.id);
    used += line.length + 1;
  }
  const text = lines.join("\n");
  return { mode: "index", text, units_returned: ids, chars_returned: text.length, truncated, next_cursor: truncated ? encodeCursor({ sel: INDEX_SEL, u: next, o: 0 }) : null };
}

export function readSlice(units: Unit[], selSig: string, maxChars: number, cursor?: string): ReadSlice {
  let start: CursorState = { sel: selSig, u: 0, o: 0 };
  if (cursor) {
    start = decodeCursor(cursor);
    if (start.sel !== selSig) throw new OaError("INVALID_ARGUMENT", "cursor 与当前读取参数不匹配，请用相同的 pages/unit_ids 继续");
  }
  const parts: string[] = [];
  const ids: string[] = [];
  let used = 0;
  let u = start.u;
  let o = start.o;
  while (u < units.length) {
    const unit = units[u]!;
    const header = o === 0 ? unitHeader(unit) + "\n" : `【${unit.id} 续】\n`;
    const remaining = maxChars - used - header.length;
    if (remaining <= 50 && parts.length > 0) break;
    const body = unit.text.slice(o);
    if (body.length <= remaining) {
      parts.push(header + body);
      ids.push(unit.id);
      used += header.length + body.length + 1;
      u++;
      o = 0;
    } else {
      // 在换行处截断，避免切断句子
      let cut = Math.max(remaining, 50);
      const nl = body.lastIndexOf("\n", cut);
      if (nl > cut * 0.6) cut = nl + 1;
      parts.push(header + body.slice(0, cut));
      ids.push(unit.id);
      used += header.length + cut;
      o += cut;
      break;
    }
  }
  const text = parts.join("\n");
  const done = u >= units.length;
  return {
    mode: "content",
    text,
    units_returned: ids,
    chars_returned: text.length,
    truncated: !done,
    next_cursor: done ? null : encodeCursor({ sel: selSig, u, o }),
  };
}

export interface SearchHit {
  unit_id: string;
  page?: number;
  keyword: string;
  line: number;
  context: string;
}

export function searchUnits(units: Unit[], keywords: string[], contextChars: number, maxHits: number): { hits: SearchHit[]; counts: Record<string, number>; truncated: boolean } {
  const counts: Record<string, number> = {};
  const hits: SearchHit[] = [];
  for (const kw of keywords) counts[kw] = 0;
  for (const u of units) {
    // 同一单元内去掉换行后检索，避免关键词被折行拆开；行号按原文计算
    const flat = u.text.replace(/\n/g, "");
    const lineStarts: number[] = [];
    let pos = 0;
    for (const l of u.text.split("\n")) {
      lineStarts.push(pos);
      pos += l.length;
    }
    for (const kw of keywords) {
      const needle = kw.replace(/\s+/g, "");
      if (!needle) continue;
      let i = flat.indexOf(needle);
      while (i >= 0) {
        counts[kw]! += 1;
        if (hits.length < maxHits) {
          let line = 0;
          while (line + 1 < lineStarts.length && lineStarts[line + 1]! <= i) line++;
          hits.push({
            unit_id: u.id,
            ...(u.page !== undefined ? { page: u.page } : {}),
            keyword: kw,
            line: line + 1,
            context: flat.slice(Math.max(0, i - contextChars), i + needle.length + contextChars),
          });
        }
        i = flat.indexOf(needle, i + needle.length);
      }
    }
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return { hits, counts, truncated: total > hits.length };
}
