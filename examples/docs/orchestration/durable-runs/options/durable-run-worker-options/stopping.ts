// DurableRunWorkerOptions: when a worker stops. With neither maxRuns nor idleTimeoutMs it stops at
// its first empty poll; with maxRuns it stops after that many runs; with idleTimeoutMs it stops at
// the first empty poll that long after it started. workerId and metadata are stamped on each run.
import {
  DurableRunController,
  DurableRunWorker,
  InMemoryDurableRunStore,
  createOmega
} from "@omega/core";

export async function main() {
  const controller = new DurableRunController({
    runtime: createOmega().runtime,
    store: new InMemoryDurableRunStore()
  });
  const echo = { id: "echo-agent", name: "Echo", instructions: "Repeat the input.", model: "echo" };
  for (const n of [1, 2, 3]) await controller.submit(echo, { input: `job ${n}` });

  const capped = await new DurableRunWorker({
    controller,
    workerId: "batch-1", // (1)
    metadata: { pool: "nightly" },
    maxRuns: 2 // (2)
  }).run();
  const drained = await new DurableRunWorker({ controller }).run(); // (3)
  const polling = await new DurableRunWorker({
    controller,
    pollIntervalMs: 50, // (4)
    idleTimeoutMs: 120
  }).run();
  return { capped, drained, polling };
}

if (process.argv[1] === import.meta.filename) await main();
