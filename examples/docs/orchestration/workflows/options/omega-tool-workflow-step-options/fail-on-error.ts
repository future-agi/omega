// OmegaToolWorkflowStepOptions: `failOnError`. A failed tool call (the tool throws, or its arguments
// break its schema) fails the run by default. With `failOnError: false` the step succeeds instead,
// and its output carries ok: false.
import {
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge
} from "@omega/core";

export async function main() {
  const charge = tool({
    name: "charge_card",
    description: "Charge the card on file.",
    inputSchema: {},
    execute: () => {
      throw new Error("card declined");
    }
  });
  const notify = tool({
    name: "ask_for_new_card",
    description: "Ask the customer for another card.",
    inputSchema: {},
    execute: () => ({ emailed: true })
  });

  const flow = (failOnError?: boolean) =>
    defineWorkflow({
      name: "Charge",
      outputNodeId: "final",
      steps: [
        inputStep(),
        toolStep("charge", charge, {
          arguments: {},
          ...(failOnError === undefined ? {} : { failOnError })
        }),
        toolStep("notify", notify, { arguments: {} }),
        outputStep("final", { inputFrom: "nodes.charge" })
      ],
      edges: [
        workflowEdge("input", "charge"),
        workflowEdge("charge", "notify", {
          condition: { path: "output.ok", equals: false } // (1)
        }),
        workflowEdge("charge", "final", { condition: { path: "output.ok", equals: true } }),
        workflowEdge("notify", "final")
      ]
    });

  const app = createOmega();
  const strict = await app.runWorkflow(flow(), null);
  const tolerant = await app.runWorkflow(flow(false), null); // (2)
  return { strict, tolerant };
}

if (process.argv[1] === import.meta.filename) await main();
