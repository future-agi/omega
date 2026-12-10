// The refund desk the evals page judges: three tools and an agent on OpenAI. The refunds the tool
// issues are kept in a list, so a test can check what the agent really did.
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

export function createRefundDesk() {
  const refunds: string[] = [];
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look an order up by id.",
    inputSchema: { orderId: "string" },
    annotations: { readOnly: true },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, daysSincePurchase: orderId === "A-100" ? 3 : 45 })
  });
  const checkRefundPolicy = tool({
    name: "check_refund_policy",
    description: "Check whether an order may be refunded.",
    inputSchema: { orderId: "string" },
    annotations: { readOnly: true },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, eligible: orderId === "A-100" })
  });
  const issueRefund = tool({
    name: "issue_refund",
    description: "Refund an order.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => {
      refunds.push(orderId);
      return { orderId, refunded: true };
    }
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Refund desk",
        instructions: "Look the order up, check the refund policy, and refund only eligible orders.",
        model: "openai:gpt-4o-mini",
        tools: [lookupOrder, checkRefundPolicy, issueRefund]
      })
    ]
  });
  return { app, refunds };
}
