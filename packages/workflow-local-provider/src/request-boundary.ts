import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

/**
 * The request boundary of the workflow providers' HTTP server. The server binds 127.0.0.1, but a web
 * page in the operator's browser can still send it a cross-site "simple" POST, and a DNS-rebinding
 * page can reach it under a foreign host name. So every request must name this server in `Host`,
 * carry no `Origin` outside the allowlist, and (on the job routes) present the provider's bearer
 * token; a POST must be `application/json` and fit the body cap.
 */

/** The request body cap when `maxRequestBytes` is not given: 8 MiB, the bridge's own reply cap. */
export const DEFAULT_MAX_REQUEST_BYTES = 8 * 1024 * 1024;
/** The fewest characters a configured `token` may have. */
export const MIN_PROVIDER_TOKEN_LENGTH = 16;

// RFC 6750 b64token: the characters a bearer token may carry in an Authorization header.
const BEARER_TOKEN_PATTERN = /^[A-Za-z0-9\-._~+/]+=*$/;

export interface ProviderRequestBoundaryConfig {
  readonly token?: string;
  readonly allowedOrigins?: readonly string[];
  readonly maxRequestBytes?: number;
}

export interface ProviderRequestBoundary {
  readonly token: string;
  readonly allowedOrigins: ReadonlySet<string>;
  readonly maxRequestBytes: number;
}

/**
 * The rule a refusal names in its `code`, in the answer's JSON body beside `status: "failed"` and the
 * reason in `output`. The conformance checks of `requestBoundary` expect four of them, each with its
 * status: `content_type_not_json` (415), `origin_not_allowed` (403), `host_not_allowed` (421) and
 * `body_too_large` (413).
 */
export type ProviderRefusalCode =
  | "token_required"
  | "origin_not_allowed"
  | "host_not_allowed"
  | "content_type_not_json"
  | "body_too_large"
  | "body_not_json"
  | "body_not_object";

/** A refused request: the HTTP status, the `code` that names the rule, and the reason the response states. */
export class ProviderRequestRefusedError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: ProviderRefusalCode,
    message: string,
    readonly headers: Readonly<Record<string, string>> = {}
  ) {
    super(message);
    this.name = "ProviderRequestRefusedError";
  }
}

/** Validate the boundary options and mint the token when none is configured. Throws on a bad option. */
export function resolveProviderRequestBoundary(config: ProviderRequestBoundaryConfig): ProviderRequestBoundary {
  const token = config.token ?? randomBytes(32).toString("base64url");
  if (typeof token !== "string" || token.length < MIN_PROVIDER_TOKEN_LENGTH || !BEARER_TOKEN_PATTERN.test(token)) {
    throw new TypeError(
      `Workflow provider token must be at least ${MIN_PROVIDER_TOKEN_LENGTH} characters of A-Z, a-z, 0-9 and - . _ ~ + / (optionally ending in =).`
    );
  }
  const allowedOrigins = new Set<string>();
  for (const origin of config.allowedOrigins ?? []) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(origin);
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined || parsed.origin === "null" || parsed.origin !== origin) {
      throw new TypeError(`Workflow provider allowedOrigins entry ${JSON.stringify(origin)} is not an origin such as "https://studio.example.com" (scheme, host and optional port; no path or trailing slash).`);
    }
    allowedOrigins.add(origin);
  }
  const maxRequestBytes = config.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 1) {
    throw new TypeError("Workflow provider maxRequestBytes must be a positive whole number of bytes.");
  }
  return { token, allowedOrigins, maxRequestBytes };
}

/**
 * `Host` must be this server: `127.0.0.1:<port>` or `localhost:<port>` (on port 80 also without the
 * port, as clients send it). A rebinding host name is refused.
 */
