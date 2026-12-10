// README example: a batch of invoices, a team of extractor agents, and a check the developer writes.
// One agent tries the whole batch first. The check rejects any answer whose line items do not add up
// to the totals printed on the invoices; a rejected attempt is retried with the check's evidence, and
// a node that keeps failing is split, here into one extractor per invoice, run in parallel. The batch
// is accepted only when every invoice and the sum of all of them pass. One token budget covers every
// model call. The data and the arithmetic are in invoice-tree-data.ts.
import {
  agent,
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  runAgent,
  runVerifiedTaskTree
} from "@omega/core";
import { IDS, PRICES, invoiceTotal, readInvoice, sumOfLines, usd } from "./invoice-tree-data.ts";

export const GOAL = "Line items of INV-1, INV-2 and INV-3";
export const MAX_RUN_TOKENS = 20_000;

export async function main(modelId = "openai:gpt-4o-mini") {
  const budget = createSpendBudgetLedger({ policy: { maxRunTokens: 20_000, priceTable: PRICES } });
  const model = createSpendBudgetedModelProvider(createProviderFromModel(modelId), budget); // (1)
  const extractor = agent({ name: "Invoice extractor", model: model.id, tools: [readInvoice],
    instructions: "Read the invoices, then list every line item as `- item: $amount`." });
  const tree = await runVerifiedTaskTree("Line items of INV-1, INV-2 and INV-3", {
    solve: async ({ goal }, { feedback }) => {
      const ask = feedback ? `${goal}\nRejected: ${feedback}` : goal; // (2)
      const run = await runAgent(extractor, ask, { providers: [model] });
      return { output: String(run.content) };
    },
    certify: async ({ goal, output }) => { // (3)
      const [sum, total] = [sumOfLines(String(output)), invoiceTotal(goal)];
      const evidence = `lines add up to ${usd(sum)}, expected ${usd(total)}`;
      return { verdict: sum === total ? "pass" : "fail", evidence, certificateKind: "execute" };
    },
    decompose: async () => ({ subgoals: IDS.map((id) => ({ goal: `Line items of ${id}` })) }),
    compose: (_batch, invoices) => invoices.map((invoice) => invoice.output).join("\n"),
    maxAttemptsPerNode: 2, maxDepth: 1 // (4)
  });
  return { tree, spent: budget.snapshot() };
}

// Run it on a real model: OMEGA_LIVE_MODEL=<vendor:model>, with that vendor's key variable set.
if (process.argv[1] === import.meta.filename) {
  const { tree, spent } = await main(process.env.OMEGA_LIVE_MODEL);
  for (const node of tree.nodes) {
    console.log(`${node.goal}: ${node.status} after ${node.attempts} attempt(s); ${node.evidence ?? ""}`);
  }
  console.log(`${spent.totalTokens} of ${MAX_RUN_TOKENS} tokens on one ledger`);
}
