// DefineWorkflowOptions: `name` and `id`, and the labels copied onto the workflow.
import { defineWorkflow, inputStep, outputStep } from "@omega/core";

export async function main() {
  const derived = defineWorkflow({ name: "Refund review (EU)", steps: [inputStep()] }); // (1)

  const labelled = defineWorkflow({
    id: "refund-review", // (2)
    name: "Refund review",
    version: "2026-09",
    description: "Review refunds over 100 EUR.",
    metadata: { team: "payments" }, // (3)
    steps: [inputStep(), outputStep()]
  });

  return { derivedId: derived.workflow.id, workflow: labelled.workflow };
}

if (process.argv[1] === import.meta.filename) await main();
