import type { ModelProvider } from "@omega/core";
import { providerCredential } from "../connect/provider-credential.js";
import { ownServerHost } from "../connect/own-server-host.js";
import { vendorForBackend } from "../connect/vendor-metadata.js";
import { isNetworkError } from "./auth-error-hint.js";
import { isVendorBrownout } from "./durable-turn.js";
import { type EndedAccess, makerName } from "./ended-access.js";
import { chatProviderCatalogEntryForBackend } from "./provider-catalog.js";

/**
 * A server of the person's own: a proxy in ANTHROPIC_BASE_URL, or a provider that they added themselves. They chose who
 * reads their messages and who is paid, so when it does not answer, no other provider takes its place by itself.
 */

/** What `vendor` is called when its requests go to such a server: its host, or the name the person gave it. */
export function ownServerName(
  vendor: string,
  provider: ModelProvider | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const sent = providerCredential(provider);
  if (sent?.elsewhere !== undefined) return sent.elsewhere.host;
  const known = vendorForBackend(vendor);
  if (known === undefined)
    return vendor === "" || BUILT_IN.has(vendor) || chatProviderCatalogEntryForBackend(vendor)
      ? undefined
      : vendor;
  return ownServerHost(known, sent?.authMode === "oauth", env);
}

/** The names of a chat that no person added. */
const BUILT_IN: ReadonlySet<string> = new Set(["echo", "gateway"]);

/**
 * What a failed request says about `vendor`, or about the server `name` that is asked in its place: undefined when it did
 * answer and refused the request itself.
 */
export function noAnswerFrom(
  error: unknown,
  vendor: string,
  name: string | undefined,
): EndedAccess | undefined {
  const text = error instanceof Error ? error.message : String(error);
  if (!isVendorBrownout(error) && !isNetworkError(text)) return undefined;
  const status = /\bfailed: ([45]\d\d)\b/u.exec(text)?.[1];
  const what = status === "429" ? "takes no more requests right now" : "does not answer";
  return {
    vendor,
    why: "no answer",
    sentence: `${name === undefined ? makerName(vendor) : `Your server ${name}`} ${what}${status === undefined ? "" : ` (HTTP ${status})`}.`,
    short: `${name ?? makerName(vendor)} ${what}`,
  };
}
