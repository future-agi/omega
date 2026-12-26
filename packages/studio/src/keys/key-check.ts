// Checking a key before Studio keeps it: one concern. One cheap request that needs the key (listing models, or for
// Vertex minting an access token from the service-account file), at most KEY_CHECK_MS, sent where runs send the key:
// the address OPENAI_BASE_URL or ANTHROPIC_BASE_URL named at the start, else the provider's own. The provider taking it is
// `ok`; refusing it (400, 401 or 403: every provider Studio knows answers a bad key with one of these, checked
// 2026-10-16 with made-up keys) is `refused`; anything else (a timeout, no network, a 429 or a 5xx) is `unreachable`.
// An address of one's own is named in the answer in the provider's place, and only 401 and 403 are its refusals: a gateway
// that lists no models may answer 400 to any key.
// A service-account path is typed by a person, so a wrong one is the usual mistake: the file is opened without
// waiting (a FIFO or a device never blocks omega dev), must be a regular file of at most MAX_SERVICE_ACCOUNT_BYTES,
// and is read off the event loop within the same KEY_CHECK_MS, so the server answers everyone else meanwhile.
// The key goes only into that request's header (or, for Vertex, the token exchange); it is never logged, and a
// provider's answer is never passed on, because some echo part of the key. What was typed into a Vertex path field
// is never said back either: a key pasted there by mistake would otherwise come back in the error.
// The one key (one-key.ts) is checked at its gateway's GET <base>/models, at the URL the session's environment names:
// a key of another shape (a platform key) or a URL Studio sends no key to is refused before any call; a model list
// is `ok` and its exact ids are kept as the key's catalogue; any other 2xx proves nothing (`unreachable`); a refusal
// is worded by its error.code alone, and one that took the key but will not spend (credits, budgets, billing) keeps it.

import { createPrivateKey } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createServiceAccountTokenSource, ModelProviderHttpError, normalizeOpenAIBaseUrl, type ServiceAccount } from "@omega/core";
import {
  isOneKeyShape, ONE_KEY_MESSAGES, ONE_KEY_MODELS_PATH, ONE_KEY_PROVIDER_ID, ONE_KEY_SAYS, oneKeyCatalogueOf, oneKeyGatewayUrl, oneKeyRefusal
} from "./one-key.js";
import type { StudioProviderDefinition } from "./providers.js";
import { hostRelayEnvironment } from "../boundary/host-launch-environment.js";

export const KEY_CHECK_MS = 3_000;
/** The largest file read as a service-account key (Google's are about 2.3 KB). */
export const MAX_SERVICE_ACCOUNT_BYTES = 64 * 1024;

export type StudioKeyCheck =
  /** `catalogue`: for the one key, the exact model ids its gateway listed for it. */
  | { readonly outcome: "ok"; readonly catalogue?: readonly string[] }
  | { readonly outcome: "refused"; readonly why: string }
  | { readonly outcome: "unreachable"; readonly why: string }
  /** The key cannot be what the provider takes (a service-account path that is no such file); nothing was sent. */
  | { readonly outcome: "invalid"; readonly why: string };

