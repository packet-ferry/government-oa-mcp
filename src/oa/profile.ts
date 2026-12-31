// 泛微 e-cology 适配：登录判断、URL、表单就绪条件、字段/附件/意见抽取规则。
// 选择器和规则集中于此，现场只读探查后在这里校准；其他模块不写死 OA 细节。
import type { Config } from "../core/config.js";

export interface LoginProbe {
  readyState: string;
  path: string;
  hash: string;
  title: string;
  hasPassword: boolean;
  bodyChars: number;
}

/** 只读：不修改页面，只读取状态。路径不含查询串，避免泄露签名参数。 */
export const LOGIN_PROBE_JS = `(() => {
  const pw = [...document.querySelectorAll('input[type=password]')].some(e => e.offsetParent !== null);
  return { readyState: document.readyState, path: location.pathname, hash: location.hash.slice(0, 40),
           title: document.title.slice(0, 80), hasPassword: pw, bodyChars: (document.body && document.body.innerText || '').length };
})()`;

export function classifyLogin(p: LoginProbe, _config: Config): "logged_in" | "login_required" | "unknown" {
  const loginPath = /login/i.test(p.path) || /login/i.test(p.hash);
  if (p.hasPassword || loginPath) return "login_required";
  // SPA 刚加载时页面为空、登录框尚未渲染：不能据此判为已登录（2026-10-15 现场发现）
  if (p.bodyChars < 50) return "unknown";
  return "logged_in";
}

export function requestUrl(config: Config, requestId: string): string {
  const u = new URL(config.oa.request_path, config.oa.base_url);
  u.searchParams.set("requestid", requestId);
  return u.toString();
}

export function portalUrl(config: Config): string {
  return new URL(config.oa.portal_path, config.oa.base_url).toString();
}

