// How a workflow graph runs: in supersteps. Each superstep runs every ready node at once, then
// takes a checkpoint. Two branches that share a parent run in the same superstep; the node they
// both lead to waits for both. An approval node pauses the run, and `resume` continues it from the
// checkpoint without running the finished nodes again.
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  approvalStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge
} from "@omega/core";

const checkStock = tool({
  name: "check_stock",
  description: "Units in stock for a SKU.",
  inputSchema: { sku: "string" },
  annotations: { readOnly: true },
  execute: ({ sku }: { sku: string }) => ({ sku, units: 12 })
});
const quotePrice = tool({
  name: "quote_price",
  description: "Unit price of a SKU, in dollars.",
  inputSchema: { sku: "string" },
  annotations: { readOnly: true },
  execute: ({ sku }: { sku: string }) => ({ sku, unitPrice: 25 })
});

export async function main(decision: boolean = true) {
  const bookings: string[] = [];
  const bookCourier = tool({
    name: "book_courier",
    description: "Book a courier for a SKU.",
    inputSchema: { sku: "string" },
    execute: ({ sku }: { sku: string }) => {
      bookings.push(sku);
      return { sku, pickup: "tomorrow 09:00" };
    }
  });
  const shipping = defineWorkflow({
    name: "Ship an order",
    steps: [
      inputStep("order"),
      toolStep("stock", checkStock, { arguments: { sku: "{{input.sku}}" } }),
      toolStep("price", quotePrice, { arguments: { sku: "{{input.sku}}" } }),
      approvalStep("approve", { reason: "A person approves every shipment." }),
      toolStep("ship", bookCourier, { arguments: { sku: "{{input.sku}}" } }),
      outputStep("done")
    ],
    edges: [
      workflowEdge("order", "stock"), // (1)
      workflowEdge("order", "price"),
      workflowEdge("stock", "approve"), // (2)
      workflowEdge("price", "approve"),
      workflowEdge("approve", "ship", { condition: { path: "output.approved", equals: true } }),
      workflowEdge("ship", "done")
    ]
  });
  const runtime = new OmegaRuntime();
  for (const definition of shipping.tools) runtime.tools.register(definition);
  const runner = new AgentWorkflowRunner({ runtime });

  const input = { sku: "LAMP-2" };
  const paused = await runner.run(shipping.workflow, { input }); // (3)
  const decided = { workflowApprovals: { approve: decision } };
  const finished = await runner.resume(shipping.workflow, { input, metadata: decided }, {
    checkpoint: paused.checkpoints.at(-1)! // (4)
  });

  for (const [label, run] of [["first run", paused], ["resumed run", finished]] as const) {
    console.log(`${label}: ${run.status}`);
    for (const step of run.steps) {
      console.log(`  superstep ${step.superstep}: ${step.nodeId} ${step.status}`);
    }
  }
  return { paused, finished, bookings };
}

if (process.argv[1] === import.meta.filename) await main();
