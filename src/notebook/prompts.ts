// 政务知识库场景 Prompt 包装、公文入库格式与失效政策原地标注工具。
import type { DocStatus, KbDoc } from "../memory/store.js";
import type { KBScenarioMode } from "./types.js";

const OBSOLETE_PREFIX_RE = /^(?:【(?:已废止|已被[^】]+替代)】\s*)+/;
const OBSOLETE_BANNER_RE = /^> \[!WARNING\] 政策效力变更[\s\S]*?\n---\n\n/;

export const SCENARIO_META: Record<KBScenarioMode, { label: string; hint: string }> = {
  free: { label: "自由问答", hint: "综合所选来源进行多轮问答" },
  policy_qa: { label: "查现行口径", hint: "严格依据现行有效条款作答，逐条标注文号与出处" },
  diff_compare: { label: "新旧对比", hint: "对比所选多份文件的标准、条款、时限与责任变化" },
  entity_timeline: { label: "查历史脉络", hint: "按时间轴串联特定项目、小区或企业的历次收文与办理情况" },
  draft_material: { label: "起草材料", hint: "基于所选来源生成汇报提纲、答复口径或情况说明初稿" },
};

/** 按政务场景为提问附加简洁明确的回答约束（保留用户原始问题意图）。 */
export function buildScenarioQuestion(question: string, mode: KBScenarioMode = "free", role = "单位分管领导"): string {
  const q = question.trim();
  if (mode === "free") {
    return `${q}\n\n（请依据所选资料客观作答，关键事实标注来源名称；若引用到标题或正文标明“已废止/已被替代”的文件，请明确预警提示。）`;
  }
  if (mode === "policy_qa") {
    return [
      `【场景：查现行政策口径】身份视角：${role}。`,
      `问题：${q}`,
      "回答要求：",
      "1. 严格依据检索到的原文条款作答，严禁凭常识编造标准、金额或时限；找不到依据请直接说明。",
      "2. 逐条写明依据的文件名称、文号与具体出处段落。",
      "3. 如命中标题或正文含【已废止】【已被替代】标识的文件，必须优先以现行有效文件为准，并显式提醒旧文已失效。",
    ].join("\n");
  }
  if (mode === "diff_compare") {
    return [
      `【场景：新旧文件差异对比】身份视角：${role}。`,
      `对比需求：${q}`,
      "回答要求：",
      "1. 用 Markdown 表格对比核心差异（维度包括：适用范围、关键指标/补助标准、办理时限、责任单位、新增或删减条款）。",
      "2. 表格后用 3~5 条要点提炼对实际执行影响最大的实质变化。",
      "3. 每项差异均注明对应的文件名称或文号。",
    ].join("\n");
  }
  if (mode === "entity_timeline") {
    return [
      `【场景：项目/小区/企业历史脉络梳理】身份视角：${role}。`,
      `梳理对象与问题：${q}`,
      "回答要求：",
      "1. 按时间先后顺序列出历次相关公文、来文单位、核心诉求或部署要求、签批意见及办理进展。",
      "2. 末尾总结当前最新状态、遗留堵点及需要注意的风险点。",
      "3. 每个时间节点标明日期与来源公文标题。",
    ].join("\n");
  }
  // draft_material
  return [
    `【场景：基于资料起草汇报/答复材料】身份视角：${role}。`,
    `起草要求：${q}`,
    "回答要求：",
    "1. 行文符合政务公文与汇报口径规范，层次清晰（背景/依据、主要做法或核查情况、存在问题及下一步措施）。",
    "2. 关键数据、文号、时间节点必须严格来自所选资料，并在括号中注明出处以便核对。",
    "3. 资料中缺失的数值或事实用【待核实】占位，切勿自行杜撰。",
  ].join("\n");
}

