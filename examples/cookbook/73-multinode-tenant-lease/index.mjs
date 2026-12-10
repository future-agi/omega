/**
 * Cookbook 73: several nodes, disjoint tenants, one control plane.
 *
 * Two real OS processes run the repo's reference node (examples/multinode/node.mjs) against ONE SQLite
 * file. Each tenant is owned by exactly one node at a time: a lease in the shared store says who, and a
 * fencing token checked on every durable write makes a stale owner harmless. A router in front
 * (examples/multinode/router.mjs) sends each request to the owner. Then the drill: a node is killed
 * with SIGKILL, the other takes over once the lease expires, the killed node comes back with its old
 * claim and the store refuses its write; a graceful SIGTERM hands tenants over at once.
 *
 * The reference node has no agent runtime: its "work" is an append to the tenant's fenced journal.
 * No model, no key, no Docker and no network beyond 127.0.0.1. OMEGA_LIVE_VERTEX has no effect.
 *
 *     node examples/cookbook/73-multinode-tenant-lease/index.mjs
 */
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultInitialTenantNode } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const NODE_SCRIPT = join(HERE, "../../multinode/node.mjs");
export const ROUTER_SCRIPT = join(HERE, "../../multinode/router.mjs");

// Every child this module starts is killed when the process exits, even after a failed assertion.
const running = new Set();
process.on("exit", () => {
  for (const child of running) child.kill("SIGKILL");
});

// 1. Start one process with a minimal environment and wait for the JSON line it prints when it is
//    serving (`OMEGA_NODE_READY {...}` or `OMEGA_ROUTER_READY {...}`). Port 0 means an ephemeral port.
export function startProcess(script, env, readyPrefix, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    running.add(child);
    const output = { stdout: "", stderr: "" };
    const exited = new Promise((resolveExit) => {
      child.on("exit", (code, signal) => {
        running.delete(child);
        resolveExit({ code, signal });
      });
    });
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`${script} was not ready within ${timeoutMs} ms:\n${output.stdout}${output.stderr}`));
    }, timeoutMs);
    child.stderr.on("data", (chunk) => {
      output.stderr += chunk;
    });
    child.stdout.on("data", (chunk) => {
      output.stdout += chunk;
      const line = output.stdout.split("\n").find((candidate) => candidate.startsWith(`${readyPrefix} `));
      if (line !== undefined && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ child, ready: JSON.parse(line.slice(readyPrefix.length + 1)), output, exited });
      }
    });
    exited.then(({ code, signal }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`${script} exited (${code ?? signal}) before it was ready:\n${output.stdout}${output.stderr}`));
    });
  });
}

/** Send a signal and wait for the exit. Returns the exit plus the node's `OMEGA_NODE_STOPPED` line, if any. */
export async function stopProcess(proc, signal) {
  proc.child.kill(signal);
  const exit = await proc.exited;
  const line = proc.output.stdout.split("\n").find((candidate) => candidate.startsWith("OMEGA_NODE_STOPPED "));
  return { ...exit, stopped: line === undefined ? undefined : JSON.parse(line.slice("OMEGA_NODE_STOPPED ".length)) };
}

// 2. The cluster. One SQLite file is the shared control plane. Every node needs a UNIQUE id (two live
//    nodes with one id would share authority) and its own state dir, where it keeps its claims ledger.
export function createCluster({ ttlMs = 3000, renewMs = 1000, dir = tempDir("omega-cookbook-73-") } = {}) {
  const database = join(dir, "control-plane.sqlite");
  const startNode = async (nodeId) => {
    const proc = await startProcess(
      NODE_SCRIPT,
      {
        HOME: join(dir, "home"),
        OMEGA_NODE_ID: nodeId,
        OMEGA_PORT: "0",
        OMEGA_LEASE_SQLITE: database,
        OMEGA_LEASE_TTL_MS: String(ttlMs),
        OMEGA_LEASE_RENEW_MS: String(renewMs),
        OMEGA_STATE_DIR: join(dir, "state", nodeId)
      },
      "OMEGA_NODE_READY"
    );
    return { ...proc, id: nodeId, url: `http://127.0.0.1:${proc.ready.port}` };
  };
  const startRouter = async (nodes) => {
    const proc = await startProcess(
      ROUTER_SCRIPT,
      { HOME: join(dir, "home"), OMEGA_ROUTER_NODES: nodes.map((node) => `${node.id}=${node.url}`).join(","), OMEGA_ROUTER_PORT: "0" },
      "OMEGA_ROUTER_READY"
    );
    return { ...proc, url: `http://127.0.0.1:${proc.ready.port}` };
  };
  return { dir, database, ttlMs, renewMs, startNode, startRouter };
}

