import { requireIsolatedIdentity } from "../security/isolation.js";
// Run as restricted OS identity: this entry never constructs App or opens state.sqlite.
import net from "node:net";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildAssistantServer } from "./assistant.js";
async function main() {
  await requireIsolatedIdentity();
  const socket = process.env.OA_ASSISTANT_SOCKET;
  if (!socket) throw new Error("OA_ASSISTANT_SOCKET required");
  const server = buildAssistantServer(
    (name, args) =>
      new Promise((resolve, reject) => {
        const c = net.createConnection(socket);
        let out = "";
        c.setTimeout(15000, () => c.destroy(new Error("timeout")));
        c.on("connect", () => c.write(JSON.stringify({ name, args }) + "\n"));
        c.on("data", (b) => {
          out += b.toString();
          if (out.length > 1024 * 1024) c.destroy(new Error("limit"));
        });
        c.on("error", reject);
        c.on("end", () => {
          try {
            const r = JSON.parse(out);
            r.error ? reject(new Error("denied")) : resolve(r.result);
          } catch {
            reject(new Error("invalid response"));
          }
        });
      }),
  );
  await server.connect(new StdioServerTransport());
}
main().catch(() => {
  process.stderr.write("Assistant connection unavailable.\n");
  process.exitCode = 1;
});
