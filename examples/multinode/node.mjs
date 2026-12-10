#!/usr/bin/env node
/**
 * A REFERENCE MULTI-NODE SERVER built on `harness-os/tenant-lease`.
 *
 * Run several of these against ONE shared control plane. Each process serves a DISJOINT set of
 * tenants; a request for a tenant another node owns is refused with a routable 409 instead of being
 * served by a second writer. This is the runnable form of the multi-node claim:
 * "more than one server, disjoint tenants."
 *
 * It is deliberately small and boring. There is no agent runtime here - "work" is an append to the
 * tenant's fenced journal - because the thing being demonstrated is OWNERSHIP, and mixing a real
 * workload in would only make it harder to see whether the ownership held.
 *
 * ## Configuration (all from the environment, so a pod spec is the whole deployment)
 *
 *   OMEGA_NODE_ID            required, and UNIQUE PER PROCESS. Two live nodes sharing an id is the
 *                            one thing this plane cannot defend against: the store would consider
 *                            them the same owner and hand both the same authority.
 *   OMEGA_PORT               default 0 (ephemeral; the chosen port is printed on the ready line).
 *   OMEGA_BIND_HOST          default 127.0.0.1. Set to 0.0.0.0 IN A CONTAINER - a published port
 *                            DNATs to the container's own IP, so a loopback-only listener refuses
 *                            every request that arrives from outside the container. The default
 *                            stays loopback because a dev host should not expose this to its LAN.
 *   OMEGA_NODE_TOKEN         shared bearer token. REQUIRED whenever OMEGA_BIND_HOST is not loopback: the
 *                            node refuses to start without it. Every endpoint except a minimal
 *                            /healthz then needs `Authorization: Bearer <token>`. Environment only -
 *                            never argv, never logged. Optional on loopback (one-host quickstart).
 *   OMEGA_NODE_TLS_CERT / OMEGA_NODE_TLS_KEY   PEM files; or `--tls-cert <file> --tls-key <file>`.
 *                            Both or neither. With them the node serves HTTPS only. Without them it
 *                            serves plain HTTP, so off-loopback put TLS here or on a terminating proxy.
 *   OMEGA_LEASE_PG           Postgres connection string  - the multi-HOST backend.
 *   OMEGA_LEASE_SQLITE       SQLite file path            - single host, several processes.
 *   OMEGA_LEASE_SQLITE_BUSY_TIMEOUT_MS  optional override; the store itself defaults to 5000.
 *   OMEGA_LEASE_PG_PSQL_DOCKER  dev shim, see ./pg-client.mjs. Runs psql inside a container.
 *   OMEGA_LEASE_PG_TABLE_PREFIX default `omega_tenant_lease`.
 *   OMEGA_LEASE_TTL_MS       default 30000. How long a dead node's tenants stay untakeable.
 *   OMEGA_LEASE_RENEW_MS     default min(10000, ttl/3). Heartbeat cadence; must be well under TTL.
 *   OMEGA_STATE_DIR          where this node records what it believes it owns. Default: a temp dir.
 *
 * ## Endpoints
 *
 *   GET  /healthz              -> 200 {nodeId, ok:true, ...}          (never touches the store; the only
 *                                 unauthenticated route, and with a token set it returns just {nodeId, ok})
 *   GET  /owned                -> 200 {nodeId, tenants:[...]}
 *   POST /tenants/:id/work     -> 200 {nodeId, tenantId, token, seq}
 *                                 409 {error:"lease_held", currentOwnerId}   <- ROUTE, don't retry
 *                                 409 {error:"fenced_out", currentOwnerId}   <- you lost it mid-flight
 *   GET  /tenants/:id/journal  -> 200 {tenantId, entries:[...]}  readable from ANY node
 *
 * ## Shutdown
 *
 * SIGTERM/SIGINT release every held lease and exit. A rolling deploy therefore hands tenants over
 * in milliseconds instead of waiting out a TTL. A crash (SIGKILL) announces nothing - that path is
 * covered by the TTL, and the fencing token is what makes the resulting guess safe.
 *
 * ## The claims ledger, and why it resumes WITHOUT asking first
 *
 * A stateful node writes down what it owns, and on restart it picks that back up. It does NOT
 * re-validate the claim against the store before using it, and that is deliberate: any
 * check-then-resume is a TOCTOU race - the answer can be stale before the next line executes. The
 * discipline this whole plane exists to provide is the other one:
 *
 *     resume optimistically, and let the STORE refuse the write.
 *
 * So a node that crashed, was taken over, and came back will present its old fencing token, and
 * `appendFenced` will reject it atomically (`409 fenced_out`). The node learns it was fenced from
 * the refusal, not from a hopeful pre-check. That is the whole point of a fencing token, and it is
 * what `prove-two-processes.mjs` assertion (d) exercises against two real OS processes.
 */
