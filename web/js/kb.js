// 三栏式智能笔记本工作台（Open Notebook 底座）：
// 左栏笔记本与来源勾选/上传 + 中栏多轮流式问答与政务场景模式 + 右栏原文溯源/笔记沉淀/音频播客。
// 所有业务文本均经 textContent / value 写入，绝不拼装 HTML。
(() => {
  "use strict";
  const $ = (s, root = document) => root.querySelector(s);
  const GLOBAL_ID = "__global__";

  const MODES = [
    { id: "free", label: "自由问答", placeholder: "输入任何问题，综合当前已勾选来源作答…" },
    { id: "policy_qa", label: "查现行口径", placeholder: "查政策标准/依据，如：老旧小区改造奖补标准是多少？（自动跳过已废止文件）" },
    { id: "diff_compare", label: "新旧对比", placeholder: "勾选新旧文件后提问，如：对比 2024 与 2026 版办法的核心标准变化" },
    { id: "entity_timeline", label: "查历史脉络", placeholder: "输入小区/项目/企业名，梳理历次收文、批示与办理进展" },
    { id: "draft_material", label: "起草材料", placeholder: "如：基于勾选来源起草一份物业规范化工作汇报提纲（800字以内）" },
  ];

  const STATUS_LABELS = {
    active: ["有效", "ok"],
    expired: ["已过期", "warn"],
    superseded: ["已替代", "bad"],
    repealed: ["已废止", "bad"],
  };

  function el(tag, attrs, ...children) {
    const n = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === "text") n.textContent = v;
        else if (k === "class") n.className = v;
        else if (k === "checked") n.checked = Boolean(v);
        else if (k === "disabled") n.disabled = Boolean(v);
        else if (k === "value") n.value = v;
        else n.setAttribute(k, String(v));
      }
    }
    for (const c of children) if (c !== null && c !== undefined && c !== false) n.append(c);
    return n;
  }

  /**
   * 安全的纯 DOM Markdown 渲染器（绝不使用 innerHTML，兼容中文紧贴加粗、嵌套列表、表格、代码块及可点击引用 [1]/[1-3]）。
   */
  function renderInlineMd(text, citeByIndex) {
    const frag = document.createDocumentFragment();
    // 匹配行内代码、加粗、斜体、以及可点击引用 [1] / [1-3] / [1, 2]
    const re = /`([^`\n]+)`|\*\*([^*\n]+?)\*\*|\*([^*\n]+?)\*|\[(\d+(?:\s*[-–,，]\s*\d+)*)\]/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) frag.append(document.createTextNode(text.slice(last, m.index)));
      if (m[1] !== undefined) {
        frag.append(el("code", { class: "kb-md-code", text: m[1] }));
      } else if (m[2] !== undefined) {
        const strong = document.createElement("strong");
        strong.append(renderInlineMd(m[2], citeByIndex));
        frag.append(strong);
      } else if (m[3] !== undefined) {
        const em = document.createElement("em");
        em.append(renderInlineMd(m[3], citeByIndex));
        frag.append(em);
      } else if (m[4] !== undefined) {
        const rawNums = m[4];
        const nums = [];
        for (const seg of rawNums.split(/[,，]/)) {
          const range = seg.trim().match(/^(\d+)\s*[-–]\s*(\d+)$/);
          if (range) {
            const a = Number(range[1]);
            const b = Number(range[2]);
            if (b >= a && b - a <= 15) {
              for (let k = a; k <= b; k++) nums.push(k);
            }
          } else if (/^\d+$/.test(seg.trim())) {
            nums.push(Number(seg.trim()));
          }
        }
        const matched = citeByIndex ? nums.filter((n) => citeByIndex.has(n)) : [];
        if (matched.length) {
          for (const n of matched) {
            const c = citeByIndex.get(n);
            const btn = el("button", {
              type: "button",
              class: `kb-inline-cite${c.is_obsolete ? " obsolete" : ""}`,
              title: `${c.title}${c.doc_no ? `（${c.doc_no}）` : ""}`,
              text: String(n),
            });
            btn.addEventListener("click", () => void openSourceEvidence(c.source_id, c));
            frag.append(btn);
          }
        } else {
          frag.append(document.createTextNode(m[0]));
        }
      }
      last = re.lastIndex;
    }
    if (last < text.length) frag.append(document.createTextNode(text.slice(last)));
    return frag;
  }

  function renderMarkdown(mdText, citations) {
    const root = document.createDocumentFragment();
    const citeByIndex = new Map();
    if (Array.isArray(citations)) {
      for (const c of citations) citeByIndex.set(Number(c.index), c);
    }
    const lines = String(mdText || "").replace(/\r\n?/g, "\n").split("\n");
    let i = 0;

    const isTableSep = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
    const splitTableRow = (line) => {
      const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
      return trimmed.split("|").map((cell) => cell.trim());
    };
    const isListLine = (line) => /^(\s*)([-*•]|\d+[.、)])\s+(.*)$/.exec(line);

    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i++;
        continue;
      }

      // 1. 围栏代码块
      if (/^\s*```/.test(line)) {
        const codeLines = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        const pre = el("pre", { class: "kb-md-pre" }, el("code", { text: codeLines.join("\n") }));
        root.append(pre);
        continue;
      }

      // 2. 分割线
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
        root.append(el("hr", { class: "kb-md-hr" }));
        i++;
        continue;
      }

      // 3. 标题 # ~ ####
      const hMatch = /^\s*(#{1,4})\s+(.+?)\s*#*$/.exec(line);
      if (hMatch) {
        const lvl = hMatch[1].length;
        const tag = lvl === 1 ? "h3" : lvl === 2 ? "h4" : "h5";
        const h = el(tag, { class: `kb-md-h kb-md-h${lvl}` });
        h.append(renderInlineMd(hMatch[2], citeByIndex));
        root.append(h);
        i++;
        continue;
      }

      // 4. 引用块 >
      if (/^\s*>\s?/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ""));
          i++;
        }
        const bq = el("blockquote", { class: "kb-md-quote" });
        bq.append(renderMarkdown(qLines.join("\n"), citations));
        root.append(bq);
        continue;
      }

      // 5. 表格
      if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const headers = splitTableRow(line);
        i += 2;
        const table = el("table", { class: "kb-md-table" });
        const thead = document.createElement("thead");
        const hr = document.createElement("tr");
        for (const cell of headers) {
          const th = document.createElement("th");
          th.append(renderInlineMd(cell, citeByIndex));
          hr.append(th);
        }
        thead.append(hr);
        table.append(thead);
        const tbody = document.createElement("tbody");
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          const rowCells = splitTableRow(lines[i]);
          const tr = document.createElement("tr");
          for (let cIdx = 0; cIdx < Math.max(headers.length, rowCells.length); cIdx++) {
            const td = document.createElement("td");
            td.append(renderInlineMd(rowCells[cIdx] || "", citeByIndex));
            tr.append(td);
          }
          tbody.append(tr);
          i++;
        }
        table.append(tbody);
        root.append(el("div", { class: "kb-md-table-wrap" }, table));
        continue;
      }

      // 6. 列表（支持一级有序/无序 + 缩进嵌套子列表）
      const firstList = isListLine(line);
      if (firstList) {
        const baseIndent = firstList[1].length;
        const isOrdered = /^\d+/.test(firstList[2]);
        const listEl = el(isOrdered ? "ol" : "ul", { class: "kb-md-list" });
        let lastLi = null;
        while (i < lines.length) {
          const cur = lines[i];
          if (!cur.trim()) {
            // 仅当下一行仍是同级或子级列表项时继续当前列表
            if (i + 1 < lines.length && isListLine(lines[i + 1])) {
              i++;
              continue;
            }
            break;
          }
          const lm = isListLine(cur);
          if (!lm) break;
          const indent = lm[1].length;
          const curOrdered = /^\d+/.test(lm[2]);
          if (indent > baseIndent && lastLi) {
            let sub = lastLi.querySelector(":scope > ul.kb-md-sublist, :scope > ol.kb-md-sublist");
            if (!sub) {
              sub = el(curOrdered ? "ol" : "ul", { class: "kb-md-sublist" });
              lastLi.append(sub);
            }
            const subLi = document.createElement("li");
            subLi.append(renderInlineMd(lm[3], citeByIndex));
            sub.append(subLi);
            i++;
            continue;
          }
          if (indent === baseIndent && curOrdered !== isOrdered) break;
          const li = document.createElement("li");
          li.append(renderInlineMd(lm[3], citeByIndex));
          listEl.append(li);
          lastLi = li;
          i++;
        }
        root.append(listEl);
        continue;
      }

      // 7. 普通段落（合并连续非特殊行）
      const paraLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^\s*(?:```|#{1,4}\s|>\s?|(?:---+|\*\*\*+|___+)\s*$)/.test(lines[i]) &&
        !isListLine(lines[i]) &&
        !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
      ) {
        paraLines.push(lines[i]);
        i++;
      }
      const p = el("p", { class: "kb-md-p" });
      paraLines.forEach((pl, idx) => {
        if (idx > 0) p.append(document.createElement("br"));
        p.append(renderInlineMd(pl, citeByIndex));
      });
      root.append(p);
    }

    return root;
  }

  const state = {
    status: null,
    notebooks: [],
    activeNotebookId: GLOBAL_ID,
    sources: [],
    selectedSourceIds: new Set(),
    activeSourceId: null,
    sessions: [],
    activeSessionId: null,
    messages: [],
    mode: "policy_qa",
    rightTab: "evidence",
    evidence: null, // { sourceDetail, citation? }
    notes: [],
    podcasts: [],
    streaming: false,
    abortCtrl: null,
  };

  function isGlobal() {
    return state.activeNotebookId === GLOBAL_ID;
  }

  function renderStatusBanner() {
    const pill = $("#kb-nb-status");
    const nativeBtn = $("#kb-nb-native");
    const migrateBtn = $("#kb-nb-migrate");
    const cloudTab = document.querySelector('[data-kb-tab="cloud"]');
    const banner = $("#kb-nb-banner");
    const wb = $("#kb-workbench");
    const st = state.status;
    if (!st) return;

    const isNlm = st.provider === "notebooklm";
    const providerLabel = isNlm ? "Gemini Notebook" : "Open Notebook";
    if (cloudTab) cloudTab.classList.toggle("hidden", !st.cloud_docs_enabled);
    if (nativeBtn) {
      const showNative = Boolean(st.enabled && st.ui_url);
      nativeBtn.classList.toggle("hidden", !showNative);
      if (showNative) {
        nativeBtn.href = st.ui_url;
        nativeBtn.textContent = isNlm ? "打开 Gemini Notebook" : "Open Notebook 后台";
      }
    }
    if (migrateBtn) migrateBtn.classList.toggle("hidden", !st.enabled || !st.reachable || isNlm);

    if (pill) {
      pill.textContent = "";
      pill.className = `kb-status-pill ${st.enabled && st.reachable ? "ok" : "warn"}`;
      pill.append(
        el("span", { class: "kb-dot" }),
        el("span", { text: !st.enabled ? `${providerLabel} 未启用` : st.reachable ? `${providerLabel} 已连接` : `${providerLabel} 未连通` }),
      );
    }

    if (!st.enabled || !st.reachable) {
      if (wb) wb.classList.add("hidden");
      if (banner) {
        banner.classList.remove("hidden");
        banner.className = "kb-banner warn";
        banner.textContent = "";
        const msg = !st.enabled
          ? `${providerLabel} 知识库尚未启用。请先在 config.json / 设置中开启 notebook.enabled。`
          : `无法连接 ${providerLabel}（${st.base_url}）：${st.error || "请检查桥接服务与登录态"}。当前仍可切换到「政策台账」进行本机检索。`;
        const btnRetry = el("button", { type: "button", class: "ghost small-btn", text: "重新检测连接" });
        btnRetry.addEventListener("click", () => void load(true));
        const btnLocal = el("button", { type: "button", class: "small-btn", text: "切到政策台账" });
        btnLocal.addEventListener("click", () => document.querySelector('[data-kb-tab="local"]')?.click());
        banner.append(
          el("div", { class: "small", text: msg }),
          el("div", { class: "row", style: "margin:0" }, btnRetry, btnLocal),
        );
      }
      return;
    }

    if (banner) banner.classList.add("hidden");
    if (wb) wb.classList.remove("hidden");
  }

  function renderNotebookSelect() {
    const sel = $("#kb-nb-select");
    if (!sel) return;
    sel.textContent = "";
    sel.append(el("option", { value: GLOBAL_ID, text: "🌐 全部笔记本（全局语义检索）" }));
    for (const nb of state.notebooks) {
      const badge = nb.is_default === "policy" ? " · 政策" : nb.is_default === "oa" ? " · 公文" : "";
      sel.append(el("option", { value: nb.id, text: `${nb.name}${badge} (${nb.source_count})` }));
    }
    if (state.activeNotebookId !== GLOBAL_ID && !state.notebooks.some((n) => n.id === state.activeNotebookId)) {
      state.activeNotebookId = state.notebooks[0]?.id || GLOBAL_ID;
    }
    sel.value = state.activeNotebookId;
    const addBtn = $("#kb-src-add");
    if (addBtn) addBtn.disabled = isGlobal();
  }

  function renderSources() {
    const box = $("#kb-src-list");
    const countEl = $("#kb-src-count");
    if (!box) return;
    box.textContent = "";
    if (countEl) {
      countEl.textContent = isGlobal()
        ? `全局 ${state.sources.length} 份`
        : `已选 ${state.selectedSourceIds.size} / ${state.sources.length}`;
    }
    if (!state.sources.length) {
      box.append(el("p", { class: "small muted", text: isGlobal() ? "知识库暂无来源，可点击「存量迁移」或切换到具体笔记本添加。" : "本笔记本暂无来源，点击上方「+ 添加来源」导入 PDF/Word/链接/文本。" }));
      return;
    }
    for (const s of state.sources) {
      const item = el("div", {
        class: `kb-src-item${state.activeSourceId === s.id ? " active" : ""}${s.is_obsolete ? " obsolete" : ""}`,
      });
      if (!isGlobal()) {
        const chk = el("input", { type: "checkbox", checked: state.selectedSourceIds.has(s.id) });
        chk.addEventListener("change", () => {
          if (chk.checked) state.selectedSourceIds.add(s.id);
          else state.selectedSourceIds.delete(s.id);
          if (countEl) countEl.textContent = `已选 ${state.selectedSourceIds.size} / ${state.sources.length}`;
        });
        item.append(chk);
      }
      const main = el("div", { class: "kb-src-main" });
      main.append(el("div", { class: "kb-src-title", text: s.title }));
      const meta = el("div", { class: "kb-src-meta" });
      if (s.doc_no) meta.append(el("span", { class: "kb-tag", text: s.doc_no }));
      if (s.doc_status && STATUS_LABELS[s.doc_status]) {
        const [label, cls] = STATUS_LABELS[s.doc_status];
        meta.append(el("span", { class: `kb-tag ${cls}`, text: label }));
      } else if (s.is_obsolete) {
        meta.append(el("span", { class: "kb-tag bad", text: "已失效" }));
      }
      if (s.status && s.status !== "ready") {
        meta.append(el("span", { class: "kb-tag warn", text: s.status === "failed" ? "索引失败" : "处理中…" }));
      }
      main.append(meta);
      main.addEventListener("click", () => void openSourceEvidence(s.id));
      item.append(main);

      if (!isGlobal()) {
        if (state.status?.provider === "notebooklm" && s.source_type === "link") {
          const refBtn = el("button", { type: "button", class: "kb-src-del", title: "从 Google Docs/链接同步最新内容", text: "↻" });
          refBtn.addEventListener("click", async (e) => {
            e.stopPropagation();
            refBtn.disabled = true;
            try {
              await window.OA.api(`/api/kb/sources/${encodeURIComponent(s.id)}/refresh`, {
                body: { notebook_id: state.activeNotebookId },
              });
              window.OA.toast(`已触发同步：${s.title}`);
              await loadNotebookData();
            } catch (err) {
              window.OA.toast(err.message, true);
            } finally {
              refBtn.disabled = false;
            }
          });
          item.append(refBtn);
        }
        const del = el("button", { type: "button", class: "kb-src-del", title: "从此笔记本移除", text: "✕" });
        del.addEventListener("click", async (e) => {
          e.stopPropagation();
          if (!(await window.OAUI.confirm({ title: "移除来源", message: `确认从当前笔记本移除“${s.title}”？`, confirmLabel: "移除", danger: true }))) return;
          try {
            await window.OA.api(`/api/kb/notebooks/${encodeURIComponent(state.activeNotebookId)}/sources/unlink`, {
              body: { source_id: s.id },
            });
            window.OA.toast("已移除来源");
            await loadNotebookData();
          } catch (err) {
            window.OA.toast(err.message, true);
          }
        });
        item.append(del);
      }
      box.append(item);
    }
  }

  function renderModeBar() {
    const bar = $("#kb-mode-bar");
    const ta = $("#kb-chat-input");
    if (!bar) return;
    bar.textContent = "";
    for (const m of MODES) {
      const btn = el("button", {
        type: "button",
        class: `kb-mode-pill${state.mode === m.id ? " active" : ""}`,
        text: m.label,
      });
      btn.addEventListener("click", () => {
        state.mode = m.id;
        // 切到「查现行口径」时自动取消勾选已失效/已废止文件，避免误引旧规
        if (m.id === "policy_qa" && !isGlobal() && state.sources.length) {
          state.selectedSourceIds = new Set(state.sources.filter((s) => !s.is_obsolete).map((s) => s.id));
          renderSources();
        }
        renderModeBar();
      });
      bar.append(btn);
    }
    const cur = MODES.find((m) => m.id === state.mode) || MODES[0];
    if (ta) ta.placeholder = cur.placeholder;
  }

  function renderSessionBar() {
    const bar = $("#kb-session-bar");
    if (!bar) return;
    bar.textContent = "";
    if (isGlobal()) {
      bar.append(el("span", { class: "small muted", text: "🌐 当前为全局跨笔记本问答模式（自动检索全部笔记本中的政策、公文与笔记）" }));
      return;
    }
    const sel = el("select", { id: "kb-session-select", class: "grow" });
    sel.append(el("option", { value: "", text: "（新建临时会话，发送即创建）" }));
    for (const s of state.sessions) {
      sel.append(el("option", { value: s.id, text: s.title || "未命名对话" }));
    }
    sel.value = state.activeSessionId || "";
    sel.addEventListener("change", () => void selectSession(sel.value || null));

    const newBtn = el("button", { type: "button", class: "ghost small-btn", text: "+ 新对话" });
    newBtn.addEventListener("click", () => {
      state.activeSessionId = null;
      state.messages = [];
      renderSessionBar();
      renderChat();
    });

    const delBtn = el("button", { type: "button", class: "ghost small-btn", text: "删除对话", disabled: !state.activeSessionId });
    delBtn.addEventListener("click", async () => {
      if (!state.activeSessionId) return;
      if (!(await window.OAUI.confirm({ title: "删除对话", message: "确认删除当前历史会话？", confirmLabel: "删除", danger: true }))) return;
      try {
        await window.OA.api(`/api/kb/sessions/${encodeURIComponent(state.activeSessionId)}/delete`, { body: {} });
        state.activeSessionId = null;
        state.messages = [];
        await loadSessions();
        renderChat();
      } catch (err) {
        window.OA.toast(err.message, true);
      }
    });

    bar.append(sel, newBtn, delBtn);
  }

  function renderChat() {
    const stream = $("#kb-chat-stream");
    if (!stream) return;
    stream.textContent = "";
    if (!state.messages.length) {
      const empty = el(
        "div",
        { class: "kb-empty-state" },
        el("h4", { text: isGlobal() ? "全库智能问答" : "当前笔记本多轮问答" }),
        el("p", {
          class: "small muted",
          text: isGlobal()
            ? "跨所有政策、历史公文与沉淀笔记进行语义检索，回答自动附带出处与政策效力预警。"
            : "在左栏勾选要参考的来源，选择上方政务场景模式，即可开始多轮追问、对比或起草材料。",
        }),
      );
      const quick = el("div", { class: "kb-quick-prompts" });
      const samples = [
        ["policy_qa", "现行老旧小区改造奖补标准及申报条件是什么？"],
        ["diff_compare", "对比所选新旧文件在标准、时限和责任单位上的主要变化"],
        ["entity_timeline", "梳理近期物业管理专项整治的历次部署与办理要求"],
        ["draft_material", "基于所选资料起草一份工作推进情况汇报提纲"],
      ];
      for (const [m, q] of samples) {
        const b = el("button", { type: "button", class: "kb-quick-prompt", text: q });
        b.addEventListener("click", () => {
          state.mode = m;
          renderModeBar();
          const ta = $("#kb-chat-input");
          if (ta) {
            ta.value = q;
            ta.focus();
          }
        });
        quick.append(b);
      }
      empty.append(quick);
      stream.append(empty);
      return;
    }

    for (const msg of state.messages) {
      const wrap = el("div", { class: `kb-msg ${msg.role}` });
      const modeLabel = msg.mode && msg.mode !== "free" ? ` · ${(MODES.find((m) => m.id === msg.mode) || {}).label || ""}` : "";
      wrap.append(el("div", { class: "kb-msg-head", text: msg.role === "user" ? `你${modeLabel}` : `知识库助手${modeLabel}` }));
      const bubble = el("div", { class: `kb-msg-bubble${msg.role === "assistant" && msg.content ? " kb-md" : ""}` });
      if (msg.role === "assistant" && msg.content) {
        bubble.append(renderMarkdown(msg.content, msg.citations));
      } else {
        bubble.textContent = msg.content || (msg.pending ? "正在检索并生成回答…" : "");
      }
      wrap.append(bubble);

      if (msg.obsolete_warnings && msg.obsolete_warnings.length) {
        wrap.append(el("div", { class: "kb-warn-box", text: `⚠️ 效力预警：${msg.obsolete_warnings.join("；")}` }));
      }

      if (msg.citations && msg.citations.length) {
        const cites = el("div", { class: "kb-cites" });
        for (const c of msg.citations) {
          const chip = el("button", {
            type: "button",
            class: `kb-cite-chip${c.is_obsolete ? " obsolete" : ""}`,
            title: `${c.title}${c.doc_no ? `（${c.doc_no}）` : ""}${c.is_obsolete ? " [已失效]" : ""}`,
            text: `[${c.index}] ${c.is_obsolete ? "⚠️ " : ""}${c.title}`,
          });
          chip.addEventListener("click", () => void openSourceEvidence(c.source_id, c));
          cites.append(chip);
        }
        wrap.append(cites);
      }

      if (msg.role === "assistant" && !msg.pending && msg.content) {
        const acts = el("div", { class: "kb-msg-actions" });
        const copyBtn = el("button", { type: "button", class: "ghost small-btn", text: "复制" });
        copyBtn.addEventListener("click", async () => {
          await navigator.clipboard.writeText(msg.content);
          window.OA.toast("已复制到剪贴板");
        });
        acts.append(copyBtn);

        if (!isGlobal()) {
          const saveNoteBtn = el("button", { type: "button", class: "ghost small-btn", text: "存为笔记" });
          saveNoteBtn.addEventListener("click", () => openSaveNoteModal(msg.content));
          acts.append(saveNoteBtn);
        }

        const toTaskBtn = el("button", { type: "button", class: "ghost small-btn", text: "转为督办" });
        toTaskBtn.addEventListener("click", () => openToTaskModal(msg.content));
        acts.append(toTaskBtn);

        wrap.append(acts);
      }
      stream.append(wrap);
    }
    stream.scrollTop = stream.scrollHeight;
  }

  function renderRightPane() {
    document.querySelectorAll("[data-kb-right-tab]").forEach((b) => {
      b.classList.toggle("active", b.dataset.kbRightTab === state.rightTab);
    });
    const body = $("#kb-right-body");
    if (!body) return;
    body.textContent = "";

    if (state.rightTab === "evidence") {
      if (!state.evidence) {
        body.append(el("p", { class: "small muted", text: "点击左栏任意来源，或点击回答中的引用编号 [1]，即可在此查看原文片段、文号与政策生效状态。" }));
        return;
      }
      const { sourceDetail: d, citation } = state.evidence;
      body.append(el("h4", { style: "margin:0 0 6px;font-size:14px", text: d.title }));
      if (d.is_obsolete) {
        body.append(el("div", { class: "kb-warn-box", text: "⚠️ 该文件已失效（过期/被替代/已废止），请以现行有效文件为准。" }));
      }
      const meta = el("div", { class: "kb-evidence-meta" });
      const rows = [
        ["文号", d.doc_no || "—"],
        ["发文单位", d.issuer || "—"],
        ["施行/有效期", `${d.effective_date || "—"} 至 ${d.expiry_date || "长期"}`],
        ["来源类型", d.source_type],
      ];
      for (const [k, v] of rows) meta.append(el("span", { class: "muted", text: k }), el("span", { text: v }));
      body.append(meta);
      if (citation?.excerpt) {
        body.append(el("div", { class: "small muted", style: "margin-bottom:4px", text: `引用 [${citation.index}] 命中摘录：` }));
        body.append(el("div", { class: "kb-evidence-excerpt", text: citation.excerpt }));
      }
      body.append(el("div", { class: "small muted", style: "margin-bottom:4px", text: "原文全文：" }));
      body.append(el("div", { class: "kb-evidence-full", text: d.full_text || "（暂无提取文本）" }));
      return;
    }

    if (state.rightTab === "notes") {
      if (isGlobal()) {
        body.append(el("p", { class: "small muted", text: "请先在左栏选择一个具体笔记本，以查看、新建或反向转源该本下的笔记。" }));
        return;
      }
      const topRow = el("div", { class: "row", style: "margin:0 0 8px;justify-content:space-between" });
      topRow.append(el("span", { class: "small muted", text: `共 ${state.notes.length} 条沉淀笔记` }));
      const addNoteBtn = el("button", { type: "button", class: "small-btn", text: "+ 新建笔记" });
      addNoteBtn.addEventListener("click", () => openSaveNoteModal(""));
      topRow.append(addNoteBtn);
      body.append(topRow);

      if (!state.notes.length) {
        body.append(el("p", { class: "small muted", text: "还没有笔记。可将高价值问答一键「存为笔记」，再点击「转为来源」反哺笔记本。" }));
        return;
      }
      for (const n of state.notes) {
        const card = el("div", { class: "kb-note-card" });
        card.append(el("h4", { text: n.title }));
        card.append(el("div", { class: "kb-note-preview", text: n.content }));
        const acts = el("div", { class: "row wrap", style: "margin:0" });
        const editBtn = el("button", { type: "button", class: "ghost small-btn", text: "编辑" });
        editBtn.addEventListener("click", () => openSaveNoteModal(n.content, n));
        const promoteBtn = el("button", { type: "button", class: "ghost small-btn", text: "转为来源" });
        promoteBtn.addEventListener("click", async () => {
          try {
            await window.OA.api(`/api/kb/notes/${encodeURIComponent(n.id)}/promote`, {
              body: { notebook_id: state.activeNotebookId },
            });
            window.OA.toast("笔记已作为新来源加入本笔记本");
            await loadNotebookData();
          } catch (err) {
            window.OA.toast(err.message, true);
          }
        });
        const delBtn = el("button", { type: "button", class: "ghost small-btn", text: "删除" });
        delBtn.addEventListener("click", async () => {
          if (!(await window.OAUI.confirm({ title: "删除笔记", message: `确认删除笔记“${n.title}”？`, confirmLabel: "删除", danger: true }))) return;
          try {
            await window.OA.api(`/api/kb/notes/${encodeURIComponent(n.id)}/delete`, { body: {} });
            await loadNotes();
          } catch (err) {
            window.OA.toast(err.message, true);
          }
        });
        acts.append(editBtn, promoteBtn, delBtn);
        card.append(acts);
        body.append(card);
      }
      return;
    }

    // podcasts
    const form = el("div", { class: "kb-pod-form" });
    const nameIn = el("input", { type: "text", placeholder: "音频简报标题，如：物业新规核心解读" });
    const insIn = el("input", { type: "text", placeholder: "播客侧重点（可选，如：突出奖补标准与时限）" });
    const genRow = el("div", { class: "row", style: "margin:0;justify-content:space-between" });
    const genBtn = el("button", { type: "button", class: "small-btn", text: "生成音频播客" });
    const refBtn = el("button", { type: "button", class: "ghost small-btn", text: "刷新状态" });
    refBtn.addEventListener("click", () => void loadPodcasts());
    genBtn.addEventListener("click", async () => {
      const epName = nameIn.value.trim() || `知识库简报 ${new Date().toISOString().slice(0, 10)}`;
      genBtn.disabled = true;
      genBtn.textContent = "提交中…";
      try {
        await window.OA.api("/api/kb/podcasts/generate", {
          body: {
            notebook_id: isGlobal() ? undefined : state.activeNotebookId,
            source_ids: !isGlobal() && state.selectedSourceIds.size ? [...state.selectedSourceIds] : undefined,
            episode_name: epName,
            instructions: insIn.value.trim() || undefined,
          },
        });
        nameIn.value = "";
        insIn.value = "";
        window.OA.toast("已提交播客生成任务，稍后点击刷新收听");
        await loadPodcasts();
      } catch (err) {
        window.OA.toast(err.message, true);
      } finally {
        genBtn.disabled = false;
        genBtn.textContent = "生成音频播客";
      }
    });
    genRow.append(genBtn, refBtn);
    form.append(
      el("div", { class: "small", style: "font-weight:600", text: "生成专题音频播客（通勤听）" }),
      nameIn,
      insIn,
      genRow,
    );
    body.append(form);

    if (!state.podcasts.length) {
      body.append(el("p", { class: "small muted", text: "暂无已生成的音频播客。" }));
      return;
    }
    for (const ep of state.podcasts) {
      const card = el("div", { class: "kb-pod-card" });
      const stText = ep.status === "completed" ? "已就绪" : ep.status === "failed" ? "失败" : "生成中…";
      const stCls = ep.status === "completed" ? "ok" : ep.status === "failed" ? "bad" : "warn";
      card.append(
        el(
          "div",
          { class: "row", style: "margin:0;justify-content:space-between" },
          el("h4", { text: ep.name }),
          el("span", { class: `kb-tag ${stCls}`, text: stText }),
        ),
      );
      if (ep.error) card.append(el("div", { class: "small bad", text: ep.error }));
      if (ep.audio_available && ep.audio_url) {
        const audio = el("audio", { controls: true, preload: "none", src: ep.audio_url });
        card.append(audio);
      }
      body.append(card);
    }
  }

  // ---------- 数据加载 ----------

  async function openSourceEvidence(sourceId, citation = null) {
    state.activeSourceId = sourceId;
    state.rightTab = "evidence";
    renderSources();
    const body = $("#kb-right-body");
    if (body) body.textContent = "正在读取原文…";
    try {
      const detail = await window.OA.api(`/api/kb/sources/${encodeURIComponent(sourceId)}`);
      state.evidence = { sourceDetail: detail, citation };
      renderRightPane();
    } catch (err) {
      window.OA.toast(err.message, true);
    }
  }

  async function loadSessions() {
    if (isGlobal()) {
      state.sessions = [];
      state.activeSessionId = null;
      renderSessionBar();
      return;
    }
    try {
      const r = await window.OA.api(`/api/kb/sessions?notebook_id=${encodeURIComponent(state.activeNotebookId)}`);
      state.sessions = r.sessions || [];
    } catch {
      state.sessions = [];
    }
    renderSessionBar();
  }

  async function selectSession(sessionId) {
    state.activeSessionId = sessionId;
    if (!sessionId) {
      state.messages = [];
      renderSessionBar();
      renderChat();
      return;
    }
    try {
      const s = await window.OA.api(`/api/kb/sessions/${encodeURIComponent(sessionId)}`);
      state.messages = s.messages || [];
      renderSessionBar();
      renderChat();
    } catch (err) {
      window.OA.toast(err.message, true);
    }
  }

  async function loadNotes() {
    if (isGlobal()) {
      state.notes = [];
      if (state.rightTab === "notes") renderRightPane();
      return;
    }
    try {
      const r = await window.OA.api(`/api/kb/notes?notebook_id=${encodeURIComponent(state.activeNotebookId)}`);
      state.notes = r.notes || [];
    } catch {
      state.notes = [];
    }
    if (state.rightTab === "notes") renderRightPane();
  }

  async function loadPodcasts() {
    try {
      const r = await window.OA.api("/api/kb/podcasts");
      state.podcasts = r.episodes || [];
    } catch {
      state.podcasts = [];
    }
    if (state.rightTab === "podcasts") renderRightPane();
  }

  async function loadNotebookData() {
    const srcUrl = isGlobal() ? "/api/kb/sources" : `/api/kb/notebooks/${encodeURIComponent(state.activeNotebookId)}/sources`;
    const r = await window.OA.api(srcUrl);
    state.sources = r.sources || [];
    if (!isGlobal()) {
      // 默认勾选现行有效来源
      state.selectedSourceIds = new Set(
        (state.mode === "policy_qa" ? state.sources.filter((s) => !s.is_obsolete) : state.sources).map((s) => s.id),
      );
    } else {
      state.selectedSourceIds.clear();
    }
    state.activeSessionId = null;
    state.messages = [];
    renderNotebookSelect();
    renderSources();
    await Promise.all([loadSessions(), loadNotes(), loadPodcasts()]);
    renderChat();
  }

  async function load(force = false) {
    if (state.status && !force && state.notebooks.length) return;
    try {
      state.status = await window.OA.api("/api/kb/status");
      renderStatusBanner();
      if (!state.status.enabled || !state.status.reachable) return;
      const r = await window.OA.api("/api/kb/notebooks");
      state.notebooks = r.notebooks || [];
      if (state.activeNotebookId === GLOBAL_ID && state.status.default_notebooks?.policy_id) {
        state.activeNotebookId = state.status.default_notebooks.policy_id;
      }
      renderModeBar();
      renderRightPane();
      await loadNotebookData();
    } catch (err) {
      window.OA.toast(err.message, true);
    }
  }

  // ---------- 提问（SSE 流式） ----------

  async function sendQuestion() {
    if (state.streaming) {
      state.abortCtrl?.abort();
      return;
    }
    const ta = $("#kb-chat-input");
    const sendBtn = $("#kb-chat-send");
    const q = (ta?.value || "").trim();
    if (!q) return;

    ta.value = "";
    const userMsg = { role: "user", content: q, mode: state.mode };
    const aiMsg = { role: "assistant", content: "", mode: state.mode, pending: true, citations: [], obsolete_warnings: [] };
    state.messages.push(userMsg, aiMsg);
    state.streaming = true;
    state.abortCtrl = new AbortController();
    if (sendBtn) sendBtn.textContent = "停止";
    renderChat();

    try {
      const payload = {
        question: q,
        mode: state.mode,
        global: isGlobal(),
        stream: true,
        ...(!isGlobal()
          ? {
              notebook_id: state.activeNotebookId,
              session_id: state.activeSessionId,
              source_ids: [...state.selectedSourceIds],
            }
          : {}),
      };
      await window.OA.apiStream("/api/kb/chat", payload, {
        signal: state.abortCtrl.signal,
        onEvent(ev) {
          if (ev.type === "delta" && typeof ev.text === "string") {
            aiMsg.content += ev.text;
            renderChat();
          } else if (ev.type === "done" && ev.result) {
            aiMsg.pending = false;
            aiMsg.content = ev.result.answer || aiMsg.content || "（无回答）";
            aiMsg.citations = ev.result.citations || [];
            aiMsg.obsolete_warnings = ev.result.obsolete_warnings || [];
            if (ev.result.session_id && !state.activeSessionId) {
              state.activeSessionId = ev.result.session_id;
              void loadSessions();
            }
            renderChat();
          } else if (ev.type === "error") {
            throw new Error(ev.message || "回答生成失败");
          }
        },
      });
      aiMsg.pending = false;
      renderChat();
    } catch (err) {
      aiMsg.pending = false;
      if (err.name === "AbortError") {
        aiMsg.content = aiMsg.content || "（已停止生成）";
      } else {
        aiMsg.content = `提问失败：${err.message}`;
        window.OA.toast(err.message, true);
      }
      renderChat();
    } finally {
      state.streaming = false;
      state.abortCtrl = null;
      if (sendBtn) sendBtn.textContent = "发送";
    }
  }

  // ---------- 弹窗：新建笔记本、添加来源、保存笔记、转督办 ----------

  function openNewNotebookModal() {
    const nameIn = el("input", { type: "text", placeholder: "如：老旧小区改造专题、物业考核" });
    const descIn = el("input", { type: "text", placeholder: "简短说明（可选）" });
    const form = el(
      "div",
      { class: "kb-modal-form" },
      el("label", {}, "笔记本名称", nameIn),
      el("label", {}, "描述", descIn),
    );
    window.OAUI.modal({
      title: "新建专题笔记本",
      body: form,
      actions: [
        { label: "取消", cls: "ghost" },
        {
          label: "创建",
          onClick: async (close) => {
            const name = nameIn.value.trim();
            if (!name) return window.OA.toast("请输入笔记本名称", true);
            const r = await window.OA.api("/api/kb/notebooks", { body: { name, description: descIn.value.trim() } });
            close();
            const listRes = await window.OA.api("/api/kb/notebooks");
            state.notebooks = listRes.notebooks || [];
            state.activeNotebookId = r.notebook.id;
            await loadNotebookData();
            window.OA.toast(`已创建笔记本「${name}」`);
          },
        },
      ],
    });
  }

  function openAddSourceModal() {
    if (isGlobal()) return window.OA.toast("请先选择一个目标笔记本", true);
    let mode = "file";
    const seg = el("div", { class: "seg-group" });
    const area = el("div", { class: "kb-modal-form" });
    let fileInput, titleIn, urlIn, textIn;

    function draw() {
      seg.textContent = "";
      for (const [id, label] of [["file", "上传文件 (PDF/Word/TXT)"], ["url", "网页链接"], ["text", "粘贴纯文本"]]) {
        const b = el("button", { type: "button", class: `seg-tab${mode === id ? " active" : ""}`, text: label });
        b.addEventListener("click", () => {
          mode = id;
          draw();
        });
        seg.append(b);
      }
      area.textContent = "";
      titleIn = el("input", { type: "text", placeholder: "来源标题（上传文件时可留空自动用文件名）" });
      if (mode === "file") {
        fileInput = el("input", { type: "file", accept: ".pdf,.doc,.docx,.md,.txt,.csv,.html" });
        area.append(el("label", {}, "选择文件（20 MB 以内）", fileInput), el("label", {}, "自定义标题（可选）", titleIn));
      } else if (mode === "url") {
        urlIn = el("input", { type: "url", placeholder: "https://..." });
        area.append(el("label", {}, "网页地址", urlIn), el("label", {}, "自定义标题（可选）", titleIn));
      } else {
        textIn = el("textarea", { rows: "7", placeholder: "粘贴政策条文、会议纪要或工作备忘…" });
        area.append(el("label", {}, "标题", titleIn), el("label", {}, "正文内容", textIn));
      }
    }
    draw();

    const body = el("div", { class: "kb-modal-form" }, seg, area);
    window.OAUI.modal({
      title: "添加知识来源",
      body,
      actions: [
        { label: "取消", cls: "ghost" },
        {
          label: "导入并向量化",
          onClick: async (close) => {
            const nbEnc = encodeURIComponent(state.activeNotebookId);
            if (mode === "file") {
              const f = fileInput.files?.[0];
              if (!f) return window.OA.toast("请先选择文件", true);
              if (f.size > 20 * 1024 * 1024) return window.OA.toast("文件超过 20 MB 限制", true);
              const buf = await f.arrayBuffer();
              const bytes = new Uint8Array(buf);
              let bin = "";
              for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
              await window.OA.api(`/api/kb/notebooks/${nbEnc}/sources/file`, {
                body: { filename: f.name, mime_type: f.type || "application/octet-stream", data_base64: btoa(bin), title: titleIn.value.trim() || f.name },
              });
            } else if (mode === "url") {
              const u = urlIn.value.trim();
              if (!u) return window.OA.toast("请输入网址", true);
              await window.OA.api(`/api/kb/notebooks/${nbEnc}/sources/url`, { body: { url: u, title: titleIn.value.trim() || undefined } });
            } else {
              const t = titleIn.value.trim();
              const c = textIn.value.trim();
              if (!t || !c) return window.OA.toast("标题和正文不能为空", true);
              await window.OA.api(`/api/kb/notebooks/${nbEnc}/sources/text`, { body: { title: t, content: c } });
            }
            close();
            window.OA.toast("来源已导入，正在建立向量索引");
            await loadNotebookData();
          },
        },
      ],
    });
  }

  function openSaveNoteModal(initialContent, existingNote = null) {
    if (isGlobal()) return window.OA.toast("请先选择一个目标笔记本", true);
    const titleIn = el("input", {
      type: "text",
      value: existingNote ? existingNote.title : `知识沉淀 ${new Date().toISOString().slice(0, 10)}`,
      placeholder: "笔记标题",
    });
    const contentIn = el("textarea", { rows: "9", value: initialContent || "" });
    const form = el(
      "div",
      { class: "kb-modal-form" },
      el("label", {}, "笔记标题", titleIn),
      el("label", {}, "内容", contentIn),
    );
    window.OAUI.modal({
      title: existingNote ? "编辑笔记" : "保存为笔记本沉淀笔记",
      body: form,
      actions: [
        { label: "取消", cls: "ghost" },
        {
          label: "保存",
          onClick: async (close) => {
            const title = titleIn.value.trim();
            const content = contentIn.value.trim();
            if (!title || !content) return window.OA.toast("标题与内容不能为空", true);
            if (existingNote) {
              await window.OA.api(`/api/kb/notes/${encodeURIComponent(existingNote.id)}/update`, { body: { title, content } });
            } else {
              await window.OA.api("/api/kb/notes", { body: { notebook_id: state.activeNotebookId, title, content, note_type: "ai" } });
            }
            close();
            state.rightTab = "notes";
            await loadNotes();
            window.OA.toast("笔记已保存");
          },
        },
      ],
    });
  }

  function openToTaskModal(answerText) {
    const firstLine = answerText.split("\n").find((l) => l.trim())?.trim().slice(0, 120) || "";
    const itemIn = el("input", { type: "text", value: firstLine, placeholder: "督办事项一句话描述" });
    const unitsIn = el("input", {
      type: "text",
      value: (window.OA.settings?.()?.context?.supervised_units?.[0]) || "",
      placeholder: "责任单位（顿号或逗号分隔）",
    });
    const deadlineIn = el("input", { type: "date" });
    const dirSel = el(
      "select",
      {},
      el("option", { value: "down", text: "交办分管单位" }),
      el("option", { value: "up", text: "向上级报送" }),
    );
    const form = el(
      "div",
      { class: "kb-modal-form" },
      el("label", {}, "督办事项", itemIn),
      el("label", {}, "责任单位", unitsIn),
      el("label", {}, "截止日期（可选）", deadlineIn),
      el("label", {}, "方向", dirSel),
    );
    window.OAUI.modal({
      title: "将问答结论转为督办事项",
      body: form,
      actions: [
        { label: "取消", cls: "ghost" },
        {
          label: "创建督办",
          onClick: async (close) => {
            const units = unitsIn.value.split(/[、,，\s]+/).filter(Boolean);
            await window.OA.api("/api/kb/actions/to-task", {
              body: {
                item: itemIn.value.trim(),
                units,
                direction: dirSel.value,
                deadline: deadlineIn.value || null,
                quote: answerText.slice(0, 400),
              },
            });
            close();
            window.OA.toast("已创建督办事项并同步台账");
          },
        },
      ],
    });
  }

  // ---------- 事件绑定 ----------

  function bind() {
    $("#kb-nb-select")?.addEventListener("change", (e) => {
      state.activeNotebookId = e.target.value;
      void loadNotebookData();
    });
    $("#kb-nb-new")?.addEventListener("click", openNewNotebookModal);
    $("#kb-nb-refresh")?.addEventListener("click", () => void load(true));
    $("#kb-src-add")?.addEventListener("click", openAddSourceModal);
    $("#kb-src-all")?.addEventListener("click", () => {
      if (isGlobal()) return;
      state.selectedSourceIds = new Set(state.sources.map((s) => s.id));
      renderSources();
    });
    $("#kb-src-active")?.addEventListener("click", () => {
      if (isGlobal()) return;
      state.selectedSourceIds = new Set(state.sources.filter((s) => !s.is_obsolete).map((s) => s.id));
      renderSources();
    });
    $("#kb-src-none")?.addEventListener("click", () => {
      state.selectedSourceIds.clear();
      renderSources();
    });
    $("#kb-chat-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      void sendQuestion();
    });
    $("#kb-chat-input")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void sendQuestion();
      }
    });
    document.querySelectorAll("[data-kb-right-tab]").forEach((b) => {
      b.addEventListener("click", () => {
        state.rightTab = b.dataset.kbRightTab;
        renderRightPane();
        if (state.rightTab === "notes") void loadNotes();
        if (state.rightTab === "podcasts") void loadPodcasts();
      });
    });
    $("#kb-nb-migrate")?.addEventListener("click", async () => {
      if (!(await window.OAUI.confirm({ title: "迁移存量政策库", message: "将本机现有 kb_docs 中的政策文件幂等同步到 Open Notebook「政策与办事依据」笔记本，确认继续？", confirmLabel: "开始迁移" }))) return;
      try {
        window.OA.toast("正在迁移存量政策…");
        const r = await window.OA.api("/api/kb/migrate", { body: {} });
        window.OA.toast(`迁移完成：新增 ${r.created}、更新 ${r.updated}、跳过 ${r.skipped}${r.errors?.length ? `（失败 ${r.errors.length}）` : ""}`, Boolean(r.errors?.length));
        await load(true);
      } catch (err) {
        window.OA.toast(err.message, true);
      }
    });
  }

  bind();
  window.OAKB = { load };
})();