// 3. The node's HTTP surface: POST /tenants/:id/work appends to the tenant's fenced journal (or is
//    refused with a 409 that names the owner); GET /owned and GET /tenants/:id/journal read state.
export async function work(baseUrl, tenantId, payload) {
  const response = await fetch(`${baseUrl}/tenants/${encodeURIComponent(tenantId)}/work`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  return {
    status: response.status,
    body: await response.json(),
    routedTo: response.headers.get("x-omega-routed-to"),
    hops: response.headers.get("x-omega-route-hops")
  };
}

export async function getJson(url) {
  const response = await fetch(url);
  return { status: response.status, body: await response.json() };
}

async function workUntil(baseUrl, tenantId, payload, { timeoutMs, everyMs = 200 }) {
  const startedAt = Date.now();
  for (;;) {
    const reply = await work(baseUrl, tenantId, payload);
    if (reply.status === 200 || Date.now() - startedAt > timeoutMs) return reply;
    await new Promise((resolveWait) => setTimeout(resolveWait, everyMs));
  }
}

// 4. The drill. Every step records what the processes answered; nothing is simulated in-process.
export async function runMultinodeDrill({ ttlMs = 3000, renewMs = 1000 } = {}) {
  const cluster = createCluster({ ttlMs, renewMs });
  const steps = { database: cluster.database, ttlMs };
  const live = new Set();
  const track = (proc) => (live.add(proc), proc);
  const stop = async (proc, signal) => (live.delete(proc), stopProcess(proc, signal));
  try {
    let a = track(await cluster.startNode("node-a"));
    const b = track(await cluster.startNode("node-b"));
    steps.store = a.ready.store;

    // Ownership: the first node to write for a tenant takes its lease; the other is refused with a
    // 409 that names the owner, so the caller can route there instead of retrying.
    steps.aTakesAcme = await work(a.url, "acme", { step: "a-1" });
    steps.bRefusedAcme = await work(b.url, "acme", { step: "b-duplicate" });
    steps.bTakesGlobex = await work(b.url, "globex", { step: "globex-b-1" });
    steps.owned = { a: (await getJson(`${a.url}/owned`)).body, b: (await getJson(`${b.url}/owned`)).body };
    steps.journalFromNonOwner = (await getJson(`${b.url}/tenants/acme/journal`)).body;

    // A router in front: it asks the node the tenant hashes to, follows one 409 to the named owner,
    // and caches the owner it learned from a successful write.
    const router = track(await cluster.startRouter([a, b]));
    steps.routerFirstGuess = defaultInitialTenantNode("acme", [a.id, b.id]);
    steps.viaRouter = [await work(router.url, "acme", { step: "router-1" }), await work(router.url, "acme", { step: "router-2" })];
    await stop(router, "SIGTERM");

    // Crash: node-a dies without a word. Its lease stays valid until the TTL runs out, so node-b is
    // still refused, then takes the tenant over.
    await stop(a, "SIGKILL");
    const killedAt = Date.now();
    steps.bRightAfterCrash = await work(b.url, "acme", { step: "b-too-early" });
    steps.bTakeover = await workUntil(b.url, "acme", { step: "b-takeover" }, { timeoutMs: ttlMs * 5 });
    steps.takeoverAfterMs = Date.now() - killedAt;

    // node-a restarts with the claim it wrote to disk and presents its old token. The store refuses it.
    a = track(await cluster.startNode("node-a"));
    steps.aRestartClaims = a.ready.unverifiedClaims;
    steps.aLateWrite = await work(a.url, "acme", { step: "a-late" });

    // Graceful stop: SIGTERM releases every lease, so node-a takes both tenants without a TTL wait.
    steps.bStopped = await stop(b, "SIGTERM");
    steps.aAfterHandover = {
      acme: await work(a.url, "acme", { step: "a-after-handover" }),
      globex: await work(a.url, "globex", { step: "globex-a-1" })
    };

    // Crash and restart with nobody else running: the resumed claim is still good, so the write lands.
    await stop(a, "SIGKILL");
    a = track(await cluster.startNode("node-a"));
    steps.aResumed = { claims: a.ready.unverifiedClaims, write: await work(a.url, "acme", { step: "a-resumed" }) };

    steps.journal = (await getJson(`${a.url}/tenants/acme/journal`)).body;
    await stop(a, "SIGTERM");
    return steps;
  } finally {
    for (const proc of live) await stopProcess(proc, "SIGKILL");
  }
}

if (isMain(import.meta.url)) {
  const s = await runMultinodeDrill();
  const owner = (reply) => `${reply.status} ${reply.body.error ?? `token ${reply.body.token}`}${reply.body.currentOwnerId ? `, owner ${reply.body.currentOwnerId}` : ""}`;
  console.log(`control plane: ${s.store}, lease TTL ${s.ttlMs} ms`);
  console.log(`node-a takes acme: ${owner(s.aTakesAcme)}`);
  console.log(`node-b asks for acme: ${owner(s.bRefusedAcme)}`);
  console.log(`node-b takes globex: ${owner(s.bTakesGlobex)}`);
  console.log(`owned: node-a [${s.owned.a.tenants}], node-b [${s.owned.b.tenants}]; node-b reads acme's journal: ${s.journalFromNonOwner.entries.length} entry, owner ${s.journalFromNonOwner.currentOwnerId}`);
  console.log(`router: acme hashes to ${s.routerFirstGuess}; request 1 answered by ${s.viaRouter[0].routedTo} in ${s.viaRouter[0].hops} hop(s), request 2 in ${s.viaRouter[1].hops}`);
  console.log(`node-a killed (SIGKILL); node-b right after: ${owner(s.bRightAfterCrash)}`);
  console.log(`node-b took acme ${s.takeoverAfterMs} ms after the kill: ${owner(s.bTakeover)}`);
  console.log(`node-a restarted with claims [${s.aRestartClaims}]; its late write: ${owner(s.aLateWrite)}`);
  console.log(`node-b stopped (SIGTERM, released in ${s.bStopped.stopped.releasedInMs} ms); node-a took acme: ${owner(s.aAfterHandover.acme)}, globex: ${owner(s.aAfterHandover.globex)}`);
  console.log(`node-a killed and restarted alone with claims [${s.aResumed.claims}]: resumed write ${s.aResumed.write.status}, resumed=${s.aResumed.write.body.resumed}`);
  console.log(`acme journal: ${s.journal.entries.map((entry) => `${entry.payload.step}@${entry.ownerId}#${entry.token}`).join(" ")}`);
}