import { timingSafeEqual, createHash } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createTenantAdmission,
  createTenantLeaseManager,
  createTenantLeasePostgresStore,
  createTenantLeaseSqliteStore,
  parseRows,
  renderSql,
  TenantLeaseError
} from "../../packages/core/dist/index.js";

import { createPsqlQueryClient } from "./pg-client.mjs";

const CLAIMS_PROTOCOL = "omega-multinode-node/claims-v1";

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

const nodeId = (process.env["OMEGA_NODE_ID"] ?? "").trim();
if (nodeId.length === 0) {
  fatal("OMEGA_NODE_ID is required and must be unique per process.");
}
const port = Number.parseInt(process.env["OMEGA_PORT"] ?? "0", 10);
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  fatal(`OMEGA_PORT must be a port number or 0 for ephemeral; got ${String(process.env["OMEGA_PORT"])}`);
}
// Loopback by default so running this on a laptop does not publish it to the LAN. A container has
// to override it: `docker run -p` DNATs the published port to the container's own address, and a
// listener bound to 127.0.0.1 inside the container's netns rejects that connection.
const bindHost = (process.env["OMEGA_BIND_HOST"] ?? "").trim() || "127.0.0.1";
const nodeToken = (process.env["OMEGA_NODE_TOKEN"] ?? "").trim();
if (nodeToken.length === 0 && !isLoopbackHost(bindHost)) {
  fatal(
    `OMEGA_NODE_TOKEN is required when OMEGA_BIND_HOST is not loopback (got ${bindHost}). ` +
      "Set a shared bearer token, or bind 127.0.0.1 for one-host use."
  );
}
const tlsCertPath = (argValue("--tls-cert") ?? process.env["OMEGA_NODE_TLS_CERT"] ?? "").trim();
const tlsKeyPath = (argValue("--tls-key") ?? process.env["OMEGA_NODE_TLS_KEY"] ?? "").trim();
if ((tlsCertPath.length === 0) !== (tlsKeyPath.length === 0)) {
  fatal("TLS needs both a certificate and a key (--tls-cert/--tls-key or OMEGA_NODE_TLS_CERT/OMEGA_NODE_TLS_KEY).");
}
const tlsEnabled = tlsCertPath.length > 0;
let tlsOptions;
if (tlsEnabled) {
  try {
    tlsOptions = { cert: readFileSync(tlsCertPath), key: readFileSync(tlsKeyPath) };
  } catch (error) {
    fatal(`cannot read the TLS certificate/key files: ${error instanceof Error ? error.code ?? "read error" : "read error"}`);
  }
}
const tokenDigest = nodeToken.length > 0 ? sha256(nodeToken) : undefined;
const ttlMs = positiveInt(process.env["OMEGA_LEASE_TTL_MS"], 30_000, "OMEGA_LEASE_TTL_MS");
const renewIntervalMs = positiveInt(
  process.env["OMEGA_LEASE_RENEW_MS"],
  Math.min(10_000, Math.max(1, Math.floor(ttlMs / 3))),
  "OMEGA_LEASE_RENEW_MS"
);

