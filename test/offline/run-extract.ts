// 断网对照的执行体：在 sandbox-exec 禁止联网的环境中由 offline.test.ts 启动。
// 先确认网络确实不可用，再对每种格式的样本做完整提取（含 Vision OCR、PDFKit 渲染、PaddleOCR 复识别），输出 JSON 摘要。
import { copyFileSync, mkdtempSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { defaultConfig } from "../../src/core/config.js";
import { Helper } from "../../src/core/helper.js";
import { PaddleWorker } from "../../src/core/paddle.js";
import { ExtractionService } from "../../src/extract/service.js";
import { Store } from "../../src/store/db.js";
import { FIXTURE_DIR } from "../fixtures/build.js";

async function probe(): Promise<{ tcp: string; http: string }> {
  const tcp = await new Promise<string>((resolve) => {
    const s = net.connect({ host: "1.1.1.1", port: 443, timeout: 3000 });
    s.on("connect", () => {
      s.destroy();
      resolve("connected");
    });
    s.on("timeout", () => {
      s.destroy();
      resolve("timeout");
    });
    s.on("error", (e: NodeJS.ErrnoException) => resolve(`error:${e.code ?? e.message}`));
  });
  const http = await fetch("https://www.apple.com", { signal: AbortSignal.timeout(4000) }).then(
    (r) => `status:${r.status}`,
    (e: Error) => `error:${(e.cause as NodeJS.ErrnoException | undefined)?.code ?? e.name}`,
  );
  return { tcp, http };
}

async function main(): Promise<void> {
  const network = await probe();
  const dir = mkdtempSync(path.join(os.tmpdir(), "oa-offline-"));
  const config = defaultConfig();
  config.data_dir = dir;
  config.ocr.paddle.max_pages_per_attachment = 2;
  const store = new Store(dir);
  const paddle = new PaddleWorker({ ...config.ocr.paddle, request_timeout_ms: 180_000 });
  const svc = new ExtractionService(store, config, new Helper(config.ocr.helper_path, config.ocr.languages, true), paddle);
  const files = process.argv.slice(2);
  const results = [];
  for (const f of files) {
    const t0 = Date.now();
    try {
      const tmp = path.join(dir, `in-${f}`);
      copyFileSync(path.join(FIXTURE_DIR, f), tmp);
      const b = await svc.ingest(tmp);
      const r = (await svc.extract(b.sha256)).result;
      const statuses: Record<string, number> = {};
      for (const u of r.units) statuses[u.status] = (statuses[u.status] ?? 0) + 1;
      results.push({
        file: f,
        ok: true,
        completeness: r.completeness,
        statuses,
        methods: [...new Set(r.units.map((u) => u.method))],
        chars: r.units.reduce((n, u) => n + u.text.length, 0),
        text: r.units.map((u) => u.text).join("\n").replace(/\s/g, "").slice(0, 20000),
        warnings: r.warnings,
        ms: Date.now() - t0,
      });
    } catch (e) {
      results.push({ file: f, ok: false, error: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 });
    }
  }
  paddle.stop();
  store.close();
  process.stdout.write(JSON.stringify({ network, paddle_available: paddle.available(), results }));
}

main().catch((e) => {
  process.stderr.write(String(e instanceof Error ? e.stack : e));
  process.exit(1);
});
