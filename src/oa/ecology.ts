// 泛微 e-cology 9 接口数据解析（纯函数）。字段与结构来自 2026-10-14 现场只读探查：
//   POST /api/workflow/reqform/loadForm        表单：params / maindata / tableInfo.main.fieldinfomap
//   POST /api/workflow/reqform/getRequestLogList 签字意见：loglist（新→旧）
//   POST /api/workflow/reqform/rightMenu        可用操作：rightMenus[].menuName
//   POST /api/ec/dev/table/datas / counts       待办列表分页数据与总数（listDoing 页）
// 内部接口不是公开契约，版本升级后可能变化；解析失败时返回 null 并由调用方回退到 DOM。

export interface BrowserDocItem {
  id?: string | number;
  docid?: string | number;
  name?: string;
  suff?: string;
}

export interface LoadForm {
  params?: Record<string, unknown>;
  maindata?: Record<string, { value?: unknown; specialobj?: ({ filedatas?: FileData[]; replaceDatas?: BrowserDocItem[] } & Record<string, unknown>) | BrowserDocItem[] }>;
  tableInfo?: { main?: { fieldinfomap?: Record<string, FieldInfo> } };
}

export interface FieldInfo {
  fieldlabel?: string;
  fieldname?: string;
  htmltype?: number | string;
  detailtype?: number | string;
}

export interface FileData {
  imagefileid?: string;
  fileid?: string;
  filename?: string;
  fileExtendName?: string;
  filesize?: string;
  loadlink?: string;
  filelink?: string;
  uploaddate?: string;
  isDoc?: string;
}

export interface LogItem {
  logid?: string;
  displayid?: string;
  displayname?: string;
  displaydepname?: string;
  log_nodename?: string;
  log_operatedate?: string;
  log_operatetime?: string;
  log_remarkHtml?: string;
  operationname?: string;
}

export interface ParsedAttachment {
  source_id: string; // file:<imagefileid>
  name: string;
  field_label: string;
  size_text: string | null;
  uploaded_at: string | null;
  download_link: string | null; // 带签名参数，只在内存中使用
  view_link: string | null; // 查看器页面（index2file.jsp），同样带签名参数
}

export interface ParsedOpinion {
  log_id: string | null;
  user_id: string | null;
  user: string | null;
  department: string | null;
  node: string | null;
  operation: string | null;
  at: string | null;
  text: string;
}