// ---------------------------------------------------------------------------------------------
// The shared control plane
// ---------------------------------------------------------------------------------------------

const pgConnectionString = (process.env["OMEGA_LEASE_PG"] ?? "").trim();
const sqlitePath = (process.env["OMEGA_LEASE_SQLITE"] ?? "").trim();
if (pgConnectionString.length === 0 && sqlitePath.length === 0) {
  fatal("Set OMEGA_LEASE_PG (multi-host) or OMEGA_LEASE_SQLITE (single host) - a node needs a control plane.");
}
const stateDir = (process.env["OMEGA_STATE_DIR"] ?? "").trim() || mkdtempSync(path.join(os.tmpdir(), "omega-node-"));
mkdirSync(stateDir, { recursive: true }); // only after every refusal above: a node that won't start leaves no temp dir
const claimsPath = path.join(stateDir, `claims-${sanitize(nodeId)}.json`);

let store;
let storeDescription;
if (pgConnectionString.length > 0) {
  const dockerExecContainer = (process.env["OMEGA_LEASE_PG_PSQL_DOCKER"] ?? "").trim();
  const client = createPsqlQueryClient({
    connectionString: pgConnectionString,
    renderSql,
    parseRows,
    ...(dockerExecContainer.length > 0 ? { dockerExecContainer } : {})
  });
  // FIRST-BOOT CONCURRENCY lives in the STORE now. This example used to wrap this call in
  // `openPostgresStoreWithRetry`, because three replicas starting against an EMPTY database raced
  // `CREATE TABLE IF NOT EXISTS` in `setup()` and the losers died on
  // `duplicate key value violates unique constraint "pg_type_typname_nsp_index"` (measured on the
  // first `docker compose up` of the three-replica stack; two staggered processes never hit it).
  // `@omega/core` now serializes `setup()` with `pg_advisory_xact_lock` inside one transaction, and
  // `packages/core/src/harness-os-tenant-lease-concurrency.test.ts` races SIX simultaneous first
  // boots to hold it there - so the node just opens the store.
  store = createTenantLeasePostgresStore({
    client,
    ...(process.env["OMEGA_LEASE_PG_TABLE_PREFIX"]
      ? { tablePrefix: process.env["OMEGA_LEASE_PG_TABLE_PREFIX"] }
      : {})
  });
  storeDescription = `postgres via ${client.describe()}`;
} else {
  // Same story on SQLite: two nodes creating one file raced `PRAGMA journal_mode = WAL` (needs a
  // momentary exclusive lock) and the loser died SQLITE_BUSY - with no busy timeout, BOTH died.
  // The store now defaults a 5s busy timeout and retries the contended creation window itself, so
  // the env var is an OVERRIDE rather than a survival requirement.
  const busyTimeoutMs =
    (process.env["OMEGA_LEASE_SQLITE_BUSY_TIMEOUT_MS"] ?? "").trim().length > 0
      ? positiveInt(process.env["OMEGA_LEASE_SQLITE_BUSY_TIMEOUT_MS"], 5_000, "OMEGA_LEASE_SQLITE_BUSY_TIMEOUT_MS")
      : undefined;
  store = createTenantLeaseSqliteStore({
    databasePath: sqlitePath,
    ...(busyTimeoutMs === undefined ? {} : { timeoutMs: busyTimeoutMs })
  });
  storeDescription = `sqlite(${sqlitePath}) busyTimeoutMs=${busyTimeoutMs ?? "store-default"} multiWriter=${store.supportsMultiWriter}`;
}

/**
 * Claims recovered from this node's own disk. NOT verified against the store - see the header.
 * @type {Map<string, { token: number, acquiredAtMs: number, expiresAtMs: number }>}
 */
const unverifiedClaims = loadClaims();

const manager = createTenantLeaseManager({
  store,
  ownerId: nodeId,
  ttlMs,
  renewIntervalMs,
  onFenced(tenantId, reason) {
    log("lease-lost", { tenantId, reason });
    persistClaims();
  }
});

