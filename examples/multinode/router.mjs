#!/usr/bin/env node
/**
 * THE SIGNPOST ROUTER, runnable. Put this in front of any set of `node.mjs` replicas and a client
 * no longer needs to know which node owns its tenant: a request for `/tenants/:id/*` is forwarded
 * to a node, and a `409 lease_held` naming the true owner is followed ONCE to that owner. A
 * `fenced_out`, a second 409, or an unresolvable owner is returned verbatim - the router adds
 * routing, never authority. See `packages/core/src/harness-os/tenant-lease/router.ts`.
 *
 * ## Configuration (environment)
 *
 *   OMEGA_ROUTER_NODES     required. Comma-separated name=url pairs, where each NAME is the
 *                          node's OMEGA_NODE_ID (that is the name a 409 will use):
 *                              node-a=http://127.0.0.1:8081,node-b=http://127.0.0.1:8082
 *   OMEGA_ROUTER_PORT      default 0 (ephemeral; the chosen port is printed on the ready line).
 *   OMEGA_ROUTER_BIND_HOST default 127.0.0.1. Set 0.0.0.0 in a container (same reason as node.mjs).
 *   OMEGA_ROUTER_CACHE_TTL_MS  default 5000. TTL of the {tenant -> owner} hint cache; 0 disables
 *                          it entirely, making the router fully stateless. A stale hint costs one
 *                          extra hop, never a wrong answer - any 409 invalidates it.
 *   OMEGA_ROUTER_MAX_BODY_BYTES  default 1000000, matching the reference node's own body cap.
 *   OMEGA_ROUTER_UPSTREAM_TIMEOUT_MS  default 30000.
 *   OMEGA_ROUTER_UPSTREAM_CA  optional PEM file: the CA that signed the nodes' TLS certificates, for
 *                          https:// entries in OMEGA_ROUTER_NODES. Verification stays on.
 *
 * The router never holds a node token: it forwards the CLIENT's Authorization header, so a node
 * started with OMEGA_NODE_TOKEN is reachable through it only by callers that present that token.
 *
 * ## Observability
 *
 * Every routed response carries `X-Omega-Routed-To` (which node answered) and
 * `X-Omega-Route-Hops` (1 = first try; 2 = one follow). `GET /__router/healthz` answers for the
 * router itself and reports the node list and hint-cache size.
 *
 * Reference implementation in OSS; the product surfaces (console/SDK/gateway) have NOT adopted it.
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

import { createTenantRouter } from "../../packages/core/dist/index.js";

const nodesRaw = (process.env["OMEGA_ROUTER_NODES"] ?? "").trim();
if (nodesRaw.length === 0) {
  fatal("OMEGA_ROUTER_NODES is required, e.g. node-a=http://127.0.0.1:8081,node-b=http://127.0.0.1:8082");
}
const nodes = nodesRaw
  .split(/[,\s]+/u)
  .filter((pair) => pair.length > 0)
  .map((pair) => {
    const eq = pair.indexOf("=");
    if (eq <= 0 || eq === pair.length - 1) {
      fatal(`OMEGA_ROUTER_NODES entry is not name=url: ${pair}`);
    }
    return { name: pair.slice(0, eq), url: pair.slice(eq + 1) };
  });

const port = Number.parseInt(process.env["OMEGA_ROUTER_PORT"] ?? "0", 10);
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  fatal(`OMEGA_ROUTER_PORT must be a port number or 0 for ephemeral; got ${String(process.env["OMEGA_ROUTER_PORT"])}`);
}
const bindHost = (process.env["OMEGA_ROUTER_BIND_HOST"] ?? "").trim() || "127.0.0.1";
const cacheTtlMs = nonNegativeInt(process.env["OMEGA_ROUTER_CACHE_TTL_MS"], 5_000, "OMEGA_ROUTER_CACHE_TTL_MS");
const maxBodyBytes = nonNegativeInt(process.env["OMEGA_ROUTER_MAX_BODY_BYTES"], 1_000_000, "OMEGA_ROUTER_MAX_BODY_BYTES");
const upstreamTimeoutMs = nonNegativeInt(
  process.env["OMEGA_ROUTER_UPSTREAM_TIMEOUT_MS"],
  30_000,
  "OMEGA_ROUTER_UPSTREAM_TIMEOUT_MS"
);

const upstreamCaPath = (process.env["OMEGA_ROUTER_UPSTREAM_CA"] ?? "").trim();
let upstreamTrustedCa;
if (upstreamCaPath.length > 0) {
  try {
    upstreamTrustedCa = readFileSync(upstreamCaPath);
  } catch {
    fatal("OMEGA_ROUTER_UPSTREAM_CA is not a readable file");
  }
}

const router = createTenantRouter({
  nodes,
  ...(upstreamTrustedCa === undefined ? {} : { upstreamTrustedCa }),
  maxBodyBytes,
  upstreamTimeoutMs,
  ...(cacheTtlMs > 0 ? { ownerCache: { ttlMs: cacheTtlMs } } : {})
});

const server = createServer(router.handler);

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  try {
    server.close();
    server.closeAllConnections?.();
  } catch {
    // On the way out either way.
  }
  process.stdout.write(`OMEGA_ROUTER_STOPPED ${JSON.stringify({ signal })}\n`);
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

server.listen(port, bindHost, () => {
  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  process.stdout.write(
    `OMEGA_ROUTER_READY ${JSON.stringify({
      port: boundPort,
      bindHost,
      pid: process.pid,
      nodes: nodes.map((node) => node.name),
      cacheTtlMs,
      maxBodyBytes
    })}\n`
  );
});

function nonNegativeInt(raw, fallback, field) {
  if (raw === undefined || raw === null || String(raw).trim().length === 0) {
    return fallback;
  }
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    fatal(`${field} must be a non-negative integer; got ${String(raw)}`);
  }
  return parsed;
}

function fatal(message) {
  process.stderr.write(`omega multinode router: ${message}\n`);
  process.exit(2);
}
