import { digest } from "../content/store.js";
import { shanghaiTime } from "../reminders/service.js";
// 推送通知：把工作台事件与每日督办提醒发给已登记设备。内容含公文标题（用户已同意），不含正文。
import path from "node:path";
import type { App } from "../app.js";
import { log } from "../core/log.js";
import type { Devices } from "../web/devices.js";
import type { Workbench, WorkbenchEvent } from "../web/workbench.js";
import { Apns, type PushMessage } from "./apns.js";

export class Notifier {
  private apns: Apns | null = null;
  private recent = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private lastDaily = "";

  constructor(
    private readonly app: App,
    private readonly wb: Workbench,
    private readonly devices: Devices,
  ) {}

  enabled(): boolean {
    const p = this.app.config.push;
    return p.enabled && !!p.key_id && !!p.team_id && !!p.topic;
  }

  start(): void {
    if (!this.enabled()) {
      log.info("push disabled (push.enabled / key_id / team_id / topic 未配置)");
      return;
    }
    const p = this.app.config.push;
    this.apns = new Apns({ key_path: p.key_path || path.join(this.app.config.data_dir, "secrets", "apns-key.p8"), key_id: p.key_id, team_id: p.team_id, topic: p.topic, proxy: p.proxy || undefined });
    this.wb.events.on("event", (e: WorkbenchEvent) => void this.onEvent(e).catch((err) => log.warn("push event failed", { error: String(err) })));
    this.timer = setInterval(() => void this.daily().catch(() => undefined), 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.apns?.close();
  }

  /** 同类消息在 windowMs 内只发一次 */
  private dedupe(key: string, windowMs: number): boolean {
    const t = this.recent.get(key);
    if (t && Date.now() - t < windowMs) return false;
    this.recent.set(key, Date.now());
    return true;
  }

  async broadcast(msg: PushMessage, existingEventId?: string): Promise<{ sent: number; failed: number }> {
    if(this.app.config.security.enabled) {
      // Batch titles can change between classification and notification. Only an immutable,
      // approved public release is evidence that its notification payload may leave the host.
      const releaseId=String(msg.data?.release_id ?? "");
      const release=msg.data?.kind === "public-release" ? this.app.publish?.db.prepare("SELECT payload_json FROM releases WHERE release_id=?").get(releaseId) : null;
      if(!release) return {sent:0,failed:0};
      const payload=JSON.parse(String(release.payload_json));
      msg={title:"公开资料已批准发布",body:String(payload.title).slice(0,120),data:{kind:"public-release",release_id:releaseId},thread:"public-release"};
    }
    if (!this.apns) return { sent: 0, failed: 0 };
    let sent = 0;
    let failed = 0;
    const day=shanghaiTime(new Date()).day;
    const eventId=existingEventId ?? digest(JSON.stringify({msg,day}));
    this.app.store.db.prepare("INSERT OR IGNORE INTO domain_events VALUES(?,?,?,?,'pending',?)").run(eventId,`push:${eventId}`,"public-push",JSON.stringify(msg),Date.now());
    for (const t of this.devices.pushTargets()) {
      this.app.store.db.prepare("INSERT OR IGNORE INTO notification_deliveries VALUES(?,?,?,'pending',0,?)").run(eventId,t.device_id,"apns",Date.now());
      const delivery=this.app.store.db.prepare("SELECT status,next_run_at,attempts FROM notification_deliveries WHERE event_id=? AND device_id=? AND channel='apns'").get(eventId,t.device_id)!;
      if(delivery.status === "sent" || Number(delivery.attempts)>=8 || Number(delivery.next_run_at)>Date.now()) continue;
      const r = await this.apns.send(t.token, t.env, msg);
      this.app.store.db.prepare("UPDATE notification_deliveries SET status=?,attempts=attempts+1,next_run_at=? WHERE event_id=? AND device_id=? AND channel='apns'").run(r.ok?"sent":"pending",Date.now()+60000,eventId,t.device_id);
      if (r.ok) sent++;
      else {
        failed++;
        if (r.invalid_token) this.devices.clearPushToken(t.token);
        log.warn("push failed", { device_id: t.device_id, status: r.status, reason: r.reason });
      }
    }
    if (sent || failed) this.app.store.audit("push_sent", { title: msg.title, sent, failed });
    return { sent, failed };
  }

  private async onEvent(e: WorkbenchEvent): Promise<void> {
    if (e.type === "batch" && e.status === "done" && e.batch_id) {
      const cards = this.wb.batch(e.batch_id).cards;
      const ready = cards.filter((c) => c.status === "ready");
      const failed = cards.filter((c) => c.status === "failed").length;
      if (!ready.length && !failed) return;
      const check = ready.filter((c) => (c.card?.needs_human_check ?? []).length).length;
      const titles = ready.slice(0, 3).map((c) => `《${c.title.slice(0, 40)}》`).join("、");
      await this.broadcast({
        title: `批阅完成：${ready.length} 件待批准`,
        body: `${titles}${ready.length > 3 ? " 等" : ""}${check ? `；${check} 件需人工核对` : ""}${failed ? `；${failed} 件批阅失败` : ""}`,
        data: { kind: "batch", id: e.batch_id },
        thread: "batch",
        badge: ready.length,
      });
    } else if (e.type === "submitted" && e.message) {
      const [ok, total] = e.message.split("/").map(Number);
      await this.broadcast({ title: ok === total ? `已提交并核验 ${ok} 件` : `提交结果：${ok}/${total} 件成功`, body: ok === total ? "签字意见已写入 OA。" : "部分件未成功或待核验，请打开 App 查看。", data: { kind: "batch", id: e.batch_id ?? "" }, thread: "submit" });
    } else if (e.type === "login_required") {
      if (!this.dedupe("login", 30 * 60_000)) return;
      await this.broadcast({ title: "OA 登录已失效", body: "请在 App 或工作台点“登录 OA”，输入手机动态密码。", data: { kind: "login" }, thread: "login" });
    }
  }

  /** 每日督办提醒：逾期与 3 天内到期 */
  private async daily(): Promise<void> {
    const now = new Date();
    const {hhmm,day}=shanghaiTime(now);
    if(this.app.config.security.enabled && this.app.publish) {
      for(const release of this.app.publish.db.prepare("SELECT release_id FROM releases ORDER BY created_at DESC LIMIT 100").all()) {
        const id=String(release.release_id);
        const key=`public-release-notified:${id}`;
        if(this.app.store.db.prepare("SELECT 1 FROM meta WHERE key=?").get(key)) continue;
        const result=await this.broadcast({title:"公开资料已批准发布",body:"",data:{kind:"public-release",release_id:id},thread:"public-release"});
        if(result.sent || result.failed) this.app.store.db.prepare("INSERT OR IGNORE INTO meta VALUES(?, 'queued')").run(key);
      }
    }
    // Retry pending public notifications independently of today's reminder time.
    for(const row of this.app.store.db.prepare("SELECT DISTINCT e.event_id,e.payload_json FROM domain_events e JOIN notification_deliveries d USING(event_id) WHERE e.kind='public-push' AND d.status='pending' AND d.next_run_at<=? AND d.attempts<8 LIMIT 20").all(Date.now())) await this.broadcast(JSON.parse(String(row.payload_json)),String(row.event_id));
    if (hhmm < this.app.config.push.daily_at || this.lastDaily === day) return;
    if(this.app.config.security.enabled) return; // Internal reminders stay on trusted pull channels.
    const open = await this.app.googleTasks.tasks({ status: "open" });
    this.lastDaily = day;
    const overdue = open.filter((t) => t.due === "overdue");
    const soon = open.filter((t) => t.due === "soon");
    if (!overdue.length && !soon.length) return;
    const first = [...overdue, ...soon].slice(0, 2).map((t) => `${t.item.slice(0, 30)}（${t.units.join("、") || "—"}，${t.deadline}）`).join("；");
    await this.broadcast({ title: `督办提醒：${overdue.length ? `逾期 ${overdue.length} 件` : ""}${overdue.length && soon.length ? "，" : ""}${soon.length ? `3 天内到期 ${soon.length} 件` : ""}`, body: first, data: { kind: "tasks" }, thread: "tasks" });
  }
}
