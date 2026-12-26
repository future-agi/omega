/**
 * HTTP PLUMBING for `./router.js` - one upstream attempt, verbatim relay, capped body reads, and
 * the best-effort parse of a 409 refusal. No routing policy lives here: this module knows how to
 * talk to ONE upstream and hand back a typed result; WHICH upstream to try, and what a 409 means,
 * is the router's concern.
 *
 * Internal to the tenant-lease plane - not exported through the barrel.
 */
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { SecureContextOptions } from "node:tls";

/** Headers that belong to one TCP hop, never forwarded in either direction. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length"
]);

export interface UpstreamReply {
  kind: "reply";
  statusCode: number;
  headers: Record<string, string | string[]>;
  /** The peeked prefix of the body (the whole body for a 409 under the cap). */
  peeked: Buffer;
  /** The live stream positioned AFTER `peeked`; drained already if `complete` is true. */
  rest: IncomingMessage;
  /** True when the body was fully consumed into `peeked`. */
  complete: boolean;
}

export interface UpstreamFailure {
  kind: "failure";
  detail: string;
}

/**
 * One upstream attempt. Never throws; a transport problem comes back as a typed failure so the
 * router can decide whether a fallback hop is allowed. A 409 body is buffered up to `maxPeekBytes`
 * (it must be PARSED to learn the owner); every other status is handed back as a live stream.
 */
export function attemptUpstream(
  target: URL,
  req: IncomingMessage,
  pathWithQuery: string,
  body: Buffer,
  timeoutMs: number,
  maxPeekBytes: number,
  trustedCa?: SecureContextOptions["ca"]
): Promise<UpstreamReply | UpstreamFailure> {
  return new Promise((resolve) => {
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      resolve({ kind: "failure", detail: `unsupported upstream protocol: ${target.protocol}` });
      return;
    }
    const request = target.protocol === "https:" ? httpsRequest : httpRequest;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(name.toLowerCase()) && typeof value === "string") {
        headers[name] = value;
      }
    }
    headers["content-length"] = String(body.length);
    const upstream = request(
      {
        ...(target.protocol === "https:" && trustedCa !== undefined ? { ca: trustedCa } : {}),
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname.replace(/\/+$/u, "")}${pathWithQuery}`,
        method: req.method ?? "GET",
        headers,
        timeout: timeoutMs
      },
      (response) => {
        if (response.statusCode !== 409) {
          resolve({
            kind: "reply",
            statusCode: response.statusCode ?? 502,
            headers: response.headers as Record<string, string | string[]>,
            peeked: Buffer.alloc(0),
            rest: response,
            complete: false
          });
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        const onData = (chunk: Buffer): void => {
          const remaining = maxPeekBytes - bytes;
          if (chunk.length > remaining) {
            // An oversized "409" is not parsed and not retried - replayed as-is instead.
            response.pause();
            response.off("data", onData);
            if (remaining > 0) {
              // Copy only the bounded prefix; do not retain the crossing chunk here.
              chunks.push(Buffer.from(chunk.subarray(0, remaining)));
            }
            // Put the unpeeked suffix back before the rest of the live response.
            response.unshift(chunk.subarray(remaining));
            resolve({
              kind: "reply",
              statusCode: 409,
              headers: response.headers as Record<string, string | string[]>,
              peeked: Buffer.concat(chunks),
              rest: response,
              complete: false
            });
            return;
          }
          chunks.push(chunk);
          bytes += chunk.length;
        };
        response.on("data", onData);
        response.on("end", () => {
          resolve({
            kind: "reply",
            statusCode: 409,
            headers: response.headers as Record<string, string | string[]>,
            peeked: Buffer.concat(chunks),
            rest: response,
            complete: true
          });
        });
        response.on("error", (error) => {
          resolve({ kind: "failure", detail: whyItFailed(error) });
        });
      }
    );
    upstream.on("timeout", () => {
      upstream.destroy(Object.assign(new Error(`the node was silent for ${timeoutMs} ms`), { code: NODE_SILENT }));
    });
    upstream.on("error", (error) => resolve({ kind: "failure", detail: whyItFailed(error) }));
    // A node that switches protocols gives neither a response nor an error.
    upstream.on("upgrade", (_response, socket) => { socket.destroy(); resolve({ kind: "failure", detail: "the node switched protocols" }); });
    upstream.end(body);
  });
}

/** Replay an upstream reply to the client verbatim, plus the two routing headers. */
export function relayReply(res: ServerResponse, reply: UpstreamReply, routedTo: string, hops: number): void {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(reply.headers)) {
    if (!HOP_BY_HOP.has(name.toLowerCase()) && value !== undefined) {
      headers[name] = value;
    }
  }
  headers["x-omega-routed-to"] = routedTo;
  headers["x-omega-route-hops"] = String(hops);
  passHead(res, reply, headers);
  res.write(reply.peeked);
  if (reply.complete) {
    res.end();
  } else {
    pipeRest(reply.rest, res);
  }
}

/** A response the ROUTER itself authored (never an upstream's), marked `router: true`. */
export function sendRouterJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "x-omega-route-hops": "0"
  });
  res.end(text);
}

/** Read a request body up to a hard cap; throw past it so nothing unbounded is ever buffered. */
export async function readBodyCapped(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    bytes += buffer.length;
    if (bytes > maxBytes) {
      throw new Error(`request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Best-effort parse of a complete, capped 409 body. Anything malformed means "do not follow". */
export function parseRefusal(reply: UpstreamReply): { error: string; currentOwnerId?: string } | undefined {
  if (!reply.complete) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(reply.peeked.toString("utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record["error"] !== "string") {
      return undefined;
    }
    return {
      error: record["error"],
      ...(typeof record["currentOwnerId"] === "string" ? { currentOwnerId: record["currentOwnerId"] } : {})
    };
  } catch {
    return undefined;
  }
}

/** Sends the head of a reply. A node may send what node:http does not pass on, such as a status below 100: then the node is let go. */
function passHead(res: ServerResponse, reply: UpstreamReply, headers: Record<string, string | string[]>): void {
  try {
    res.writeHead(reply.statusCode, headers);
  } catch (error) {
    reply.rest.destroy();
    throw error;
  }
}

/** Streams the rest of a reply. When one side breaks off the other one ends too, so nobody waits for bytes that never come. */
function pipeRest(rest: IncomingMessage, res: ServerResponse): void {
  if (res.destroyed) return void rest.destroy();
  rest.on("error", () => res.destroy());
  res.on("close", () => rest.destroy());
  rest.pipe(res);
}

const NODE_SILENT = "OMEGA_NODE_SILENT";
const REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/CERT|ISSUER|SIGNATURE/, "the certificate of the node could not be verified"],
  [/^ECONNREFUSED$/, "the node refused the connection"],
  [/^(?:ENOTFOUND|EAI_AGAIN)$/, "the name of the node could not be resolved"],
  [/^(?:ECONNRESET|EPIPE)$/, "the node broke off the connection"],
  [/^(?:ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)$/, "the node could not be reached"],
  [/^HPE_/, "the answer of the node is no valid HTTP"],
  [/SSL|TLS|^EPROTO$/, "the node could not be reached over TLS"]
];

/** Why an attempt failed, in the router's own words and with the error's code. The system's text can hold the address of a node. */
function whyItFailed(error: Error): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === NODE_SILENT) return error.message;
  if (typeof code !== "string" || !/^[A-Z][A-Z0-9_]{1,60}$/.test(code)) return "the request to the node failed";
  return `${REASONS.find(([form]) => form.test(code))?.[1] ?? "the request to the node failed"} (${code})`;
}
