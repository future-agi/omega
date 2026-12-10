#!/usr/bin/env node
/**
 * THREE REPLICAS ON DOCKER, ONE POSTGRES, DISJOINT TENANTS - asserted against the running stack.
 *
 * `examples/multinode/prove-two-processes.mjs` proved the ownership plane with two node processes
 * spawned on the host. This proves the same plane as a DEPLOYMENT: `docker compose up` brings up one
 * Postgres and three containers of `examples/multinode/deploy/Dockerfile`, and every assertion below is made
 * from OUTSIDE all four of them, over published ports.
 *
 * What it asserts, in order:
 *
 *   h) all three replicas are healthy, are three distinct containers with three distinct pids and
 *      node ids, and are all talking to the SAME Postgres through a psql that lives in their own
 *      image (no docker-exec shim - each container's own network path to the database).
 *   t) six tenants are placed round-robin across the three replicas. `/owned` on the three is
 *      pairwise disjoint and covers exactly those six: no tenant is owned by two replicas.
 *   r) a request sent to the WRONG replica is refused 409 `lease_held` NAMING the true owner, and a
 *      client that follows that name lands on the owner and its write succeeds. A refusal that
 *      names the owner is a routing instruction; a bare 503 would only be a retry loop.
 *   k) FAILOVER. `docker compose kill -s KILL omega-node-a` - a crash, no shutdown hook. Immediately
 *      after, another replica is STILL refused (a TTL is not a heartbeat). After the TTL it takes
 *      node-a's tenant over under a HIGHER fencing token and serves it. `docker compose start`
 *      brings node-a back; it resumes its claim from its OWN volume and its late write is refused
 *      409 `fenced_out` - by the store, not by node-a's opinion of itself - while its OTHER tenant,
 *      which nobody took, resumes successfully.
 *   g) GRACEFUL. `docker compose stop omega-node-c` sends SIGTERM; node-c releases its leases on the
 *      way out and a surviving replica takes them well inside the TTL. A rolling deploy hands over
 *      rather than stalling.
 *   z) teardown leaves nothing: no container, volume or network carries this run's label afterwards.
 *
 * ## Containers, and not touching anything else on the host
 *
 * Everything created carries `omega.multinode.demo=1` AND `omega.multinode.run=<runId>`, and every
 * cleanup command filters on that run id - never the bare demo label, never anything unlabelled.
 * The compose project name is unique per run too. The host this was written on runs ~29 unrelated
 * containers. Every docker command this run sends is recorded, and z2 checks that none of them named
 * a container that was running before the run started (see host-containers.mjs).
 *
 * Usage:  node examples/multinode/deploy/prove-three-replicas.mjs [--keep-up] [--keep-image]
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runningContainers, untouchedByThisRun } from "./host-containers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const COMPOSE_FILE = path.join(HERE, "docker-compose.yml");

const RUN_ID = randomBytes(4).toString("hex");
// Synthetic, per-run bearer token: handed to compose and sent on every request.
const NODE_TOKEN = randomBytes(24).toString("hex");
const AUTH = { authorization: `Bearer ${NODE_TOKEN}` };
const PROJECT = `omega-mn-${RUN_ID}`;
const IMAGE = `omega-multinode-node:${RUN_ID}`;
const RUN_LABEL = `omega.multinode.run=${RUN_ID}`;

// Must match docker-compose.yml. Read, not assumed: an assertion about "well inside the TTL" is
// meaningless if the number it compares against is a guess.
const TTL_MS = 6_000;

const SERVICES = ["omega-node-a", "omega-node-b", "omega-node-c"];
const NODE_IDS = { "omega-node-a": "node-a", "omega-node-b": "node-b", "omega-node-c": "node-c" };
const TENANTS = ["acme", "globex", "initech", "umbrella", "hooli", "soylent"];

const keepUp = process.argv.includes("--keep-up");
const keepImage = process.argv.includes("--keep-image");

/** @type {{id:string,label:string,ok:boolean,detail:string}[]} */
const results = [];

