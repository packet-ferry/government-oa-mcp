import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import { defaultConfig, ConfigSchema } from "../../src/core/config.js";
import { PublishStore } from "../../src/cloud/publish-store.js";
import { refreshPolicies } from "../../src/cloud/policy-mirror.js";
import { CloudSync, hasSyncedBlock, type VolumeCreatedEvent } from "../../src/cloud/sync.js";
import type { DocsDriver, Snapshot } from "../../src/cloud/google-docs.js";
import type { DriveDriver } from "../../src/cloud/google-drive.js";
import { digest } from "../../src/content/store.js";
import { localUser } from "../../src/security/context.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function createApp() {
  const cfg = defaultConfig();
  cfg.data_dir = mkdtempSync(path.join(os.tmpdir(), "oa-opt-test-"));
  cfg.cloud.enabled = true;
  cfg.cloud.publish_dir = path.join(cfg.data_dir, "publish");
  cfg.cloud.release_mode = "personal_kb";
  cfg.security.processing_mode = "non_sensitive";
  cleanups.push(() => rmSync(cfg.data_dir, { recursive: true, force: true }));
  const app = new App({ config: cfg });
  cleanups.push(() => app.close());
  return app;
}

class MemoryGoogle implements DocsDriver, DriveDriver {
  documents = new Map<string, Snapshot>();
  normalizeCrLf = false;
  async createVolume(title: string, creationId: string) {
    const id = creationId;
    this.documents.set(id, {
      documentId: id,
      tabId: "t1",
      revision: "1",
      text: "\n",
      endIndex: 2,
      title,
    });
    return id;
  }
  async findVolume(id: string) {
    return this.documents.has(id) ? id : null;
  }
  async getSnapshot(id: string) {
    const d = this.documents.get(id);
    if (!d) throw new Error("missing");
    return { ...d };
  }
  async appendBlock(s: Snapshot, text: string) {
    const d = this.documents.get(s.documentId)!;
    const written = this.normalizeCrLf ? text.replace(/\n/g, "\r\n") : text;
    d.text += written;
    d.endIndex = d.text.length + 1;
    d.revision = String(+d.revision + 1);
  }
}

