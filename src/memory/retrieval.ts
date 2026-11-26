import type { App } from "../app.js";
import type { AccessContext } from "../security/context.js";
import { ContentStore } from "../content/store.js";
import { PublishStore } from "../cloud/publish-store.js";
export function searchHistory(app: App, query: string, ctx: AccessContext) {
  const local = app.content.search(query, ctx);
  const policy = app.publish?.search(query) ?? [];
  const legacy =
    ctx.kind !== "external-agent" && ctx.capabilities.includes("internal:read")
      ? app.memory.search(query, { include_inactive: true, limit: 8 })
      : [];
  return { local, legacy, cloud_policies: policy, cloud_offline: !app.publish };
}
