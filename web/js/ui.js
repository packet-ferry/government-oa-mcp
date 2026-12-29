// 共享现代 UI 基础组件：五套主题管理（晴空蓝、温润纸墨、青黛竹韵、政务朱砂、静谧深色）、Toast 栈、Modal / 确认弹窗、全局提醒中心。
// 所有动态文本均通过 textContent 写入，杜绝注入。
(() => {
  "use strict";
  const THEMES = ["frost", "paper", "sage", "crimson", "dark"];
  const STORAGE_KEY = "oa_theme";

  function readTheme() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved && THEMES.includes(saved)) return saved;
    } catch {
      /* 忽略存储受限 */
    }
    return "frost";
  }

  let currentTheme = readTheme();
  document.documentElement.dataset.theme = currentTheme;

  function syncThemeButtons() {
    document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.themePick === currentTheme);
      btn.setAttribute("aria-pressed", String(btn.dataset.themePick === currentTheme));
    });
  }

  function setTheme(name) {
    if (!THEMES.includes(name)) return;
    currentTheme = name;
    document.documentElement.dataset.theme = name;
    try {
      localStorage.setItem(STORAGE_KEY, name);
    } catch {
      /* 忽略 */
    }
    syncThemeButtons();
  }

  // ---------- Toast 通知栈 ----------
  function toast(msg, tone = "ok", opts = {}) {
    const stack = document.getElementById("toast-stack");
    if (!stack) return;
    const item = document.createElement("div");
    item.className = `toast-item ${tone}`;
    item.setAttribute("role", "status");
    const dot = document.createElement("span");
    dot.className = "toast-dot";
    const text = document.createElement("span");
    text.className = "toast-text";
    text.textContent = String(msg ?? "");
    item.append(dot, text);
    if (opts.actionLabel && typeof opts.onAction === "function") {
      const act = document.createElement("button");
      act.type = "button";
      act.className = "toast-act";
      act.textContent = opts.actionLabel;
      act.addEventListener("click", () => {
        opts.onAction();
        item.remove();
      });
      item.append(act);
    }
    stack.append(item);
    const ms = opts.durationMs ?? (opts.actionLabel ? 5000 : 3200);
    setTimeout(() => item.remove(), ms);
  }

  // ---------- 现代 Modal ----------
  let activeClose = null;

  function closeModal() {
    const backdrop = document.getElementById("modal-backdrop");
    if (!backdrop) return;
    backdrop.classList.add("hidden");
    const dialog = document.getElementById("modal-dialog");
    if (dialog) dialog.textContent = "";
    const cb = activeClose;
    activeClose = null;
    if (cb) cb();
  }

  function modal({ title, subtitle, bodyEl, footerEl, wide = false, onClose = null }) {
    const backdrop = document.getElementById("modal-backdrop");
    const dialog = document.getElementById("modal-dialog");
    if (!backdrop || !dialog) return { close: () => undefined };
    dialog.className = `modal-dialog${wide ? " wide" : ""}`;
    dialog.textContent = "";

    const head = document.createElement("div");
    head.className = "modal-head";
    const titles = document.createElement("div");
    const h = document.createElement("h3");
    h.className = "modal-title";
    h.textContent = title || "";
    titles.append(h);
    if (subtitle) {
      const sub = document.createElement("p");
      sub.className = "modal-sub";
      sub.textContent = subtitle;
      titles.append(sub);
    }
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "icon-btn";
    closeBtn.setAttribute("aria-label", "关闭");
    closeBtn.textContent = "✕";
    closeBtn.addEventListener("click", closeModal);
    head.append(titles, closeBtn);

    const body = document.createElement("div");
    body.className = "modal-body";
    if (bodyEl) body.append(bodyEl);
    dialog.append(head, body);

    if (footerEl) {
      const foot = document.createElement("div");
      foot.className = "modal-foot";
      foot.append(footerEl);
      dialog.append(foot);
    }

    activeClose = onClose;
    backdrop.classList.remove("hidden");
    return { close: closeModal };
  }

  function confirmDialog({ title = "请确认", subtitle = "", message = "", confirmLabel = "确认", cancelLabel = "取消", danger = false }) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      const body = document.createElement("div");
      const p = document.createElement("p");
      p.style.whiteSpace = "pre-wrap";
      p.style.margin = "0";
      p.textContent = message;
      body.append(p);

      const foot = document.createDocumentFragment();
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "ghost";
      cancel.textContent = cancelLabel;
      cancel.addEventListener("click", () => {
        done(false);
        closeModal();
      });
      const ok = document.createElement("button");
      ok.type = "button";
      if (danger) ok.className = "danger";
      ok.textContent = confirmLabel;
      ok.addEventListener("click", () => {
        done(true);
        closeModal();
      });
      foot.append(cancel, ok);

      modal({
        title,
        subtitle,
        bodyEl: body,
        footerEl: foot,
        onClose: () => done(false),
      });
      ok.focus();
    });
  }

  // ---------- 顶部连接状态 ----------
  function setConnectionState(kind, label) {
    const dot = document.getElementById("conn-dot");
    const text = document.getElementById("conn-label");
    if (dot) dot.className = `status-dot${kind === "bad" ? " bad" : kind === "warn" ? " warn" : ""}`;
    if (text && label) text.textContent = label;
  }

  // ---------- 全局提醒中心 ----------
  let lastDueCount = 0;
  let lastLocalCount = 0;

  function renderNotifBadge() {
    const total = lastDueCount + lastLocalCount;
    const badge = document.getElementById("notif-badge");
    if (badge) {
      badge.textContent = String(total);
      badge.classList.toggle("hidden", total === 0);
    }
    const mobDot = document.getElementById("mob-tasks-dot");
    if (mobDot) mobDot.classList.toggle("hidden", lastDueCount === 0);
  }

  function refreshNotifBadge(dueCount) {
    lastDueCount = Math.max(0, Number(dueCount) || 0);
    renderNotifBadge();
  }

  async function openNotifications() {
    const body = document.createElement("div");
    const loading = document.createElement("p");
    loading.className = "small muted";
    loading.textContent = "正在加载提醒…";
    body.append(loading);

    modal({
      title: "提醒中心",
      subtitle: "汇总督办到期提醒与本地助理通知",
      bodyEl: body,
    });

    const [dueRes, localRes] = await Promise.allSettled([
      window.OA ? window.OA.api("/api/reminders") : Promise.resolve({ overdue: 0, soon: 0 }),
      window.OA ? window.OA.api("/api/assistant/reminders") : Promise.resolve({ reminders: [] }),
    ]);

    body.textContent = "";
    let count = 0;

    if (dueRes.status === "fulfilled" && dueRes.value) {
      const r = dueRes.value;
      lastDueCount = (r.overdue || 0) + (r.soon || 0);
      if (lastDueCount > 0) {
        count++;
        const card = document.createElement("div");
        card.className = "notif-card";
        const info = document.createElement("div");
        const t = document.createElement("div");
        t.className = `notif-card-title ${r.overdue ? "bad" : "warn"}`;
        t.textContent = [r.overdue ? `已逾期 ${r.overdue} 件` : "", r.soon ? `3 天内到期 ${r.soon} 件` : ""].filter(Boolean).join(" · ");
        const desc = document.createElement("div");
        desc.className = "notif-card-desc";
        desc.textContent = "请及时跟进督办台账进度或更新截止日期。";
        info.append(t, desc);
        const go = document.createElement("button");
        go.type = "button";
        go.className = "ghost small-btn";
        go.textContent = "前往督办";
        go.addEventListener("click", () => {
          closeModal();
          if (window.OAMemory && window.OAMemory.show) window.OAMemory.show("tasks");
        });
        card.append(info, go);
        body.append(card);
      }
    }

    if (localRes.status === "fulfilled" && localRes.value && Array.isArray(localRes.value.reminders)) {
      const rows = localRes.value.reminders;
      lastLocalCount = rows.length;
      for (const row of rows) {
        count++;
        const card = document.createElement("div");
        card.className = "notif-card";
        const info = document.createElement("div");
        const t = document.createElement("div");
        t.className = "notif-card-title";
        t.textContent = String(row.kind || "本地提醒");
        const desc = document.createElement("div");
        desc.className = "notif-card-desc";
        desc.textContent = String(row.payload_json || "");
        info.append(t, desc);
        const ack = document.createElement("button");
        ack.type = "button";
        ack.className = "ghost small-btn";
        ack.textContent = "已查看";
        ack.addEventListener("click", async () => {
          try {
            await window.OA.api("/api/assistant/reminders/ack", { body: { event_id: row.event_id } });
            card.remove();
            lastLocalCount = Math.max(0, lastLocalCount - 1);
            renderNotifBadge();
            toast("已标记为已查看");
          } catch (e) {
            toast(e.message, "bad");
          }
        });
        card.append(info, ack);
        body.append(card);
      }
    }

    renderNotifBadge();
    if (!count) {
      const empty = document.createElement("p");
      empty.className = "small muted";
      empty.textContent = "当前没有未读提醒或临期督办。";
      body.append(empty);
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    syncThemeButtons();
    document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
      btn.addEventListener("click", () => {
        setTheme(btn.dataset.themePick);
        const label = { frost: "晴空蓝", sage: "温润青黛", dark: "静谧深色" }[currentTheme] || currentTheme;
        toast(`已切换至「${label}」配色`, "info");
      });
    });

    const backdrop = document.getElementById("modal-backdrop");
    backdrop?.addEventListener("click", (e) => {
      if (e.target === backdrop) closeModal();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && backdrop && !backdrop.classList.contains("hidden")) closeModal();
    });

    document.getElementById("btn-notif")?.addEventListener("click", () => {
      void openNotifications();
    });
  });

  window.OAUI = {
    theme: { get: () => currentTheme, set: setTheme },
    toast,
    modal,
    closeModal,
    confirm: confirmDialog,
    setConnectionState,
    refreshNotifBadge,
    openNotifications,
  };
})();
