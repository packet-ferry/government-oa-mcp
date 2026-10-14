// 查看器截图兜底：原文件无法本地解析的页（或整个文件），在 OA 查看器中逐页渲染并截取“页面元素本身”，再离线 OCR；
// 若查看器页面本身带文字层（WPS 预览的 SVG <text>），直接按坐标取文字，截图只作页图证据。
// 要求：期望页数来自查看器自身的页码控件并与页面元素数交叉核对；每页等待真正渲染完成且整页处于可见区域；
// 只截正文页元素（不含工具栏、无视口重叠）；每页一个文件，由调用方写入 manifest；未渲染的页记 failed，绝不用旧图。
// 2026-10-14 现场探查：
//   数科 reader（172.28.51.172:8095/reader）：.rDocument 滚动容器、.rPage 页元素、页内 .rMain 渲染 canvas/svg，页码输入框 placeholder="1 / N"。
//   WPS 预览（172.28.50.165:8889/weboffice/office/…）：.preview-page-container 滚动容器、.page 页元素（SVG 渲染，含 <text>），
//     页码 .page-info 文字“页数 : 1/N”。
import path from "node:path";
import type { Frame, Page } from "playwright-core";
import { OaError, withTimeout } from "../core/errors.js";

export interface ViewerProfile {
  name: string;
  frameUrl: RegExp;
  container: string;
  page: string;
  /** 页内执行：返回查看器自身页码控件给出的总页数（取不到为 null） */
  totalJs: string;
  /** 页面是否带可直接读取的文字层（SVG text） */
  textLayer: boolean;
}

export const VIEWER_PROFILES: ViewerProfile[] = [
  {
    name: "suwell-reader",
    frameUrl: /\/reader(\/|\?|$)/,
    container: ".rDocument",
    page: ".rDocument .rPage",
    totalJs: `(() => {
      for (const i of document.querySelectorAll('input.sw-input')) {
        const m = /^\\s*\\d+\\s*\\/\\s*(\\d+)\\s*$/.exec(i.placeholder || i.value || '');
        if (m) return Number(m[1]);
      }
      return null;
    })()`,
    textLayer: false,
  },
  {
    name: "wps-weboffice",
    frameUrl: /\/weboffice\/office\//,
    container: ".preview-page-container",
    page: ".preview-page-container .page",
    totalJs: `(() => {
      for (const e of document.querySelectorAll('.page-info, .page-number')) {
        const m = /(\\d+)\\s*\\/\\s*(\\d+)/.exec(e.innerText || '');
        if (m) return Number(m[2]);
      }
      return null;
    })()`,
    textLayer: true,
  },
];

/** 页内执行(i)：页面存在、已渲染（canvas/svg/img 有实际内容且无加载中标记）、整页处于滚动容器可见区域。 */
function renderedJs(p: ViewerProfile, i: number): string {
  return `(() => {
    const p = document.querySelectorAll(${JSON.stringify(p.page)})[${i}];
    if (!p) return { exists: false, rendered: false, fully: false };
    const r = p.getBoundingClientRect();
    const cv = [...p.querySelectorAll('canvas')].some(c => c.width > 50 && c.height > 50);
    const svg = [...p.querySelectorAll('svg')].some(s => s.querySelectorAll('*').length > 5 && s.getBoundingClientRect().height > 50);
    const img = [...p.querySelectorAll('img')].some(x => x.complete && x.naturalWidth > 50);
    const loading = !!p.querySelector('[class*=loading], [class*=Loading]');
    const c = (p.closest(${JSON.stringify(p.container)}) || document.documentElement).getBoundingClientRect();
    const fully = r.top >= c.top - 1 && r.bottom <= c.bottom + 1 && r.height > 50;
    return { exists: true, rendered: (cv || svg || img) && !loading, fully, h: r.height, ch: c.height };
  })()`;
}

/** 页内执行(i)：SVG 文字元素及其相对页面左上角的坐标（文字层）。 */
function textRunsJs(p: ViewerProfile, i: number): string {
  return `(() => {
    const p = document.querySelectorAll(${JSON.stringify(p.page)})[${i}];
    if (!p) return [];
    const base = p.getBoundingClientRect();
    const out = [];
    for (const t of p.querySelectorAll('svg text')) {
      if (t.querySelector('text')) continue;
      const s = (t.textContent || '').replace(/\\s+/g, ' ');
      if (!s.trim()) continue;
      const r = t.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      out.push({ x: r.left - base.left, y: r.top - base.top, w: r.width, h: r.height, t: s });
    }
    return out;
  })()`;
}

export interface TextRun {
  x: number;
  y: number;
  w: number;
  h: number;
  t: string;
}

export interface ViewerPage {
  index: number;
  ok: boolean;
  file?: string;
  error?: string;
  text_runs?: TextRun[];
}

export interface ViewerCapture {
  profile: string;
  text_layer: boolean;
  expected_pages: number | null;
  dom_pages: number;
  pages: ViewerPage[];
  warnings: string[];
}

