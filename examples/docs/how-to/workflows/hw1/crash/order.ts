// How-to: resume a workflow after its process dies. Each checkpoint is written to disk before the
// next step starts; after a restart, the run resumes from the last one, so the finished steps (the
// stock reservation and the card charge) are not repeated. The finished run goes to a run store.
import { readFile, rename, writeFile } from "node:fs/promises";
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  agent,
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
  type JsonValue
} from "@omega/core";
import { bank, courier, warehouse } from "./services.ts";

// Step 1: the tools. Each one calls an outside system.
export const reserveStock = tool({
  name: "reserve_stock",
  description: "Reserve the item in the warehouse.",
  inputSchema: { orderId: "string", sku: "string" },
  execute: (input: { orderId: string; sku: string }) => warehouse.reserve(input)
});

export const chargeCard = tool({
  name: "charge_card",
  description: "Charge the customer's card.",
  inputSchema: { orderId: "string", amountUsd: "number" },
  execute: (input: { orderId: string; amountUsd: number }) => bank.charge(input)
});

export const bookCourier = tool({
  name: "book_courier",
  description: "Book a courier for the order.",
  inputSchema: { orderId: "string", address: "string" },
  execute: ({ orderId, address }: { orderId: string; address: string }) =>
    courier.book({ orderId, address, idempotencyKey: `book-${orderId}` }) // (1)
});

// Step 2: the workflow: three tool steps, then an agent writes the confirmation.
export const writer = agent({
  name: "Confirmation writer",
  instructions: "Write a one-sentence order confirmation from the facts you are given.",
  model: "openai:gpt-4o-mini",
  tools: []
});

export const fulfilment = defineWorkflow({
  name: "Order fulfilment",
  steps: [
    inputStep(),
    toolStep("reserve", reserveStock, {
      arguments: { orderId: "{{input.orderId}}", sku: "{{input.sku}}" }
    }),
    toolStep("charge", chargeCard, {
      arguments: { orderId: "{{input.orderId}}", amountUsd: "{{input.amountUsd}}" }
    }),
    toolStep("ship", bookCourier, {
      arguments: { orderId: "{{input.orderId}}", address: "{{input.address}}" }
    }),
    agentStep("confirm", writer, {
      input: "Order {{input.orderId}}: charge {{nodes.charge.content.chargeId}}, " +
        "tracking {{nodes.ship.content.trackingId}}." // (1)
    }),
    outputStep("final", { inputFrom: "nodes.confirm.content" })
  ]
});

// Step 3: save every checkpoint as the run takes it.
export function saveCheckpoints(file: string) {
  return async (event: AgentWorkflowStreamEvent) => {
    if (event.kind !== "workflow.checkpointed") return; // (1)
    await writeFile(`${file}.tmp`, JSON.stringify(event.checkpoint));
    await rename(`${file}.tmp`, file); // (2)
  };
}

// Step 4: build the runner the same way in every process, and start an order.
export function orderRunner(checkpointFile: string) {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    tools: [reserveStock, chargeCard, bookCourier]
  });
  return new AgentWorkflowRunner({
    runtime: app.runtime,
    agents: [writer.spec], // (1)
    onEvent: saveCheckpoints(checkpointFile) // (2)
  });
}

export type Order = { orderId: string; sku: string; amountUsd: number; address: string };

export const startOrder = (order: Order, checkpointFile: string) =>
  orderRunner(checkpointFile).run(fulfilment.workflow, { input: order });

// Step 5: after a restart, resume from the last saved checkpoint and keep the finished run.
export async function resumeOrder(checkpointFile: string, storePath = ".omega/workflow-runs.json") {
  const checkpoint = JSON.parse(await readFile(checkpointFile, "utf8")) as AgentWorkflowCheckpoint;
  const input = { input: checkpoint.state.input as JsonValue }; // (1)
  const runner = orderRunner(checkpointFile);
  const run = await runner.resume(fulfilment.workflow, input, { checkpoint }); // (2)
  const store = new FileWorkflowRunStore(storePath);
  await store.save({ workflow: fulfilment.workflow, input, run }); // (3)
  return run;
}

export async function main(checkpointFile = "order-7001.checkpoint.json") {
  const order = { orderId: "7001", sku: "espresso-machine", amountUsd: 249, address: "Harbour Rd" };
  const run = await startOrder(order, checkpointFile);
  console.log(`${run.status}: ${JSON.stringify(run.output)}`);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