describe("cloud & memory optimizations", () => {
  it("routes OA policy cards to 政策与办事依据 even when published under oa-reviewed-card namespace", () => {
    const app = createApp();
    app.memory.commit(
      { card_id: "c_pol_1", request_id: "req_pol_1", title: "物业服务规范化考核办法" },
      {
        handling: ["policy"],
        domains: ["物业管理"],
        policy: {
          doc_no: "灵住建发〔2026〕10号",
          issuer: "市住建局",
          issued_date: "2026-12-01",
          effective_date: "2026-12-01",
          expiry_date: null,
          validity_quote: null,
          supersedes: [],
          points: [{ text: "A级小区奖补15万元", source: "正文", location: "第1页" }],
        },
        tasks: [],
        meeting: null,
        meetings: [],
        task_links: [],
        entities: [],
        related: [],
      },
      "tester",
    );

    const src = app.content.upsertSource({
      kind: "oa",
      namespace: "oa-reviewed-card",
      external_id: "c_pol_1",
      title: "物业服务规范化考核办法",
      data_class: "internal",
    });
    const verId = app.content.saveVersion(
      src.source_id,
      [{ unitId: "form", text: "物业服务规范化考核办法正文" }],
      { requestId: "req_pol_1" },
      "complete",
      "internal",
    );

    const res = app.releases!.prepareRelease(
      verId,
      {
        title: "物业服务规范化考核办法",
        time: "2026-12-01",
        domains: ["物业管理"],
        source: "市住建局",
        keywords: ["物业"],
        text: "正文内容",
      },
      localUser("tester"),
    );
    expect(res.payload.collection).toBe("政策与办事依据");
  });

  it("populates policy_fts via triggers and supports multi-keyword BM25 search", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oa-fts-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new PublishStore(dir);
    cleanups.push(() => store.close());

    const g = new MemoryGoogle();
    g.documents.set("doc_1", {
      documentId: "doc_1",
      tabId: "t1",
      revision: "1",
      text: "农村危旧房屋分类整治指导意见：唯一住房危房改造补助标准提升至6万元/户，抗震宜居农房补助4万元/户。",
      endIndex: 60,
      title: "村镇政策卷",
    });
    await refreshPolicies(store, g, ["doc_1"]);

    const ftsCount = store.db.prepare("SELECT count(*) AS n FROM policy_fts").get() as { n: number };
    expect(ftsCount.n).toBeGreaterThan(0);

    const hits = store.search("农村危旧房 抗震宜居");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.document_id).toBe("doc_1");
  });

  it("verifies synced blocks across newline normalization and emits onVolumeCreated events", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oa-sync-opt-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new PublishStore(dir);
    cleanups.push(() => store.close());

    const g = new MemoryGoogle();
    g.normalizeCrLf = true;
    const created: VolumeCreatedEvent[] = [];
    const sync = new CloudSync(store, g, g, 1200, 1000, (ev) => created.push(ev));

    const payload = {
      title: "燃气安全整改通知",
      time: "2026-12-28",
      domains: ["安全生产"],
      source: "市住建局",
      keywords: ["燃气"],
      text: "排查整改正文内容。\n第二行内容。",
    };
    store.publish("rel_norm_1", payload, digest(JSON.stringify(payload)));
    const job = store.enqueue("rel_norm_1", "政策与办事依据")!;

    await sync.tick();
    const row = store.db.prepare("SELECT status FROM sync_jobs WHERE job_id=?").get(String(job.job_id)) as {
      status: string;
    };
    expect(row.status).toBe("synced");
    expect(created).toHaveLength(1);
    expect(created[0]!.url).toContain("https://docs.google.com/document/d/");
    const docText = [...g.documents.values()][0]!.text;
    expect(docText).toContain("## 燃气安全整改通知");
    expect(hasSyncedBlock("[OA-BLOCK b1 h1]\r\nhello\r\n[/OA-BLOCK b1]", { block_id: "b1", text: "\n[OA-BLOCK b1 h1]\nhello\n[/OA-BLOCK b1]\n" })).toBe(true);
  });

  it("enqueues policy status errata to cloud when policies are superseded or repealed, and supports personal_kb mode", () => {
    const app = createApp();
    expect(ConfigSchema.parse(app.config).cloud.release_mode).toBe("personal_kb");

    const oldRes = app.memory.commit(
      { card_id: "c_old", request_id: "req_old", title: "旧版物业奖补办法" },
      {
        handling: ["policy"],
        domains: ["物业管理"],
        policy: {
          doc_no: "灵住建发〔2024〕1号",
          issuer: "市住建局",
          issued_date: "2024-01-01",
          effective_date: "2024-01-01",
          expiry_date: null,
          validity_quote: null,
          supersedes: [],
          points: [],
        },
        tasks: [],
        meeting: null,
        meetings: [],
        task_links: [],
        entities: [],
        related: [],
      },
      "tester",
    );

    app.memory.commit(
      { card_id: "c_new", request_id: "req_new", title: "新版物业奖补办法" },
      {
        handling: ["policy"],
        domains: ["物业管理"],
        policy: {
          doc_no: "灵住建发〔2026〕88号",
          issuer: "市住建局",
          issued_date: "2026-12-28",
          effective_date: "2026-12-28",
          expiry_date: null,
          validity_quote: null,
          supersedes: ["灵住建发〔2024〕1号"],
          points: [],
        },
        tasks: [],
        meeting: null,
        meetings: [],
        task_links: [],
        entities: [],
        related: [],
      },
      "tester",
    );

    const jobs = app.publish!.db.prepare("SELECT release_id, collection FROM sync_jobs").all() as {
      release_id: string;
      collection: string;
    }[];
    expect(jobs.some((j) => j.release_id.startsWith("policy_notice_") && j.collection === "政策与办事依据")).toBe(true);

    app.memory.setDocStatus(oldRes.doc_id!, "repealed", "tester");
    const jobsAfter = app.publish!.db.prepare("SELECT count(*) AS n FROM sync_jobs WHERE release_id LIKE 'policy_notice_%'").get() as {
      n: number;
    };
    expect(jobsAfter.n).toBe(2);
  });

  it("merges calendar_events from audio/minutes into listMeetings without duplicating legacy meetings", () => {
    const app = createApp();
    app.store.db
      .prepare("INSERT INTO meetings(request_id, source_title, time_text, date, place, requirements, created_at) VALUES('r1', '物业百日攻坚推进会', '14:30', '2026-12-20', '301会议室', '带台账', ?)")
      .run(Date.now());
    const s1 = app.content.upsertSource({ kind: "oa", namespace: "oa", external_id: "r1", title: "物业百日攻坚推进会", data_class: "internal" });
    const s2 = app.content.upsertSource({ kind: "audio", namespace: "audio", external_id: "a1", title: "燃气隐患复核专题会", data_class: "internal" });
    app.store.db
      .prepare("INSERT INTO calendar_events(event_id, source_id, title, start_at, end_at, all_day, evidence_json) VALUES('ev_dup', ?, '物业百日攻坚推进会', '2026-12-20T14:30:00', NULL, 0, '{}')")
      .run(s1.source_id);
    app.store.db
      .prepare("INSERT INTO calendar_events(event_id, source_id, title, start_at, end_at, all_day, evidence_json) VALUES('ev_audio', ?, '燃气隐患复核专题会', '2026-12-28T09:00:00', NULL, 0, '{}')")
      .run(s2.source_id);

    const list = app.memory.listMeetings();
    expect(list.map((m) => m["source_title"])).toEqual(["燃气隐患复核专题会", "物业百日攻坚推进会"]);
  });

  it("keeps policy_fts synchronized on in-place UPDATE of policy_chunks", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oa-fts-au-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new PublishStore(dir);
    cleanups.push(() => store.close());
    store.db.prepare("INSERT INTO policy_documents(document_id, title, revision, synced_at) VALUES('d1', '测试政策', 'r1', ?)").run(Date.now());
    store.db.prepare("INSERT INTO policy_chunks(chunk_id, document_id, text) VALUES(1, 'd1', '老旧小区改造奖补标准为每平方米100元')").run();

    expect(store.search("奖补标准").length).toBe(1);
    store.db.prepare("UPDATE policy_chunks SET text = '加装电梯专项补助标准为每台15万元' WHERE chunk_id = 1").run();

    expect(store.search("奖补标准").length).toBe(0);
    expect(store.search("专项补助").length).toBe(1);
  });
});
