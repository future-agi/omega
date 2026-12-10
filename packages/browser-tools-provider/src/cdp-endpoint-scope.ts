/**
 * One scope per attached CDP browser, process-wide. Every client attached to one browser shares its cookies, storage
 * and pages, and the `allowedOrigins` pause the provider installs applies to all of its pages, whoever attached. Two
 * sessions with different `allowedOrigins`, or of different scopes (two persistent workspace sessions, two
 * containers' sessions), on one browser would each apply the other's boundary and see the other's state, so the
 * second is refused with the reason while the first is attached.
 *
 * A browser is named by the WebSocket address Playwright connects to (`cdpEndpointKey`): for an `http:` endpoint,
 * the `webSocketDebuggerUrl` its `/json/version` names, as Playwright resolves it. So the HTTP and WebSocket
 * addresses of one Chromium are one browser, and the browsers a hosted service serves on one host, told apart by
 * a path or a query, are as many browsers.
 *
 * The in-process lock lives on `globalThis` under a registered symbol, so every copy of this package loaded in the
 * process shares it. Given the provider's state directory, a lock file there (`cdp-endpoint-lockfile.ts`) also
 * refuses a session of another scope while another process that shares the directory holds the browser, as two
 * provider processes do while one replaces the other in a restart or an upgrade.
 */
import { hostname } from "node:os";
import { join } from "node:path";

import { canonicalCdpEndpointScope, takeCdpEndpointLock, type CdpEndpointScope } from "./cdp-endpoint-lockfile.js";

export type { CdpEndpointScope } from "./cdp-endpoint-lockfile.js";

interface Held {
  readonly scope: string;
  readonly described: string;
  readonly holders: Set<object>;
  /** Each holder's entry in the browser's lock file, when it took one. */
  readonly files: Map<object, () => void>;
}

const REGISTRY = Symbol.for("@omega/browser-tools-provider/cdp-endpoint-scopes");
/** The directory under the provider's state directory that holds one lock file per attached browser. */
export const CDP_ENDPOINT_LOCK_DIRECTORY = "cdp-endpoint-scopes";
/** How long the `/json/version` lookup of an `http:` endpoint may take before the endpoint itself names the browser. */
const VERSION_LOOKUP_MS = 5_000;

function registry(): Map<string, Held> {
  const holder = globalThis as { [REGISTRY]?: Map<string, Held> };
  holder[REGISTRY] ??= new Map();
  return holder[REGISTRY];
}

/**
 * The browser a CDP address names, never printed: its host (every loopback name, `localhost`, `127.x.x.x` and
 * `[::1]`, is one host), its port, its path and its query. The scheme (`http:`/`ws:`, `https:`/`wss:`) only sets
 * the default port; credentials and the fragment are dropped. A hosted service's browsers on one host differ in their
 * path or query, so they get keys of their own.
 */
export function cdpEndpointKey(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return endpoint.trim().toLowerCase();
  }
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  const port = url.port !== "" ? url.port : secure ? "443" : "80";
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  const loopback = host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/u.test(host);
  const path = url.pathname === "" ? "/" : url.pathname;
  return `${loopback ? "loopback" : host}:${port}${path}${url.search}`;
}

/**
 * The key of the browser `endpoint` reaches. A WebSocket endpoint is its own address. For an HTTP endpoint,
 * Playwright connects to the `webSocketDebuggerUrl` of `<endpoint>/json/version/`, so that is read the same way
 * (without credentials, within 5 s); when it cannot be read, the endpoint itself is the key.
 */
export async function resolveCdpEndpointKey(endpoint: string, fetcher: typeof fetch = fetch): Promise<string> {
  if (endpoint.startsWith("ws")) return cdpEndpointKey(endpoint);
  try {
    const url = new URL(endpoint);
    url.username = "";
    url.password = "";
    url.hash = "";
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    url.pathname += "json/version/";
    const response = await fetcher(url, { signal: AbortSignal.timeout(VERSION_LOOKUP_MS) });
    const body = (await response.json()) as { readonly webSocketDebuggerUrl?: unknown };
    if (response.ok && typeof body.webSocketDebuggerUrl === "string" && /^wss?:\/\//u.test(body.webSocketDebuggerUrl)) {
      return cdpEndpointKey(body.webSocketDebuggerUrl);
    }
  } catch {
    // The endpoint names the browser itself below; Playwright's own connect reports why it cannot be reached.
  }
  return cdpEndpointKey(endpoint);
}

