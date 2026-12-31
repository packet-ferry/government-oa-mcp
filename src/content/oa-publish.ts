import type { App } from "../app.js";
import type { ExtractionResult } from "../extract/types.js";
import type { ReleasePayload } from "../cloud/publish-store.js";
import type { Archive } from "../memory/archive-types.js";
import type { DocumentRead } from "../oa/service.js";

export const MAX_OA_RELEASE_TEXT_CHARS = 1_800_000;
export const RELEASE_BODY_LIMIT = 8 * 1024 * 1024;
const FORM_TEXT_BUDGET = 40_000;

export interface OaCardForRelease {
  card_id: string;
  request_id: string;
  title: string;
  sender?: string | null;
  status: string;
  archive_status: string | null;
  card_json: string;
  archive_json?: string | null;
  received_at: string | null;
  draft_opinion?: string | null;
  final_opinion: string | null;
}

export interface PolicyMetaDraft {
  doc_no: string;
  issuer: string;
  effective_date: string;
  expiry_date: string;
  status: "active" | "expired" | "superseded" | "repealed";
}

export interface ExtractedAttachmentPart {
  attachment_id: string;
  name: string;
  field: string | null;
  downloadable: boolean;
  format: string | null;
  expected_pages: number | null;
  unit_count: number;
  completeness: "complete" | "partial" | "failed" | "unknown";
  completeness_reasons: string[];
  warnings: string[];
  chars: number;
  text: string;
  error?: string;
}

export interface ExtractedOaCardBundle {
  card_id: string;
  request_id: string;
  title: string;
  version_id: string;
  completeness: "complete" | "partial";
  warnings: string[];
  summary_text: string;
  form: {
    text: string;
    policy_text: string;
    chars: number;
    truncated: boolean;
  };
  policy_meta: PolicyMetaDraft;
  attachments: ExtractedAttachmentPart[];
  assembled_text: string;
  policy_assembled_text: string;
}

function completenessLabel(att: Pick<ExtractedAttachmentPart, "downloadable" | "completeness">): string {
  if (!att.downloadable) return "不可下载";
  switch (att.completeness) {
    case "complete":
      return "完整识别";
    case "partial":
      return "部分识别";
    case "failed":
      return "识别失败";
    default:
      return "完整性未知";
  }
}

const OA_UI_NOISE_LINES = new Set([
  "流程表单",
  "流程图",
  "流程状态",
  "正文",
  "相关资源",
  "签字意见",
  "审批过程",
  "批准",
  "退回",
  "保存",
  "传阅",
  "转发",
  "流程提醒:",
  "流程提醒：",
  "短信提醒",
  "收文",
  "正常",
  "重要",
  "来文日期",
  "来文单位",
  "收文员",
  "公文种类",
  "主题分类",
  "来文文件",
]);

const OA_WORKFLOW_FIELD_LABELS = new Set([
  "标题",
  "打印次数",
  "当前节点",
  "编号",
  "收文员",
  "紧急程度",
  "拟办意见",
  "批办意见",
  "签字意见",
  "流程状态",
]);

