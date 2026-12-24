// OA 实时公文查询页：按标题/编号/状态/时间检索泛微全量公文（待办、已办、已归档、全部），
// 展示实时办理节点与当前未操作者，点开单件直读表单字段、完整流转签字意见与全屏双模式附件预览。
(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);

  let scope = "all";
  let page = 1;
  let total = null;
  let hasMore = false;
  let items = [];
  let activeId = null;
  let loadingList = false;
  let initialized = false;
  const docCache = new Map();

  function readFilters() {
    const q = ($("#q-keyword")?.value || "").trim();
    const workcode = ($("#q-workcode")?.value || "").trim();
    const dateRange = $("#q-date-range")?.value || "all";
    const dateFrom = ($("#q-date-from")?.value || "").trim();
    const dateTo = ($("#q-date-to")?.value || "").trim();
    const level = $("#q-level")?.value || "";
    return { q, workcode, scope, date_range: dateRange, date_from: dateFrom, date_to: dateTo, level };
  }

  async function runSearch(targetPage = 1) {
    if (loadingList) return;
    loadingList = true;
    page = Math.max(1, targetPage);
    const meta = $("#query-list-meta");
    const listEl = $("#query-list");
    if (meta) meta.textContent = "正在查询 OA 公文…";
    if (listEl && page === 1 && !items.length) {
      listEl.textContent = "正在连接 OA 检索公文…";
    }
    try {
      const f = readFilters();
      const params = new URLSearchParams({ scope: f.scope, page: String(page) });
      if (f.q) params.set("q", f.q);
      if (f.workcode) params.set("workcode", f.workcode);
      if (f.date_range && f.date_range !== "all") params.set("date_range", f.date_range);
      if (f.date_range === "custom") {
        if (f.date_from) params.set("date_from", f.date_from);
        if (f.date_to) params.set("date_to", f.date_to);
      }
      if (f.level) params.set("level", f.level);

      const res = await window.OA.api(`/api/oa/search?${params}`);
      items = Array.isArray(res.items) ? res.items : [];
      total = typeof res.total === "number" ? res.total : null;
      hasMore = Boolean(res.has_more);
      if (!items.some((x) => x.request_id === activeId)) {
        activeId = items[0]?.request_id || null;
      }
      renderList();
      if (activeId) {
        void loadDetail(activeId);
      } else {
        renderEmptyDetail("未找到符合条件的公文，请尝试更换关键词或放宽时间范围。");
      }
    } catch (e) {
      if (meta) meta.textContent = "查询失败";
      if (listEl) {
        listEl.textContent = "";
        const err = document.createElement("p");
        err.className = "small bad";
        err.style.padding = "12px";
        err.textContent = e.message;
        listEl.append(err);
      }
      window.OA.toast(e.message, "bad");
    } finally {
      loadingList = false;
    }
  }

  function renderList() {
    const meta = $("#query-list-meta");
    const listEl = $("#query-list");
    const pager = $("#query-pager");
    if (meta) {
      const totalStr = total !== null ? `共 ${total.toLocaleString()} 件` : `本页 ${items.length} 件`;
      meta.textContent = `${totalStr} · 第 ${page} 页`;
    }
    if (!listEl) return;
    listEl.textContent = "";

    if (!items.length) {
      const empty = document.createElement("p");
      empty.className = "small muted";
      empty.style.padding = "16px";
      empty.textContent = "暂无匹配公文。";
      listEl.append(empty);
    } else {
      for (const it of items) {
        const card = document.createElement("div");
        card.className = `review-item${it.request_id === activeId ? " active" : ""}`;
        card.tabIndex = 0;

        const top = document.createElement("div");
        top.className = "review-item-top";
        const idTag = document.createElement("span");
        idTag.className = "small muted tnum";
        idTag.textContent = `ID ${it.request_id} · ${it.received_at || it.created_at || ""}`;
        const st = document.createElement("span");
        const isArchived = /归档|办结/.test(it.current_node || it.status || "");
        st.className = `badge ${isArchived ? "done" : "ready"}`;
        st.textContent = it.current_node || it.status || "处理中";
        top.append(idTag, st);

        const title = document.createElement("div");
        title.className = "review-item-title";
        title.textContent = it.title;

        const tags = document.createElement("div");
        tags.className = "review-item-tags";
        if (it.creator) {
          const t = document.createElement("span");
          t.className = "tag";
          t.textContent = it.creator;
          tags.append(t);
        }
        if (it.level && it.level !== "正常") {
          const t = document.createElement("span");
          t.className = "tag warn";
          t.textContent = it.level;
          tags.append(t);
        }
        if (it.unoperators) {
          const t = document.createElement("span");
          t.className = "tag accent";
          t.textContent = `待处理：${it.unoperators}`;
          tags.append(t);
        }

        card.append(top, title, tags);
        const select = () => {
          activeId = it.request_id;
          renderList();
          void loadDetail(it.request_id);
        };
        card.addEventListener("click", select);
        card.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            select();
          }
        });
        listEl.append(card);
      }
    }

    if (pager) {
      pager.textContent = "";
      const prev = document.createElement("button");
      prev.type = "button";
      prev.className = "ghost small-btn";
      prev.textContent = "← 上一页";
      prev.disabled = page <= 1;
      prev.addEventListener("click", () => void runSearch(page - 1));

      const lbl = document.createElement("span");
      lbl.className = "small muted tnum";
      lbl.textContent = `第 ${page} 页`;

      const next = document.createElement("button");
      next.type = "button";
      next.className = "ghost small-btn";
      next.textContent = "下一页 →";
      next.disabled = !hasMore;
      next.addEventListener("click", () => void runSearch(page + 1));

      pager.append(prev, lbl, next);
    }
  }

  function renderEmptyDetail(msg) {
    const pane = $("#query-detail");
    if (!pane) return;
    pane.textContent = "";
    const box = document.createElement("div");
    box.className = "panel";
    const p = document.createElement("p");
    p.className = "small muted";
    p.textContent = msg;
    box.append(p);
    pane.append(box);
  }

  async function loadDetail(requestId, force = false) {
    const pane = $("#query-detail");
    if (!pane) return;
    const summaryItem = items.find((x) => x.request_id === requestId) || null;
    if (!force && docCache.has(requestId)) {
      renderDetail(requestId, docCache.get(requestId), summaryItem);
      return;
    }
    pane.textContent = "";
    const loadingBox = document.createElement("div");
    loadingBox.className = "panel";
    loadingBox.textContent = `正在读取公文 ${requestId} 原文与流转意见…`;
    pane.append(loadingBox);
    try {
      const doc = await window.OA.api(`/api/oa/docs/${requestId}`);
      docCache.set(requestId, doc);
      if (activeId === requestId) {
        renderDetail(requestId, doc, summaryItem);
      }
    } catch (e) {
      if (activeId === requestId) {
        pane.textContent = "";
        const errBox = document.createElement("div");
        errBox.className = "panel";
        const p = document.createElement("p");
        p.className = "small bad";
        p.textContent = e.message;
        errBox.append(p);
        pane.append(errBox);
      }
    }
  }

  function renderDetail(requestId, doc, summaryItem) {
    const pane = $("#query-detail");
    if (!pane) return;
    pane.textContent = "";

    const header = document.createElement("div");
    header.className = "panel";

    const topRow = document.createElement("div");
    topRow.className = "row wrap";
    topRow.style.margin = "0 0 8px";
    const idChip = document.createElement("span");
    idChip.className = "tag";
    idChip.textContent = `ID ${requestId}`;
    topRow.append(idChip);
    if (doc.workflow_name || summaryItem?.workflow_name) {
      const wf = document.createElement("span");
      wf.className = "small muted";
      wf.textContent = doc.workflow_name || summaryItem.workflow_name;
      topRow.append(wf);
    }
    const spacer = document.createElement("span");
    spacer.className = "grow";
    topRow.append(spacer);
    if (doc.current_node || summaryItem?.current_node) {
      const nd = document.createElement("span");
      nd.className = "badge ready";
      nd.textContent = `当前节点：${doc.current_node || summaryItem.current_node}`;
      topRow.append(nd);
    }
    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "ghost small-btn";
    refreshBtn.textContent = "刷新";
    refreshBtn.addEventListener("click", () => void loadDetail(requestId, true));
    topRow.append(refreshBtn);

    const h2 = document.createElement("h2");
    h2.style.margin = "0 0 8px";
    h2.textContent = doc.title || summaryItem?.title || `公文 ${requestId}`;

    header.append(topRow, h2);

    if (summaryItem?.unoperators) {
      const holder = document.createElement("div");
      holder.className = "query-holder-banner";
      holder.textContent = `当前待处理人：${summaryItem.unoperators}`;
      header.append(holder);
    }

    // 1. 附件区（置顶展示，最常用）
    const attPanel = document.createElement("div");
    attPanel.className = "panel";
    const ah = document.createElement("h3");
    ah.style.margin = "0 0 10px";
    ah.textContent = `附件（${(doc.attachments || []).length}）`;
    attPanel.append(ah);

    if (!doc.attachments || !doc.attachments.length) {
      const empty = document.createElement("p");
      empty.className = "small muted";
      empty.textContent = "该公文无附件。";
      attPanel.append(empty);
    } else {
      const list = document.createElement("div");
      list.className = "att-card-list";
      for (const a of doc.attachments) {
        const badgeInfo = window.OAReader ? window.OAReader.attachmentExtBadge(a.name) : { label: "附件", cls: "" };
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
        subEl.textContent = a.downloadable ? "点击全屏阅读 · 原版版式（PDF）与精排正文" : "该附件暂不支持下载预览";
        meta.append(nameEl, subEl);

        const readBtn = document.createElement("button");
        readBtn.type = "button";
        readBtn.className = "small-btn";
        readBtn.textContent = "全屏阅读";
        readBtn.disabled = !a.downloadable;
        const openReader = () => {
          if (!a.downloadable || !window.OAReader) return;
          window.OAReader.openAttachmentModal({
            att: a,
            initialPage: 1,
            previewBaseUrl: `/api/oa/docs/${requestId}/attachment/preview?${new URLSearchParams({ id: a.attachment_id })}`,
            readerEndpoint: `/api/oa/docs/${requestId}/attachment/reader`,
            evidenceEndpoint: `/api/oa/docs/${requestId}/evidence`,
          });
        };
        readBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          openReader();
        });
        cardEl.append(badge, meta, readBtn);
        if (a.downloadable) cardEl.addEventListener("click", openReader);
        else cardEl.classList.add("disabled");
        list.append(cardEl);
      }
      attPanel.append(list);
    }

    // 2. 流转与签字意见
    const opPanel = document.createElement("div");
    opPanel.className = "panel";
    const oh = document.createElement("h3");
    oh.style.margin = "0 0 10px";
    oh.textContent = `流转签字意见（${(doc.opinions || []).length}）`;
    opPanel.append(oh);

    if (!doc.opinions || !doc.opinions.length) {
      const p = document.createElement("p");
      p.className = "small muted";
      p.textContent = "暂无签字流转记录。";
      opPanel.append(p);
    } else {
      const timeline = document.createElement("div");
      timeline.className = "query-opinions";
      for (const o of doc.opinions) {
        const row = document.createElement("div");
        row.className = "query-opinion-item";
        const head = document.createElement("div");
        head.className = "query-opinion-head";
        const who = document.createElement("span");
        who.className = "query-opinion-user";
        who.textContent = [o.user, o.department].filter(Boolean).join(" · ") || "经办人";
        const meta = document.createElement("span");
        meta.className = "small muted";
        meta.textContent = [o.node, o.operation, o.at].filter(Boolean).join(" · ");
        head.append(who, meta);
        const body = document.createElement("div");
        body.className = "query-opinion-text";
        body.textContent = o.text || "（无文字意见）";
        row.append(head, body);
        timeline.append(row);
      }
      opPanel.append(timeline);
    }

    // 3. 表单字段
    const fieldsPanel = document.createElement("div");
    fieldsPanel.className = "panel";
    const fh = document.createElement("h3");
    fh.style.margin = "0 0 10px";
    fh.textContent = "表单字段";
    fieldsPanel.append(fh);

    const grid = document.createElement("div");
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
    fieldsPanel.append(grid);

    pane.append(header, attPanel, opPanel, fieldsPanel);
  }

  function onEnter() {
    if (!initialized) {
      initialized = true;
      void runSearch(1);
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("[data-q-scope]").forEach((btn) => {
      btn.addEventListener("click", () => {
        scope = btn.dataset.qScope || "all";
        document.querySelectorAll("[data-q-scope]").forEach((b) => b.classList.toggle("active", b === btn));
        void runSearch(1);
      });
    });

    $("#q-date-range")?.addEventListener("change", () => {
      const isCustom = $("#q-date-range").value === "custom";
      $("#q-custom-dates")?.classList.toggle("hidden", !isCustom);
      if (!isCustom) void runSearch(1);
    });

    $("#q-level")?.addEventListener("change", () => void runSearch(1));

    $("#query-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      void runSearch(1);
    });

    $("#q-reset")?.addEventListener("click", () => {
      if ($("#q-keyword")) $("#q-keyword").value = "";
      if ($("#q-workcode")) $("#q-workcode").value = "";
      if ($("#q-date-range")) $("#q-date-range").value = "all";
      if ($("#q-date-from")) $("#q-date-from").value = "";
      if ($("#q-date-to")) $("#q-date-to").value = "";
      if ($("#q-level")) $("#q-level").value = "";
      $("#q-custom-dates")?.classList.add("hidden");
      scope = "all";
      document.querySelectorAll("[data-q-scope]").forEach((b) => b.classList.toggle("active", b.dataset.qScope === "all"));
      void runSearch(1);
    });
  });

  window.OAQuery = { onEnter, runSearch };
})();