/** 从页面 URL 中取 requestid（泛微 SPA 可能放在 hash 中）。 */
export function requestIdFromUrl(url: string): string | null {
  const m = /[?&#]requestid=(\d+)/i.exec(url);
  return m ? m[1]! : null;
}

export const REQUEST_ID_RE = /^\d{4,12}$/;

// ---- 表单抽取（在公文页各 frame 内执行，只读） ----

export const FIELD_LABELS: Record<string, string[]> = {
  title: ["标题", "文件标题", "来文标题", "公文标题", "请求标题"],
  doc_number: ["来文字号", "文号", "来文文号", "发文字号"],
  sender: ["来文单位", "来文机关", "发文单位"],
  received_at: ["收文日期", "来文日期", "收文时间", "接收日期"],
  urgency: ["紧急程度", "缓急"],
  secrecy: ["密级"],
  deadline: ["办理时限", "办结时限", "要求办结时间", "截止日期"],
  proposed_opinion: ["拟办意见"],
  current_node: ["当前节点", "节点名称", "当前环节"],
  remarks: ["备注"],
};

/** 页内执行：返回字段候选、附件候选、意见区文本、可办理按钮、编辑器存在情况。 */
export const FORM_PROBE_JS = `((labels) => {
  const norm = s => (s || '').replace(/\\s+/g, ' ').trim();
  const bare = s => (s || '').replace(/[\\s:：*]/g, '');
  const out = { fields: {}, attachments: [], buttons: [], hasEditor: false, text: '', url: location.href.replace(/\\?.*/, '') };
  const cells = [...document.querySelectorAll('td, th, .label, label, span, div')].filter(e => e.children.length <= 3);
  for (const [key, names] of Object.entries(labels)) {
    for (const el of cells) {
      const t = bare(el.innerText);
      if (!t || t.length > 12 || !names.includes(t)) continue;
      let v = el.nextElementSibling;
      if (!v && el.parentElement) v = el.parentElement.nextElementSibling;
      const value = v ? norm(v.innerText).slice(0, 2000) : '';
      if (value && !(key in out.fields)) { out.fields[key] = { label: t, value }; }
    }
  }
  const fileRe = /[^\\\\/:*?"<>|\\n]{1,200}\\.(ofd|pdf|docx?|xlsx?|wps|et|zip|rar|jpe?g|png|tiff?)\\b/i;
  const seen = new Set();
  for (const el of document.querySelectorAll('a, span, div, li')) {
    if (el.children.length > 2) continue;
    const t = norm(el.innerText);
    if (!t || t.length > 260) continue;
    const m = fileRe.exec(t);
    if (!m) continue;
    let host = el.closest('a,[onclick],[data-fileid],[data-imagefileid],[data-docid]') || el;
    const attrs = {};
    for (const a of host.attributes || []) if (/href|onclick|data-|title|id/i.test(a.name)) attrs[a.name] = String(a.value).slice(0, 400);
    const key = m[0] + '|' + JSON.stringify(attrs);
    if (seen.has(key)) continue;
    seen.add(key);
    out.attachments.push({ name: m[0].trim(), text: t.slice(0, 260), attrs, outer: (host.outerHTML || '').slice(0, 600) });
  }
  for (const b of document.querySelectorAll('button, input[type=button], a.ant-btn, .wea-btn')) {
    const t = norm(b.innerText || b.value);
    if (t && t.length <= 8 && b.offsetParent !== null) out.buttons.push(t);
  }
  out.hasEditor = !!document.querySelector('body.cke_editable, .cke_editable, [contenteditable=true]');
  out.text = (document.body && document.body.innerText || '').slice(0, 60000);
  return out;
})`;

export interface FormProbe {
  fields: Record<string, { label: string; value: string }>;
  attachments: { name: string; text: string; attrs: Record<string, string>; outer: string }[];
  buttons: string[];
  hasEditor: boolean;
  text: string;
  url: string;
}

/** 表单就绪的结构性条件（替代固定 sleep）：出现任一标题类字段标签，或拟办意见标签。 */
export const FORM_READY_MARKERS = ["拟办意见", "来文文件", "标题", "签字意见", "流转意见"];

/** 附件来源标识：从属性中解析底层文件 ID（只作内部标识）。 */
export function attachmentSourceId(attrs: Record<string, string>, outer: string): string | null {
  const blob = Object.values(attrs).join(" ") + " " + outer;
  const patterns = [/imagefile[iI]d[=:'"\s]+(\d+)/, /fileid[=:'"\s]+(\d+)/i, /data-imagefileid="(\d+)"/i, /docid[=:'"\s]+(\d+)/i, /openDoc\w*\(\s*['"]?(\d+)/i];
  for (const p of patterns) {
    const m = p.exec(blob);
    if (m) return `${p === patterns[3] || p === patterns[4] ? "doc" : "file"}:${m[1]}`;
  }
  return null;
}

/** 附件下载 URL（泛微标准文件下载 servlet；仅在服务内部使用，不返回给调用方）。 */
export function downloadUrl(config: Config, sourceId: string): string | null {
  const [kind, id] = sourceId.split(":");
  if (kind !== "file" || !id) return null;
  const u = new URL("/weaver/weaver.file.FileDownload", config.oa.base_url);
  u.searchParams.set("fileid", id);
  u.searchParams.set("download", "1");
  return u.toString();
}

// ---- 意见编辑与提交 ----

/**
 * 同意并流转到下一节点的按钮。2026-10-19 现场：批示节点叫“批 准”，办理节点叫“提 交”，二者都调用 doSubmitBack()。
 * 只认这两个名称（且要求页面上恰好一个）；退回、转办等一律不碰。
 */
export const APPROVE_BUTTON_NAMES = ["批 准", "批准", "提 交", "提交"];
export const APPROVE_BUTTON_RE = /^\s*(批\s*准|提\s*交)\s*$/;
/**
 * 传阅/阅知件操作按钮：只需点击“已阅”确认，不需要也不填写签字意见（页面通常无 CKEditor 编辑器）。
 */
export const READ_ONLY_BUTTON_NAMES = ["已 阅", "已阅", "阅 知", "阅知", "确认已阅", "标记已阅"];
export const READ_ONLY_BUTTON_RE = /^\s*(已\s*阅|阅\s*知|确认已阅|标记已阅)\s*$/;
/** 2026-10-14 现场校准：签字意见输入区 #remark_div.wf-req-signInput 内的 CKEditor iframe（Playwright 中其 URL 为 about:blank）。 */
export const EDITOR_IFRAME_SELECTOR = "#remark_div iframe.cke_wysiwyg_frame";
export const EDITOR_IFRAME_FALLBACK = "iframe.cke_wysiwyg_frame";
export const EDITOR_SELECTOR = "body.cke_editable";

/** 签字意见区的标记文字：核验提交结果时在这些区域查找本账号 + 意见原文。 */
export const OPINION_SECTION_MARKERS = ["签字意见", "流转意见", "审批意见", "办理意见"];
