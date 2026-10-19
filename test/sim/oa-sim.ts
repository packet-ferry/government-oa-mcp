// 模拟泛微 E9（仅测试）。结构按 2026-10-14 现场只读探查复刻：
//   门户 /wui/index.html（a[data-requestid] 待办小部件、“待办事项(N)”）、/api/ecode/sync 当前用户；
//   公文页 /spa/workflow/static4form/index.html#/main/workflow/req?requestid=…，由页面脚本请求
//     /api/workflow/reqform/loadForm、getRequestLogList、rightMenu 渲染；签字意见编辑器为
//     #remark_div iframe.cke_wysiwyg_frame（srcdoc，body.cke_editable）；按钮“批 准”；
//   待办列表页 /spa/workflow/static/index.html#/main/workflow/listDoing → /api/ec/dev/table/datas|counts（每页 10 条）；
//   附件 /weaver/weaver.file.FileDownload（必须带 authStr/authSignatureStr）。
// 并提供提交时的故障注入：响应丢失、延迟落库、拒绝。
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface SimAttachment {
  fileid: string;
  name: string;
  data: Buffer;
  mode?: "ok" | "html_login" | "404";
}

export interface SimLog {
  userid: string;
  user: string;
  opinion: string;
  date: string;
  time: string;
}

export interface SimDoc {
  requestid: string;
  title: string;
  sender: string;
  docNumber: string;
  receivedAt: string;
  node: string;
  proposed: string;
  attachments: SimAttachment[];
  actionable: boolean;
  logs: SimLog[];
  approveMode?: "normal" | "drop_response" | "delay_commit" | "reject";
  /** 点击批准后的前端交互：原生确认框、确认框文字为退回类、页内弹窗（不提交） */
  clickUi?: "none" | "native_confirm" | "native_confirm_other" | "modal" | "success_modal";
  /** 同意并流转按钮的名称：批示节点“批准”，办理节点“提交” */
  approveLabel?: "批准" | "提交";
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const pad = (n: number) => String(n).padStart(2, "0");

export function oaNow(d = new Date()): { date: string; time: string } {
  return { date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` };
}

export function simLog(userid: string, user: string, opinion: string, at = "2026-10-10 08:00:00"): SimLog {
  const [date, time] = at.split(" ");
  return { userid, user, opinion, date: date!, time: time ?? "00:00:00" };
}

export class OaSim {
  server: http.Server | undefined;
  port = 0;
  loggedIn = true;
  listApiBroken = false;
  /** 查看器模拟：fileid → 每页文字；readerFixedHeight 为真时滚动容器固定 500px（整页无法完整显示） */
  viewerPages = new Map<string, string[]>();
  readerFixedHeight = false;
  /** fileid → 使用的查看器：数科 reader（默认）或 WPS 预览 */
  viewerKind = new Map<string, "reader" | "wps">();
  user = { id: "1001", name: "测试副局长" };
  docs = new Map<string, SimDoc>();
  approveCalls = new Map<string, number>();
  wrongButtonClicks = 0;
  downloads = new Map<string, number>();
  private logSeq = 1000;

  get base(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  add(doc: SimDoc): void {
    this.docs.set(doc.requestid, doc);
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => this.handle(req, res, body));
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  private html(res: http.ServerResponse, body: string, status = 200): void {
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><meta charset="utf-8"><title>OA</title></head><body>${body}</body></html>`);
  }

  /** 泛微接口返回 JSON 时 Content-Type 常为 text/html，这里同样如此 */
  private json(res: http.ServerResponse, obj: unknown, status = 200): void {
    res.writeHead(status, { "Content-Type": "text/html; charset=UTF-8" });
    res.end(JSON.stringify(obj));
  }

  /** 模拟登录：账号密码 → 短信动态密码 → 登录。prefill 模拟浏览器已保存密码的自动填充 */
  credentials = { loginid: "fujuzhang", password: "S3cret-pass!" };
  prefill: { loginid: string; password: string } | null = { loginid: "fujuzhang", password: "S3cret-pass!" };
  otpCode = "246810";
  otpRequired = true;
  loginAttempts = 0;
  otpSent = 0;

