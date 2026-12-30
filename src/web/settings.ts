// 网页设置：可编辑模型、处理背景（职责/分管单位/拟办风格）、手写识别等；写回配置文件并即时生效。
// 不可在网页修改：访问白名单、允许来源、OA/CDP 地址、数据目录（防止越权与误配置，只读显示）。
// API Key 存数据目录 secrets/llm-keys.json（0600），网页只显示“已设置/未设置”，从不回显。
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { App } from "../app.js";
import { createLlm, readSecret } from "../agent/llm.js";
import { AntigravityReviewer } from "../agent/antigravity.js";
import { configPath, writeConfigPatch } from "../core/config.js";
import { OaError } from "../core/errors.js";
import type { Workbench } from "./workbench.js";

const ENV_NAME = /^[A-Z][A-Z0-9_]{2,40}$/;

export const SettingsPatchSchema = z
  .object({
    llm: z
      .object({
        provider: z.enum(["anthropic", "openai-compatible", "claude-code", "antigravity"]),
        model: z.string().max(100),
        base_url: z.string().url().max(300).or(z.literal("")),
        api_key_env: z.string().regex(ENV_NAME),
        max_tokens: z.number().int().min(1024).max(65536),
        reasoning_effort: z.enum(["low", "medium", "high"]),
        max_steps: z.number().int().min(3).max(40),
        tool_result_chars: z.number().int().min(2000).max(40000),
        total_chars: z.number().int().min(10000).max(300000),
        claude_code: z
          .object({
            cli_path: z.string().min(1).max(300),
            model: z.string().max(100),
            timeout_ms: z.number().int().min(60_000).max(1_800_000),
            use_subscription: z.boolean(),
          })
          .partial(),
        antigravity: z
          .object({
            cli_path: z.string().min(1).max(300),
            model: z.string().max(100),
            timeout_ms: z.number().int().min(60_000).max(1_800_000),
          })
          .partial(),
      })
      .partial(),
    context: z
      .object({
        role: z.string().min(1).max(100),
        supervised_units: z.array(z.string().min(1).max(30)).min(1).max(20),
        domains: z.array(z.string().min(1).max(40)).min(1).max(30),
        style_rules: z.array(z.string().min(1).max(300)).max(30),
        default_opinion_when_no_task: z.string().min(1).max(100),
      })
      .partial(),
    ocr: z.object({ paddle: z.object({ enabled: z.boolean(), max_pages_per_attachment: z.number().int().min(0).max(200) }).partial() }).partial(),
    notebook: z.object({
      enabled: z.boolean(),
      provider: z.enum(["open-notebook", "notebooklm"]),
      base_url: z.string().url().max(300),
      ui_url: z.string().url().max(300).or(z.literal("")),
      password_env: z.string().regex(ENV_NAME).or(z.literal("")),
      auto_sync_cards: z.boolean(),
      default_notebooks: z.object({
        policy: z.string().min(1).max(60),
        oa: z.string().min(1).max(60),
      }).partial(),
    }).partial(),
  })
  .partial()
  .strict();

export class Settings {
  constructor(
    private readonly app: App,
    private readonly wb: Workbench,
  ) {}

  private secretsFile(): string {
    return path.join(this.app.config.data_dir, "secrets", "llm-keys.json");
  }

  private savedKeyNames(): string[] {
    try {
      const raw = JSON.parse(readFileSync(this.secretsFile(), "utf8")) as Record<string, unknown>;
      return Object.entries(raw)
        .filter(([k, v]) => ENV_NAME.test(k) && typeof v === "string" && v.length > 0)
        .map(([k]) => k);
    } catch {
      return [];
    }
  }

