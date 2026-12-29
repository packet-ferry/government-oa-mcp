import { requireIsolatedIdentity } from "../security/isolation.js";
// Separate process: only a cloud-specific config file and the publish directory are loaded.
import { readFileSync } from "node:fs";
import { z } from "zod";
import { PublishStore } from "./publish-store.js";
import { GoogleAuth } from "./google-auth.js";
import { GoogleDocs } from "./google-docs.js";
import { GoogleDrive } from "./google-drive.js";
import { CloudSync } from "./sync.js";
import { refreshPolicies } from "./policy-mirror.js";
const Schema = z
  .object({
    publish_dir: z.string().min(1),
    credentials_path: z.string().min(1),
    folder_id: z.string().default(""),
    max_utf16_units: z.number().int().min(1000).max(450000).default(450000),
    chunk_units: z.number().int().min(1000).max(50000).default(50000),
    policy_document_ids: z.array(z.string()).default([]),
  })
  .strict();
async function main() {
  await requireIsolatedIdentity();
  const file = process.env.OA_CLOUD_CONFIG;
  if (!file)
    throw new Error("OA_CLOUD_CONFIG must name the separate cloud config");
  const c = Schema.parse(JSON.parse(readFileSync(file, "utf8")));
  const store = new PublishStore(c.publish_dir),
    auth = new GoogleAuth(c.credentials_path),
    docs = new GoogleDocs(auth),
    sync = new CloudSync(
      store,
      docs,
      new GoogleDrive(auth, c.folder_id),
      c.max_utf16_units,
      c.chunk_units,
      (ev) => {
        process.stdout.write(
          `[cloud] 已创建新分卷：${ev.collection}—第 ${ev.seq} 卷，请挂入 NotebookLM：${ev.url}\n`,
        );
      },
    );
  let stopped = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => {
      stopped = true;
    });
  let nextMirror = 0;
  try {
    while (!stopped) {
      await sync.tick();
      if (Date.now() > nextMirror) {
        await refreshPolicies(store, docs, c.policy_document_ids).catch(
          () => undefined,
        );
        nextMirror = Date.now() + 3600000;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  } finally {
    store.close();
  }
}
main().catch(() => {
  process.stderr.write(
    "Cloud worker failed; check separate config and OAuth credentials.\n",
  );
  process.exitCode = 1;
});