const admission = createTenantAdmission({
  manager,
  onDecision(decision) {
    log("admission", decision);
  }
});

manager.startHeartbeat();

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------

const requestListener = (req, res) => {
  handle(req, res).catch((error) => {
    log("unhandled", { message: error instanceof Error ? error.message : String(error) });
    sendJson(res, 500, { error: "internal", nodeId, detail: error instanceof Error ? error.message : String(error) });
  });
};
const server = tlsEnabled ? createHttpsServer(tlsOptions, requestListener) : createServer(requestListener);

async function handle(req, res) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
  const authorized = isAuthorized(req);

  if (req.method === "GET" && url.pathname === "/healthz") {
    if (!authorized) {
      // Probes carry no secret. Say only that the process is up.
      return sendJson(res, 200, { nodeId, ok: true });
    }
    return sendJson(res, 200, {
      nodeId,
      ok: true,
      pid: process.pid,
      store: storeDescription,
      tls: tlsEnabled,
      auth: tokenDigest !== undefined,
      ttlMs,
      renewIntervalMs,
      uptimeMs: Math.round(process.uptime() * 1000)
    });
  }

  if (!authorized) {
    // Refused before any route runs, so a rejected call cannot touch a lease or the journal.
    res.setHeader("www-authenticate", 'Bearer realm="omega-multinode-node"');
    return sendJson(res, 401, { error: "unauthorized", nodeId });
  }

  if (req.method === "GET" && url.pathname === "/owned") {
    return sendJson(res, 200, {
      nodeId,
      tenants: [...admission.serving()].sort(),
      // Surfaced rather than hidden: these are tenants this node's DISK claims, which the store has
      // not confirmed. They are not owned until a write under that token is accepted.
      unverifiedClaims: [...unverifiedClaims.keys()].sort()
    });
  }

  if (segments[0] === "tenants" && segments.length === 3) {
    const tenantId = decodeURIComponent(segments[1]);
    if (req.method === "POST" && segments[2] === "work") {
      return doWork(req, res, tenantId);
    }
    if (req.method === "GET" && segments[2] === "journal") {
      return readJournal(res, tenantId, url);
    }
  }

  return sendJson(res, 404, { error: "not_found", nodeId, path: url.pathname });
}

