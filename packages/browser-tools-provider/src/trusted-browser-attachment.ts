import { createRequire } from "node:module";
import { BrowserAttachOnlyError } from "./browser-error-codes.js";
import type { BrowserWorkspaceBinding } from "./workspace-binding.js";

/**
 * The CDP endpoint and headers the host's `trustedAttachResolver` returns for one attach: a `ws:` or `wss:` URL
 * with no credentials or fragment, and plain string header values. The provider copies them for that attach only.
 */
export interface TrustedBrowserAttachment {
  readonly cdpEndpoint: string;
  readonly headers: Readonly<Record<string, string>>;
}
/**
 * What the provider passes to `trustedAttachResolver` on each attach: a new generation number, and the bound
 * session id and workspace binding when there are any.
 */
export interface TrustedBrowserAttachRequest {
  readonly generation: number;
  readonly workspaceBinding?: BrowserWorkspaceBinding;
  readonly sessionId?: string;
}
/**
 * The host must re-admit its live browser incarnation on EVERY call; no URL/header authority comes from tools.
 * When every browser is in use it throws `new BrowserAttachOnlyError("LIMIT_REACHED")`, and the tool says so. What any
 * other error says stays with the host.
 */
export type TrustedBrowserAttachResolver = (request: TrustedBrowserAttachRequest) =>
  TrustedBrowserAttachment | undefined | Promise<TrustedBrowserAttachment | undefined>;

// Playwright initializes the debug package at import time. Clearing DEBUG later does not clear that state.
// Refuse, rather than change global logging for unrelated, non-qualified browser instances.
const debugAtImport = Boolean(process.env.DEBUG || process.env.DEBUG_FILE || process.env.PWDEBUG);
const localRequire = createRequire(import.meta.url);
export function assertQualifiedBrowserLoggingDisabled(): void {
  if (debugAtImport || process.env.DEBUG || process.env.DEBUG_FILE || process.env.PWDEBUG) throw new BrowserAttachOnlyError();
  try {
    // Inspect, never mutate, the debug state of the exact declared Playwright dependency. Its exported
    // utilsBundle subpath is pinned here because deleting DEBUG does not disable an already-enabled logger.
    const playwrightRequire = createRequire(localRequire.resolve("playwright/package.json"));
    const version = (playwrightRequire("playwright-core/package.json") as { version?: unknown }).version;
    const { debug } = playwrightRequire("playwright-core/lib/utilsBundle") as { debug?: { namespaces?: unknown; enabled?: unknown } };
    if (version !== "1.65.1" || typeof debug?.enabled !== "function" || (debug.namespaces !== undefined && (typeof debug.namespaces !== "string" || debug.namespaces.trim()))) throw new BrowserAttachOnlyError();
  } catch { throw new BrowserAttachOnlyError(); }
}

/** Copy ephemeral transport material into this attach's stack only. HTTP discovery is not an exact endpoint. */
export function trustedAttachment(value: unknown): TrustedBrowserAttachment {
  try {
    if (value === null || typeof value !== "object") throw new BrowserAttachOnlyError();
    const { cdpEndpoint, headers } = value as TrustedBrowserAttachment;
    if (typeof cdpEndpoint !== "string" || !/^wss?:\/\//u.test(cdpEndpoint)) throw new BrowserAttachOnlyError();
    const url = new URL(cdpEndpoint);
    if (url.username || url.password || url.hash) throw new BrowserAttachOnlyError();
    if (headers === null || typeof headers !== "object" || Array.isArray(headers)) throw new BrowserAttachOnlyError();
    const proto = Object.getPrototypeOf(headers);
    if (proto !== Object.prototype && proto !== null) throw new BrowserAttachOnlyError();
    const copy: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(headers))) {
      if (!("value" in descriptor) || typeof descriptor.value !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(key) || /[\r\n]/u.test(descriptor.value)) throw new BrowserAttachOnlyError();
      copy[key] = descriptor.value;
    }
    return { cdpEndpoint, headers: Object.freeze(copy) };
  } catch {
    throw new BrowserAttachOnlyError();
  }
}
