import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach, vi } from "vitest";
import { Store } from "../../src/store/db.js";
import { ContentStore, digest } from "../../src/content/store.js";
import { JobStore } from "../../src/jobs/store.js";
import { JobRunner } from "../../src/jobs/runner.js";
import { localUser, externalAgent } from "../../src/security/context.js";
import { authorizeEgress, inheritClass } from "../../src/security/policy.js";
import { commitConfirmedDraft } from "../../src/memory/commit.js";
import { defaultConfig, ConfigSchema } from "../../src/core/config.js";
import { forContent, InternalClient } from "../../src/agent/router.js";
import { PublishStore } from "../../src/cloud/publish-store.js";
import { ReleaseService } from "../../src/cloud/release.js";
import { CloudSync, splitUtf16 } from "../../src/cloud/sync.js";
import type { DocsDriver, Snapshot } from "../../src/cloud/google-docs.js";
import type { DriveDriver } from "../../src/cloud/google-drive.js";
import { OaError } from "../../src/core/errors.js";
import { shanghaiTime } from "../../src/reminders/service.js";
import { validDate } from "../../src/agent/content-reviewer.js";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});
function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oa-assistant-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  cleanups.push(() => store.close());
  return { dir, store, content: new ContentStore(store) };
}
function publish() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oa-publish-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const p = new PublishStore(dir);
  cleanups.push(() => p.close());
  return p;
}
class FakeGoogle implements DocsDriver, DriveDriver {
  documents = new Map<string, Snapshot>();
  creates = 0;
  appends = 0;
  loseAppend = false;
  loseCreate = false;
  conflict = false;
  async createVolume(title: string, creationId: string) {
    this.creates++;
    const id = creationId;
    this.documents.set(id, {
      documentId: id,
      tabId: "t",
      revision: "1",
      text: "\n",
      endIndex: 2,
      title,
    });
    if (this.loseCreate) {
      this.loseCreate = false;
      throw new Error("response lost");
    }
    return id;
  }
  async findVolume(id: string) {
    return this.documents.has(id) ? id : null;
  }
  async getSnapshot(id: string) {
    const v = this.documents.get(id);
    if (!v) throw new Error("missing");
    return { ...v };
  }
  async appendBlock(s: Snapshot, text: string) {
    this.appends++;
    const d = this.documents.get(s.documentId)!;
    if (this.conflict) {
      this.conflict = false;
      d.revision = String(+d.revision + 1);
      throw new OaError("DOCUMENT_CHANGED", "revision");
    }
    if (s.revision !== d.revision)
      throw new OaError("DOCUMENT_CHANGED", "revision");
    d.text += text;
    d.endIndex = d.text.length + 1;
    d.revision = String(+d.revision + 1);
    if (this.loseAppend) {
      this.loseAppend = false;
      throw new Error("response lost");
    }
  }
}
describe("assistant durable foundation", () => {
  it("migrates existing schema repeatedly and preserves records", () => {
    const f = fixture();
    f.store.db.prepare("INSERT INTO meta VALUES('keep','yes')").run();
    const other = new Store(f.dir);
    expect(
      other.db.prepare("SELECT value FROM meta WHERE key='keep'").get()?.value,
    ).toBe("yes");
    expect(
      other.db.prepare("SELECT count(*) n FROM schema_migrations").get()?.n,
    ).toBe(1);
    other.close();
  });
  it("keeps immutable versions and rejects untrusted reads and egress", () => {
    const { content } = fixture();
    const s = content.upsertSource({
      kind: "audio",
      namespace: "test",
      external_id: "1",
      title: "SECRET",
      data_class: "restricted",
    });
    expect(
      content.upsertSource({ ...s, data_class: "public" }).data_class,
    ).toBe("restricted");
    const v = content.saveVersion(
      s.source_id,
      [
        {
          unitId: "s1",
          text: "内部事项",
          evidence: { startMs: 0, endMs: 100 },
        },
      ],
      {},
      "complete",
    );
    expect(
      content.saveVersion(
        s.source_id,
        [
          {
            unitId: "s1",
            text: "内部事项",
            evidence: { startMs: 0, endMs: 100 },
          },
        ],
        {},
        "complete",
      ),
    ).toBe(v);
    expect(() => content.readVersion(v, externalAgent)).toThrow();
    expect(content.search("内部", externalAgent)).toEqual([]);
    expect(content.readVersion(v, localUser("u")).chunks).toHaveLength(1);
    expect(() => authorizeEgress("restricted", "apns")).toThrow();
    expect(inheritClass(["public", "unknown"])).toBe("unknown");
  });
  it("fences expired workers, dedupes jobs, and recovers leases", () => {
    const { store } = fixture();
    const jobs = new JobStore(store);
    const id = jobs.enqueue("test", "same", {}, 0);
    expect(jobs.enqueue("test", "same", {}, 0)).toBe(id);
    const first = jobs.claim(10, 0)!;
    expect(jobs.claim(10, 5)).toBeUndefined();
    const second = jobs.claim(10, 11)!;
    expect(jobs.finish(first, {}, 12)).toBe(false);
    expect(jobs.finish(second, {}, 12)).toBe(true);
    expect(jobs.status(id)?.status).toBe("succeeded");
  });
  it("runner executes and persists failures without exposing payload", async () => {
    const { store } = fixture();
    const jobs = new JobStore(store);
    const id = jobs.enqueue("bad", "b", { secret: "SECRET" });
    const runner = new JobRunner(jobs, {
      bad: async () => {
        throw new Error("SECRET");
      },
    });
    await runner.tick();
    expect(jobs.status(id)).toEqual({
      job_id: id,
      status: "failed",
      error_code: "INTERNAL",
    });
  });
  it("confirms audio tasks once without resetting manual progress", () => {
    const { store, content } = fixture();
    const s = content.upsertSource({
      kind: "audio",
      namespace: "test",
      external_id: "2",
      title: "录音",
      data_class: "restricted",
    });
    const version = content.saveVersion(
      s.source_id,
      [{ unitId: "s1", text: "房管所报送台账" }],
      {},
      "complete",
    );
    const draft = {
      summary: "办理",
      tasks: [
        {
          key: "report",
          item: "报送台账",
          units: ["房管所"],
          deadline: "2026-12-01",
          quote: "房管所报送台账",
          unitId: "s1",
          uncertain: false,
        },
      ],
      meetings: [],
      needsHumanCheck: [],
    };
    const hash = digest(JSON.stringify(draft));
    store.db
      .prepare(
        "INSERT INTO content_drafts VALUES('d',?,?,?,'pending',NULL,NULL)",
      )
      .run(version, hash, JSON.stringify(draft));
    expect(() =>
      commitConfirmedDraft(store, content, "d", hash, externalAgent),
    ).toThrow();
    commitConfirmedDraft(store, content, "d", hash, localUser("u"));
    commitConfirmedDraft(store, content, "d", hash, localUser("u"));
    expect(store.db.prepare("SELECT count(*) n FROM tasks").get()?.n).toBe(1);
  });
  it("uses the configured model for non-sensitive work without making it public", () => {
    const c = defaultConfig();
    c.security.enabled = true;
    expect(forContent(c, "internal")).toBeInstanceOf(InternalClient);
    c.security.processing_mode = "non_sensitive";
    c.llm.api_key_env = "OA_TEST_NON_SENSITIVE_KEY";
    vi.stubEnv(c.llm.api_key_env, "test-placeholder");
    cleanups.push(() => vi.unstubAllEnvs());
    for (const level of ["unknown", "internal", "public"] as const)
      expect(forContent(c, level)).not.toBeInstanceOf(InternalClient);
    expect(forContent(c, "restricted")).toBeInstanceOf(InternalClient);
    expect(() => authorizeEgress("internal", "cloud")).toThrow();
  });
  it("fails closed for internal model and validates actual dates", async () => {
    const c = defaultConfig();
    c.security.enabled = true;
    await expect(
      forContent(c, "restricted").chat({
        system: "x",
        messages: [],
        tools: [],
      }),
    ).rejects.toThrow("可信内网模型");
    expect(validDate("2026-02-30")).toBe(false);
    expect(validDate("2028-02-29")).toBe(true);
    expect(shanghaiTime(new Date("2026-11-17T16:01:00Z"))).toEqual({
      day: "2026-11-18",
      hhmm: "00:01",
    });
    expect(ConfigSchema.parse(defaultConfig()).audio.enabled).toBe(false);
  });
  it("requires exact approved release hash and rejects restricted material", () => {
    const { content } = fixture(),
      p = publish(),
      cfg = defaultConfig();
    const service = new ReleaseService(content, p, cfg);
    const s = content.upsertSource({
      kind: "report",
      namespace: "test",
      external_id: "3",
      title: "调研",
      data_class: "internal",
    });
    const v = content.saveVersion(
      s.source_id,
      [{ unitId: "1", text: "内部" }],
      {},
      "complete",
    );
    const payload = {
      title: "公开稿",
      time: "2026-11-18",
      domains: [],
      source: "公开资料",
      keywords: [],
      text: "脱敏后正文",
    };
    const r = service.prepareRelease(v, payload, localUser("u"));
    expect(() =>
      service.approveRelease(r.release_id, "bad", localUser("u")),
    ).toThrow();
    expect(() =>
      service.approveRelease(r.release_id, r.hash, externalAgent),
    ).toThrow();
    service.approveRelease(r.release_id, r.hash, localUser("u"));
    expect(p.db.prepare("SELECT count(*) n FROM releases").get()?.n).toBe(1);
  });
});
describe("cloud rotation and uncertain outcomes", () => {
  function setup(text: string, max = 1200) {
    const p = publish(),
      g = new FakeGoogle();
    const payload = {
      title: "政策",
      time: "2026",
      domains: [],
      source: "公开",
      keywords: [],
      text,
    };
    p.publish("release", payload, digest(JSON.stringify(payload)));
    const j = p.enqueue("release", "policies")!;
    return {
      p,
      g,
      id: String(j.job_id),
      sync: new CloudSync(p, g, g, max, 1000),
    };
  }
  it("splits surrogate pairs and conserves content at boundaries", () => {
    for (const n of [449999, 450000, 450001]) {
      const text = "甲".repeat(n) + "😀";
      const parts = splitUtf16(text, 50000);
      expect(parts.join("")).toBe(text);
      expect(
        parts.every((p) => p.length <= 50000 && !/[\uD800-\uDBFF]$/.test(p)),
      ).toBe(true);
    }
  });
  it("rotates including headers and markers", async () => {
    const { p, g, sync, id } = setup("甲😀".repeat(1700));
    await sync.tick();
    expect(
      p.db.prepare("SELECT status FROM sync_jobs WHERE job_id=?").get(id)
        ?.status,
    ).toBe("synced");
    expect(g.creates).toBeGreaterThan(1);
    expect([...g.documents.values()].every((d) => d.text.length <= 1200)).toBe(
      true,
    );
    const count = g.appends;
    await sync.tick();
    expect(g.appends).toBe(count);
  });
  it("verifies lost append response without duplicate writes", async () => {
    const { p, g, sync, id } = setup("正文");
    g.loseAppend = true;
    await sync.tick();
    expect(g.appends).toBe(
      Number(p.db.prepare("SELECT count(*) n FROM cloud_blocks").get()!.n),
    );
    expect(
      p.db.prepare("SELECT status FROM sync_jobs WHERE job_id=?").get(id)
        ?.status,
    ).toBe("synced");
  });
  it("recovers lost create response by operation id", async () => {
    const { p, g, sync, id } = setup("正文");
    g.loseCreate = true;
    await sync.tick();
    expect(g.creates).toBe(1);
    expect(
      p.db.prepare("SELECT status FROM sync_jobs WHERE job_id=?").get(id)
        ?.status,
    ).toBe("synced");
  });
  it("re-reads revision conflicts before retry", async () => {
    const { p, g, sync, id } = setup("正文");
    g.conflict = true;
    await sync.tick();
    expect(
      p.db.prepare("SELECT status FROM sync_jobs WHERE job_id=?").get(id)
        ?.status,
    ).toBe("queued");
    await sync.tick(Date.now() + 10000);
    expect(
      p.db.prepare("SELECT status FROM sync_jobs WHERE job_id=?").get(id)
        ?.status,
    ).toBe("synced");
  });
  it("pauses if write outcome cannot be proven", async () => {
    const { p, g, sync, id } = setup("正文");
    g.appendBlock = async (s) => {
      const d = g.documents.get(s.documentId)!;
      d.text += "manual change";
      d.revision = "2";
      throw new Error("timeout");
    };
    await sync.tick();
    expect(
      p.db.prepare("SELECT status FROM sync_jobs WHERE job_id=?").get(id)
        ?.status,
    ).toBe("uncertain");
  });
});