function stripSensitiveForCloud(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/([?&](?:token|auth|session)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/\/Users\/[^\s"'）)\]]+/g, "[LOCAL_PATH]")
    .replace(/\b(?:10\.|192\.168\.)\d{1,3}\.\d{1,3}(?::\d+)?\b/g, "[INTERNAL_IP]");
}

/** 面向「政策与办事依据」的表单正文清洗：剔除 OA 流程节点、打印次数、无意义 0 值与网页按钮杂项。 */
export function formatPolicyFormBody(doc: Pick<DocumentRead, "fields" | "other_fields" | "form_text">): string {
  const fieldLines: string[] = [];
  const seenValues = new Set<string>();
  const addField = (label: string, value: string) => {
    const cleanLabel = label.trim();
    const cleanVal = value.replace(/\r\n/g, "\n").trim();
    if (!cleanLabel || !cleanVal || cleanVal === "0" || cleanVal === "-" || cleanVal === "—") return;
    if (OA_WORKFLOW_FIELD_LABELS.has(cleanLabel)) return;
    fieldLines.push(`${cleanLabel}：${cleanVal}`);
    seenValues.add(cleanVal);
  };
  for (const f of Object.values(doc.fields ?? {})) {
    addField(f.label, f.value);
  }
  for (const [label, value] of Object.entries(doc.other_fields ?? {})) {
    addField(label, value);
  }

  const rawForm = (doc.form_text ?? "").replace(/\r\n/g, "\n").trim();
  const fieldBlob = fieldLines.join("\n");
  const novelLines = rawForm
    ? rawForm
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => {
          if (!line) return false;
          const compact = line.replace(/\s+/g, "");
          if (OA_UI_NOISE_LINES.has(compact) || /^流程[:：]处理/.test(compact)) return false;
          if (/^(?:打印次数|编号|当前节点|来文字号|紧急程度)[:：]\s*0?$/.test(compact)) return false;
          if (fieldBlob && fieldBlob.includes(line)) return false;
          for (const v of seenValues) {
            if (v.includes(line)) return false;
          }
          return true;
        })
    : [];

  const novelChars = novelLines.join("").replace(/\s+/g, "").length;
  if (fieldLines.length && novelChars >= 12) return `${fieldBlob}\n\n${novelLines.join("\n")}`;
  if (novelChars >= 12) return novelLines.join("\n");
  return fieldBlob;
}

const POLICY_STATUS_LABELS: Record<PolicyMetaDraft["status"], string> = {
  active: "现行有效",
  expired: "已过有效期",
  superseded: "已被替代",
  repealed: "已废止",
};

/** 拼装「政策与办事依据」完整发布文本：政策要素（含效力状态）+ 清洗后的正文 + 全部附件文本化全文。 */
export function assemblePolicyPublishText(input: {
  policyMeta?: Partial<PolicyMetaDraft>;
  policyFormText?: string;
  attachments?: ExtractedAttachmentPart[];
  summaryText?: string;
}): string {
  const sections: string[] = [];
  const meta = input.policyMeta;
  const metaLines: string[] = [];
  if (meta?.doc_no?.trim() && meta.doc_no.trim() !== "0") metaLines.push(`发文字号：${meta.doc_no.trim()}`);
  if (meta?.issuer?.trim()) metaLines.push(`发文机关：${meta.issuer.trim()}`);
  if (meta?.effective_date?.trim()) metaLines.push(`生效日期：${meta.effective_date.trim()}`);
  if (meta?.expiry_date?.trim()) metaLines.push(`有效期至：${meta.expiry_date.trim()}`);
  const st = meta?.status ?? "active";
  metaLines.push(`效力状态：${POLICY_STATUS_LABELS[st] ?? "现行有效"}`);
  sections.push(`【政策要素】\n${metaLines.join("\n")}`);

  const summary = (input.summaryText ?? "").trim();
  if (summary) {
    sections.push(`【政策要点】\n${summary}`);
  }
  const form = (input.policyFormText ?? "").trim();
  if (form) {
    sections.push(`【政策正文】\n${form}`);
  }
  const atts = input.attachments ?? [];
  atts.forEach((att, idx) => {
    const status = completenessLabel(att);
    const pageInfo = att.expected_pages ? ` · ${att.expected_pages} 页` : "";
    const head = `【附件 ${idx + 1}：${att.name}（${status}${pageInfo}）】`;
    const bodyParts: string[] = [];
    if (att.completeness !== "complete" && att.completeness_reasons.length) {
      bodyParts.push(`说明：${att.completeness_reasons.join("；")}`);
    }
    const text = att.text.trim();
    bodyParts.push(text || "（未能识别到文字内容）");
    sections.push(`${head}\n${bodyParts.join("\n")}`);
  });
  return sections.join("\n\n");
}

const HANDLING_LABELS: Record<string, string> = {
  read_only: "阅知",
  task: "督办任务",
  action: "需办理",
  meeting: "会议",
  policy: "政策文件",
  info: "信息参阅",
};

/**
 * 构建「OA 公文与办理记录」轻量台账载荷（工作台批办后自动写入）：
 * 仅含头部元信息 + OA 编号 + 批阅摘要 + 批办意见 + 督办事项 + 附件目录（不含表单正文与附件全文）。
 */
export function buildOaHandlingRecordPayload(input: {
  request_id: string;
  title: string;
  sender?: string | null;
  received_at?: string | null;
  summary?: string | null;
  opinion?: string | null;
  archive?: Archive | null;
  attachments?: { name: string; pages?: number | null; size_text?: string | null }[];
}): ReleasePayload {
  const title = stripSensitiveForCloud(input.title.trim() || `OA 公文 ${input.request_id}`).slice(0, 500);
  const time = stripSensitiveForCloud((input.received_at || new Date().toISOString().slice(0, 10)).trim()).slice(0, 100);
  const domains = (input.archive?.domains ?? []).map((d) => stripSensitiveForCloud(d.trim()).slice(0, 50)).filter(Boolean).slice(0, 20);
  const source = stripSensitiveForCloud((input.sender || input.archive?.policy?.issuer || "OA 公文").trim()).slice(0, 500);

  const kwSet = new Set<string>();
  const docNo = input.archive?.policy?.doc_no?.trim();
  if (docNo && docNo !== "0") kwSet.add(stripSensitiveForCloud(docNo).slice(0, 50));
  for (const h of input.archive?.handling ?? []) {
    kwSet.add(HANDLING_LABELS[h] || h);
  }
  const keywords = [...kwSet].slice(0, 30);

  const sections: string[] = [`OA 编号：${stripSensitiveForCloud(input.request_id)}`];
  const summary = (input.summary ?? "").trim();
  if (summary) {
    sections.push(`【批阅摘要】\n${stripSensitiveForCloud(summary)}`);
  }
  const opinion = (input.opinion ?? "").trim();
  if (opinion) {
    sections.push(`【批办意见】\n${stripSensitiveForCloud(opinion)}`);
  }
  const tasks = input.archive?.tasks ?? [];
  if (tasks.length) {
    const lines = tasks.map((t, i) => {
      const units = t.units?.length ? `责任单位：${t.units.join("、")}` : "责任单位：待定";
      const dl = t.deadline ? `；截止：${t.deadline}` : t.deadline_text ? `；期限：${t.deadline_text}` : "";
      return `${i + 1}. ${stripSensitiveForCloud(t.item.trim())}（${stripSensitiveForCloud(units)}${stripSensitiveForCloud(dl)}）`;
    });
    sections.push(`【督办事项】\n${lines.join("\n")}`);
  }
  const atts = (input.attachments ?? []).filter((a) => a.name && a.name.trim());
  if (atts.length) {
    const lines = atts.map((a, i) => {
      const meta = [a.pages ? `${a.pages} 页` : "", a.size_text || ""].filter(Boolean).join(" · ");
      return `${i + 1}. ${stripSensitiveForCloud(a.name.trim())}${meta ? `（${stripSensitiveForCloud(meta)}）` : ""}`;
    });
    sections.push(`【附件目录】\n${lines.join("\n")}`);
  } else {
    sections.push("【附件目录】\n无附件");
  }

  return {
    collection: "OA 公文与办理记录",
    title,
    time,
    domains,
    source,
    keywords,
    text: sections.join("\n\n"),
  };
}

export function formatFormBody(doc: Pick<DocumentRead, "fields" | "other_fields" | "form_text">): string {
  const fieldLines: string[] = [];
  const seenValues = new Set<string>();
  const addField = (label: string, value: string) => {
    const cleanLabel = label.trim();
    const cleanVal = value.replace(/\r\n/g, "\n").trim();
    if (!cleanLabel || !cleanVal) return;
    fieldLines.push(`${cleanLabel}：${cleanVal}`);
    seenValues.add(cleanVal);
  };
  for (const f of Object.values(doc.fields ?? {})) {
    addField(f.label, f.value);
  }
  for (const [label, value] of Object.entries(doc.other_fields ?? {})) {
    addField(label, value);
  }

  const rawForm = (doc.form_text ?? "").replace(/\r\n/g, "\n").trim();
  if (!rawForm) return fieldLines.join("\n");
  if (!fieldLines.length) return rawForm;

  const fieldBlob = fieldLines.join("\n");
  const novelLines = rawForm
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (fieldBlob.includes(line)) return false;
      for (const v of seenValues) {
        if (v.includes(line)) return false;
      }
      return true;
    });
  const novelChars = novelLines.join("").replace(/\s+/g, "").length;
  if (novelChars >= 12) {
    return `${fieldBlob}\n\n${novelLines.join("\n")}`;
  }
  return fieldBlob;
}