  view(): Record<string, unknown> {
    const c = this.app.config;
    const envs = [...new Set([c.llm.api_key_env, "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "DASHSCOPE_API_KEY", "OPENAI_API_KEY", ...this.savedKeyNames()])].filter((e) => ENV_NAME.test(e));
    return {
      llm: { ...c.llm, base_url: c.llm.base_url ?? "" },
      keys: Object.fromEntries(envs.map((e) => [e, process.env[e] ? "env" : readSecret(e) ? "saved" : "none"])),
      context: c.context,
      ocr: { paddle: { enabled: c.ocr.paddle.enabled, max_pages_per_attachment: c.ocr.paddle.max_pages_per_attachment, available: this.app.paddle.available() } },
      readonly: { allowed_logins: c.web.allowed_logins, allowed_origins: c.web.allowed_origins, oa_base_url: c.oa.base_url, cdp_endpoint: c.cdp.endpoint, data_dir: c.data_dir, config_file: configPath() },
      system: {
        security: {
          enabled: c.security.enabled,
          processing_mode: c.security.processing_mode,
          trusted_devices_count: c.security.trusted_device_ids.length,
          public_sources_count: c.security.public_sources.length,
        },
        internal_llm: {
          configured: Boolean(c.internal_llm.base_url && c.internal_llm.model),
          base_url: c.internal_llm.base_url,
          model: c.internal_llm.model,
        },
        audio: {
          enabled: c.audio.enabled,
          inboxes: Object.keys(c.audio.inboxes),
          ffprobe_exists: existsSync(c.audio.ffprobe),
        },
        asr: {
          python_configured: Boolean(c.asr.python),
          python_exists: Boolean(c.asr.python && existsSync(c.asr.python)),
          models_exists: Boolean(c.asr.models_dir && existsSync(c.asr.models_dir)),
        },
        cloud: {
          enabled: c.cloud.enabled,
          collection: c.cloud.collection,
        },
        notebook: {
          enabled: c.notebook.enabled,
          provider: c.notebook.provider,
          base_url: c.notebook.base_url,
          ui_url: c.notebook.ui_url,
          password_env: c.notebook.password_env,
          default_notebooks: c.notebook.default_notebooks,
        },
        scheduler: { enabled: c.scheduler.enabled },
        reminders: {
          enabled: c.reminders.enabled,
          daily_at: c.reminders.daily_at,
          advance_days: c.reminders.advance_days,
          meeting_minutes: c.reminders.meeting_minutes,
        },
        push: { enabled: c.push.enabled, daily_at: c.push.daily_at },
        backup: { keep: c.backup.keep },
      },
      status: { claude_cli_exists: existsSync(c.llm.claude_code.cli_path), agy_cli_exists: existsSync(c.llm.antigravity.cli_path), reviewer: this.wb.reviewerLabel() },
    };
  }

  /** 校验 → 写回配置文件 → 更新内存配置 → 重建批阅智能体。批阅进行中不允许切换模型。 */
  update(patch: unknown, user: string): Record<string, unknown> {
    const parsed = SettingsPatchSchema.safeParse(patch);
    if (!parsed.success) throw new OaError("INVALID_ARGUMENT", `设置格式不正确：${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("；")}`);
    const p = parsed.data;
    if (p.llm && this.wb.runningBatch()) throw new OaError("LOCK_BUSY", "批阅进行中，不能修改模型设置");
    const filePatch: Record<string, unknown> = {};
    if (p.llm) {
      const { base_url, ...rest } = p.llm;
      filePatch["llm"] = { ...rest, ...(base_url !== undefined ? { base_url: base_url || undefined } : {}) };
    }
    if (p.context) filePatch["context"] = p.context;
    if (p.ocr) filePatch["ocr"] = p.ocr;
    if (p.notebook) filePatch["notebook"] = p.notebook;
    writeConfigPatch(filePatch);
    // 即时生效（与文件一致）
    const c = this.app.config;
    if (p.llm) {
      const { claude_code, antigravity, base_url, ...rest } = p.llm;
      Object.assign(c.llm, rest);
      if (antigravity) Object.assign(c.llm.antigravity, antigravity);
      if (base_url !== undefined) {
        if (base_url) c.llm.base_url = base_url;
        else delete c.llm.base_url;
      }
      if (claude_code) Object.assign(c.llm.claude_code, claude_code);
      this.wb.resetReviewer();
    }
    if (p.context) Object.assign(c.context, p.context);
    if (p.ocr?.paddle) Object.assign(c.ocr.paddle, p.ocr.paddle);
    if (p.notebook) {
      const { default_notebooks, ...restNb } = p.notebook;
      Object.assign(c.notebook, restNb);
      if (default_notebooks) Object.assign(c.notebook.default_notebooks, default_notebooks);
      this.app.notebook.resetProvider();
    }
    this.app.store.audit("web_settings_update", { user, sections: Object.keys(filePatch) });
    return this.view();
  }

  /** 保存或清除某个 API Key（只写入 0600 文件，不回显）。 */
  setKey(envName: string, key: string, user: string): Record<string, unknown> {
    if (!ENV_NAME.test(envName)) throw new OaError("INVALID_ARGUMENT", "Key 名称格式不正确（大写字母、数字、下划线）");
    if (key.length > 400 || /\s/.test(key)) throw new OaError("INVALID_ARGUMENT", "Key 格式不正确");
    const file = this.secretsFile();
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    let d: Record<string, string> = {};
    try {
      d = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
    } catch {
      /* 新文件 */
    }
    if (key) d[envName] = key;
    else delete d[envName];
    writeFileSync(file, JSON.stringify(d), { mode: 0o600 });
    this.wb.resetReviewer();
    this.app.store.audit("web_key_update", { user, env: envName, action: key ? "set" : "clear" });
    return this.view();
  }

  /** 用很短的请求测试当前模型配置是否可用。 */
  async test(): Promise<{ ok: boolean; ms: number; message: string }> {
    const t0 = Date.now();
    const c = this.app.config.llm;
    try {
      if (c.provider === "antigravity") {
        if (!existsSync(c.antigravity.cli_path)) return { ok: false, ms: 0, message: `找不到 Antigravity CLI：${c.antigravity.cli_path}` };
        const r = await new AntigravityReviewer(this.app).runScoped({ OA_MCP_KB_SCOPE: "1" }, [], "只回复两个字：正常", "你是测试助手。", { type: "object", properties: { reply: { type: "string" } }, required: ["reply"] });
        const reply = String(((r.structured_output ?? {}) as { reply?: unknown }).reply ?? r.result ?? "");
        return r.is_error ? { ok: false, ms: Date.now() - t0, message: `Antigravity 返回错误：${String(r.result).slice(0, 160)}` } : { ok: true, ms: Date.now() - t0, message: `Antigravity 可用（实验，Google 账号额度），回复：${reply.slice(0, 40)}` };
      }
      if (c.provider === "claude-code") {
        const cc = c.claude_code;
        if (!existsSync(cc.cli_path)) return { ok: false, ms: 0, message: `找不到 Claude Code：${cc.cli_path}` };
        const env: NodeJS.ProcessEnv = { ...process.env };
        if (cc.use_subscription) for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete env[k];
        const dir = path.join(this.app.config.data_dir, "agent-tmp");
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const out = await new Promise<string>((resolve, reject) => {
          const ch = spawn(cc.cli_path, ["-p", "只回复两个字：正常", "--output-format", "json", "--tools", "", "--no-session-persistence", "--setting-sources", "", "--permission-mode", "dontAsk", ...(cc.model ? ["--model", cc.model] : [])], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
          let o = "";
          let e = "";
          ch.stdout.on("data", (d: Buffer) => (o += d.toString()));
          ch.stderr.on("data", (d: Buffer) => (e += d.toString()));
          const timer = setTimeout(() => ch.kill("SIGTERM"), 90_000);
          ch.on("close", () => {
            clearTimeout(timer);
            o.trim() ? resolve(o) : reject(new Error(e.slice(-200) || "无输出"));
          });
          ch.on("error", reject);
        });
        const r = JSON.parse(out.trim().split("\n").pop() ?? "{}") as { is_error?: boolean; result?: string };
        return r.is_error ? { ok: false, ms: Date.now() - t0, message: `Claude Code 返回错误：${String(r.result).slice(0, 160)}` } : { ok: true, ms: Date.now() - t0, message: `Claude Code 可用（订阅），回复：${String(r.result).slice(0, 40)}` };
      }
      const llm = createLlm(c);
      const r = await llm.chat({ system: "你是测试助手。", messages: [{ role: "user", content: "只回复两个字：正常" }], tools: [], maxTokens: 20 });
      return { ok: true, ms: Date.now() - t0, message: `${llm.label} 可用，回复：${r.text.slice(0, 40)}` };
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, message: e instanceof Error ? e.message.slice(0, 200) : String(e) };
    }
  }
}
