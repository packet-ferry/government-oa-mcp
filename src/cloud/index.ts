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
  const postBridge = async (route: string, body: Record<string, unknown>) => {
    const port = process.env.NOTEBOOKLM_BRIDGE_PORT || "5056";
    const token = process.env.NOTEBOOKLM_BRIDGE_TOKEN || "";
    const url = `http://127.0.0.1:${port}${route}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20_000);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!res.ok) return null;
      return (await res.json().catch(() => null)) as Record<string, unknown> | null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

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
        const title = `${ev.collection}—第 ${ev.seq} 卷`;
        process.stdout.write(
          `[cloud] 已创建新分卷：${title}（${ev.url}），正在自动挂入 NotebookLM...\n`,
        );
        void postBridge("/sources/attach-drive", {
          drive_document_id: ev.documentId,
          title,
          collection: ev.collection,
        }).then((data) => {
          if (data?.ok) {
            process.stdout.write(
              `[cloud] 已自动挂入 NotebookLM：${title}（notebook=${String(data.notebook_id ?? "")}, source=${String(data.source_id ?? "")}）\n`,
            );
          }
        });
      },
      async (ev) => {
        const data = await postBridge("/sources/refresh-by-drive", {
          drive_document_id: ev.documentId,
        });
        const matched = Number(data?.matched ?? 0);
        if (matched > 0) {
          process.stdout.write(
            `[cloud] 已自动触发 NotebookLM 刷新分卷 ${ev.collection}—第 ${ev.seq} 卷（doc=${ev.documentId}，命中 ${matched} 个来源）\n`,
          );
          return;
        }
        // 漏挂自愈：若该分卷尚未挂入 NotebookLM，自动补挂
        const title = `${ev.collection}—第 ${ev.seq} 卷`;
        const attached = await postBridge("/sources/attach-drive", {
          drive_document_id: ev.documentId,
          title,
          collection: ev.collection,
        });
        if (attached?.ok) {
          process.stdout.write(
            `[cloud] 检测到分卷尚未挂载，已自动补挂到 NotebookLM：${title}（notebook=${String(attached.notebook_id ?? "")}）\n`,
          );
        }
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