export function formatExtractionUnits(r: Pick<ExtractionResult, "units">): string {
  const units = r.units ?? [];
  if (!units.length) return "";
  if (units.length === 1) {
    const u = units[0]!;
    const t = u.text.replace(/\r\n/g, "\n").trim();
    if (t) return t;
    if (u.status === "failed" || u.status === "missing") {
      return `[${u.page !== undefined ? `第 ${u.page} 页` : u.id}：未能识别或提取失败]`;
    }
    return "";
  }
  const parts: string[] = [];
  for (const u of units) {
    const header = u.page !== undefined ? `[第 ${u.page} 页]` : `[${u.id}]`;
    const t = u.text.replace(/\r\n/g, "\n").trim();
    if (t) {
      parts.push(`${header}\n${t}`);
    } else if (u.status === "failed" || u.status === "missing") {
      parts.push(`${header}\n（该页未能识别或提取失败）`);
    }
  }
  return parts.join("\n\n");
}

export function assembleOaPublishText(input: {
  summaryText?: string;
  formText?: string;
  attachments?: ExtractedAttachmentPart[];
}): string {
  const sections: string[] = [];
  const summary = (input.summaryText ?? "").trim();
  if (summary) {
    sections.push(`【批阅摘要】\n${summary}`);
  }
  const form = (input.formText ?? "").trim();
  if (form) {
    sections.push(`【公文正文】\n${form}`);
  }
  const atts = input.attachments ?? [];
  atts.forEach((att, idx) => {
    const status = completenessLabel(att);
    const pageInfo = att.expected_pages ? ` · ${att.expected_pages} 页` : "";
    const head = `【附件 ${idx + 1}：${att.name}（${status}${pageInfo}）】`;
    const bodyParts: string[] = [];
    if (att.completeness !== "complete" && att.completeness_reasons.length) {
      bodyParts.push(`说明：${att.completeness_reasons.join("；")}`);
    }
    const text = att.text.trim();
    bodyParts.push(text || "（未能识别到文字内容）");
    sections.push(`${head}\n${bodyParts.join("\n")}`);
  });
  return sections.join("\n\n");
}

