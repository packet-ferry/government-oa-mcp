// 公文批阅工作台前端（原生 JS，无构建）。所有文本经 textContent 写入，避免注入。
(() => {
  "use strict";
  const $ = (s, el = document) => el.querySelector(s);
  const STATUS = { queued: "排队中", reviewing: "批阅中…", ready: "待批准", failed: "批阅失败", submitting: "提交中…", submitted: "已提交并核验", submit_failed: "未提交", unknown: "结果待核验", skipped: "已跳过" };
  let csrf = "";
  let sessionInfo = { user: "", local: false };
  let batchId = null;
  let cards = [];
  const selected = new Set();
  const openChats = new Set();

  async function api(path, opts = {}, retried = false) {
    const init = { method: opts.method || "GET", headers: {} };
    if (opts.body !== undefined) {
      init.method = "POST";
      init.headers["Content-Type"] = "application/json";
      init.headers["X-CSRF-Token"] = csrf;
      init.body = JSON.stringify(opts.body);
    }
    const r = await fetch(path, init);
    const ct = r.headers.get("content-type") || "";
    const data = ct.includes("json") ? await r.json() : null;
    // 服务重启后旧令牌失效：重新取会话令牌后自动重试一次
    if (r.status === 403 && opts.body !== undefined && !retried && /CSRF/.test((data && data.error && data.error.message) || "")) {
      const s = await fetch("/api/session").then((x) => x.json());
      csrf = s.csrf;
      return api(path, opts, true);
    }
    if (!r.ok) {
      const err = new Error((data && data.error && data.error.message) || `请求失败（${r.status}）`);
      err.code = data && data.error && data.error.code;
      if (err.code === "LOGIN_REQUIRED") showLogin(err.message);
      throw err;
    }
    return data;
  }

  function toast(msg, isErr) {
    if (window.OAUI && window.OAUI.toast) {
      window.OAUI.toast(msg, isErr ? "bad" : "ok");
      return;
    }
    const s = $("#status-bar");
    s.classList.remove("hidden");
    s.textContent = msg;
    s.style.color = isErr ? "var(--bad)" : "";
  }

  // ---------- 会话、连接、登录 ----------
  async function init() {
    const s = await api("/api/session");
    csrf = s.csrf;
    sessionInfo = s;
    $("#user").textContent = s.local ? `${s.user} · 本机工作台` : s.user;
    $("#model").textContent = s.model;
    if (s.login && s.login.state !== "logged_in") renderLogin(s.login);
    else if (s.login_needed) showLogin();
    const b = await api("/api/batches");
    renderBatchSelect(b.batches, b.running);
    if (b.running || b.batches[0]) await loadBatch(b.running || b.batches[0].batch_id);
    connectEvents();
  }

  async function checkStatus() {
    toast("正在检查连接…");
    try {
      const h = await api("/api/status");
      const ok = h.overall === "ok";
      window.OAUI?.setConnectionState(ok ? "ok" : h.login?.state === "login_required" ? "warn" : "bad", ok ? "OA 已连接" : h.login?.state === "login_required" ? "OA 未登录" : "连接异常");
      toast(ok ? `连接正常，已登录${h.account && h.account.name ? `（${h.account.name}）` : ""}` : `连接异常：${(h.recommendations || []).join("；") || h.overall}`, !ok);
      if (h.login && h.login.state === "login_required") showLogin();
    } catch (e) {
      window.OAUI?.setConnectionState("bad", "连接异常");
      toast(e.message, true);
    }
  }

  function renderLogin(l) {
    const p = $("#login-panel");
    p.classList.remove("hidden");
    $("#login-msg").textContent = l.message || "";
    const otp = l.state === "otp_required";
    $("#login-start").classList.toggle("hidden", otp || l.state === "logged_in");
    $("#login-send").classList.toggle("hidden", !otp);
    $("#login-otp-form").classList.toggle("hidden", !(otp && l.otp_sent));
    $("#login-cancel").classList.toggle("hidden", !otp);
    clearTimeout(loginHideTimer);
    if (l.state === "logged_in") loginHideTimer = setTimeout(() => p.classList.add("hidden"), 2500);
  }
  let loginHideTimer = null;

  /** OA 登录失效：弹出登录面板并滚动到可见处（任何操作遇到登录失效都会调用） */
  function showLogin(msg) {
    const p = $("#login-panel");
    const wasHidden = p.classList.contains("hidden");
    clearTimeout(loginHideTimer);
    // 正在输入动态密码时保持原状；否则重置为“需要登录”（不能沿用上次“已登录”的状态）
    const otpInProgress = !$("#login-send").classList.contains("hidden") && !wasHidden;
    if (!otpInProgress) {
      $("#login-start").classList.remove("hidden");
      $("#login-send").classList.add("hidden");
      $("#login-otp-form").classList.add("hidden");
      $("#login-cancel").classList.add("hidden");
      $("#login-msg").textContent = msg || "OA 登录已失效。账号密码由虚拟机 Chrome 已保存的密码自动填充；动态密码会发到你的手机。";
    }
    p.classList.remove("hidden");
    window.OAUI?.setConnectionState("warn", "OA 未登录");
    if (wasHidden) {
      p.scrollIntoView({ behavior: "smooth", block: "start" });
      toast("OA 登录已失效，请点“登录 OA”重新登录", true);
    }
  }

  async function loginStep(step, body) {
    const btns = document.querySelectorAll("#login-panel button");
    btns.forEach((b) => (b.disabled = true));
    $("#login-msg").textContent = step === "start" ? "正在打开 OA 登录页并提交（Chrome 自动填充）…" : "处理中…";
    try {
      const r = await api(`/api/login/${step}`, { body: body || {} });
      renderLogin(r.login);
      if (r.login && r.login.state === "logged_in") {
        window.OAUI?.setConnectionState("ok", "OA 已连接");
        const failed = cards.filter((c) => c.status === "failed" && /登录/.test(c.error || "")).length;
        const pending = cards.filter((c) => (c.status === "ready" || c.status === "submit_failed") && /登录/.test(c.error || "")).length;
        toast(`已登录 OA。${failed ? `有 ${failed} 件因登录中断，可点“重新批阅失败件”。` : ""}${pending ? `有 ${pending} 件待重新批准。` : ""}`);
      }
    } catch (e) {
      $("#login-msg").textContent = e.message;
    } finally {
      btns.forEach((b) => (b.disabled = false));
    }
  }

  // ---------- 批次 ----------
  function renderBatchSelect(list, running) {
    const sel = $("#batch-select");
    sel.textContent = "";
    for (const b of list) {
      const o = document.createElement("option");
      o.value = b.batch_id;
      o.textContent = `${new Date(b.created_at).toLocaleString("zh-CN")} · ${b.limit_n} 件 · ${b.status}`;
      sel.appendChild(o);
    }
    if (batchId) sel.value = batchId;
    $("#btn-cancel").classList.toggle("hidden", !running);
    $("#btn-start").disabled = !!running;
    isRunning = !!running;
    renderRetry();
  }

  let isRunning = false;
  function renderRetry() {
    const n = cards.filter((c) => c.status === "failed" || c.status === "skipped").length;
    const b = $("#btn-retry");
    b.textContent = `重新批阅失败件（${n}）`;
    b.classList.toggle("hidden", !n || isRunning);
  }

  async function loadBatch(id) {
    batchId = id;
    const r = await api(`/api/batches/${id}`);
    cards = r.cards;
    $("#batch-note").textContent = r.batch.note || "";
    for (const id2 of [...selected]) if (!cards.find((c) => c.card_id === id2 && (c.status === "ready" || c.status === "submit_failed"))) selected.delete(id2);
    renderCards();
    renderRetry();
  }

  async function refreshBatches() {
    const b = await api("/api/batches");
    renderBatchSelect(b.batches, b.running);
  }

  // ---------- 卡片 ----------
  function renderCards() {
    const box = $("#cards");
    const tpl = $("#card-tpl");
    // 保留正在编辑的意见与输入框焦点
    const editing = document.activeElement && document.activeElement.closest(".card") ? document.activeElement.closest(".card").dataset.id : null;
    const drafts = {};
    box.querySelectorAll(".card").forEach((el) => (drafts[el.dataset.id] = $(".opinion", el).value));
    box.textContent = "";
    if (!cards.length) {
      const p = document.createElement("p");
      p.className = "muted";
      p.textContent = "还没有批阅结果。设置件数后点“开始批阅”。";
      box.appendChild(p);
    }
    for (const c of cards) {
      const el = tpl.content.firstElementChild.cloneNode(true);
      el.dataset.id = c.card_id;
      $(".title", el).textContent = `${c.seq}. ${c.title}`;
      $(".meta", el).textContent = [c.request_id, c.sender, c.received_at].filter(Boolean).join(" · ");
      const badge = $(".badge", el);
      badge.textContent = STATUS[c.status] || c.status;
      badge.className = `badge ${c.status}`;
      const sel = $(".sel", el);
      sel.disabled = c.status !== "ready" && c.status !== "submit_failed";
      sel.checked = selected.has(c.card_id);
      sel.addEventListener("change", () => {
        sel.checked ? selected.add(c.card_id) : selected.delete(c.card_id);
        renderApproveBar();
      });
      const k = c.card;
      $(".summary", el).textContent = k ? k.summary : c.status === "reviewing" ? "智能体正在阅读…" : "";
      $(".relevance", el).textContent = k ? `${k.relevance.has_task ? "涉及分管单位任务" : "分管单位无具体任务"}${k.relevance.units.length ? `：${k.relevance.units.join("、")}` : ""}（${k.relevance.reason}）` : "";
      const ev = $(".evidence", el);
      for (const e of (k && k.evidence) || []) {
        const li = document.createElement("li");
        li.textContent = `${e.source} ${e.location}：${e.quote}`;
        ev.appendChild(li);
      }
      const checks = (k && k.needs_human_check) || [];
      const notesEl = $(".notes", el);
      notesEl.textContent = [k && k.completeness_notes ? `读取情况：${k.completeness_notes}` : "", checks.length ? `⚠️ 需人工核对：${checks.join("；")}` : ""].filter(Boolean).join("\n");
      notesEl.classList.toggle("warn", checks.length > 0);
      notesEl.classList.toggle("muted", checks.length === 0);
      const ta = $(".opinion", el);
      ta.value = drafts[c.card_id] !== undefined && editing === c.card_id ? drafts[c.card_id] : c.final_opinion || "";
      const editable = c.status === "ready" || c.status === "submit_failed";
      ta.disabled = !editable;
      $(".save", el).disabled = !editable;
      $(".save", el).addEventListener("click", async () => {
        try {
          await api(`/api/cards/${c.card_id}/opinion`, { body: { opinion: ta.value } });
          toast("意见已保存");
        } catch (e) {
          toast(e.message, true);
        }
      });
      $(".open", el).disabled = !k && c.status !== "failed";
      $(".open", el).addEventListener("click", () => openDetail(c));
      const chat = $(".chat", el);
      chat.classList.toggle("hidden", !openChats.has(c.card_id));
      if (openChats.has(c.card_id)) loadMessages(c.card_id, $(".msgs", el));
      $(".chat-toggle", el).addEventListener("click", () => {
        openChats.has(c.card_id) ? openChats.delete(c.card_id) : openChats.add(c.card_id);
        chat.classList.toggle("hidden");
        if (!chat.classList.contains("hidden")) loadMessages(c.card_id, $(".msgs", el));
      });
      $(".ask-form", el).addEventListener("submit", async (ev2) => {
        ev2.preventDefault();
        const q = $(".ask", el).value.trim();
        if (!q) return;
        $(".ask", el).value = "";
        const msgs = $(".msgs", el);
        addMsg(msgs, "user", q);
        addMsg(msgs, "assistant", "思考中…");
        try {
          const r = await api(`/api/cards/${c.card_id}/ask`, { body: { question: q } });
          msgs.lastChild.remove();
          addMsg(msgs, "assistant", r.answer);
          if (r.revised_opinion && (await window.OAUI.confirm({ title: "采用助手建议意见？", message: r.revised_opinion, confirmLabel: "采用并保存" }))) {
            ta.value = r.revised_opinion;
            await api(`/api/cards/${c.card_id}/opinion`, { body: { opinion: r.revised_opinion } });
            toast("已采用并保存建议意见");
          }
        } catch (e) {
          msgs.lastChild.textContent = e.message;
        }
      });
      const recheck = $(".recheck", el);
      recheck.classList.toggle("hidden", c.status !== "unknown");
      recheck.addEventListener("click", async () => {
        try {
          await api(`/api/cards/${c.card_id}/recheck`, { body: {} });
          await loadBatch(batchId);
        } catch (e) {
          toast(e.message, true);
        }
      });
      $(".error", el).textContent = c.error || "";
      if (window.OAMemory) window.OAMemory.renderArchive(el, c);
      window.OAAssistant?.oaCardPublication($(".body", el), c);
      box.appendChild(el);
    }
    renderApproveBar();
  }

  function addMsg(box, role, text) {
    const d = document.createElement("div");
    d.className = `msg ${role}`;
    d.textContent = (role === "user" ? "我：" : "助手：") + text;
    box.appendChild(d);
    box.scrollTop = box.scrollHeight;
  }

  async function loadMessages(cardId, box) {
    const r = await api(`/api/cards/${cardId}/messages`);
    box.textContent = "";
    for (const m of r.messages) addMsg(box, m.role, m.content);
  }

  function renderApproveBar() {
    const n = selected.size;
    $("#approve-bar").classList.toggle("hidden", n === 0);
    $("#approve-count").textContent = `已选 ${n} 件`;
  }

  async function approve() {
    const items = cards.filter((c) => selected.has(c.card_id));
    // 以页面上当前文本为准：先保存有改动的意见
    for (const c of items) {
      const ta = document.querySelector(`.card[data-id="${c.card_id}"] .opinion`);
      if (ta && ta.value.trim() !== (c.final_opinion || "").trim()) await api(`/api/cards/${c.card_id}/opinion`, { body: { opinion: ta.value } });
    }
    const latest = (await api(`/api/batches/${batchId}`)).cards.filter((c) => selected.has(c.card_id));
    const text = latest.map((c, i) => `${i + 1}. ${c.title}\n   意见：${c.final_opinion}`).join("\n\n");
    // Mac 客户端：由原生代码弹出 Touch ID（列出待批准内容），通过后才提交
    const bridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.oaApprove;
    if (!bridge && !(await window.OAUI.confirm({ title: `确认批准并提交以下 ${latest.length} 件公文？`, subtitle: "确认后将按顺序在 OA 中提交并核验签字记录", message: text, confirmLabel: `批准并提交 (${latest.length})` }))) return;
    $("#btn-approve").disabled = true;
    try {
      const ids = latest.map((c) => c.card_id);
      let r;
      if (bridge) {
        const reply = await bridge.postMessage({ card_ids: ids, count: latest.length, titles: latest.map((c) => c.title) });
        if (!reply || reply.cancelled) {
          toast("已取消批准");
          return;
        }
        if (reply.error) throw new Error(reply.error);
        r = reply.result;
      } else r = await api("/api/approve", { body: { card_ids: ids } });
      selected.clear();
      if (r.rejected.length) {
        const reasons = r.rejected.map(x => x.reason).join("；");
        toast(`${r.preview_id ? "部分已开始提交" : "未开始提交"}；${r.rejected.length} 件未能冻结：${reasons}`, !r.preview_id);
      } else {
        toast("已开始提交，结果会自动更新");
      }
      await loadBatch(batchId);
    } catch (e) {
      toast(e.message, true);
    } finally {
      $("#btn-approve").disabled = false;
    }
  }

  // ---------- 原文/附件详情 ----------
  async function openDetail(c) {
    const d = $("#detail");
    d.classList.remove("hidden");
    d.textContent = "加载中…";
    if (window.innerWidth < 1100) d.scrollIntoView({ behavior: "smooth" });
    try {
      const doc = await api(`/api/cards/${c.card_id}/document`);
      d.textContent = "";
      const h = document.createElement("h3");
      h.textContent = doc.title || c.title;
      d.appendChild(h);
      const close = document.createElement("button");
      close.className = "ghost";
      close.textContent = "关闭";
      close.addEventListener("click", () => d.classList.add("hidden"));
      d.appendChild(close);
      const f = document.createElement("pre");
      f.textContent = Object.entries(doc.fields).map(([k, v]) => `${k}：${v}`).join("\n") + (doc.opinions.length ? `\n\n签字意见：\n${doc.opinions.map((o) => `${o.user || ""}（${o.at || ""}）：${o.text}`).join("\n")}` : "");
      d.appendChild(f);
      const list = document.createElement("div");
      list.className = "attlist";
      const view = document.createElement("div");
      for (const a of doc.attachments) {
        const b = document.createElement("button");
        b.className = "ghost";
        b.textContent = `📎 ${a.name}`;
        b.addEventListener("click", () => showAttachment(c, a, view));
        list.appendChild(b);
      }
      d.appendChild(list);
      d.appendChild(view);
    } catch (e) {
      d.textContent = e.message;
    }
  }

  async function showAttachment(c, a, view, cursor, pages) {
    view.textContent = "读取中…";
    try {
      const q = new URLSearchParams({ id: a.attachment_id });
      if (cursor) q.set("cursor", cursor);
      if (pages) q.set("pages", pages);
      const r = await api(`/api/cards/${c.card_id}/attachment?${q}`);
      view.textContent = "";
      const info = document.createElement("p");
      info.className = "small muted";
      info.textContent = `${r.format} · ${r.expected_pages ?? "-"} 页 · 完整性 ${r.completeness}${r.completeness_reasons.length ? `（${r.completeness_reasons.join("；")}）` : ""}`;
      view.appendChild(info);
      const pre = document.createElement("pre");
      pre.textContent = r.text;
      view.appendChild(pre);
      const row = document.createElement("div");
      row.className = "row wrap";
      if (r.next_cursor) {
        const more = document.createElement("button");
        more.className = "ghost";
        more.textContent = r.mode === "index" ? "目录下一页" : "继续读";
        more.addEventListener("click", () => showAttachment(c, a, view, r.next_cursor));
        row.appendChild(more);
      }
      const pg = document.createElement("input");
      pg.placeholder = "页码，如 3 或 3-5";
      const go = document.createElement("button");
      go.className = "ghost";
      go.textContent = "读页";
      go.addEventListener("click", () => pg.value && showAttachment(c, a, view, null, pg.value));
      const img = document.createElement("button");
      img.className = "ghost";
      img.textContent = "看页图";
      img.addEventListener("click", () => {
        const unit = `p${(pg.value || "1").split("-")[0]}`;
        const im = document.createElement("img");
        im.alt = `${a.name} ${unit}`;
        im.src = `/api/cards/${c.card_id}/evidence?${new URLSearchParams({ id: a.attachment_id, unit })}`;
        view.appendChild(im);
      });
      row.append(pg, go, img);
      view.appendChild(row);
    } catch (e) {
      view.textContent = e.message;
    }
  }

  // ---------- 事件流 ----------
  let reloadTimer = null;
  function scheduleReload() {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => batchId && loadBatch(batchId).catch(() => undefined), 300);
  }

  function connectEvents() {
    const es = new EventSource("/api/events");
    es.onmessage = (m) => {
      let e;
      try {
        e = JSON.parse(m.data);
      } catch {
        return;
      }
      if (e.type === "card" && e.batch_id === batchId) scheduleReload();
      if (e.type === "batch") {
        if (e.message) $("#batch-note").textContent = e.message;
        if (e.message && /登录已失效/.test(e.message)) showLogin(e.message);
        refreshBatches().catch(() => undefined);
        if (e.batch_id === batchId) scheduleReload();
      }
      if (e.type === "log" && e.batch_id === batchId) $("#batch-note").textContent = e.message;
      if (e.type === "login_required") showLogin(e.message);
    };
    es.onerror = () => {
      es.close();
      setTimeout(connectEvents, 3000);
    };
  }

  // ---------- 统一设置页 ----------
  const KEYSTATE = { env: "环境变量", saved: "本机已保存", none: "未设置" };
  const KEYDESC = {
    ANTHROPIC_API_KEY: "Claude API 批阅",
    GEMINI_API_KEY: "Google Gemini 批阅 / 录音云端转写",
    DEEPSEEK_API_KEY: "DeepSeek API 批阅",
    DASHSCOPE_API_KEY: "通义千问（阿里云百炼）",
    OPENAI_API_KEY: "OpenAI 兼容接口",
  };
  let settingsData = null;

  function setDirty(dirty) {
    const h = $("#s-dirty-hint");
    if (!h) return;
    h.textContent = dirty ? "有未保存的配置更改，请点击右侧“保存设置”。" : "修改“批阅模型”“处理背景”或“手写识别”后，点击右侧按钮保存生效。";
    h.className = dirty ? "small warn" : "small muted";
  }

  function setVis() {
    const pv = $("#s-provider").value;
    document.querySelectorAll("#view-settings .grp.cc").forEach((e) => e.classList.toggle("hidden", pv !== "claude-code"));
    document.querySelectorAll("#view-settings .grp.api").forEach((e) => e.classList.toggle("hidden", pv === "claude-code" || pv === "antigravity"));
    document.querySelectorAll("#view-settings .grp.agy").forEach((e) => e.classList.toggle("hidden", pv !== "antigravity"));
    document.querySelectorAll("#view-settings .oc").forEach((e) => e.classList.toggle("hidden", pv !== "openai-compatible"));
  }

  function keyStatus() {
    if (!settingsData) return;
    const env = $("#s-key-edit-env").value.trim().toUpperCase();
    const st = (env && settingsData.keys[env]) || "none";
    $("#s-key-status").className = "small muted";
    $("#s-key-status").textContent = `${env || "（未填 Key 名称）"}：${KEYSTATE[st] || st}`;
  }

  function renderKeysList(keys) {
    const box = $("#s-keys-list");
    box.textContent = "";
    for (const [env, st] of Object.entries(keys || {})) {
      const row = document.createElement("div");
      row.className = "key-row";
      const code = document.createElement("code");
      code.textContent = env;
      const desc = document.createElement("span");
      desc.className = "key-desc";
      desc.textContent = KEYDESC[env] || "自定义 API Key";
      const badge = document.createElement("span");
      badge.className = `badge ${st === "none" ? "" : "submitted"}`;
      badge.textContent = KEYSTATE[st] || st;
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "ghost small-btn";
      editBtn.textContent = st === "none" ? "填写" : "更新";
      editBtn.addEventListener("click", () => {
        $("#s-key-edit-env").value = env;
        keyStatus();
        $("#s-key").focus();
      });
      row.append(code, desc, badge, editBtn);
      if (st === "saved") {
        const clrBtn = document.createElement("button");
        clrBtn.type = "button";
        clrBtn.className = "ghost small-btn";
        clrBtn.textContent = "清除";
        clrBtn.addEventListener("click", () => {
          $("#s-key-edit-env").value = env;
          void saveKey(true);
        });
        row.append(clrBtn);
      }
      box.appendChild(row);
    }
  }

  function renderKvGrid(box, rows) {
    box.textContent = "";
    for (const [label, val, cls] of rows) {
      const item = document.createElement("div");
      item.className = "kv-item";
      const k = document.createElement("div");
      k.className = "kv-label";
      k.textContent = label;
      const v = document.createElement("div");
      v.className = `kv-val${cls ? ` ${cls}` : ""}`;
      v.textContent = val;
      item.append(k, v);
      box.appendChild(item);
    }
  }

  function fillSettings(v) {
    settingsData = v;
    const l = v.llm;
    $("#s-provider").value = l.provider;
    $("#s-cc-path").value = l.claude_code.cli_path;
    $("#s-cc-model").value = l.claude_code.model;
    $("#s-cc-timeout").value = Math.round(l.claude_code.timeout_ms / 1000);
    $("#s-cc-sub").checked = l.claude_code.use_subscription;
    $("#s-agy-path").value = l.antigravity.cli_path;
    $("#s-agy-model").value = l.antigravity.model;
    $("#s-agy-timeout").value = Math.round(l.antigravity.timeout_ms / 1000);
    $("#s-agy-status").textContent = v.status.agy_cli_exists ? "已找到 agy" : "找不到 agy，请检查路径";
    $("#s-cc-status").textContent = v.status.claude_cli_exists ? "已找到 Claude Code 命令行" : "未找到该路径的 Claude Code，请检查";
    $("#s-model").value = l.model;
    $("#s-base").value = l.base_url || "";
    $("#s-keyenv").value = l.api_key_env;
    if (!$("#s-key-edit-env").value.trim()) $("#s-key-edit-env").value = l.api_key_env || "GEMINI_API_KEY";
    $("#s-preset").value = /generativelanguage\.googleapis/.test(l.base_url || "") ? "gemini" : /deepseek/.test(l.base_url || "") ? "deepseek" : /dashscope/.test(l.base_url || "") ? "dashscope" : "";
    $("#s-steps").value = l.max_steps;
    $("#s-total").value = l.total_chars;
    $("#s-role").value = v.context.role;
    $("#s-units").value = v.context.supervised_units.join("、");
    $("#s-domains").value = (v.context.domains || []).join("、");
    $("#s-default").value = v.context.default_opinion_when_no_task;
    $("#s-rules").value = v.context.style_rules.join("\n");
    $("#s-paddle").checked = v.ocr.paddle.enabled;
    $("#s-paddle-max").value = v.ocr.paddle.max_pages_per_attachment;
    $("#s-paddle-status").textContent = v.ocr.paddle.available.ok ? "PaddleOCR 已部署" : `PaddleOCR 不可用：${v.ocr.paddle.available.reason}`;
    renderKeysList(v.keys);

    const sys = v.system;
    if (sys) {
      renderKvGrid($("#s-asr-summary"), [
        ["Fun-ASR-Nano 环境", sys.asr.python_exists ? "Python 已就绪" : sys.asr.python_configured ? "Python 路径不存在" : "未配置", sys.asr.python_exists ? "ok" : "muted"],
        ["离线 ASR 模型目录", sys.asr.models_exists ? "已找到模型目录" : "未找到模型目录", sys.asr.models_exists ? "ok" : "muted"],
        ["ffprobe 音频探测", sys.audio.ffprobe_exists ? "已就绪" : "未找到 ffprobe", sys.audio.ffprobe_exists ? "ok" : "muted"],
        ["自动录音扫描", sys.audio.enabled ? "已启用" : "未启用", sys.audio.enabled ? "ok" : "muted"],
        ["已配置录音收件箱", sys.audio.inboxes.length ? sys.audio.inboxes.join("、") : "（未配置）", ""],
      ]);
      const secText = sys.security.enabled
        ? `已启用（${sys.security.processing_mode === "non_sensitive" ? "非涉密试用模式" : "严格安全模式"}）`
        : `未启用（${sys.security.processing_mode === "non_sensitive" ? "非涉密模式" : "兼容模式"}）`;
      const intText = sys.internal_llm.configured ? `${sys.internal_llm.model} · ${sys.internal_llm.base_url}` : "未配置";
      renderKvGrid($("#s-system-grid"), [
        ["安全隔离策略", secText, sys.security.enabled ? "ok" : "muted"],
        ["内网模型（internal_llm）", intText, sys.internal_llm.configured ? "ok" : "muted"],
        ["Google Docs 云同步", sys.cloud.enabled ? `已启用（默认集合：${sys.cloud.collection}）` : "未启用", sys.cloud.enabled ? "ok" : "muted"],
        ["后台调度器", sys.scheduler.enabled ? "已启用" : "未启用", sys.scheduler.enabled ? "ok" : "muted"],
        ["本地提醒", sys.reminders.enabled ? `已启用（每日 ${sys.reminders.daily_at}，提前 ${sys.reminders.advance_days} 天）` : "未启用", sys.reminders.enabled ? "ok" : "muted"],
        ["APNs 推送", sys.push.enabled ? `已启用（每日 ${sys.push.daily_at}）` : "未启用", sys.push.enabled ? "ok" : "muted"],
        ["自动备份", `每日备份，保留最近 ${sys.backup.keep} 份`, ""],
        ["可信设备 / 公开来源白名单", `${sys.security.trusted_devices_count} 台设备 / ${sys.security.public_sources_count} 个公开源`, ""],
      ]);
      const pb = $("#d-push-badge");
      if (pb) {
        pb.textContent = sys.push.enabled ? "APNs 已启用" : "APNs 未启用";
        pb.className = `badge ${sys.push.enabled ? "submitted" : ""}`;
      }
    }

    const ro = v.readonly;
    renderKvGrid($("#s-readonly-grid"), [
      ["访问白名单（Tailscale）", ro.allowed_logins.join("、") || "（未配置）", ""],
      ["允许来源（Origin）", ro.allowed_origins.join("、") || "（未配置）", ""],
      ["OA 地址", ro.oa_base_url, ""],
      ["CDP 调试地址", ro.cdp_endpoint, ""],
      ["数据目录", ro.data_dir, ""],
      ["配置文件", ro.config_file, ""],
    ]);
    $("#model").textContent = v.status.reviewer;
    setVis();
    keyStatus();
    setDirty(false);
  }

  async function checkGoogleDocs() {
    const status = $("#g-docs-status");
    const link = $("#g-docs-link");
    const badge = $("#g-docs-badge");
    try {
      const result = await api("/api/assistant/google/setup");
      link.hidden = !result.url;
      if (result.url) link.href = result.url;
      else link.removeAttribute("href");
      badge.textContent = result.pending ? "等待授权" : result.authorized ? (result.sync_enabled ? "已授权 · 同步已启" : "已授权") : "未授权";
      badge.className = `badge ${result.authorized ? "submitted" : result.pending ? "unknown" : ""}`;
      status.textContent =
        (result.pending ? "请点击「打开 Google 授权页面」继续。" : result.authorized ? "本机已保存 Google Docs 授权凭据。" : "尚未保存授权凭据，请选择 OAuth JSON 后点击「准备授权」。") +
        (result.sync_enabled ? " 工作台同步已启用。" : " 同步服务尚未配置启用。");
    } catch (e) {
      badge.textContent = "状态不可用";
      badge.className = "badge";
      status.textContent = e.message;
    }
  }

  async function prepareGoogleDocs() {
    const file = $("#g-docs-file").files[0];
    const status = $("#g-docs-status");
    const link = $("#g-docs-link");
    if (!file || file.size > 16384) {
      status.textContent = "请选择有效的 Google 桌面应用 OAuth JSON 文件。";
      return;
    }
    $("#g-docs-prepare").disabled = true;
    try {
      const result = await api("/api/assistant/google/setup", { body: { client: JSON.parse(await file.text()) } });
      $("#g-docs-file").value = "";
      link.href = result.url;
      link.hidden = false;
      $("#g-docs-badge").textContent = "等待授权";
      $("#g-docs-badge").className = "badge unknown";
      status.textContent = "请打开授权页并确认，完成后点击「检查授权状态」。";
    } catch (e) {
      status.textContent = e.message;
    } finally {
      $("#g-docs-prepare").disabled = false;
    }
  }

  async function checkGoogleTasks(start = false) {
    const btn = $("#g-tasks-connect");
    const link = $("#g-tasks-link");
    const status = $("#g-tasks-status");
    const badge = $("#g-tasks-badge");
    btn.disabled = true;
    try {
      const result = await api("/api/tasks/google/setup", start ? { body: {} } : undefined);
      link.hidden = !result.url;
      if (result.url) link.href = result.url;
      else link.removeAttribute("href");
      btn.textContent = result.pending || result.url ? "刷新授权状态" : "连接 Google Tasks";
      btn.dataset.pending = String(Boolean(result.pending || result.url));
      badge.textContent = result.active ? "已连接 · 政务督办" : result.pending || result.url ? "等待授权" : result.authorized ? "已授权待迁移" : "未授权";
      badge.className = `badge ${result.active || result.authorized ? "submitted" : result.pending || result.url ? "unknown" : ""}`;
      status.textContent = result.url
        ? "请在运行工作台的 Mac 上打开授权页面，完成后点击「刷新授权状态」。"
        : result.active
          ? "已连接 Google Tasks「政务督办」清单。"
          : result.authorized
            ? "Google Tasks 已授权，等待管理员完成存量迁移并启用。"
            : "Google Tasks 尚未授权。";
    } catch (e) {
      badge.textContent = "状态不可用";
      badge.className = "badge";
      status.textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function loadSettings() {
    $("#s-save-msg").textContent = "";
    $("#s-test-msg").textContent = "";
    const tasks = [
      api("/api/settings").then(fillSettings).catch((e) => {
        $("#s-save-msg").className = "small bad";
        $("#s-save-msg").textContent = e.message;
      }),
      checkGoogleDocs(),
      checkGoogleTasks(false),
    ];
    await Promise.all(tasks);
    if (window.OAMemory && window.OAMemory.loadDevices) await window.OAMemory.loadDevices();
  }

  function highlightSettingsNav(targetId) {
    const navTarget = targetId === "sec-keys" ? "sec-model" : targetId === "sec-calendar" ? "sec-devices" : targetId;
    document.querySelectorAll(".settings-nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.target === navTarget));
  }

  async function openSettings(targetId) {
    if (window.OAMemory && window.OAMemory.show) window.OAMemory.show("settings");
    else {
      document.body.className = "v-settings";
      await loadSettings();
    }
    if (targetId) {
      highlightSettingsNav(targetId);
      const sec = document.getElementById(targetId);
      if (sec) {
        sec.scrollIntoView({ behavior: "smooth", block: "start" });
        sec.classList.add("flash");
        setTimeout(() => sec.classList.remove("flash"), 1200);
      }
    } else {
      highlightSettingsNav("sec-appearance");
    }
  }

  function collectSettings() {
    const num = (sel) => Number($(sel).value);
    return {
      llm: {
        provider: $("#s-provider").value,
        model: $("#s-model").value.trim(),
        base_url: $("#s-base").value.trim(),
        api_key_env: $("#s-keyenv").value.trim(),
        max_steps: num("#s-steps"),
        total_chars: num("#s-total"),
        claude_code: { cli_path: $("#s-cc-path").value.trim(), model: $("#s-cc-model").value.trim(), timeout_ms: num("#s-cc-timeout") * 1000, use_subscription: $("#s-cc-sub").checked },
        antigravity: { cli_path: $("#s-agy-path").value.trim(), model: $("#s-agy-model").value.trim(), timeout_ms: num("#s-agy-timeout") * 1000 },
      },
      context: {
        role: $("#s-role").value.trim(),
        supervised_units: $("#s-units").value.split(/[、,，\s]+/).filter(Boolean),
        domains: $("#s-domains").value.split(/[、,，\s]+/).filter(Boolean),
        default_opinion_when_no_task: $("#s-default").value.trim(),
        style_rules: $("#s-rules").value.split("\n").map((x) => x.trim()).filter(Boolean),
      },
      ocr: { paddle: { enabled: $("#s-paddle").checked, max_pages_per_attachment: num("#s-paddle-max") } },
    };
  }

  // “Key 名称”是环境变量名（如 GEMINI_API_KEY），不是 Key 本身；误粘贴 Key 时清空并提示，绝不提交
  function keyEnvOk(el, msgEl) {
    const v = el.value.trim().toUpperCase();
    if (/^[A-Z][A-Z0-9_]{2,40}$/.test(v)) {
      el.value = v;
      return true;
    }
    const looksLikeKey = /[a-z]/.test(el.value) || /^(AIza|sk-)/i.test(el.value.trim()) || el.value.trim().length > 30;
    if (looksLikeKey) el.value = "";
    msgEl.className = "small bad";
    msgEl.textContent = looksLikeKey
      ? "“Key 名称”里像是粘贴了 API Key 本身，已清空。这里应填名称（如 GEMINI_API_KEY）；Key 本身请粘贴到密码输入框，再点“保存 Key”。"
      : "“Key 名称”应为大写字母、数字、下划线组成的名称，如 GEMINI_API_KEY。";
    return false;
  }

  async function saveSettings(e) {
    e.preventDefault();
    const m = $("#s-save-msg");
    if (!keyEnvOk($("#s-keyenv"), m)) return;
    m.className = "small";
    m.textContent = "保存中…";
    try {
      fillSettings(await api("/api/settings", { body: collectSettings() }));
      m.className = "small ok";
      m.textContent = "已保存并生效（MCP 客户端需重连后才读取新设置）";
    } catch (err) {
      m.className = "small bad";
      m.textContent = err.message;
    }
  }

  async function saveKey(clear) {
    const envEl = $("#s-key-edit-env");
    if (!keyEnvOk(envEl, $("#s-key-status"))) return;
    const env = envEl.value.trim();
    const key = clear ? "" : $("#s-key").value.trim();
    if (!clear && !key) {
      $("#s-key-status").className = "small bad";
      $("#s-key-status").textContent = "请先粘贴要保存的 API Key。";
      return;
    }
    if (clear && !(await window.OAUI.confirm({ title: "清除本机 API Key", message: `确认清除本机保存的 ${env}？清除后需重新填入才能使用对应服务。`, confirmLabel: "确认清除", danger: true }))) return;
    try {
      const r = await api("/api/settings/key", { body: { env, key } });
      settingsData = settingsData ? { ...settingsData, keys: r.keys } : r;
      renderKeysList(r.keys);
      $("#s-key").value = "";
      $("#s-key-status").className = "small ok";
      $("#s-key-status").textContent = clear ? `已清除本机保存的 ${env}。` : `${env} 已保存到本机（权限 0600，不回显）。`;
    } catch (err) {
      $("#s-key-status").className = "small bad";
      $("#s-key-status").textContent = err.message;
    }
  }

  async function testModel() {
    const m = $("#s-test-msg");
    m.className = "small";
    m.textContent = "请先保存设置；正在测试…";
    try {
      const r = await api("/api/settings/test", { body: {} });
      m.className = r.ok ? "small ok" : "small bad";
      m.textContent = `${r.ok ? "✅" : "❌"} ${r.message}（${Math.round(r.ms / 100) / 10} 秒）`;
    } catch (err) {
      m.className = "small bad";
      m.textContent = err.message;
    }
  }

  $("#btn-settings")?.addEventListener("click", () => openSettings());
  $("#s-refresh").addEventListener("click", async () => {
    await loadSettings();
    toast("设置状态已刷新");
  });
  document.querySelectorAll(".settings-nav-btn").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.dataset.target;
      highlightSettingsNav(id);
      const sec = document.getElementById(id);
      if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
    }),
  );
  $("#settings-form").addEventListener("input", (e) => {
    if (e.target && (e.target.id === "s-key" || e.target.id === "s-key-edit-env")) return;
    setDirty(true);
  });
  $("#settings-form").addEventListener("change", (e) => {
    if (e.target && (e.target.id === "s-key" || e.target.id === "s-key-edit-env")) return;
    setDirty(true);
  });
  $("#s-provider").addEventListener("change", setVis);
  const PRESETS = {
    gemini: { base: "https://generativelanguage.googleapis.com/v1beta/openai/", env: "GEMINI_API_KEY", hint: "在 Google AI Studio 查看可用模型名，如 gemini-…-pro" },
    deepseek: { base: "https://api.deepseek.com", env: "DEEPSEEK_API_KEY", hint: "如 deepseek-chat" },
    dashscope: { base: "https://dashscope.aliyuncs.com/compatible-mode/v1", env: "DASHSCOPE_API_KEY", hint: "如 qwen-max" },
  };
  $("#s-preset").addEventListener("change", (e) => {
    const p = PRESETS[e.target.value];
    if (!p) return;
    $("#s-base").value = p.base;
    $("#s-keyenv").value = p.env;
    $("#s-key-edit-env").value = p.env;
    $("#s-model").value = "";
    $("#s-model").placeholder = p.hint;
    keyStatus();
  });
  $("#s-keyenv").addEventListener("input", () => {
    const v = $("#s-keyenv").value.trim();
    if (/^[A-Za-z][A-Za-z0-9_]{2,40}$/.test(v)) {
      $("#s-key-edit-env").value = v.toUpperCase();
      keyStatus();
    }
  });
  $("#s-key-edit-env").addEventListener("input", keyStatus);
  $("#settings-form").addEventListener("submit", saveSettings);
  $("#s-key-save").addEventListener("click", () => saveKey(false));
  $("#s-key-clear").addEventListener("click", () => saveKey(true));
  $("#s-test").addEventListener("click", testModel);
  $("#g-docs-prepare").addEventListener("click", prepareGoogleDocs);
  $("#g-docs-check").addEventListener("click", checkGoogleDocs);
  $("#g-tasks-connect").addEventListener("click", () => checkGoogleTasks($("#g-tasks-connect").dataset.pending !== "true"));
  $("#g-tasks-refresh").addEventListener("click", () => checkGoogleTasks(false));

  // ---------- 绑定 ----------
  $("#btn-status").addEventListener("click", checkStatus);
  $("#login-start").addEventListener("click", () => loginStep("start"));
  $("#login-send").addEventListener("click", () => loginStep("sendotp"));
  $("#login-cancel").addEventListener("click", () => loginStep("cancel"));
  $("#login-otp-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const v = $("#login-otp").value.trim();
    $("#login-otp").value = "";
    if (v) loginStep("otp", { otp: v });
  });
  $("#batch-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const skip = $("#skip").value.split(/[,，\s]+/).filter(Boolean);
    try {
      const r = await api("/api/batches", { body: { limit: Number($("#limit").value), skip } });
      selected.clear();
      await refreshBatches();
      await loadBatch(r.batch_id);
      toast("已开始批阅，结果会逐件出现");
    } catch (err) {
      toast(err.message, true);
      if (/登录/.test(err.message)) $("#login-panel").classList.remove("hidden");
    }
  });
  $("#btn-cancel").addEventListener("click", async () => {
    try {
      await api(`/api/batches/${batchId}/cancel`, { body: {} });
    } catch (e) {
      toast(e.message, true);
    }
  });
  $("#btn-retry").addEventListener("click", async () => {
    try {
      const r = await api(`/api/batches/${batchId}/retry`, { body: {} });
      toast(`已开始重新批阅 ${r.count} 件`);
      await refreshBatches();
      await loadBatch(batchId);
    } catch (e) {
      toast(e.message, true);
    }
  });
  $("#batch-select").addEventListener("change", (e) => loadBatch(e.target.value));
  $("#btn-approve").addEventListener("click", approve);

  window.OA = {
    api,
    toast,
    $,
    reloadBatch: () => (batchId ? loadBatch(batchId) : Promise.resolve()),
    openSettings,
    loadSettings,
    session: () => sessionInfo,
    settings: () => settingsData,
  };
  init().catch((e) => toast(e.message, true));
})();
