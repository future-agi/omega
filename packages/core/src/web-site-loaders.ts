/**
 * Whole-site document loaders: a sitemap loader (the sitemap's URLs, then each page) and a Firecrawl loader
 * (scrape one page, crawl a site, or map its links). They sit beside `crawlWebSite` in `document-loaders.ts`,
 * which follows links; these start from a sitemap or from the Firecrawl service.
 *
 * Nothing here writes, deletes or executes. Sitemap pages are read with `loadWebPage`, so they obey its
 * transport limits; robots.txt is honoured by default. Firecrawl calls spend the account's credits, so a crawl
 * or map keeps at most 10 pages unless `maxPages` says otherwise. Every options object is read as own
 * properties only; a number out of range or a boolean that is not `true` or `false` is refused, not clamped.
 * Errors are {@link WebSiteLoaderError}s whose message is fixed per code: it never holds a URL, a key, a
 * response body, page text or a provider's error text.
 *
 * `readOptions`, `limit`, `boolean` and the byte-capped reader below are copies of the private helpers of
 * `document-loaders.ts`, changed to throw {@link WebSiteLoaderError} and to return raw bytes.
 */

import { gunzipSync } from "node:zlib";
import { parseRobots, robotsAllows, type RobotsPolicy } from "@omega/memory/ingest";
import { loadWebPage, type LoadedDocument, type WebPageFetch, type WebPageOptions } from "./document-loaders.js";
import { localName, scanXml } from "./ooxml-xml.js";
import {
  assertPublicHttpUrl,
  assertPublicHttpUrlSync,
  PUBLIC_URL_MAX_REDIRECTS,
  PublicUrlRefusedError,
  redirectTargetOf
} from "./public-url-guard.js";
import { takeTurns } from "./turns.js";

/** Why a sitemap or Firecrawl load failed. */
export type WebSiteLoaderErrorCode =
  | "invalid_option"
  | "unsupported_url"
  | "fetch_failed"
  | "timeout"
  | "too_large"
  | "invalid_sitemap"
  | "provider_failed"
  | "invalid_response"
  | "crawl_failed"
  | "aborted";

/** Which loader failed. */
export type WebSiteLoaderName = "sitemap" | "firecrawl";

const MESSAGES: Record<WebSiteLoaderErrorCode, string> = {
  invalid_option: "an option or input is invalid",
  unsupported_url: "only absolute http(s) URLs are loaded",
  fetch_failed: "a request failed",
  timeout: "a request or poll ran out of time",
  too_large: "a response or page is over its size limit",
  invalid_sitemap: "the sitemap is not a valid sitemap",
  provider_failed: "the provider refused the request",
  invalid_response: "the response is not usable",
  crawl_failed: "the crawl did not complete",
  aborted: "the call was aborted"
};

/**
 * A failed sitemap or Firecrawl load. The message is fixed per `code`; `status` is the HTTP status of a failed
 * request, when there was one. It holds no URL, key, body, page text or provider message.
 */
export class WebSiteLoaderError extends Error {
  /** What failed. */
  readonly code: WebSiteLoaderErrorCode;
  /** The loader that failed. */
  readonly loader: WebSiteLoaderName;
  /** The HTTP status of the failed request, when the failure was an HTTP status. */
  readonly status: number | undefined;