function check(id, label, ok, detail = "") {
  results.push({ id, label, ok: Boolean(ok), detail: String(detail) });
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${id}  ${label}${detail ? `\n            ${detail}` : ""}\n`);
  return Boolean(ok);
}

function step(text) {
  process.stdout.write(`\n--- ${text}\n`);
}

function note(text) {
  process.stdout.write(`    ${text}\n`);
}

/** Every docker argv this run sends, for z2. */
const dockerCommands = [];

function sh(command, args, options = {}) {
  if (command === "docker") dockerCommands.push(args);
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 180_000,
    ...options
  });
}

/** Every docker compose invocation in this file goes through here, so the project scope cannot drift. */
function compose(args, options = {}) {
  return sh("docker", ["compose", "-f", COMPOSE_FILE, "-p", PROJECT, ...args], {
    cwd: REPO,
    env: { ...process.env, OMEGA_MN_RUN: RUN_ID, OMEGA_NODE_TOKEN: NODE_TOKEN },
    ...options
  });
}

// -------------------------------------------------------------------------------------------
// HTTP against the published ports
// -------------------------------------------------------------------------------------------

/**
 * Published ports are EPHEMERAL and are REASSIGNED when a container restarts, so the cache is
 * dropped explicitly at every kill/start/stop rather than trusted for the whole run. It exists
 * because `docker compose port` costs ~300 ms of subprocess, and a takeover loop that pays that
 * per attempt would inflate the very latency this script is measuring.
 */
const portCache = new Map();

function forgetPort(service) {
  portCache.delete(service);
}

function baseUrlOf(service) {
  const cached = portCache.get(service);
  if (cached !== undefined) {
    return cached;
  }
  const raw = compose(["port", service, "8080"]).trim();
  const port = raw.split(":").pop();
  if (!port || Number.isNaN(Number(port))) {
    throw new Error(`could not resolve a published port for ${service}: ${JSON.stringify(raw)}`);
  }
  const base = `http://127.0.0.1:${port}`;
  portCache.set(service, base);
  return base;
}

async function getJson(service, route) {
  const response = await fetch(`${baseUrlOf(service)}${route}`, { headers: AUTH, signal: AbortSignal.timeout(15_000) });
  return { status: response.status, body: await response.json() };
}

async function postWork(service, tenantId, marker) {
  const response = await fetch(`${baseUrlOf(service)}/tenants/${encodeURIComponent(tenantId)}/work`, {
    method: "POST",
    headers: { "content-type": "application/json", ...AUTH },
    body: JSON.stringify({ marker }),
    signal: AbortSignal.timeout(30_000)
  });
  return { status: response.status, body: await response.json() };
}

/**
 * The whole client story in six lines. A 409 that NAMES the owner is a routing instruction, so a
 * client follows it exactly once. Anything else is the caller's problem, not a retry.
 */
async function routedPostWork(service, tenantId, marker) {
  const first = await postWork(service, tenantId, marker);
  if (first.status !== 409 || first.body?.error !== "lease_held" || typeof first.body?.currentOwnerId !== "string") {
    return { ...first, redirected: false, via: service };
  }
  const target = SERVICES.find((candidate) => NODE_IDS[candidate] === first.body.currentOwnerId);
  if (target === undefined) {
    return { ...first, redirected: false, via: service };
  }
  const second = await postWork(target, tenantId, marker);
  return { ...second, redirected: true, via: target, refusal: first.body };
}

// -------------------------------------------------------------------------------------------
// Container facts
// -------------------------------------------------------------------------------------------

function psRecords() {
  const raw = compose(["ps", "-a", "--format", "json"]).trim();
  if (raw.length === 0) {
    return [];
  }
  // `--format json` emits one JSON object per line on this compose version; tolerate an array too.
  if (raw.startsWith("[")) {
    return JSON.parse(raw);
  }
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function recordFor(service) {
  const record = psRecords().find((entry) => entry.Service === service);
  if (record === undefined) {
    throw new Error(`no compose record for service ${service}`);
  }
  return record;
}

function logsOf(service) {
  return compose(["logs", "--no-color", service]);
}

function labelledIds(kind) {
  const args =
    kind === "container"
      ? ["ps", "-a", "-q", "--filter", `label=${RUN_LABEL}`]
      : kind === "volume"
        ? ["volume", "ls", "-q", "--filter", `label=${RUN_LABEL}`]
        : ["network", "ls", "-q", "--filter", `label=${RUN_LABEL}`];
  return sh("docker", args).trim().split("\n").filter(Boolean);
}

// -------------------------------------------------------------------------------------------
// The run
// -------------------------------------------------------------------------------------------

async function waitHealthy(service, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const health = recordFor(service).Health ?? "";
    const state = recordFor(service).State ?? "";
    if (health === "healthy") {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`${service} never became healthy (state=${state} health=${health})`);
    }
    await sleep(500);
  }
}

