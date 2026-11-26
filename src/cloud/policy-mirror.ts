import { PublishStore } from "./publish-store.js";
import type { DocsDriver } from "./google-docs.js";
import { splitUtf16 } from "./sync.js";
export async function refreshPolicies(
  store: PublishStore,
  docs: DocsDriver,
  ids: string[],
) {
  for (const id of ids) {
    const s = await docs.getSnapshot(id);
    store.tx(() => {
      store.db
        .prepare("INSERT OR REPLACE INTO policy_documents VALUES(?,?,?,?)")
        .run(id, s.title, s.revision, Date.now());
      store.db.prepare("DELETE FROM policy_chunks WHERE document_id=?").run(id);
      for (const p of splitUtf16(s.text, 2000))
        store.db
          .prepare("INSERT INTO policy_chunks(document_id,text) VALUES(?,?)")
          .run(id, p);
    });
  }
}