export async function extractOaCardForRelease(app: App, card: OaCardForRelease): Promise<ExtractedOaCardBundle> {
  const snapshot = JSON.parse(String(card.card_json)) as { summary?: unknown };
  const archive = card.archive_json ? (JSON.parse(String(card.archive_json)) as Archive) : null;
  const baseSummary = String(snapshot.summary ?? "").trim();
  const finalOpinion = String(card.final_opinion ?? "").trim();
  const summaryText =
    card.status === "submitted" && finalOpinion
      ? `${baseSummary}\n\n已提交意见：\n${finalOpinion}`.trim()
      : baseSummary;

  const warnings: string[] = [];
  let formText = "";
  let policyFormText = "";
  let formTruncated = false;
  let detectedDocNo = archive?.policy?.doc_no?.trim() || "";
  let detectedIssuer = archive?.policy?.issuer?.trim() || (card.sender?.trim() || "");
  const attachments: ExtractedAttachmentPart[] = [];
  const chunks: { unitId: string; text: string; evidence?: object }[] = [];
  if (summaryText) {
    chunks.push({ unitId: "review-summary", text: summaryText });
  }

  try {
    const doc = await app.oa.readDocument(card.request_id, {
      refresh: true,
      formTextChars: FORM_TEXT_BUDGET,
      mode: "api",
    });
    formText = formatFormBody(doc);
    policyFormText = formatPolicyFormBody(doc);
    if (!detectedDocNo) {
      const rawNo = String(doc.other_fields?.["文号"] ?? doc.other_fields?.["来文字号"] ?? doc.fields?.["doc_no"]?.value ?? "").trim();
      if (rawNo && rawNo !== "0") detectedDocNo = rawNo;
    }
    if (!detectedIssuer) {
      const rawSender = String(doc.fields?.["sender"]?.value ?? doc.other_fields?.["来文单位"] ?? "").trim();
      if (rawSender) detectedIssuer = rawSender;
    }
    formTruncated = (doc.form_text ?? "").length >= FORM_TEXT_BUDGET;
    if (formTruncated) {
      warnings.push(`公文表单文字达到 ${FORM_TEXT_BUDGET} 字读取上限，可能存在截断`);
    }
    if (formText) {
      chunks.push({ unitId: "form", text: formText });
    }

    for (const att of doc.attachments) {
      if (!att.downloadable) {
        const reason = "附件无下载链接或不支持直接下载";
        warnings.push(`附件《${att.name}》不可下载`);
        attachments.push({
          attachment_id: att.attachment_id,
          name: att.name,
          field: att.field,
          downloadable: false,
          format: null,
          expected_pages: null,
          unit_count: 0,
          completeness: "failed",
          completeness_reasons: [reason],
          warnings: [],
          chars: 0,
          text: "",
        });
        continue;
      }

      try {
        const snap = await app.attachmentSnapshot(card.request_id, att.attachment_id);
        const r = snap.result;
        const text = formatExtractionUnits(r);
        for (const u of r.units) {
          if (u.text.trim()) {
            chunks.push({
              unitId: `${att.attachment_id}:${u.id}`,
              text: u.text,
              evidence: {
                attachmentId: att.attachment_id,
                attachmentName: att.name,
                ...(u.page !== undefined ? { page: u.page } : {}),
              },
            });
          }
        }
        const hasMissing = r.units.some((u) => u.status === "failed" || u.status === "missing");
        const comp =
          r.completeness === "complete" && hasMissing ? "partial" : r.completeness;
        if (comp !== "complete") {
          const detail = r.completeness_reasons.length ? `（${r.completeness_reasons.join("；")}）` : "";
          warnings.push(`附件《${att.name}》未完整识别${detail}`);
        }
        attachments.push({
          attachment_id: att.attachment_id,
          name: att.name,
          field: att.field,
          downloadable: true,
          format: r.format,
          expected_pages: r.expected_pages,
          unit_count: r.units.length,
          completeness: comp,
          completeness_reasons: r.completeness_reasons,
          warnings: r.warnings,
          chars: text.length,
          text,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`附件《${att.name}》识别失败：${msg}`);
        attachments.push({
          attachment_id: att.attachment_id,
          name: att.name,
          field: att.field,
          downloadable: true,
          format: null,
          expected_pages: null,
          unit_count: 0,
          completeness: "failed",
          completeness_reasons: [msg],
          warnings: [],
          chars: 0,
          text: "",
          error: msg,
        });
      }
    }
  } finally {
    await app.closeOwnedPages(card.request_id).catch(() => undefined);
  }

  const completeness: "complete" | "partial" =
    formTruncated || attachments.some((a) => a.completeness !== "complete") ? "partial" : "complete";

  if (!chunks.length) {
    chunks.push({ unitId: "review-summary", text: card.title });
  }

  const source = app.content.upsertSource({
    kind: "oa",
    namespace: "oa-reviewed-card",
    external_id: String(card.card_id),
    title: String(card.title),
    data_class: "internal",
  });
  const versionId = app.content.saveVersion(
    source.source_id,
    chunks,
    {
      requestId: card.request_id,
      receivedAt: card.received_at,
      cardStatus: card.status,
      formChars: formText.length,
      attachments: attachments.map((a) => ({
        attachment_id: a.attachment_id,
        name: a.name,
        completeness: a.completeness,
        chars: a.chars,
      })),
    },
    completeness,
    "internal",
  );

  const policy_meta: PolicyMetaDraft = {
    doc_no: detectedDocNo,
    issuer: detectedIssuer,
    effective_date: archive?.policy?.effective_date?.trim() || (card.received_at?.slice(0, 10) || ""),
    expiry_date: archive?.policy?.expiry_date?.trim() || "",
    status: "active",
  };

  const assembled_text = assembleOaPublishText({
    summaryText,
    formText,
    attachments,
  });

  const policy_assembled_text = assemblePolicyPublishText({
    policyMeta: policy_meta,
    policyFormText,
    attachments,
  });

  return {
    card_id: card.card_id,
    request_id: card.request_id,
    title: card.title,
    version_id: versionId,
    completeness,
    warnings,
    summary_text: summaryText,
    form: {
      text: formText,
      policy_text: policyFormText,
      chars: formText.length,
      truncated: formTruncated,
    },
    policy_meta,
    attachments,
    assembled_text,
    policy_assembled_text,
  };
}
