// 子进程：以独立服务进程身份读取一件公文，或持有浏览器租约一段时间（用于跨进程测试）。
import { readFileSync } from "node:fs";
import { App } from "../../src/app.js";
import type { Config } from "../../src/core/config.js";

const [configPath, mode, arg] = process.argv.slice(2);
const config = JSON.parse(readFileSync(configPath!, "utf8")) as Config;
const app = new App({ config });

async function main() {
  if (mode === "read") {
    const r = await app.readDocument({ request_id: arg! });
    process.stdout.write(JSON.stringify({ request_id: r.request_id, sender: r.fields["sender"]?.value ?? null, pid: process.pid }) + "\n");
  } else if (mode === "hold") {
    await app.lease.run("hold", async () => {
      process.stdout.write("held\n");
      await new Promise((r) => setTimeout(r, Number(arg)));
    });
  }
  await app.close();
}

main().catch((e) => {
  process.stdout.write(JSON.stringify({ error: e.code ?? e.message }) + "\n");
  process.exit(1);
});
