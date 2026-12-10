// OmegaApprovalWorkflowStepOptions: `approvalId` names where the decision is looked up, in the run
// input's metadata.workflowApprovals; `reason` is recorded on the waiting state. The decision can
// be a boolean, a string or an object; a rejection fails the run, as no edge routes on the decision.
import {
  AgentWorkflowRunner,
  approvalStep,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep
} from "@omega/core";

export async function main() {
  const flow = defineWorkflow({
    name: "Refund",
    steps: [
      inputStep(),
      approvalStep("refund", {
        approvalId: "refund-over-limit", // (1)
        reason: "Refunds over 500 USD."
      }),
      outputStep("final", { inputFrom: "nodes.refund" })
    ]
  });
  const app = createOmega();
  const waiting = await app.runWorkflow(flow, { amount: 800 });
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });

  const decisions = [ // (2)
    true,
    false,
    "approved",
    "not this time",
    { approved: true, reason: "Under the monthly cap.", metadata: { reviewer: "maria" } },
    { approved: false, reason: "Duplicate refund." },
    { status: "approved" }
  ];
  const outputs = [];
  for (const decision of decisions) {
    const run = await runner.resume(
      flow.workflow,
      {
        input: { amount: 800 },
        metadata: { workflowApprovals: { "refund-over-limit": decision } }
      },
      { checkpoint: waiting.checkpoints.at(-1)! }
    );
    outputs.push(run.output); // (3)
  }
  return { waiting, outputs };
}

if (process.argv[1] === import.meta.filename) await main();