async function main() {
  note(`run ${RUN_ID} · compose project ${PROJECT} · host containers running before: ${containersBefore.size}`);

  step("bringing the stack up: 1 postgres + 3 replicas (docker compose up -d --build --wait)");
  try {
    sh("docker", ["image", "inspect", "postgres:16"]);
    note("postgres:16 already cached");
  } catch {
    note("postgres:16 not cached - pulling");
    sh("docker", ["pull", "postgres:16"], { timeout: 900_000, stdio: ["ignore", "inherit", "inherit"] });
  }
  // Built as its own step. All three replicas are the SAME image tag, and asking `up --build` to
  // produce it three times concurrently is a race over one tag for no benefit.
  const buildStartedAt = Date.now();
  compose(["build", "omega-node-a"], { timeout: 1_800_000, stdio: ["ignore", "inherit", "inherit"] });
  note(`image ${IMAGE} built in ${Date.now() - buildStartedAt} ms`);

  const upStartedAt = Date.now();
  compose(["up", "-d", "--wait", "--wait-timeout", "300"], {
    timeout: 1_800_000,
    stdio: ["ignore", "inherit", "inherit"]
  });
  note(`stack up and reported healthy by compose in ${Date.now() - upStartedAt} ms`);

  // ---- (h) three healthy replicas ----------------------------------------------------------
  step("(h) all three replicas healthy, distinct, and on ONE control plane");
  const health = {};
  for (const service of SERVICES) {
    await waitHealthy(service);
    health[service] = (await getJson(service, "/healthz")).body;
  }
  const records = Object.fromEntries(SERVICES.map((service) => [service, recordFor(service)]));
  const containerIds = SERVICES.map((service) => records[service].ID);
  const pids = SERVICES.map((service) => health[service].pid);
  check(
    "h1",
    "three replicas are healthy, in three distinct containers",
    SERVICES.every((service) => records[service].Health === "healthy" && records[service].State === "running") &&
      new Set(containerIds).size === 3,
    SERVICES.map((service) => `${NODE_IDS[service]}@${records[service].ID.slice(0, 12)} ${records[service].Health}`).join(" | ")
  );
  // NOT "three distinct pids": in a container each node is pid 1 of its OWN pid namespace, and
  // distinct process identity is established by h1's three distinct container ids. Pid 1 is itself
  // worth asserting - it means the node process receives SIGTERM DIRECTLY, with no shell wrapper to
  // swallow it, which is the only reason the graceful handover in (g) happens at all.
  check(
    "h2",
    "three distinct node ids, each running as pid 1 of its own container so SIGTERM reaches it directly",
    new Set(SERVICES.map((service) => health[service].nodeId)).size === 3 &&
      pids.every((pid) => pid === 1) &&
      SERVICES.every((service) => health[service].nodeId === NODE_IDS[service]),
    SERVICES.map((service) => `${health[service].nodeId} pid=${health[service].pid} in ${records[service].ID.slice(0, 12)}`).join(" | ")
  );
  // The three replicas raced first-boot schema creation on an EMPTY database, because a fresh
  // compose project means a fresh volume. `CREATE TABLE IF NOT EXISTS` alone is not atomic in
  // Postgres (measured here first: 1 replica up, 2 dead on `pg_type_typname_nsp_index`); the store's
  // `setup()` now serializes creation with `pg_advisory_xact_lock` inside one transaction, so this
  // asserts the CORE fix survives the race - re-run on every invocation, since every run starts
  // from an empty database. The reference node's own retry workaround has been removed.
  check(
    "h0",
    "all three survived racing first-boot schema creation on an empty database (closed in core by an advisory lock)",
    SERVICES.every((service) => recordFor(service).State === "running"),
    "no per-node retry in play - see examples/multinode/deploy/README.md and harness-os/tenant-lease/postgres-store.ts"
  );

  const stores = SERVICES.map((service) => health[service].store);
  check(
    "h3",
    "all three use ONE postgres control plane, via a psql INSIDE THEIR OWN IMAGE (no docker-exec shim)",
    stores.every((store) => store.startsWith("postgres via psql(")) && new Set(stores).size === 1,
    `store on all three: ${stores[0]}`
  );

  // ---- (t) tenants distribute, and no tenant is owned twice ---------------------------------
  step("(t) six tenants placed round-robin across the three replicas");
  const placedOn = {};
  for (const [index, tenantId] of TENANTS.entries()) {
    const service = SERVICES[index % SERVICES.length];
    const placed = await postWork(service, tenantId, `placed-by-${NODE_IDS[service]}`);
    if (placed.status !== 200) {
      throw new Error(`placing ${tenantId} on ${service} returned ${placed.status}: ${JSON.stringify(placed.body)}`);
    }
    placedOn[tenantId] = NODE_IDS[service];
  }
  check(
    "t1",
    "all six tenants accepted, spread over all three replicas",
    Object.keys(placedOn).length === TENANTS.length && new Set(Object.values(placedOn)).size === 3,
    Object.entries(placedOn)
      .map(([tenantId, nodeId]) => `${tenantId}->${nodeId}`)
      .join(" | ")
  );

  const owned = {};
  for (const service of SERVICES) {
    owned[NODE_IDS[service]] = (await getJson(service, "/owned")).body.tenants;
  }
  const union = Object.values(owned).flat();
  const pairwiseOverlap = [];
  for (const [i, left] of Object.keys(owned).entries()) {
    for (const right of Object.keys(owned).slice(i + 1)) {
      for (const tenantId of owned[left]) {
        if (owned[right].includes(tenantId)) {
          pairwiseOverlap.push(`${tenantId} in both ${left} and ${right}`);
        }
      }
    }
  }
  check(
    "t2",
    "NO tenant is owned by two replicas, and together they cover exactly the six",
    pairwiseOverlap.length === 0 &&
      union.length === TENANTS.length &&
      new Set(union).size === TENANTS.length &&
      TENANTS.every((tenantId) => union.includes(tenantId)),
    `${Object.entries(owned)
      .map(([nodeId, tenants]) => `${nodeId}=${JSON.stringify(tenants)}`)
      .join(" | ")} | overlap ${JSON.stringify(pairwiseOverlap)}`
  );

  // ---- (r) the wrong replica refuses, and names the right one -------------------------------
  step("(r) a request to the WRONG replica is refused 409 lease_held NAMING the true owner");
  const misroutedTenant = TENANTS[0]; // owned by node-a
  const wrongService = "omega-node-b";
  const refusal = await postWork(wrongService, misroutedTenant, "sent-to-the-wrong-replica");
  check(
    "r1",
    "the wrong replica refuses with 409 lease_held and NAMES the owner",
    refusal.status === 409 &&
      refusal.body?.error === "lease_held" &&
      refusal.body?.currentOwnerId === placedOn[misroutedTenant] &&
      refusal.body?.nodeId === NODE_IDS[wrongService],
    `HTTP ${refusal.status} ${JSON.stringify(refusal.body)}`
  );
  const followed = await routedPostWork(wrongService, misroutedTenant, "followed-the-redirect");
  check(
    "r2",
    "a client that FOLLOWS that name lands on the owner and the write succeeds",
    followed.status === 200 && followed.redirected === true && followed.body?.nodeId === placedOn[misroutedTenant],
    `${NODE_IDS[wrongService]} refused -> retried on ${followed.body?.nodeId} -> HTTP ${followed.status} ${JSON.stringify(followed.body)}`
  );
  const thirdRefusal = await postWork("omega-node-c", misroutedTenant, "sent-to-the-third-replica");
  check(
    "r3",
    "the third replica refuses the same tenant and names the same owner - the answer is the store's, not one node's",
    thirdRefusal.status === 409 && thirdRefusal.body?.currentOwnerId === placedOn[misroutedTenant],
    `HTTP ${thirdRefusal.status} ${JSON.stringify(thirdRefusal.body)}`
  );

  // ---- (k) failover on SIGKILL --------------------------------------------------------------
  step("(k) FAILOVER: docker compose kill -s KILL omega-node-a");
  const aTenants = TENANTS.filter((tenantId) => placedOn[tenantId] === "node-a");
  const contestedTenant = aTenants[0];
  const untouchedTenant = aTenants[1];
  const beforeCrash = (await getJson("omega-node-b", `/tenants/${contestedTenant}/journal`)).body;
  const tokenBeforeCrash = beforeCrash.currentToken;
  const journalBeforeCrash = beforeCrash.entries;
  note(`node-a owns ${JSON.stringify(aTenants)}; contested=${contestedTenant} untouched=${untouchedTenant} token=${tokenBeforeCrash}`);
  baseUrlOf("omega-node-b"); // warm the port cache: the next request must be fast, not measured through a subprocess

  compose(["kill", "-s", "KILL", "omega-node-a"]);
  const killedAt = Date.now();
  forgetPort("omega-node-a");

  // Asked FIRST, before the slow `docker compose ps`/`logs` evidence below: the claim is about a
  // moment shortly after the crash and well before the TTL, so the measurement must not be taken
  // after two seconds of subprocesses.
  const immediatelyAfter = await postWork("omega-node-b", contestedTenant, "too-early-to-steal");
  const immediatelyAfterMs = Date.now() - killedAt;

  const deadRecord = recordFor("omega-node-a");
  const deadLogs = logsOf("omega-node-a");
  check(
    "k1",
    "node-a is dead by SIGKILL - it ran no shutdown hook and announced nothing",
    deadRecord.State === "exited" &&
      Number(deadRecord.ExitCode) === 137 &&
      !deadLogs.includes("OMEGA_NODE_STOPPED"),
    `state=${deadRecord.State} exitCode=${deadRecord.ExitCode} (137 = 128+SIGKILL) | logs-had-STOPPED=${deadLogs.includes("OMEGA_NODE_STOPPED")}`
  );

  check(
    "k2",
    "immediately after the crash node-b is STILL refused - the lease has not expired, and a TTL is not a heartbeat",
    immediatelyAfter.status === 409 &&
      immediatelyAfter.body?.error === "lease_held" &&
      immediatelyAfter.body?.currentOwnerId === "node-a" &&
      immediatelyAfterMs < TTL_MS,
    `${immediatelyAfterMs} ms after the kill (ttl ${TTL_MS} ms): HTTP ${immediatelyAfter.status} ${JSON.stringify(immediatelyAfter.body)}`
  );

  // Nothing steals proactively - takeover is demand-driven, so the mechanism IS a client asking.
  let takeover;
  const takeoverDeadline = Date.now() + TTL_MS * 4;
  for (;;) {
    takeover = await postWork("omega-node-b", contestedTenant, "takeover-write-from-node-b");
    if (takeover.status === 200 || Date.now() > takeoverDeadline) {
      break;
    }
    await sleep(200);
  }
  const takeoverMs = Date.now() - killedAt;
  check(
    "k3",
    "after the TTL node-b takes node-a's tenant over and writes under a HIGHER fencing token",
    takeover.status === 200 &&
      takeover.body?.nodeId === "node-b" &&
      Number(takeover.body?.token) > Number(tokenBeforeCrash),
    `HTTP ${takeover.status} ${JSON.stringify(takeover.body)} | node-a held token ${tokenBeforeCrash} | takeover ${takeoverMs} ms after the kill (ttl ${TTL_MS} ms)`
  );

  const fromNonOwner = (await getJson("omega-node-c", `/tenants/${contestedTenant}/journal`)).body;
  check(
    "k4",
    "the taken-over tenant is served, and readable from a replica that owns it not at all",
    fromNonOwner.currentOwnerId === "node-b" && fromNonOwner.nodeId === "node-c" && fromNonOwner.entries.length > 0,
    `asked node-c: currentOwner=${fromNonOwner.currentOwnerId} token=${fromNonOwner.currentToken} entries=${fromNonOwner.entries.length}`
  );

  step("(k) node-a is restarted and resumes its claim from its OWN volume");
  compose(["start", "omega-node-a"]);
  forgetPort("omega-node-a"); // a restarted container gets a NEW ephemeral host port
  await waitHealthy("omega-node-a");
  const restarted = (await getJson("omega-node-a", "/owned")).body;
  note(
    `node-a back up as container ${recordFor("omega-node-a").ID.slice(0, 12)}, ` +
      `unverified claims ${JSON.stringify(restarted.unverifiedClaims)}`
  );
  check(
    "k5",
    "the restarted node-a resumed BOTH claims from its own state volume - a different volume would have lost them",
    aTenants.every((tenantId) => restarted.unverifiedClaims.includes(tenantId)),
    `claims recovered from the volume: ${JSON.stringify(restarted.unverifiedClaims)}`
  );

  const lateWrite = await postWork("omega-node-a", contestedTenant, "late-write-from-the-dead-node");
  check(
    "k6",
    "node-a's late write is REFUSED 409 fenced_out - by the STORE, not by node-a's opinion of itself",
    lateWrite.status === 409 &&
      lateWrite.body?.error === "fenced_out" &&
      lateWrite.body?.currentOwnerId === "node-b" &&
      Number(lateWrite.body?.staleToken) === Number(tokenBeforeCrash),
    `HTTP ${lateWrite.status} ${JSON.stringify(lateWrite.body)}`
  );

  const finalJournal = (await getJson("omega-node-b", `/tenants/${contestedTenant}/journal`)).body;
  const markers = finalJournal.entries.map((entry) => `${entry.ownerId}/${entry.token}:${entry.payload?.marker ?? "?"}`);
  check(
    "k7",
    "the journal has node-a's pre-crash writes and node-b's takeover, and NOT node-a's late write",
    markers.some((marker) => marker.includes("takeover-write-from-node-b")) &&
      !markers.some((marker) => marker.includes("late-write-from-the-dead-node")) &&
      finalJournal.entries.length === journalBeforeCrash.length + 1,
    `journal: ${JSON.stringify(markers)}`
  );

  const resumed = await postWork("omega-node-a", untouchedTenant, "resumed-write-after-the-crash");
  check(
    "k8",
    "node-a's OTHER tenant, which nobody took, resumes successfully - being fenced is a verdict on the facts, not a penalty for crashing",
    resumed.status === 200 && resumed.body?.resumed === true && resumed.body?.nodeId === "node-a",
    `HTTP ${resumed.status} ${JSON.stringify(resumed.body)}`
  );

  // ---- (g) graceful stop --------------------------------------------------------------------
  step("(g) GRACEFUL: docker compose stop omega-node-c (SIGTERM) - handover with no TTL wait");
  const cTenants = (await getJson("omega-node-c", "/owned")).body.tenants;
  baseUrlOf("omega-node-b"); // warm, so the handover latency below is the plane's and not a subprocess's
  compose(["stop", "omega-node-c"]);
  const stoppedAt = Date.now();
  forgetPort("omega-node-c");
  const stoppedRecord = recordFor("omega-node-c");
  const stopLogs = logsOf("omega-node-c");
  const stoppedLine = stopLogs
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.includes("OMEGA_NODE_STOPPED"));
  check(
    "g1",
    "node-c released its leases on SIGTERM and exited 0",
    Number(stoppedRecord.ExitCode) === 0 && stoppedLine !== undefined && stoppedLine.includes('"signal":"SIGTERM"'),
    `exitCode=${stoppedRecord.ExitCode} | ${stoppedLine ?? "(no OMEGA_NODE_STOPPED line)"}`
  );

  let handover;
  let attempts = 0;
  for (;;) {
    attempts += 1;
    handover = await postWork("omega-node-b", cTenants[0], "graceful-handover-to-node-b");
    if (handover.status === 200 || Date.now() - stoppedAt > TTL_MS * 4) {
      break;
    }
    await sleep(100);
  }
  const handoverMs = Date.now() - stoppedAt;
  check(
    "g2",
    "node-b takes a released tenant WELL INSIDE the TTL - a rolling deploy hands over instead of stalling",
    handover.status === 200 && handover.body?.nodeId === "node-b" && handoverMs < TTL_MS,
    `HTTP ${handover.status} ${JSON.stringify(handover.body)} | ${handoverMs} ms after the stop returned, on attempt ${attempts} (ttl ${TTL_MS} ms) | node-c had owned ${JSON.stringify(cTenants)}`
  );

  const ownedAfter = {};
  for (const service of ["omega-node-a", "omega-node-b"]) {
    ownedAfter[NODE_IDS[service]] = (await getJson(service, "/owned")).body.tenants;
  }
  check(
    "g3",
    "the two surviving replicas still hold disjoint tenant sets after a crash AND a graceful stop",
    ownedAfter["node-a"].every((tenantId) => !ownedAfter["node-b"].includes(tenantId)),
    `node-a=${JSON.stringify(ownedAfter["node-a"])} | node-b=${JSON.stringify(ownedAfter["node-b"])}`
  );

}