export function assertProviderHost(request: IncomingMessage, port: number): void {
  const host = request.headers.host?.trim().toLowerCase();
  const names = port === 80 ? ["127.0.0.1", "localhost", "127.0.0.1:80", "localhost:80"] : [`127.0.0.1:${port}`, `localhost:${port}`];
  if (host === undefined || !names.includes(host)) {
    throw new ProviderRequestRefusedError(
      421,
      "host_not_allowed",
      `Request refused: the Host header must be 127.0.0.1:${port} or localhost:${port}.`
    );
  }
}

/** A request from a browser page carries `Origin`; only the allowlisted origins pass. */
export function assertProviderOrigin(request: IncomingMessage, boundary: ProviderRequestBoundary): string | undefined {
  const origin = request.headers.origin;
  if (origin === undefined) {
    return undefined;
  }
  if (!boundary.allowedOrigins.has(origin)) {
    throw new ProviderRequestRefusedError(
      403,
      "origin_not_allowed",
      "Request refused: browser origin is not in this provider's allowedOrigins."
    );
  }
  return origin;
}

/** `Authorization: Bearer <token>`, compared in constant time. */
export function assertProviderBearer(request: IncomingMessage, boundary: ProviderRequestBoundary): void {
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(request.headers.authorization ?? "");
  if (match === null || !sameSecret(match[1]!, boundary.token)) {
    throw new ProviderRequestRefusedError(
      401,
      "token_required",
      "Request refused: send the provider's token as Authorization: Bearer <token>.",
      { "www-authenticate": 'Bearer realm="omega-workflow-provider"' }
    );
  }
}

/** A POST body must be declared `application/json`; a browser can send text/plain cross-site without a preflight. */
export function assertProviderJsonContentType(request: IncomingMessage): void {
  const mediaType = (request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (mediaType !== "application/json") {
    throw new ProviderRequestRefusedError(415, "content_type_not_json", "Request refused: the body must be sent as Content-Type: application/json.");
  }
}

/**
 * How much of an oversized body is read and dropped before the answer, so the client (which is still
 * sending) receives the 413 instead of a reset connection. Past it the connection is closed.
 */
const OVERSIZED_BODY_DRAIN_BYTES = 64 * 1024 * 1024;

/**
 * Read the body up to the cap. Past it, refuse with 413 and keep nothing: the rest is read and dropped
 * (up to 64 MiB more, then the connection is closed), and the refusal is answered once the body ends.
 */
export function readProviderRequestBody(request: IncomingMessage, boundary: ProviderRequestBoundary): Promise<string> {
  const tooLarge = (closeConnection: boolean) => new ProviderRequestRefusedError(
    413,
    "body_too_large",
    `Request refused: the body is larger than this provider's maxRequestBytes (${boundary.maxRequestBytes} bytes).`,
    closeConnection ? { connection: "close" } : {}
  );
  const drainLimit = boundary.maxRequestBytes + OVERSIZED_BODY_DRAIN_BYTES;
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > drainLimit) {
    return Promise.reject(tooLarge(true));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (!settled) {
        settled = true;
        chunks.length = 0;
        reject(error);
      }
    };
    request.on("data", (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > drainLimit) {
        fail(tooLarge(true));
      } else if (total > boundary.maxRequestBytes) {
        chunks.length = 0;
      } else {
        chunks.push(buffer);
      }
    });
    request.once("end", () => {
      if (total > boundary.maxRequestBytes) {
        fail(tooLarge(false));
      } else if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
    request.once("error", fail);
    request.once("close", () => {
      if (!request.complete) {
        fail(new Error("The client closed the request before its body ended."));
      }
    });
  });
}

/** CORS headers for an allowlisted origin, so a page you trust can read the answers. */
export function providerCorsHeaders(origin: string | undefined): Record<string, string> {
  return origin === undefined
    ? {}
    : {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "GET, POST",
        "access-control-allow-headers": "authorization, content-type, x-omega-runtime-adapter, x-omega-runtime-adapter-invocation",
        vary: "Origin"
      };
}

function sameSecret(given: string, expected: string): boolean {
  const left = createHash("sha256").update(given).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}
