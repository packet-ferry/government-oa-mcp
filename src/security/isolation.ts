import { access } from "node:fs/promises";
import { constants } from "node:fs";
/** Runtime startup check under a restricted OS identity. It does not create users or alter permissions. */
export async function requireIsolatedIdentity(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const privateDir = env.OA_PRIVATE_DIR;
  const credentials = env.OA_MODEL_CREDENTIALS;
  if (!privateDir || !credentials)
    throw new Error("Isolation verification paths required");
  for (const resource of [privateDir, credentials]) {
    try {
      await access(resource, constants.R_OK);
    } catch (e) {
      // A missing file is not evidence of successful OS isolation.
      if (
        (e as NodeJS.ErrnoException).code === "EACCES" ||
        (e as NodeJS.ErrnoException).code === "EPERM"
      )
        continue;
      throw new Error(
        "Isolation verification resource missing or unverifiable",
      );
    }
    throw new Error("Restricted identity can read protected resources");
  }
}
