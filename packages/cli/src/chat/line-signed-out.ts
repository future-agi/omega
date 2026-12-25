import type { ModelProvider } from "@omega/core";
import { providerCredential, type ProviderCredential } from "../connect/provider-credential.js";
import type { ConnectVendor } from "../connect/store.js";
import { vendorEnvApiKey } from "../connect/vendor-metadata.js";

/**
 * A line chat whose saved key or sign-in is removed while it runs, by `omega auth logout` in another window say. A person
 * at the terminal is asked, as in the full screen: another key or account may be paid for by somebody else. A script goes
 * on as it always did, and a line on stderr says who answers and what pays.
 */

/** The saved credential that `provider` sends, when it was removed; undefined while it is there, and for a variable. */
export async function removedCredential(
  provider: ModelProvider,
): Promise<ProviderCredential | undefined> {
  const used = providerCredential(provider);
  if (used === undefined || used.source === "env") return undefined;
  // A store that cannot be read right now does not count as a removal.
  return (await used.held().catch(() => true)) ? undefined : used;
}

const named = ({ vendor, authMode }: ProviderCredential): string =>
  `saved ${vendor} ${vendor === "gateway" ? "login" : authMode === "oauth" ? "sign-in" : "key"}`;

/** What a person is told in place of an answer. */
export function signedOutStop(removed: ProviderCredential): string {
  return [
    "",
    `  The ${named(removed)} this chat used was removed, so your message was not sent.`,
    `  Fix: run \`omega login ${removed.vendor}\` in another terminal and send it again, or choose another model with /model <provider>/<model>.`,
    "",
    "",
  ].join("\n");
}

/** The line for a script: `provider` answers from here on, and `vendor` is its name. */
export function signedOutGoesOn(
  removed: ProviderCredential,
  provider: ModelProvider,
  vendor: string,
  env: NodeJS.ProcessEnv,
): string {
  const now = providerCredential(provider);
  const start = `omega: the ${named(removed)} was removed.`;
  if (now === removed) return `${start} This run goes on with it until it ends.`;
  const variable =
    now?.source === "env" ? vendorEnvApiKey(now.vendor as ConnectVendor, env)?.envVar : undefined;
  const key = variable !== undefined ? `the key in ${variable}` : now && `your ${named(now)}`;
  return `${start} ${vendor} answers now${key === undefined ? "" : ` and is paid with ${key}`}.`;
}
