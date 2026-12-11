import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfig, loadConfig } from "../../src/core/config.js";
import { Helper } from "../../src/core/helper.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Linux 与容器化配置兼容", () => {
  it("支持 submission.confirm_method=trusted-web 与 OA_MCP_WEB_HOST", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oa-cfg-"));
    dirs.push(dir);
    const cfgPath = path.join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        data_dir: path.join(dir, "data"),
        submission: { confirm_method: "trusted-web" },
      }),
    );
    const cfg = loadConfig({ OA_MCP_CONFIG: cfgPath, OA_MCP_WEB_HOST: "0.0.0.0" });
    expect(cfg.submission.confirm_method).toBe("trusted-web");
    expect(cfg.web.host).toBe("0.0.0.0");
  });

  it("默认 web.host 为 127.0.0.1", () => {
    expect(defaultConfig().web.host).toBe("127.0.0.1");
  });

  it("Helper.setOcrFallback 可正常注册", () => {
    const h = new Helper("/nonexistent/oa-helper", ["zh-Hans"], true);
    h.setOcrFallback(async () => []);
    expect(typeof h.available()).toBe("boolean");
  });
});
