// OmegaSubworkflowStepOptions: `input` maps the parent's state into the child's input, and
// `outputFrom` picks the step's output from the child's final state instead of its result.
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
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) =>
      ({ orderId, status: "shipped", eta: "4 October" })
  });
  const lookup = defineWorkflow({
    name: "Look up an order",
    steps: [
      inputStep(),
      toolStep("lookup", lookupOrder, { arguments: { orderId: "{{input.id}}" } })
    ]
  });

  const support = (outputFrom?: string) =>
    defineWorkflow({
      name: "Support",
      steps: [
        inputStep(),
        subworkflowStep("order", lookup, {
          input: { id: "{{input.orderId}}" }, // (1)
          ...(outputFrom !== undefined ? { outputFrom } : {})
        }),
        outputStep("final", { inputFrom: "nodes.order" })
      ]
    });

  const app = createOmega();
  const input = { orderId: "A-1042" };
  const whole = await app.runWorkflow(support(), input); // (2)
  const status = await app.runWorkflow(support("nodes.lookup.content.status"), input); // (3)
  return { whole: whole.output, status: status.output };
}

if (process.argv[1] === import.meta.filename) await main();
