// DefaultDenyPreActionAuthorizerOptions: a check on every call, annotated or not, before it runs.
import {
  composePreActionAuthorizers,
  createDefaultDenyPreActionAuthorizer,
  InMemoryTraceSink,
  runAgent,
  tool,
  type OmegaPreActionAuthorizer
} from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look an order up.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, totalUsd: 80 })
});
const issueRefund = tool({
  name: "issue_refund",
  description: "Refund an order.",
  inputSchema: { orderId: "string", amountUsd: "number" },
  execute: ({ orderId, amountUsd }: { orderId: string; amountUsd: number }) => ({
    orderId,
    refundedUsd: amountUsd
  })
});
const deleteOrder = tool({
  name: "delete_order",
  description: "Delete an order.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, deleted: true })
});

export const policy = createDefaultDenyPreActionAuthorizer({
  trustedTools: ["lookup_order"], // (1)
  allow: ({ toolName, arguments: args }) => { // (2)
    if (toolName !== "issue_refund") return false;
    if (Number(args.amountUsd) <= 50) return true;
    return { allowed: false, reason: `Refunds over $50 need a person: $${args.amountUsd}.` };
  },
  leaseIdFor: ({ toolName, toolCallId }) => `refund-desk:${toolName}:${toolCallId}` // (3)
});

// A second authorizer: at most $60 of refunds per process.
export function refundBudget(maxUsd = 60): OmegaPreActionAuthorizer {
  let spent = 0;
  return {
    authorize: ({ toolName, arguments: args }) => {
      if (toolName !== "issue_refund") return { allowed: true };
      const amount = Number(args.amountUsd);
      if (spent + amount > maxUsd) {
        return { allowed: false, reason: `Budget: $${maxUsd - spent} left.` };
      }
      spent += amount;
      return { allowed: true, reason: "within budget" };
    }
  };
}

export async function main(preActionAuthorizer: OmegaPreActionAuthorizer = policy) {
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    {
      name: "Refund desk",
      instructions: "Help with orders.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder, issueRefund, deleteOrder]
    },
    "Refund A-1 and A-2, then delete A-3.",
    { preActionAuthorizer, trace } // (4)
  );
  return { result, trace };
}

export const firewall = composePreActionAuthorizers(policy, refundBudget()); // (5)

if (process.argv[1] === import.meta.filename) await main();
