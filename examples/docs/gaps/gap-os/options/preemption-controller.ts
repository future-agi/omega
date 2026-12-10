// The preemption controller: the act that goes with the preemption law. One tick asks selectPreemption,
// pauses the victim's process with the preemption marker and defers its work item back to the queue
// without spending a retry, so the starving item is leased next.
import { createAgentProcessKernel, createPreemptionController, createWorkQueue } from "@omega/core";

export async function main() {
  const processes = createAgentProcessKernel();
  const queue = createWorkQueue();
  processes.spawn({ id: "reindex-worker", identity: { role: "indexer" } });
  processes.start("reindex-worker");
  const job = { kind: "job", payload: {} };
  queue.enqueue({ ...job, idempotencyKey: "nightly-reindex", priority: "low", processId: "reindex-worker" }, { now: 1_000 }); // (1)
  queue.lease("pool-1", { now: 1_000 });
  queue.enqueue({ ...job, idempotencyKey: "page-oncall", priority: "critical" }, { now: 2_000 });

  const controller = createPreemptionController({
    processes,
    queue,
    thresholds: { starvationMs: 500 }, // (2)
    capacity: 1,
    now: () => 3_000
  });
  const outcome = controller.tick(); // (3)
  console.log(`preempted: ${outcome?.decision.preemptProcessId}, now ${outcome?.process.status}`);
  console.log(`its work: ${outcome?.deferred?.state}, attempts ${outcome?.deferred?.attempts}`);
  console.log(`next lease: ${queue.lease("pool-1", { now: 3_000 })?.item.idempotencyKey}`); // (4)
  console.log(`tick with a free slot: ${controller.tick()}`);
  return { outcome, processes };
}

if (process.argv[1] === import.meta.filename) await main();
