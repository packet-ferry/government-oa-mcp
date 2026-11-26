import { GoogleAuth } from "./google-auth.js";
import { OaError } from "../core/errors.js";
export interface Snapshot {
  documentId: string;
  tabId: string;
  revision: string;
  text: string;
  endIndex: number;
  title: string;
}
export interface DocsDriver {
  getSnapshot(id: string): Promise<Snapshot>;
  appendBlock(s: Snapshot, text: string): Promise<void>;
}
export class GoogleDocs implements DocsDriver {
  constructor(private auth: GoogleAuth) {}
  async getSnapshot(id: string): Promise<Snapshot> {
    const d = await this.auth.request(
      `https://docs.googleapis.com/v1/documents/${encodeURIComponent(id)}?includeTabsContent=true`,
    );
    const tabs = d.tabs as {
      tabProperties: { tabId: string };
      documentTab?: { body?: { content?: unknown[] } };
      childTabs?: unknown[];
    }[];
    if (!tabs || tabs.length !== 1 || tabs[0]?.childTabs?.length)
      throw new OaError("SYNC_UNCERTAIN", "目标文档不是单个托管 tab");
    const tab = tabs[0]!,
      content = tab.documentTab?.body?.content ?? [];
    let text = "",
      endIndex = 1;
    for (const x of content) {
      const e = x as {
        endIndex?: number;
        paragraph?: { elements?: { textRun?: { content?: string } }[] };
        table?: unknown;
      };
      if (e.table)
        throw new OaError("SYNC_UNCERTAIN", "托管文档出现非文本内容");
      endIndex = Math.max(endIndex, e.endIndex ?? 1);
      for (const t of e.paragraph?.elements ?? [])
        text += t.textRun?.content ?? "";
    }
    return {
      documentId: id,
      tabId: tab.tabProperties.tabId,
      revision: String(d.revisionId),
      text,
      endIndex,
      title: String(d.title ?? ""),
    };
  }
  async appendBlock(s: Snapshot, text: string) {
    await this.auth.request(
      `https://docs.googleapis.com/v1/documents/${encodeURIComponent(s.documentId)}:batchUpdate`,
      {
        method: "POST",
        body: JSON.stringify({
          writeControl: { requiredRevisionId: s.revision },
          requests: [
            {
              insertText: {
                location: { index: s.endIndex - 1, tabId: s.tabId },
                text,
              },
            },
          ],
        }),
      },
    );
  }
}
