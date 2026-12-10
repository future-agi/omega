// The Studio page: `GET /` (and `/index.html`) serves the built page from `@omega/studio-ui` (dist/app) with a
// fresh CSP nonce on every response and no caching; `GET /assets/{file}` serves its content-hashed script and
// style files, cached forever. Only files the build's asset manifest lists are served (no path is ever joined
// from the URL). The page loads nothing from any other host: the policy allows this origin and the nonce only.
// The page may frame only its own origin (the sandboxed component document, entry-ui.ts).
// Framing: no origin may frame the page (`frame-ancestors 'none'` and `X-Frame-Options: DENY`) unless omega dev
// was told which may (`--embed-origin`, or the Future AGI app when configured); then exactly those, named in
// the CSP and in the page's `studio-embedders` meta, which is the only list the page takes a key from.

import { createHash, randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import type { StudioUiApp } from "@omega/studio-ui";
import { StudioProtocolError } from "@omega/studio-protocol";
import type { StudioRoute, StudioRouteContext } from "./route.js";

type StudioUiModule = typeof import("@omega/studio-ui");
let studioUiModule: Promise<StudioUiModule | undefined> | undefined;
function loadStudioUi(): Promise<StudioUiModule | undefined> {
  if (studioUiModule === undefined) {
    // Lazy-load @omega/studio-ui so CLI commands (--help, deploy, update) never crash when studio-ui/dist is unbuilt.
    studioUiModule = import("@omega/studio-ui").catch(() => undefined);
  }
  return studioUiModule;
}

/** `frame-ancestors`: 'none', or exactly the origins allowed to frame the page (already normalized). */
export function studioFrameAncestors(embedders: readonly string[]): string {
  return `frame-ancestors ${embedders.length === 0 ? "'none'" : embedders.join(" ")}`;
}

/** The page's Content-Security-Policy: scripts and styles only with this response's nonce or from this origin. */
export function studioPageCsp(nonce: string, embedders: readonly string[] = []): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'self' 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    studioFrameAncestors(embedders)
  ].join("; ");
}

const BASE_HEADERS = {
  "cache-control": "no-cache",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin"
} as const;

/** The page's headers besides its CSP: `X-Frame-Options: DENY` stays unless some origin may frame it. */
export function studioPageHeaders(embedders: readonly string[]): Record<string, string> {
  return embedders.length === 0 ? { ...BASE_HEADERS, "x-frame-options": "DENY" } : { ...BASE_HEADERS };
}