/** 清理不适合写入知识库的本地路径与凭据片段（保留正常公文文号、意见与数据）。 */
export function sanitizeForPersonalKb(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]{12,}/gi, "[已脱敏凭据]")
    .replace(/([?&](?:token|auth|session|access_token)=)[^&\s]+/gi, "$1[已脱敏]")
    .replace(/\/Users\/[^\s"'<>]+/g, "[本地路径]")
    .trim();
}

/** 失效政策原地标题前缀（幂等替换旧前缀）。 */
export function formatObsoleteTitle(originalTitle: string, status: "superseded" | "repealed", newDoc?: { title: string; doc_no?: string | null }): string {
  const clean = originalTitle.replace(OBSOLETE_PREFIX_RE, "").trim() || originalTitle.trim();
  if (status === "repealed") return `【已废止】${clean}`;
  const ref = newDoc ? (newDoc.doc_no ? `${newDoc.title}（${newDoc.doc_no}）` : newDoc.title) : "新文件";
  return `【已被《${ref}》替代】${clean}`;
}

/** 失效政策原地正文顶部横幅（幂等替换旧横幅）。 */
export function prependObsoleteBanner(
  originalContent: string,
  status: "superseded" | "repealed",
  at: string,
  newDoc?: { title: string; doc_no?: string | null },
): string {
  const body = originalContent.replace(OBSOLETE_BANNER_RE, "").trimStart();
  const action = status === "superseded" ? "已被替代" : "已废止";
  const newRef = newDoc ? (newDoc.doc_no ? `《${newDoc.title}》（${newDoc.doc_no}）` : `《${newDoc.title}》`) : null;
  const banner = [
    `> [!WARNING] 政策效力变更（${action}）`,
    `> 本文件已于 ${at} 标记为“${action}”${newRef ? `，替代文件为 ${newRef}` : ""}。`,
    `> 查现行口径请以最新有效文件为准；本文件仅保留用于历史溯源与新旧条款对比。`,
    "",
    "---",
    "",
  ].join("\n");
  return `${banner}${body}`;
}

/** 组装单份本地 kb_docs 为结构化 Markdown（用于自动入库或存量迁移）。 */
export function formatKbDocMarkdown(
  doc: KbDoc,
  chunks: { source: string; location: string; text: string }[],
  extra?: { summary?: string; opinion?: string; supersededByTitle?: string | null },
): string {
  const statusLabel: Record<DocStatus, string> = {
    active: "现行有效",
    expired: "已过期",
    superseded: "已被替代",
    repealed: "已废止",
  };
  const headerLines = [
    `# ${doc.title}`,
    "",
    `- 文号：${doc.doc_no || "无"}`,
    `- 发文单位：${doc.issuer || "未知"}`,
    `- 发文日期：${doc.issued_date || "未知"}`,
    `- 施行日期：${doc.effective_date || "未知"}`,
    `- 有效期至：${doc.expiry_date || "长期/未注明"}`,
    `- 当前效力：${statusLabel[doc.status] ?? doc.status}`,
    `- 业务领域：${doc.domains.join("、") || "未分类"}`,
    `- OA 公文编号：${doc.request_id}`,
  ];
  const sections: string[] = [headerLines.join("\n")];
  if (extra?.summary?.trim()) sections.push(`## 批阅摘要\n${extra.summary.trim()}`);
  if (extra?.opinion?.trim()) sections.push(`## 拟办与签批意见\n${extra.opinion.trim()}`);
  if (doc.points.length) {
    sections.push(`## 核心政策要点\n${doc.points.map((p, i) => `${i + 1}. ${p.text}（出处：${p.source}${p.location ? ` ${p.location}` : ""}）`).join("\n")}`);
  }
  if (chunks.length) {
    let curSource = "";
    const bodyParts: string[] = ["## 正文与附件全文"];
    for (const c of chunks) {
      if (c.source !== curSource) {
        curSource = c.source;
        bodyParts.push(`\n### ${curSource}`);
      }
      bodyParts.push(c.location ? `【${c.location}】\n${c.text}` : c.text);
    }
    sections.push(bodyParts.join("\n\n"));
  }
  let md = sanitizeForPersonalKb(sections.join("\n\n"));
  if (doc.status === "superseded" || doc.status === "repealed") {
    md = prependObsoleteBanner(
      md,
      doc.status,
      new Date(doc.created_at || Date.now()).toISOString().slice(0, 10),
      extra?.supersededByTitle ? { title: extra.supersededByTitle } : undefined,
    );
  }
  return md;
}
