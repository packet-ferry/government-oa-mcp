// 记忆功能前端：卡片归档区、督办台账、政策知识库。依赖 app.js 暴露的 window.OA（api、toast）。
// 所有文本经 textContent 写入，避免注入。
(() => {
  "use strict";
  const $ = (s, el = document) => el.querySelector(s);
  const H = { policy: "政策文件", task: "督办事项", meeting: "会议活动", info: "信息通报" };
  const REL = { related: "相关", supplements: "补充", conflicts: "可能冲突", supersedes: "替代" };
  const DOCST = { active: "有效", expired: "已过有效期", superseded: "已被替代", repealed: "已废止" };
  const TST = { open: "待办", doing: "办理中", done: "已办结", cancelled: "已取消" };
  let domains = [];
  let units = [];
  const drafts = {}; // card_id -> { archive, excluded }（未保存的修改，重绘时保留）
  const opened = new Set();

  function el(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else if (v === true) e.setAttribute(k, "");
      else if (v !== false && v != null) e.setAttribute(k, v);
    }
    for (const c of kids) if (c) e.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    return e;
  }
  const clone = (o) => JSON.parse(JSON.stringify(o));

  // ---------- 卡片归档区 ----------
  function renderArchive(cardEl, c) {
    const box = $(".archive", cardEl);
    const body = $(".archive-body", cardEl);
    const stateEl = $(".archive-state", cardEl);
    const has = !!c.archive;
    box.classList.toggle("hidden", !has);
    if (!has) return;
    const d = drafts[c.card_id] || { archive: clone(c.archive), excluded: c.archive_status === "excluded" };
    const a = d.archive;
    const editable = ["ready", "submit_failed", "unknown", "submitted"].includes(c.status);
    const dirty = () => {
      drafts[c.card_id] = d;
      stateEl.textContent = "（有未保存的修改）";
    };
    const uncertain = a.tasks.some((t) => t.uncertain || !t.units.length);
    stateEl.textContent = drafts[c.card_id]
      ? "（有未保存的修改）"
      : c.archive_status === "committed"
        ? "已入库"
        : c.archive_status === "excluded"
          ? "不入库"
          : `${a.handling.map((h) => H[h]).join("、") || "未分类"}${a.tasks.length ? ` · ${a.tasks.length} 项事项` : ""}${a.task_links && a.task_links.length ? ` · 关联 ${a.task_links.length} 项旧督办` : ""}${uncertain ? " · ⚠️ 需核对" : ""}`;
    stateEl.classList.toggle("warn", uncertain && c.archive_status !== "committed");
    if (opened.has(c.card_id) || uncertain) box.open = true;
    box.ontoggle = () => (box.open ? opened.add(c.card_id) : opened.delete(c.card_id));
    body.textContent = "";

    // 不入库
    const ex = el("input", { type: "checkbox", disabled: !editable });
    ex.checked = d.excluded;
    ex.addEventListener("change", () => {
      d.excluded = ex.checked;
      dirty();
    });
    body.appendChild(el("label", { class: "check excl" }, ex, "不入库（涉密或敏感文件：不进入知识库和台账）"));

    // 处理方式
    const hRow = el("div", { class: "row wrap" }, el("span", { class: "small muted", text: "处理方式：" }));
    for (const [k, label] of Object.entries(H)) {
      const cb = el("input", { type: "checkbox", disabled: !editable });
      cb.checked = a.handling.includes(k);
      cb.addEventListener("change", () => {
        a.handling = cb.checked ? [...new Set([...a.handling, k])] : a.handling.filter((x) => x !== k);
        if (k === "policy" && cb.checked && !a.policy) a.policy = { doc_no: null, issuer: null, issued_date: null, effective_date: null, expiry_date: null, validity_quote: null, supersedes: [], points: [] };
        dirty();
        rerender();
      });
      hRow.appendChild(el("label", { class: "chip" }, cb, label));
    }
    body.appendChild(hRow);

    // 业务领域
    const dRow = el("div", { class: "row wrap" }, el("span", { class: "small muted", text: "业务领域：" }));
    for (const dm of [...new Set([...domains, ...a.domains])]) {
      const cb = el("input", { type: "checkbox", disabled: !editable });
      cb.checked = a.domains.includes(dm);
      cb.addEventListener("change", () => {
        a.domains = cb.checked ? [...new Set([...a.domains, dm])] : a.domains.filter((x) => x !== dm);
        dirty();
      });
      dRow.appendChild(el("label", { class: "chip" }, cb, dm));
    }
    body.appendChild(dRow);

    // 政策要素
    if (a.handling.includes("policy") && a.policy) {
      const p = a.policy;
      const f = (label, key, type = "text") => {
        const i = el("input", { type, value: p[key] || "", disabled: !editable });
        i.addEventListener("input", () => {
          p[key] = i.value.trim() || null;
          dirty();
        });
        return el("label", { class: "field inline" }, label, i);
      };
      body.appendChild(el("h4", { text: "政策信息" }));
      body.appendChild(el("div", { class: "row wrap" }, f("文号", "doc_no"), f("发文机关", "issuer"), f("成文日期", "issued_date", "date"), f("施行日期", "effective_date", "date"), f("有效期至", "expiry_date", "date")));
      if (p.validity_quote) body.appendChild(el("p", { class: "small muted", text: `原文：${p.validity_quote}` }));
      const sup = el("input", { value: (p.supersedes || []).join("；"), disabled: !editable, placeholder: "本文件废止或替代的旧文件（文号或标题，分号分隔）" });
      sup.addEventListener("input", () => {
        p.supersedes = sup.value.split(/[;；\n]+/).map((x) => x.trim()).filter(Boolean);
        dirty();
      });
      body.appendChild(el("label", { class: "field" }, "替代/废止的旧文件（入库时会把它们标为“已被替代”）", sup));
      if (p.points && p.points.length) {
        const ul = el("ul", { class: "small" });
        for (const pt of p.points) ul.appendChild(el("li", { text: `${pt.text}（${pt.source} ${pt.location}）` }));
        body.appendChild(el("div", {}, el("span", { class: "small muted", text: "要点：" }), ul));
      }
    }

    // 相关旧文件
    if (a.related && a.related.length) {
      const ul = el("ul", { class: "small related" });
      for (const r of a.related) ul.appendChild(el("li", { class: r.relation === "conflicts" ? "warn" : "", text: `【${REL[r.relation] || r.relation}】${r.title}${r.note ? `：${r.note}` : ""}` }));
      body.appendChild(el("div", {}, el("h4", { text: "知识库中的相关文件" }), ul));
    }

    // 关联已有督办事项（回文对账、合并/部分合并）
    const LA = { progress: "记进展", done: "记进展并办结", merge: "合并（催办/补充/延期）" };
    if (a.task_links && a.task_links.length) {
      body.appendChild(el("h4", { text: "关联已有督办事项" }));
      a.task_links.forEach((l, i) => {
        const act = el("select", { disabled: !editable }, ...Object.entries(LA).map(([k, v]) => el("option", { value: k, text: v })));
        act.value = l.action;
        act.addEventListener("change", () => {
          l.action = act.value;
          dirty();
          rerender();
        });
        const nd = el("input", { type: "date", value: l.new_deadline || "", disabled: !editable, class: "hl" });
        nd.addEventListener("input", () => {
          l.new_deadline = nd.value || null;
          dirty();
        });
        const rm = el("button", { type: "button", class: "ghost small-btn", text: "不关联", disabled: !editable });
        rm.addEventListener("click", () => {
          a.task_links.splice(i, 1);
          dirty();
          rerender();
        });
        const mergeFields = [];
        if (l.action === "merge") {
          const mi = el("input", { value: l.merged_item || "", disabled: !editable, class: "grow", placeholder: "合并后更新的事项标题（留空保持原标题）" });
          mi.addEventListener("input", () => {
            l.merged_item = mi.value.trim() || null;
            dirty();
          });
          const au = el("input", { value: (l.add_units || []).join("、"), disabled: !editable, class: "hl", placeholder: "补充责任单位" });
          au.addEventListener("input", () => {
            l.add_units = au.value.split(/[、,，\s]+/).filter(Boolean);
            dirty();
          });
          mergeFields.push(
            el("div", { class: "row wrap" }, el("label", { class: "small grow" }, "合并后标题 ", mi)),
            el("div", { class: "row wrap" }, el("label", { class: "small" }, "补充单位 ", au)),
          );
        }
        body.appendChild(
          el(
            "div",
            { class: "task-edit link" },
            el("div", { text: `↳ ${l.item || l.task_id}` }),
            el("div", { class: "row wrap" }, act, el("label", { class: "small" }, "新截止日期 ", nd), rm),
            ...mergeFields,
            l.note ? el("p", { class: "small muted", text: l.note }) : null,
          ),
        );
      });
      body.appendChild(el("p", { class: "small muted", text: "提交成功后，会在这些事项下记进展（或办结、合并更新标题/单位/期限），不新建重复事项。" }));
    }

    // 线索：项目、小区、企业
    if (a.entities && a.entities.length) {
      const row = el("div", { class: "row wrap" }, el("span", { class: "small muted", text: "线索：" }));
      a.entities.forEach((e, i) => {
        const chip = el("span", { class: "chip entity" }, e.name);
        chip.dataset.name = e.name;
        if (editable) {
          const x = el("button", { type: "button", class: "chip-x", text: "×", title: "移除" });
          x.addEventListener("click", () => {
            a.entities.splice(i, 1);
            dirty();
            rerender();
          });
          chip.appendChild(x);
        }
        row.appendChild(chip);
      });
      body.appendChild(row);
      const hist = el("div", { class: "small entity-hist" });
      body.appendChild(hist);
      loadHistory(a.entities.map((e) => e.name), c.request_id, hist);
    }

    // 督办事项
    body.appendChild(el("h4", { text: "督办事项" }));
    if (!a.tasks.length) body.appendChild(el("p", { class: "small muted", text: "没有需要跟进的事项。" }));
    a.tasks.forEach((t, i) => {
      const item = el("input", { value: t.item, disabled: !editable, class: "grow" });
      item.addEventListener("input", () => {
        t.item = item.value;
        dirty();
      });
      const un = el("input", { value: t.units.join("、"), disabled: !editable, class: "hl", placeholder: "责任单位" });
      un.addEventListener("input", () => {
        t.units = un.value.split(/[、,，\s]+/).filter(Boolean);
        dirty();
      });
      const dl = el("input", { type: "date", value: t.deadline || "", disabled: !editable, class: "hl" });
      dl.addEventListener("input", () => {
        t.deadline = dl.value || null;
        dirty();
      });
      const dir = el("select", { disabled: !editable }, el("option", { value: "down", text: "交办分管单位" }), el("option", { value: "up", text: "向上报送" }));
      dir.value = t.direction;
      dir.addEventListener("change", () => {
        t.direction = dir.value;
        dirty();
      });
      const unc = el("input", { type: "checkbox", disabled: !editable });
      unc.checked = !!t.uncertain;
      unc.addEventListener("change", () => {
        t.uncertain = unc.checked;
        dirty();
        rerender();
      });
      const del = el("button", { type: "button", class: "ghost small-btn", text: "删除", disabled: !editable });
      del.addEventListener("click", () => {
        a.tasks.splice(i, 1);
        dirty();
        rerender();
      });
      const row = el(
        "div",
        { class: `task-edit${t.uncertain || !t.units.length ? " uncertain" : ""}` },
        el("div", { class: "row wrap" }, el("b", { text: `${i + 1}.` }), item),
        el("div", { class: "row wrap" }, el("label", { class: "small" }, "责任单位 ", un), el("label", { class: "small" }, "截止 ", dl), dir, el("label", { class: "small" }, unc, " 需核对"), del),
        el("p", { class: "small muted", text: `${t.deadline_text ? `原文期限：${t.deadline_text}；` : ""}依据：${t.quote || "—"}${t.source ? `（${t.source}）` : ""}` }),
      );
      body.appendChild(row);
    });
    if (editable) {
      const add = el("button", { type: "button", class: "ghost", text: "添加事项" });
      add.addEventListener("click", () => {
        a.tasks.push({ item: "", units: [], direction: "down", deadline: null, deadline_text: null, quote: "人工添加", source: "", uncertain: false });
        if (!a.handling.includes("task")) a.handling.push("task");
        dirty();
        rerender();
      });
      body.appendChild(add);
    }

    // 会议
    if (a.handling.includes("meeting")) {
      const m = a.meeting || (a.meeting = { date: null, time_text: null, place: null, requirements: null });
      const f = (label, key, type = "text") => {
        const i = el("input", { type, value: m[key] || "", disabled: !editable });
        i.addEventListener("input", () => {
          m[key] = i.value.trim() || null;
          dirty();
        });
        return el("label", { class: "field inline" }, label, i);
      };
      body.appendChild(el("h4", { text: "会议" }));
      body.appendChild(el("div", { class: "row wrap" }, f("日期", "date", "date"), f("时间", "time_text"), f("地点", "place")));
    }

    // 操作
    const actions = el("div", { class: "row wrap" });
    if (editable) {
      const save = el("button", { type: "button", class: "ghost", text: c.status === "submitted" ? "保存并重新入库" : "保存归档信息" });
      save.addEventListener("click", async () => {
        try {
          await OA.api(`/api/cards/${c.card_id}/archive`, { body: { archive: d.archive, excluded: d.excluded } });
          delete drafts[c.card_id];
          OA.toast("归档信息已保存");
          await OA.reloadBatch();
        } catch (e) {
          OA.toast(e.message, true);
        }
      });
      actions.appendChild(save);
    }
    if (c.status === "submitted" && c.archive_status === "none") {
      const commit = el("button", { type: "button", text: "补录入库" });
      commit.addEventListener("click", async () => {
        try {
          const r = await OA.api(`/api/cards/${c.card_id}/commit`, { body: {} });
          OA.toast(r.archive_status === "committed" ? "已入库" : r.error || "未入库");
          await OA.reloadBatch();
          refreshReminders();
        } catch (e) {
          OA.toast(e.message, true);
        }
      });
      actions.appendChild(commit);
    }
    actions.appendChild(el("span", { class: "small muted", text: c.status === "submitted" ? "" : "提交成功后自动入库" }));
    body.appendChild(actions);

    function rerender() {
      drafts[c.card_id] = d;
      opened.add(c.card_id);
      renderArchive(cardEl, c);
    }
  }

  const histCache = {};
  async function loadHistory(names, rid, box) {
    const key = `${rid}|${names.join(",")}`;
    try {
      const r = histCache[key] || (histCache[key] = await OA.api(`/api/entities?${new URLSearchParams({ names: names.join(","), exclude: rid })}`));
      box.textContent = "";
      for (const h of r.history) {
        box.appendChild(el("p", { class: "warn", text: `“${h.name}”此前已有 ${h.count} 份相关公文：${h.docs.slice(0, 3).map((d) => `《${d.title}》`).join("、")}${h.count > 3 ? " 等" : ""}` }));
      }
    } catch {
      /* 忽略 */
    }
  }

  // ---------- 批示习惯 ----------
  async function learnStyle() {
    const msg = $("#s-style-msg");
    const out = $("#s-style-out");
    msg.textContent = "正在分析最近的修改记录…";
    out.classList.add("hidden");
    try {
      const r = await OA.api("/api/style/summarize", { body: {} });
      msg.textContent = `分析了 ${r.edits} 件，其中 ${r.changed} 件改过意见。勾选要采用的规则：`;
      out.textContent = "";
      const boxes = r.rules.map((rule) => {
        const cb = el("input", { type: "checkbox" });
        out.appendChild(el("label", { class: "check" }, cb, ` ${rule}`));
        return [cb, rule];
      });
      if (!boxes.length) out.appendChild(el("p", { class: "muted", text: "没有总结出稳定的规律。" }));
      const add = el("button", { type: "button", class: "ghost", text: "加入拟办规则（还需点“保存设置”）" });
      add.addEventListener("click", () => {
        const chosen = boxes.filter(([cb]) => cb.checked).map(([, rule]) => rule);
        if (!chosen.length) return;
        const ta = $("#s-rules");
        ta.value = [ta.value.trim(), ...chosen].filter(Boolean).join("\n");
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        msg.textContent = `已加入 ${chosen.length} 条，请检查后点“保存设置”。`;
        out.classList.add("hidden");
      });
      if (boxes.length) out.appendChild(add);
      out.classList.remove("hidden");
    } catch (e) {
      msg.textContent = e.message;
    }
  }

  // ---------- 周报 ----------
  let week = null;
  const shift = (w, n) => {
    const d = new Date(`${w}T00:00:00`);
    d.setDate(d.getDate() + n);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  function renderWeekly(d) {
    week = d.week;
    $("#w-range").textContent = `${d.range.from} 至 ${d.range.to}`;
    $("#w-export").href = `/api/weekly.md?week=${d.week}`;
    const sum = $("#w-summary");
    sum.classList.toggle("hidden", !d.summary);
    sum.textContent = d.summary || "";
    const stats = $("#w-stats");
    stats.textContent = "";
    for (const [n, label, bad] of [
      [d.reviewed, "批阅"],
      [d.submitted.length, "提交"],
      [d.new_tasks.length, "新增事项"],
      [d.closed_tasks.length, "办结"],
      [d.due_this_week.length, "本周到期"],
      [d.overdue.length, "已逾期", d.overdue.length > 0],
      [d.new_policies.length, "新入库政策"],
    ])
      stats.appendChild(el("div", { class: `stat${bad ? " bad" : ""}` }, el("b", { text: String(n) }), el("span", { text: label })));
    const body = $("#w-body");
    body.textContent = "";
    const sec = (title, items) => {
      const card = el("div", { class: "weekly-sec-card" });
      card.appendChild(el("h3", {}, title, el("span", { class: "badge tnum", text: String(items.length) })));
      const ul = el("ul", {});
      if (!items.length) ul.appendChild(el("li", { class: "muted", text: "无" }));
      for (const x of items) ul.appendChild(el("li", { text: x }));
      card.appendChild(ul);
      body.appendChild(card);
    };
    const tl = (t) => `${t.item}（${(t.units || []).join("、") || "—"}，截止 ${t.deadline || "未定"}）`;
    sec("已逾期事项", d.overdue.map(tl));
    sec("本周到期", d.due_this_week.map(tl));
    sec("新增督办事项", d.new_tasks.map((t) => `${tl(t)}${t.direction === "up" ? " · 向上报送" : ""}`));
    sec("本周办结", d.closed_tasks.map((t) => t.item));
    sec("办理进展", d.progress.map((p) => `${p.item}：${p.text}`));
    sec("新入库政策", d.new_policies.map((p) => `${p.title}${p.doc_no ? `（${p.doc_no}）` : ""}`));
    sec("会议活动", d.meetings.map((m) => `${m.date || ""} ${m.title}${m.place ? `（${m.place}）` : ""}`));
    sec("高频线索", d.hot_entities.map((e) => `${e.name}（${e.count} 份）`));
  }
  async function loadWeekly(w) {
    try {
      renderWeekly(await OA.api(`/api/weekly${w ? `?week=${w}` : ""}`));
    } catch (e) {
      OA.toast(e.message, true);
    }
  }
  async function genWeekly() {
    const msg = $("#w-msg");
    msg.textContent = "正在生成综述…";
    try {
      renderWeekly(await OA.api("/api/weekly/summary", { body: { week } }));
      msg.textContent = "";
    } catch (e) {
      msg.textContent = e.message;
    }
  }

  // ---------- 用量统计 ----------
  const fmt = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万` : String(n));
  async function loadUsage() {
    const box = $("#usage-body");
    if (!box) return;
    box.textContent = "正在加载模型用量统计…";
    try {
      const r = await OA.api(`/api/usage?days=${$("#u-days").value}`);
      box.textContent = "";
      if (!r.docs) {
        box.appendChild(el("p", { class: "muted", text: "这段时间没有批阅记录。" }));
        return;
      }
      const totalTokens = r.models.reduce((acc, m) => acc + (m.input || 0) + (m.output || 0), 0);
      const summary = el(
        "div",
        { class: "w-stats" },
        el("div", { class: "stat" }, el("b", { text: String(r.docs) }), el("span", { text: "统计件数" })),
        el("div", { class: "stat" }, el("b", { text: String(r.models.length) }), el("span", { text: "使用模型数" })),
        el("div", { class: "stat" }, el("b", { text: fmt(totalTokens) }), el("span", { text: "累计 Token" })),
      );
      box.appendChild(summary);
      const t = el("table", { class: "usage-table" });
      t.appendChild(el("tr", {}, ...["模型", "件数", "成功率", "平均输入", "平均输出", "合计"].map((h) => el("th", { text: h }))));
      for (const m of r.models)
        t.appendChild(el("tr", {}, el("td", { text: m.model }), el("td", { text: String(m.docs) }), el("td", { text: `${m.success_rate}%` }), el("td", { text: fmt(m.avg_input) }), el("td", { text: fmt(m.avg_output) }), el("td", { text: fmt(m.input + m.output) })));
      box.appendChild(t);
      box.appendChild(el("p", { class: "muted", text: "单位：token。输入包含公文与附件文字、工具结果；Claude Code 订阅含缓存读写。" }));
      box.appendChild(el("h3", { text: "最耗用的公文" }));
      const ul = el("ul", {});
      for (const x of r.top) ul.appendChild(el("li", { text: `${fmt(x.total)} · ${x.title}（${x.model}）` }));
      box.appendChild(ul);
    } catch (e) {
      box.textContent = e.message;
    }
  }

  // ---------- 移动设备 ----------
  async function loadDevices() {
    const box = $("#d-list");
    try {
      const r = await OA.api("/api/devices");
      const secEnabled = Boolean(OA.settings && OA.settings()?.system?.security?.enabled);
      const isLocal = Boolean(OA.session && OA.session()?.local);
      box.textContent = "";
      if (!r.devices.length) box.appendChild(el("p", { class: "muted", text: "还没有配对的设备。" }));
      for (const d of r.devices) {
        const row = el(
          "div",
          { class: "row wrap device" },
          el("b", { text: d.name }),
          el("span", {
            class: "muted",
            text: `${d.platform === "ios" ? "iPhone" : "Mac"} · 配对于 ${new Date(d.created_at).toLocaleString("zh-CN")}${d.last_seen_at ? ` · 最近使用 ${new Date(d.last_seen_at).toLocaleString("zh-CN")}` : ""}${d.push ? " · 已开推送" : ""}${secEnabled ? (d.restricted_access ? " · 已授权内部访问" : " · 未授权内部访问") : ""}`,
          }),
        );
        if (d.revoked_at) row.appendChild(el("span", { class: "bad", text: "已吊销" }));
        else {
          if (secEnabled && isLocal) {
            const allowed = Boolean(d.restricted_access);
            const perm = el("button", { type: "button", class: "ghost small-btn", text: allowed ? "取消内部访问" : "授权内部访问" });
            perm.addEventListener("click", async () => {
              try {
                await OA.api("/api/assistant/devices/permit", { body: { device_id: d.device_id, allowed: !allowed } });
                loadDevices();
              } catch (e) {
                OA.toast(e.message, true);
              }
            });
            row.appendChild(perm);
          }
          const rv = el("button", { type: "button", class: "danger small-btn", text: "吊销" });
          rv.addEventListener("click", async () => {
            if (!(await window.OAUI.confirm({ title: "吊销设备", message: `确认吊销“${d.name}”？吊销后该设备不能再访问或批准公文。`, confirmLabel: "确认吊销", danger: true }))) return;
            try {
              await OA.api(`/api/devices/${d.device_id}/revoke`, { body: {} });
              loadDevices();
              OA.toast(`已吊销设备“${d.name}”`);
            } catch (e) {
              OA.toast(e.message, true);
            }
          });
          row.appendChild(rv);
        }
        box.appendChild(row);
      }
    } catch (e) {
      box.textContent = e.message;
    }
  }
  async function pairDevice() {
    const qr = $("#d-qr");
    try {
      const r = await OA.api("/api/devices/pairing", { body: {} });
      qr.textContent = "";
      const img = el("img", { alt: "配对二维码", src: `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(r.svg)))}` });
      qr.appendChild(img);
      qr.appendChild(el("p", { class: "small muted", text: `用 iPhone 上的“公文批阅”App 扫码配对，${new Date(r.expires_at).toLocaleTimeString("zh-CN")} 前有效，只能用一次。` }));
      qr.classList.remove("hidden");
      const until = r.expires_at;
      const poll = setInterval(async () => {
        if (Date.now() > until) {
          clearInterval(poll);
          qr.classList.add("hidden");
          return;
        }
        const before = $("#d-list").children.length;
        await loadDevices();
        if ($("#d-list").children.length > before) {
          clearInterval(poll);
          qr.classList.add("hidden");
          OA.toast("设备已配对");
        }
      }, 3000);
    } catch (e) {
      OA.toast(e.message, true);
    }
  }
  async function testPush() {
    try {
      const r = await OA.api("/api/devices/test-push", { body: {} });
      $("#d-msg").textContent = `已发送 ${r.sent} 台${r.failed ? `，失败 ${r.failed} 台` : ""}`;
    } catch (e) {
      $("#d-msg").textContent = e.message;
    }
  }

  // ---------- 页签 ----------
  let view = "review";
  let kbTab = "notebook";
  let weeklyTab = "report";
  function show(v) {
    view = v;
    document.body.className = `v-${v}`;
    document.querySelectorAll(".tab, .mob-tab").forEach((b) => b.classList.toggle("active", b.dataset.view === v));
    if (v === "tasks") loadTasks();
    if (v === "kb") {
      if (kbTab === "cloud") loadCloudVolumes();
      else if (kbTab === "local") loadKb();
      else window.OAKB?.load();
    }
    if (v === "weekly") {
      if (weeklyTab === "usage") loadUsage();
      else loadWeekly(week);
    }
    if (v === "assistant" && window.OAAssistant && window.OAAssistant.load) void window.OAAssistant.load();
    if (v === "settings" && window.OA && window.OA.loadSettings) void window.OA.loadSettings();
  }

  function showWeeklyTab(tab) {
    weeklyTab = tab;
    document.querySelectorAll("[data-weekly-tab]").forEach((b) => b.classList.toggle("active", b.dataset.weeklyTab === tab));
    $("#weekly-pane-report")?.classList.toggle("hidden", tab !== "report");
    $("#weekly-pane-usage")?.classList.toggle("hidden", tab !== "usage");
    $("#weekly-report-tools")?.classList.toggle("hidden", tab !== "report");
    $("#weekly-usage-tools")?.classList.toggle("hidden", tab !== "usage");
    if (tab === "usage") void loadUsage();
    else void loadWeekly(week);
  }

  function showKbTab(tab) {
    kbTab = tab;
    document.querySelectorAll("[data-kb-tab]").forEach((b) => b.classList.toggle("active", b.dataset.kbTab === tab));
    $("#kb-pane-notebook")?.classList.toggle("hidden", tab !== "notebook");
    $("#kb-pane-local")?.classList.toggle("hidden", tab !== "local");
    $("#kb-pane-cloud")?.classList.toggle("hidden", tab !== "cloud");
    if (tab === "cloud") void loadCloudVolumes();
    else if (tab === "local") void loadKb();
    else void window.OAKB?.load();
  }

  async function loadCloudVolumes() {
    const box = $("#kb-volumes");
    if (!box) return;
    box.textContent = "正在加载云端分卷…";
    try {
      const r = await OA.api("/api/assistant/volumes");
      box.textContent = "";
      const cols = [...new Set([...(r.collections || []), ...(r.volumes || []).map((v) => v.collection)])];
      for (const name of cols) {
        const card = el("div", { class: "vol-card" });
        const matches = (r.volumes || []).filter((v) => v.collection === name);
        card.append(
          el(
            "div",
            { class: "vol-card-head" },
            el("h4", { class: "vol-card-title", text: name }),
            el("span", { class: `badge ${matches.length ? "submitted" : ""}`, text: matches.length ? `${matches.length} 卷` : "待创建" }),
          ),
        );
        if (!matches.length) {
          card.append(el("p", { class: "small muted", text: "首次发布时自动创建第 1 卷。" }));
        }
        for (const v of matches) {
          const units = Number(v.units || 0);
          const pct = Math.min(100, Math.round((units / 450000) * 100));
          const item = el("div", { class: "vol-item" });
          const head = el("div", { class: "row wrap" }, el("b", { text: `第 ${v.seq} 卷` }), el("span", { class: `badge ${v.status === "active" ? "submitted" : "unknown"}`, text: v.status }));
          if (v.document_id) {
            const link = el("a", {
              class: "btn-link",
              href: "https://docs.google.com/document/d/" + encodeURIComponent(v.document_id) + "/edit",
              target: "_blank",
              rel: "noopener noreferrer",
              text: "打开 Docs",
            });
            head.append(link);
          }
          const track = el("div", { class: "vol-bar-track" });
          const fill = el("div", { class: "vol-bar-fill" });
          fill.style.width = `${pct}%`;
          track.append(fill);
          const stat = el("div", { class: "small muted tnum", text: `容量：${units >= 10000 ? `${(units / 10000).toFixed(1)} 万` : units} / 45 万 UTF-16 单元（${pct}%）` });
          item.append(head, track, stat);
          card.append(item);
        }
        box.append(card);
      }
    } catch (e) {
      box.textContent = "";
      box.append(el("p", { class: "small muted", text: e.message }));
    }
  }

  async function refreshReminders() {
    try {
      const r = await OA.api("/api/reminders");
      const bar = $("#reminder-bar");
      const badge = $("#tab-tasks-badge");
      const msg = [r.overdue ? `逾期 ${r.overdue} 件` : "", r.soon ? `3 天内到期 ${r.soon} 件` : ""].filter(Boolean).join("，");
      bar.classList.toggle("hidden", !msg);
      bar.textContent = msg ? `督办提醒：${msg}（点击查看）` : "";
      bar.classList.toggle("bad", r.overdue > 0);
      badge.classList.toggle("hidden", !(r.overdue + r.soon));
      badge.textContent = String(r.overdue + r.soon);
      window.OAUI?.refreshNotifBadge((r.overdue || 0) + (r.soon || 0));
    } catch {
      /* 忽略 */
    }
  }

  // ---------- 督办 ----------
  let expandedTaskId = null;

  async function loadTasks() {
    const qs = new URLSearchParams({ status: $("#t-status").value });
    if ($("#t-dir").value) qs.set("direction", $("#t-dir").value);
    if ($("#t-unit").value) qs.set("unit", $("#t-unit").value);
    try {
      const [r, rem] = await Promise.all([
        OA.api(`/api/tasks?${qs}`),
        OA.api("/api/reminders").catch(() => ({ overdue: 0, soon: 0 })),
      ]);
      const badge = $("#tasks-source-badge");
      if (badge) {
        badge.textContent = r.source === "google" ? "Google Tasks · 政务督办" : "本机台账";
        badge.className = `badge ${r.source === "google" ? "submitted" : ""}`;
      }
      if ($("#kpi-overdue")) $("#kpi-overdue").textContent = String(rem.overdue || 0);
      if ($("#kpi-soon")) $("#kpi-soon").textContent = String(rem.soon || 0);
      if ($("#kpi-total")) $("#kpi-total").textContent = String(r.tasks.length);

      if (!units.length) {
        units = r.units;
        for (const u of units) $("#t-unit").appendChild(el("option", { value: u, text: u }));
      }
      renderTasks(r.tasks, r.source === "google");
      const m = await OA.api("/api/meetings");
      const ml = $("#meeting-list");
      ml.textContent = "";
      if (!m.meetings.length) ml.appendChild(el("p", { class: "small muted", text: "暂无会议记录。" }));
      for (const x of m.meetings) {
        ml.appendChild(
          el(
            "div",
            { class: "meeting-card" },
            el("div", { class: "meeting-title", text: x.source_title }),
            el("div", { class: "meeting-meta", text: `${x.date || x.time_text || "时间未定"} · ${x.place || "地点未定"}${x.requirements ? ` · ${x.requirements}` : ""}` }),
          ),
        );
      }
    } catch (e) {
      OA.toast(e.message, true);
    }
  }

  function renderTasks(tasks, google) {
    const box = $("#task-list");
    box.textContent = "";
    if (!tasks.length) {
      box.appendChild(el("p", { class: "small muted", text: "没有符合条件的督办事项。" }));
      return;
    }
    const groups = [
      ["up", "向上报送"],
      ["down", "交办分管单位"],
    ];
    for (const [dir, label] of groups) {
      const list = tasks.filter((t) => t.direction === dir);
      if (!list.length) continue;
      box.appendChild(el("div", { class: "tasks-group-head" }, label, el("span", { class: "badge tnum", text: String(list.length) })));
      for (const t of list) box.appendChild(taskCard(t, google));
    }
  }

  function taskCard(t, google) {
    const canEdit = !google || t.task_id.startsWith("gt_");
    const isOpen = t.status === "open" || t.status === "doing";
    const isExp = expandedTaskId === t.task_id;
    const dueLabel = { overdue: "已逾期", soon: "即将到期", later: "", none: "无明确期限", closed: "" }[t.due];

    const card = el("div", { class: `task-card due-${t.due}` });
    const main = el("div", { class: "task-card-main" });

    const left = el("div", { class: "task-card-left" });
    left.appendChild(el("span", { class: "task-dot" }));
    const info = el("div", { class: "grow" });
    info.appendChild(
      el(
        "div",
        { class: "task-title-row" },
        el("span", { class: "task-title-text", text: t.item }),
        el("span", { class: `badge ${t.status === "done" ? "done" : ""}`, text: TST[t.status] || t.status }),
      ),
    );
    const meta = el("div", { class: "task-meta-line" });
    meta.append(
      el("span", { text: `责任单位：${t.units.join("、") || "—"}` }),
      el("span", { text: "·" }),
      el("span", {
        class: `tnum${t.due === "overdue" && isOpen ? " overdue-text" : t.due === "soon" && isOpen ? " soon-text" : ""}`,
        text: `截止：${t.deadline || t.deadline_text || "—"}${dueLabel ? `（${dueLabel}）` : ""}`,
      }),
      el("span", { text: "·" }),
      el("span", { text: `来源：${t.source_title}（${t.request_id}）` }),
    );
    info.appendChild(meta);
    if (t.progress.length) {
      const ul = el("ul", { class: "task-progress-list" });
      for (const p of t.progress) ul.appendChild(el("li", { text: `${new Date(p.at).toLocaleString("zh-CN")} ${p.text}` }));
      info.appendChild(ul);
    }
    left.appendChild(info);

    const actions = el("div", { class: "task-actions" });
    if (canEdit) {
      if (isOpen) {
        const doneBtn = el("button", { type: "button", class: "ghost small-btn", text: "✓ 办结" });
        doneBtn.addEventListener("click", async () => {
          const prevStatus = t.status;
          try {
            await OA.api(`/api/tasks/${t.task_id}`, { body: { status: "done" } });
            window.OAUI?.toast(`已办结：${t.item}`, "ok", {
              actionLabel: "撤销",
              onAction: async () => {
                await OA.api(`/api/tasks/${t.task_id}`, { body: { status: prevStatus } });
                loadTasks();
                refreshReminders();
              },
            });
            loadTasks();
            refreshReminders();
          } catch (e) {
            OA.toast(e.message, true);
          }
        });
        actions.appendChild(doneBtn);
      }
      const toggleBtn = el("button", { type: "button", class: "ghost small-btn", text: isExp ? "收起" : isOpen ? "进展 / 改期" : "编辑" });
      toggleBtn.addEventListener("click", () => {
        expandedTaskId = isExp ? null : t.task_id;
        loadTasks();
      });
      actions.appendChild(toggleBtn);
    }
    main.append(left, actions);
    card.appendChild(main);

    if (canEdit && isExp) {
      const editor = el("div", { class: "task-inline-editor" });
      const note = el("input", { class: "grow", placeholder: "记录进展，如：已督促房管所，周五前报送" });
      const st = el(
        "select",
        {},
        ...Object.entries(TST)
          .filter(([k]) => !google || k === "open" || k === "done")
          .map(([k, v]) => el("option", { value: k, text: v })),
      );
      st.value = t.status;
      const dl = el("input", { type: "date", value: t.deadline || "" });
      const save = el("button", { type: "button", class: "small-btn", text: "保存" });
      save.addEventListener("click", async () => {
        const body = {};
        if (note.value.trim()) body.progress = note.value.trim();
        if (st.value !== t.status) body.status = st.value;
        if ((dl.value || null) !== t.deadline) body.deadline = dl.value || null;
        if (!Object.keys(body).length) return;
        try {
          await OA.api(`/api/tasks/${t.task_id}`, { body });
          expandedTaskId = null;
          OA.toast("已更新督办事项");
          loadTasks();
          refreshReminders();
        } catch (e) {
          OA.toast(e.message, true);
        }
      });
      editor.append(note, st, dl, save);
      card.appendChild(editor);
    }

    return card;
  }

  // ---------- 知识库 ----------
  async function loadKb() {
    const q = $("#kb-q").value.trim();
    const box = $("#kb-list");
    try {
      if (q) {
        const st = $("#kb-status").value;
        const r = await OA.api(`/api/kb/search?${new URLSearchParams({ q, inactive: st === "active" ? "0" : "1" })}`);
        const dm = $("#kb-domain").value;
        renderDocs(r.results.filter((d) => (!dm || d.domains.includes(dm)) && (st === "all" || (st === "active") === (d.status === "active"))));
      } else {
        const qs = new URLSearchParams({ status: $("#kb-status").value });
        if ($("#kb-domain").value) qs.set("domain", $("#kb-domain").value);
        const r = await OA.api(`/api/kb?${qs}`);
        if ($("#kb-domain").options.length <= 1) for (const d of r.domains) $("#kb-domain").appendChild(el("option", { value: d, text: d }));
        renderDocs(r.docs);
      }
    } catch (e) {
      box.textContent = e.message;
    }
  }

  function renderDocs(docs) {
    const box = $("#kb-list");
    box.textContent = "";
    if (!docs.length) box.appendChild(el("p", { class: "muted", text: "没有找到文件。政策文件在批准提交成功后自动入库。" }));
    for (const d of docs) {
      const det = el(
        "details",
        { class: `kb-doc st-${d.status}` },
        el("summary", {}, el("span", { class: "title", text: d.title }), " ", el("span", { class: `badge st-${d.status}`, text: DOCST[d.status] || d.status })),
      );
      det.appendChild(el("div", { class: "meta", text: [d.doc_no, d.issuer, d.issued_date, (d.domains || []).join("、")].filter(Boolean).join(" · ") }));
      if (d.points && d.points.length) {
        const ul = el("ul", { class: "small" });
        for (const p of d.points) ul.appendChild(el("li", { text: `${p.text}（${p.source} ${p.location}）` }));
        det.appendChild(ul);
      }
      for (const s of d.snippets || []) det.appendChild(el("p", { class: "small snippet", text: `${s.source} ${s.location}：${s.text}` }));
      const body = el("div", { class: "kb-body small" });
      const more = el("button", { type: "button", class: "ghost", text: "查看正文" });
      more.addEventListener("click", async () => {
        try {
          const r = await OA.api(`/api/kb/${d.doc_id}`);
          body.textContent = "";
          if (!r.chunks.length) body.appendChild(el("p", { class: "muted", text: `正文尚未入库（${r.doc.text_status}）` }));
          for (const c of r.chunks) body.appendChild(el("p", {}, el("b", { text: `${c.source} ${c.location}　` }), c.text));
        } catch (e) {
          body.textContent = e.message;
        }
      });
      const stSel = el("select", {}, el("option", { value: "", text: "改状态…" }), el("option", { value: "active", text: "有效" }), el("option", { value: "superseded", text: "已被替代" }), el("option", { value: "repealed", text: "已废止" }));
      stSel.addEventListener("change", async () => {
        if (!stSel.value) return;
        try {
          await OA.api(`/api/kb/${d.doc_id}/status`, { body: { status: stSel.value } });
          loadKb();
        } catch (e) {
          OA.toast(e.message, true);
        }
      });
      det.appendChild(el("div", { class: "row wrap" }, more, stSel));
      det.appendChild(body);
      box.appendChild(det);
    }
  }

  async function ask(e) {
    e.preventDefault();
    const q = $("#kb-question").value.trim();
    if (!q) return;
    const box = $("#kb-answer");
    box.classList.remove("hidden");
    box.textContent = "正在查阅知识库…";
    try {
      const r = await OA.api("/api/kb/ask", { body: { question: q } });
      box.textContent = "";
      box.appendChild(el("p", { class: "answer", text: r.answer }));
      if (r.citations.length) {
        const ul = el("ul", { class: "small" });
        for (const c of r.citations) ul.appendChild(el("li", { text: `${c.title} ${c.location}` }));
        box.appendChild(el("div", {}, el("span", { class: "small muted", text: "出处：" }), ul));
      }
    } catch (err) {
      box.textContent = err.message;
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll(".tab, .mob-tab").forEach((b) => b.addEventListener("click", () => show(b.dataset.view)));
    $("#tasks-refresh").addEventListener("click", loadTasks);
    $("#tasks-open-google").addEventListener("click", () => OA.openSettings("sec-google"));
    $("#tasks-open-cal").addEventListener("click", () => OA.openSettings("sec-calendar"));
    $("#reminder-bar").addEventListener("click", () => show("tasks"));
    for (const id of ["#t-status", "#t-dir", "#t-unit"]) $(id).addEventListener("change", loadTasks);
    document.querySelectorAll("[data-t-status]").forEach((b) =>
      b.addEventListener("click", () => {
        $("#t-status").value = b.dataset.tStatus;
        document.querySelectorAll("[data-t-status]").forEach((x) => x.classList.toggle("active", x === b));
        loadTasks();
      }),
    );
    $("#kb-search-form").addEventListener("submit", (e) => {
      e.preventDefault();
      loadKb();
    });
    $("#kb-domain").addEventListener("change", loadKb);
    $("#kb-status").addEventListener("change", loadKb);
    $("#kb-ask-form").addEventListener("submit", ask);
    document.querySelectorAll("[data-kb-tab]").forEach((b) => b.addEventListener("click", () => showKbTab(b.dataset.kbTab)));
    $("#kb-vol-refresh")?.addEventListener("click", () => void loadCloudVolumes());
    $("#kb-vol-settings")?.addEventListener("click", () => OA.openSettings("sec-google"));
    $("#s-style-learn").addEventListener("click", learnStyle);
    $("#d-pair").addEventListener("click", pairDevice);
    $("#d-test").addEventListener("click", testPush);
    $("#w-prev").addEventListener("click", () => loadWeekly(shift(week, -7)));
    $("#w-next").addEventListener("click", () => loadWeekly(shift(week, 7)));
    $("#w-gen").addEventListener("click", genWeekly);
    document.querySelectorAll("[data-weekly-tab]").forEach((b) => b.addEventListener("click", () => showWeeklyTab(b.dataset.weeklyTab)));
    document.querySelectorAll("[data-u-days]").forEach((b) =>
      b.addEventListener("click", () => {
        $("#u-days").value = b.dataset.uDays;
        document.querySelectorAll("[data-u-days]").forEach((x) => x.classList.toggle("active", x === b));
        loadUsage();
      }),
    );
    $("#u-days")?.addEventListener("change", loadUsage);
    $("#cal-copy").addEventListener("click", async () => {
      const url = `${location.origin}/api/calendar.ics`;
      try {
        await navigator.clipboard.writeText(url);
        $("#cal-msg").textContent = "已复制。iPhone：设置 → 日历 → 账户 → 添加账户 → 其他 → 添加已订阅的日历，粘贴地址（手机需连着 Tailscale）。";
      } catch {
        $("#cal-msg").textContent = url;
      }
    });
    setTimeout(async () => {
      try {
        const r = await OA.api("/api/kb?status=all");
        domains = r.domains;
        await OA.reloadBatch();
      } catch {
        /* 忽略 */
      }
      refreshReminders();
    }, 300);
    setInterval(refreshReminders, 300_000);
  });

  window.OAMemory = { renderArchive, refreshReminders, show, loadDevices };
})();
