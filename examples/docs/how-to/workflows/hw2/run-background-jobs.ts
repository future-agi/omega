// The code behind "Run background jobs": a producer queues agent runs in a SQLite store and returns
// at once; a worker in another process claims each queued run, runs the agent with your tools and
// model, and records the result. Each `### Step` on the page includes one range of this file.
import {
  DurableRunController,
  DurableRunWorker,
  SqliteDurableRunStore,
  createOmega,
  createProviderFromModel,
  tool
} from "@omega/core";

// Step 1: the agent every job runs, and the tool it needs.
export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's charges and delivery status.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) =>
    orderId === "88"
      ? { orderId, charges: 2, delivered: true }
      : { orderId, charges: 1, delivered: false }
});
export const triage = {
  id: "order-triage",
  name: "Order triage",
  instructions: "Use lookup_order, then give the ticket's category, urgency and next step.",
  model: "openai:gpt-4o-mini",
  tools: ["lookup_order"]
};

// Step 2: every process opens the same store, with a runtime that can serve the agent.
export async function openJobs(storePath: string) {
  const store = await SqliteDurableRunStore.open(storePath); // (1)
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    tools: [lookupOrder] // (2)
  });
  const controller = new DurableRunController({ runtime: app.runtime, store });
  return { store, controller };
}

// Step 3: the producer queues a job and returns at once.
export async function enqueueTicket(storePath: string, ticket: string) {
  const { store, controller } = await openJobs(storePath);
  try {
    const run = await controller.submit(triage, { input: ticket }); // (1)
    return run.id;
  } finally {
    store.close();
  }
}

// Step 4: the worker drains the queue.
export async function drainJobs(storePath: string) {
  const { store, controller } = await openJobs(storePath);
  try {
    const worker = new DurableRunWorker({ controller, workerId: "jobs-1" }); // (1)
    return await worker.run();
  } finally {
    store.close();
  }
}

// Step 5: anyone with the run id reads the outcome from the store.
export async function readJob(storePath: string, runId: string) {
  const store = await SqliteDurableRunStore.open(storePath);
  try {
    const run = await store.get(runId);
    return { status: run?.status, answer: run?.output?.content, error: run?.error }; // (1)
  } finally {
    store.close();
  }
}

export async function main(storePath = ".omega/runs.sqlite") {
  const tickets = [
    "Ticket 101: order 88 shows two charges.",
    "Ticket 102: order 91 never arrived."
  ];
  const ids: string[] = [];
  for (const ticket of tickets) ids.push(await enqueueTicket(storePath, ticket));
  console.log(`queued ${ids.length} jobs`);

  const drained = await drainJobs(storePath);
  const { workerId, dispatched, stoppedReason } = drained;
  console.log(`${workerId} ran ${dispatched}, then stopped: ${stoppedReason}`);
  for (const id of ids) {
    const job = await readJob(storePath, id);
    console.log(`${job.status}: ${job.answer}`);
  }
  return { ids, drained };
}

if (process.argv[1] === import.meta.filename) await main();
