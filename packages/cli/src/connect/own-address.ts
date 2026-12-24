import type { ConnectVendor } from "./store.js";
import { anthropicBaseUrlFromEnv, VENDOR_PROFILES } from "./vendor-metadata.js";

/**
 * Whether the requests go to an address of the person's own (a proxy, a local server) and not to the vendor. Such a server has
 * its own list of models, words its refusals its own way and may not speak the Responses API that a new default needs.
 */
export function usesOwnAddress(vendor: ConnectVendor, env: NodeJS.ProcessEnv): boolean {
  const { kind } = VENDOR_PROFILES[vendor];
  const address =
    kind === "openai-responses"
      ? env.OPENAI_BASE_URL?.trim()
      : kind === "anthropic"
        ? anthropicBaseUrlFromEnv(env)
        : undefined;
  return address !== undefined && address !== "" && !isVendorAddress(address);
}

/** Whether `address` is OpenAI's, Anthropic's or the Future AGI gateway's own. */
export function isVendorAddress(address: string): boolean {
  const host = URL.canParse(address) ? new URL(address).hostname : "";
  return /^(?:[a-z]+\.)?api\.openai\.com$|^api\.anthropic\.com$|(?:^|\.)futureagi\.com$/iu.test(
    host,
  );
}
