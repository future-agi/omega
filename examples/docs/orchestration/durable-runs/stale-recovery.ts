// Recover a run whose worker died. The run stays `running` after its worker is gone; a worker with
// recoverStaleAfterMs puts one such run back to `queued` before it claims, then runs it again from
// the start.
import {
  DurableRunController,
  DurableRunWorker,
  InMemoryDurableRunStore,
  createOmega
} from "@omega/core";

export async function main() {
  const store = new InMemoryDurableRunStore();
  const controller = new DurableRunController({ runtime: createOmega().runtime, store });
  const agent = { id: "digest", name: "Digest", instructions: "Summarize.", model: "echo" };
  const run = await controller.submit(agent, { input: "Summarize last night's alerts." });

  await controller.claim(run.id, { workerId: "worker-a" }); // (1)

  const idle = await new DurableRunWorker({ controller, workerId: "worker-b" }).run(); // (2)
  const rescue = await new DurableRunWorker({
    controller,
    workerId: "worker-b",
    recoverStaleAfterMs: 0 // (3)
  }).run();
  return { idle, rescue, record: (await store.get(run.id))! };
}

if (process.argv[1] === import.meta.filename) await main();
