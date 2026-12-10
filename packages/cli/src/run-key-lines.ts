import { chatProviderCatalogEntryForBackend, chatProviderVendor } from "./chat/provider-catalog.js";
import { defaultModelForVendor, VENDOR_PROFILES } from "./connect/backend.js";
import { canonicalizeModelAlias } from "./connect/model-aliases.js";
import { omegaDocsUrl } from "./docs-urls.js";

/** The page section for a call that sent no key. */
export const NO_KEY_DOCS = omegaDocsUrl("help/troubleshooting/models-and-keys#no-api-key");

/**
 * The sentence after a refused key that names the check: "Check it: `omega provider check <vendor>/<model> --live`."
 * The model is the one the run used: `--model`, else the vendor's OMEGA_<VENDOR>_MODEL, else its default. Undefined for a
 * backend that is not a chat vendor.
 */
export function providerCheckSentence(backend: string | undefined, model: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const vendor = chatProviderVendor(backend);
  if (vendor === undefined) return undefined;
  const fromEnv = env[VENDOR_PROFILES[vendor].modelEnv]?.trim() || undefined;
  const used = canonicalizeModelAlias(vendor, model ?? fromEnv ?? defaultModelForVendor(vendor));
  return `Check it: \`omega provider check ${vendor}/${used} --live\`.`;
}

/**
 * The line `omega run --backend <vendor>` prints when the resolution message is the no-credential refusal for a vendor with a
 * known key variable: core's missing-key wording. Undefined for every other refusal.
 */
export function noKeySentence(backend: string | undefined, message: string): string | undefined {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry === undefined || entry.credential !== "omega-connect" || entry.keyless === true || entry.apiKeyEnv === undefined) return undefined;
  if (!message.toLowerCase().startsWith(`no ${entry.backend.toLowerCase()} credential found`)) return undefined;
  return `No API key for ${entry.backend}. Set ${entry.apiKeyEnv} and run again. See ${NO_KEY_DOCS}.`;
}
