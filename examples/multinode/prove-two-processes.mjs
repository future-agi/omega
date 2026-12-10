#!/usr/bin/env node
/**
 * TWO REAL OS PROCESSES, ONE SHARED POSTGRES, DISJOINT TENANTS.
 *
 * The unit tests prove the mechanism with two manager instances inside one vitest process. That is
 * not two servers, and a reader is entitled to say so. This script closes that gap: it boots a real
 * throwaway Postgres, spawns two REAL `node.mjs` processes on different ports, and asserts the
 * ownership claims against the running HTTP servers - over the network, from outside both of them.
 *
 * What it asserts, in order:
 *
 *   a) node A takes `acme`; node B asking for `acme` is refused 409 `lease_held` NAMING node A.
 *   b) node B takes `globex` at the same time; both write, concurrently (overlapping time windows).
 *   c) no tenant is owned by both - `/owned` on the two processes is disjoint.
 *   d) FAILOVER. `kill -9` node A: it announces nothing, exactly like a crash. Immediately after,
 *      B is STILL refused (the lease has not expired - a TTL is not a heartbeat). After the TTL, B
 *      takes `acme` over and writes. Node A is then restarted, resumes its claim from its own disk,
 *      and its late write is REFUSED 409 `fenced_out`. The journal contains B's write and A's
 *      pre-crash write, and does NOT contain A's late one.
 *   e) GRACEFUL. SIGTERM a node: it releases its leases on the way out, and the other node takes
 *      the tenant IMMEDIATELY - no TTL wait.
 *   f) The resume path's SUCCESS branch: `kill -9` a node that owns a tenant nobody else wants,
 *      restart it, and its resumed write under the OLD token is accepted. Being fenced is a verdict
 *      the store passes on the facts, not a penalty for having crashed.
 *
 * ## Containers and cleanup
 *
 * Everything created here is labelled `omega.multinode.demo=1` AND `omega.multinode.run=<runId>`.
 * Cleanup only ever removes by that run id. Nothing else on the host is touched.
 *
 * ## How the nodes reach Postgres, stated plainly
 *
 * `psql` is not installed on the development host this was written on, and the lease store's query
 * seam is SYNCHRONOUS by construction, so no async Node driver can satisfy it (see
 * `./pg-client.mjs`). The nodes therefore run `psql` inside the Postgres container
 * (`OMEGA_LEASE_PG_PSQL_DOCKER`) and pass it the ordinary connection string. Every statement still
 * executes in the one shared database, and the concurrency semantics are exactly those of any other
 * client - but this run does NOT exercise the node host's own TCP path to Postgres. In a container
 * image with `postgresql-client` installed you set `OMEGA_LEASE_PG` alone and it does.
 *
 * Usage:  node examples/multinode/prove-two-processes.mjs
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NODE_SCRIPT = path.join(HERE, "node.mjs");

const RUN_ID = randomBytes(4).toString("hex");
const PG_CONTAINER = `omega-multinode-pg-${RUN_ID}`;
const PG_DB = "omega_multinode";
const PG_PASSWORD = "omega-multinode-demo";
const PG_CONN = `postgres://postgres:${PG_PASSWORD}@127.0.0.1:5432/${PG_DB}`;

// Synthetic, per-run. The nodes require it only off loopback, but the proof carries it anyway so the
// authenticated path is the one that is exercised.
const NODE_TOKEN = randomBytes(24).toString("hex");
const AUTH = { authorization: `Bearer ${NODE_TOKEN}` };

const TTL_MS = 6_000;
const RENEW_MS = 2_000;

const workDir = mkdtempSync(path.join(os.tmpdir(), `omega-multinode-${RUN_ID}-`));

/** @type {{id:string,label:string,ok:boolean,detail:string}[]} */
const results = [];
/** @type {{name:string,child:import("node:child_process").ChildProcess,out:string[],err:string[],port:number,pid:number}[]} */
const spawned = [];

