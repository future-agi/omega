import { declinedEnvKeys } from "../chat/chat-model-memory.js";
import { loadManagedSettings } from "../chat/managed-settings.js";
import type { ConnectVendor } from "./store.js";
import { otherServerFor } from "./other-server.js";
import { anthropicBaseUrlFromEnv, vendorEnvApiKey, VENDOR_PROFILES } from "./vendor-metadata.js";

/**
 * Whether a request to `vendor` carries the key in the environment and not the saved sign-in: a variable names another server,
 * the sign-in (`meta`) was not made for it, and there is a key to send, which neither the person said no to nor the managed
 * settings forbid. OpenAI has a rule of its own in `resolveConnectBackend`.
 */
export function keyGoesToOtherServer(
  vendor: ConnectVendor,
  env: NodeJS.ProcessEnv,
  meta?: Readonly<Record<string, string>>,
): boolean {
  const key = vendorEnvApiKey(vendor, env);
  if (key === undefined || key.shared === true || otherServerFor(vendor, env, meta) === undefined)
    return false;
  return !declinedEnvKeys(env).includes(key.envVar) && !keysForbidden(env);
}

/** Whether the managed settings allow no key as a way to sign in, for no provider. */
export function keysForbidden(env: NodeJS.ProcessEnv): boolean {
  const { forceLoginMethod, allowedLoginMethods } = loadManagedSettings(env).settings.auth ?? {};
  return (
    (forceLoginMethod !== undefined && forceLoginMethod !== "api-key") ||
    allowedLoginMethods?.includes("api-key") === false
  );
}

/**
 * Whether the requests go to an address of the person's own (a proxy, a local server) and not to the vendor. Such a server has
 * its own list of models, words its refusals its own way and may not speak the Responses API that a new default needs.
 */
export function usesOwnAddress(vendor: ConnectVendor, env: NodeJS.ProcessEnv): boolean {
  const address = addressFor(vendor, env);
  return address !== undefined && address !== "" && !isVendorAddress(address);
}

/** The computer that a key for `vendor` is sent to, for a person who is asked for one. Undefined when it is not known. */
export function keyGoesTo(vendor: ConnectVendor, env: NodeJS.ProcessEnv): string | undefined {
  const address = addressFor(vendor, env);
  const known = vendor === "openai" ? "https://api.openai.com" : vendor === "anthropic" ? "https://api.anthropic.com" : VENDOR_PROFILES[vendor].baseUrl;
  const host = hostOf(address === undefined || address === "" ? (known ?? "") : address);
  return host === "" || /[{}<>$]/u.test(host) ? undefined : host;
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
  URL.canParse(address) ? new URL(address).hostname.replace(/\.$/u, "") : "";
const GATEWAY = /(?:^|\.)futureagi\.com$/iu;

/** Whether `address` is the Future AGI gateway's own. */
export const isFutureAgiAddress = (address: string): boolean => GATEWAY.test(hostOf(address));

/** Whether `address` is OpenAI's, Anthropic's or the Future AGI gateway's own. */
export function isVendorAddress(address: string): boolean {
  const host = hostOf(address);
  return /^(?:[a-z]+\.)?api\.openai\.com$|^api\.anthropic\.com$/iu.test(host) || GATEWAY.test(host);
}
