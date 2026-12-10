// Cost and budgets: one ledger shared by every run of a support desk, so the cap is a daily budget
// rather than a per-run one. Prints what the ledger did on each question until the budget runs out.
import {
  OmegaSpendBudgetExceededError,
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  runAgent
} from "@omega/core";

const PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 }; // placeholder rates

export const QUESTIONS = [
  "Does order A-1 ship today?",
  "Does order A-2 ship today?",
  "Does order A-3 ship today?",
  "Does order A-4 ship today?"
];

const usd = (amount = 0) => amount.toFixed(6);

export async function main(questions: readonly string[] = QUESTIONS) {
  const ledger = createSpendBudgetLedger({
    id: "support-desk-2026-09-25", // (1)
    policy: { maxRunUsd: 0.0025, priceTable: { "openai:gpt-4o-mini": PRICE } } // (2)
  });
  const model = createSpendBudgetedModelProvider(
    createProviderFromModel("openai:gpt-4o-mini"),
    ledger // (3)
  );
  const agent = { name: "Support desk", instructions: "Answer in one sentence.", model: model.id };

  let reserved = "";
  ledger.subscribe((event) => {
    if (event.kind !== "reserved") return;
    const { maxOutputTokens, reservedSpend } = event.reservation; // (4)
    reserved = `reserved $${usd(reservedSpend.usd)} (cap ${maxOutputTokens})`;
  });
  const rows: string[] = [];
  for (const [index, question] of questions.entries()) {
    const run = `run ${index + 1}`;
    try {
      const result = await runAgent(agent, question, { providers: [model] });
      const left = usd(0.0025 - ledger.snapshot().usd);
      rows.push(`${run}  ${reserved}  charged $${usd(result.usage?.costUsd)}  left $${left}`);
    } catch (error) {
      if (!(error instanceof OmegaSpendBudgetExceededError)) throw error;
      const needed = usd(error.projected - ledger.snapshot().usd); // (5)
      rows.push(`${run}  refused (${error.dimension}): needs at least $${needed}`);
    }
  }
  for (const row of rows) console.log(row);
  return { rows, spent: ledger.snapshot() };
}

if (process.argv[1] === import.meta.filename) await main();
