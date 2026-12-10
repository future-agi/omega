// OmegaSubworkflowStepOptions: `persistence` chooses how the child persists. A "stateless" child keeps no
// checkpoint, so a retry runs it again from its first step.
import {
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  subworkflowStep,
  tool,
  toolStep
} from "@omega/core";

export async function main() {
  const calls = { quote: 0, charge: 0 };
  const quote = tool({
    name: "quote",
    description: "Quote a price.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => { calls.quote += 1; return { orderId, price: 42 }; }
  });
  const charge = tool({
    name: "charge",
    description: "Charge the card; fails the first time.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => {
      calls.charge += 1;
      if (calls.charge === 1) throw new Error("card network busy");
      return { orderId, charged: true };
    }
  });
  const pay = defineWorkflow({
    name: "Pay",
    steps: [
      inputStep(),
      toolStep("quote", quote, { arguments: { orderId: "{{input.id}}" } }),
      toolStep("charge", charge, { arguments: { orderId: "{{input.id}}" } })
    ]
  });

  const checkout = defineWorkflow({
    name: "Checkout",
    steps: [
      inputStep(),
      subworkflowStep("pay", pay, {
        input: { id: "{{input.orderId}}" },
        persistence: "stateless", // (1)
        retry: { maxAttempts: 2 }
      }),
      outputStep("final", { inputFrom: "nodes.pay" })
    ]
  });

  const run = await createOmega().runWorkflow(checkout, { orderId: "A-1042" });
  const record = run.steps.find((step) => step.nodeId === "pay" && step.status === "succeeded")!.childRuns![0]!;
  return { status: run.status, calls, checkpointKept: record.checkpoint !== undefined }; // (2)
}

if (process.argv[1] === import.meta.filename) await main();
