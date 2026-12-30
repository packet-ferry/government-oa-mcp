// 批阅卡片「发布到 Google Docs」独立组件（从原 assistant.js 拆分，不依赖素材与录音模块）。
// 所有业务文本一律经 textContent / value 写入，避免注入。
(() => {
  "use strict";

  async function api(p, body) {
    return window.OA.api("/api/assistant/" + p, body === undefined ? {} : { body });
  }

  function button(label, fn, cls = "") {
    const b = document.createElement("button");
    b.type = "button";
    if (cls) b.className = cls;
    b.textContent = label;
    b.onclick = () =>
      Promise.resolve()
        .then(fn)
        .catch((e) => {
          window.OA?.toast(e.message, true);
        });
    return b;
  }

  function field(parent, label, value, onChange, type = "text") {
    const wrap = document.createElement("label");
    wrap.className = "field";
    wrap.textContent = label;
    const input = document.createElement(type === "textarea" ? "textarea" : "input");
    if (type !== "textarea") input.type = type;
    input.value = value || "";
    input.setAttribute("aria-label", label);
    input.oninput = () => onChange(input.value);
    wrap.append(input);
    parent.append(wrap);
    return input;
  }

  function displayRelease(p) {
    return `${p.collection ? "集合：" + p.collection + "\n" : ""}标题：${p.title}\n时间：${p.time}\n业务分类：${(p.domains || []).join("、")}\n来源：${p.source}\n关键词：${(p.keywords || []).join("、")}\n\n${p.text}`;
  }

  async function watchSync(jobId, notice) {
    for (let attempt = 0; attempt < 30 && notice.isConnected; attempt++) {
      const result = await api("sync-status/" + jobId);
      if (result.status === "synced") {
        notice.textContent = "已同步到 Google Docs。";
        for (const volume of result.volumes || []) {
          const link = document.createElement("a");
          link.href = "https://docs.google.com/document/d/" + encodeURIComponent(volume.document_id) + "/edit";
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = "打开第 " + volume.seq + " 卷";
          notice.append(" ", link);
        }
        return;
      }
      if (["failed", "uncertain"].includes(result.status)) {
        notice.textContent = "同步需要检查" + (result.error_code ? "（" + result.error_code + "）" : "。");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    notice.textContent = "同步仍在后台进行，可稍后在「知识库 → Google Docs 云端分卷」查看。";
  }

  function releaseApproval(label, releaseId, hash, existingJobId) {
    const notice = document.createElement("p");
    notice.className = "small muted";
    notice.setAttribute("role", "status");
    async function showProgress(jobId) {
      notice.textContent = "已加入同步队列，正在等待 Google Docs…";
      if (!jobId) return;
      try {
        await watchSync(jobId, notice);
      } catch {
        notice.textContent = "暂时无法读取同步状态，可稍后在「知识库 → 云端分卷」查看。";
      }
    }
    const approve = button(label, async () => {
      approve.disabled = true;
      notice.textContent = "正在提交同步任务…";
      let job;
      try {
        job = await api("releases/approve", { release_id: releaseId, hash });
      } catch (error) {
        approve.disabled = false;
        notice.textContent = "提交失败：" + error.message;
        return;
      }
      await showProgress(job?.job_id);
    });
    if (existingJobId) {
      approve.hidden = true;
      queueMicrotask(() => void showProgress(existingJobId));
    }
    return [approve, notice];
  }

  const oaExtractCache = new Map();
  const SENSITIVE_HINT_RE = /(?:Bearer\s|[?&](?:token|auth|session)=|\/Users\/|\b(?:10\.|192\.168\.)\d+\.)/i;

  function attStatusText(att) {
    if (!att.downloadable) return ["不可下载", "failed"];
    if (att.completeness === "complete") return ["完整识别", "ready"];
    if (att.completeness === "partial") return ["部分识别", "unknown"];
    if (att.completeness === "failed") return ["识别失败", "failed"];
    return ["完整性未知", "unknown"];
  }

  const POLICY_STATUS_LABELS = {
    active: "现行有效",
    expired: "已过有效期",
    superseded: "已被替代",
    repealed: "已废止",
  };

  function assembleOaDraftText(bundle, sel, policyMeta) {
    const sections = [];
    if (policyMeta) {
      const metaLines = [];
      if (policyMeta.doc_no && policyMeta.doc_no.trim() && policyMeta.doc_no.trim() !== "0") {
        metaLines.push("发文字号：" + policyMeta.doc_no.trim());
      }
      if (policyMeta.issuer && policyMeta.issuer.trim()) {
        metaLines.push("发文机关：" + policyMeta.issuer.trim());
      }
      if (policyMeta.effective_date && policyMeta.effective_date.trim()) {
        metaLines.push("生效日期：" + policyMeta.effective_date.trim());
      }
      if (policyMeta.expiry_date && policyMeta.expiry_date.trim()) {
        metaLines.push("有效期至：" + policyMeta.expiry_date.trim());
      }
      metaLines.push("效力状态：" + (POLICY_STATUS_LABELS[policyMeta.status] || "现行有效"));
      sections.push("【政策要素】\n" + metaLines.join("\n"));
    }
    if (sel.summary && bundle.summary_text && bundle.summary_text.trim()) {
      sections.push("【政策要点】\n" + bundle.summary_text.trim());
    }
    const formText = (bundle.form && (bundle.form.policy_text || bundle.form.text)) || "";
    if (sel.form && formText.trim()) {
      sections.push("【政策正文】\n" + formText.trim());
    }
    (bundle.attachments || []).forEach((att, idx) => {
      if (!sel.attachments.has(att.attachment_id)) return;
      const [label] = attStatusText(att);
      const pageInfo = att.expected_pages ? ` · ${att.expected_pages} 页` : "";
      const head = `【附件 ${idx + 1}：${att.name}（${label}${pageInfo}）】`;
      const parts = [];
      if (att.completeness !== "complete" && att.completeness_reasons && att.completeness_reasons.length) {
        parts.push("说明：" + att.completeness_reasons.join("；"));
      }
      parts.push((att.text || "").trim() || "（未能识别到文字内容）");
      sections.push(head + "\n" + parts.join("\n"));
    });
    return sections.join("\n\n");
  }

  function oaCardPublication(parent, card) {
    if (!card.card || card.archive_status === "excluded" || !["ready", "submit_failed", "submitted"].includes(card.status)) return;
    const box = document.createElement("details");
    box.open = true;
    const heading = document.createElement("summary");
    heading.textContent = "手动归入《政策与办事依据》";
    const note = document.createElement("p");
    note.className = "small muted";
    note.textContent =
      "提示：本件批办提交后会自动将轻量经办记录写入《OA 公文与办理记录》。若本文件属于政策、规章制度或办事依据，请在此核对效力状态与完整正文/附件全文，手动归入《政策与办事依据》（自动过滤 OA 流程杂项）。";

    const extractBox = document.createElement("div");
    extractBox.className = "oa-pub-extract";
    const extractHead = document.createElement("div");
    extractHead.className = "oa-pub-extract-head";
    const extractTitle = document.createElement("strong");
    extractTitle.textContent = "政策正文与全部附件文本化";
    const extractBtn = button("重新识别正文与附件", () => void runExtract(true), "ghost small-btn");
    extractHead.append(extractTitle, extractBtn);
    const extractStatus = document.createElement("p");
    extractStatus.className = "small muted";
    extractStatus.setAttribute("role", "status");
    extractStatus.style.margin = "6px 0 0";
    const partsWrap = document.createElement("div");
    partsWrap.className = "oa-pub-parts";
    extractBox.append(extractHead, extractStatus, partsWrap);

    const fields = document.createElement("div");
    const preview = document.createElement("div");
    const stateEl = document.createElement("p");
    stateEl.className = "small muted";
    stateEl.setAttribute("role", "status");
    let revision = 0;
    let extracted = null;
    let extracting = false;
    const selection = { summary: false, form: true, attachments: new Set() };

    const statsEl = document.createElement("p");
    statsEl.className = "small muted";
    statsEl.style.margin = "-4px 0 10px";
    const warnEl = document.createElement("p");
    warnEl.className = "small warn";
    warnEl.hidden = true;
    warnEl.style.margin = "0 0 10px";

    const updateTextStats = () => {
      const len = content.value.length;
      const blocks = Math.max(1, Math.ceil(len / 50000));
      statsEl.textContent = `当前入库全文：${len.toLocaleString("zh-CN")} 字（预计分 ${blocks} 块写入《政策与办事依据》）`;
      const hasSensitive = SENSITIVE_HINT_RE.test(content.value);
      warnEl.hidden = !hasSensitive;
      warnEl.textContent = hasSensitive
        ? "提示：正文疑似包含内网地址、本地路径或凭据线索，生成预览时将被安全策略拦截，请先在上方删改脱敏。"
        : "";
    };

    const changed = () => {
      revision += 1;
      preview.replaceChildren();
      updateTextStats();
    };

    const targetCollection = "政策与办事依据";
    const colBadge = document.createElement("p");
    colBadge.className = "small";
    colBadge.style.margin = "0 0 8px";
    colBadge.textContent = "目标集合：政策与办事依据（完整正文 + 全部附件全文 + 效力状态）";
    fields.append(colBadge);

    const policyStatusWrap = document.createElement("label");
    policyStatusWrap.className = "field";
    policyStatusWrap.textContent = "政策效力状态";
    const policyStatus = document.createElement("select");
    for (const [val, label] of Object.entries(POLICY_STATUS_LABELS)) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = label;
      policyStatus.append(opt);
    }
    policyStatus.value = "active";
    policyStatus.onchange = () => { applyAssembled(); };
    policyStatusWrap.append(policyStatus);
    fields.append(policyStatusWrap);

    const initPolicy = card.archive?.policy || {};
    const title = field(fields, "政策标题", card.title, changed);
    const docNo = field(fields, "发文字号", initPolicy.doc_no || "", () => applyAssembled());
    const source = field(fields, "发文机关", initPolicy.issuer || card.sender || "", () => applyAssembled());
    const time = field(fields, "成文/生效日期", initPolicy.effective_date || (card.received_at || "").slice(0, 10), () => applyAssembled());
    const expiryDate = field(fields, "有效期至（可选）", initPolicy.expiry_date || "", () => applyAssembled());
    const domains = field(fields, "业务分类（顿号分隔）", (card.archive?.domains ?? []).join("、"), changed);
    const keywords = field(fields, "关键词（顿号分隔）", initPolicy.doc_no || "", changed);
    const initial = "";
    const content = field(fields, "政策入库全文（不含 OA 流程杂项，含完整正文与附件）", initial, changed, "textarea");
    content.rows = 12;
    fields.append(statsEl, warnEl);
    updateTextStats();

    const currentPolicyMeta = () => ({
      doc_no: docNo.value,
      issuer: source.value,
      effective_date: time.value,
      expiry_date: expiryDate.value,
      status: policyStatus.value,
    });

    const applyAssembled = () => {
      if (!extracted) return;
      const next = assembleOaDraftText(extracted, selection, currentPolicyMeta());
      content.value = next || initial;
      changed();
    };

    const renderParts = (bundle) => {
      partsWrap.replaceChildren();
      const addCheck = (labelText, metaText, badgeInfo, checked, onToggle) => {
        const row = document.createElement("label");
        row.className = "oa-pub-part-row";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = checked;
        cb.onchange = () => {
          onToggle(cb.checked);
          applyAssembled();
        };
        const info = document.createElement("div");
        info.className = "oa-pub-part-info";
        const top = document.createElement("div");
        top.className = "oa-pub-part-top";
        const nameSpan = document.createElement("span");
        nameSpan.className = "oa-pub-part-name";
        nameSpan.textContent = labelText;
        top.append(nameSpan);
        if (badgeInfo) {
          const b = document.createElement("span");
          b.className = "badge " + badgeInfo[1];
          b.textContent = badgeInfo[0];
          top.append(b);
        }
        info.append(top);
        if (metaText) {
          const m = document.createElement("div");
          m.className = "small muted";
          m.textContent = metaText;
          info.append(m);
        }
        row.append(cb, info);
        partsWrap.append(row);
      };

      addCheck(
        "批阅摘要与意见",
        `${(bundle.summary_text || "").length.toLocaleString("zh-CN")} 字`,
        null,
        selection.summary,
        (v) => { selection.summary = v; },
      );

      const formChars = bundle.form?.chars || 0;
      addCheck(
        "公文正文表单",
        formChars
          ? `${formChars.toLocaleString("zh-CN")} 字${bundle.form?.truncated ? "（已达单次读取上限）" : ""}`
          : "未提取到额外表单正文",
        formChars ? [bundle.form?.truncated ? "可能截断" : "已提取", bundle.form?.truncated ? "unknown" : "ready"] : null,
        selection.form,
        (v) => { selection.form = v; },
      );

      const atts = bundle.attachments || [];
      if (!atts.length) {
        const empty = document.createElement("p");
        empty.className = "small muted";
        empty.style.margin = "4px 0 0";
        empty.textContent = "该公文无附件。";
        partsWrap.append(empty);
      } else {
        atts.forEach((att, idx) => {
          const badgeInfo = attStatusText(att);
          const metaParts = [];
          if (att.format) metaParts.push(att.format.toUpperCase());
          if (att.expected_pages) metaParts.push(`${att.expected_pages} 页`);
          metaParts.push(`${(att.chars || 0).toLocaleString("zh-CN")} 字`);
          if (att.completeness !== "complete" && att.completeness_reasons && att.completeness_reasons.length) {
            metaParts.push(att.completeness_reasons.join("；"));
          }
          addCheck(
            `附件 ${idx + 1}：${att.name}`,
            metaParts.join(" · "),
            badgeInfo,
            selection.attachments.has(att.attachment_id),
            (v) => {
              if (v) selection.attachments.add(att.attachment_id);
              else selection.attachments.delete(att.attachment_id);
            },
          );
        });
      }
    };

    const hydrateBundle = (bundle) => {
      extracted = bundle;
      if (bundle.policy_meta) {
        if (!docNo.value && bundle.policy_meta.doc_no) docNo.value = bundle.policy_meta.doc_no;
        if (!source.value && bundle.policy_meta.issuer) source.value = bundle.policy_meta.issuer;
        if (!time.value && bundle.policy_meta.effective_date) time.value = bundle.policy_meta.effective_date;
        if (!expiryDate.value && bundle.policy_meta.expiry_date) expiryDate.value = bundle.policy_meta.expiry_date;
        if (!keywords.value && bundle.policy_meta.doc_no) keywords.value = bundle.policy_meta.doc_no;
      }
      selection.summary = false;
      const pFormText = (bundle.form && (bundle.form.policy_text || bundle.form.text)) || "";
      selection.form = Boolean(pFormText.trim());
      selection.attachments = new Set(
        (bundle.attachments || [])
          .filter((a) => a.chars > 0)
          .map((a) => a.attachment_id),
      );
      const attCount = (bundle.attachments || []).length;
      const okCount = (bundle.attachments || []).filter((a) => a.completeness === "complete").length;
      if (attCount === 0) {
        extractStatus.textContent = "已清洗提取政策正文（无附件），并自动填入下方入库全文。";
      } else if (bundle.completeness === "complete") {
        extractStatus.textContent = `已完整识别政策正文与全部 ${attCount} 个附件文本，并自动填入下方入库全文。`;
      } else {
        extractStatus.textContent = `已识别政策正文与 ${okCount}/${attCount} 个完整附件；部分附件未完整读取，请核对下方标记。`;
      }
      renderParts(bundle);
      applyAssembled();
    };

    const cacheKey = `${card.card_id}:${card.status}`;
    const items = (input) => input.value.split(/[、，,]/).map((x) => x.trim()).filter(Boolean);
    const prepare = button("预览政策入库内容", async () => {
      const stamp = revision;
      prepare.disabled = true;
      preview.replaceChildren();
      stateEl.textContent = "正在生成入库预览…";
      try {
        const reply = await api("releases/prepare-oa-card", {
          card_id: card.card_id,
          ...(extracted?.version_id ? { version_id: extracted.version_id } : {}),
          payload: {
            collection: targetCollection,
            title: title.value,
            time: time.value,
            source: source.value || "政策文件",
            domains: items(domains),
            keywords: items(keywords),
            text: content.value,
          },
        });
        if (stamp !== revision) {
          stateEl.textContent = "字段已修改，请重新预览。";
          return;
        }
        const pre = document.createElement("pre");
        pre.className = "mat-transcript";
        pre.textContent = displayRelease(reply.payload);
        preview.append(...releaseApproval("确认同步到 Google Docs", reply.release_id, reply.hash), pre);
        stateEl.textContent = "请核对预览，再确认同步。";
      } catch (error) {
        stateEl.textContent = "无法生成预览：" + error.message;
      } finally {
        prepare.disabled = extracting;
      }
    });

    async function runExtract(force) {
      if (extracting) return;
      if (!force && oaExtractCache.has(cacheKey)) {
        hydrateBundle(oaExtractCache.get(cacheKey));
        return;
      }
      extracting = true;
      extractBtn.disabled = true;
      prepare.disabled = true;
      extractStatus.textContent = "正在识别公文正文与全部附件，请稍候…";
      partsWrap.replaceChildren();
      try {
        const bundle = await api("releases/extract-oa-card", { card_id: card.card_id });
        oaExtractCache.set(cacheKey, bundle);
        if (!box.isConnected) return;
        hydrateBundle(bundle);
      } catch (error) {
        if (!box.isConnected) return;
        extractStatus.textContent = "自动识别正文与附件失败：" + error.message + "（当前仅预填批阅摘要，可点击右上角重试或手动补充正文）";
      } finally {
        extracting = false;
        if (box.isConnected) {
          extractBtn.disabled = false;
          prepare.disabled = false;
        }
      }
    }

    box.append(heading, note, extractBox, fields, prepare, stateEl, preview);
    parent.append(box);
    void runExtract(false);
  }

  window.OADocsPublish = { oaCardPublication };
})();