function check(id, label, ok, detail = "") {
  results.push({ id, label, ok: Boolean(ok), detail: String(detail) });
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${id}  ${label}${detail ? `\n            ${detail}` : ""}\n`);
  return Boolean(ok);
}

function step(text) {
  process.stdout.write(`\n--- ${text}\n`);
}

function sh(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
    ...options
  });
}

// -------------------------------------------------------------------------------------------
// Postgres
// -------------------------------------------------------------------------------------------

function startPostgres() {
  step(`booting throwaway Postgres 16 (container ${PG_CONTAINER}, run ${RUN_ID})`);
  try {
    sh("docker", ["image", "inspect", "postgres:16"]);
  } catch {
    process.stdout.write("    postgres:16 not cached - pulling\n");
    sh("docker", ["pull", "postgres:16"], { timeout: 600_000, stdio: ["ignore", "inherit", "inherit"] });
  }
  sh("docker", [
    "run",
    "-d",
    "--rm",
    "--name",
    PG_CONTAINER,
    "--label",
    "omega.multinode.demo=1",
    "--label",
    `omega.multinode.run=${RUN_ID}`,
    "-e",
    `POSTGRES_PASSWORD=${PG_PASSWORD}`,
    "-e",
    `POSTGRES_DB=${PG_DB}`,
    "postgres:16"
  ]);
}

async function waitForPostgres() {
  // postgres:16 starts, runs initdb, then RESTARTS once. A single pg_isready can land in the window
  // before that restart, so require two consecutive passes a second apart.
  const deadline = Date.now() + 120_000;
  let consecutive = 0;
  for (;;) {
    try {
      sh("docker", ["exec", PG_CONTAINER, "pg_isready", "-U", "postgres", "-d", PG_DB], { timeout: 15_000 });
      consecutive += 1;
      if (consecutive >= 2) {
        process.stdout.write("    postgres ready\n");
        return;
      }
    } catch {
      consecutive = 0;
    }
    if (Date.now() > deadline) {
      throw new Error("postgres never became ready within 120s");
    }
    await sleep(1_000);
  }
}

// -------------------------------------------------------------------------------------------
// Nodes
// -------------------------------------------------------------------------------------------

async function startNode(nodeId, { note = "" } = {}) {
  const stateDir = path.join(workDir, `state-${nodeId}`);
  mkdirSync(stateDir, { recursive: true });
  const child = spawn(process.execPath, [NODE_SCRIPT], {
    env: {
      ...process.env,
      OMEGA_NODE_ID: nodeId,
      OMEGA_NODE_TOKEN: NODE_TOKEN,
      OMEGA_PORT: "0",
      OMEGA_LEASE_PG: PG_CONN,
      OMEGA_LEASE_PG_PSQL_DOCKER: PG_CONTAINER,
      OMEGA_LEASE_TTL_MS: String(TTL_MS),
      OMEGA_LEASE_RENEW_MS: String(RENEW_MS),
      OMEGA_STATE_DIR: stateDir
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const record = { name: nodeId, child, out: [], err: [], port: 0, pid: child.pid ?? -1, exited: false };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => record.out.push(chunk));
  child.stderr.on("data", (chunk) => record.err.push(chunk));
  child.on("exit", (code, signal) => {
    record.exited = true;
    record.exitCode = code;
    record.exitSignal = signal;
  });
  spawned.push(record);

  const deadline = Date.now() + 90_000;
  for (;;) {
    const line = record.out.join("").split("\n").find((candidate) => candidate.startsWith("OMEGA_NODE_READY "));
    if (line !== undefined) {
      const ready = JSON.parse(line.slice("OMEGA_NODE_READY ".length));
      record.port = ready.port;
      record.pid = ready.pid;
      record.ready = ready;
      process.stdout.write(
        `    ${nodeId} up: pid ${ready.pid}, port ${ready.port}${note ? ` (${note})` : ""}` +
          `${ready.unverifiedClaims.length > 0 ? `, unverified claims ${JSON.stringify(ready.unverifiedClaims)}` : ""}\n`
      );
      return record;
    }
    if (record.exited) {
      throw new Error(`${nodeId} exited before it was ready:\n${record.err.join("")}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`${nodeId} never printed a ready line:\n${record.err.join("")}`);
    }
    await sleep(100);
  }
}

async function waitForExit(record, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!record.exited) {
    if (Date.now() > deadline) {
      return false;
    }
    await sleep(25);
  }
  return true;
}

// -------------------------------------------------------------------------------------------
// HTTP against the running servers
// -------------------------------------------------------------------------------------------

async function work(node, tenantId, payload) {
  const startedAtMs = Date.now();
  const response = await fetch(`http://127.0.0.1:${node.port}/tenants/${encodeURIComponent(tenantId)}/work`, {
    method: "POST",
    headers: { "content-type": "application/json", ...AUTH },
    body: JSON.stringify(payload)
  });
  const body = await response.json();
  return { status: response.status, body, startedAtMs, endedAtMs: Date.now() };
}