async function doWork(req, res, tenantId) {
  let payload;
  try {
    payload = await readJsonBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: "bad_body", nodeId, detail: error.message });
  }

  // ---- the resumed-claim path (see the header). Never falls through to a normal admit: the
  // ---- caller is entitled to know it addressed a node whose authority was revoked.
  const claim = unverifiedClaims.get(tenantId);
  if (claim !== undefined) {
    try {
      const entry = store.appendFenced({
        tenantId,
        ownerId: nodeId,
        token: claim.token,
        nowMs: Date.now(),
        payload
      });
      unverifiedClaims.delete(tenantId);
      // Nothing took the tenant while we were down. Fold it back under the heartbeat so it stays
      // ours; that re-acquire mints a fresh token (a new ownership epoch).
      let currentToken = claim.token;
      const held = manager.tryAcquire(tenantId);
      if (held !== undefined) {
        currentToken = held.token;
      }
      persistClaims();
      log("resumed-write-accepted", { tenantId, staleToken: claim.token, currentToken, seq: entry.seq });
      return sendJson(res, 200, {
        nodeId,
        tenantId,
        token: claim.token,
        seq: entry.seq,
        resumed: true,
        reacquiredToken: currentToken
      });
    } catch (error) {
      if (error instanceof TenantLeaseError && error.code === "fenced_out") {
        unverifiedClaims.delete(tenantId);
        persistClaims();
        log("resumed-write-refused", { tenantId, staleToken: claim.token, currentOwnerId: error.currentOwnerId });
        return sendJson(res, 409, {
          error: "fenced_out",
          nodeId,
          tenantId,
          staleToken: claim.token,
          ...(error.currentOwnerId !== undefined ? { currentOwnerId: error.currentOwnerId } : {}),
          ...(error.currentToken !== undefined ? { currentToken: error.currentToken } : {}),
          detail: error.message
        });
      }
      throw error;
    }
  }

  // ---- the ordinary path
  try {
    const tenant = admission.admit(tenantId);
    persistClaims();
    const entry = tenant.write(payload);
    return sendJson(res, 200, { nodeId, tenantId, token: tenant.token, seq: entry.seq, resumed: false });
  } catch (error) {
    if (!(error instanceof TenantLeaseError)) {
      throw error;
    }
    if (error.code === "invalid_id" || error.code === "invalid_options") {
      return sendJson(res, 400, { error: error.code, nodeId, tenantId, detail: error.message });
    }
    if (error.code === "lease_held" || error.code === "not_holder") {
      // The refusal NAMES the owner. That is what turns it into a redirect instead of a retry loop.
      persistClaims();
      return sendJson(res, 409, {
        error: "lease_held",
        nodeId,
        tenantId,
        ...(error.currentOwnerId !== undefined ? { currentOwnerId: error.currentOwnerId } : {}),
        ...(error.currentToken !== undefined ? { currentToken: error.currentToken } : {}),
        detail: error.message
      });
    }
    if (error.code === "fenced_out") {
      // Ownership moved between admit and write. The store caught it; we did not have to.
      persistClaims();
      return sendJson(res, 409, {
        error: "fenced_out",
        nodeId,
        tenantId,
        ...(error.currentOwnerId !== undefined ? { currentOwnerId: error.currentOwnerId } : {}),
        ...(error.currentToken !== undefined ? { currentToken: error.currentToken } : {}),
        detail: error.message
      });
    }
    return sendJson(res, 503, { error: error.code, nodeId, tenantId, detail: error.message });
  }
}

