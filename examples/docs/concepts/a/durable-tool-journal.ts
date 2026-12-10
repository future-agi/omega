// A durable journal records every tool call a run makes. When the same run is started again, for
// example after the process died, a call that already succeeded is answered from the journal
// instead of running twice. The second runAgent call stands in for that restart.
import { InMemoryOmegaDurableTaskJournalStore, runAgent, tool } from "@omega/core";

export async function main() {
  const charges: string[] = [];
  const chargeCard = tool({
    name: "charge_card",
    description: "Charge the customer's card for an order.",
    inputSchema: { orderId: "string", amount: "number" },
    execute: ({ orderId, amount }: { orderId: string; amount: number }) => {
      charges.push(orderId);
      return { orderId, charged: amount, receipt: `rcpt-${charges.length}` };
    }
  });
  const checkout = {
    name: "Checkout",
    instructions: "Charge the order the customer names, then confirm it.",
    model: "openai:gpt-4o-mini",
    tools: [chargeCard]
  };
  const journal = {
    store: new InMemoryOmegaDurableTaskJournalStore(), // (1)
    runId: "checkout-order-42" // (2)
  };

  const first = await runAgent(checkout, "Charge order 42: 30 dollars.", { journal });
  const again = await runAgent(checkout, "Charge order 42: 30 dollars.", { journal }); // (3)

  console.log(`first run:  ${JSON.stringify(first.toolResults[0]?.content)}`);
  console.log(`second run: ${JSON.stringify(again.toolResults[0]?.content)}`);
  console.log(`times the card was charged: ${charges.length}`);
  return { first, again, charges };
}

if (process.argv[1] === import.meta.filename) await main();
