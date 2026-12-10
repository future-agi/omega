// Charge a card, and refund the order when the charge fails. The charge step's onError handler runs once,
// after its last attempt, and names the compensation step: the target of the charge step's error edge.
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep, workflowEdge } from "@omega/core";

export async function main(orderId = "A-1042", declined = true) {
  const calls = { charge: 0, handler: 0, refund: [] as string[] };
  const charge = tool({
    name: "charge_card",
    description: "Charge the customer's card.",
    inputSchema: { order: "string" },
    execute: ({ order }: { order: string }) => {
      calls.charge += 1;
      if (declined) throw new Error(`card declined for ${order}`);
      return { charged: order };
    }
  });
  const refund = tool({
    name: "refund_order",
    description: "Release the hold on an order.",
    inputSchema: { order: "string" },
    execute: ({ order }: { order: string }) => {
      calls.refund.push(order);
      return { refunded: order };
    }
  });

  const checkout = defineWorkflow({
    name: "Checkout",
    outputNodeId: "final",
    steps: [
      inputStep(),
      toolStep("charge", charge, {
        arguments: { order: "{{input.order}}" },
        retry: { maxAttempts: 2 }, // (1)
        onError: (error) => {
          calls.handler += 1;
          return { goto: "refund", update: { reason: error.name } }; // (2)
        }
      }),
      toolStep("refund", refund, { arguments: { order: "{{input.order}}" } }),
      outputStep("final", { input: { refunded: "{{nodes.refund.content.refunded}}" } })
    ],
    edges: [
      workflowEdge("input", "charge"),
      workflowEdge("charge", "final"),
      workflowEdge("charge", "refund", { kind: "error" }), // (3)
      workflowEdge("refund", "final")
    ]
  });

  const run = await createOmega().runWorkflow(checkout, { order: orderId });
  console.log(`${run.status}: ${JSON.stringify(run.output)}`);
  return { run, calls };
}

if (process.argv[1] === import.meta.filename) await main();