  constructor(code: WebSiteLoaderErrorCode, loader: WebSiteLoaderName, status?: number) {
    super(`${loader} loader: ${MESSAGES[code]}.`);
    this.name = "WebSiteLoaderError";
    this.code = code;
    this.loader = loader;
    this.status = status;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Options (own properties only; out-of-range values are refused)

function readOptions(options: unknown, loader: WebSiteLoaderName): object {
  if (typeof options !== "object" || options === null || Array.isArray(options)) throw new WebSiteLoaderError("invalid_option", loader);
  return options;
}

function field(options: object, key: string): unknown {
  return Object.hasOwn(options, key) ? Reflect.get(options, key) : undefined;
}

function boolean(options: object, key: string, fallback: boolean, loader: WebSiteLoaderName): boolean {
  const value = field(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new WebSiteLoaderError("invalid_option", loader);
  return value;
}

function limit(options: object, key: string, fallback: number, min: number, max: number, loader: WebSiteLoaderName): number {
  const value = field(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new WebSiteLoaderError("invalid_option", loader);
  return value;
}

function text(options: object, key: string, loader: WebSiteLoaderName): string | undefined {
  const value = field(options, key);
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length < 1 || value.length > 512) throw new WebSiteLoaderError("invalid_option", loader);
  return value;
}

function signalOption(options: object, loader: WebSiteLoaderName): AbortSignal | undefined {
  const value = field(options, "signal");
  if (value === undefined) return undefined;
  if (!(value instanceof AbortSignal)) throw new WebSiteLoaderError("invalid_option", loader);
  return value;
}

function httpUrl(value: unknown, loader: WebSiteLoaderName): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 2048) throw new WebSiteLoaderError("unsupported_url", loader);
  if (!value.startsWith("http://") && !value.startsWith("https://")) throw new WebSiteLoaderError("unsupported_url", loader);
  try {
    new URL(value);
  } catch {
    throw new WebSiteLoaderError("unsupported_url", loader);
  }
  return value;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

function aborted(loader: WebSiteLoaderName): WebSiteLoaderError {
  return new WebSiteLoaderError("aborted", loader);
}

function sleep(ms: number, signal: AbortSignal | undefined, loader: WebSiteLoaderName): Promise<void> {
  if (isAborted(signal)) return Promise.reject(aborted(loader));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => { clearTimeout(timer); reject(aborted(loader)); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------------------------------------
// Byte-capped transport

interface Transport {
  readonly loader: WebSiteLoaderName;
  readonly fetch: WebPageFetch;
  readonly isDefaultTransport: boolean;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly userAgent: string;
  readonly signal: AbortSignal | undefined;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_USER_AGENT = "omega-document-loader";

function readTransport(options: object, loader: WebSiteLoaderName, maxBytes: number): Transport {
  const injected = field(options, "fetch");
  if (injected !== undefined && typeof injected !== "function") throw new WebSiteLoaderError("invalid_option", loader);
  return {
    loader,
    fetch: (injected ?? globalThis.fetch) as WebPageFetch,
    isDefaultTransport: injected === undefined,
    timeoutMs: limit(options, "timeoutMs", DEFAULT_TIMEOUT_MS, 1, 2_147_483_647, loader),
    maxBytes,
    userAgent: text(options, "userAgent", loader) ?? DEFAULT_USER_AGENT,
    signal: signalOption(options, loader)
  };
}

async function fetchBytes(transport: Transport, url: string, accept: string): Promise<{ url: string; status: number; bytes: Uint8Array }> {
  const { loader, signal: outer } = transport;
  if (isAborted(outer)) throw aborted(loader);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onOuterAbort: (() => void) | undefined;
  // One deadline and the caller's signal also settle a transport or body stream that ignores the abort signal.
  const stop = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new WebSiteLoaderError("timeout", loader)); }, transport.timeoutMs);
    onOuterAbort = () => { controller.abort(); reject(aborted(loader)); };
    outer?.addEventListener("abort", onOuterAbort, { once: true });
  });
  stop.catch(() => undefined);
  let pending: ReturnType<WebPageFetch> | undefined;
  try {
    let currentUrl = url;
    let response!: Awaited<ReturnType<WebPageFetch>>;
    for (let hop = 0; ; hop += 1) {
      const checked = await Promise.race([
        assertPublicHttpUrl(currentUrl, { resolveDns: transport.isDefaultTransport }),
        stop
      ]);
      pending = transport.fetch(currentUrl, {
        signal: controller.signal,
        redirect: "manual" as "follow",
        headers: { "user-agent": transport.userAgent, accept }
      });
      response = await Promise.race([pending, stop]);
      const nextUrl = redirectTargetOf(response.status, response.headers, checked);
      if (nextUrl !== undefined) {
        response.body?.cancel().catch(() => undefined);
        if (hop >= PUBLIC_URL_MAX_REDIRECTS) throw new WebSiteLoaderError("fetch_failed", loader, response.status);
        currentUrl = nextUrl;
        continue;
      }
      break;
    }
    const landedUrl = response.url === "" ? currentUrl : response.url;
    if (landedUrl !== currentUrl) assertPublicHttpUrlSync(landedUrl);
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body?.getReader();
    if (reader !== undefined) {
      try {
        for (;;) {
          const { done, value } = await Promise.race([reader.read(), stop]);
          if (done) break;
          total += value.byteLength;
          if (total > transport.maxBytes) throw new WebSiteLoaderError("too_large", loader);
          chunks.push(value);
        }
      } finally {
        reader.cancel().catch(() => undefined);
      }
    }
    return { url: landedUrl, status: response.status, bytes: Buffer.concat(chunks) };
  } catch (error) {
    if (controller.signal.aborted && pending !== undefined) pending.then((late) => { late.body?.cancel().catch(() => undefined); }, () => undefined);
    if (error instanceof PublicUrlRefusedError) {
      throw new WebSiteLoaderError(error.reason === "dns" ? "fetch_failed" : "unsupported_url", loader);
    }
    if (error instanceof WebSiteLoaderError) throw error;
    throw new WebSiteLoaderError("fetch_failed", loader);
  } finally {
    clearTimeout(timer);
    if (onOuterAbort !== undefined) outer?.removeEventListener("abort", onOuterAbort);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Sitemap

/** One URL of a sitemap. */
export interface SitemapEntry {
  /** The page URL: absolute http(s), at most 2,048 characters. */
  loc: string;
  /** The entry's `<lastmod>`, as written, when it has one. */
  lastmod?: string;
  /** The sitemap file that listed this URL. */
  sitemap: string;
}

/** Transport and limits for {@link loadSitemapUrls} and {@link loadSitemap}, on top of the per-page limits. */
export interface SitemapLoaderOptions extends WebPageOptions {
  /** Most entries returned, 1 to 10,000. Default 50. */
  maxUrls?: number;
  /** Most sitemap files fetched, an index included, 1 to 100. Default 10. */
  maxSitemaps?: number;
  /** Largest sitemap, in bytes, for the body as sent and for its gunzipped text, 1 to 52,428,800. Default 10,000,000. */
  maxSitemapBytes?: number;
  /** Keep only entries and child sitemaps on the origin of the URL that answered, after redirects. Default true. */
  sameOrigin?: boolean;
  /** Keep only entries that start with one of these URL prefixes (0 to 100 strings of 1 to 2,048 characters). Default: all. */
  filterUrls?: string[];
  /** Read robots.txt once per host and skip disallowed pages ({@link loadSitemap}). Default true. */
  respectRobots?: boolean;
  /** Wait between page requests, 0 to 60,000 ms; a larger robots.txt `Crawl-delay` wins ({@link loadSitemap}). Default 200. */
  delayMs?: number;
  /** Longest wait between requests, 0 to 60,000 ms, whatever robots.txt asks for. Default 10,000. */
  maxDelayMs?: number;
  /** Skip a page that fails to load instead of failing ({@link loadSitemap}). Default true. */
  continueOnFailure?: boolean;
  /** Stops the load before the next request. */
  signal?: AbortSignal;
}

const MAX_LOC = 2048;
const MAX_LASTMOD = 64;

interface SitemapSettings {
  readonly transport: Transport;
  readonly maxUrls: number;
  readonly maxSitemaps: number;
  readonly maxSitemapBytes: number;
  readonly sameOrigin: boolean;
  readonly filterUrls: readonly string[];
}

function readSitemapSettings(options: object): SitemapSettings {
  const maxSitemapBytes = limit(options, "maxSitemapBytes", 10_000_000, 1, 52_428_800, "sitemap");
  const filter = field(options, "filterUrls");
  let filterUrls: string[] = [];
  if (filter !== undefined) {
    if (!Array.isArray(filter) || filter.length > 100) throw new WebSiteLoaderError("invalid_option", "sitemap");
    filterUrls = filter.map((entry: unknown, index: number) => {
      if (!Object.hasOwn(filter, index) || typeof entry !== "string" || entry.length < 1 || entry.length > MAX_LOC) throw new WebSiteLoaderError("invalid_option", "sitemap");
      return entry;
    });
  }
  return {
    transport: readTransport(options, "sitemap", maxSitemapBytes),
    maxUrls: limit(options, "maxUrls", 50, 1, 10_000, "sitemap"),
    maxSitemaps: limit(options, "maxSitemaps", 10, 1, 100, "sitemap"),
    maxSitemapBytes,
    sameOrigin: boolean(options, "sameOrigin", true, "sitemap"),
    filterUrls
  };
}

function absoluteLoc(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const loc = value.trim();
  if (loc.length < 1 || loc.length > MAX_LOC || (!loc.startsWith("http://") && !loc.startsWith("https://"))) return undefined;
  try {
    new URL(loc);
  } catch {
    return undefined;
  }
  return loc;
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

interface SitemapItem { loc?: string; lastmod?: string }

/** The `<url>` or `<sitemap>` entries of a sitemap document, read by local name so the namespace is optional. */
function parseSitemap(bytes: Uint8Array): { kind: "urlset" | "sitemapindex"; items: SitemapItem[] } {
  const stack: string[] = [];
  const items: SitemapItem[] = [];
  let kind: "urlset" | "sitemapindex" | undefined;
  let current: SitemapItem | undefined;
  let buffer = "";
  // An over-long <loc> or <lastmod> stops buffering and is dropped, so that one entry is skipped, not the file.
  let overlong = false;
  try {
    scanXml(bytes, {
      start(name) {
        const local = localName(name);
        if (stack.length === 0) {
          if (local !== "urlset" && local !== "sitemapindex") throw new Error("not a sitemap");
          kind = local;
        } else if (stack.length === 1 && (local === "url" || local === "sitemap")) {
          current = {};
        }
        stack.push(local);
        buffer = "";
        overlong = false;
      },
      text(chunk) {
        const top = stack[stack.length - 1];
        if (!overlong && stack.length === 3 && (top === "loc" || top === "lastmod")) {
          buffer += chunk;
          if (buffer.length > 4 * MAX_LOC) {
            overlong = true;
            buffer = "";
          }
        }
      },
      end() {
        const local = stack.pop();
        if (current !== undefined && stack.length === 2) {
          if (!overlong && local === "loc") current.loc = buffer.trim();
          else if (!overlong && local === "lastmod") current.lastmod = buffer.trim();
        } else if (current !== undefined && stack.length === 1 && (local === "url" || local === "sitemap")) {
          items.push(current);
          current = undefined;
        }
        buffer = "";
        overlong = false;
      }
    }, "sitemap");
  } catch {
    throw new WebSiteLoaderError("invalid_sitemap", "sitemap");
  }
  if (kind === undefined) throw new WebSiteLoaderError("invalid_sitemap", "sitemap");
  return { kind, items };
}

function sitemapText(bytes: Uint8Array, maxBytes: number): Uint8Array {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  try {
    return gunzipSync(bytes, { maxOutputLength: maxBytes });
  } catch (error) {
    if (typeof error === "object" && error !== null && Reflect.get(error, "code") === "ERR_BUFFER_TOO_LARGE") throw new WebSiteLoaderError("too_large", "sitemap");
    throw new WebSiteLoaderError("invalid_sitemap", "sitemap");
  }
}

async function sitemapEntries(sitemapUrl: string, settings: SitemapSettings): Promise<SitemapEntry[]> {
  const start = httpUrl(sitemapUrl, "sitemap");
  const { transport } = settings;
  const queue: string[] = [start];
  const seen = new Set<string>(queue);
  const entries: SitemapEntry[] = [];
  let fetched = 0;
  while (queue.length > 0 && fetched < settings.maxSitemaps) {
    const url = queue.shift()!;
    fetched++;
    const response = await fetchBytes(transport, url, "application/xml,text/xml,application/gzip,*/*;q=0.1");
    if (response.status < 200 || response.status >= 300) throw new WebSiteLoaderError("fetch_failed", "sitemap", response.status);
    const { kind, items } = parseSitemap(sitemapText(response.bytes, settings.maxSitemapBytes));
    const origin = originOf(response.url) ?? originOf(url);
    const allowed = (loc: string): boolean => !settings.sameOrigin || originOf(loc) === origin;
    for (const item of items) {
      const loc = absoluteLoc(item.loc);
      if (loc === undefined || !allowed(loc)) continue;
      if (kind === "sitemapindex") {
        if (!seen.has(loc)) {
          seen.add(loc);
          queue.push(loc);
        }
        continue;
      }
      if (settings.filterUrls.length > 0 && !settings.filterUrls.some((prefix) => loc.startsWith(prefix))) continue;
      const lastmod = item.lastmod !== undefined && item.lastmod.length > 0 && item.lastmod.length <= MAX_LASTMOD ? item.lastmod : undefined;
      entries.push({ loc, ...(lastmod === undefined ? {} : { lastmod }), sitemap: url });
      if (entries.length >= settings.maxUrls) return entries;
    }
  }
  return entries;
}

/**
 * Read the page URLs of a sitemap. A `<urlset>` gives its `<loc>` entries; a `<sitemapindex>` is followed
 * breadth-first, up to `maxSitemaps` files. A body that starts with the gzip magic bytes is gunzipped under
 * `maxSitemapBytes`. An entry whose `<loc>` is not an absolute http(s) URL is skipped. A DTD, malformed XML or a
 * document that is not a sitemap fails with `invalid_sitemap`.
 */
export async function loadSitemapUrls(sitemapUrl: string, options: SitemapLoaderOptions = {}): Promise<SitemapEntry[]> {
  const read = readOptions(options, "sitemap");
  boolean(read, "respectRobots", true, "sitemap");
  boolean(read, "continueOnFailure", true, "sitemap");
  limit(read, "delayMs", 200, 0, 60_000, "sitemap");
  limit(read, "maxDelayMs", 10_000, 0, 60_000, "sitemap");
  return sitemapEntries(sitemapUrl, readSitemapSettings(read));
}

/** Rules of a robots.txt, and the same rules each as a refusal, which asks whether one of them speaks of an address. */
interface RobotsPart { readonly rules: RobotsPolicy; readonly any: RobotsPolicy }

/** A policy's rules from the strongest to the weakest (a longer one first, then an `Allow`), sixteen in each part. */
function robotsParts(policy: RobotsPolicy): RobotsPart[] {
  const strongest = [...policy.rules].sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
  const parts: RobotsPart[] = [];
  for (let at = 0; at < strongest.length; at += 16) {
    const rules = strongest.slice(at, at + 16);
    parts.push({ rules: { ...policy, rules }, any: { ...policy, rules: rules.map((rule) => ({ ...rule, allow: false })) } });
  }
  return parts;
}

/** `robotsAllows`, with a turn for other work between the parts: the first part that speaks of the address decides. */
async function allowedByRobots(parts: readonly RobotsPart[], url: string, turn: () => Promise<void> | undefined): Promise<boolean> {
  for (const part of parts) {
    const wait = turn();
    if (wait !== undefined) await wait;
    if (!robotsAllows(part.any, url)) return robotsAllows(part.rules, url);
  }
  return true;
}

/**
 * Load every page a sitemap lists, in order, with `loadWebPage`. Each document keeps its page metadata and adds
 * `sitemap` and, when the entry has one, `lastmod`. robots.txt is read once per host (a missing or unreadable
 * one allows everything) and disallowed pages are skipped; requests are spaced by `delayMs` or a larger
 * `Crawl-delay`, capped at `maxDelayMs`. A page that fails to load is skipped unless `continueOnFailure` is false.
 */
export async function loadSitemap(sitemapUrl: string, options: SitemapLoaderOptions = {}): Promise<LoadedDocument[]> {
  const read = readOptions(options, "sitemap");
  const respectRobots = boolean(read, "respectRobots", true, "sitemap");
  const continueOnFailure = boolean(read, "continueOnFailure", true, "sitemap");
  const delayMs = limit(read, "delayMs", 200, 0, 60_000, "sitemap");
  const maxDelayMs = limit(read, "maxDelayMs", 10_000, 0, 60_000, "sitemap");
  const settings = readSitemapSettings(read);
  const { transport } = settings;
  const pageOptions: WebPageOptions = {
    fetch: (url, init) => transport.fetch(url, { ...init, signal: transport.signal === undefined ? init.signal : AbortSignal.any([init.signal, transport.signal]) }),
    timeoutMs: transport.timeoutMs,
    userAgent: transport.userAgent
  };
  const maxBytes = field(read, "maxBytes");
  const maxChars = field(read, "maxChars");
  if (maxBytes !== undefined) pageOptions.maxBytes = limit(read, "maxBytes", 0, 1, Number.MAX_SAFE_INTEGER, "sitemap");
  if (maxChars !== undefined) pageOptions.maxChars = limit(read, "maxChars", 0, 1, Number.MAX_SAFE_INTEGER, "sitemap");
  const entries = await sitemapEntries(sitemapUrl, settings);

  interface Robots { readonly parts: readonly RobotsPart[]; readonly crawlDelayMs?: number }
  const robots = new Map<string, Robots | undefined>();
  const robotsFor = async (url: string): Promise<Robots | undefined> => {
    const origin = originOf(url);
    if (!respectRobots || origin === undefined) return undefined;
    if (robots.has(origin)) return robots.get(origin);
    let policy: Robots | undefined;
    try {
      const response = await fetchBytes({ ...transport, maxBytes: Math.min(transport.maxBytes, 1_000_000) }, `${origin}/robots.txt`, "text/plain,*/*;q=0.1");
      if (response.status >= 200 && response.status < 300) {
        const read = parseRobots(new TextDecoder().decode(response.bytes), transport.userAgent);
        policy = { parts: robotsParts(read), ...(read.crawlDelayMs === undefined ? {} : { crawlDelayMs: read.crawlDelayMs }) };
      }
    } catch (error) {
      if (error instanceof WebSiteLoaderError && error.code === "aborted") throw error;
    }
    robots.set(origin, policy);
    return policy;
  };

  const docs: LoadedDocument[] = [];
  let first = true;
  const turn = takeTurns();
  for (const entry of entries) {
    // A page robots.txt disallows needs no request, so without this a long list of them leaves no turn for other work.
    const wait = turn();
    if (wait !== undefined) await wait;
    if (isAborted(transport.signal)) throw aborted("sitemap");
    const policy = await robotsFor(entry.loc);
    if (policy !== undefined && !(await allowedByRobots(policy.parts, entry.loc, turn))) continue;
    if (!first) await sleep(Math.min(Math.max(delayMs, policy?.crawlDelayMs ?? 0), maxDelayMs), transport.signal, "sitemap");
    first = false;
    try {
      for (const doc of await loadWebPage(entry.loc, pageOptions)) {
        docs.push({ pageContent: doc.pageContent, metadata: { ...doc.metadata, sitemap: entry.sitemap, ...(entry.lastmod === undefined ? {} : { lastmod: entry.lastmod }) } });
      }
    } catch (error) {
      if (isAborted(transport.signal)) throw aborted("sitemap");
      if (!continueOnFailure) throw error;
    }
  }
  return docs;
}

// ---------------------------------------------------------------------------------------------------------
// Firecrawl

/** One page as Firecrawl returns it, reduced to the fields the loader reads. */
export interface FirecrawlPage {
  markdown?: string;
  metadata?: { sourceURL?: string; url?: string; title?: string; description?: string; statusCode?: number };
}

/** A link from Firecrawl's map endpoint. */
export interface FirecrawlLink { url: string; title?: string; description?: string }

/**
 * The seam {@link loadFirecrawl} drives: {@link createFirecrawlClient} implements it over HTTP, and a test or
 * another SDK client can implement it directly.
 */
export interface FirecrawlClient {
  /** Scrape one page as markdown. */
  scrape(url: string, options: { onlyMainContent: boolean; signal?: AbortSignal }): Promise<FirecrawlPage>;
  /** Start a crawl and return its job id. */
  startCrawl(url: string, options: { limit: number; maxDiscoveryDepth: number; onlyMainContent: boolean; signal?: AbortSignal }): Promise<{ id: string }>;
  /** Read a crawl job by id, or the next page of its data by the `next` URL a completed status gave. */
  crawlStatus(idOrNext: string, options: { signal?: AbortSignal }): Promise<{ status: string; data: FirecrawlPage[]; next?: string }>;
  /** List the links Firecrawl finds on a site. */
  map(url: string, options: { limit: number; signal?: AbortSignal }): Promise<{ links: FirecrawlLink[] }>;
}

/**
 * The part of `fetch` the Firecrawl client uses. The global `fetch` satisfies it. `redirect: "error"` makes a
 * redirect fail, so the key cannot be carried off `baseUrl`.
 */
export type FirecrawlFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect: "error" }
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

/** Options for {@link createFirecrawlClient}. */
export interface FirecrawlClientOptions {
  /** The Firecrawl API key, printable ASCII without spaces. It is sent only to `baseUrl`, as a bearer token. */
  apiKey: string;
  /** The API root. Default `https://api.firecrawl.dev/v2`. */
  baseUrl?: string;
  /** The transport. Default `globalThis.fetch`. */
  fetch?: FirecrawlFetch;
  /** Milliseconds one request may take, 1 to 2,147,483,647. Default 30,000. */
  timeoutMs?: number;
  /** Largest response body, in bytes, 1 to 67,108,864. Default 16,000,000. */
  maxResponseBytes?: number;
}

/** Options for {@link loadFirecrawl}. Pass exactly one of `apiKey` and `client`. */
export interface FirecrawlLoaderOptions extends Omit<FirecrawlClientOptions, "apiKey"> {
  /** A Firecrawl API key, used to build the HTTP client. It is not read from the environment. */
  apiKey?: string;
  /** A client to drive instead of the HTTP one. */
  client?: FirecrawlClient;
  /** `scrape` one page (default), `crawl` a site, or `map` its links. */
  mode?: "scrape" | "crawl" | "map";
  /** Most pages a crawl keeps, and the `limit` of a crawl or map, 1 to 1,000. Default 10: crawls spend credits. */
  maxPages?: number;
  /** Link depth of a crawl, 0 to 10. Default 1. */
  maxDepth?: number;
  /** Ask for the main content of a page only. Default true. */
  onlyMainContent?: boolean;
  /** Milliseconds between crawl status polls, 0 to 60,000. Default 2,000. */
  pollIntervalMs?: number;
  /** Most crawl status calls, `next` pages included, 1 to 1,000. Default 150. */
  maxPolls?: number;
  /** Most milliseconds a crawl may take, 1 to 3,600,000. Default 300,000. */
  maxWaitMs?: number;
  /** Largest markdown of one page, in characters. Default 16,000,000. */
  maxChars?: number;
  /** Stops the load before the next request or poll. */
  signal?: AbortSignal;
}

const FIRECRAWL = "firecrawl";
const DEFAULT_FIRECRAWL_BASE = "https://api.firecrawl.dev/v2";

function isKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 1024) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return false;
  }
  return true;
}

