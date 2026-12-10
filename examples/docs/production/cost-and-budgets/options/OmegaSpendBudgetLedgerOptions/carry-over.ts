// OmegaSpendBudgetLedgerOptions: `policy`, `id` and `initialSpend`. A ledger lives in memory, so a
// budget that must survive a restart starts the new ledger from the spend the old one recorded.
import {
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  runAgent,
  type OmegaSpend
} from "@omega/core";

const policy = {
  maxRunUsd: 0.005, // (1)
  priceTable: { "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } }
};
const agent = {
  name: "Support desk",
  instructions: "Answer in one sentence.",
  model: "openai:gpt-4o-mini"
};

async function ask(spentSoFar?: OmegaSpend) {
  const ledger = createSpendBudgetLedger({
    id: "support-desk-2026-09-25", // (2)
    policy,
    ...(spentSoFar !== undefined ? { initialSpend: spentSoFar } : {}) // (3)
  });
  let reservation = "";
  ledger.subscribe((event) => {
    if (event.kind === "reserved") {
      reservation = `${event.reservation.id}, cap ${event.reservation.maxOutputTokens}`;
    }
  });
  const model = createSpendBudgetedModelProvider(createProviderFromModel(agent.model), ledger);
  await runAgent(agent, "Does order A-1 ship today?", { providers: [model] });
  return { reservation, spent: ledger.snapshot() };
}

export async function main() {
  const morning = await ask();
  const saved = JSON.stringify(morning.spent); // (4)
  const afterRestart = await ask(JSON.parse(saved) as OmegaSpend);
  const forgotten = await ask();
  const lines = [
    `morning:       ${morning.reservation}; spent $${morning.spent.usd.toFixed(6)}`,
    `after restart: ${afterRestart.reservation}; spent $${afterRestart.spent.usd.toFixed(6)}`,
    `no carry-over: ${forgotten.reservation}; spent $${forgotten.spent.usd.toFixed(6)}`
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