function readJournal(res, tenantId, url) {
  const afterRaw = url.searchParams.get("afterSeq");
  const afterSeq = afterRaw === null ? undefined : Number.parseInt(afterRaw, 10);
  try {
    const entries = manager.read(tenantId, Number.isInteger(afterSeq) ? afterSeq : undefined);
    const current = store.read(tenantId);
    return sendJson(res, 200, {
      nodeId,
      tenantId,
      // Ownership is shared state, so ANY node can answer this - including one that owns nothing.
      currentOwnerId: current?.ownerId ?? null,
      currentToken: current?.token ?? null,
      entries
    });
  } catch (error) {
    if (error instanceof TenantLeaseError && error.code === "invalid_id") {
      return sendJson(res, 400, { error: error.code, nodeId, tenantId, detail: error.message });
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// The claims ledger
// ---------------------------------------------------------------------------------------------

function loadClaims() {
  /** @type {Map<string, { token: number, acquiredAtMs: number, expiresAtMs: number }>} */
  const recovered = new Map();
  let raw;
  try {
    raw = readFileSync(claimsPath, "utf8");
  } catch {
    return recovered;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log("claims-corrupt", { claimsPath });
    return recovered;
  }
  if (parsed?.protocol !== CLAIMS_PROTOCOL || parsed?.ownerId !== nodeId || !Array.isArray(parsed?.claims)) {
    // A ledger written by a DIFFERENT node id is not ours to resume. Presenting someone else's
    // token would be impersonation, not recovery.
    log("claims-ignored", { claimsPath, ownerId: parsed?.ownerId ?? null });
    return recovered;
  }
  for (const claim of parsed.claims) {
    if (typeof claim?.tenantId === "string" && Number.isSafeInteger(claim?.token) && claim.token > 0) {
      recovered.set(claim.tenantId, {
        token: claim.token,
        acquiredAtMs: Number(claim.acquiredAtMs ?? 0),
        expiresAtMs: Number(claim.expiresAtMs ?? 0)
      });
    }
  }
  if (recovered.size > 0) {
    log("claims-resumed-unverified", { tenants: [...recovered.keys()] });
  }
  return recovered;
}

/** Mirror memory to disk, atomically, so a SIGKILL leaves either the old file or the new one. */
function persistClaims() {
  const claims = [
    ...manager.held().map((lease) => ({
      tenantId: lease.tenantId,
      token: lease.token,
      acquiredAtMs: lease.acquiredAtMs,
      expiresAtMs: lease.expiresAtMs,
      verifiedAtWriteTime: true
    })),
    ...[...unverifiedClaims.entries()].map(([tenantId, claim]) => ({
      tenantId,
      token: claim.token,
      acquiredAtMs: claim.acquiredAtMs,
      expiresAtMs: claim.expiresAtMs,
      verifiedAtWriteTime: false
    }))
  ];
  const body = JSON.stringify({ protocol: CLAIMS_PROTOCOL, ownerId: nodeId, writtenAtMs: Date.now(), claims }, null, 2);
  const tmp = `${claimsPath}.${process.pid}.tmp`;
  writeFileSync(tmp, body, "utf8");
  renameSync(tmp, claimsPath);
}

// ---------------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------------

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  const startedAtMs = Date.now();
  try {
    server.close();
    server.closeAllConnections?.();
  } catch {
    // Nothing useful to do; we are on our way out either way.
  }
  try {
    // THE POINT of a graceful stop: hand every tenant back NOW so the next node takes it in
    // milliseconds instead of waiting out the TTL.
    manager.close();
  } catch (error) {
    log("release-failed", { message: error instanceof Error ? error.message : String(error) });
  }
  try {
    persistClaims();
  } catch {
    // A ledger we could not write is a ledger the next boot ignores. Safe direction.
  }
  try {
    store.close();
  } catch {
    // Same.
  }
  process.stdout.write(
    `OMEGA_NODE_STOPPED ${JSON.stringify({ nodeId, signal, releasedInMs: Date.now() - startedAtMs })}\n`
  );
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

server.listen(port, bindHost, () => {
  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  process.stdout.write(
    `OMEGA_NODE_READY ${JSON.stringify({
      nodeId,
      port: boundPort,
      bindHost,
      tls: tlsEnabled,
      auth: tokenDigest !== undefined,
      pid: process.pid,
      store: storeDescription,
      ttlMs,
      renewIntervalMs,
      stateDir,
      unverifiedClaims: [...unverifiedClaims.keys()]
    })}\n`
  );
});

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

async function readJsonBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 1_000_000) {
      throw new Error("request body exceeds 1 MB");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`body must be JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Bearer check. Compares fixed-length SHA-256 digests in constant time, so neither the token's
 *  content nor its length leaks through timing. No token configured (loopback only) means open. */
function isAuthorized(req) {
  if (tokenDigest === undefined) {
    return true;
  }
  const header = req.headers["authorization"];
  if (typeof header !== "string") {
    return false;
  }
  const match = /^Bearer (.+)$/u.exec(header);
  if (match === null) {
    return false;
  }
  return timingSafeEqual(sha256(match[1]), tokenDigest);
}

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

function isLoopbackHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/gu, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(h);
}

function argValue(flag) {
  const args = process.argv.slice(2);
  const index = args.indexOf(flag);
  if (index >= 0) {
    return args[index + 1] ?? "";
  }
  const prefixed = args.find((arg) => arg.startsWith(`${flag}=`));
  return prefixed === undefined ? undefined : prefixed.slice(flag.length + 1);
}

function positiveInt(raw, fallback, field) {
  if (raw === undefined || raw === null || String(raw).trim().length === 0) {
    return fallback;
  }
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    fatal(`${field} must be a positive integer of milliseconds; got ${String(raw)}`);
  }
  return parsed;
}

function sanitize(value) {
  return value.replace(/[^A-Za-z0-9._-]/gu, "_");
}

function log(event, detail) {
  process.stderr.write(`[${nodeId}] ${event} ${JSON.stringify(detail)}\n`);
}

function fatal(message) {
  process.stderr.write(`omega multinode node: ${message}\n`);
  process.exit(2);
}
