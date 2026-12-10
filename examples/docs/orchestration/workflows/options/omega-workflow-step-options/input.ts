// OmegaWorkflowStepOptions: `input` and `inputFrom` decide what a step receives. Without them, a
// step gets the output of the edge that reached it.
import { createOmega, decisionStep, defineWorkflow, inputStep, outputStep } from "@omega/core";

export async function main() {
  const flow = defineWorkflow({
    name: "Inputs",
    steps: [
      inputStep(),
      decisionStep("previous"), // (1)
      decisionStep("templated", {
        input: {
          quantity: "{{input.quantity}}", // (2)
          label: "{{input.quantity}} x {{input.sku}}", // (3)
          missing: "{{input.coupon}}",
          missingInText: "coupon: {{input.coupon}}"
        }
      }),
      decisionStep("picked", { inputFrom: "nodes.templated.label", input: "ignored" }), // (4)
      outputStep("final", { inputFrom: "nodes" })
    ]
  });

  const run = await createOmega().runWorkflow(flow, { sku: "MUG-01", quantity: 3 });
  return run.output as Record<string, unknown>;
}

if (process.argv[1] === import.meta.filename) await main();
