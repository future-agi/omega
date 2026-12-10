// The smallest durable run: submit an agent run to a store, then let a worker claim it and run it.
// submit calls no model; the worker does, in whatever process drains the store.
import {
  DurableRunController,
  DurableRunWorker,
  FileDurableRunStore,
  createOmega,
  createProviderFromModel
} from "@omega/core";

export async function main(storePath = ".omega/runs.json") {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const controller = new DurableRunController({
    runtime: app.runtime, // (1)
    store: new FileDurableRunStore(storePath) // (2)
  });

  const triage = {
    id: "ticket-triage",
    name: "Ticket triage",
    instructions: "Reply with the ticket's category and urgency in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: []
  };
  const queued = await controller.submit(triage, {
    input: "Ticket 102: I was charged twice for one order."
  });
  console.log(`submitted ${queued.agent.id}: ${queued.status}`);

  const worker = new DurableRunWorker({ controller, workerId: "worker-1" }); // (3)
  const result = await worker.run();
  for (const run of result.runs) console.log(`${run.status}: ${run.output?.content}`);
  console.log(`${result.workerId} ran ${result.dispatched}, then stopped: ${result.stoppedReason}`);
  return { queued, result };
}

if (process.argv[1] === import.meta.filename) await main();