/**
 * The endpoint as an error may quote it: scheme, host and port only. A DevTools address can carry a key in its
 * credentials, path or query (a hosted service's `?apiKey=` or `?token=`), and an error reaches logs and the model.
 */
export function describeCdpEndpoint(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return url.host === "" ? "(an endpoint without a host)" : `${url.protocol}//${url.host}`;
  } catch {
    return "(an endpoint that is not a URL)";
  }
}


/** Thrown when a second session of another scope would attach to a browser that is already attached. */
export class CdpEndpointScopeError extends Error {
  constructor(endpoint: string, held: string, wanted: string) {
    super(
      `CDP endpoint ${describeCdpEndpoint(endpoint)} is already attached with ${held}; this session has ${wanted}. One ` +
        "browser shares its cookies, storage and allowed-origin boundary with every client attached to it, so a session " +
        "with other allowedOrigins or of another scope needs a browser of its own."
    );
    this.name = "CdpEndpointScopeError";
  }
}

/**
 * Takes the browser `key` names (`resolveCdpEndpointKey`, by default the key of `endpoint` itself) for `holder` with
 * `scope`, and returns the release. Throws `CdpEndpointScopeError` while another holder has it with a different
 * scope. Holders with the same scope share it; the browser is free once each has released. A holder taking it again
 * with another scope while it is the only holder replaces its own scope. With `stateDirectory`, the browser's lock
 * file in its `cdp-endpoint-scopes` directory is taken too, and a running process holding it with another scope makes
 * this throw the same error; a lock file that cannot be written throws `CdpEndpointLockUnavailableError`.
 */
export function acquireCdpEndpointScope(
  endpoint: string,
  scope: CdpEndpointScope,
  holder: object,
  key: string = cdpEndpointKey(endpoint),
  stateDirectory?: string
): () => void {
  const { scope: wanted, described } = canonicalCdpEndpointScope(scope);
  const scopes = registry();
  let held = scopes.get(key);
  if (held !== undefined && held.scope !== wanted) {
    const others = [...held.holders].some((other) => other !== holder);
    if (others) throw new CdpEndpointScopeError(endpoint, held.described, described);
    // The only holder takes it again with another scope: its entry of the old scope leaves the lock file too.
    held.files.get(holder)?.();
    scopes.delete(key);
    held = undefined;
  }
  if (held === undefined) {
    held = { scope: wanted, described, holders: new Set(), files: new Map() };
    scopes.set(key, held);
  }
  held.holders.add(holder);
  const taken = held;
  let released = false;
  const releaseHere = (): void => {
    if (released) return;
    released = true;
    taken.holders.delete(holder);
    const file = taken.files.get(holder);
    taken.files.delete(holder);
    file?.();
    if (taken.holders.size === 0 && scopes.get(key) === taken) scopes.delete(key);
  };
  if (stateDirectory === undefined) return releaseHere;
  let lock: ReturnType<typeof takeCdpEndpointLock>;
  try {
    lock = takeCdpEndpointLock(join(stateDirectory, CDP_ENDPOINT_LOCK_DIRECTORY), key, describeCdpEndpoint(endpoint), wanted, described);
  } catch (error) {
    releaseHere();
    throw error;
  }
  if ("conflict" in lock) {
    releaseHere();
    const where = lock.conflict.host === hostname() ? "" : ` on ${lock.conflict.host}`;
    throw new CdpEndpointScopeError(endpoint, `${lock.conflict.described} by another process (pid ${lock.conflict.pid}${where})`, described);
  }
  // A holder that took the browser again keeps one entry: the newer one.
  taken.files.get(holder)?.();
  taken.files.set(holder, lock.release);
  return releaseHere;
}

/** The keys of the browsers some session holds now (for tests: a released browser is no longer listed). */
export function heldCdpEndpointKeys(): string[] {
  return [...registry().keys()];
}