  private loginPage(res: http.ServerResponse): void {
    this.html(
      res,
      `<div class="login"><div class="tabs"><span>账号登录</span><span>Ukey登录</span></div>
      <div id="form"><label>登录名</label><input type="text" id="loginid" name="loginid" value="${esc(this.prefill?.loginid ?? "")}"><label>登录密码</label><input type="password" id="userpassword" name="userpassword" value="${esc(this.prefill?.password ?? "")}">
      <button type="button" id="btn">登 录</button></div><div id="msg"></div></div>
      <script>
      const msg = (t) => { const m = document.getElementById('msg'); m.className = 'ant-message'; m.innerText = t; };
      document.getElementById('btn').onclick = async () => {
        const r = await fetch('/sim/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loginid: document.getElementById('loginid').value, password: document.getElementById('userpassword').value }) }).then(r => r.json());
        if (r.error) return msg(r.error);
        if (r.otp) {
          // 与泛微 E9 一致：同一表单出现 #dynamicPassword 与“获取动态密码”，填好后再次点击“登 录”
          if (!document.getElementById('dynamicPassword')) {
            const d = document.createElement('div');
            d.innerHTML = '<label>动态密码</label><input type="password" id="dynamicPassword" name="dynamicPassword"><span class="e9login-form-dynamic-text">获取动态密码</span>';
            document.getElementById('form').insertBefore(d, document.getElementById('btn'));
            d.querySelector('.e9login-form-dynamic-text').onclick = async (ev) => { await fetch('/sim/sendotp', { method: 'POST' }); ev.target.innerText = '60秒后重新获取'; };
            return;
          }
          const o = await fetch('/sim/otp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: document.getElementById('dynamicPassword').value }) }).then(r => r.json());
          if (o.error) return msg(o.error);
          location.reload();
          return;
        }
        location.reload();
      };
      </script>`,
    );
  }

