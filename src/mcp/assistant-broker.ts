import net from "node:net";
import { chmod, lstat, unlink } from "node:fs/promises";
import path from "node:path";
import type { App } from "../app.js";
import { externalAgent, localUser } from "../security/context.js";
import { digest } from "../content/store.js";
import { z } from "zod";
import { OaError } from "../core/errors.js";
export async function dispatchAssistant(
  app: App,
  name: string,
  args: Record<string, unknown>,
) {
  if (name === "search_history")
    return {
      results: app.content.search(String(args.query ?? ""), externalAgent),
      policies: app.publish?.search(String(args.query ?? "")) ?? [],
    };
  if (name === "process_audio_inbox")
    return { job_id: app.audio.enqueueInbox(String(args.inbox_id)) };
  if (name === "get_processing_job")
    return app.jobs.status(String(args.job_id));
  if (name === "list_cloud_volumes")
    return { volumes: app.publish?.volumes() ?? [] };
  if (name === "list_overdue_tasks")
    return {
      tasks: app.store.db
        .prepare(
          "SELECT t.task_id,t.item,t.deadline FROM tasks t JOIN content_sources s USING(source_id) WHERE s.data_class='public' AND t.status IN ('open','doing') AND t.deadline < date('now','+8 hours') LIMIT 100",
        )
        .all(),
    };
  if (name === "get_cloud_sync_status")
    return (
      app.publish?.db
        .prepare(
          "SELECT job_id,status,error_code FROM sync_jobs WHERE job_id=?",
        )
        .get(String(args.job_id)) ?? null
    );
  if (name === "enqueue_cloud_sync") {
    if (!app.publish) throw new Error();
    return app.publish.enqueue(
      String(args.release_id),
      app.config.cloud.collection,
    );
  }
  if (name === "generate_document_draft") {
    args = z
      .object({
        template_id: z.enum(["notice", "request", "minutes"]),
        source_refs: z.array(z.string().min(1).max(100)).min(1).max(20),
        instructions: z.string().max(2000).optional(),
      })
      .parse(args);
    const refs = args.source_refs;
    if (
      !Array.isArray(refs) ||
      refs.length < 1 ||
      refs.length > 20 ||
      !["notice", "request", "minutes"].includes(String(args.template_id))
    )
      throw new Error();
    const input = {
      template_id: String(args.template_id),
      source_refs: refs.map(String),
      instructions: String(args.instructions ?? "").slice(0, 2000),
    };
    return {
      job_id: app.jobs.enqueue(
        "draft",
        `draft:${digest(JSON.stringify(input))}`,
        input,
      ),
    };
  }
  if (name === "prepare_cloud_release") {
    // No content returns to caller. A trusted user must supply/review the release payload.
    return {
      job_id: app.jobs.enqueue(
        "release-review-request",
        `release-request:${String(args.source_ref)}`,
        { versionId: String(args.source_ref) },
      ),
    };
  }
  throw new OaError("POLICY_DENIED", "未知调度能力");
}
export async function startAssistantBroker(app: App, socket: string) {
  if (!path.isAbsolute(socket))
    throw new Error("Absolute broker socket required");
  // Never remove an existing socket: it may belong to a live process.
  const server = net.createServer((client) => {
    let input = "";
    client.setTimeout(10000, () => client.destroy());
    client.on("data", (chunk) => {
      input += chunk.toString();
      if (input.length > 32768) {
        client.destroy();
        return;
      }
      if (!input.includes("\n")) return;
      client.pause();
      void (async () => {
        try {
          const r = JSON.parse(input.slice(0, input.indexOf("\n")));
          const result = await dispatchAssistant(
            app,
            String(r.name),
            r.args ?? {},
          );
          client.end(JSON.stringify({ result }) + "\n");
        } catch {
          client.end(JSON.stringify({ error: "POLICY_DENIED" }) + "\n");
        }
      })();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => {
      server.off("error", reject);
      resolve();
    });
  });
  await chmod(
    socket,
    process.env.OA_ASSISTANT_SOCKET_ACCESS === "group" ? 0o660 : 0o600,
  );
  return {
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await unlink(socket).catch(() => undefined);
    },
  };
}
