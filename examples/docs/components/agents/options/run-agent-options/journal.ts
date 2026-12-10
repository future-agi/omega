// RunAgentOptions: `journal`. Each tool call is journaled before and after it runs. A run that is
// retried with the same runId replays a call that already succeeded instead of running it again.
import { InMemoryOmegaDurableTaskJournalStore, runAgent, tool } from "@omega/core";

export async function main() {
  let charges = 0;
  const chargeCard = tool({
    name: "charge_card",
    description: "Charge the customer's card.",
    inputSchema: { amountUsd: "number" },
    execute: ({ amountUsd }: { amountUsd: number }) => {
      charges += 1;
      return { charged: amountUsd };
    }
  });
  const checkout = {
    name: "Checkout",
    instructions: "Charge the card, then confirm.",
    model: "openai:gpt-4o-mini",
    tools: [chargeCard]
  };
  const journal = {
    store: new InMemoryOmegaDurableTaskJournalStore(), // (1)
    runId: "order-A-1042-checkout"
  };

  const firstTry = await runAgent(checkout, "Charge 20 dollars.", { journal })
    .catch((error: Error) => error);
  const retry = await runAgent(checkout, "Charge 20 dollars.", { journal }); // (2)
  return { firstTry, retry, charges };
}

if (process.argv[1] === import.meta.filename) await main();
