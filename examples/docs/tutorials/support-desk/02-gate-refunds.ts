// Tutorial "Build a support desk", step 2: refunds move money, so every refund waits for your
// refund policy before it runs. A refused refund never runs, and the model is told why.
import {
  agent,
  createProviderFromModel,
  runAgent,
  tool,
  type ModelProvider,
  type ToolApprovalHandler
} from "@future-agi/omega-core";
import { lookupOrder, ORDERS } from "./01-look-up-orders.ts";

/** Refunds your payment provider has paid, as "<order> <amount>". */
export const refundsPaid: string[] = [];

export const issueRefund = tool({
  name: "issue_refund",
  description: "Refund an amount to the card an order was paid with.",
  inputSchema: { orderId: "string", amount: "number" },
  annotations: { risk: "high", approval: { mode: "always", reason: "Refunds move money." } }, // (1)
  execute: ({ orderId, amount }: { orderId: string; amount: number }) => {
    refundsPaid.push(`${orderId} ${amount}`); // (2)
    return { orderId, refunded: amount };
  }
});

export const refundPolicy: ToolApprovalHandler = (request) => {
  const { orderId, amount } = request.arguments as { orderId: string; amount: number }; // (1)
  const charges = ORDERS[orderId]?.charges ?? [];
  if (charges.length > 1 && charges.includes(amount)) {
    return { approved: true, reason: "A duplicate charge.", reviewerId: "refund-policy" };
  }
  return {
    approved: false,
    reason: "Only a duplicate charge is refunded automatically. A manager reviews other refunds.",
    reviewerId: "refund-policy" // (2)
  };
};

export function billingAgent(model: string) {
  return agent({
    id: "billing",
    name: "Billing",
    instructions:
      "You are the billing specialist of an online shop. Look the order up with lookup_order " +
      "before you answer. Refund a duplicate charge with issue_refund. Answer the customer in " +
      "at most two sentences, and say so when a refund was not approved.",
    model,
    tools: [lookupOrder, issueRefund]
  });
}

export const QUESTIONS = [
  "I was charged twice for order A-1042. Please refund the extra charge.",
  "Please refund order A-1043. I changed my mind."
];

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const results = [];
  for (const question of QUESTIONS) {
    const result = await runAgent(billingAgent(provider.id), question, {
      providers: [provider],
      approveTool: refundPolicy // (1)
    });
    const refund = result.toolResults.find((call) => call.name === "issue_refund");
    console.log(`customer: ${question}`);
    if (refund?.ok) console.log(`  refunded: ${JSON.stringify(refund.content)}`);
    else if (refund) console.log(`  refund refused: ${refund.error}`); // (2)
    console.log(`  billing: ${result.content}`);
    results.push(result);
  }
  console.log(`refunds paid: ${refundsPaid.join(", ")}`);
  return results;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
