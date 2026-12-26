/**
 * SIGNPOSTING for the tenant lease plane: a thin HTTP router so a CLIENT does not need to know
 * which node owns its tenant.
 *
 * ## The one idea
 *
 * A node that does not own a tenant refuses with `409 lease_held` NAMING the current owner. That
 * refusal is a signpost, and until now every caller (each proof script, any future SDK) had to
 * implement the follow-the-name logic itself. This module ships it once:
 *
 *     try any node -> on 409 lease_held, retry ONCE at the named owner -> return that answer.
 *
 * The router adds ROUTING, never AUTHORITY. Ownership is still enforced by the store's fencing
 * token; the router only saves the client a hop. Three consequences are load-bearing:
 *
 *  - `fenced_out` is NEVER retried and never rewritten: it is the store's verdict on a stale
 *    owner, and masking it would hide exactly the signal the fencing token exists to produce.
 *  - A SECOND 409 is returned verbatim. One follow is routing; a chain of follows is a retry
 *    loop wearing a router's clothes.
 *  - When the named owner cannot be dialled (it may have just crashed), the ORIGINAL 409 is
 *    returned - a transport failure must not mask an ownership refusal.
 *
 * ## State
 *
 * Stateless, except an OPTIONAL owner cache `{tenantId -> ownerId}` with a TTL. The cache is a
 * hint, never an authority: any 409 and any dial failure invalidates the entry, so a stale entry
 * costs one extra hop and can never produce a wrong answer. With no cache configured the first
 * hop is a stable hash of the tenant id over the node list - deterministic without state.
 *
 * ## Scope
 *
 * `/tenants/:id/*` is routed with the follow-409 discipline. `GET /__router/healthz` answers for
 * the router itself. Everything else is 404: proxying `/owned` or `/healthz` to "some node" would
 * answer a question nobody asked (whose /owned is this?). Request bodies are buffered up to a
 * hard cap (they must be replayable for the one retry); response bodies are STREAMED, except a
 * 409, which is peeked up to a small cap to read `currentOwnerId` and then replayed verbatim.
 *
 * Reference implementation in OSS. The product surfaces (console/SDK/gateway) have NOT adopted
 * it. The client-side twin for SDK use is `./routed-fetch.js`; the HTTP plumbing lives in
 * `./router-upstream.js`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SecureContextOptions } from "node:tls"; import { warnOfFault } from "../../request-fault.js";

import {
  attemptUpstream,
  parseRefusal,
  readBodyCapped,
  relayReply,
  sendRouterJson,
  type UpstreamReply
} from "./router-upstream.js";

export interface TenantRouterNode {
  /** The node's id - the same string the node uses as OMEGA_NODE_ID / lease ownerId. */
  name: string;
  /** Base URL of that node's HTTP listener, e.g. `http://127.0.0.1:8081`. */
  url: string | URL;
}

export interface TenantRouterOwnerCacheOptions {
  /** How long a learned {tenant -> owner} hint stays live. 0 disables the cache. */
  ttlMs: number;
  /** Bound on remembered tenants; the oldest entry is evicted first. Default 10_000. */
  maxEntries?: number;
}

export interface TenantRouterOptions {
  /** The default node list - every node the router may try first. */
  nodes: ReadonlyArray<TenantRouterNode>;
  /**
   * Maps a lease ownerId (as named by a 409) to that node's endpoint. Defaults to a lookup in
   * `nodes`; pass a function to look owners up somewhere else, such as a node registry.
   */
  resolveEndpoint?: (ownerId: string) => string | URL | undefined;
  /** Optional {tenantId -> ownerId} hint cache. Absent = fully stateless. */
  ownerCache?: TenantRouterOwnerCacheOptions;
  /** Hard cap on a buffered request body. Default 1_000_000 bytes (matches the reference node). */
  maxBodyBytes?: number;
  /** Cap on how much of a 409 body is buffered to read `currentOwnerId`. Default 65_536. */
  maxPeekBytes?: number;
  /** Per-upstream-attempt timeout. Default 30_000ms. */
  upstreamTimeoutMs?: number;
  /** Trusted PEM CA certificates for HTTPS upstreams, replacing Node's default CA set. Verification stays enabled. */
  upstreamTrustedCa?: SecureContextOptions["ca"];
  /**
   * Which node to try first for a tenant with no cached owner, and so where a free tenant lands.
   * Returns a node name from the list. Default `defaultInitialTenantNode` (a stable hash). When
   * another node holds the tenant, the router follows that node's 409 to the owner.
   */
  chooseInitialNode?: (tenantId: string, nodeNames: ReadonlyArray<string>) => string;
}

