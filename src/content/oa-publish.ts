import type { App } from "../app.js";
import type { ExtractionResult } from "../extract/types.js";
import type { DocumentRead } from "../oa/service.js";

export const MAX_OA_RELEASE_TEXT_CHARS = 1_800_000;
export const RELEASE_BODY_LIMIT = 8 * 1024 * 1024;
const FORM_TEXT_BUDGET = 40_000;

export interface OaCardForRelease {
  card_id: string;
  request_id: string;
  title: string;
  status: string;
  archive_status: string | null;
  card_json: string;
  received_at: string | null;
  final_opinion: string | null;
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
    chars: number;
    truncated: boolean;
  };
  attachments: ExtractedAttachmentPart[];
  assembled_text: string;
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
  const baseSummary = String(snapshot.summary ?? "").trim();
  const finalOpinion = String(card.final_opinion ?? "").trim();
  const summaryText =
    card.status === "submitted" && finalOpinion
      ? `${baseSummary}\n\n已提交意见：\n${finalOpinion}`.trim()
      : baseSummary;

  const warnings: string[] = [];
  let formText = "";
  let formTruncated = false;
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

  const assembled_text = assembleOaPublishText({
    summaryText,
    formText,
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
      chars: formText.length,
      truncated: formTruncated,
    },
    attachments,
    assembled_text,
  };
}
