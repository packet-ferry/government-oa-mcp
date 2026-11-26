import type { DataClass } from "../content/types.js";
import type { AccessContext } from "./context.js";
import { OaError } from "../core/errors.js";
export function inheritClass(classes: DataClass[]): DataClass {
  if (classes.includes("restricted")) return "restricted";
  if (classes.includes("unknown") || !classes.length) return "unknown";
  return classes.includes("internal") ? "internal" : "public";
}
export function authorizeRead(
  ctx: AccessContext,
  resource: { data_class: DataClass },
): void {
  if (
    resource.data_class !== "public" &&
    (ctx.kind === "external-agent" ||
      !ctx.capabilities.includes("internal:read"))
  )
    throw new OaError("POLICY_DENIED", "该内容只允许可信客户端读取");
}
export function authorizeEgress(
  dataClass: DataClass,
  destination: "internal-model" | "cloud" | "apns",
): void {
  if (dataClass !== "public" && destination !== "internal-model")
    throw new OaError("POLICY_DENIED", "内部资料禁止发送到外部服务");
}