function isJobId(value: string): boolean {
  if (value.length < 1 || value.length > 200) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95)) return false;
  }
  return true;
}

function member(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

function projectPage(value: unknown): FirecrawlPage {
  const markdown = member(value, "markdown");
  const meta = member(value, "metadata");
  const metadata: NonNullable<FirecrawlPage["metadata"]> = {};
  for (const key of ["sourceURL", "url", "title", "description"] as const) {
    const v = member(meta, key);
    if (typeof v === "string") metadata[key] = v;
  }
  const statusCode = member(meta, "statusCode");
  if (typeof statusCode === "number" && Number.isFinite(statusCode)) metadata.statusCode = statusCode;
  return { ...(typeof markdown === "string" ? { markdown } : {}), ...(Object.keys(metadata).length > 0 ? { metadata } : {}) };
}

/**
 * Create a Firecrawl client over HTTP (API v2: `POST /scrape`, `POST /crawl`, `GET /crawl/{id}`, `POST /map`).
 * The key goes only to `baseUrl`, as a bearer token. A `next` URL is followed only on the same origin, under
 * `baseUrl`'s path and `/crawl/`. A response is parsed only after its byte cap. A non-2xx answer or
 * `success: false` is `provider_failed` with the HTTP status; the provider's message is dropped.
 */
export function createFirecrawlClient(options: FirecrawlClientOptions): FirecrawlClient {
  const read = readOptions(options, FIRECRAWL);
  const apiKey = field(read, "apiKey");
  if (!isKey(apiKey)) throw new WebSiteLoaderError("invalid_option", FIRECRAWL);
  const rawBase = field(read, "baseUrl") ?? DEFAULT_FIRECRAWL_BASE;
  let base: URL;
  try {
    if (typeof rawBase !== "string" || rawBase.length > 512 || (!rawBase.startsWith("http://") && !rawBase.startsWith("https://"))) throw new Error("base");
    base = new URL(rawBase);
    if (base.username !== "" || base.password !== "" || base.search !== "" || base.hash !== "") throw new Error("base");
  } catch {
    throw new WebSiteLoaderError("invalid_option", FIRECRAWL);
  }
  const basePath = base.pathname.endsWith("/") ? base.pathname.slice(0, -1) : base.pathname;
  const root = `${base.origin}${basePath}`;
  const injected = field(read, "fetch");
  if (injected !== undefined && typeof injected !== "function") throw new WebSiteLoaderError("invalid_option", FIRECRAWL);
  const timeoutMs = limit(read, "timeoutMs", 30_000, 1, 2_147_483_647, FIRECRAWL);
  const maxResponseBytes = limit(read, "maxResponseBytes", 16_000_000, 1, 67_108_864, FIRECRAWL);

  const request = async (method: "GET" | "POST", url: string, body: Record<string, unknown> | undefined, outer: AbortSignal | undefined): Promise<unknown> => {
    if (isAborted(outer)) throw aborted(FIRECRAWL);
    const transport = (injected ?? globalThis.fetch) as FirecrawlFetch;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
    const stopped = (): WebSiteLoaderError => (isAborted(outer) ? aborted(FIRECRAWL) : new WebSiteLoaderError("timeout", FIRECRAWL));
    const settle = <T>(work: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
      if (signal.aborted) {
        reject(stopped());
        return;
      }
      const onAbort = (): void => reject(stopped());
      signal.addEventListener("abort", onAbort, { once: true });
      work.then(
        (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
        (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); }
      );
    });
    const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let status: number;
    let ok: boolean;
    let raw: string;
    try {
      const response = await settle(Promise.resolve().then(() => transport(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal, redirect: "error" })));
      status = response.status;
      ok = response.ok;
      raw = await settle(Promise.resolve().then(() => response.text()));
    } catch (error) {
      if (error instanceof WebSiteLoaderError) throw error;
      if (signal.aborted) throw stopped();
      throw new WebSiteLoaderError("fetch_failed", FIRECRAWL);
    }
    if (!ok) throw new WebSiteLoaderError("provider_failed", FIRECRAWL, status);
    if (Buffer.byteLength(raw) > maxResponseBytes) throw new WebSiteLoaderError("too_large", FIRECRAWL);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new WebSiteLoaderError("invalid_response", FIRECRAWL);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new WebSiteLoaderError("invalid_response", FIRECRAWL);
    if (member(parsed, "success") === false) throw new WebSiteLoaderError("provider_failed", FIRECRAWL, status);
    return parsed;
  };

  const statusUrl = (target: string): string => {
    if (!target.includes("://")) {
      if (!isJobId(target)) throw new WebSiteLoaderError("invalid_response", FIRECRAWL);
      return `${root}/crawl/${encodeURIComponent(target)}`;
    }
    let next: URL;
    try {
      next = new URL(target);
    } catch {
      throw new WebSiteLoaderError("invalid_response", FIRECRAWL);
    }
    if (next.origin !== base.origin || next.username !== "" || next.password !== "" || !next.pathname.startsWith(`${basePath}/crawl/`)) throw new WebSiteLoaderError("invalid_response", FIRECRAWL);
    return next.href;
  };

  return {
    async scrape(url, opts) {
      const answer = await request("POST", `${root}/scrape`, { url, formats: ["markdown"], onlyMainContent: opts.onlyMainContent }, opts.signal);
      return projectPage(member(answer, "data"));
    },
    async startCrawl(url, opts) {
      const answer = await request("POST", `${root}/crawl`, {
        url, limit: opts.limit, maxDiscoveryDepth: opts.maxDiscoveryDepth, scrapeOptions: { formats: ["markdown"], onlyMainContent: opts.onlyMainContent }
      }, opts.signal);
      const id = member(answer, "id");
      if (typeof id !== "string" || !isJobId(id)) throw new WebSiteLoaderError("invalid_response", FIRECRAWL);
      return { id };
    },
    async crawlStatus(idOrNext, opts) {
      const answer = await request("GET", statusUrl(idOrNext), undefined, opts.signal);
      const status = member(answer, "status");
      const data = member(answer, "data");
      const next = member(answer, "next");
      if (typeof status !== "string") throw new WebSiteLoaderError("invalid_response", FIRECRAWL);
      return { status, data: Array.isArray(data) ? data.map(projectPage) : [], ...(typeof next === "string" && next !== "" ? { next } : {}) };
    },
    async map(url, opts) {
      const answer = await request("POST", `${root}/map`, { url, limit: opts.limit }, opts.signal);
      const links = member(answer, "links");
      if (!Array.isArray(links)) throw new WebSiteLoaderError("invalid_response", FIRECRAWL);
      const out: FirecrawlLink[] = [];
      for (const link of links) {
        const target = member(link, "url");
        if (typeof target !== "string") continue;
        const title = member(link, "title");
        const description = member(link, "description");
        out.push({ url: target, ...(typeof title === "string" ? { title } : {}), ...(typeof description === "string" ? { description } : {}) });
      }
      return { links: out };
    }
  };
}