/** OA 意见中常见的命名实体（2026-10-15 现场：中文引号存为 &ldquo; &rdquo;） */
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  ldquo: "\u201C", rdquo: "\u201D", lsquo: "\u2018", rsquo: "\u2019",
  mdash: "\u2014", ndash: "\u2013", hellip: "\u2026", middot: "\u00B7",
  times: "\u00D7", divide: "\u00F7", yen: "\u00A5", deg: "\u00B0", plusmn: "\u00B1",
  laquo: "\u00AB", raquo: "\u00BB", bull: "\u2022", permil: "\u2030", ensp: " ", emsp: " ", thinsp: " ",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return NAMED_ENTITIES[e] ?? NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function htmlToText(html: unknown): string {
  if (typeof html !== "string") return "";
  const text = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(text)
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function formRequestId(lf: LoadForm | null | undefined): string | null {
  const v = lf?.params?.["requestid"];
  return v === undefined || v === null ? null : String(v);
}

/** 文本类字段（htmltype 1/2）直接取值；浏览框/选择框（3/5）的值是 ID，显示文字需从页面取。 */
export function textFields(lf: LoadForm): Record<string, { label: string; value: string; field: string }> {
  const out: Record<string, { label: string; value: string; field: string }> = {};
  const infos = lf.tableInfo?.main?.fieldinfomap ?? {};
  for (const [fid, info] of Object.entries(infos)) {
    const label = String(info.fieldlabel ?? info.fieldname ?? fid).trim();
    const ht = String(info.htmltype ?? "");
    const v = lf.maindata?.[`field${fid}`]?.value;
    if ((ht === "1" || ht === "2") && typeof v === "string" && v.trim()) out[label] = { label, value: htmlToText(v), field: `field${fid}` };
  }
  return out;
}

export function attachments(lf: LoadForm): ParsedAttachment[] {
  const out: ParsedAttachment[] = [];
  const seen = new Set<string>();
  const infos = lf.tableInfo?.main?.fieldinfomap ?? {};
  const reqId = formRequestId(lf);
  for (const [key, f] of Object.entries(lf.maindata ?? {})) {
    const fid = key.replace(/^field/, "");
    const info = infos[fid];
    const label = String(info?.fieldlabel ?? key);
    const sp = f?.specialobj;

    // 1. 附件上传字段（htmltype=6，specialobj.filedatas）
    const files = !Array.isArray(sp) ? sp?.filedatas : undefined;
    if (Array.isArray(files)) {
      for (const d of files) {
        const id = d.imagefileid ?? d.fileid;
        if (!id || !d.filename) continue;
        const sourceId = `file:${id}`;
        if (seen.has(sourceId)) continue;
        seen.add(sourceId);
        out.push({
          source_id: sourceId,
          name: d.filename,
          field_label: label,
          size_text: d.filesize ?? null,
          uploaded_at: d.uploaddate ?? null,
          download_link: typeof d.loadlink === "string" && d.loadlink ? d.loadlink : null,
          view_link: typeof d.filelink === "string" && d.filelink ? d.filelink : null,
        });
      }
      continue;
    }

    // 2. 文档浏览框字段（htmltype=3, detailtype=9 单文档 / 37 多文档；如“正文”“正文字段”）
    const ht = String(info?.htmltype ?? "");
    const dt = String(info?.detailtype ?? "");
    if (ht === "3" && (dt === "9" || dt === "37")) {
      const items: BrowserDocItem[] = Array.isArray(sp)
        ? sp
        : Array.isArray(sp?.replaceDatas)
          ? sp.replaceDatas
          : [];
      const docEntries: { id: string; name: string }[] = [];
      for (const it of items) {
        const rawId = it.id ?? it.docid;
        if (rawId === undefined || rawId === null) continue;
        const id = String(rawId).trim();
        if (!/^\d+$/.test(id)) continue;
        const baseName = String(it.name ?? "").trim() || `${label || "正文文档"}-${id}`;
        const suff = typeof it.suff === "string" ? it.suff.trim() : "";
        const name = suff && !baseName.toLowerCase().endsWith(suff.toLowerCase()) ? `${baseName}${suff}` : baseName;
        docEntries.push({ id, name });
      }
      // specialobj 为空但 value 里有逗号分隔的 docid 时兜底
      if (docEntries.length === 0 && typeof f?.value === "string" && f.value.trim()) {
        for (const rawId of f.value.split(",")) {
          const id = rawId.trim();
          if (/^\d+$/.test(id)) docEntries.push({ id, name: `${label || "正文文档"}-${id}` });
        }
      }
      for (const doc of docEntries) {
        const sourceId = `doc:${doc.id}`;
        if (seen.has(sourceId)) continue;
        seen.add(sourceId);
        out.push({
          source_id: sourceId,
          name: doc.name,
          field_label: label,
          size_text: null,
          uploaded_at: null,
          download_link: null, // 由 /api/doc/detail/basicInfo 按需解析
          view_link: reqId ? `/spa/document/index.jsp?id=${doc.id}&isrequest=1&requestid=${reqId}` : `/spa/document/index.jsp?id=${doc.id}`,
        });
      }
    }
  }
  return out;
}

/**
 * 解析泛微 /api/doc/detail/basicInfo 返回的正文下载与查看链接。
 * 现场校准（2026-12-31）：rightMenus 中 type="BTN_DOWNLOAD" 的 params 含 "download=1&fileid=<id>"。
 */
export function docBasicInfoLinks(
  basicInfo: unknown,
  requestId: string,
): { downloadLink: string | null; viewLink: string | null; fileId: string | null } {
  if (!basicInfo || typeof basicInfo !== "object") return { downloadLink: null, viewLink: null, fileId: null };
  const obj = basicInfo as {
    mainimagefile?: unknown;
    rightMenus?: Array<{ type?: unknown; menuName?: unknown; params?: unknown }>;
  };
  let paramsStr: string | null = null;
  let fileId: string | null = null;
  if (Array.isArray(obj.rightMenus)) {
    const dl =
      obj.rightMenus.find((m) => m.type === "BTN_DOWNLOAD" && typeof m.params === "string" && m.params.trim()) ??
      obj.rightMenus.find((m) => typeof m.menuName === "string" && m.menuName.includes("下载") && typeof m.params === "string" && m.params.trim());
    if (dl && typeof dl.params === "string") {
      paramsStr = dl.params.trim().replace(/^\?/, "");
      const sp = new URLSearchParams(paramsStr);
      const fid = sp.get("fileid") ?? sp.get("imagefileid") ?? sp.get("imagefileId");
      if (fid && /^\d+$/.test(fid)) fileId = fid;
    }
  }
  if (!fileId && (typeof obj.mainimagefile === "string" || typeof obj.mainimagefile === "number")) {
    const mf = String(obj.mainimagefile).trim();
    if (/^\d+$/.test(mf)) fileId = mf;
  }
  if (!paramsStr && !fileId) return { downloadLink: null, viewLink: null, fileId: null };
  const sp = new URLSearchParams(paramsStr ?? "");
  if (!sp.has("download")) sp.set("download", "1");
  if (fileId && !sp.has("fileid") && !sp.has("imagefileid")) sp.set("fileid", fileId);
  if (requestId && !sp.has("requestid")) sp.set("requestid", requestId);
  const downloadLink = `/weaver/weaver.file.FileDownload?${sp.toString()}`;
  const viewLink = fileId ? `/spa/document/index2file.jsp?imagefileId=${fileId}&requestid=${requestId}` : null;
  return { downloadLink, viewLink, fileId };
}

export function opinions(logs: LogItem[] | null | undefined): ParsedOpinion[] {
  return (logs ?? []).map((l) => ({
    log_id: l.logid ?? null,
    user_id: l.displayid ?? null,
    user: l.displayname ?? null,
    department: l.displaydepname ?? null,
    node: l.log_nodename ?? null,
    operation: l.operationname ?? null,
    at: l.log_operatedate ? `${l.log_operatedate} ${l.log_operatetime ?? ""}`.trim() : null,
    text: htmlToText(l.log_remarkHtml),
  }));
}

export function menuNames(rightMenu: { rightMenus?: { menuName?: string }[] } | null | undefined): string[] | null {
  if (!rightMenu?.rightMenus) return null;
  return rightMenu.rightMenus.map((m) => String(m.menuName ?? "").replace(/\s+/g, "")).filter(Boolean);
}

export interface ListRow {
  request_id: string;
  title: string;
  received_at: string | null;
  sender: string | null;
  current_node: string | null;
}

export function listRows(datas: Record<string, unknown>[] | null | undefined): ListRow[] {
  return (datas ?? [])
    .map((d) => ({
      request_id: String(d["requestid"] ?? ""),
      title: htmlToText(d["requestnamespan"] ?? d["requestname"]),
      received_at: [d["receivedate"], d["receivetime"]].filter((x) => typeof x === "string" && x).join(" ") || null,
      sender: htmlToText(d["createrspan"]) || null,
      current_node: htmlToText(d["currentnodeidspan"]) || null,
    }))
    .filter((r) => /^\d{4,12}$/.test(r.request_id));
}

/** 门户计数文字：“99+”只是下限，不当作准确总数。 */
export function parseBadge(text: string | null): { exact: number | null; text: string | null } {
  if (!text) return { exact: null, text: null };
  const m = /(\d{1,5})(\+?)/.exec(text);
  if (!m) return { exact: null, text };
  return m[2] ? { exact: null, text: `${m[1]}+` } : { exact: Number(m[1]), text: m[1]! };
}
