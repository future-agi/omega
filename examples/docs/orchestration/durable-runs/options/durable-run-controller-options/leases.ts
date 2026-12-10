// DurableRunControllerOptions: `leaseStore` and `leaseTtlMs`. With a lease store, each claim writes
// a lease naming the claiming host, and stale recovery skips a run whose live lease another host
// holds. `trace` receives the run.* events.
import {
  DurableRunController,
  DurableRunWorker,
  InMemoryDurableRunLeaseStore,
  InMemoryDurableRunStore,
  InMemoryTraceSink,
  createOmega
} from "@omega/core";

export async function main() {
  const store = new InMemoryDurableRunStore(); // (1)
  const leaseStore = new InMemoryDurableRunLeaseStore();
  const trace = new InMemoryTraceSink();
  const controller = new DurableRunController({
    runtime: createOmega().runtime,
    store,
    trace, // (2)
    leaseStore, // (3)
    leaseTtlMs: 60_000
  });
  const agent = { id: "digest", name: "Digest", instructions: "Summarize.", model: "echo" };

  const remote = await controller.submit(agent, { input: "claimed on another host" });
  await controller.claim(remote.id, {
    workerId: "worker-a",
    metadata: { leaseHost: "host-a" } // (4)
  });
  const lease = await leaseStore.readLease(remote.id);

  const recovery = await new DurableRunWorker({ controller, recoverStaleAfterMs: 0 }).run();
  const events = (await trace.list(remote.traceId)).map((event) => event.kind);
  return { lease, recovery, record: (await store.get(remote.id))!, events };
}

if (process.argv[1] === import.meta.filename) await main();
