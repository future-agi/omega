// OmegaApprovalWorkflowStepOptions: `required: false` lets the run pass the step without a
// decision; it then counts as approved. A decision given in the run input still counts.
import { approvalStep, createOmega, defineWorkflow, inputStep, outputStep } from "@omega/core";

export async function main() {
  const flow = defineWorkflow({
    name: "Optional review",
    steps: [
      inputStep(),
      approvalStep("review", { required: false }), // (1)
      outputStep("final", { inputFrom: "nodes.review" })
    ]
  });
  const app = createOmega();
  const unattended = await app.runWorkflow(flow, "draft");
  const rejected = await app.runWorkflow(flow, "draft", {
    metadata: { workflowApprovals: { review: false } } // (2)
  });
  return { unattended, rejected };
}

if (process.argv[1] === import.meta.filename) await main();