async function getJson(node, pathname) {
  const response = await fetch(`http://127.0.0.1:${node.port}${pathname}`, { headers: AUTH });
  return { status: response.status, body: await response.json() };
}

function markersOf(entries) {
  return entries.map((entry) => `${entry.ownerId}/${entry.token}:${entry.payload?.marker ?? "?"}`);
}

// -------------------------------------------------------------------------------------------
// The proof
// -------------------------------------------------------------------------------------------

async function main() {
  startPostgres();
  await waitForPostgres();

  step("spawning two real node processes");
  let nodeA = await startNode("node-a");
  const nodeB = await startNode("node-b");

  const healthA = await getJson(nodeA, "/healthz");
  const healthB = await getJson(nodeB, "/healthz");
  check(
    "a0",
    "two separate OS processes are serving",
    healthA.body.ok === true &&
      healthB.body.ok === true &&
      healthA.body.pid !== healthB.body.pid &&
      nodeA.port !== nodeB.port,
    `A pid=${healthA.body.pid} port=${nodeA.port} | B pid=${healthB.body.pid} port=${nodeB.port} | store=${healthA.body.store}`
  );

  // ---- (a) ------------------------------------------------------------------------------------
  step("(a) node A takes 'acme'; node B is refused and told who holds it");
  const takeAcme = await work(nodeA, "acme", { marker: "before-the-crash", from: "node-a" });
  check("a1", "A takes 'acme' and writes", takeAcme.status === 200 && takeAcme.body.nodeId === "node-a",
    `HTTP ${takeAcme.status} ${JSON.stringify(takeAcme.body)}`);

  const refusedAcme = await work(nodeB, "acme", { marker: "must-never-land", from: "node-b" });
  check(
    "a2",
    "B is refused 409 lease_held, NAMING node-a (routable, not a retry)",
    refusedAcme.status === 409 &&
      refusedAcme.body.error === "lease_held" &&
      refusedAcme.body.currentOwnerId === "node-a",
    `HTTP ${refusedAcme.status} ${JSON.stringify(refusedAcme.body)}`
  );

  // ---- (b) ------------------------------------------------------------------------------------
  step("(b) B takes 'globex' at the same time; both write concurrently");
  const [concurrentA, concurrentB] = await Promise.all([
    work(nodeA, "acme", { marker: "concurrent-a", from: "node-a" }),
    work(nodeB, "globex", { marker: "concurrent-b", from: "node-b" })
  ]);
  const overlapMs =
    Math.min(concurrentA.endedAtMs, concurrentB.endedAtMs) -
    Math.max(concurrentA.startedAtMs, concurrentB.startedAtMs);
  check(
    "b1",
    "both writes succeed, on different nodes, with OVERLAPPING time windows",
    concurrentA.status === 200 &&
      concurrentB.status === 200 &&
      concurrentA.body.nodeId === "node-a" &&
      concurrentB.body.nodeId === "node-b" &&
      overlapMs > 0,
    `A[${concurrentA.startedAtMs}..${concurrentA.endedAtMs}] seq=${concurrentA.body.seq} | ` +
      `B[${concurrentB.startedAtMs}..${concurrentB.endedAtMs}] seq=${concurrentB.body.seq} | overlap=${overlapMs}ms`
  );

  // ---- (c) ------------------------------------------------------------------------------------
  step("(c) the two processes own disjoint tenant sets");
  const ownedA = await getJson(nodeA, "/owned");
  const ownedB = await getJson(nodeB, "/owned");
  const overlapTenants = ownedA.body.tenants.filter((tenant) => ownedB.body.tenants.includes(tenant));
  check(
    "c1",
    "no tenant is owned by both",
    overlapTenants.length === 0 &&
      ownedA.body.tenants.includes("acme") &&
      ownedB.body.tenants.includes("globex") &&
      !ownedA.body.tenants.includes("globex") &&
      !ownedB.body.tenants.includes("acme"),
    `A owns ${JSON.stringify(ownedA.body.tenants)} | B owns ${JSON.stringify(ownedB.body.tenants)} | overlap ${JSON.stringify(overlapTenants)}`
  );

  // ---- (d) ------------------------------------------------------------------------------------
  step("(d) FAILOVER: kill -9 node A - it announces nothing");
  const preCrashJournal = (await getJson(nodeB, "/tenants/acme/journal")).body.entries;
  const deadA = nodeA;
  deadA.child.kill("SIGKILL");
  const aDied = await waitForExit(deadA, 10_000);
  check("d1", "node A is dead (SIGKILL, no shutdown hook ran)", aDied && deadA.exitSignal === "SIGKILL",
    `exited=${deadA.exited} signal=${String(deadA.exitSignal)} stdout-had-STOPPED=${deadA.out.join("").includes("OMEGA_NODE_STOPPED")}`);

  const tooSoon = await work(nodeB, "acme", { marker: "too-soon", from: "node-b" });
  check(
    "d2",
    "immediately after the crash B is STILL refused - the lease has not expired yet",
    tooSoon.status === 409 && tooSoon.body.error === "lease_held" && tooSoon.body.currentOwnerId === "node-a",
    `HTTP ${tooSoon.status} ${JSON.stringify(tooSoon.body)}`
  );

  const takeoverStartedMs = Date.now();
  let takeover;
  const takeoverDeadline = Date.now() + TTL_MS * 4 + 15_000;
  for (;;) {
    takeover = await work(nodeB, "acme", { marker: "takeover-write-from-node-b", from: "node-b" });
    if (takeover.status === 200) {
      break;
    }
    if (Date.now() > takeoverDeadline) {
      break;
    }
    await sleep(500);
  }
  const takeoverMs = Date.now() - takeoverStartedMs;
  check(
    "d3",
    "after the TTL, B takes 'acme' over and writes under a HIGHER fencing token",
    takeover.status === 200 && takeover.body.nodeId === "node-b" && takeover.body.token > takeAcme.body.token,
    `HTTP ${takeover.status} ${JSON.stringify(takeover.body)} | A held token ${takeAcme.body.token} | takeover after ${takeoverMs}ms (ttl ${TTL_MS}ms)`
  );

  step("(d) node A is restarted and resumes its claim from its own disk");
  nodeA = await startNode("node-a", { note: "restarted after the crash" });
  const lateWrite = await work(nodeA, "acme", { marker: "late-write-from-node-a", from: "node-a" });
  check(
    "d4",
    "A's late write is REFUSED 409 fenced_out - by the STORE, not by A's own opinion",
    lateWrite.status === 409 &&
      lateWrite.body.error === "fenced_out" &&
      lateWrite.body.currentOwnerId === "node-b" &&
      lateWrite.body.staleToken < lateWrite.body.currentToken,
    `HTTP ${lateWrite.status} ${JSON.stringify(lateWrite.body)}`
  );

  const journal = (await getJson(nodeB, "/tenants/acme/journal")).body;
  const markers = journal.entries.map((entry) => entry.payload?.marker);
  check(
    "d5",
    "the journal has A's pre-crash write and B's takeover write, and NOT A's late write",
    markers.includes("before-the-crash") &&
      markers.includes("takeover-write-from-node-b") &&
      !markers.includes("late-write-from-node-a") &&
      !markers.includes("must-never-land") &&
      journal.entries.at(-1)?.ownerId === "node-b" &&
      journal.entries.length === preCrashJournal.length + 1,
    `journal: ${JSON.stringify(markersOf(journal.entries))}`
  );

  // ---- (e) ------------------------------------------------------------------------------------
  step("(e) GRACEFUL: SIGTERM node B - the other node takes its tenant with no TTL wait");
  const ownedBBeforeTerm = (await getJson(nodeB, "/owned")).body.tenants;
  const termAtMs = Date.now();
  nodeB.child.kill("SIGTERM");
  const bExited = await waitForExit(nodeB, 15_000);
  const bExitMs = Date.now() - termAtMs;
  check("e1", "B released its leases and exited on SIGTERM", bExited && nodeB.exitCode === 0,
    `exited in ${bExitMs}ms code=${String(nodeB.exitCode)} | ${nodeB.out.join("").split("\n").find((l) => l.startsWith("OMEGA_NODE_STOPPED")) ?? "(no stopped line)"}`);

  const handover = await work(nodeA, "globex", { marker: "graceful-handover-to-node-a", from: "node-a" });
  const handoverMs = Date.now() - termAtMs;
  check(
    "e2",
    "A takes 'globex' IMMEDIATELY - well inside the TTL, so a rolling deploy does not stall",
    handover.status === 200 && handover.body.nodeId === "node-a" && handoverMs < TTL_MS,
    `HTTP ${handover.status} ${JSON.stringify(handover.body)} | ${handoverMs}ms after SIGTERM (ttl ${TTL_MS}ms) | B had owned ${JSON.stringify(ownedBBeforeTerm)}`
  );

  const ownedAAfter = (await getJson(nodeA, "/owned")).body.tenants;
  check("e3", "A now owns 'globex'", ownedAAfter.includes("globex"), `A owns ${JSON.stringify(ownedAAfter)}`);

  // ---- (f) ------------------------------------------------------------------------------------
  step("(f) the resume path's SUCCESS branch: crash and restart with nobody contending");
  const crashedA = nodeA;
  crashedA.child.kill("SIGKILL");
  await waitForExit(crashedA, 10_000);
  nodeA = await startNode("node-a", { note: "restarted, uncontended" });
  const resumed = await work(nodeA, "globex", { marker: "resumed-write-after-crash", from: "node-a" });
  check(
    "f1",
    "the resumed write under the OLD token is ACCEPTED when nothing took the tenant",
    resumed.status === 200 && resumed.body.resumed === true && resumed.body.token === handover.body.token,
    `HTTP ${resumed.status} ${JSON.stringify(resumed.body)} | token before the crash ${handover.body.token}`
  );

  const globexJournal = (await getJson(nodeA, "/tenants/globex/journal")).body;
  check(
    "f2",
    "'globex' journal reads correctly from the surviving node",
    globexJournal.entries.length >= 3 && globexJournal.currentOwnerId === "node-a",
    `owner=${globexJournal.currentOwnerId} entries=${JSON.stringify(markersOf(globexJournal.entries))}`
  );
}

