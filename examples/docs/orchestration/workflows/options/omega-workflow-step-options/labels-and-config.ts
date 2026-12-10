// OmegaWorkflowStepOptions: `label` and `description` are kept on the node; `config` adds raw node
// settings, and a step's own options win over the same keys in `config`.
import { defineWorkflow, inputStep, waitStep } from "@omega/core";

export async function main() {
  const flow = defineWorkflow({
    name: "Labels",
    steps: [
      inputStep("input", { label: "Ticket", description: "The ticket as it arrived." }),
      waitStep("reply", {
        resumeKey: "customer-reply", // (1)
        config: { resumeKey: "overridden", timeoutMs: 60_000 } // (2)
      })
    ]
  });
  return flow.workflow.nodes;
}

if (process.argv[1] === import.meta.filename) await main();