/** 文字层排版：按行中心聚类，行内按 x 排序；大间距插入空格或列分隔“ | ”。 */
export function layoutRuns(runs: TextRun[]): string {
  const sorted = [...runs].sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2) || a.x - b.x);
  const lines: { cy: number; h: number; items: TextRun[] }[] = [];
  for (const r of sorted) {
    const cy = r.y + r.h / 2;
    const line = lines.find((l) => Math.abs(l.cy - cy) < Math.min(l.h, r.h) * 0.5);
    if (line) line.items.push(r);
    else lines.push({ cy, h: r.h, items: [r] });
  }
  return lines
    .sort((a, b) => a.cy - b.cy)
    .map((l) => {
      const items = l.items.sort((a, b) => a.x - b.x);
      let s = "";
      items.forEach((it, k) => {
        if (k > 0) {
          const prev = items[k - 1]!;
          const gap = it.x - (prev.x + prev.w);
          if (gap > prev.h * 1.5) s += " | ";
          else if (gap > prev.h * 0.6) s += " ";
        }
        s += it.t;
      });
      return s.trim();
    })
    .filter(Boolean)
    .join("\n");
}

async function findViewerFrame(page: Page, timeoutMs: number): Promise<{ frame: Frame; profile: ViewerProfile }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const profile of VIEWER_PROFILES) {
      const frame = page.frames().find((f) => profile.frameUrl.test(f.url()));
      if (frame && (await frame.locator(profile.page).count().catch(() => 0)) > 0) return { frame, profile };
    }
    await page.waitForTimeout(500);
  }
  const hosts = [...new Set(page.frames().map((f) => (f.url().startsWith("http") ? new URL(f.url()).host + new URL(f.url()).pathname : "")).filter(Boolean))];
  throw new OaError("ATTACHMENT_UNREADABLE", "未识别到已校准的查看器（支持数科 reader、WPS 预览）", { frames: hosts.slice(0, 8) });
}

/**
 * 在已打开查看器页面的 page 中逐页截图（并在有文字层时读取文字）。pages 为要处理的页码（1 起）；为空表示全部。
 * outDir 为 job 目录；文件名 viewer-p00001.png。
 */
export async function captureViewer(page: Page, outDir: string, opts: { pages?: number[]; maxPages: number; perPageTimeoutMs: number; loadTimeoutMs: number }): Promise<ViewerCapture> {
  const { frame, profile } = await findViewerFrame(page, opts.loadTimeoutMs);
  const warnings: string[] = [];
  const cdp = await page.context().newCDPSession(page);
  try {
    // 放大视口使整页可完整显示（查看器只渲染可见区域），并用 2 倍像素密度提高 OCR 质量；只影响本服务的标签页
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 2800, deviceScaleFactor: 2, mobile: false }).catch(() => warnings.push("无法调整视口，长页面可能无法完整截取"));
    await page.waitForTimeout(1_500);
    const total = (await frame.evaluate(profile.totalJs).catch(() => null)) as number | null;
    const domPages = await frame.locator(profile.page).count();
    if (total !== null && total !== domPages) warnings.push(`查看器页码控件显示 ${total} 页，页面元素 ${domPages} 个，不一致`);
    const expected = total ?? domPages;
    if (expected > opts.maxPages) throw new OaError("LIMIT_EXCEEDED", "查看器页数超过上限", { pages: expected });
    const wanted = (opts.pages?.length ? opts.pages : Array.from({ length: expected }, (_, i) => i + 1)).filter((n) => n >= 1 && n <= expected);
    const out: ViewerPage[] = [];
    for (const n of wanted) {
      const i = n - 1;
      if (i >= domPages) {
        out.push({ index: n, ok: false, error: "查看器中不存在该页元素" });
        continue;
      }
      const loc = frame.locator(profile.page).nth(i);
      try {
        await loc.evaluate((el) => el.scrollIntoView({ block: "start" }));
        const deadline = Date.now() + opts.perPageTimeoutMs;
        let stable = 0;
        let last: { exists: boolean; rendered: boolean; fully: boolean; h?: number; ch?: number } = { exists: false, rendered: false, fully: false };
        while (Date.now() < deadline && stable < 2) {
          last = (await frame.evaluate(renderedJs(profile, i))) as typeof last;
          stable = last.rendered && last.fully ? stable + 1 : 0;
          if (stable < 2) await page.waitForTimeout(400);
        }
        if (stable < 2) {
          out.push({
            index: n,
            ok: false,
            error: !last.fully ? `第 ${n} 页未能完整显示在可见区域内（页高 ${Math.round(last.h ?? 0)}，可见 ${Math.round(last.ch ?? 0)}），为避免截到半页已放弃` : `第 ${n} 页在 ${opts.perPageTimeoutMs}ms 内未渲染完成`,
          });
          continue;
        }
        const runs = profile.textLayer ? ((await frame.evaluate(textRunsJs(profile, i)).catch(() => [])) as TextRun[]) : undefined;
        const file = path.join(outDir, `viewer-p${String(n).padStart(5, "0")}.png`);
        await withTimeout(loc.screenshot({ path: file, animations: "disabled", timeout: 15_000 }), 20_000, () => new OaError("PAGE_UNRESPONSIVE", "截图超时"));
        out.push({ index: n, ok: true, file, ...(runs ? { text_runs: runs } : {}) });
      } catch (e) {
        out.push({ index: n, ok: false, error: e instanceof Error ? e.message.split("\n")[0]!.slice(0, 160) : String(e) });
      }
    }
    // 处理后复核页数未变化（防止虚拟列表在滚动中增删页）
    const domAfter = await frame.locator(profile.page).count().catch(() => domPages);
    if (domAfter !== domPages) warnings.push(`处理过程中页面元素数量从 ${domPages} 变为 ${domAfter}`);
    return { profile: profile.name, text_layer: profile.textLayer, expected_pages: total, dom_pages: domPages, pages: out, warnings };
  } finally {
    await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
    await cdp.detach().catch(() => undefined);
  }
}
