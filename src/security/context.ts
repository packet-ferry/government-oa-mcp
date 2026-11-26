export interface AccessContext {
  principalId: string;
  kind: "trusted-user" | "internal-model" | "external-agent";
  capabilities: string[];
}
export const localUser = (principalId: string): AccessContext => ({
  principalId,
  kind: "trusted-user",
  capabilities: ["internal:read", "draft:confirm", "release:approve"],
});
export const externalAgent: AccessContext = {
  principalId: "external",
  kind: "external-agent",
  capabilities: [],
};
