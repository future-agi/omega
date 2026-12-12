/**
 * `omega provider check --live`: one request with the key to the vendor's own models endpoint, to say whether the
 * vendor accepts it. It runs only when the user asks (`--live`) on a route whose baseUrl is the vendor's own host, sends the key only to that vendor's models URL
 * ({@link LIVE_CHECK_MODELS_URLS}, set in this file and not read from a route or the environment), follows no redirect, and
 * goes through the run's own model transport (`globalModelFetch()`: the global fetch with Omega's dispatcher, so a
 * proxy the run uses is used here too). The lines it returns hold the vendor's reason only as the key lines show it
 * (key shapes taken out, the key it sent taken out by value); the caller masks them again before printing.
 */
import { ANTHROPIC_MESSAGES_VERSION, globalModelFetch, normalizeOpenAIBaseUrl } from "@omega/core";
import { normalizeAnthropicBaseUrl } from "../connect/vendor-metadata.js";
import { keyRefusedSentence, MODEL_NETWORK_ERROR_DOCS, modelNetworkErrorSentence, vendorLabel, vendorReplyReason } from "../model-network-error.js";

/** The vendors `--live` checks, each with its own endpoint: the only URL its key is sent to. */
export const LIVE_CHECK_MODELS_URLS = {
  anthropic: "https://api.anthropic.com/v1/models",
  openai: "https://api.openai.com/v1/models",
  openrouter: "https://openrouter.ai/api/v1/auth/key"
} as const;

export type LiveCheckVendor = keyof typeof LIVE_CHECK_MODELS_URLS;

/** Whether `--live` checks keys for `providerId` on `endpointId`: Anthropic, OpenAI, and OpenRouter API endpoints. */
export function isLiveCheckRoute(providerId: string, endpointId: string): providerId is LiveCheckVendor {
  return Object.hasOwn(LIVE_CHECK_MODELS_URLS, providerId) && endpointId === "api";
}

/**
 * The sentence that skips `--live` when the route `routeLabel` (`<provider>/<endpoint>`) does not use `vendor`'s own
 * host, or `undefined` when it does. The key goes only to {@link LIVE_CHECK_MODELS_URLS}; a route whose baseUrl names
 * another host (a gateway, a proxy, a user registry entry) holds a key meant for that host, so the check sends nothing.
 * A baseUrl that is missing or does not parse as a URL skips the check too.
 */
export function liveCheckHostMismatch(vendor: LiveCheckVendor, routeLabel: string, baseUrl: unknown): string | undefined {
  const vendorHost = new URL(LIVE_CHECK_MODELS_URLS[vendor]).host;
  const routeHost = urlHost(baseUrl);
  if (routeHost === vendorHost) return undefined;
  const where = routeHost === undefined || routeHost === "" ? "has no host Omega can read" : `points at ${routeHost}`;
  return `${routeLabel} ${where}, not ${vendorHost}, so the live check is skipped: --live sends the key only to the vendor's own host.`;
}

/** The host of `value` as a URL, or `undefined` when it is not a string that parses as one. */
function urlHost(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    return new URL(value).host;
  } catch {
    return undefined;
  }
}

/** How long the check waits for the vendor's answer. */
const LIVE_CHECK_TIMEOUT_MS = 20_000;

/** The most characters of the vendor's reply read for its reason. */
const REPLY_LIMIT = 64 * 1024;

export type LiveKeyCheck =
  | { readonly outcome: "active"; readonly status: number; readonly url: string }
  | { readonly outcome: "refused" | "unreachable" | "not-checked"; readonly line: string };

/** Resolve the `/models` check URL for an explicit custom base URL (`ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL`). */
export function liveCheckCustomModelsUrl(vendor: LiveCheckVendor, baseUrl: unknown): string | undefined {
  if (typeof baseUrl !== "string" || baseUrl.trim().length === 0) return undefined;
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (vendor === "anthropic") {
      return `${normalizeAnthropicBaseUrl(baseUrl)}/v1/models`;
    }
    if (vendor === "openrouter") {
      return `${normalizeOpenAIBaseUrl(baseUrl)}/auth/key`;
    }
    return `${normalizeOpenAIBaseUrl(baseUrl)}/models`;
  } catch {
    return undefined;
  }
}

