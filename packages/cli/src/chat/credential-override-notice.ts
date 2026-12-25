import type { ProviderCredential } from "../connect/provider-credential.js";
import { inspectFastAuthStatus } from "../startup-fast-path.js";

/**
 * The note `omega auth status` prints when an environment variable or a key file is used instead of the saved
 * default account. It names the variable or the file, never any part of a key. Undefined when the route runs on
 * the saved account, needs no key, or nothing is saved.
 */
export function credentialOverrideNotice(
  credential: Pick<ProviderCredential, "vendor" | "source"> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (credential === undefined || credential.source === "store") return undefined;
  const entry = inspectFastAuthStatus(env).vendors.find(
    ({ vendor }) => vendor === credential.vendor,
  );
  return entry?.source === credential.source ? entry.overrideNote : undefined;
}
