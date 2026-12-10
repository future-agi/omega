// DefineWorkflowOptions: `steps` without `edges` are chained in order, with an input step and an
// output step added when missing. With `edges`, the graph is exactly the steps and edges you give.
import { decisionStep, defineWorkflow, inputStep, outputStep, workflowEdge } from "@omega/core";

export async function main() {
  const chained = defineWorkflow({
    name: "Chained",
    steps: [decisionStep("classify"), decisionStep("respond")] // (1)
  });

  const explicit = defineWorkflow({
    name: "Explicit",
    steps: [inputStep(), decisionStep("classify"), decisionStep("respond"), outputStep()],
    edges: [ // (2)
      workflowEdge("input", "classify"),
      workflowEdge("input", "respond"),
      workflowEdge("classify", "final"),
      workflowEdge("respond", "final")
    ]
  });

  let empty = "";
  try {
    defineWorkflow({ name: "Empty", steps: [] });
  } catch (error) {
    empty = (error as Error).message; // (3)
  }
  return { chained: chained.workflow, explicit: explicit.workflow, empty };
}

if (process.argv[1] === import.meta.filename) await main();
