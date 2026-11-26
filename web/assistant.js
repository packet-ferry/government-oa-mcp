// 第三阶段：素材与录音工作台（自动加载 + 统一导入弹窗 + 主从视图 + 4 步 Stepper 去套娃）。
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

  function displayVersion(v) {
    return v.title + "\n\n" + (v.chunks || []).map((c) => `[${c.unit_id}] ${c.raw_text}`).join("\n\n");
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

  function assembleOaDraftText(bundle, sel) {
    const sections = [];
    if (sel.summary && bundle.summary_text && bundle.summary_text.trim()) {
      sections.push("【批阅摘要】\n" + bundle.summary_text.trim());
    }
    if (sel.form && bundle.form && bundle.form.text && bundle.form.text.trim()) {
      sections.push("【公文正文】\n" + bundle.form.text.trim());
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

  // ---------- 供「批阅」页子页签调用的 OA 卡片发布组件 ----------
  function oaCardPublication(parent, card) {
    if (!card.card || card.archive_status === "excluded" || !["ready", "submit_failed", "submitted"].includes(card.status)) return;
    const box = document.createElement("details");
    const heading = document.createElement("summary");
    heading.textContent = "整理并发布到 Google Docs";
    const note = document.createElement("p");
    note.className = "small muted";
    note.textContent = "将自动识别公文正文与全部附件并拼入发布正文（支持超长多附件自动分块与分卷）；请核对完整度与敏感信息后再同步。";

    const extractBox = document.createElement("div");
    extractBox.className = "oa-pub-extract";
    const extractHead = document.createElement("div");
    extractHead.className = "oa-pub-extract-head";
    const extractTitle = document.createElement("strong");
    extractTitle.textContent = "正文与附件识别";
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
    const selection = { summary: true, form: true, attachments: new Set() };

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
      statsEl.textContent = `当前发布正文：${len.toLocaleString("zh-CN")} 字（预计分 ${blocks} 块写入 Google Docs）`;
      const hasSensitive = SENSITIVE_HINT_RE.test(content.value);
      warnEl.hidden = !hasSensitive;
      warnEl.textContent = hasSensitive
        ? "提示：正文疑似包含内网地址、本地路径或凭据线索，生成发布预览时将被安全策略拦截，请先在上方删改脱敏。"
        : "";
    };

    const changed = () => {
      revision += 1;
      preview.replaceChildren();
      updateTextStats();
    };

    const collectionLabel = document.createElement("label");
    collectionLabel.className = "field";
    collectionLabel.textContent = "发布集合";
    const collection = document.createElement("select");
    for (const name of ["政策与办事依据", "OA 公文与办理记录"]) {
      const option = document.createElement("option");
      option.value = option.textContent = name;
      collection.append(option);
    }
    collection.value = card.archive?.handling?.includes("policy") ? "政策与办事依据" : "OA 公文与办理记录";
    collection.onchange = changed;
    collectionLabel.append(collection);
    fields.append(collectionLabel);
    const title = field(fields, "标题", card.title, changed);
    const time = field(fields, "时间", card.received_at, changed);
    const source = field(fields, "来源", card.sender || "OA 公文", changed);
    const domains = field(fields, "业务分类（顿号分隔）", (card.archive?.domains ?? []).join("、"), changed);
    const keywords = field(fields, "关键词（顿号分隔）", "", changed);
    const summary = card.card.summary;
    const initial = card.status === "submitted" && card.final_opinion ? summary + "\n\n已提交意见：\n" + card.final_opinion : summary;
    const content = field(fields, "发布正文（含正文与附件）", initial, changed, "textarea");
    content.rows = 12;
    fields.append(statsEl, warnEl);
    updateTextStats();

    const applyAssembled = () => {
      if (!extracted) return;
      const next = assembleOaDraftText(extracted, selection);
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
      selection.summary = Boolean(bundle.summary_text && bundle.summary_text.trim());
      selection.form = Boolean(bundle.form && bundle.form.chars > 0);
      selection.attachments = new Set(
        (bundle.attachments || [])
          .filter((a) => a.chars > 0)
          .map((a) => a.attachment_id),
      );
      const attCount = (bundle.attachments || []).length;
      const okCount = (bundle.attachments || []).filter((a) => a.completeness === "complete").length;
      if (attCount === 0) {
        extractStatus.textContent = "已识别公文正文（该公文无附件），并自动填入下方发布正文。";
      } else if (bundle.completeness === "complete") {
        extractStatus.textContent = `已完整识别公文正文与全部 ${attCount} 个附件，并自动填入下方发布正文。`;
      } else {
        extractStatus.textContent = `已识别公文正文与 ${okCount}/${attCount} 个完整附件；部分附件未完整读取，请核对下方标记。`;
      }
      renderParts(bundle);
      applyAssembled();
    };

    const cacheKey = `${card.card_id}:${card.status}`;
    const items = (input) => input.value.split(/[、，,]/).map((x) => x.trim()).filter(Boolean);
    const prepare = button("预览发布内容", async () => {
      const stamp = revision;
      prepare.disabled = true;
      preview.replaceChildren();
      stateEl.textContent = "正在生成发布预览…";
      try {
        const reply = await api("releases/prepare-oa-card", {
          card_id: card.card_id,
          ...(extracted?.version_id ? { version_id: extracted.version_id } : {}),
          payload: {
            collection: collection.value,
            title: title.value,
            time: time.value,
            source: source.value,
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

  // ---------- 草稿编辑器 ----------
  function editDraft(parent, draft) {
    field(parent, "摘要", draft.summary, (v) => (draft.summary = v), "textarea");
    for (const t of draft.tasks || []) {
      const box = document.createElement("fieldset");
      const legend = document.createElement("legend");
      legend.textContent = "交办事项";
      box.append(legend);
      field(box, "事项", t.item, (v) => (t.item = v));
      field(box, "责任单位（顿号分隔）", (t.units || []).join("、"), (v) => (t.units = v.split(/[、,，]/).map((x) => x.trim()).filter(Boolean)));
      field(box, "完成日期", t.deadline, (v) => (t.deadline = v || null), "date");
      const quote = document.createElement("p");
      quote.className = "small muted";
      quote.textContent = "原文依据：" + (t.quote || "—");
      box.append(quote);
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = !t.uncertain;
      cb.onchange = () => (t.uncertain = !cb.checked);
      const label = document.createElement("label");
      label.className = "check";
      label.append(cb, "已核对责任与期限");
      box.append(label);
      parent.append(box);
    }
    for (const m of draft.meetings || []) {
      const box = document.createElement("fieldset");
      const legend = document.createElement("legend");
      legend.textContent = "会议安排";
      box.append(legend);
      field(box, "会议名称", m.title, (v) => (m.title = v));
      field(box, "会议日期", m.date, (v) => (m.date = v || null), "date");
      field(box, "开始时间（含时区）", m.startAt, (v) => (m.startAt = v || null));
      field(box, "结束时间（含时区）", m.endAt, (v) => (m.endAt = v || null));
      const quote = document.createElement("p");
      quote.className = "small muted";
      quote.textContent = "原文依据：" + (m.quote || "—");
      box.append(quote);
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = !m.uncertain;
      cb.onchange = () => (m.uncertain = !cb.checked);
      const label = document.createElement("label");
      label.className = "check";
      label.append(cb, "已核对会议安排");
      box.append(label);
      parent.append(box);
    }
    for (const note of [...(draft.needsHumanCheck || [])]) {
      const label = document.createElement("label");
      label.className = "check";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.onchange = () => {
        draft.needsHumanCheck = cb.checked ? draft.needsHumanCheck.filter((x) => x !== note) : [...draft.needsHumanCheck, note];
      };
      label.append(cb, "已核对：" + note);
      parent.append(label);
    }
    return () => draft;
  }

  // ---------- 状态与主面板 ----------
  const panel = document.createElement("section");
  panel.className = "assistant-panel view-assistant";
  panel.id = "view-assistant";

  let data = { collections: [], contents: [], drafts: [], releases: [] };
  let filter = "all"; // all | transcript | draft | release
  let selectedKey = null; // "content:<version_id>" | "draft:<draft_id>" | "release:<release_id>"
  let activeStep = 1;
  let mobileDetailOpen = false;
  let loadedOnce = false;

  const versionCache = new Map();
  const analysisCache = new Map();
  const pubFormCache = new Map();

  function allItems() {
    const out = [];
    for (const d of data.drafts || []) {
      out.push({ key: `draft:${d.draft_id}`, type: "draft", badge: "待核对草稿", badgeCls: "unknown", title: `提取草稿 ${d.draft_id}`, sub: `状态：${d.status}`, raw: d });
    }
    for (const r of data.releases || []) {
      out.push({ key: `release:${r.release_id}`, type: "release", badge: "待发布草稿", badgeCls: "ready", title: `发布草稿 ${r.release_id}`, sub: `状态：${r.status}`, raw: r });
    }
    for (const c of data.contents || []) {
      const isTr = c.kind === "audio" || c.kind === "feishu-minutes";
      out.push({
        key: `content:${c.version_id}`,
        type: isTr ? "transcript" : "content",
        badge: c.kind === "feishu-minutes" ? "飞书妙记" : c.kind === "audio" ? "离线录音" : "归档素材",
        badgeCls: isTr ? "ready" : "",
        title: c.title,
        sub: [c.publication?.time, c.collection, c.data_class].filter(Boolean).join(" · "),
        raw: c,
      });
    }
    return out;
  }

  function filteredItems() {
    const items = allItems();
    if (filter === "transcript") return items.filter((x) => x.type === "transcript");
    if (filter === "draft") return items.filter((x) => x.type === "draft");
    if (filter === "release") return items.filter((x) => x.type === "release");
    return items;
  }

  // ---------- 统一导入弹窗（4 Tab） ----------
  function openImportModal() {
    let tab = "local";
    const body = document.createElement("div");

    function renderImport() {
      body.textContent = "";
      const tabs = document.createElement("div");
      tabs.className = "seg-group mat-import-tabs";
      for (const [k, label] of [
        ["local", "本地离线转写"],
        ["feishu", "飞书妙记"],
        ["inbox", "扫描目录"],
        ["gemini", "Gemini 云端转写"],
      ]) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = `seg-tab${tab === k ? " active" : ""}`;
        b.dataset.importTab = k;
        b.textContent = label;
        b.addEventListener("click", () => {
          tab = k;
          renderImport();
        });
        tabs.append(b);
      }
      const pane = document.createElement("div");
      pane.className = "mat-import-pane";

      if (tab === "local") {
        const desc = document.createElement("p");
        desc.className = "small muted";
        desc.textContent = "支持 14 MB 以内的 M4A、WAV 或 OGG。由 Fun-ASR-Nano 在这台 Mac 上离线处理。";
        const fileIn = document.createElement("input");
        fileIn.type = "file";
        fileIn.accept = ".m4a,.wav,.ogg,audio/mp4,audio/wav,audio/ogg,audio/x-m4a";
        fileIn.setAttribute("aria-label", "选择本地转写录音");
        const st = document.createElement("p");
        st.className = "small muted";
        st.setAttribute("role", "status");
        const out = document.createElement("textarea");
        out.readOnly = true;
        out.hidden = true;
        out.rows = 6;
        let saveId = "";
        const saveBtn = button("保存到内容库", async () => {
          if (!saveId) return;
          saveBtn.disabled = true;
          try {
            await api("audio/local/save", { save_id: saveId });
            saveId = "";
            window.OAUI.closeModal();
            window.OA.toast("已保存到「素材与录音」");
            await load();
          } catch (err) {
            st.textContent = "保存失败：" + err.message;
          } finally {
            saveBtn.disabled = false;
          }
        });
        saveBtn.hidden = true;
        const sendBtn = button("开始本地转写", async () => {
          const file = fileIn.files[0];
          const format = file?.name.toLowerCase().split(".").pop();
          if (!file || file.size > 14_000_000 || !["m4a", "wav", "ogg"].includes(format)) {
            st.textContent = "请选择 14 MB 以内的 M4A、WAV 或 OGG 文件。";
            return;
          }
          fileIn.disabled = sendBtn.disabled = true;
          st.textContent = "正在本地转写，请保持窗口打开…";
          try {
            const audio = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result).split(",")[1]);
              reader.onerror = () => reject(new Error("读取录音文件失败"));
              reader.readAsDataURL(file);
            });
            const result = await api("audio/local", { audio, format, name: file.name });
            out.value = result.text;
            out.hidden = false;
            saveId = result.save_id;
            saveBtn.hidden = false;
            st.textContent = "本地转写完成，确认无误后点击「保存到内容库」。";
          } catch (err) {
            st.textContent = "转写失败：" + err.message;
          } finally {
            fileIn.disabled = sendBtn.disabled = false;
          }
        });
        pane.append(desc, fileIn, sendBtn, st, out, saveBtn);
      } else if (tab === "feishu") {
        const desc = document.createElement("p");
        desc.className = "small muted";
        desc.textContent = "粘贴飞书妙记链接，直接导入已有逐字稿进入 4 步工作流。";
        const linkIn = document.createElement("input");
        linkIn.type = "url";
        linkIn.placeholder = "粘贴飞书妙记链接";
        linkIn.setAttribute("aria-label", "飞书妙记链接");
        const st = document.createElement("p");
        st.className = "small muted";
        const impBtn = button("导入已有逐字稿", async () => {
          impBtn.disabled = true;
          st.textContent = "正在读取飞书妙记…";
          try {
            await api("feishu-minutes/import", { url: linkIn.value.trim() });
            window.OAUI.closeModal();
            window.OA.toast("逐字稿已导入");
            await load();
          } catch (err) {
            st.textContent = err.message;
          } finally {
            impBtn.disabled = false;
          }
        });
        pane.append(desc, linkIn, impBtn, st);
      } else if (tab === "inbox") {
        const desc = document.createElement("p");
        desc.className = "small muted";
        desc.textContent = "输入配置文件中已配置的收件箱名称（如 bean），触发扫描目录中的新录音。";
        const row = document.createElement("div");
        row.className = "row wrap";
        const inboxIn = document.createElement("input");
        inboxIn.className = "grow";
        inboxIn.placeholder = "已配置的收件箱名称";
        const go = button("处理录音目录", async () => {
          const r = await api("audio/process", { inbox_id: inboxIn.value });
          window.OAUI.closeModal();
          window.OA.toast("已排队处理：" + r.job_id);
        });
        const checkCfg = button("查看 ASR 与收件箱状态", () => {
          window.OAUI.closeModal();
          window.OA.openSettings("sec-ocr");
        }, "ghost");
        row.append(inboxIn, go, checkCfg);
        pane.append(desc, row);
      } else {
        const desc = document.createElement("p");
        desc.className = "small muted";
        desc.textContent = "仅选择允许发送给 Google 的非涉密录音（14 MB 以内 WAV 或 M4A）。";
        const keyRow = document.createElement("div");
        keyRow.className = "inline-link-row small muted";
        const note = document.createElement("span");
        note.textContent = "Gemini API Key 已统一收归「设置 → API 密钥管理」。";
        const keyBtn = button("前往配置密钥", () => {
          window.OAUI.closeModal();
          window.OA.openSettings("sec-keys");
        }, "ghost small-btn");
        keyRow.append(note, keyBtn);

        const gFile = document.createElement("input");
        gFile.type = "file";
        gFile.accept = ".wav,.m4a,audio/wav,audio/mp4,audio/x-m4a";
        const startLabel = document.createElement("label");
        startLabel.className = "field";
        startLabel.textContent = "M4A 起始段（每段约 6 分钟）";
        const startIn = document.createElement("input");
        startIn.type = "number";
        startIn.min = "1";
        startIn.max = "10";
        startIn.value = "1";
        startLabel.append(startIn);
        startLabel.hidden = true;
        const st = document.createElement("p");
        st.className = "small muted";
        const out = document.createElement("textarea");
        out.readOnly = true;
        out.hidden = true;
        out.rows = 6;
        let nextSegment = 1;
        let missing = [];
        gFile.addEventListener("change", () => {
          out.value = "";
          out.hidden = true;
          nextSegment = 1;
          missing = [];
          startIn.value = "1";
          startLabel.hidden = !gFile.files[0]?.name.toLowerCase().endsWith(".m4a");
        });
        const sendBtn = button("发送给 Gemini 转写", async () => {
          const file = gFile.files[0];
          const format = file?.name.toLowerCase().split(".").pop();
          if (!file || file.size > 14_000_000 || !["wav", "m4a"].includes(format)) {
            st.textContent = "请选择 14 MB 以内的 WAV 或 M4A 文件。";
            return;
          }
          const startSegment = format === "m4a" ? Number(startIn.value) : 1;
          const previous = startSegment > 1 && startSegment === nextSegment ? out.value : "";
          const prevMissing = previous ? missing : [];
          gFile.disabled = startIn.disabled = sendBtn.disabled = true;
          st.textContent = "正在转写，每段间隔约 1 分钟，请保持窗口打开…";
          try {
            const audio = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result).split(",")[1]);
              reader.onerror = () => reject(new Error("读取录音文件失败"));
              reader.readAsDataURL(file);
            });
            const result = await api("audio/gemini", { audio, format, startSegment });
            out.value = [previous, result.text].filter(Boolean).join("\n\n");
            out.hidden = !out.value;
            nextSegment = result.nextSegment ?? 1;
            startIn.value = String(nextSegment);
            missing = [...prevMissing, ...(result.missingSegments ?? [])];
            const warnings = [];
            if (missing.length) warnings.push("未取得文字的段：" + missing.join("、"));
            if (result.stopped) warnings.push(result.stopped);
            st.textContent = warnings.length ? warnings.join("。") : "Gemini 转写完成。";
          } catch (err) {
            st.textContent = "转写失败：" + err.message;
          } finally {
            gFile.disabled = startIn.disabled = sendBtn.disabled = false;
          }
        });
        pane.append(desc, keyRow, gFile, startLabel, sendBtn, st, out);
      }

      body.append(tabs, pane);
    }

    renderImport();
    window.OAUI.modal({
      title: "导入录音或文字素材",
      subtitle: "选择离线转写、飞书妙记、目录扫描或非涉密 Gemini 云端转写",
      bodyEl: body,
      wide: true,
    });
  }

  // ---------- 详情工作区渲染 ----------
  async function ensureVersion(versionId) {
    if (versionCache.has(versionId)) return versionCache.get(versionId);
    const v = await api("versions/" + versionId);
    versionCache.set(versionId, v);
    return v;
  }

  function renderTranscriptDetail(c, detailPane) {
    const steps = ["1. 核对原文", "2. 智能分析", "3. 督办与纪要", "4. 入库 Google Docs"];
    if (activeStep < 1 || activeStep > 4) activeStep = 1;

    const head = document.createElement("div");
    head.className = "mat-detail-head";
    const back = button("← 返回素材清单", () => {
      mobileDetailOpen = false;
      render();
    }, "ghost small-btn mat-back-btn");
    const title = document.createElement("h3");
    title.className = "mat-detail-title";
    title.textContent = c.title;
    const meta = document.createElement("div");
    meta.className = "mat-detail-meta";
    const badge = document.createElement("span");
    badge.className = "badge ready";
    badge.textContent = c.kind === "feishu-minutes" ? "飞书妙记" : "离线录音";
    meta.append(badge, document.createTextNode([c.publication?.time, c.data_class].filter(Boolean).join(" · ")));

    const stepper = document.createElement("div");
    stepper.className = "stepper";
    steps.forEach((label, idx) => {
      const n = idx + 1;
      const b = document.createElement("button");
      b.type = "button";
      b.className = `step-btn${activeStep === n ? " active" : ""}`;
      b.dataset.step = String(n);
      b.textContent = label;
      b.addEventListener("click", () => {
        activeStep = n;
        renderDetail();
      });
      stepper.append(b);
    });
    head.append(back, title, meta, stepper);

    const body = document.createElement("div");
    body.className = "mat-detail-body";
    detailPane.append(head, body);

    const defaults = c.publication || { date: "", title: c.title, time: "", source: "录音转写" };
    if (!pubFormCache.has(c.version_id)) {
      pubFormCache.set(c.version_id, {
        collection: c.collection || (data.collections && data.collections[0]) || "会议与录音记录",
        title: defaults.title,
        time: defaults.time,
        domains: "",
        source: defaults.source,
        keywords: "",
      });
    }
    const pubForm = pubFormCache.get(c.version_id);

    if (activeStep === 1) {
      const hint = document.createElement("p");
      hint.className = "small muted";
      hint.textContent = "原始逐字稿分段保留作为唯一证据，不以模型自由改写。";
      const area = document.createElement("div");
      area.textContent = "正在加载原文…";
      const foot = document.createElement("div");
      foot.className = "mat-step-foot";
      foot.append(document.createElement("span"), button("下一步：智能分析 →", () => {
        activeStep = 2;
        renderDetail();
      }));
      body.append(hint, area, foot);
      void ensureVersion(c.version_id).then(
        (v) => {
          area.textContent = "";
          if (v.kind === "feishu-minutes") {
            try {
              const url = JSON.parse(v.metadata_json || "{}").sourceUrl;
              if (url) {
                const a = document.createElement("a");
                a.className = "btn-link";
                a.href = url;
                a.target = "_blank";
                a.rel = "noopener noreferrer";
                a.textContent = "打开飞书妙记原文";
                area.append(a);
              }
            } catch {
              /* 忽略 */
            }
          }
          const pre = document.createElement("pre");
          pre.className = "mat-transcript";
          pre.textContent = displayVersion(v);
          area.append(pre);
        },
        (e) => {
          area.textContent = "加载原文失败：" + e.message;
        },
      );
    } else if (activeStep === 2) {
      const cached = analysisCache.get(c.version_id);
      const box = document.createElement("div");
      box.className = "mat-card-box";
      const h = document.createElement("h4");
      h.textContent = "智能分析逐字稿";
      const notice = document.createElement("p");
      notice.className = "small muted";
      notice.setAttribute("role", "status");
      notice.textContent = cached
        ? `已完成分析：识别出 ${cached.tasks.length} 项督办建议，${cached.minutes.recommended ? "建议形成会议纪要" : "无需单独形成纪要"}，${cached.knowledge.recommended ? "建议收录知识库" : "无需单独收录"}。`
        : "点击下方按钮将逐字稿交由配置的模型分析，生成督办建议、会议纪要与入库元数据。";
      const runBtn = button(cached ? "重新分析逐字稿" : "开始智能分析", async () => {
        runBtn.disabled = true;
        notice.textContent = "正在分析逐字稿，请稍候…";
        try {
          const result = await api("recordings/analyze", { version_id: c.version_id });
          analysisCache.set(c.version_id, result);
          if (result.publication) {
            pubForm.title = (defaults.date ? defaults.date + " " : "") + result.publication.title;
            pubForm.domains = (result.publication.domains || []).join("、");
            pubForm.keywords = (result.publication.keywords || []).join("、");
          }
          window.OA.toast("分析完成，已进入第 3 步查看建议");
          activeStep = 3;
          renderDetail();
        } catch (err) {
          notice.textContent = "分析失败：" + err.message;
        } finally {
          runBtn.disabled = false;
        }
      });
      box.append(h, notice, runBtn);
      const foot = document.createElement("div");
      foot.className = "mat-step-foot";
      foot.append(
        button("← 返回核对原文", () => { activeStep = 1; renderDetail(); }, "ghost"),
        button("下一步：督办与纪要 →", () => { activeStep = 3; renderDetail(); }, cached ? "" : "ghost"),
      );
      body.append(box, foot);
    } else if (activeStep === 3) {
      const result = analysisCache.get(c.version_id);
      if (!result) {
        const empty = document.createElement("div");
        empty.className = "mat-card-box";
        const p = document.createElement("p");
        p.className = "small muted";
        p.textContent = "尚未运行第 2 步智能分析。请先分析逐字稿以获得督办与纪要建议，或直接跳至第 4 步手动入库。";
        empty.append(p, button("前往第 2 步分析", () => { activeStep = 2; renderDetail(); }));
        body.append(empty);
      } else {
        const taskBox = document.createElement("div");
        taskBox.className = "mat-card-box";
        const th = document.createElement("h4");
        th.textContent = result.tasks.length ? `建议新增督办（${result.tasks.length} 项）` : "未找到可核对的督办事项";
        const reason = document.createElement("p");
        reason.className = "small muted";
        reason.textContent = result.taskReason + (result.omittedTasks ? " 部分建议缺少原话依据，已略过。" : "");
        taskBox.append(th, reason);
        const choices = result.tasks.map((task) => {
          const row = document.createElement("label");
          row.className = "mat-task-opt";
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = true;
          const info = document.createElement("div");
          const t1 = document.createElement("div");
          t1.textContent = task.item;
          const t2 = document.createElement("div");
          t2.className = "small muted";
          t2.textContent = "依据：" + task.quote;
          info.append(t1, t2);
          row.append(cb, info);
          taskBox.append(row);
          return { task, cb };
        });
        if (choices.length) {
          const stageBtn = button("生成所选督办草稿", async () => {
            const chosen = choices.filter((x) => x.cb.checked).map((x) => x.task);
            if (!chosen.length) {
              window.OA.toast("请至少勾选一项督办事项", true);
              return;
            }
            stageBtn.disabled = true;
            try {
              await api("recordings/task-draft", { version_id: c.version_id, tasks: chosen });
              window.OA.toast("督办草稿已生成，可在左侧「待核对草稿」中确认入库");
              await load();
            } finally {
              stageBtn.disabled = false;
            }
          });
          taskBox.append(stageBtn);
        }

        const minBox = document.createElement("div");
        minBox.className = "mat-card-box";
        const mh = document.createElement("h4");
        mh.textContent = result.minutes.recommended ? "建议形成会议纪要" : "建议不单独形成会议纪要";
        const mr = document.createElement("p");
        mr.className = "small muted";
        mr.textContent = result.minutes.reason;
        minBox.append(mh, mr);
        if (result.minutes.draft) {
          const ta = document.createElement("textarea");
          ta.rows = 6;
          ta.value = result.minutes.draft;
          ta.setAttribute("aria-label", "会议纪要草稿");
          minBox.append(ta);
        }

        const kbBox = document.createElement("div");
        kbBox.className = "mat-card-box";
        const kh = document.createElement("h4");
        kh.textContent = result.knowledge.recommended ? "建议收录到知识库" : "建议不单独收录到知识库";
        const kr = document.createElement("p");
        kr.className = "small muted";
        kr.textContent = result.knowledge.reason;
        kbBox.append(kh, kr);

        body.append(taskBox, minBox, kbBox);
      }

      const foot = document.createElement("div");
      foot.className = "mat-step-foot";
      foot.append(
        button("← 上一步", () => { activeStep = 2; renderDetail(); }, "ghost"),
        button("下一步：入库 Google Docs →", () => { activeStep = 4; renderDetail(); }),
      );
      body.append(foot);
    } else {
      const helpRow = document.createElement("div");
      helpRow.className = "row wrap";
      const help = document.createElement("p");
      help.className = "small muted grow";
      help.style.margin = "0";
      help.textContent = "核对元数据后点击「预览发布内容」并确认同步；同步结果可在「知识库 → 云端分卷」查看。";
      const cfgBtn = button("Google Docs 设置", () => window.OA.openSettings("sec-google"), "ghost small-btn");
      helpRow.append(help, cfgBtn);

      const previewArea = document.createElement("div");
      const previewStatus = document.createElement("p");
      previewStatus.className = "small muted";
      previewStatus.setAttribute("role", "status");
      let rev = 0;
      const clearPreview = () => {
        rev += 1;
        previewArea.replaceChildren();
      };

      const fields = document.createElement("div");
      if (data.collections && data.collections.length) {
        const colWrap = document.createElement("label");
        colWrap.className = "field";
        colWrap.textContent = "发布集合";
        const sel = document.createElement("select");
        for (const name of data.collections) {
          const opt = document.createElement("option");
          opt.value = opt.textContent = name;
          sel.append(opt);
        }
        sel.value = pubForm.collection;
        sel.onchange = () => {
          pubForm.collection = sel.value;
          clearPreview();
        };
        colWrap.append(sel);
        fields.append(colWrap);
      }
      field(fields, "标题", pubForm.title, (v) => { pubForm.title = v; clearPreview(); });
      field(fields, "时间", pubForm.time, (v) => { pubForm.time = v; clearPreview(); });
      field(fields, "业务分类（顿号分隔）", pubForm.domains, (v) => { pubForm.domains = v; clearPreview(); });
      field(fields, "来源", pubForm.source, (v) => { pubForm.source = v; clearPreview(); });
      field(fields, "关键词（顿号分隔）", pubForm.keywords, (v) => { pubForm.keywords = v; clearPreview(); });

      const splitList = (s) => String(s || "").split(/[、，,]/).map((x) => x.trim()).filter(Boolean);
      const previewBtn = button("预览发布内容", async () => {
        previewBtn.disabled = true;
        previewArea.replaceChildren();
        const stamp = rev;
        previewStatus.textContent = "正在生成发布预览…";
        try {
          const r = await api("releases/prepare-transcript", {
            version_id: c.version_id,
            metadata: {
              collection: pubForm.collection || undefined,
              title: pubForm.title,
              time: pubForm.time,
              source: pubForm.source,
              domains: splitList(pubForm.domains),
              keywords: splitList(pubForm.keywords),
            },
          });
          if (stamp !== rev) {
            previewStatus.textContent = "字段已修改，请重新预览。";
            return;
          }
          const pre = document.createElement("pre");
          pre.className = "mat-transcript";
          pre.textContent = displayRelease(r.payload);
          previewStatus.textContent = "请核对下方内容，再确认同步。";
          previewArea.append(...releaseApproval("确认同步到 Google Docs", r.release_id, r.hash), pre);
        } catch (err) {
          previewStatus.textContent = "无法生成预览：" + err.message;
        } finally {
          previewBtn.disabled = false;
        }
      });

      const foot = document.createElement("div");
      foot.className = "mat-step-foot";
      foot.append(button("← 返回督办与纪要", () => { activeStep = 3; renderDetail(); }, "ghost"), previewBtn);
      body.append(helpRow, fields, foot, previewStatus, previewArea);
    }
  }

  function renderGenericContentDetail(c, detailPane) {
    if (activeStep < 1 || activeStep > 2) activeStep = 1;
    const head = document.createElement("div");
    head.className = "mat-detail-head";
    const back = button("← 返回素材清单", () => { mobileDetailOpen = false; render(); }, "ghost small-btn mat-back-btn");
    const title = document.createElement("h3");
    title.className = "mat-detail-title";
    title.textContent = c.title;
    const stepper = document.createElement("div");
    stepper.className = "stepper two-step";
    ["1. 查看正文", "2. 脱敏与发布 Docs"].forEach((lbl, idx) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `step-btn${activeStep === idx + 1 ? " active" : ""}`;
      b.textContent = lbl;
      b.onclick = () => { activeStep = idx + 1; renderDetail(); };
      stepper.append(b);
    });
    head.append(back, title, stepper);

    const body = document.createElement("div");
    body.className = "mat-detail-body";
    detailPane.append(head, body);

    if (activeStep === 1) {
      const area = document.createElement("div");
      area.textContent = "正在加载正文…";
      body.append(area);
      void ensureVersion(c.version_id).then(
        (v) => {
          area.textContent = "";
          const pre = document.createElement("pre");
          pre.className = "mat-transcript";
          pre.textContent = displayVersion(v);
          area.append(pre);
        },
        (e) => { area.textContent = e.message; },
      );
    } else {
      const p = { title: c.title || "", time: "", domains: [], source: c.kind === "oa" ? "OA 公文" : "", keywords: [], text: "" };
      const topRow = document.createElement("div");
      topRow.className = "row wrap";
      const proposeBtn = button("生成脱敏草稿", async () => {
        const r = await api("releases/propose", { version_id: c.version_id });
        window.OA.toast("已排队生成脱敏草稿：" + r.job_id);
      }, "ghost");
      const fields = document.createElement("div");
      const titleInput = field(fields, "公开标题", p.title, (v) => (p.title = v));
      field(fields, "公开时间", p.time, (v) => (p.time = v));
      field(fields, "业务分类（顿号分隔）", "", (v) => (p.domains = v.split(/[、，,]/).map((x) => x.trim()).filter(Boolean)));
      field(fields, "公开来源", p.source, (v) => (p.source = v));
      field(fields, "关键词（顿号分隔）", "", (v) => (p.keywords = v.split(/[、，,]/).map((x) => x.trim()).filter(Boolean)));
      const textInput = field(fields, "脱敏正文（含正文与附件）", "", (v) => (p.text = v), "textarea");
      textInput.rows = 10;
      const fillFullText = async (silent) => {
        try {
          const v = await ensureVersion(c.version_id);
          if (!body.isConnected) return;
          const assembled = (v.chunks || [])
            .map((chunk) => `[${chunk.unit_id}]\n${chunk.raw_text}`)
            .join("\n\n");
          if (assembled && (!silent || !textInput.value.trim())) {
            p.text = assembled;
            textInput.value = assembled;
          }
          if (!titleInput.value.trim() && v.title) {
            p.title = v.title;
            titleInput.value = v.title;
          }
          if (!silent) window.OA.toast("已载入正文与全部附件识别内容");
        } catch (err) {
          if (!silent) window.OA.toast("载入正文失败：" + err.message, true);
        }
      };
      const fillBtn = button("载入正文与附件全文", () => void fillFullText(false), "ghost");
      topRow.append(proposeBtn, fillBtn);
      void fillFullText(true);
      const previewArea = document.createElement("div");
      const previewBtn = button("预览脱敏发布版本", async () => {
        const r = await api("releases/prepare", { version_id: c.version_id, payload: { ...p, collection: c.collection || undefined } });
        previewArea.replaceChildren();
        const pre = document.createElement("pre");
        pre.className = "mat-transcript";
        pre.textContent = displayRelease(r.payload);
        previewArea.append(...releaseApproval("确认同步到 Google Docs", r.release_id, r.hash), pre);
      });
      body.append(topRow, fields, previewBtn, previewArea);
    }
  }

  function renderDraftDetail(d, detailPane) {
    const head = document.createElement("div");
    head.className = "mat-detail-head";
    const back = button("← 返回素材清单", () => { mobileDetailOpen = false; render(); }, "ghost small-btn mat-back-btn");
    const title = document.createElement("h3");
    title.className = "mat-detail-title";
    title.textContent = `待核对提取草稿 · ${d.draft_id}`;
    head.append(back, title);
    const body = document.createElement("div");
    body.className = "mat-detail-body";
    body.textContent = "正在加载草稿与原文证据…";
    detailPane.append(head, body);

    void Promise.all([api("drafts/" + d.draft_id), ensureVersion(d.version_id)]).then(
      ([v, raw]) => {
        body.textContent = "";
        const ev = document.createElement("pre");
        ev.className = "mat-transcript";
        ev.textContent = displayVersion(raw);
        const edit = document.createElement("div");
        const currentDraft = editDraft(edit, JSON.parse(v.result_json));
        let hash = v.draft_hash;
        const foot = document.createElement("div");
        foot.className = "mat-step-foot";
        foot.append(
          button("保存核对结果", async () => {
            const res = await api("drafts/edit", { draft_id: d.draft_id, hash, draft: currentDraft() });
            hash = res.hash;
            window.OA.toast("核对结果已保存（尚未确认入库）");
          }, "ghost"),
          button("确认此版本并入库", async () => {
            await api("drafts/confirm", { draft_id: d.draft_id, hash });
            window.OA.toast("已确认入库");
            await load();
          }),
        );
        body.append(ev, edit, foot);
      },
      (e) => { body.textContent = "加载草稿失败：" + e.message; },
    );
  }

  function renderReleaseDetail(rel, detailPane) {
    const head = document.createElement("div");
    head.className = "mat-detail-head";
    const back = button("← 返回素材清单", () => { mobileDetailOpen = false; render(); }, "ghost small-btn mat-back-btn");
    const title = document.createElement("h3");
    title.className = "mat-detail-title";
    title.textContent = `待发布草稿 · ${rel.release_id}`;
    head.append(back, title);
    const body = document.createElement("div");
    body.className = "mat-detail-body";
    body.textContent = "正在加载待发布版本…";
    detailPane.append(head, body);

    void api("releases/" + rel.release_id).then(
      (record) => {
        body.textContent = "";
        const pre = document.createElement("pre");
        pre.className = "mat-transcript";
        pre.textContent = displayRelease(JSON.parse(record.payload_json));
        body.append(pre, ...releaseApproval("批准此版本并同步", rel.release_id, record.content_hash, record.sync_job_id));
      },
      (e) => { body.textContent = "加载发布草稿失败：" + e.message; },
    );
  }

  function renderDetail() {
    const detailPane = panel.querySelector("#mat-detail");
    if (!detailPane) return;
    detailPane.textContent = "";
    const items = filteredItems();
    const cur = items.find((x) => x.key === selectedKey) || items[0] || null;
    if (!cur) {
      const empty = document.createElement("div");
      empty.className = "review-empty";
      const h = document.createElement("h3");
      h.textContent = "暂无已导入的录音或素材";
      const p = document.createElement("p");
      p.className = "small muted";
      p.textContent = "点击右上角「＋ 导入录音 / 飞书妙记」开始离线转写或导入逐字稿。";
      empty.append(h, p, button("＋ 导入录音 / 飞书妙记", openImportModal));
      detailPane.append(empty);
      return;
    }
    selectedKey = cur.key;
    if (cur.type === "transcript") renderTranscriptDetail(cur.raw, detailPane);
    else if (cur.type === "content") renderGenericContentDetail(cur.raw, detailPane);
    else if (cur.type === "draft") renderDraftDetail(cur.raw, detailPane);
    else renderReleaseDetail(cur.raw, detailPane);
  }

  function render() {
    panel.textContent = "";
    const items = allItems();
    const list = filteredItems();
    const cur = list.find((x) => x.key === selectedKey) || list[0] || null;
    if (cur) selectedKey = cur.key;

    const header = document.createElement("div");
    header.className = "mat-header";
    const left = document.createElement("div");
    const h2 = document.createElement("h2");
    h2.textContent = "素材与录音";
    const sub = document.createElement("p");
    sub.className = "small muted";
    sub.textContent = "离线录音转写、飞书妙记导入与 4 步结构化核对入库；云端分卷已归入「知识库」，提醒已归入顶栏铃铛。";
    left.append(h2, sub);

    const actions = document.createElement("div");
    actions.className = "mat-head-actions";
    actions.append(
      button("刷新列表", () => load(), "ghost"),
      button("＋ 导入录音 / 飞书妙记", openImportModal),
    );
    header.append(left, actions);

    const split = document.createElement("div");
    split.id = "mat-split";
    split.className = `mat-split${mobileDetailOpen && cur ? " mobile-detail" : ""}`;

    const listPane = document.createElement("section");
    listPane.className = "mat-list-pane";

    const filterGroup = document.createElement("div");
    filterGroup.className = "seg-group";
    for (const [k, label, cnt] of [
      ["all", "全部", items.length],
      ["transcript", "录音/妙记", items.filter((x) => x.type === "transcript").length],
      ["draft", "待核草稿", items.filter((x) => x.type === "draft").length],
      ["release", "待发布", items.filter((x) => x.type === "release").length],
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `seg-tab${filter === k ? " active" : ""}`;
      b.textContent = `${label} (${cnt})`;
      b.onclick = () => {
        filter = k;
        render();
      };
      filterGroup.append(b);
    }

    const listEl = document.createElement("div");
    listEl.className = "mat-list";
    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "review-empty";
      empty.textContent = loadedOnce ? "当前分类下暂无内容。" : "正在加载素材列表…";
      listEl.append(empty);
    } else {
      for (const it of list) {
        const row = document.createElement("div");
        row.className = `mat-row${it.key === selectedKey ? " selected" : ""}`;
        const top = document.createElement("div");
        top.className = "mat-row-top";
        const badge = document.createElement("span");
        badge.className = `badge ${it.badgeCls}`;
        badge.textContent = it.badge;
        top.append(badge);
        const t = document.createElement("div");
        t.className = "mat-row-title";
        t.textContent = it.title;
        const s = document.createElement("div");
        s.className = "mat-row-sub";
        s.textContent = it.sub || "";
        row.append(top, t, s);
        row.addEventListener("click", () => {
          selectedKey = it.key;
          activeStep = 1;
          mobileDetailOpen = true;
          render();
        });
        listEl.append(row);
      }
    }
    listPane.append(filterGroup, listEl);

    const detailPane = document.createElement("section");
    detailPane.id = "mat-detail";
    detailPane.className = "mat-detail-pane";

    split.append(listPane, detailPane);
    panel.append(header, split);
    renderDetail();
  }

  async function load() {
    try {
      data = await api("contents");
      loadedOnce = true;
      render();
    } catch (e) {
      loadedOnce = true;
      render();
      window.OA?.toast(e.message, true);
    }
  }

  window.OAAssistant = { oaCardPublication, load, openImportModal };
  document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("#status-bar")?.after(panel);
    render();
  });
})();