/**
 * Sends `GET <models URL>` for `vendor` with the key `key()` returns, and reads the answer (a `route` whose baseUrl is
 * not the vendor's own host is not checked and nothing is sent unless `allowCustomBaseUrl` is set from an explicit
 * `ANTHROPIC_BASE_URL`/`OPENAI_BASE_URL` override, see {@link liveCheckHostMismatch}): a 2xx is active; a 401 or
 * 403 is refused, with the status and the vendor's reason (`fix` says what to do); no answer is unreachable, with the
 * run's "Could not reach <host>" sentence; any other status is not checked.
 */
export async function liveKeyCheck(
  vendor: LiveCheckVendor,
  key: () => string,
  fix: string,
  route: { readonly label: string; readonly baseUrl: unknown; readonly allowCustomBaseUrl?: boolean }
): Promise<LiveKeyCheck> {
  let url: string;
  if (route.allowCustomBaseUrl === true) {
    const customUrl = liveCheckCustomModelsUrl(vendor, route.baseUrl);
    if (customUrl === undefined) {
      return { outcome: "not-checked", line: liveCheckHostMismatch(vendor, route.label, route.baseUrl) ?? `${route.label} has an invalid custom base URL.` };
    }
    url = customUrl;
  } else {
    const mismatch = liveCheckHostMismatch(vendor, route.label, route.baseUrl);
    if (mismatch !== undefined) return { outcome: "not-checked", line: mismatch };
    url = LIVE_CHECK_MODELS_URLS[vendor];
  }
  const name = vendorLabel(vendor) ?? vendor;
  const sent = key();
  const headers: Record<string, string> = vendor === "anthropic"
    ? { "x-api-key": sent, "anthropic-version": ANTHROPIC_MESSAGES_VERSION }
    : { authorization: `Bearer ${sent}` };
  let response: Response;
  try {
    response = await globalModelFetch()(url, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(LIVE_CHECK_TIMEOUT_MS) });
  } catch (error) {
    return { outcome: "unreachable", line: unreachableLine(error, new URL(url).host) };
  }
  if (response.status >= 200 && response.status < 300) {
    await response.body?.cancel().catch(() => undefined);
    return { outcome: "active", status: response.status, url };
  }
  const reason = vendorReplyReason(withoutKey(await replyText(response), sent));
  if (response.status === 401 || response.status === 403) {
    return { outcome: "refused", line: keyRefusedSentence(name, response.status, reason, fix) };
  }
  const detail = reason === undefined ? String(response.status) : `${response.status}: ${reason}`;
  return { outcome: "not-checked", line: `${name} answered ${detail}, so the key was not checked. Run the check again later.` };
}

/** The run's "Could not reach <host> (<code>)" sentence; a timeout or another failure names the host the same way. */
function unreachableLine(error: unknown, host: string): string {
  const sentence = modelNetworkErrorSentence(error);
  if (sentence !== undefined) return sentence;
  const why = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
    ? `no answer in ${LIVE_CHECK_TIMEOUT_MS / 1000} s`
    : "the request failed";
  return `Could not reach ${host} (${why}). Check your network or proxy, then run again. See ${MODEL_NETWORK_ERROR_DOCS}.`;
}

/** The reply's text, at most {@link REPLY_LIMIT} characters; an unreadable body is empty. */
async function replyText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, REPLY_LIMIT);
  } catch {
    return "";
  }
}

/** `text` with every copy of the key that was sent replaced by `[redacted]`. */
function withoutKey(text: string, key: string): string {
  return key.length >= 4 ? text.split(key).join("[redacted]") : text;
}