export interface StudioKeyCheckOptions {
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** The address a provider's key is sent to (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`), and for Vertex the project a service-account file without one would bill (`GOOGLE_CLOUD_PROJECT`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** The address of one's own that runs send the provider's key to, as a person knows it: its host, with `http://` when nothing hides the key on the way. Undefined for the provider's own. */
export function ownKeyAddress(provider: StudioProviderDefinition, env: Readonly<Record<string, string | undefined>> = hostRelayEnvironment()): string | undefined {
  const route = provider.check;
  if (route.kind === "service-account") return undefined;
  const sent = checkUrl(provider.id, route.url, env);
  if (sent === route.url) return undefined;
  try {
    const { protocol, host } = new URL(sent);
    if (host !== "") return protocol === "https:" ? (host === new URL(route.url).host ? undefined : host) : `${protocol}//${host}`;
  } catch { /* named by its variable below */ }
  return `the address in ${provider.id === "openai" ? "OPENAI_BASE_URL" : "ANTHROPIC_BASE_URL"}`;
}

export async function checkStudioKey(provider: StudioProviderDefinition, key: string, options: StudioKeyCheckOptions = {}): Promise<StudioKeyCheck> {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? KEY_CHECK_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  const timed: typeof fetch = (input, init) => doFetch(input, { ...init, signal });
  const route = provider.check;
  if (provider.id === ONE_KEY_PROVIDER_ID) return checkOneKey(key, timed, options.env ?? hostRelayEnvironment(), timeoutMs);
  if (route.kind === "service-account") return checkServiceAccount(provider, key, timed, options.env ?? process.env, timeoutMs);
  const env = options.env ?? hostRelayEnvironment(), own = ownKeyAddress(provider, env), name = own ?? provider.name;
  const headers: Record<string, string> = route.kind === "anthropic"
    ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
    : { authorization: `Bearer ${key}` };
  try {
    const response = await timed(checkUrl(provider.id, route.url, env), { method: "GET", redirect: "error", headers: { accept: "application/json", ...headers } });
    await response.body?.cancel().catch(() => undefined);
    return verdict(name, response.status, own !== undefined);
  } catch (error) {
    return unreachable(name, error, timeoutMs);
  }
}

/** Where runs send the key (createProviderFromModel reads these two addresses, in this way), or `url`, the provider's own. */
function checkUrl(providerId: string, url: string, env: Readonly<Record<string, string | undefined>>): string {
  const base = (providerId === "openai" ? env.OPENAI_BASE_URL : providerId === "anthropic" ? env.ANTHROPIC_BASE_URL : undefined)?.trim();
  if (base === undefined || base === "") return url;
  if (providerId === "openai") return `${normalizeOpenAIBaseUrl(base)}/models`;
  return `${base.replace(/\/+$/u, "").replace(/\/v1(?:\/messages)?$/iu, "")}/v1/models`;
}

function verdict(name: string, status: number, own: boolean): StudioKeyCheck {
  if (status >= 200 && status < 300) return { outcome: "ok" };
  if ((status === 400 && !own) || status === 401 || status === 403) return { outcome: "refused", why: `${name} refused this key (${status}).` };
  return { outcome: "unreachable", why: `${name} answered ${status}, so the key could not be checked.` };
}

function unreachable(name: string, error: unknown, timeoutMs: number): StudioKeyCheck {
  const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
  return {
    outcome: "unreachable",
    why: timedOut ? `${name} did not answer within ${timeoutMs / 1000} s.` : `Couldn't reach ${name}.`
  };
}

/**
 * The one key: its shape and the gateway URL first (nothing is sent for either refusal), then one GET <base>/models
 * with the key only as a bearer. Every answer is said with the gateway's host, in Studio's or Core's words.
 */
async function checkOneKey(key: string, timed: typeof fetch, env: Readonly<Record<string, string | undefined>>, timeoutMs: number): Promise<StudioKeyCheck> {
  if (!isOneKeyShape(key)) return { outcome: "invalid", why: ONE_KEY_MESSAGES.ONE_KEY_NOT_A_GATEWAY_KEY };
  const gateway = oneKeyGatewayUrl(env);
  if (gateway === undefined) return { outcome: "invalid", why: ONE_KEY_SAYS.badUrl };
  const at = `the Future AGI gateway at ${gateway.where}`;
  try {
    const response = await timed(`${gateway.baseUrl}${ONE_KEY_MODELS_PATH}`, { method: "GET", redirect: "error", headers: { accept: "application/json", authorization: `Bearer ${key}` } });
    const body: unknown = await response.json().catch(() => undefined);
    if (response.ok) {
      const catalogue = oneKeyCatalogueOf(body);
      if (catalogue !== undefined) return { outcome: "ok", catalogue };
      return { outcome: "unreachable", why: `The Future AGI gateway at ${gateway.where} answered, but not with a model list, so the key could not be checked.` };
    }
    const refusal = oneKeyRefusal(response.status, body, response.headers.get("retry-after"));
    if (refusal === undefined) return { outcome: "unreachable", why: `The Future AGI gateway at ${gateway.where} answered ${response.status}, so the key could not be checked.` };
    return refusal.kept ? { outcome: "unreachable", why: refusal.says } : { outcome: "refused", why: refusal.says };
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { outcome: "unreachable", why: timedOut ? `The Future AGI gateway at ${gateway.where} did not answer within ${timeoutMs / 1000} s.` : `Couldn't reach ${at}.` };
  }
}

/** Vertex: the file must be a service-account key with a project; then one token exchange with Google proves it. */
async function checkServiceAccount(
  provider: StudioProviderDefinition, file: string, timed: typeof fetch, env: Readonly<Record<string, string | undefined>>, timeoutMs: number
): Promise<StudioKeyCheck> {
  const read = await readKeyFile(file, timeoutMs);
  if (typeof read !== "string") return read;
  let parsed: Partial<ServiceAccount> & { project_id?: unknown };
  try { parsed = JSON.parse(read) as typeof parsed; }
  catch { return { outcome: "invalid", why: "That file is not a service-account key file (it is not JSON)." }; }
  if (typeof parsed !== "object" || parsed === null) {
    return { outcome: "invalid", why: "That file is not a service-account key file (it has no client_email and private_key)." };
  }
  if (typeof parsed.client_email !== "string" || typeof parsed.private_key !== "string") {
    return { outcome: "invalid", why: "That file is not a service-account key file (it has no client_email and private_key)." };
  }
  try { createPrivateKey(parsed.private_key); }
  catch { return { outcome: "invalid", why: "That file holds a private key Studio cannot read." }; }
  const project = env.GOOGLE_CLOUD_PROJECT?.trim() || (typeof parsed.project_id === "string" ? parsed.project_id.trim() : "");
  if (project === "") return { outcome: "invalid", why: "That file names no project; set GOOGLE_CLOUD_PROJECT before starting omega dev." };
  const account: ServiceAccount = {
    client_email: parsed.client_email, private_key: parsed.private_key, ...(typeof parsed.token_uri === "string" ? { token_uri: parsed.token_uri } : {})
  };
  try {
    await createServiceAccountTokenSource(account, { fetch: timed })();
    return { outcome: "ok" };
  } catch (error) {
    if (error instanceof ModelProviderHttpError && (error.status === 400 || error.status === 401 || error.status === 403)) {
      return { outcome: "refused", why: `Google refused this service-account key (${error.status}).` };
    }
    return unreachable(provider.name, error, timeoutMs);
  }
}

/**
 * The text of the file at `file`, or why it cannot be a key file. Opened non-blocking (a FIFO with no writer opens at
 * once and is then refused as not a regular file), checked for size before it is read, and given at most `timeoutMs`
 * in all (a stalled disk or network mount answers "did not answer" instead of holding the request).
 */
async function readKeyFile(file: string, timeoutMs: number): Promise<string | StudioKeyCheck> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<StudioKeyCheck>((resolve) => {
    timer = setTimeout(() => resolve({ outcome: "invalid", why: `That path could not be read within ${timeoutMs / 1000} s.` }), timeoutMs);
    timer.unref?.();
  });
  try { return await Promise.race([readBounded(file), late]); }
  finally { clearTimeout(timer); }
}

async function readBounded(file: string): Promise<string | StudioKeyCheck> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile()) return { outcome: "invalid", why: "That path is not a file; give the path of a service-account key file (.json)." };
    if (stat.size > MAX_SERVICE_ACCOUNT_BYTES) {
      return { outcome: "invalid", why: `That file is ${Math.ceil(stat.size / 1024)} KB, too large for a service-account key file (at most ${MAX_SERVICE_ACCOUNT_BYTES / 1024} KB).` };
    }
    // Read to the end (a read may return less than asked), never past the cap: the file may grow after the stat.
    const buffer = Buffer.alloc(MAX_SERVICE_ACCOUNT_BYTES + 1);
    let filled = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
      if (filled > MAX_SERVICE_ACCOUNT_BYTES) {
        return { outcome: "invalid", why: `That file is too large for a service-account key file (at most ${MAX_SERVICE_ACCOUNT_BYTES / 1024} KB).` };
      }
    }
    return buffer.subarray(0, filled).toString("utf8");
  } catch {
    return { outcome: "invalid", why: "There is no readable file at that path." };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
