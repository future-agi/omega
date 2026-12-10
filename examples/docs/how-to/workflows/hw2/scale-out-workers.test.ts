// "Scale out workers": several workers on one store run every queued run exactly once; each claim
// writes a lease that names the claiming host and is released when the run ends; a live lease held by
// any host, this one included, blocks recovery until it expires.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { DurableRunController, SqliteDurableRunStore, createOmega } from "@omega/core";
import { SqliteLeaseStore, main, report, startWorker } from "./scale-out-workers.ts";

function tempDir(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-workers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function open(dir: string, leaseTtlMs = 10 * 60_000) {
  const store = await SqliteDurableRunStore.open(join(dir, "runs.sqlite"));
  const leaseStore = new SqliteLeaseStore(join(dir, "leases.sqlite"));
  const controller = new DurableRunController({
    runtime: createOmega().runtime,
    store,
    leaseStore,
    leaseTtlMs
  });
  return { store, leaseStore, controller, close: () => (store.close(), leaseStore.close()) };
}

test("step 3: three workers on one store run each of six runs exactly once", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = tempDir(t);
  const results = await main(dir);
  const ran = results.flatMap((result) => result.runs.map((run) => run.id));
  assert.equal(ran.length, 6);
  assert.equal(new Set(ran).size, 6);

  const { store, leaseStore, close } = await open(dir);
  t.after(close);
  const runs = await store.list();
  assert.deepEqual(runs.map((run) => run.status), Array(6).fill("succeeded"));
  for (const run of runs) {
    assert.match(String(run.metadata?.assignedWorkerId), /^worker-[123]$/);
    assert.equal(await leaseStore.readLease(run.id), undefined, "a finished run's lease is released");
  }
});

test("step 1: a claim writes a lease naming this host, valid for leaseTtlMs", async (t) => {
  const { controller, leaseStore, close } = await open(tempDir(t));
  t.after(close);
  const run = await controller.submit(report, { input: "Ticket 1" });
  await controller.claim(run.id, { workerId: "worker-1" });
  const lease = (await leaseStore.readLease(run.id))!;
  assert.equal(lease.host, hostname());
  // expiresAt is taken a few ms after acquiredAt (the claim's store write sits between them).
  const held = Date.parse(lease.expiresAt) - Date.parse(lease.acquiredAt);
  assert.ok(held >= 10 * 60_000 && held < 10 * 60_000 + 5_000, `the lease lasts leaseTtlMs from the claim (${held} ms)`);
});

test("a live lease from another host blocks recovery; once it expires, the run is recovered", async (t) => {
  const dir = tempDir(t);
  const remote = await open(dir, 1_500);
  t.after(remote.close);
  const run = await remote.controller.submit(report, { input: "Ticket 7" });
  await remote.controller.claim(run.id, { workerId: "worker-b", metadata: { leaseHost: "host-b" } });

  await sleep(400);
  const early = await startWorker(dir, "worker-3", 200);
  assert.equal(early.dispatched, 0);
  assert.equal((await remote.store.get(run.id))!.status, "running");

  await sleep(1_400);
  const late = await startWorker(dir, "worker-3", 200);
  assert.equal(late.dispatched, 1);
  const done = (await remote.store.get(run.id))!;
  assert.equal(done.status, "succeeded");
  assert.equal(done.output?.content, "Echo: Ticket 7");
  assert.equal(done.metadata?.recoveredByWorkerId, "worker-3");
  assert.equal(done.checkpoints.at(-1)!.reason, "Recovered stale running job for redispatch.");
});

test("a live lease this host holds also stops this host's recovery worker", async (t) => {
  const dir = tempDir(t);
  const local = await open(dir);
  t.after(local.close);
  const run = await local.controller.submit(report, { input: "Ticket 8" });
  await local.controller.claim(run.id, { workerId: "worker-1" }); // leased to this host, 10 minutes
  await sleep(50);
  const rescue = await startWorker(dir, "worker-3", 0);
  assert.equal(rescue.dispatched, 0);
  assert.equal((await local.store.get(run.id))!.status, "running");
});

test("workers without recoverStaleAfterMs never take a running run back", async (t) => {
  const dir = tempDir(t);
  const local = await open(dir);
  t.after(local.close);
  const run = await local.controller.submit(report, { input: "Ticket 9" });
  await local.controller.claim(run.id, { workerId: "worker-that-died" });
  const idle = await startWorker(dir, "worker-1");
  assert.equal(idle.dispatched, 0);
  assert.equal((await local.store.get(run.id))!.status, "running");
});

test("lease guards fence stale owners and serialize a takeover across SQLite connections", async (t) => {
  const dir = tempDir(t);
  const first = new SqliteLeaseStore(join(dir, "leases.sqlite"));
  const second = new SqliteLeaseStore(join(dir, "leases.sqlite"));
  t.after(() => { first.close(); second.close(); });
  const old = { runId: "run", host: "a", fenceToken: "old", acquiredAt: new Date().toISOString(), expiresAt: new Date().toISOString() };
  const foreign = { ...old, host: "b", fenceToken: "new" };
  await first.writeLease(old);
  let unlock!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { unlock = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const ending = first.withLease("run", "old", async () => {
    entered();
    await gate;
    return "ended";
  }, { release: true });
  await started;
  const transferred = second.writeLease(foreign);
  unlock();
  assert.equal(await ending, "ended");
  await transferred;
  assert.deepEqual(await first.readLease("run"), foreign);
  let called = false;
  assert.equal(await first.withLease("run", "old", async () => { called = true; }, { expiresAt: "later" }), undefined);
  assert.equal(called, false);
  assert.deepEqual(await second.readLease("run"), foreign);
});

test("a reader on another connection never makes a lease write fail", async (t) => {
  const path = join(tempDir(t), "leases.sqlite");
  const leases = new SqliteLeaseStore(path);
  const reader = new DatabaseSync(path, { timeout: 0 });
  t.after(() => { reader.close(); leases.close(); });
  const lease = { runId: "run", host: "a", fenceToken: "f", acquiredAt: new Date().toISOString(), expiresAt: new Date().toISOString() };
  // A read in progress elsewhere (another worker's recovery scan) holds a snapshot of the file.
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) AS n FROM run_leases").get();
  await leases.writeLease(lease);
  reader.exec("COMMIT");
  assert.deepEqual(await leases.readLease("run"), lease);
});
