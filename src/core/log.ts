// 日志只写 stderr 与数据目录日志文件；stdout 保留给 MCP 协议。
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { redactText } from "./errors.js";

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let logDir: string | undefined;
let minLevel: Level = "info";
let secureMode = false;

export function configureLog(dir: string | undefined, level: Level = "info", secure = false): void {
  secureMode = secure;
  logDir = dir;
  minLevel = level;
  if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function write(level: Level, msg: string, fields?: Record<string, unknown>): void {
  if (ORDER[level] < ORDER[minLevel]) return;
  const line = JSON.stringify({ t: new Date().toISOString(), level, pid: process.pid, msg: redactText(msg), ...sanitize(fields) });
  process.stderr.write(line + "\n");
  if (logDir) {
    try {
      appendFileSync(path.join(logDir, `${new Date().toISOString().slice(0, 10)}.log`), line + "\n", { mode: 0o600 });
    } catch {
      // 日志失败不影响主流程
    }
  }
}

const SENSITIVE_KEYS = /cookie|authorization|password|passwd|token|secret|url|opinion|text|content/i;

function sanitize(fields?: Record<string, unknown>): Record<string, unknown> {
  if (!fields) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if(secureMode && !/^(code|status|generation|.*_count|.*_ms|.*_sha256|.*_len)$/.test(key)) {out[key]="<private>"; continue;}
    if (SENSITIVE_KEYS.test(key) && !/_id$|_sha256$|_len$|_count$/.test(key)) {
      out[key] = typeof value === "string" ? `<redacted len=${value.length}>` : "<redacted>";
    } else if (typeof value === "string") {
      out[key] = redactText(value).slice(0, 300);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export const log = {
  debug: (m: string, f?: Record<string, unknown>) => write("debug", m, f),
  info: (m: string, f?: Record<string, unknown>) => write("info", m, f),
  warn: (m: string, f?: Record<string, unknown>) => write("warn", m, f),
  error: (m: string, f?: Record<string, unknown>) => write("error", m, f),
};