function isClient(value: unknown): value is FirecrawlClient {
  return typeof value === "object" && value !== null
    && ["scrape", "startCrawl", "crawlStatus", "map"].every((name) => typeof Reflect.get(value, name) === "function");
}

/**
 * Load a site through Firecrawl. `scrape` (default) gives one markdown document; `crawl` starts a job, polls
 * its status every `pollIntervalMs` until it completes, follows `next` pages of data and keeps at most
 * `maxPages` pages; `map` gives one document per link, its URL as the content. A page document's content is its
 * markdown and its metadata holds `source` (the page's `sourceURL`, else `url`, else the input URL), and `title`
 * and `statusCode` when given; a page with no markdown is skipped. Every call spends Firecrawl credits.
 */
export async function loadFirecrawl(url: string, options: FirecrawlLoaderOptions): Promise<LoadedDocument[]> {
  const read = readOptions(options, FIRECRAWL);
  const target = httpUrl(url, FIRECRAWL);
  const apiKey = field(read, "apiKey");
  const given = field(read, "client");
  if ((apiKey === undefined) === (given === undefined)) throw new WebSiteLoaderError("invalid_option", FIRECRAWL);
  if (given !== undefined && !isClient(given)) throw new WebSiteLoaderError("invalid_option", FIRECRAWL);
  const mode = field(read, "mode") ?? "scrape";
  if (mode !== "scrape" && mode !== "crawl" && mode !== "map") throw new WebSiteLoaderError("invalid_option", FIRECRAWL);
  const maxPages = limit(read, "maxPages", 10, 1, 1000, FIRECRAWL);
  const maxDepth = limit(read, "maxDepth", 1, 0, 10, FIRECRAWL);
  const onlyMainContent = boolean(read, "onlyMainContent", true, FIRECRAWL);
  const pollIntervalMs = limit(read, "pollIntervalMs", 2000, 0, 60_000, FIRECRAWL);
  const maxPolls = limit(read, "maxPolls", 150, 1, 1000, FIRECRAWL);
  const maxWaitMs = limit(read, "maxWaitMs", 300_000, 1, 3_600_000, FIRECRAWL);
  const maxChars = limit(read, "maxChars", 16_000_000, 1, Number.MAX_SAFE_INTEGER, FIRECRAWL);
  const signal = signalOption(read, FIRECRAWL);
  const client = given !== undefined
    ? given
    : createFirecrawlClient({
      apiKey: apiKey as string,
      ...(field(read, "baseUrl") === undefined ? {} : { baseUrl: field(read, "baseUrl") as string }),
      ...(field(read, "fetch") === undefined ? {} : { fetch: field(read, "fetch") as FirecrawlFetch }),
      ...(field(read, "timeoutMs") === undefined ? {} : { timeoutMs: field(read, "timeoutMs") as number }),
      ...(field(read, "maxResponseBytes") === undefined ? {} : { maxResponseBytes: field(read, "maxResponseBytes") as number })
    });
  const withSignal = signal === undefined ? {} : { signal };
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    if (isAborted(signal)) throw aborted(FIRECRAWL);
    try {
      return await work();
    } catch (error) {
      if (error instanceof WebSiteLoaderError) throw error;
      if (isAborted(signal)) throw aborted(FIRECRAWL);
      throw new WebSiteLoaderError("provider_failed", FIRECRAWL);
    }
  };
  const documents = (pages: readonly FirecrawlPage[]): LoadedDocument[] => {
    const docs: LoadedDocument[] = [];
    for (const page of pages) {
      const markdown = page.markdown;
      if (markdown === undefined || markdown.trim() === "") continue;
      if (markdown.length > maxChars) throw new WebSiteLoaderError("too_large", FIRECRAWL);
      const meta = page.metadata;
      const sourceUrl = member(meta, "sourceURL");
      const pageUrl = member(meta, "url");
      const title = member(meta, "title");
      const statusCode = member(meta, "statusCode");
      docs.push({
        pageContent: markdown,
        metadata: {
          source: typeof sourceUrl === "string" ? sourceUrl : typeof pageUrl === "string" ? pageUrl : target,
          ...(typeof title === "string" ? { title } : {}),
          ...(typeof statusCode === "number" ? { statusCode } : {})
        }
      });
    }
    return docs;
  };

  if (mode === "scrape") return documents([await guard(() => client.scrape(target, { onlyMainContent, ...withSignal }))]);
  if (mode === "map") {
    const { links } = await guard(() => client.map(target, { limit: maxPages, ...withSignal }));
    return links.slice(0, maxPages).map((link) => ({
      pageContent: link.url,
      metadata: { source: link.url, ...(link.title === undefined ? {} : { title: link.title }), ...(link.description === undefined ? {} : { description: link.description }) }
    }));
  }

  const { id } = await guard(() => client.startCrawl(target, { limit: maxPages, maxDiscoveryDepth: maxDepth, onlyMainContent, ...withSignal }));
  const began = Date.now();
  const pages: FirecrawlPage[] = [];
  let at = id;
  for (let polls = 0; ; ) {
    if (polls >= maxPolls || Date.now() - began > maxWaitMs) throw new WebSiteLoaderError("timeout", FIRECRAWL);
    const current = at;
    const state = await guard(() => client.crawlStatus(current, withSignal));
    polls++;
    if (state.status === "failed" || state.status === "cancelled") throw new WebSiteLoaderError("crawl_failed", FIRECRAWL);
    if (state.status !== "completed") {
      await sleep(pollIntervalMs, signal, FIRECRAWL);
      at = id;
      continue;
    }
    pages.push(...state.data);
    if (pages.length >= maxPages || state.next === undefined) break;
    at = state.next;
  }
  return documents(pages.slice(0, maxPages));
}
