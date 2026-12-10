// ManagedApprovalPolicy: riskyActions decides what happens to a tool call that needs approval. With
// "require_approval" the executor asks the host's requestApproval; with "deny" it refuses the call.
import { createProviderFromModel, tool } from "@omega/core";
import {
  createAgentLoopExecutor,
  type ManagedApprovalPolicy,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";

type NewContext = (
  approvalPolicy: ManagedApprovalPolicy,
  requestApproval: ManagedTaskExecutionContext["requestApproval"]
) => Promise<ManagedTaskExecutionContext>;

export async function main(newContext: NewContext) {
  const refundOrder = tool({
    name: "refund_order",
    description: "Refund an order.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
    annotations: { destructive: true }, // (1) needs approval
    execute: () => ({ refunded: true })
  });
  const asked: string[] = [];
  const drive = async (approvalPolicy: ManagedApprovalPolicy) => {
    const ctx = await newContext(approvalPolicy, async (_step, _index, action) => {
      const { approvers } = approvalPolicy; // (2)
      asked.push(`${action?.toolName} for ${approvers?.join(", ") || "anyone"}`);
      return { status: "approved" };
    });
    const executor = createAgentLoopExecutor({
      provider: createProviderFromModel("openai:gpt-4o-mini"),
      buildTools: () => [refundOrder]
    });
    const outcome = await executor.executeTask(ctx);
    if (outcome.kind === "awaiting_approval") return outcome.kind;
    return outcome.result.stepResults.map((step) => `${step.command[0]} ${step.status}`).join(", ");
  };

  return {
    ask: await drive({ riskyActions: "require_approval", approvers: ["user:dana"] }), // (3)
    deny: await drive({ riskyActions: "deny" }), // (4)
    asked
  };
}
