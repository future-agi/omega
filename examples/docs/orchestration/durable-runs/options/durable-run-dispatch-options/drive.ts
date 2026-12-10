// DurableRunDispatchOptions, DurableRunDispatchNextOptions and DurableRunCompleteOptions: drive
// runs yourself. claimNext takes the oldest queued run; you run it however you like and record the
// outcome with complete or fail. dispatchNext does all three in one call.
import { DurableRunController, InMemoryDurableRunStore, createOmega } from "@omega/core";

export async function main() {
  const app = createOmega();
  const store = new InMemoryDurableRunStore();
  const controller = new DurableRunController({ runtime: app.runtime, store });
  const agent = { id: "echo-agent", name: "Echo", instructions: "Repeat.", model: "echo" };
  await controller.submit(agent, { input: "first" });
  await controller.submit(agent, { input: "second" });
  await controller.submit(agent, { input: "third" });

  const claimed = (await controller.claimNext({
    workerId: "gpu-box",
    metadata: { region: "eu" } // (1)
  }))!;
  const output = await app.runtime.run(claimed.agent, claimed.input); // (2)
  const completed = await controller.complete(claimed.id, output, {
    metadata: { costUsd: 0 } // (3)
  });

  const second = (await controller.claimNext({ workerId: "gpu-box" }))!;
  const failed = await controller.fail(second.id, "GPU out of memory", {
    metadata: { retryable: true }
  });

  const dispatched = await controller.dispatchNext({ workerId: "gpu-box" }); // (4)
  const empty = await controller.dispatchNext();
  return { completed, failed, dispatched, empty };
}

if (process.argv[1] === import.meta.filename) await main();
