export const RELEASE_COLLECTIONS = [
  "政策与办事依据",
  "OA 公文与办理记录",
  "会议与录音记录",
] as const;

export type ReleaseCollection = (typeof RELEASE_COLLECTIONS)[number];

export function defaultReleaseCollection(kind: string, isPolicy = false): ReleaseCollection {
  if (kind === "audio" || kind === "feishu-minutes" || kind === "meeting")
    return "会议与录音记录";
  if (isPolicy || kind === "policy") return "政策与办事依据";
  return "OA 公文与办理记录";
}
