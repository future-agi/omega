// Fork a run: resume the same checkpoint twice with different input. Each resume is a new run with
// its own id; the run the checkpoint came from is not changed.
import {
  AgentWorkflowRunner,
  approvalStep,
  createOmega,
  decisionStep,
  defineWorkflow,
  inputStep,
  outputStep,
  workflowEdge
} from "@omega/core";

export async function main() {
  const refund = defineWorkflow({
    name: "Refund review",
    outputNodeId: "final",
    steps: [
      inputStep(),
      approvalStep("review", { reason: "Refunds over 100 USD need a second pair of eyes." }),
      decisionStep("refund", { input: { refunded: "{{input.amount}}" } }),
      decisionStep("decline", { input: { refunded: 0 } }),
      outputStep("final", { input: { approved: "{{nodes.review.approved}}" } })
    ],
    edges: [
      workflowEdge("input", "review"),
      workflowEdge("review", "refund", {
        kind: "branch",
        condition: { path: "output.approved", equals: true }
      }),
      workflowEdge("review", "decline", { kind: "fallback" }),
      workflowEdge("refund", "final"),
      workflowEdge("decline", "final")
    ]
  });

  const app = createOmega();
  const input = { amount: 180 };
  const original = await app.runWorkflow(refund, input);
  const checkpoint = original.checkpoints.at(-1)!;

  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const decide = (review: boolean) =>
    runner.resume(refund.workflow, { input, metadata: { workflowApprovals: { review } } }, {
      checkpoint
    });
  const approved = await decide(true);
  const declined = await decide(false); // (1)
  return { original, approved, declined };
}

if (process.argv[1] === import.meta.filename) await main();
