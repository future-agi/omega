// Tutorial "Build a support desk", step 1: a billing agent that answers from your order data.
// Each step is a complete program that imports what the steps before it built.
import { agent, createProviderFromModel, runAgent, tool, type ModelProvider } from "@future-agi/omega-core";

type Order = { item: string; charges: number[]; status: string };

/** Your order database: the item, every payment taken for the order, and where it is. */
export const ORDERS: Readonly<Record<string, Order>> = {
  "A-1042": { item: "Desk lamp", charges: [42, 42], status: "delivered" },
  "A-1043": { item: "Monitor arm", charges: [120], status: "delivered" }
};

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id: the item, every charge taken and the delivery status.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true, risk: "low" }, // (1)
  execute: ({ orderId }: { orderId: string }) => {
    const order = ORDERS[orderId];
    return order === undefined ? { orderId, error: "No such order." } : { orderId, ...order };
  }
});

export function billingAgent(model: string) {
  return agent({
    id: "billing",
    name: "Billing",
    instructions:
      "You are the billing specialist of an online shop. Look the order up with lookup_order " +
      "before you answer. Answer the customer in at most two sentences.",
    model, // (2)
    tools: [lookupOrder]
  });
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna") // (1)
) {
  const question = "Was I charged twice for order A-1042?";
  const result = await runAgent(billingAgent(provider.id), question, { providers: [provider] });
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} -> ${JSON.stringify(call.content)}`);
  }
  console.log(`billing: ${result.content}`); // (2)
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
