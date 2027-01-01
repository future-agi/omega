// Tutorial "Answer questions over your documents", step 3: ask the store why the run recalled
// those chunks. The explanation re-runs the run's search and rebuilds each score term by term.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderFromModel, RUNTIME_DEFAULT_RECALL, type ModelProvider } from "@future-agi/omega-core";
import { explainMemoryRecall, type MemoryQuery, type MemoryRecallExplanation, type MemoryStore } from "@future-agi/omega-memory";
import { ingestDocuments, openStore } from "./01-ingest.ts";
import { ask, QUESTION, sourceOf } from "./02-ask.ts";

// The ranking an agent with no `retrieval` of its own recalls with.
const { limit: _limit, ...runRanking } = RUNTIME_DEFAULT_RECALL;

export async function explainAnswer(store: MemoryStore, question: string, retrieval?: MemoryQuery["retrieval"]) {
  return explainMemoryRecall(store, {
    text: question, // (1)
    ...(retrieval === undefined ? {} : { retrieval }), // (2)
    scopes: ["org"],
    orgId: "acme",
    limit: 3
  });
}

/** Print each chunk's score as the sum of its terms, then where the chunk came from. */
export async function printExplanation(store: MemoryStore, explanation: MemoryRecallExplanation) {
  const records = new Map((await store.list()).map((record) => [record.id, record]));
  for (const row of explanation.surfaced) {
    const terms = row.contributions.map((term) => `${term.signal} ${term.raw} x ${term.weight}`);
    console.log(`#${row.rank} ${row.score.toFixed(2)} = ${terms.join(" + ")}`); // (1)
    console.log(`   ${sourceOf(records.get(row.recordId)!)}`);
  }
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(mkdtempSync(join(tmpdir(), "document-qa-")), "memory.json")
) {
  const store = openStore(file);
  await ingestDocuments(store);
  const result = await ask(store, provider, QUESTION);
  const explanation = await explainAnswer(store, QUESTION, runRanking);
  await printExplanation(store, explanation);
  const recalled = result.memoriesRecalled?.map((record) => record.id) ?? [];
  const same = explanation.surfaced.every((row, index) => row.recordId === recalled[index]);
  const reconciled = explanation.arithmeticReconciled; // (1)
  console.log(`reconciled: ${reconciled}; same chunks as the run: ${same}`);
  console.log(`admitted ${explanation.admittedCount} of ${explanation.storeRecordCount} chunks`);
  return { result, explanation };
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
