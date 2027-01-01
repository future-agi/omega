// Tutorial "Build a supervisor with specialist agents", step 4: one spend ledger pays for the lead,
// the society's planner and every member. Under a hard budget, a lead whose tool runs its members
// on another model is refused before any model call.
import {
  createOmega,
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  type ModelProvider
} from "@future-agi/omega-core";
import { approveDelegation, delegateTool, GOAL, leadAgent } from "./02-delegate-to-a-society.ts";

const PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 }; // placeholder rates

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  capUsd = 0.25
) {
  const policy = { maxRunUsd: capUsd, priceTable: { [provider.id]: PRICE } };
  const ledger = createSpendBudgetLedger({ id: "widget-order", policy }); // (1)
  let calls = 0;
  ledger.subscribe((event) => {
    if (event.kind === "settled") calls += 1;
  });
  const paid = createSpendBudgetedModelProvider(provider, ledger); // (2)

  const team = createOmega({
    providers: [paid],
    agents: [leadAgent(paid.id, delegateTool(paid))], // (3)
    spendBudget: policy, // (4)
    approveTool: approveDelegation
  });
  const result = await team.run("lead", GOAL);
  const spent = ledger.snapshot().usd.toFixed(5);
  console.log(`one ledger: ${calls} model calls, $${spent} of $${capUsd.toFixed(2)}`);

  const offLedger = createOmega({
    providers: [paid],
    agents: [leadAgent(paid.id, delegateTool(provider))], // (5)
    spendBudget: policy,
    approveTool: approveDelegation
  });
  try {
    await offLedger.run("lead", GOAL);
  } catch (error) {
    console.log(`members off the ledger: ${(error as Error).message}`); // (6)
  }
  console.log(`model calls after the refusal: ${calls}`);
  return { result, calls, spent: ledger.snapshot() };
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
