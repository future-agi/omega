// OmegaAppRunOptions: `journal`. On an app that serves many customers, each task's run gets its own
// journal, keyed by the task's id: a retry replays that task's calls, and no task gets another's.
import { InMemoryOmegaDurableTaskJournalStore, agent, createOmega, createProviderFromModel, tool } from "@omega/core";

export async function main() {
  const charged: string[] = [];
  const chargeCard = tool({
    name: "charge_card",
    description: "Charge the signed-in customer's card.",
    inputSchema: { amountUsd: "number" },
    execute: ({ amountUsd }: { amountUsd: number }, context) => {
      charged.push(`${context.userId}: ${amountUsd}`);
      return { customer: context.userId ?? "unknown", charged: amountUsd };
    }
  });
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [agent({ id: "checkout", name: "Checkout", instructions: "Charge the card, then confirm.", model, tools: [chargeCard] })]
  });
  const store = new InMemoryOmegaDurableTaskJournalStore(); // (1)

  const ada = await app.run("Charge 20 dollars.", { userId: "ada", journal: { store, runId: "order-A-1042" } }); // (2)
  const bo = await app.run("Charge 20 dollars.", { userId: "bo", journal: { store, runId: "order-B-2077" } });
  const adaRetry = await app.run("Charge 20 dollars.", { userId: "ada", journal: { store, runId: "order-A-1042" } }); // (3)
  return { ada, bo, adaRetry, charged };
}

if (process.argv[1] === import.meta.filename) await main();
