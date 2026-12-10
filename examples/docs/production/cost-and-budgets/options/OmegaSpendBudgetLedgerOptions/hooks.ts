// OmegaSpendBudgetLedgerOptions: `onReserve` and `onSettle`. Both are awaited: a reservation is
// written before the call is sent, and a settlement before the answer is returned. A hook that
// throws stops the call.
import {
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  runAgent
} from "@omega/core";

export async function main(journalIsUp = true) {
  const journal: string[] = []; // (1)
  const ledger = createSpendBudgetLedger({
    id: "tenant-acme",
    policy: {
      maxRunUsd: 0.01,
      priceTable: { "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } }
    },
    onReserve: async (reservation) => {
      if (!journalIsUp) throw new Error("spend journal unavailable"); // (2)
      journal.push(`reserve ${reservation.id} $${reservation.reservedSpend.usd.toFixed(6)}`);
    },
    onSettle: async ({ reservation, outcome, chargedSpend }) => { // (3)
      journal.push(`settle ${reservation.id} ${outcome} $${chargedSpend.usd.toFixed(6)}`);
    }
  });
  const openai = createProviderFromModel("openai:gpt-4o-mini");
  const model = createSpendBudgetedModelProvider(openai, ledger);
  const agent = { name: "Support desk", instructions: "Answer in one sentence.", model: model.id };
  try {
    await runAgent(agent, "Does order A-1 ship today?", { providers: [model] });
  } catch (error) {
    journal.push(`run failed: ${(error as Error).message}`);
  }
  for (const line of journal) console.log(line);
  return journal;
}

if (process.argv[1] === import.meta.filename) await main();