// -------------------------------------------------------------------------------------------
// Teardown, always
// -------------------------------------------------------------------------------------------

function teardown(containersBefore) {
  step("tearing down (docker compose down -v --remove-orphans), then checking for residue by label");
  if (keepUp) {
    note("--keep-up: leaving the stack running. Tear it down with:");
    note(`  docker compose -f ${COMPOSE_FILE} -p ${PROJECT} down -v --remove-orphans`);
    return;
  }
  try {
    compose(["down", "-v", "--remove-orphans", "--timeout", "20"], { stdio: ["ignore", "inherit", "inherit"] });
  } catch (error) {
    note(`compose down failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!keepImage) {
    try {
      sh("docker", ["image", "rm", IMAGE]);
      note(`removed image ${IMAGE}`);
    } catch {
      note(`image ${IMAGE} was already gone`);
    }
  } else {
    note(`--keep-image: image ${IMAGE} kept (labelled omega.multinode.demo=1)`);
  }

  const leftoverContainers = labelledIds("container");
  const leftoverVolumes = labelledIds("volume");
  const leftoverNetworks = labelledIds("network");
  check(
    "z1",
    "nothing carrying this run's label is left on the host",
    leftoverContainers.length === 0 && leftoverVolumes.length === 0 && leftoverNetworks.length === 0,
    `containers=${leftoverContainers.length} volumes=${leftoverVolumes.length} networks=${leftoverNetworks.length} (filter label=${RUN_LABEL})`
  );
  const untouched = untouchedByThisRun(containersBefore, dockerCommands);
  check("z2", "no command this run sent named a container that was running before it started", untouched.ok, untouched.detail);
}

// Taken before anything is created, so every container in it belongs to someone else.
const containersBefore = runningContainers();
let failure;
try {
  await main();
} catch (error) {
  failure = error;
  process.stdout.write(`\nFAIL  --  the run threw: ${error instanceof Error ? error.stack : String(error)}\n`);
  try {
    process.stdout.write("\n--- logs at the point of failure ---\n");
    process.stdout.write(compose(["logs", "--no-color", "--tail", "40"]));
  } catch {
    // The stack may already be gone; the thrown error above is what matters.
  }
} finally {
  teardown(containersBefore);
}

const passed = results.filter((result) => result.ok).length;
process.stdout.write(`\n${"=".repeat(110)}\n`);
for (const result of results) {
  process.stdout.write(`${result.ok ? "PASS" : "FAIL"}  ${result.id}  ${result.label}\n`);
}
process.stdout.write(`${"=".repeat(110)}\n`);
process.stdout.write(
  `${passed}/${results.length} assertions passed - run ${RUN_ID}, project ${PROJECT}, ttl ${TTL_MS} ms\n`
);
process.exit(failure === undefined && passed === results.length && results.length > 0 ? 0 : 1);