export interface TenantRouter {
  /** Plain `node:http` request listener - hand it to `createServer`. */
  handler: (req: IncomingMessage, res: ServerResponse) => void;
  /** Observability: how many {tenant -> owner} hints are currently held. */
  ownerCacheSize(): number;
}

/** Stable, stateless first-hop choice: FNV-1a over the tenant id, mod the node list. */
export function defaultInitialTenantNode(tenantId: string, nodeNames: ReadonlyArray<string>): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < tenantId.length; index += 1) {
    hash ^= tenantId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  const name = nodeNames[(hash >>> 0) % nodeNames.length];
  if (name === undefined) {
    throw new Error("tenant router: the node list is empty");
  }
  return name;
}

export function createTenantRouter(options: TenantRouterOptions): TenantRouter {
  if (!Array.isArray(options.nodes) || options.nodes.length === 0) {
    throw new Error("tenant router: options.nodes must name at least one node");
  }
  const endpoints = new Map<string, URL>();
  for (const node of options.nodes) {
    if (typeof node?.name !== "string" || node.name.length === 0) {
      throw new Error("tenant router: every node needs a non-empty name");
    }
    endpoints.set(node.name, new URL(String(node.url)));
  }
  const nodeNames = [...endpoints.keys()];
  const resolveEndpoint = (ownerId: string): URL | undefined => {
    const custom = options.resolveEndpoint?.(ownerId);
    if (custom !== undefined) {
      return new URL(String(custom));
    }
    return endpoints.get(ownerId);
  };
  const chooseInitial = options.chooseInitialNode ?? defaultInitialTenantNode;
  const maxBodyBytes = options.maxBodyBytes ?? 1_000_000;
  const maxPeekBytes = options.maxPeekBytes ?? 65_536;
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? 30_000;
  const cacheTtlMs = options.ownerCache?.ttlMs ?? 0;
  const cacheMaxEntries = options.ownerCache?.maxEntries ?? 10_000;
  /** tenantId -> {ownerId, expiresAtMs}. A hint, invalidated on ANY refusal or dial failure. */
  const ownerCache = new Map<string, { ownerId: string; expiresAtMs: number }>();

  function cachedOwner(tenantId: string): string | undefined {
    const entry = ownerCache.get(tenantId);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.expiresAtMs <= Date.now()) {
      ownerCache.delete(tenantId);
      return undefined;
    }
    return entry.ownerId;
  }

  function rememberOwner(tenantId: string, ownerId: string): void {
    if (cacheTtlMs <= 0) {
      return;
    }
    if (!ownerCache.has(tenantId) && ownerCache.size >= cacheMaxEntries) {
      const oldest = ownerCache.keys().next();
      if (!oldest.done) {
        ownerCache.delete(oldest.value);
      }
    }
    ownerCache.set(tenantId, { ownerId, expiresAtMs: Date.now() + cacheTtlMs });
  }

  function tryUpstream(
    url: URL,
    req: IncomingMessage,
    pathWithQuery: string,
    body: Buffer
  ): ReturnType<typeof attemptUpstream> {
    return attemptUpstream(url, req, pathWithQuery, body, upstreamTimeoutMs, maxPeekBytes, options.upstreamTrustedCa);
  }

  async function routeTenant(
    req: IncomingMessage,
    res: ServerResponse,
    tenantId: string,
    pathWithQuery: string
  ): Promise<void> {
    let body: Buffer;
    try {
      body = await readBodyCapped(req, maxBodyBytes);
    } catch (error) {
      res.setHeader("connection", "close"); sendRouterJson(res, 413, { // the rest of the body is not read
        error: "payload_too_large",
        router: true,
        detail: error instanceof Error ? error.message : String(error)
      });
      return;
    }

    const hinted = cachedOwner(tenantId);
    const firstName = hinted !== undefined && endpoints.has(hinted) ? hinted : safeInitial(tenantId);
    const firstUrl = resolveEndpoint(firstName);
    if (firstUrl === undefined) {
      sendRouterJson(res, 502, { error: "bad_gateway", router: true, detail: `no endpoint for node ${firstName}` });
      return;
    }

    const first = await tryUpstream(firstUrl, req, pathWithQuery, body);
    if (first.kind === "failure") {
      // The first hop is unreachable: drop the hint and try ONE other default node.
      ownerCache.delete(tenantId);
      const fallbackName = nodeNames.find((name) => name !== firstName);
      const fallbackUrl = fallbackName === undefined ? undefined : resolveEndpoint(fallbackName);
      if (fallbackName === undefined || fallbackUrl === undefined) {
        sendRouterJson(res, 502, { error: "bad_gateway", router: true, detail: first.detail, triedNode: firstName });
        return;
      }
      const second = await tryUpstream(fallbackUrl, req, pathWithQuery, body);
      if (second.kind === "failure") {
        sendRouterJson(res, 502, {
          error: "bad_gateway",
          router: true,
          detail: `${firstName}: ${first.detail}; ${fallbackName}: ${second.detail}`
        });
        return;
      }
      finish(res, req, tenantId, second, fallbackName, 2);
      return;
    }

    if (first.statusCode !== 409) {
      finish(res, req, tenantId, first, firstName, 1);
      return;
    }

    // ANY 409 kills the hint - lease_held and fenced_out alike mean the hint was wrong or stale.
    ownerCache.delete(tenantId);
    const refusal = parseRefusal(first);
    const ownerName = refusal?.error === "lease_held" ? refusal.currentOwnerId : undefined;
    const ownerUrl = ownerName === undefined ? undefined : resolveEndpoint(ownerName);
    if (
      ownerName === undefined ||
      ownerUrl === undefined ||
      ownerName === firstName ||
      ownerUrl.href === firstUrl.href
    ) {
      // fenced_out, an unparseable 409, an unresolvable owner, or an owner we already asked:
      // the refusal is the answer. Verbatim, never masked.
      relayReply(res, first, firstName, 1);
      return;
    }

    const second = await tryUpstream(ownerUrl, req, pathWithQuery, body);
    if (second.kind === "failure") {
      // The named owner cannot be dialled (it may have just crashed). A transport failure must
      // not mask the ownership refusal: replay the ORIGINAL 409 the client can act on.
      relayReply(res, first, firstName, 2);
      return;
    }
    if (second.statusCode === 409) {
      ownerCache.delete(tenantId);
    }
    finish(res, req, tenantId, second, ownerName, 2);
  }

  function finish(
    res: ServerResponse,
    req: IncomingMessage,
    tenantId: string,
    reply: UpstreamReply,
    routedTo: string,
    hops: number
  ): void {
    // Ownership is only LEARNED from a write that succeeded. A journal GET answers 200 from any
    // node, owner or not - caching from reads would poison the hint systematically.
    const method = (req.method ?? "GET").toUpperCase();
    const mutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    if (mutating && reply.statusCode >= 200 && reply.statusCode < 300) {
      rememberOwner(tenantId, routedTo);
    }
    relayReply(res, reply, routedTo, hops);
  }

  function safeInitial(tenantId: string): string {
    const chosen = chooseInitial(tenantId, nodeNames);
    return endpoints.has(chosen) ? chosen : defaultInitialTenantNode(tenantId, nodeNames);
  }

  function handler(req: IncomingMessage, res: ServerResponse): void {
    const url = URL.parse(req.url ?? "/", "http://router.invalid");
    if (req.method === "GET" && url?.pathname === "/__router/healthz") {
      sendRouterJson(res, 200, { ok: true, router: true, nodes: nodeNames, ownerCacheSize: ownerCache.size });
      return;
    }
    const segments = (url?.pathname ?? "").split("/").filter((segment) => segment.length > 0);
    const tenantId = segments[0] === "tenants" && segments[1] !== undefined ? readSegment(segments[1]) : "";
    if (url === null || tenantId === undefined) {
      req.resume();
      sendRouterJson(res, 400, { error: "bad_request", router: true, detail: "the address of the request cannot be read" });
      return;
    }
    if (tenantId !== "") {
      // Whatever goes wrong from here on ends this request, never the process.
      routeTenant(req, res, tenantId, `${url.pathname}${url.search}`).catch((error) => endFailed(res, error));
      return;
    }
    sendRouterJson(res, 404, { error: "not_found", router: true, path: url.pathname });
  }

  return { handler, ownerCacheSize: () => ownerCache.size };
}

/** One part of a path with its `%` signs read, or undefined when they do not form text. */
function readSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** Ends a request that failed inside the router: 500 while nothing is sent, and a closed connection after that. The operator is told. */
function endFailed(res: ServerResponse, error: unknown): void {
  if (!res.destroyed) warnOfFault("The tenant router", error);
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  sendRouterJson(res, 500, { error: "router_internal", router: true, detail: "the request failed inside the router; its log has the reason" });
}