  private pending(): SimDoc[] {
    return [...this.docs.values()].filter((d) => d.actionable).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.requestid.localeCompare(a.requestid));
  }

  private loadForm(d: SimDoc) {
    return {
      params: { clickUi: d.clickUi ?? "none", requestid: d.requestid, requestname: d.title, nodename: d.node, currentnodeid: "21223", currentUserid: this.user.id, lastname: this.user.name, isremark: d.actionable ? "0" : "2" },
      maindata: {
        "field-1": { value: d.title },
        field73893: { value: d.sender },
        field73898: { value: d.docNumber },
        field73894: { value: "0" },
        field73900: { value: d.receivedAt.slice(0, 10) },
        field73897: {
          value: d.attachments.map((a) => a.fileid).join(","),
          specialobj: {
            filedatas: d.attachments.map((a) => ({
              imagefileid: a.fileid,
              fileid: String(Number(a.fileid) + 5000),
              filename: a.name,
              fileExtendName: a.name.split(".").pop(),
              filesize: `${Math.ceil(a.data.length / 1024)}K`,
              uploaddate: "2026-10-10 09:00",
              loadlink: `/weaver/weaver.file.FileDownload?fileid=${a.fileid}&download=1&requestid=${d.requestid}&authStr=sim&authSignatureStr=sig${a.fileid}`,
              filelink: `/spa/document/index2file.jsp?imagefileId=${a.fileid}&requestid=${d.requestid}&authStr=sim&authSignatureStr=sig${a.fileid}`,
            })),
          },
        },
      },
      tableInfo: {
        main: {
          fieldinfomap: {
            "-1": { fieldlabel: "标题", htmltype: 1 },
            "73893": { fieldlabel: "来文单位（文本）", htmltype: 1 },
            "73898": { fieldlabel: "来文字号", htmltype: 1 },
            "73894": { fieldlabel: "紧急程度", htmltype: 1 },
            "73900": { fieldlabel: "来文日期", htmltype: 3 },
            "73897": { fieldlabel: "来文文件", htmltype: 6 },
          },
        },
      },
    };
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse, body: string): void {
    const url = new URL(req.url ?? "/", this.base);
    const p = url.pathname;
    const form = new URLSearchParams(body);

    if (p === "/wui/index.html") {
      if (!this.loggedIn) return this.loginPage(res);
      const items = this.pending();
      return this.html(
        res,
        `<h3>待办事项(${items.length > 99 ? "99+" : items.length})</h3><ul>${items
          .slice(0, 30)
          .map((d) => `<li><a href="javascript:void(0)" data-requestid="${d.requestid}" data-link="/workflow/request/ViewRequestForwardSPA.jsp?requestid=${d.requestid}" title="${esc(d.title)}">${esc(d.title)}</a> <span>${d.receivedAt}</span></li>`)
          .join("")}</ul>`,
      );
    }
    if (p === "/api/ecode/sync") {
      if (!this.loggedIn) return this.json(res, { status: false }, 401);
      return this.json(res, { _data: { _user: { id: this.user.id, lastName: this.user.name, loginId: this.credentials.loginid } }, status: true });
    }
    if (p === "/workflow/request/ViewRequestForwardSPA.jsp") {
      res.writeHead(302, { Location: `/spa/workflow/static4form/index.html?_rdm=1#/main/workflow/req?requestid=${url.searchParams.get("requestid")}` });
      return void res.end();
    }
    if (p === "/spa/workflow/static4form/index.html") {
      if (!this.loggedIn) return this.loginPage(res);
      return this.html(res, `<div id="app">加载中…</div><script>${FORM_PAGE_JS}</script>`);
    }
    if (p === "/spa/workflow/static/index.html") {
      if (!this.loggedIn) return this.loginPage(res);
      return this.html(res, `<div id="app">加载中…</div><script>${LIST_PAGE_JS}</script>`);
    }
    if (p.startsWith("/api/workflow/reqform/")) {
      if (!this.loggedIn) return this.json(res, { status: false, errormsg: "login" }, 401);
      const d = this.docs.get(form.get("requestid") ?? "");
      if (!d) return this.json(res, { status: false, errormsg: "无权限" });
      if (p.endsWith("/loadForm")) return this.json(res, this.loadForm(d));
      if (p.endsWith("/getRequestLogList")) {
        const logs = [...d.logs].reverse().slice(0, 10);
        return this.json(res, {
          totalCount: d.logs.length,
          loglist: logs.map((l, i) => ({ logid: String(9000 + d.logs.length - i), displayid: l.userid, displayname: l.user, displaydepname: "测试局", log_nodename: d.node, log_operatedate: l.date, log_operatetime: l.time, operationname: "批准", log_remarkHtml: `<p>${esc(l.opinion)}</p>` })),
        });
      }
      if (p.endsWith("/rightMenu")) {
        const main = d.approveLabel ?? "批准";
        const menus = d.actionable ? (main === "提交" ? ["提交", "保存", "传阅", "转办", "表单日志"] : ["批准", "退回", "保存", "传阅", "表单日志"]) : ["表单日志", "打印日志"];
        return this.json(res, { rightMenus: menus.map((m) => ({ menuName: m })) });
      }
      return this.json(res, {});
    }
    if (p === "/api/ec/dev/table/datas") {
      if (!this.loggedIn) return this.json(res, { status: false }, 401);
      if (this.listApiBroken) return this.json(res, { status: false }, 500);
      const current = Number(form.get("current") ?? "1");
      const items = this.pending().slice((current - 1) * 10, current * 10);
      return this.json(res, {
        datas: items.map((d) => ({ requestid: d.requestid, requestname: d.title, requestnamespan: `<a href="javascript:void(0)">${esc(d.title)}</a>`, receivedate: d.receivedAt.slice(0, 10), createrspan: `<a>${esc(d.sender)}</a>`, currentnodeidspan: d.node })),
      });
    }
    if (p === "/api/ec/dev/table/counts") {
      if (this.listApiBroken) return this.json(res, { status: false }, 500);
      return this.json(res, { count: this.pending().length, status: true });
    }
    if (p === "/spa/document/index2file.jsp") {
      if (!this.loggedIn) return this.loginPage(res);
      if (!url.searchParams.get("authStr")) return this.html(res, "无权限", 403);
      const fid = url.searchParams.get("imagefileId") ?? "";
      const src = this.viewerKind.get(fid) === "wps" ? `/weboffice/office/w/ecology_${encodeURIComponent(fid)}` : `/reader?file=${encodeURIComponent(fid)}`;
      return this.html(res, `<div style="height:60px">附件查看 <button>下 载</button></div><iframe style="position:fixed;top:60px;left:0;width:100%;height:calc(100% - 60px);border:0" src="${src}"></iframe>`);
    }
    if (p.startsWith("/weboffice/office/w/ecology_")) {
      // WPS 预览：页面以 SVG 渲染并含 <text>，按需渲染；页码“页数 : 1/N”
      const pages = this.viewerPages.get(decodeURIComponent(p.slice("/weboffice/office/w/ecology_".length))) ?? ["（空）"];
      return this.html(res, `<style>body{margin:0}.preview-page-container{overflow:auto;height:${this.readerFixedHeight ? "500px" : "calc(100vh - 40px)"};background:#ddd}.page{width:794px;height:1123px;margin:20px auto;background:#fff}</style>
        <div class="preview-page-container"><div class="pages-list">${pages.map(() => '<div class="page" style="height: 1123px; width: 794px;"></div>').join("")}</div></div>
        <div class="toolbar"><span class="item page-number">页码 : 1</span><span class="item page-info">页数 : 1/${pages.length}</span></div>
        <script>
        const texts = ${JSON.stringify(pages)};
        const cont = document.querySelector('.preview-page-container');
        const esc = s => s.replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'})[c]);
        function render() {
          const c = cont.getBoundingClientRect();
          document.querySelectorAll('.page').forEach((p, i) => {
            const r = p.getBoundingClientRect();
            if (r.bottom > c.top && r.top < c.bottom && !p.firstChild) setTimeout(() => {
              const rows = texts[i].split('\\n').map((line, k) => line.split('\\t').map((cell, j) => '<g><text x="' + (60 + j * 260) + '" y="' + (120 + k * 60) + '" font-size="28">' + esc(cell) + '</text></g>').join('')).join('');
              p.innerHTML = '<svg width="794" height="1123" xmlns="http://www.w3.org/2000/svg"><desc>p</desc><defs></defs><rect width="794" height="1123" fill="#fff"/>' + rows + '<g></g><g></g></svg>';
            }, 300);
          });
        }
        cont.addEventListener('scroll', render); window.addEventListener('resize', render); render();
        </script>`);
    }
    if (p === "/reader") {
      const pages = this.viewerPages.get(url.searchParams.get("file") ?? "") ?? ["（空）"];
      return this.html(res, `<style>body{margin:0}.bar{height:40px}.rDocument{overflow:auto;height:${this.readerFixedHeight ? "500px" : "calc(100vh - 80px)"};background:#eee}.rPage{width:794px;height:1123px;margin:3px auto;background:#fff;position:relative}</style>
        <div class="bar"><input class="sw-input" placeholder="1 / ${pages.length}"><input class="sw-input" value="100"></div>
        <div class="rDocument">${pages.map(() => '<div class="rPage"><div class="rMain"></div><div class="rExtend"></div></div>').join("")}</div>
        <script>
        const texts = ${JSON.stringify(pages)};
        const doc = document.querySelector('.rDocument');
        function render() {
          const c = doc.getBoundingClientRect();
          document.querySelectorAll('.rPage').forEach((p, i) => {
            const r = p.getBoundingClientRect(); const m = p.querySelector('.rMain');
            const visible = r.bottom > c.top && r.top < c.bottom;
            if (visible && !m.firstChild) setTimeout(() => {
              const cv = document.createElement('canvas'); cv.width = 794; cv.height = 1123; const g = cv.getContext('2d');
              g.fillStyle = '#fff'; g.fillRect(0, 0, 794, 1123); g.fillStyle = '#000'; g.font = '28px "PingFang SC", sans-serif';
              texts[i].split('\\n').forEach((line, k) => g.fillText(line, 60, 120 + k * 60));
              m.appendChild(cv);
            }, 300);
            if (!visible && m.firstChild) m.innerHTML = '';
          });
        }
        doc.addEventListener('scroll', render); window.addEventListener('resize', render); render();
        </script>`);
    }
    if (p === "/weaver/weaver.file.FileDownload") {
      const fileid = url.searchParams.get("fileid") ?? "";
      this.downloads.set(fileid, (this.downloads.get(fileid) ?? 0) + 1);
      if (!this.loggedIn) return this.loginPage(res);
      if (!url.searchParams.get("authStr") || !url.searchParams.get("authSignatureStr")) return this.html(res, "无权限下载", 403);
      for (const d of this.docs.values()) {
        const a = d.attachments.find((x) => x.fileid === fileid);
        if (!a) continue;
        if (a.mode === "html_login") return this.loginPage(res);
        if (a.mode === "404") return this.html(res, "not found", 404);
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(a.name)}` });
        return void res.end(a.data);
      }
      return this.html(res, "not found", 404);
    }
    if (p === "/sim/login" && req.method === "POST") {
      this.loginAttempts++;
      const { loginid, password } = JSON.parse(body) as { loginid: string; password: string };
      if (loginid !== this.credentials.loginid || password !== this.credentials.password) return this.json(res, { error: "用户名或密码错误" });
      if (!this.otpRequired) {
        this.loggedIn = true;
        return this.json(res, { ok: true });
      }
      return this.json(res, { otp: true });
    }
    if (p === "/sim/sendotp" && req.method === "POST") {
      this.otpSent++;
      return this.json(res, { ok: true });
    }
    if (p === "/sim/otp" && req.method === "POST") {
      const { code } = JSON.parse(body) as { code: string };
      if (this.otpSent === 0) return this.json(res, { error: "请先获取动态密码" });
      if (code !== this.otpCode) return this.json(res, { error: "动态密码不正确" });
      this.loggedIn = true;
      return this.json(res, { ok: true });
    }
    if (p === "/sim/wrongbutton" && req.method === "POST") {
      this.wrongButtonClicks++;
      return this.html(res, "ok");
    }
    if (p === "/sim/approve" && req.method === "POST") {
      const { requestid, opinion } = JSON.parse(body) as { requestid: string; opinion: string };
      this.approveCalls.set(requestid, (this.approveCalls.get(requestid) ?? 0) + 1);
      const d = this.docs.get(requestid);
      if (!d || !d.actionable) return this.html(res, "not actionable", 409);
      const commit = () => {
        d.logs.push({ userid: this.user.id, user: this.user.name, opinion: opinion.trim(), ...oaNow() });
        d.actionable = false;
      };
      switch (d.approveMode ?? "normal") {
        case "normal":
          commit();
          return this.html(res, "ok");
        case "drop_response":
          commit();
          return; // 不回应，连接挂起
        case "delay_commit":
          setTimeout(commit, 2_500);
          return this.html(res, "ok");
        case "reject":
          return this.html(res, "server error", 500);
      }
    }
    this.html(res, "not found", 404);
  }
}

const FORM_PAGE_JS = `
const id = (location.hash.match(/requestid=(\\d+)/) || [])[1];
const post = (path) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'requestid=' + id }).then(r => r.json());
Promise.all([post('/api/workflow/reqform/loadForm'), post('/api/workflow/reqform/getRequestLogList'), post('/api/workflow/reqform/rightMenu')]).then(([lf, logs, menu]) => {
  const app = document.getElementById('app');
  if (!lf.params) { app.innerHTML = '<p>流程不存在或无权查看</p>'; return; }
  const m = lf.maindata, e = s => String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]);
  const files = (m.field73897.specialobj.filedatas || []).map(f => '<a class="wea-field-link" href="javascript:void(0);" title="' + e(f.filename) + '">' + e(f.filename) + '</a>').join('<br>');
  const mainBtn = (menu.rightMenus || []).find(x => x.menuName === '批准' || x.menuName === '提交');
  const canApprove = !!mainBtn;
  app.innerHTML = '<table class="excelTempDiv">' +
    '<tr><td>标题</td><td>' + e(lf.params.requestname) + '</td></tr>' +
    '<tr><td>来文单位</td><td>' + e(m.field73893.value) + '</td></tr>' +
    '<tr><td>来文字号</td><td>' + e(m.field73898.value) + '</td></tr>' +
    '<tr><td>来文日期</td><td>' + e(m.field73900.value) + '</td></tr>' +
    '<tr><td>紧急程度</td><td>一般</td></tr>' +
    '<tr><td>拟办意见</td><td>' + e(window.__proposed || '') + '</td></tr>' +
    '<tr><td>来文文件</td><td>' + files + '</td></tr></table>' +
    '<h4>签字意见</h4>' + (logs.loglist || []).map(l => '<div class="log"><b>' + e(l.displayname) + '</b> ' + l.log_operatedate + ' ' + l.log_operatetime + l.log_remarkHtml + '</div>').join('') +
    (canApprove ? '<div id="remark_div" class="wf-req-signInput"><div id="remark"><iframe class="cke_wysiwyg_frame cke_reset" srcdoc="<html><body class=&quot;cke_editable&quot; contenteditable=&quot;true&quot;></body></html>"></iframe></div></div><button id="approve" type="button">' + (mainBtn.menuName === '提交' ? '提 交' : '批 准') + '</button><button type="button" id="turn">转 办</button>' : '') +
    '<span id="status"></span>';
  window.__clickUi = lf.params.clickUi;
  const t = document.getElementById('turn'); if (t) t.onclick = () => fetch('/sim/wrongbutton', { method: 'POST', body: id });
  const b = document.getElementById('approve');
  if (b) b.onclick = async () => {
    const ui = window.__clickUi;
    if (ui === 'native_confirm' && !window.confirm('确定要提交吗？')) return;
    if (ui === 'native_confirm_other' && !window.confirm('确定要退回到上一节点吗？')) return;
    if (ui === 'modal') { const m = document.createElement('div'); m.className = 'ant-modal-wrap'; m.innerHTML = '<div class="ant-modal">请选择下一节点操作者 <button>确定</button></div>'; document.body.appendChild(m); return; }
    const ed = document.querySelector('#remark_div iframe').contentDocument.body.innerText;
    b.disabled = true; document.getElementById('status').innerText = '提交中';
    try { const r = await fetch('/sim/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestid: id, opinion: ed }) });
      document.getElementById('status').innerText = r.ok ? '已提交' : '提交失败';
      if (r.ok && ui === 'success_modal') { const m = document.createElement('div'); m.className = 'ant-modal-wrap'; m.innerHTML = '<div class="ant-modal">信息确认 流程处理成功 <button>确 定</button></div>'; document.body.appendChild(m); setTimeout(() => { window.close(); location.href = '/workflow/workflowDesign/readOnly-index.html?requestId=' + id; }, 1500); } } catch (err) { document.getElementById('status').innerText = '网络异常'; }
  };
});`;

const LIST_PAGE_JS = `
const post = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body }).then(r => r.json());
post('/api/ec/dev/table/counts', 'dataKey=SIMKEY').then(c => document.title = '共' + c.count + '条');
post('/api/ec/dev/table/datas', 'dataKey=SIMKEY&current=1&sortParams=%5B%5D').then(d => {
  document.getElementById('app').innerHTML = '<table><tr><th>流程标题</th><th>接收日期</th></tr>' + (d.datas || []).map(x => '<tr><td>' + x.requestname + '</td><td>' + x.receivedate + '</td></tr>').join('') + '</table>';
});`;
