// 第二阶段：核心「批阅」工作区模块（主从分栏、筛选分流、子页签卡片、证据直达原文与原图灯箱、正式审批确认弹窗、桌面快捷键）。
// 所有业务文本一律通过 textContent / value 写入，避免注入。
(() => {
  "use strict";
  const $ = (s, el = document) => el.querySelector(s);
  const STATUS = {
    queued: "排队中",
    reviewing: "批阅中…",
    ready: "待批准",
    failed: "批阅失败",
    submitting: "提交中…",
    submitted: "已提交核验",
    submit_failed: "未提交",
    unknown: "结果待核验",
    skipped: "已跳过",
  };

  let cards = [];
  let batchId = null;
  let filter = "all"; // all | task | notask | check | issue
  let search = "";
  let activeCardId = null;
  let activeSubTab = "doc"; // doc | chat | archive | publish
  let mobileDetailOpen = false;
  const selected = new Set();
  const opinionDrafts = new Map(); // card_id -> unsaved text
  const docCache = new Map(); // card_id -> /api/cards/:id/document response
  const attState = new Map(); // card_id -> { attId, pages, cursor, data }
  const msgCache = new Map(); // card_id -> messages[]
  const rewriteCache = new Map(); // card_id -> { answer, revised_opinion, revised_tasks }

  function isActionable(c) {
    return c.status === "ready" || c.status === "submit_failed";
  }

  function hasArchiveWarning(c) {
    if (!c.archive || c.archive_status === "excluded") return false;
    return (c.archive.tasks || []).some((t) => t.uncertain || !(t.units && t.units.length));
  }

  function needsHumanCheck(c) {
    const checks = (c.card && c.card.needs_human_check) || [];
    return checks.length > 0 || hasArchiveWarning(c);
  }

  function filteredCards() {
    const q = search.trim().toLowerCase();
    return cards.filter((c) => {
      if (q) {
        const units = (c.card && c.card.relevance && c.card.relevance.units) || [];
        const hay = `${c.title} ${c.request_id} ${c.sender || ""} ${units.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (filter === "task") return Boolean(c.card && c.card.relevance && c.card.relevance.has_task && c.status !== "submitted");
      if (filter === "notask") return Boolean(c.card && c.card.relevance && !c.card.relevance.has_task && c.status !== "submitted");
      if (filter === "check") return needsHumanCheck(c);
      if (filter === "issue") return ["unknown", "failed", "submit_failed"].includes(c.status);
      return true;
    });
  }

  function currentOpinion(c) {
    return opinionDrafts.has(c.card_id) ? opinionDrafts.get(c.card_id) : c.final_opinion || "";
  }

  function updateNavBadge() {
    const n = cards.filter(isActionable).length;
    const badge = $("#tab-review-badge");
    if (badge) {
      badge.textContent = String(n);
      badge.classList.toggle("hidden", n === 0);
    }
  }

  function renderFilterBar() {
    const box = $("#review-filters");
    if (!box) return;
    const counts = {
      all: cards.length,
      task: cards.filter((c) => c.card && c.card.relevance && c.card.relevance.has_task && c.status !== "submitted").length,
      notask: cards.filter((c) => c.card && c.card.relevance && !c.card.relevance.has_task && c.status !== "submitted").length,
      check: cards.filter(needsHumanCheck).length,
      issue: cards.filter((c) => ["unknown", "failed", "submit_failed"].includes(c.status)).length,
    };
    const items = [
      ["all", "全部", counts.all, ""],
      ["task", "涉及分管", counts.task, ""],
      ["notask", "无任务·已阅", counts.notask, ""],
      ["check", "需核对", counts.check, counts.check ? "warn" : ""],
      ["issue", "待核验/失败", counts.issue, counts.issue ? "bad" : ""],
    ];
    box.textContent = "";
    for (const [key, label, count, tone] of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `seg-tab${filter === key ? " active" : ""}`;
      btn.dataset.filter = key;
      const lbl = document.createElement("span");
      lbl.textContent = label;
      const cnt = document.createElement("span");
      cnt.className = `seg-count${tone ? ` ${tone}` : ""}`;
      cnt.textContent = String(count);
      btn.append(lbl, cnt);
      btn.addEventListener("click", () => {
        filter = key;
        render();
      });
      box.append(btn);
    }
  }

  function renderApproveBar() {
    const n = selected.size;
    const bar = $("#approve-bar");
    if (!bar) return;
    bar.classList.toggle("hidden", n === 0);
    $("#approve-count").textContent = `已选 ${n} 件公文准备提交 OA`;
  }

  function renderList(list) {
    const box = $("#review-list");
    const meta = $("#review-list-meta");
    if (!box) return;
    if (meta) meta.textContent = `显示 ${list.length} / ${cards.length} 件 · 已选 ${selected.size} 件`;
    box.textContent = "";

    if (!cards.length) {
      const empty = document.createElement("div");
      empty.className = "review-empty";
      empty.textContent = "当前批次暂无公文。设置读取件数后点击“开始批阅”。";
      box.append(empty);
      return;
    }
    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "review-empty";
      empty.textContent = "没有符合当前筛选条件的公文。";
      box.append(empty);
      return;
    }

    for (const c of list) {
      const row = document.createElement("div");
      row.className = `doc-row${c.card_id === activeCardId ? " selected" : ""}`;
      row.dataset.id = c.card_id;

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "sel";
      cb.disabled = !isActionable(c);
      cb.checked = selected.has(c.card_id);
      cb.addEventListener("click", (e) => e.stopPropagation());
      cb.addEventListener("change", () => {
        cb.checked ? selected.add(c.card_id) : selected.delete(c.card_id);
        renderApproveBar();
        if (c.card_id === activeCardId) syncDetailApproveCheck(c);
        if (meta) meta.textContent = `显示 ${list.length} / ${cards.length} 件 · 已选 ${selected.size} 件`;
      });

      const main = document.createElement("div");
      main.className = "doc-row-main";

      const top = document.createElement("div");
      top.className = "doc-row-top";
      const info = document.createElement("span");
      info.className = "tnum";
      info.textContent = `#${c.seq} · ${c.received_at || c.request_id}`;
      const badge = document.createElement("span");
      badge.className = `badge ${c.status}`;
      badge.textContent = STATUS[c.status] || c.status;
      top.append(info, badge);

      const title = document.createElement("div");
      title.className = "doc-row-title";
      title.textContent = c.title;

      const tags = document.createElement("div");
      tags.className = "doc-row-tags";
      const k = c.card;
      if (k && k.relevance) {
        if (k.relevance.units && k.relevance.units.length) {
          for (const u of k.relevance.units) {
            const t = document.createElement("span");
            t.className = "mini-tag accent";
            t.textContent = u;
            tags.append(t);
          }
        } else if (!k.relevance.has_task) {
          const t = document.createElement("span");
          t.className = "mini-tag";
          t.textContent = "无分管任务 · 已阅";
          tags.append(t);
        }
      }
      if (needsHumanCheck(c)) {
        const t = document.createElement("span");
        t.className = "mini-tag warn";
        t.textContent = "需核对";
        tags.append(t);
      }
      if (c.archive && c.archive.task_links && c.archive.task_links.length) {
        const t = document.createElement("span");
        t.className = "mini-tag warn";
        t.textContent = "关联已有督办";
        tags.append(t);
      }
      if (c.archive_status === "excluded") {
        const t = document.createElement("span");
        t.className = "mini-tag";
        t.textContent = "不入库";
        tags.append(t);
      }

      main.append(top, title, tags);
      row.append(cb, main);
      row.addEventListener("click", () => {
        activeCardId = c.card_id;
        mobileDetailOpen = true;
        render();
      });
      box.append(row);
    }
  }

  function syncDetailApproveCheck(c) {
    const cb = $("#r-detail-approve");
    const lbl = $("#r-detail-approve-wrap");
    if (!cb || !lbl) return;
    const on = selected.has(c.card_id);
    cb.checked = on;
    lbl.classList.toggle("checked", on);
  }

  // 解析证据中的页码（如 "p3"、"第3页"、"p3-5"、"3-5"）
  function parseEvidencePages(location) {
    const s = String(location || "");
    const m = /(?:p|页|第)\s*(\d+(?:\s*[-–]\s*\d+)?)/i.exec(s) || /^(\d+(?:\s*[-–]\s*\d+)?)$/.exec(s.trim());
    return m ? m[1].replace(/\s+/g, "").replace("–", "-") : null;
  }

  // 智能匹配证据对应的附件
  function pickAttachmentForEvidence(attachments, source) {
    if (!attachments || !attachments.length) return null;
    const s = String(source || "").trim();
    if (!s || /表单|正文/.test(s) && !/附件/.test(s)) return null;
    const byName = attachments.find((a) => a.name && (s.includes(a.name) || a.name.includes(s.replace(/^附件\d*[：:\s]*/, ""))));
    if (byName) return byName;
    const idxMatch = /附件\s*(\d+)/.exec(s);
    if (idxMatch) {
      const idx = Number(idxMatch[1]) - 1;
      if (attachments[idx]) return attachments[idx];
    }
    return attachments[0];
  }

  async function jumpToEvidence(c, ev) {
    activeSubTab = "doc";
    renderDetail(c);
    const doc = await ensureDocument(c);
    if (!doc) return;
    const att = pickAttachmentForEvidence(doc.attachments, ev.source);
    const pages = parseEvidencePages(ev.location);
    if (att) {
      const firstPage = pages ? Number(pages.split("-")[0]) || 1 : 1;
      openAttachmentReaderModal(c, att, firstPage);
      window.OA.toast(`已打开 ${att.name}${pages ? ` 第 ${pages} 页` : ""}`);
    } else {
      const fieldsEl = $("#r-doc-fields");
      if (fieldsEl) {
        fieldsEl.classList.add("flash");
        fieldsEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
        setTimeout(() => fieldsEl.classList.remove("flash"), 1200);
      }
      window.OA.toast(`已定位至 ${ev.source || "正文表单"}`);
    }
  }

  async function ensureDocument(c, force = false) {
    if (!force && docCache.has(c.card_id)) return docCache.get(c.card_id);
    const pane = $("#r-subbody");
    if (pane && activeSubTab === "doc") {
      pane.textContent = "正在读取公文原文与附件清单…";
    }
    try {
      const doc = await window.OA.api(`/api/cards/${c.card_id}/document`);
      docCache.set(c.card_id, doc);
      if (activeCardId === c.card_id && activeSubTab === "doc") renderDocTab(c, pane);
      return doc;
    } catch (e) {
      if (pane && activeSubTab === "doc") {
        pane.textContent = "";
        const err = document.createElement("p");
        err.className = "small bad";
        err.textContent = e.message;
        pane.append(err);
      }
      return null;
    }
  }

  function attachmentExtBadge(name) {
    const ext = (String(name || "").split(".").pop() || "").toLowerCase();
    if (ext === "ofd") return { label: "OFD", cls: "accent" };
    if (ext === "pdf") return { label: "PDF", cls: "accent" };
    if (ext === "xls" || ext === "xlsx" || ext === "et" || ext === "csv") return { label: "XLS", cls: "ok" };
    if (ext === "doc" || ext === "docx" || ext === "wps") return { label: "DOC", cls: "warn" };
    if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "tif" || ext === "tiff") return { label: "IMG", cls: "" };
    return { label: ext ? ext.slice(0, 4).toUpperCase() : "附件", cls: "" };
  }

  function parseStructuredBlocks(raw) {
    const lines = String(raw || "").replace(/\r\n?/g, "\n").split("\n");
    const blocks = [];
    let para = [];
    let table = [];
    const flushPara = () => {
      const s = para.join("\n").trim();
      if (s) blocks.push({ type: "para", text: s });
      para = [];
    };
    const flushTable = () => {
      if (table.length) blocks.push({ type: "table", rows: table });
      table = [];
    };
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        flushTable();
        flushPara();
        continue;
      }
      if (/^\[(?:表格|工作表)/.test(line)) {
        flushTable();
        flushPara();
        const m = /^\[([^:\]：]+)/.exec(line);
        if (m) blocks.push({ type: "caption", text: m[1] });
        continue;
      }
      if (/^列[:：]/.test(line)) {
        flushPara();
        const cells = line.slice(2).trim().split("|").map((s) => s.trim());
        if (cells.length >= 2) table.push(cells);
        continue;
      }
      const cleaned = line.replace(/^R\d+(?:\.\d+)?:\s*/, "");
      if (cleaned.includes("|")) {
        const cells = cleaned.split("|").map((s) => s.trim());
        if (cells.length >= 2) {
          flushPara();
          table.push(cells);
          continue;
        }
      }
      flushTable();
      para.push(line);
    }
    flushTable();
    flushPara();
    return blocks;
  }

  function openAttachmentReaderModal(c, att, initialPage = 1) {
    openAttachmentModalByUrls({
      att,
      initialPage,
      previewBaseUrl: `/api/cards/${c.card_id}/attachment/preview?${new URLSearchParams({ id: att.attachment_id })}`,
      readerEndpoint: `/api/cards/${c.card_id}/attachment/reader`,
      evidenceEndpoint: `/api/cards/${c.card_id}/evidence`,
    });
  }

  function openAttachmentModalByUrls({ att, initialPage = 1, previewBaseUrl, readerEndpoint, evidenceEndpoint }) {
    let mode = "pdf";
    let currentPage = Math.max(1, Number(initialPage) || 1);
    let loadedUnits = [];
    let tocItems = [];
    let nextOffset = null;
    let totalUnits = 0;
    let totalPages = null;
    let searchQuery = "";
    let textLoaded = false;

    const body = document.createElement("div");
    body.className = "att-modal-shell";

    const toolbar = document.createElement("div");
    toolbar.className = "att-modal-toolbar";

    const seg = document.createElement("div");
    seg.className = "att-mode-seg";
    const pdfBtn = document.createElement("button");
    pdfBtn.type = "button";
    pdfBtn.className = "att-mode-btn active";
    pdfBtn.textContent = "原版版式 (PDF)";
    const textBtn = document.createElement("button");
    textBtn.type = "button";
    textBtn.className = "att-mode-btn";
    textBtn.textContent = "精排正文";
    seg.append(pdfBtn, textBtn);

    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.className = "att-search-input";
    searchInput.placeholder = "筛选已加载正文关键词…";
    searchInput.style.display = "none";

    const rightTools = document.createElement("div");
    rightTools.className = "row wrap";
    const openNewTab = document.createElement("a");
    openNewTab.className = "ghost small-btn";
    openNewTab.href = previewBaseUrl;
    openNewTab.target = "_blank";
    openNewTab.rel = "noopener";
    openNewTab.textContent = "新窗口打开 PDF";
    const lbBtn = document.createElement("button");
    lbBtn.type = "button";
    lbBtn.className = "ghost small-btn";
    lbBtn.textContent = "单页原图";
    lbBtn.addEventListener("click", () => openLightboxByUrl(evidenceEndpoint, att, currentPage, totalPages));
    rightTools.append(openNewTab, lbBtn);

    toolbar.append(seg, searchInput, rightTools);

    const pdfPane = document.createElement("div");
    pdfPane.className = "att-pdf-pane";
    const pdfHint = document.createElement("div");
    pdfHint.className = "small muted att-pdf-hint";
    pdfHint.textContent = "正在准备原版 PDF 预览（OFD/Office 首次打开需 2-5 秒，后续缓存秒开）…";
    const iframe = document.createElement("iframe");
    iframe.className = "att-pdf-frame";
    iframe.title = att.name;
    iframe.addEventListener("load", () => {
      pdfHint.textContent = "原版版式已加载。若部分印章或表格需逐字核对，可切换至「精排正文」或「单页原图」。";
    });
    pdfPane.append(pdfHint, iframe);

    const textPane = document.createElement("div");
    textPane.className = "att-text-layout";
    textPane.style.display = "none";
    const tocCol = document.createElement("aside");
    tocCol.className = "att-toc-col";
    const contentCol = document.createElement("div");
    contentCol.className = "att-content-col";
    textPane.append(tocCol, contentCol);

    body.append(toolbar, pdfPane, textPane);

    function setPdfUrl(page) {
      currentPage = Math.max(1, Number(page) || 1);
      iframe.src = `${previewBaseUrl}#page=${currentPage}`;
    }

    function setMode(next) {
      mode = next;
      pdfBtn.classList.toggle("active", mode === "pdf");
      textBtn.classList.toggle("active", mode === "text");
      pdfPane.style.display = mode === "pdf" ? "" : "none";
      textPane.style.display = mode === "text" ? "" : "none";
      searchInput.style.display = mode === "text" ? "" : "none";
      if (mode === "text" && !textLoaded) {
        void loadReaderChunk({ fromPage: currentPage, append: false });
      }
    }

    function renderToc() {
      tocCol.textContent = "";
      const head = document.createElement("div");
      head.className = "att-toc-head";
      head.textContent = `目录（${tocItems.length}）`;
      tocCol.append(head);
      for (const item of tocItems) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "att-toc-item";
        const lbl = document.createElement("span");
        lbl.className = "att-toc-label";
        lbl.textContent = item.label;
        const ttl = document.createElement("span");
        ttl.className = "att-toc-title";
        ttl.textContent = item.title;
        b.append(lbl, ttl);
        if (item.has_table) {
          const tb = document.createElement("span");
          tb.className = "tag ok";
          tb.textContent = "表";
          b.append(tb);
        }
        b.addEventListener("click", () => {
          const existing = contentCol.querySelector(`[data-unit-id="${CSS.escape(item.unit_id)}"]`);
          if (existing) {
            existing.scrollIntoView({ behavior: "smooth", block: "start" });
          } else {
            void loadReaderChunk({ offset: item.offset, append: false });
          }
        });
        tocCol.append(b);
      }
    }

    function renderUnits() {
      contentCol.textContent = "";
      const q = searchQuery.trim().toLowerCase();
      const visible = q ? loadedUnits.filter((u) => String(u.text || "").toLowerCase().includes(q)) : loadedUnits;
      if (!visible.length) {
        const empty = document.createElement("p");
        empty.className = "small muted";
        empty.textContent = q ? `已加载内容中未找到“${searchQuery}”。` : "暂无可显示的提取正文。";
        contentCol.append(empty);
      } else {
        for (const u of visible) {
          const card = document.createElement("article");
          card.className = "att-unit-card";
          card.dataset.unitId = u.id;
          const head = document.createElement("div");
          head.className = "att-unit-head";
          const title = document.createElement("span");
          title.className = "att-unit-title";
          title.textContent = u.page !== undefined ? `第 ${u.page} 页` : u.kind === "sheet_rows" ? "工作表" : "正文片段";
          head.append(title);
          if (u.needs_review && u.needs_review.length) {
            const badge = document.createElement("span");
            badge.className = "tag warn";
            badge.textContent = "建议对照原版";
            head.append(badge);
          }
          const spacer = document.createElement("span");
          spacer.className = "grow";
          head.append(spacer);
          if (u.page !== undefined) {
            const toPdf = document.createElement("button");
            toPdf.type = "button";
            toPdf.className = "ghost small-btn";
            toPdf.textContent = "看原版";
            toPdf.addEventListener("click", () => {
              setPdfUrl(u.page);
              setMode("pdf");
            });
            const toImg = document.createElement("button");
            toImg.type = "button";
            toImg.className = "ghost small-btn";
            toImg.textContent = "看原图";
            toImg.addEventListener("click", () => openLightboxByUrl(evidenceEndpoint, att, u.page, totalPages));
            head.append(toPdf, toImg);
          }
          card.append(head);

          const blocks = parseStructuredBlocks(u.text);
          if (!blocks.length) {
            const p = document.createElement("p");
            p.className = "small muted";
            p.textContent = "（本页无提取文字，可点击右上角查看原版或原图）";
            card.append(p);
          } else {
            for (const b of blocks) {
              if (b.type === "caption") {
                const cap = document.createElement("div");
                cap.className = "att-block-caption";
                cap.textContent = b.text;
                card.append(cap);
              } else if (b.type === "para") {
                const p = document.createElement("p");
                p.className = "att-block-para";
                p.textContent = b.text;
                card.append(p);
              } else if (b.type === "table") {
                const wrap = document.createElement("div");
                wrap.className = "att-table-wrap";
                const tbl = document.createElement("table");
                tbl.className = "att-table";
                const maxCols = Math.max(...b.rows.map((r) => r.length));
                b.rows.forEach((row, rIdx) => {
                  const tr = document.createElement("tr");
                  for (let i = 0; i < maxCols; i++) {
                    const cell = document.createElement(rIdx === 0 ? "th" : "td");
                    cell.textContent = row[i] || "";
                    tr.append(cell);
                  }
                  tbl.append(tr);
                });
                wrap.append(tbl);
                card.append(wrap);
              }
            }
          }
          contentCol.append(card);
        }
      }

      if (nextOffset !== null && nextOffset !== undefined) {
        const more = document.createElement("button");
        more.type = "button";
        more.className = "ghost small-btn";
        more.textContent = `加载更多（剩余 ${Math.max(0, totalUnits - nextOffset)} 项）`;
        more.addEventListener("click", () => void loadReaderChunk({ offset: nextOffset, append: true }));
        contentCol.append(more);
      }
    }

    async function loadReaderChunk({ offset = null, fromPage = null, append = false } = {}) {
      if (!append) contentCol.textContent = "正在排版附件正文…";
      try {
        const q = new URLSearchParams({ id: att.attachment_id, limit: "10" });
        if (offset !== null && offset !== undefined) q.set("offset", String(offset));
        if (fromPage !== null && fromPage !== undefined) q.set("from_page", String(fromPage));
        const r = await window.OA.api(`${readerEndpoint}?${q}`);
        textLoaded = true;
        tocItems = r.toc || [];
        totalUnits = r.total_units || tocItems.length;
        totalPages = r.total_pages ?? null;
        nextOffset = r.next_offset;
        if (append) {
          const seen = new Set(loadedUnits.map((u) => u.id));
          loadedUnits = loadedUnits.concat((r.units || []).filter((u) => !seen.has(u.id)));
        } else {
          loadedUnits = r.units || [];
        }
        renderToc();
        renderUnits();
      } catch (e) {
        if (!append) {
          contentCol.textContent = "";
          const p = document.createElement("p");
          p.className = "small bad";
          p.textContent = e.message;
          contentCol.append(p);
        } else {
          window.OA.toast(e.message, "bad");
        }
      }
    }

    pdfBtn.addEventListener("click", () => setMode("pdf"));
    textBtn.addEventListener("click", () => setMode("text"));
    searchInput.addEventListener("input", () => {
      searchQuery = searchInput.value;
      renderUnits();
    });

    window.OAUI.modal({
      title: att.name,
      subtitle: "原版版式与精排正文双模式阅读器",
      bodyEl: body,
      wide: true,
    });

    setPdfUrl(currentPage);
    // Preload reader metadata in background so switching to text mode is instant
    void loadReaderChunk({ fromPage: currentPage, append: false }).then(() => {
      if (mode === "pdf") {
        // Keep PDF active unless user switched
      }
    });
  }

  function openLightbox(c, att, initialPage = 1, maxPages = null) {
    openLightboxByUrl(`/api/cards/${c.card_id}/evidence`, att, initialPage, maxPages);
  }

  function openLightboxByUrl(evidenceEndpoint, att, initialPage = 1, maxPages = null) {
    let page = Math.max(1, Number(initialPage) || 1);
    let zoomed = false;

    const body = document.createElement("div");
    const controls = document.createElement("div");
    controls.className = "row wrap";
    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "ghost small-btn";
    prevBtn.textContent = "← 上一页";
    const pageLabel = document.createElement("span");
    pageLabel.className = "small tnum";
    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "ghost small-btn";
    nextBtn.textContent = "下一页 →";
    const zoomBtn = document.createElement("button");
    zoomBtn.type = "button";
    zoomBtn.className = "ghost small-btn";
    zoomBtn.textContent = "放大原图";
    const status = document.createElement("span");
    status.className = "small muted grow";
    controls.append(prevBtn, pageLabel, nextBtn, zoomBtn, status);

    const stage = document.createElement("div");
    stage.className = "lightbox-stage";
    const img = document.createElement("img");
    img.className = "lightbox-img";
    stage.append(img);
    body.append(controls, stage);

    function loadPage() {
      const unit = `p${page}`;
      pageLabel.textContent = maxPages ? `第 ${page} / ${maxPages} 页` : `第 ${page} 页`;
      prevBtn.disabled = page <= 1;
      nextBtn.disabled = Boolean(maxPages && page >= maxPages);
      status.textContent = "正在加载页图…";
      img.alt = `${att.name} ${unit}`;
      img.onload = () => { status.textContent = `${att.name} · ${unit}`; };
      img.onerror = () => { status.textContent = `无法获取 ${unit} 页图（可能超出页数或该格式无页图）`; };
      img.src = `${evidenceEndpoint}?${new URLSearchParams({ id: att.attachment_id, unit })}`;
    }

    prevBtn.addEventListener("click", () => { if (page > 1) { page -= 1; loadPage(); } });
    nextBtn.addEventListener("click", () => { if (!maxPages || page < maxPages) { page += 1; loadPage(); } });
    zoomBtn.addEventListener("click", () => {
      zoomed = !zoomed;
      img.classList.toggle("zoomed", zoomed);
      zoomBtn.textContent = zoomed ? "适合窗口" : "放大原图";
    });

    window.OAUI.modal({
      title: `原图证据核对 · ${att.name}`,
      subtitle: "本机离线渲染或 OA 查看器截图，核对金额、日期与手写批示",
      bodyEl: body,
      wide: true,
    });
    loadPage();
  }

  function renderAttachmentResult(c, att, r, view, pagesValue) {
    view.textContent = "";
    const bar = document.createElement("div");
    bar.className = "att-bar";
    const info = document.createElement("span");
    info.className = "small muted";
    info.textContent = `${r.format} · ${r.expected_pages ?? "-"} 页 · 完整性 ${r.completeness}${r.completeness_reasons && r.completeness_reasons.length ? `（${r.completeness_reasons.join("；")}）` : ""}`;

    const tools = document.createElement("div");
    tools.className = "row wrap";
    const pg = document.createElement("input");
    pg.style.width = "110px";
    pg.value = pagesValue;
    pg.placeholder = "页码如 3 或 3-5";
    const go = document.createElement("button");
    go.type = "button";
    go.className = "ghost small-btn";
    go.textContent = "读页";
    go.addEventListener("click", () => pg.value.trim() && loadAttachmentIntoPanel(c, att, { pages: pg.value.trim() }));
    const lb = document.createElement("button");
    lb.type = "button";
    lb.className = "ghost small-btn";
    lb.textContent = "原图灯箱";
    lb.addEventListener("click", () => {
      const startPage = Number((pg.value.trim() || "1").split("-")[0]) || 1;
      openLightbox(c, att, startPage, typeof r.expected_pages === "number" ? r.expected_pages : null);
    });
    tools.append(pg, go, lb);
    if (r.next_cursor) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "ghost small-btn";
      more.textContent = r.mode === "index" ? "目录下一页" : "继续读";
      more.addEventListener("click", () => loadAttachmentIntoPanel(c, att, { cursor: r.next_cursor }));
      tools.append(more);
    }
    bar.append(info, tools);

    const pre = document.createElement("pre");
    pre.className = "att-reader flash";
    pre.textContent = r.text || "（无提取正文）";
    view.append(bar, pre);
    setTimeout(() => pre.classList.remove("flash"), 1200);
  }

  function renderDocTab(c, pane) {
    const doc = docCache.get(c.card_id);
    if (!doc) {
      void ensureDocument(c);
      return;
    }
    pane.textContent = "";

    const headRow = document.createElement("div");
    headRow.className = "row wrap";
    const h = document.createElement("h4");
    h.className = "grow";
    h.style.margin = "0";
    h.textContent = "表单字段";
    const ref = document.createElement("button");
    ref.type = "button";
    ref.className = "ghost small-btn";
    ref.textContent = "刷新原文";
    ref.addEventListener("click", () => void ensureDocument(c, true));
    headRow.append(h, ref);
    pane.append(headRow);

    const grid = document.createElement("div");
    grid.id = "r-doc-fields";
    grid.className = "kv-grid";
    for (const [k, v] of Object.entries(doc.fields || {})) {
      const item = document.createElement("div");
      item.className = "kv-item";
      const kl = document.createElement("div");
      kl.className = "kv-label";
      kl.textContent = k;
      const vl = document.createElement("div");
      vl.className = "kv-val";
      vl.textContent = String(v ?? "");
      item.append(kl, vl);
      grid.append(item);
    }
    pane.append(grid);

    if (doc.opinions && doc.opinions.length) {
      const oh = document.createElement("h4");
      oh.textContent = `已有签字意见（${doc.opinions.length}）`;
      const obox = document.createElement("div");
      obox.className = "kv-grid";
      for (const o of doc.opinions) {
        const item = document.createElement("div");
        item.className = "kv-item";
        const kl = document.createElement("div");
        kl.className = "kv-label";
        kl.textContent = [o.user, o.at].filter(Boolean).join(" · ") || "签字记录";
        const vl = document.createElement("div");
        vl.className = "kv-val";
        vl.textContent = o.text;
        item.append(kl, vl);
        obox.append(item);
      }
      pane.append(oh, obox);
    }

    const ah = document.createElement("h4");
    ah.textContent = `附件（${(doc.attachments || []).length}）`;
    pane.append(ah);

    if (!doc.attachments || !doc.attachments.length) {
      const p = document.createElement("p");
      p.className = "small muted";
      p.textContent = "该公文无附件。";
      pane.append(p);
      return;
    }

    const list = document.createElement("div");
    list.className = "att-card-list";

    for (const a of doc.attachments) {
      const badgeInfo = attachmentExtBadge(a.name);
      const cardEl = document.createElement("div");
      cardEl.className = "att-card";

      const badge = document.createElement("span");
      badge.className = `tag ${badgeInfo.cls}`.trim();
      badge.textContent = badgeInfo.label;

      const meta = document.createElement("div");
      meta.className = "att-card-meta";
      const nameEl = document.createElement("div");
      nameEl.className = "att-card-name";
      nameEl.textContent = a.name;
      const subEl = document.createElement("div");
      subEl.className = "small muted";
      subEl.textContent = a.downloadable ? "点击全屏阅读 · 支持原版版式（PDF）与精排正文" : "该附件暂不支持下载预览";
      meta.append(nameEl, subEl);

      const actions = document.createElement("div");
      actions.className = "row wrap";
      const readBtn = document.createElement("button");
      readBtn.type = "button";
      readBtn.className = "small-btn";
      readBtn.textContent = "全屏阅读";
      readBtn.disabled = !a.downloadable;
      readBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openAttachmentReaderModal(c, a, 1);
      });
      actions.append(readBtn);

      cardEl.append(badge, meta, actions);
      if (a.downloadable) {
        cardEl.addEventListener("click", () => openAttachmentReaderModal(c, a, 1));
      } else {
        cardEl.classList.add("disabled");
      }
      list.append(cardEl);
    }
    pane.append(list);
  }

  function splitSuggestedOpinion(text) {
    const marker = "\n\n【建议意见】";
    const idx = String(text || "").lastIndexOf(marker);
    if (idx === -1) return { body: text, revisedOpinion: null };
    return {
      body: text.slice(0, idx),
      revisedOpinion: text.slice(idx + marker.length).trim() || null,
    };
  }

  async function adoptSuggestion(c, nextOpinion, nextTasks = null) {
    const prevOpinion = currentOpinion(c);
    const prevArchive = c.archive ? JSON.parse(JSON.stringify(c.archive)) : null;
    const prevExcluded = c.archive_status === "excluded";
    try {
      await saveCardOpinion(c, nextOpinion);
      const syncTasks = Array.isArray(nextTasks) && c.archive && !prevExcluded;
      if (syncTasks) {
        const nextArchive = JSON.parse(JSON.stringify(c.archive));
        nextArchive.tasks = nextTasks;
        if (nextTasks.length && !nextArchive.handling.includes("task")) nextArchive.handling.push("task");
        const updated = await window.OA.api(`/api/cards/${c.card_id}/archive`, {
          body: { archive: nextArchive, excluded: false },
        });
        c.archive = updated.archive;
        c.archive_status = updated.archive_status;
      }
      rewriteCache.delete(c.card_id);
      if (activeCardId === c.card_id) renderDetail(c);
      window.OAUI.toast(syncTasks ? "已采用建议意见并同步更新督办草稿" : "已采用并保存建议意见", "ok", {
        actionLabel: "撤销",
        onAction: () => {
          void (async () => {
            await saveCardOpinion(c, prevOpinion);
            if (syncTasks && prevArchive) {
              const restored = await window.OA.api(`/api/cards/${c.card_id}/archive`, {
                body: { archive: prevArchive, excluded: prevExcluded },
              });
              c.archive = restored.archive;
              c.archive_status = restored.archive_status;
              if (activeCardId === c.card_id) renderDetail(c);
            }
          })();
        },
      });
    } catch (e) {
      window.OA.toast(e.message, true);
    }
  }

  function appendChatBubble(stream, role, text, revisedOpinion, onAdopt, revisedTasks = null) {
    const bubble = document.createElement("div");
    bubble.className = `chat-bubble ${role}`;
    const who = document.createElement("div");
    who.className = "chat-role";
    who.textContent = role === "user" ? "我" : "批阅助手";
    const body = document.createElement("div");
    body.textContent = text;
    bubble.append(who, body);
    if (revisedOpinion && onAdopt) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ghost small-btn";
      btn.style.marginTop = "8px";
      btn.textContent = Array.isArray(revisedTasks) ? "✓ 一键采用意见并更新督办" : "✓ 一键采用建议意见";
      btn.addEventListener("click", () => onAdopt(revisedOpinion, revisedTasks));
      bubble.append(btn);
    }
    stream.append(bubble);
    stream.scrollTop = stream.scrollHeight;
  }

  async function renderChatTab(c, pane) {
    pane.textContent = "";
    const stream = document.createElement("div");
    stream.className = "chat-stream";
    const form = document.createElement("form");
    form.className = "row";
    const input = document.createElement("input");
    input.className = "grow";
    input.placeholder = "就这件公文提问或提出修改意见想法，如：改由房管所牵头、限周五前报送";
    const send = document.createElement("button");
    send.type = "submit";
    send.textContent = "发送";
    form.append(input, send);
    pane.append(stream, form);

    const adopt = (nextOpinion, nextTasks) => void adoptSuggestion(c, nextOpinion, nextTasks);

    try {
      const msgs = msgCache.has(c.card_id) ? msgCache.get(c.card_id) : (await window.OA.api(`/api/cards/${c.card_id}/messages`)).messages;
      msgCache.set(c.card_id, msgs);
      if (!msgs.length) {
        const empty = document.createElement("p");
        empty.className = "small muted";
        empty.textContent = "暂无追问记录。可直接询问职责归属、原文出处或请助手根据你的想法重写拟办意见。";
        stream.append(empty);
      } else {
        for (const m of msgs) {
          if (m.role === "assistant") {
            const parsed = splitSuggestedOpinion(m.content);
            appendChatBubble(stream, m.role, m.content, parsed.revisedOpinion, isActionable(c) ? adopt : null);
          } else {
            appendChatBubble(stream, m.role, m.content);
          }
        }
      }
    } catch (e) {
      const p = document.createElement("p");
      p.className = "small bad";
      p.textContent = e.message;
      stream.append(p);
    }

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const q = input.value.trim();
      if (!q) return;
      input.value = "";
      if (stream.querySelector("p.muted")) stream.textContent = "";
      appendChatBubble(stream, "user", q);
      const pending = document.createElement("div");
      pending.className = "chat-bubble assistant";
      pending.textContent = "正在查阅公文与附件…";
      stream.append(pending);
      stream.scrollTop = stream.scrollHeight;
      send.disabled = true;
      try {
        const r = await window.OA.api(`/api/cards/${c.card_id}/ask`, { body: { question: q } });
        pending.remove();
        const bubbleText = r.answer + (r.revised_opinion ? `\n\n【建议意见】${r.revised_opinion}` : "");
        appendChatBubble(stream, "assistant", bubbleText, r.revised_opinion, isActionable(c) ? adopt : null, r.revised_tasks);
        const cached = msgCache.get(c.card_id) || [];
        cached.push({ role: "user", content: q }, { role: "assistant", content: bubbleText });
        msgCache.set(c.card_id, cached);
      } catch (err) {
        pending.textContent = err.message;
      } finally {
        send.disabled = false;
      }
    });
  }

  function renderArchiveTab(c, pane) {
    pane.textContent = "";
    if (!c.archive) {
      const p = document.createElement("p");
      p.className = "small muted";
      p.textContent = "该公文尚无归档草稿（等待批阅完成）。";
      pane.append(p);
      return;
    }
    const host = document.createElement("div");
    const det = document.createElement("details");
    det.className = "archive";
    det.open = true;
    const sum = document.createElement("summary");
    sum.textContent = "归档配置 ";
    const st = document.createElement("span");
    st.className = "archive-state small";
    sum.append(st);
    const body = document.createElement("div");
    body.className = "archive-body";
    det.append(sum, body);
    host.append(det);
    pane.append(host);
    if (window.OAMemory) window.OAMemory.renderArchive(host, c);
    det.open = true;
  }

  function renderPublishTab(c, pane) {
    pane.textContent = "";
    if (!window.OADocsPublish || !window.OADocsPublish.oaCardPublication) return;
    window.OADocsPublish.oaCardPublication(pane, c);
    const det = pane.querySelector("details");
    if (det) {
      det.open = true;
    } else {
      const p = document.createElement("p");
      p.className = "small muted";
      p.textContent = "当前公文状态不支持发布到 Google Docs（需批阅完成且未标记“不入库”）。";
      pane.append(p);
    }
  }

  async function saveCardOpinion(c, text) {
    await window.OA.api(`/api/cards/${c.card_id}/opinion`, { body: { opinion: text } });
    c.final_opinion = text;
    opinionDrafts.delete(c.card_id);
    const dirtyEl = $("#r-opinion-state");
    if (dirtyEl) {
      dirtyEl.className = "small muted";
      dirtyEl.textContent = "已保存";
    }
    const ta = $("#r-opinion");
    if (ta && ta.value !== text) ta.value = text;
  }

  function renderDetail(c) {
    const box = $("#review-detail");
    if (!box) return;
    box.textContent = "";

    if (!c) {
      const empty = document.createElement("div");
      empty.className = "review-empty";
      const h = document.createElement("h3");
      h.textContent = cards.length ? "请选择左侧公文" : "等待开始批阅";
      const p = document.createElement("p");
      p.className = "small muted";
      p.textContent = cards.length ? "点击左侧清单任意公文查看摘要、证据与拟办意见。" : "点击上方“开始批阅”读取最新待办公文。";
      empty.append(h, p);
      box.append(empty);
      return;
    }

    const k = c.card;
    const head = document.createElement("div");
    head.className = "review-head";

    const back = document.createElement("button");
    back.type = "button";
    back.className = "ghost small-btn review-back-btn";
    back.textContent = "← 返回待批清单";
    back.addEventListener("click", () => {
      mobileDetailOpen = false;
      render();
    });
    head.append(back);

    const top = document.createElement("div");
    top.className = "review-head-top";
    const titleWrap = document.createElement("div");
    titleWrap.style.minWidth = "0";

    const meta = document.createElement("div");
    meta.className = "review-meta-line";
    const idChip = document.createElement("span");
    idChip.className = "mini-tag tnum";
    idChip.textContent = `ID ${c.request_id}`;
    meta.append(idChip);
    if (c.sender) meta.append(document.createTextNode(c.sender));
    if (c.received_at) meta.append(document.createTextNode(` · ${c.received_at}`));

    const h2 = document.createElement("h2");
    h2.className = "review-title";
    h2.textContent = `${c.seq}. ${c.title}`;
    titleWrap.append(meta, h2);

    const statusWrap = document.createElement("div");
    statusWrap.className = "row";
    statusWrap.style.margin = "0";
    const badge = document.createElement("span");
    badge.className = `badge ${c.status}`;
    badge.textContent = STATUS[c.status] || c.status;
    statusWrap.append(badge);
    if (c.status === "unknown") {
      const recheck = document.createElement("button");
      recheck.type = "button";
      recheck.className = "ghost small-btn";
      recheck.textContent = "核验结果";
      recheck.addEventListener("click", async () => {
        try {
          await window.OA.api(`/api/cards/${c.card_id}/recheck`, { body: {} });
          await window.OA.reloadBatch();
        } catch (e) {
          window.OA.toast(e.message, true);
        }
      });
      statusWrap.append(recheck);
    }
    top.append(titleWrap, statusWrap);
    head.append(top);

    const sum = document.createElement("p");
    sum.className = "review-summary";
    sum.textContent = k ? k.summary : c.status === "reviewing" ? "智能体正在阅读正文与附件…" : c.status === "queued" ? "排队等待批阅…" : "";
    if (sum.textContent) head.append(sum);

    if (k && k.relevance) {
      const relRow = document.createElement("div");
      relRow.className = "review-rel-row";
      const pill = document.createElement("span");
      pill.className = `mini-tag${k.relevance.has_task ? " accent" : ""}`;
      pill.textContent = `${k.relevance.has_task ? "涉及分管单位任务" : "分管单位无具体任务"}${k.relevance.units.length ? `：${k.relevance.units.join("、")}` : ""}${k.relevance.reason ? `（${k.relevance.reason}）` : ""}`;
      relRow.append(pill);
      if (k.completeness_notes) {
        const cn = document.createElement("span");
        cn.className = "muted";
        cn.textContent = `读取：${k.completeness_notes}`;
        relRow.append(cn);
      }
      head.append(relRow);
    }

    const checks = (k && k.needs_human_check) || [];
    if (checks.length) {
      const alert = document.createElement("div");
      alert.className = "review-alert";
      const txt = document.createElement("span");
      txt.textContent = `⚠️ 需人工核对：${checks.join("；")}`;
      const jumpDoc = document.createElement("button");
      jumpDoc.type = "button";
      jumpDoc.className = "ghost small-btn";
      jumpDoc.textContent = "查看原文/原图";
      jumpDoc.addEventListener("click", () => {
        activeSubTab = "doc";
        renderDetail(c);
        void ensureDocument(c);
      });
      alert.append(txt, jumpDoc);
      head.append(alert);
    }

    if (c.error) {
      const err = document.createElement("div");
      err.className = "review-alert bad";
      err.textContent = c.error;
      head.append(err);
    }

    // 可点击证据胶囊
    if (k && k.evidence && k.evidence.length) {
      const evList = document.createElement("div");
      evList.className = "ev-list";
      for (const ev of k.evidence) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ev-btn";
        const loc = document.createElement("span");
        loc.className = "ev-loc";
        loc.textContent = `📍 ${[ev.source, ev.location].filter(Boolean).join(" · ")}`;
        const qt = document.createElement("span");
        qt.className = "ev-quote";
        qt.textContent = ev.quote || "";
        btn.append(loc, qt);
        btn.addEventListener("click", () => void jumpToEvidence(c, ev));
        evList.append(btn);
      }
      head.append(evList);
    }

    // 现代拟办意见撰写器
    const editable = isActionable(c);
    const opVal = currentOpinion(c);
    const isDirty = opVal.trim() !== (c.final_opinion || "").trim();

    const composer = document.createElement("div");
    composer.className = "composer-box";
    const cTop = document.createElement("div");
    cTop.className = "composer-top";
    const cLbl = document.createElement("label");
    cLbl.setAttribute("for", "r-opinion");
    cLbl.textContent = "拟办意见";
    const cState = document.createElement("span");
    cState.id = "r-opinion-state";
    cState.className = isDirty ? "small warn" : "small muted";
    cState.textContent = isDirty ? "未保存更改" : editable ? "已保存" : STATUS[c.status] || "";
    cTop.append(cLbl, cState);

    const ta = document.createElement("textarea");
    ta.id = "r-opinion";
    ta.className = "opinion";
    ta.rows = 3;
    ta.value = opVal;
    ta.disabled = !editable;
    ta.addEventListener("input", () => {
      opinionDrafts.set(c.card_id, ta.value);
      const dirty = ta.value.trim() !== (c.final_opinion || "").trim();
      cState.className = dirty ? "small warn" : "small muted";
      cState.textContent = dirty ? "未保存更改" : "已保存";
    });

    const cFoot = document.createElement("div");
    cFoot.className = "composer-foot";
    const leftBtns = document.createElement("div");
    leftBtns.className = "row wrap";
    leftBtns.style.margin = "0";

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "ghost small-btn";
    saveBtn.textContent = "保存意见";
    saveBtn.disabled = !editable;
    saveBtn.addEventListener("click", async () => {
      try {
        await saveCardOpinion(c, ta.value);
        window.OA.toast("意见已保存");
      } catch (e) {
        window.OA.toast(e.message, true);
      }
    });

    const quickBtn = document.createElement("button");
    quickBtn.type = "button";
    quickBtn.className = "ghost small-btn";
    quickBtn.textContent = "填入“已阅。”";
    quickBtn.disabled = !editable;
    quickBtn.addEventListener("click", async () => {
      const prev = ta.value;
      try {
        await saveCardOpinion(c, "已阅。");
        window.OAUI.toast("已填入并保存“已阅。”", "ok", {
          actionLabel: "撤销",
          onAction: () => void saveCardOpinion(c, prev),
        });
      } catch (e) {
        window.OA.toast(e.message, true);
      }
    });
    leftBtns.append(saveBtn, quickBtn);

    const rightBtns = document.createElement("div");
    rightBtns.className = "composer-actions";

    const chkWrap = document.createElement("label");
    chkWrap.id = "r-detail-approve-wrap";
    chkWrap.className = `composer-check${selected.has(c.card_id) ? " checked" : ""}`;
    const chk = document.createElement("input");
    chk.id = "r-detail-approve";
    chk.type = "checkbox";
    chk.disabled = !editable;
    chk.checked = selected.has(c.card_id);
    chk.addEventListener("change", () => {
      chk.checked ? selected.add(c.card_id) : selected.delete(c.card_id);
      chkWrap.classList.toggle("checked", chk.checked);
      renderList(filteredCards());
      renderApproveBar();
    });
    chkWrap.append(chk, document.createTextNode("加入待批准提交"));

    const submitOneBtn = document.createElement("button");
    submitOneBtn.id = "r-detail-submit";
    submitOneBtn.type = "button";
    submitOneBtn.className = "small-btn";
    submitOneBtn.textContent = c.status === "submitting" ? "正在提交…" : c.status === "submitted" ? "已提交" : "批准并提交本件";
    submitOneBtn.disabled = !editable || submitting;
    submitOneBtn.addEventListener("click", () => void approveSingle(c));

    rightBtns.append(chkWrap, submitOneBtn);
    cFoot.append(leftBtns, rightBtns);
    composer.append(cTop, ta, cFoot);

    if (editable) {
      const rwBar = document.createElement("div");
      rwBar.className = "composer-rewrite";
      const rwInput = document.createElement("input");
      rwInput.type = "text";
      rwInput.className = "grow";
      rwInput.placeholder = "输入想法让助手重写拟办意见，如：改由房管所牵头、限周五前报送";
      const rwBtn = document.createElement("button");
      rwBtn.type = "button";
      rwBtn.className = "ghost small-btn";
      rwBtn.textContent = "按想法重写";
      const runRewrite = async () => {
        const idea = rwInput.value.trim();
        if (!idea) return;
        rwBtn.disabled = true;
        rwBtn.textContent = "重写中…";
        try {
          const prompt = `请根据我的以下想法重新拟定本件公文的拟办意见（如涉及责任单位或截止时间变化，请一并调整督办草稿）：${idea}`;
          const r = await window.OA.api(`/api/cards/${c.card_id}/ask`, { body: { question: prompt } });
          rwInput.value = "";
          const bubbleText = r.answer + (r.revised_opinion ? `\n\n【建议意见】${r.revised_opinion}` : "");
          if (msgCache.has(c.card_id)) {
            msgCache.get(c.card_id).push({ role: "user", content: prompt }, { role: "assistant", content: bubbleText });
          }
          rewriteCache.set(c.card_id, r);
          if (activeCardId === c.card_id) renderDetail(c);
        } catch (e) {
          window.OA.toast(e.message, true);
          rwBtn.disabled = false;
          rwBtn.textContent = "按想法重写";
        }
      };
      rwBtn.addEventListener("click", () => void runRewrite());
      rwInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void runRewrite();
        }
      });
      rwBar.append(rwInput, rwBtn);
      composer.append(rwBar);

      const preview = rewriteCache.get(c.card_id);
      if (preview) {
        const boxRw = document.createElement("div");
        boxRw.className = "rewrite-preview";
        if (preview.answer) {
          const ans = document.createElement("div");
          ans.className = "small muted";
          ans.textContent = preview.answer;
          boxRw.append(ans);
        }
        if (preview.revised_opinion) {
          const opBox = document.createElement("div");
          opBox.className = "rewrite-opinion";
          opBox.textContent = preview.revised_opinion;
          boxRw.append(opBox);
        }
        if (Array.isArray(preview.revised_tasks)) {
          const tInfo = document.createElement("div");
          tInfo.className = "small";
          tInfo.textContent = preview.revised_tasks.length
            ? `同步调整督办草稿（${preview.revised_tasks.length} 项）：${preview.revised_tasks.map((t) => `${t.item}${t.units?.length ? `（${t.units.join("、")}）` : ""}${t.deadline ? ` [${t.deadline}]` : ""}`).join("；")}`
            : "同步清空督办草稿（无须督办事项）";
          boxRw.append(tInfo);
        }
        const acts = document.createElement("div");
        acts.className = "row wrap";
        acts.style.margin = "4px 0 0";
        if (preview.revised_opinion) {
          const adoptBtn = document.createElement("button");
          adoptBtn.type = "button";
          adoptBtn.className = "small-btn";
          adoptBtn.textContent = Array.isArray(preview.revised_tasks) ? "✓ 采用意见并同步督办" : "✓ 采用并保存";
          adoptBtn.addEventListener("click", () => void adoptSuggestion(c, preview.revised_opinion, preview.revised_tasks));
          acts.append(adoptBtn);
        }
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "ghost small-btn";
        closeBtn.textContent = "收起";
        closeBtn.addEventListener("click", () => {
          rewriteCache.delete(c.card_id);
          renderDetail(c);
        });
        acts.append(closeBtn);
        boxRw.append(acts);
        composer.append(boxRw);
      }
    }

    head.append(composer);
    box.append(head);

    // 子页签栏
    const subbar = document.createElement("div");
    subbar.className = "review-subbar";
    const subGroup = document.createElement("div");
    subGroup.className = "seg-group";
    const tabs = [
      ["doc", "原文与附件", ""],
      ["chat", "追问助手", ""],
      ["archive", "归档与督办", hasArchiveWarning(c) ? "warn" : ""],
      ["publish", "发布到 Docs", ""],
    ];
    for (const [key, label, warnTone] of tabs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `seg-tab${activeSubTab === key ? " active" : ""}`;
      btn.dataset.subtab = key;
      btn.textContent = warnTone ? `${label} · 需核对` : label;
      btn.addEventListener("click", () => {
        activeSubTab = key;
        renderDetail(c);
      });
      subGroup.append(btn);
    }
    subbar.append(subGroup);

    const subbody = document.createElement("div");
    subbody.id = "r-subbody";
    subbody.className = "review-subbody";
    box.append(subbar, subbody);

    if (activeSubTab === "doc") renderDocTab(c, subbody);
    else if (activeSubTab === "chat") void renderChatTab(c, subbody);
    else if (activeSubTab === "archive") renderArchiveTab(c, subbody);
    else renderPublishTab(c, subbody);
  }

  // ---------- 正式结构化审批确认弹窗 ----------
  async function confirmApprovalModal(latestCards, opts = {}) {
    const single = Boolean(opts.single);
    return new Promise((resolve) => {
      let current = [...latestCards];
      let settled = false;
      const done = (ids) => {
        if (settled) return;
        settled = true;
        resolve(ids);
      };

      function show() {
        if (!current.length) {
          done(null);
          return;
        }
        const blocked = current.filter(hasArchiveWarning);
        const body = document.createElement("div");
        if (blocked.length) {
          const warn = document.createElement("div");
          warn.className = "review-alert";
          warn.textContent = single
            ? "⚠️ 本件包含“需核对”或缺责任单位的督办事项，请先在「归档与督办」核对后再提交。"
            : `⚠️ 有 ${blocked.length} 件包含“需核对”或缺责任单位的督办事项，请先在「归档与督办」核对或从本批移出。`;
          body.append(warn);
        }

        const listEl = document.createElement("div");
        listEl.className = "approve-modal-list";
        current.forEach((c, idx) => {
          const item = document.createElement("div");
          item.className = "approve-modal-item";
          const h = document.createElement("div");
          h.className = "approve-modal-head";
          const t = document.createElement("div");
          t.className = "approve-modal-title";
          t.textContent = single ? c.title : `${idx + 1}. ${c.title}`;
          h.append(t);
          if (!single) {
            const rm = document.createElement("button");
            rm.type = "button";
            rm.className = "ghost small-btn";
            rm.textContent = "移出本批";
            rm.addEventListener("click", () => {
              selected.delete(c.card_id);
              current = current.filter((x) => x.card_id !== c.card_id);
              render();
              window.OAUI.closeModal();
              if (current.length) show();
              else done(null);
            });
            h.append(rm);
          }

          const op = document.createElement("div");
          op.className = "approve-modal-opinion";
          op.textContent = c.final_opinion || "（空意见）";

          const meta = document.createElement("div");
          meta.className = "row wrap small muted";
          const arcText =
            c.archive_status === "excluded"
              ? "归档：不入库"
              : c.archive && c.archive.tasks && c.archive.tasks.length
                ? `归档：新增 ${c.archive.tasks.length} 项督办`
                : c.archive && c.archive.task_links && c.archive.task_links.length
                  ? "归档：关联已有督办"
                  : "归档：常规归档";
          const stBadge = document.createElement("span");
          stBadge.className = `badge ${hasArchiveWarning(c) ? "unknown" : "submitted"}`;
          stBadge.textContent = hasArchiveWarning(c) ? "需先核对" : "可提交";
          meta.append(document.createTextNode(arcText), stBadge);

          item.append(h, op, meta);
          listEl.append(item);
        });
        body.append(listEl);

        const foot = document.createDocumentFragment();
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.className = "ghost";
        cancel.textContent = "取消";
        cancel.addEventListener("click", () => {
          done(null);
          window.OAUI.closeModal();
        });
        const ok = document.createElement("button");
        ok.type = "button";
        ok.disabled = blocked.length > 0;
        ok.textContent = single ? "确认批准并提交本件" : `确认批准并提交（${current.length} 件）`;
        ok.addEventListener("click", () => {
          done(current.map((c) => c.card_id));
          window.OAUI.closeModal();
        });
        foot.append(cancel, ok);

        window.OAUI.modal({
          title: single ? "批准并提交本件 OA 确认单" : `批准并提交 OA 确认单（${current.length} 件）`,
          subtitle: single
            ? "请核对本件拟办意见与归档去向，确认后提交并按签字日志核验"
            : "请逐件核对拟办意见与归档去向，确认后串行提交并按签字日志核验",
          bodyEl: body,
          footerEl: foot,
          wide: true,
          onClose: () => done(null),
        });
      }

      show();
    });
  }

  let submitting = false;

  async function approveCards(targetIds, opts = {}) {
    if (submitting) return;
    const single = Boolean(opts.single);
    const idSet = new Set(targetIds || []);
    const items = cards.filter((c) => idSet.has(c.card_id) && isActionable(c));
    if (!items.length) return;

    submitting = true;
    const batchBtn = $("#btn-approve");
    const singleBtn = $("#r-detail-submit");
    if (batchBtn) batchBtn.disabled = true;
    if (singleBtn) singleBtn.disabled = true;

    try {
      // 先保存所有有未保存改动的意见
      for (const c of items) {
        if (opinionDrafts.has(c.card_id)) {
          const draft = opinionDrafts.get(c.card_id);
          if (draft.trim() !== (c.final_opinion || "").trim()) {
            await saveCardOpinion(c, draft);
          }
        }
      }
      const latest = (await window.OA.api(`/api/batches/${batchId}`)).cards.filter((c) => idSet.has(c.card_id) && isActionable(c));
      if (!latest.length) {
        window.OA.toast("当前公文已提交或不可提交", true);
        return;
      }
      const bridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.oaApprove;
      let ids;
      if (bridge) {
        ids = latest.map((c) => c.card_id);
      } else {
        ids = await confirmApprovalModal(latest, { single });
        if (!ids || !ids.length) return;
      }

      let r;
      if (bridge) {
        const chosen = latest.filter((c) => ids.includes(c.card_id));
        const reply = await bridge.postMessage({ card_ids: ids, count: chosen.length, titles: chosen.map((c) => c.title) });
        if (!reply || reply.cancelled) {
          window.OA.toast("已取消批准");
          return;
        }
        if (reply.error) throw new Error(reply.error);
        r = reply.result;
      } else {
        r = await window.OA.api("/api/approve", { body: { card_ids: ids } });
      }
      for (const id of ids) selected.delete(id);
      if (r.rejected && r.rejected.length) {
        const reasons = r.rejected.map((x) => x.reason).join("；");
        window.OA.toast(`${r.preview_id ? "部分已开始提交" : "未开始提交"}；${r.rejected.length} 件未能冻结：${reasons}`, !r.preview_id);
      } else {
        window.OA.toast(single ? "已开始提交本件，结果会自动更新" : "已开始提交，结果会自动更新");
      }
      await window.OA.reloadBatch();
    } catch (e) {
      window.OA.toast(e.message, true);
    } finally {
      submitting = false;
      const bBtn = $("#btn-approve");
      const sBtn = $("#r-detail-submit");
      if (bBtn) bBtn.disabled = false;
      const cur = cards.find((c) => c.card_id === activeCardId);
      if (sBtn) sBtn.disabled = !(cur && isActionable(cur));
    }
  }

  async function approveSingle(c) {
    if (!c || !isActionable(c)) return;
    await approveCards([c.card_id], { single: true });
  }

  async function approveSelected() {
    await approveCards([...selected], { single: false });
  }

  function render(opts = {}) {
    updateNavBadge();
    renderFilterBar();
    const list = filteredCards();
    const prevActive = activeCardId;
    let cur = list.find((c) => c.card_id === activeCardId) || list[0] || null;
    if (cur) activeCardId = cur.card_id;
    else activeCardId = null;

    const split = $("#review-split");
    if (split) split.classList.toggle("mobile-detail", mobileDetailOpen && Boolean(cur));

    renderList(list);

    // 后台 SSE 刷新时若用户正在当前详情内输入，保护焦点与编辑态不被打断
    const activeEl = document.activeElement;
    const inDetail = Boolean(activeEl && activeEl.closest && activeEl.closest("#review-detail"));
    const sameCard = prevActive && prevActive === activeCardId;
    if (opts.preserveDetailFocus && inDetail && sameCard) {
      if (activeEl.id === "r-opinion") {
        const start = activeEl.selectionStart;
        const end = activeEl.selectionEnd;
        renderDetail(cur);
        const ta = $("#r-opinion");
        if (ta) {
          ta.focus();
          if (typeof start === "number" && typeof end === "number") ta.setSelectionRange(start, end);
        }
      }
      renderApproveBar();
      return;
    }

    renderDetail(cur);
    renderApproveBar();
  }

  function setBatch(id, nextCards) {
    const switched = batchId !== id;
    batchId = id;
    cards = nextCards || [];
    if (switched) {
      selected.clear();
      opinionDrafts.clear();
      docCache.clear();
      attState.clear();
      msgCache.clear();
      activeCardId = cards[0] ? cards[0].card_id : null;
      activeSubTab = "doc";
      mobileDetailOpen = false;
      render();
    } else {
      for (const sid of [...selected]) {
        if (!cards.find((c) => c.card_id === sid && isActionable(c))) selected.delete(sid);
      }
      render({ preserveDetailFocus: true });
    }
  }

  function clearSelection() {
    selected.clear();
    render();
  }

  document.addEventListener("DOMContentLoaded", () => {
    $("#r-search")?.addEventListener("input", (e) => {
      search = e.target.value;
      render();
    });
    $("#r-pick-notask")?.addEventListener("click", () => {
      let added = 0;
      for (const c of cards) {
        if (isActionable(c) && c.card && c.card.relevance && !c.card.relevance.has_task && !needsHumanCheck(c)) {
          if (!selected.has(c.card_id)) {
            selected.add(c.card_id);
            added++;
          }
        }
      }
      window.OA.toast(added ? `已一键勾选 ${added} 件“无任务·已阅”公文` : "没有可一键勾选的无任务公文");
      render();
    });
    $("#btn-approve")?.addEventListener("click", () => void approveSelected());
    $("#btn-approve-clear")?.addEventListener("click", clearSelection);

    // 桌面快捷键：J/K 或上下键切件，Space 勾选，Cmd/Ctrl+S 保存当前意见
    document.addEventListener("keydown", (e) => {
      if (!document.body.classList.contains("v-review")) return;
      const modalOpen = !document.getElementById("modal-backdrop")?.classList.contains("hidden");
      if (modalOpen) return;

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        const cur = cards.find((c) => c.card_id === activeCardId);
        if (cur && isActionable(cur)) {
          e.preventDefault();
          const ta = $("#r-opinion");
          void saveCardOpinion(cur, ta ? ta.value : currentOpinion(cur))
            .then(() => window.OA.toast("意见已保存"))
            .catch((err) => window.OA.toast(err.message, true));
        }
        return;
      }

      if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
      const list = filteredCards();
      if (!list.length) return;
      const idx = list.findIndex((c) => c.card_id === activeCardId);
      if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        if (idx < list.length - 1) {
          activeCardId = list[idx + 1].card_id;
          render();
        }
      } else if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        if (idx > 0) {
          activeCardId = list[idx - 1].card_id;
          render();
        }
      } else if (e.key === " ") {
        const cur = list[idx];
        if (cur && isActionable(cur)) {
          e.preventDefault();
          selected.has(cur.card_id) ? selected.delete(cur.card_id) : selected.add(cur.card_id);
          render();
        }
      }
    });
  });

  window.OAReader = {
    openAttachmentModal: openAttachmentModalByUrls,
    openLightbox: openLightboxByUrl,
    attachmentExtBadge,
  };

  window.OAReview = {
    setBatch,
    clearSelection,
    getCards: () => cards,
    approveSingle,
    approveSelected,
  };
})();
