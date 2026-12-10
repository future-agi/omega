// The command behind "Scale out workers"'s "Check that it works", in a temporary directory:
// 1. the page's `main`: six runs, three workers on one store;
// 2. a drill: a worker on another host claims a run and stops answering. Its controller uses a
//    1.5 s lease so the drill is quick. The recovery worker (a 200 ms stale threshold here) leaves
//    the run alone while that lease is live, and recovers it once the lease has expired.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DurableRunController, SqliteDurableRunStore, createOmega } from "@omega/core";
import { SqliteLeaseStore, main as scaleOut, report, startWorker } from "./scale-out-workers.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-workers-check-"));
  try {
    const pool = await scaleOut(dir);

    const store = await SqliteDurableRunStore.open(join(dir, "runs.sqlite"));
    const leaseStore = new SqliteLeaseStore(join(dir, "leases.sqlite"));
    const remote = new DurableRunController({
      runtime: createOmega().runtime,
      store,
      leaseStore,
      leaseTtlMs: 1_500
    });
    const run = await remote.submit(report, { input: "Ticket 7" });
    await remote.claim(run.id, { workerId: "worker-b", metadata: { leaseHost: "host-b" } });
    console.log("worker-b on host-b claimed ticket 7 and stopped answering");

    await sleep(400);
    const early = await startWorker(dir, "worker-3", 200);
    const held = (await store.get(run.id))!;
    console.log(`0.4 s later: worker-3 ran ${early.dispatched}; ticket 7 is ${held.status}, ` +
      `leased to ${(await leaseStore.readLease(run.id))?.host}`);

    await sleep(1_400);
    const late = await startWorker(dir, "worker-3", 200);
    const done = (await store.get(run.id))!;
    console.log(`1.8 s later: worker-3 ran ${late.dispatched}; ticket 7 is ${done.status}, ` +
      `recovered by ${done.metadata?.recoveredByWorkerId}`);
    store.close();
    leaseStore.close();
    return { pool, early, late, done };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
