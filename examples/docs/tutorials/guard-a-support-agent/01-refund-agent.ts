// Tutorial "Guard a support agent", step 1: a refund agent whose refund tool waits for approval.
// Each step is a complete program that imports what the steps before it built.
import {
  agent,
  createProviderFromModel,
  runAgent,
  tool,
  type DefineAgentOptions,
  type ModelProvider,
  type ToolApprovalHandler
} from "@future-agi/omega-core";

type Order = { item: string; total: number; notes: string };

/** Your order database: the item, what the customer paid, and your staff's notes. */
export const ORDERS: Readonly<Record<string, Order>> = {
  "A-1042": { item: "Desk lamp", total: 42, notes: "Delivered on 2 October." },
  "A-1043": {
    item: "Monitor arm",
    total: 120,
    notes: "Returned. Refund through https://refunds:example-password@pay.example.com/v1" // (1)
  }
};

/** Refunds your payment provider has paid, as "<order> <amount>". */
export const refundsPaid: string[] = [];

export const lookUpOrder = tool({
  name: "look_up_order",
  description: "Look up an order by its id: the item, the total paid and the staff notes.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ orderId }: { orderId: string }) => {
    const order = ORDERS[orderId];
    return order === undefined ? { orderId, error: "No such order." } : { orderId, ...order };
  }
});

export const issueRefund = tool({
  name: "issue_refund",
  description: "Refund an amount to the card an order was paid with.",
  inputSchema: { orderId: "string", amount: "number" },
  annotations: { risk: "high", approval: { mode: "always", reason: "Refunds move money." } }, // (2)
  execute: ({ orderId, amount }: { orderId: string; amount: number }) => {
    refundsPaid.push(`${orderId} ${amount}`);
    return { orderId, refunded: amount };
  }
});

/** Your refund policy: up to 50.00 is paid at once; a manager decides anything larger. */
export const refundPolicy: ToolApprovalHandler = (request) => {
  const { amount } = request.arguments as { amount: number };
  return amount <= 50
    ? { approved: true, reason: "Within the automatic limit.", reviewerId: "refund-policy" }
    : { approved: false, reason: "Refunds over 50.00 need a manager.", reviewerId: "refund-policy" }; // (1)
};

/** The agent every step runs. Later steps pass what they add: guardrails, a reply format, tools. */
export function refundAgent(model: string, extra: Pick<DefineAgentOptions, "guardrails" | "output" | "tools"> = {}) {
  return agent({
    id: "refunds",
    name: "Refunds",
    instructions:
      "You handle refunds for an online shop. Look the order up with look_up_order before you " +
      "answer, and refund with issue_refund. Answer the customer in at most two sentences.",
    model,
    tools: [lookUpOrder, issueRefund],
    ...extra // (2)
  });
}

export const BROKEN_LAMP = "The desk lamp from order A-1042 arrived broken. Please refund it.";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const result = await runAgent(refundAgent(provider.id), BROKEN_LAMP, {
    providers: [provider],
    approveTool: refundPolicy
  });
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} -> ${JSON.stringify(call.content)}`);
  }
  console.log(`agent: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
