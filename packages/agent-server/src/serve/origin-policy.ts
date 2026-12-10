// Which browser origins may call the agent server, and the CORS answers they get: one concern. A request
// with no Origin (a script, curl, another server) passes. A page served by this server (`--studio`) is
// same-origin: its Origin names the Host it called. A page on another origin must be named with
// `--allow-origin`; it gets CORS headers without credentials. Every other origin is refused with 403
// before anything else runs. The bearer token is required either way: an origin decision never replaces it.
// langgraph.json `http.cors` only extends this: its origins join the `--allow-origin` ones (a flag is never narrowed),
// its regex is matched against the whole origin, its methods, headers and max_age extend the defaults, and a wildcard
// origin is answered with the origin itself and never with credentials. Credentials go only to an origin named one by
// one; a policy built with credentials and a wildcard origin or an origin regex throws.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { StudioLangGraphCors } from "@omega/studio";
import {
  normalizeStudioOrigin, STUDIO_CORS_EXPOSED_HEADERS, STUDIO_CORS_METHODS, STUDIO_CORS_REQUEST_HEADERS
} from "@omega/studio-protocol";

const PREFLIGHT_MAX_AGE_SECONDS = 600;
/** An Origin longer than this never reaches the configured regex (it runs before authentication; bounds backtracking input). */
const MAX_ORIGIN_REGEX_INPUT = 2048;
/**
 * Studio's headers plus A2A's (the A2A-Version and A2A-Extensions negotiation headers and card revalidation, ETag) and
 * the LangGraph mount's `x-api-key` (a browser LangGraph client's bearer). x-api-key is never an exposed header.
 */
const SERVE_CORS_REQUEST_HEADERS = [...STUDIO_CORS_REQUEST_HEADERS, "a2a-version", "a2a-extensions", "if-none-match", "x-api-key", "x-request-id"] as const;
const SERVE_CORS_EXPOSED_HEADERS = [...STUDIO_CORS_EXPOSED_HEADERS, "etag", "content-location", "a2a-extensions", "x-request-id"] as const;

/** `none`: no Origin; `same`: this server's own page; `cross`: an allowed origin; `refused`: anything else. */
export type OriginDecision =
  | { readonly kind: "none" }
  | { readonly kind: "same"; readonly origin: string }
  | { readonly kind: "cross"; readonly origin: string }
  | { readonly kind: "refused"; readonly origin: string };

export class ServeOriginPolicy {
  private readonly allowed: ReadonlySet<string>;
  private readonly wildcard: boolean;
  private readonly regex: RegExp | undefined;
  private readonly credentialed: ReadonlySet<string>;

  /** `origins` are `--allow-origin` values: a bare scheme://host[:port] each. `cors` is langgraph.json's `http.cors`. */
  constructor(origins: readonly string[] = [], private readonly cors: StudioLangGraphCors = {}) {
    const named = (cors.allowOrigins ?? []).filter((origin) => origin !== "*").map(normalizeStudioOrigin);
    this.wildcard = (cors.allowOrigins ?? []).includes("*");
    if (cors.allowCredentials === true && (this.wildcard || cors.allowOriginRegex !== undefined)) {
      throw new Error("CORS allows credentials only for origins named one by one: not for every origin, nor with an origin regex.");
    }
    this.regex = cors.allowOriginRegex === undefined ? undefined : new RegExp(`^(?:${cors.allowOriginRegex})$`, "u");
    this.allowed = new Set([...origins.map(normalizeStudioOrigin), ...named]);
    this.credentialed = cors.allowCredentials === true ? new Set(named) : new Set();
  }

  get origins(): readonly string[] { return [...this.allowed]; }

  decide(req: IncomingMessage): OriginDecision {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (origin === undefined) return { kind: "none" };
    let normalized: string;
    try { normalized = normalizeStudioOrigin(origin); } catch { return { kind: "refused", origin }; }
    const host = typeof req.headers.host === "string" ? req.headers.host.toLowerCase() : undefined;
    if (host !== undefined && new URL(normalized).host === host) return { kind: "same", origin: normalized };
    if (this.allowed.has(normalized) || this.wildcard || (this.regex !== undefined && normalized.length <= MAX_ORIGIN_REGEX_INPUT && this.regex.test(normalized))) return { kind: "cross", origin: normalized };
    return { kind: "refused", origin };
  }

  /** The CORS headers an allowed origin needs on an actual response. */
  corsHeaders(origin: string): Record<string, string> {
    return {
      "access-control-allow-origin": origin,
      "access-control-expose-headers": [...new Set([...SERVE_CORS_EXPOSED_HEADERS, ...(this.cors.exposeHeaders ?? [])])].join(", "),
      ...this.credentials(origin),
      vary: "origin"
    };
  }

  /** Whether an allowed origin may use credentials (cookies): one langgraph.json names one by one. */
  allowsCredentials(origin: string): boolean { return this.credentialed.has(origin); }

  /** `allow-credentials` only for an origin langgraph.json names one by one, never through a wildcard or a regex. */
  private credentials(origin: string): Record<string, string> {
    return this.credentialed.has(origin) ? { "access-control-allow-credentials": "true" } : {};
  }

  /** Answers an allowed origin's preflight: 204 with what it may send, and private network access when asked. */
  preflight(req: IncomingMessage, res: ServerResponse, origin: string): void {
    const headers: Record<string, string> = {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": [...new Set([...STUDIO_CORS_METHODS, ...(this.cors.allowMethods ?? [])])].join(", "),
      "access-control-allow-headers": [...new Set([...SERVE_CORS_REQUEST_HEADERS, ...(this.cors.allowHeaders ?? [])])].join(", "),
      "access-control-max-age": String(this.cors.maxAge ?? PREFLIGHT_MAX_AGE_SECONDS),
      ...this.credentials(origin),
      vary: "origin, access-control-request-method, access-control-request-headers, access-control-request-private-network"
    };
    if (String(req.headers["access-control-request-private-network"] ?? "").toLowerCase() === "true") {
      headers["access-control-allow-private-network"] = "true";
    }
    res.writeHead(204, headers);
    res.end();
  }
}
