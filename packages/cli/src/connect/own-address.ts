import type { ConnectVendor } from "./store.js";
import { anthropicBaseUrlFromEnv, VENDOR_PROFILES } from "./vendor-metadata.js";

/**
 * Whether the requests go to an address of the person's own (a proxy, a local server) and not to the vendor. Such a server has
 * its own list of models, words its refusals its own way and may not speak the Responses API that a new default needs.
 */
export function usesOwnAddress(vendor: ConnectVendor, env: NodeJS.ProcessEnv): boolean {
  const address = addressFor(vendor, env);
  return address !== undefined && address !== "" && !isVendorAddress(address);
}

/** Whether the vendor gets the requests, and so bills them: not a server of the person's own, and not the Future AGI gateway. */
export function vendorBillsRequests(vendor: ConnectVendor, env: NodeJS.ProcessEnv): boolean {
  const address = addressFor(vendor, env);
  return (
    address === undefined ||
    address === "" ||
    (isVendorAddress(address) && !GATEWAY.test(hostOf(address)))
  );
}

/**
 * Whether the server that gets the requests has model names of its own, so that the vendor's public list can suggest a name but
 * never refuse one: any address but the vendor's, and LM Studio, which runs on the person's own machine.
 */
export function hasOwnModelNames(vendor: ConnectVendor, env: NodeJS.ProcessEnv): boolean {
  return vendor === "lmstudio" || !vendorBillsRequests(vendor, env);
}

function addressFor(vendor: ConnectVendor, env: NodeJS.ProcessEnv): string | undefined {
  const { kind } = VENDOR_PROFILES[vendor];
  return kind === "openai-responses"
    ? env.OPENAI_BASE_URL?.trim()
    : kind === "anthropic"
      ? anthropicBaseUrlFromEnv(env)
      : undefined;
}

const hostOf = (address: string): string =>
  URL.canParse(address) ? new URL(address).hostname : "";
const GATEWAY = /(?:^|\.)futureagi\.com$/iu;

/** Whether `address` is the Future AGI gateway's own. */
export const isFutureAgiAddress = (address: string): boolean => GATEWAY.test(hostOf(address));

/** Whether `address` is OpenAI's, Anthropic's or the Future AGI gateway's own. */
export function isVendorAddress(address: string): boolean {
  const host = hostOf(address);
  return /^(?:[a-z]+\.)?api\.openai\.com$|^api\.anthropic\.com$/iu.test(host) || GATEWAY.test(host);
}
