// Which browser origins may call Studio, and the CORS answers they get: one concern. The page Studio
// serves is same-origin and needs nothing. A page on another origin (a local tool, a notebook) must be
// named with `--allow-origin`; it then gets CORS headers without credentials, and its preflight is
// answered 204 with `Access-Control-Allow-Private-Network: true` when the browser asks for private network
// access. Every other origin is refused with 403 before anything else runs. An origin that may only FRAME the
// page (`--embed-origin`) gets no CORS on API requests: its browser may only ask, before loading the page into
// a frame from a public or https page, whether this loopback server agrees (Private Network Access); that
// preflight is answered for the page and the API document only, and nothing else from that origin is.

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  normalizeStudioOrigin, STUDIO_CORS_EXPOSED_HEADERS, STUDIO_CORS_METHODS, STUDIO_CORS_REQUEST_HEADERS
} from "@omega/studio-protocol";

const PREFLIGHT_MAX_AGE_SECONDS = 600;

export class StudioOriginPolicy {
  private readonly allowed: Set<string>;
  private readonly framing: ReadonlySet<string>;

  /** `origins` are `--allow-origin` values, `embedders` the origins that may frame the page; each a bare scheme://host[:port]. */
  constructor(origins: readonly string[] = [], embedders: readonly string[] = []) {
    this.allowed = new Set(origins.map(normalizeStudioOrigin));
    this.framing = new Set(embedders.map(normalizeStudioOrigin));
  }

  /** Admit one origin for this policy instance only; never changes framing, key checks or persisted configuration. */
  allowRuntime(origin: string): void { this.allowed.add(normalizeStudioOrigin(origin)); }

  get origins(): readonly string[] { return [...this.allowed]; }
  get embedders(): readonly string[] { return [...this.framing]; }

  /** The normalized origin when it may frame the page, else undefined. */
  embeds(origin: string): string | undefined {
    let normalized: string;
    try { normalized = normalizeStudioOrigin(origin); } catch { return undefined; }
    return this.framing.has(normalized) ? normalized : undefined;
  }

  /**
   * Answers a framing origin's private-network preflight for loading the page (a navigation, credentials
   * included by the browser; Studio sets no cookie): 204, that origin exactly, GET and HEAD, and PNA allowed.
   */
  pageLoadPreflight(res: ServerResponse, origin: string): void {
    res.writeHead(204, {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, HEAD",
      "access-control-allow-credentials": "true",
      "access-control-allow-private-network": "true",
      "access-control-max-age": String(PREFLIGHT_MAX_AGE_SECONDS),
      vary: "origin, access-control-request-method, access-control-request-private-network"
    });
    res.end();
  }

  /** The normalized origin when it is on the allowlist, else undefined. */
  allows(origin: string): string | undefined {
    let normalized: string;
    try { normalized = normalizeStudioOrigin(origin); } catch { return undefined; }
    return this.allowed.has(normalized) ? normalized : undefined;
  }

  /** Adds the CORS response headers an allowlisted origin needs on an actual request. */
  decorate(res: ServerResponse, origin: string): void {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("access-control-expose-headers", STUDIO_CORS_EXPOSED_HEADERS.join(", "));
    res.setHeader("vary", "origin");
  }

  /** Answers an allowlisted origin's preflight: 204 with what it may send, and PNA when asked. */
  preflight(req: IncomingMessage, res: ServerResponse, origin: string): void {
    const headers: Record<string, string> = {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": STUDIO_CORS_METHODS.join(", "),
      "access-control-allow-headers": STUDIO_CORS_REQUEST_HEADERS.join(", "),
      "access-control-max-age": String(PREFLIGHT_MAX_AGE_SECONDS),
      vary: "origin, access-control-request-method, access-control-request-headers, access-control-request-private-network"
    };
    if (String(req.headers["access-control-request-private-network"] ?? "").toLowerCase() === "true") {
      headers["access-control-allow-private-network"] = "true";
    }
    res.writeHead(204, headers);
    res.end();
  }
}
