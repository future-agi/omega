// A workflow as a step of another workflow. The refund flow is a workflow of its own; the
// support flow runs it as one step. The child's approval pauses the parent under the step's id,
// and resuming the parent resumes the child where it stopped.
import {
  AgentWorkflowRunner,
  approvalStep,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  subworkflowStep,
  tool,
  toolStep,
  workflowApprovalQueue,
  workflowRunRecord
} from "@omega/core";

export async function main() {
  const lookups: string[] = [];
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => {
      lookups.push(orderId);
      return { orderId, total: 120 };
    }
  });
  const issueRefund = tool({
    name: "issue_refund",
    description: "Refund an order.",
    inputSchema: { orderId: "string", amount: "number" },
    execute: ({ orderId, amount }: { orderId: string; amount: number }) =>
      ({ orderId, refunded: amount })
  });

  const refund = defineWorkflow({
    name: "Refund an order", // (1)
    steps: [
      inputStep(),
      toolStep("lookup", lookupOrder, { arguments: { orderId: "{{input.orderId}}" } }),
      approvalStep("approve", { reason: "A person approves every refund." }),
      toolStep("refund", issueRefund, {
        arguments: { orderId: "{{input.orderId}}", amount: "{{nodes.lookup.content.total}}" }
      })
    ]
  });

  const support = defineWorkflow({
    name: "Support ticket",
    steps: [
      inputStep(),
      subworkflowStep("refund", refund, { input: { orderId: "{{input.order}}" } }),
      outputStep("final", { input: { ticket: "{{input.ticket}}", refund: "{{nodes.refund}}" } })
    ]
  });

  const app = createOmega();
  const input = { ticket: "T-9", order: "A-1042" };
  const parked = await app.runWorkflow(support, input);
  const record = workflowRunRecord({ workflow: support.workflow, input: { input }, run: parked });
  const [request] = workflowApprovalQueue([record]); // (2)
  console.log(`${parked.status}: ${request!.approvalId}`);

  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const approval = { workflowApprovals: { [request!.approvalId]: true } };
  const done = await runner.resume(support.workflow, { input, metadata: approval }, {
    checkpoint: parked.checkpoints.at(-1)!
  });
  console.log(`${done.status}: ${JSON.stringify(done.output)}`);
  console.log(`order lookups: ${lookups.length}`); // (3)
  return { parked, done, lookups };
}

if (process.argv[1] === import.meta.filename) await main();