const NOT_BUILT = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Omega Studio</title></head>
<body><h1>The Studio page is not built</h1>
<p>Build it with <code>pnpm --filter @omega/studio-ui build</code>, then reload. The API at /studio/v1 works without it.</p></body></html>`;

/** The built page; overridable so tests can point at a directory without touching the real build. */
let locateOverride: (() => StudioUiApp | undefined) | undefined;
export function setStudioUiLocatorForTests(locator: () => StudioUiApp | undefined): () => void {
  const previous = locateOverride;
  locateOverride = locator;
  return () => { locateOverride = previous; };
}

async function servePage({ reply, state }: StudioRouteContext): Promise<void> {
  const ui = await loadStudioUi();
  const app = locateOverride !== undefined ? locateOverride() : ui?.findStudioUiApp();
  if (app === undefined || ui === undefined) {
    reply.html(503, NOT_BUILT, { ...studioPageHeaders([]), "content-security-policy": "default-src 'none'" });
    return;
  }
  const embedders = state.embedders;
  const nonce = randomBytes(18).toString("base64");
  // Under omega serve the key card names the token file it reads (or OMEGA_SERVE_TOKEN): a path, not the token.
  const html = ui.studioUiPageHtml(app.indexHtml, { nonce, embedders, ...(state.serveTokenSource === undefined ? {} : { serveToken: state.serveTokenSource }) });
  reply.html(200, html, { ...studioPageHeaders(embedders), "content-security-policy": studioPageCsp(nonce, embedders) }, writeStudioStatic);
}

async function serveAsset({ params, res }: StudioRouteContext): Promise<void> {
  const app = locateOverride !== undefined ? locateOverride() : (await loadStudioUi())?.findStudioUiApp();
  const found = app?.asset(params.file ?? "");
  if (found === undefined) throw new StudioProtocolError("not_found", "route not found", 404);
  // These are the manifest's own build bytes, not project data; rewriting a bundle could break it.
  return writeStudioStatic(res, found.body, {
    "content-type": found.file.contentType,
    "cache-control": "public, max-age=31536000, immutable",
    "x-content-type-options": "nosniff"
  }, "asset");
}

type Coding = "br" | "gzip" | "identity";
const gzip = promisify(zlib.gzip);
const brotli = typeof zlib.brotliCompress === "function" ? promisify(zlib.brotliCompress) : undefined;
const codings: readonly Coding[] = brotli ? ["br", "gzip", "identity"] : ["gzip", "identity"];
const MIN_BYTES = 512;

function selectCoding(accept: string | undefined, compressible: boolean): Coding | undefined {
  if (!accept) return "identity";
  const weights = new Map<string, number>();
  for (const item of accept.toLowerCase().split(",")) {
    const match = /^\s*(br|gzip|identity|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/.exec(item);
    if (match) weights.set(match[1]!, Number(match[2] ?? 1));
  }
  const wildcard = weights.get("*");
  let best: Coding | undefined;
  let bestWeight = 0;
  for (const coding of codings) {
    if (coding !== "identity" && !compressible) continue;
    const weight = weights.get(coding) ?? (coding === "identity" ? 0 : wildcard ?? 0);
    if (weight > bestWeight) { best = coding; bestWeight = weight; }
  }
  // Implicit identity is the fallback, unless explicitly excluded (RFC 9110 §12.5.3).
  return best ?? ((weights.get("identity") ?? wildcard) === 0 ? undefined : "identity");
}

interface Variants { readonly etag: string; readonly encoded: Map<Coding, Promise<Buffer>> }
// The manifest loader reuses each asset Buffer; replacing the build releases its variants too.
const assets = new WeakMap<Buffer, Variants>();

async function writeStudioStatic(res: ServerResponse, body: Buffer, headers: Record<string, string>, kind: "page" | "asset" = "page"): Promise<void> {
  const request = res.req.headers;
  const type = headers["content-type"] ?? "";
  const compressible = body.length >= MIN_BYTES && /^(?:text\/|application\/(?:javascript|json)(?:;|$))/.test(type);
  const coding = selectCoding(request["accept-encoding"], compressible);
  // A cached response to a navigation without Origin cannot supply another origin's CORS headers.
  const vary = new Set(String(res.getHeader("vary") ?? "").toLowerCase().split(/\s*,\s*/).filter(Boolean));
  res.setHeader("vary", [...vary.add("origin").add("accept-encoding")].join(", "));
  if (!coding) {
    res.writeHead(406, { ...headers, "cache-control": "no-store", "content-length": "0" });
    res.end();
    return;
  }
  let variants: Variants | undefined;
  if (kind === "asset") {
    variants = assets.get(body);
    if (!variants) {
      variants = { etag: `W/"${createHash("sha256").update(body).digest("base64url")}"`, encoded: new Map() };
      assets.set(body, variants);
    }
    const { etag } = variants;
    res.setHeader("etag", etag);
    // If-Match uses strong comparison, so only its wildcard can match a weak validator.
    const match = request["if-match"];
    if (match !== undefined && match.trim() !== "*") {
      res.writeHead(412, { ...headers, "cache-control": "no-store", "content-length": "0" });
      res.end();
      return;
    }
    const tags = request["if-none-match"];
    if (tags?.trim() === "*" || tags?.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag.slice(2))) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  let wire = body;
  if (coding !== "identity") {
    let pending = variants?.encoded.get(coding);
    if (!pending) {
      pending = coding === "br" && brotli ? brotli(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }) : gzip(body);
      variants?.encoded.set(coding, pending);
    }
    try { wire = await pending; }
    catch (error) {
      if (variants?.encoded.get(coding) === pending) variants.encoded.delete(coding);
      throw error;
    }
    if (res.destroyed) return;
    res.setHeader("content-encoding", coding);
  }
  res.writeHead(200, { ...headers, "content-length": String(wire.length) });
  res.end(wire);
}

export const uiAssetRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/", group: "ui", handle: servePage },
  { method: "GET", path: "/index.html", group: "ui", handle: servePage },
  { method: "GET", path: "/assets/{file}", group: "ui", handle: serveAsset }
];