// -------------------------------------------------------------------------------------------
// Cleanup - only ever what this run created
// -------------------------------------------------------------------------------------------

function cleanup() {
  step("cleanup");
  for (const record of spawned) {
    if (!record.exited) {
      try {
        record.child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    try {
      writeFileSync(path.join(workDir, `${record.name}-${record.pid}.stdout.log`), record.out.join(""), "utf8");
      writeFileSync(path.join(workDir, `${record.name}-${record.pid}.stderr.log`), record.err.join(""), "utf8");
    } catch {
      // logs are a convenience, never a reason to fail cleanup
    }
  }
  try {
    sh("docker", ["rm", "-f", PG_CONTAINER], { timeout: 60_000 });
    process.stdout.write(`    removed container ${PG_CONTAINER}\n`);
  } catch {
    process.stdout.write(`    container ${PG_CONTAINER} already gone (started with --rm)\n`);
  }
  // Belt and braces, scoped to THIS RUN's label only. Never the bare demo label, never unlabeled.
  try {
    const stragglers = sh("docker", ["ps", "-aq", "--filter", `label=omega.multinode.run=${RUN_ID}`])
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    for (const id of stragglers) {
      sh("docker", ["rm", "-f", id], { timeout: 60_000 });
      process.stdout.write(`    removed straggler ${id}\n`);
    }
    process.stdout.write(`    containers still carrying label omega.multinode.run=${RUN_ID}: ${stragglers.length === 0 ? "none" : stragglers.length}\n`);
  } catch (error) {
    process.stdout.write(`    label sweep failed: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.stdout.write(`    node process logs kept in ${workDir}\n`);
}

let failure;
try {
  await main();
} catch (error) {
  failure = error;
  check("xx", "the proof ran to completion", false, error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  const failed = results.filter((result) => !result.ok);
  if (failed.length > 0) {
    for (const record of spawned) {
      process.stdout.write(`\n=== ${record.name} (pid ${record.pid}) stderr tail ===\n`);
      process.stdout.write(record.err.join("").split("\n").slice(-25).join("\n") + "\n");
    }
  }
  cleanup();
  process.stdout.write(`\n${"=".repeat(78)}\n`);
  for (const result of results) {
    process.stdout.write(`${result.ok ? "PASS" : "FAIL"}  ${result.id}  ${result.label}\n`);
  }
  process.stdout.write(
    `${"=".repeat(78)}\n${results.filter((r) => r.ok).length}/${results.length} assertions passed` +
      ` - run ${RUN_ID}, ttl ${TTL_MS}ms, renew ${RENEW_MS}ms\n`
  );
  try {
    rmSync(path.join(workDir, "nothing"), { force: true });
  } catch {
    // no-op
  }
  if (failed.length > 0 || failure !== undefined) {
    process.exit(1);
  }
  process.exit(0);
}
