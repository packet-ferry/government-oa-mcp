import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  existsSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { afterEach, describe, it, expect } from "vitest";
import { Store } from "../../src/store/db.js";
import { defaultConfig } from "../../src/core/config.js";
import { ContentStore } from "../../src/content/store.js";
import { JobStore } from "../../src/jobs/store.js";
import { AudioService } from "../../src/audio/service.js";
import { AsrWorker } from "../../src/audio/worker.js";
import { prune } from "../../src/store/retention.js";
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oa-audio-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = defaultConfig();
  cfg.data_dir = dir;
  cfg.audio.enabled = true;
  cfg.audio.stable_ms = 10;
  cfg.audio.inboxes = { bean: path.join(dir, "inbox") };
  mkdirSync(cfg.audio.inboxes.bean!);
  cfg.audio.ffprobe = path.join(dir, "ffprobe");
  writeFileSync(
    cfg.audio.ffprobe,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({streams:[{codec_type:'audio'}],format:{duration:'10',format_name:'wav',tags:{creation_time:'2026-11-18T08:00:00+08:00'}}}));`,
    { mode: 0o700 },
  );
  cfg.asr.python = path.join(dir, "python");
  writeFileSync(
    cfg.asr.python,
    '#!/bin/sh\nshift\nexec "' + process.execPath + '" "$@"\n',
    { mode: 0o700 },
  );
  cfg.asr.script = path.join(dir, "worker.mjs");
  writeFileSync(
    cfg.asr.script,
    `import readline from 'node:readline';console.log(JSON.stringify({ready:true}));for await(const line of readline.createInterface({input:process.stdin})){const r=JSON.parse(line);console.log(JSON.stringify({id:r.id,result:{segments:[{id:'s1',startMs:0,endMs:3000,text:'房管所报送台账'}],durationS:10,speechS:3,model:'fake'}}));}`,
  );
  cfg.asr.models_dir = path.join(dir, "models");
  mkdirSync(cfg.asr.models_dir);
  writeFileSync(path.join(cfg.asr.models_dir, "model.safetensors"), "fake");
  const store = new Store(dir);
  cleanup.push(() => store.close());
  const content = new ContentStore(store);
  const audio = new AudioService(cfg, store, content, new JobStore(store));
  cleanup.push(() => audio.worker.stop());
  return { dir, cfg, store, content, audio };
}
describe("audio offline pipeline", () => {
  it("imports only stable regular files, keeps originals and excludes symlinks", async () => {
    const { cfg, audio, store } = setup();
    const file = path.join(cfg.audio.inboxes.bean!, "recording.wav");
    writeFileSync(file, "fake wav");
    symlinkSync(file, path.join(cfg.audio.inboxes.bean!, "link.wav"));
    expect(await audio.inbox.scanInbox("bean", 100)).toEqual([]);
    const ids = await audio.inbox.scanInbox("bean", 111);
    expect(ids).toHaveLength(1);
    expect(await audio.inbox.scanInbox("bean", 112)).toEqual(ids);
    expect(existsSync(file)).toBe(true);
    const asset = store.db.prepare("SELECT path FROM content_assets").get()!;
    prune(store, { retentionDays: 1, maxBytes: 1, all: true });
    expect(existsSync(String(asset.path))).toBe(true);
    await expect(audio.inbox.scanInbox("../other")).rejects.toThrow();
  });
  it("transcribes locally, cites time segments and reuses successful ASR after model outage", async () => {
    const { cfg, store, audio } = setup();
    writeFileSync(path.join(cfg.audio.inboxes.bean!, "x.wav"), "audio");
    await audio.inbox.scanInbox("bean", 100);
    const [id] = await audio.inbox.scanInbox("bean", 111);
    await expect(
      audio.processRecording(id!, new AbortController().signal),
    ).rejects.toThrow("可信内网模型");
    expect(
      store.db.prepare("SELECT count(*) n FROM transcriptions").get()?.n,
    ).toBe(1);
    const server = http.createServer(async (req, res) => {
      let body = "";
      for await (const b of req) body += b;
      expect(body).toContain("房管所报送台账");
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: "finish",
                    function: {
                      name: "finish",
                      arguments: JSON.stringify({
                        summary: "事项",
                        tasks: [
                          {
                            key: "report",
                            item: "报送台账",
                            units: ["房管所"],
                            deadline: null,
                            quote: "房管所报送台账",
                            unitId: "s1",
                            uncertain: false,
                          },
                        ],
                        meetings: [],
                        needsHumanCheck: [],
                      }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: {},
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;
    cfg.internal_llm = {
      base_url: `http://127.0.0.1:${port}/v1`,
      model: "qwen",
      api_key_env: "",
      timeout_ms: 1000,
    };
    cfg.security.trusted_model_origins = [`http://127.0.0.1:${port}`];
    cfg.security.trusted_model_ips = ["127.0.0.1"];
    await audio.processRecording(id!, new AbortController().signal);
    expect(
      store.db.prepare("SELECT count(*) n FROM transcriptions").get()?.n,
    ).toBe(1);
    expect(
      store.db.prepare("SELECT count(*) n FROM content_drafts").get()?.n,
    ).toBe(1);
    const evidence = String(
      store.db.prepare("SELECT evidence_json FROM content_chunks").get()
        ?.evidence_json,
    );
    expect(evidence).toContain("startMs");
    expect(evidence).toContain("3000");
  });
  it("serial worker responds and shuts down without hanging", async () => {
    const { cfg } = setup();
    const worker = new AsrWorker(cfg.asr);
    cleanup.push(() => worker.stop());
    const results = await Promise.all([
      worker.transcribe("/test/a"),
      worker.transcribe("/test/b"),
    ]);
    expect(results).toHaveLength(2);
    await worker.stop();
  });
});
