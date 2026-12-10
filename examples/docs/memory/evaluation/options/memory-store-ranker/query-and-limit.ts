/**
 * `memoryStoreRanker` options: the label reports carry, the fixed part of every query, and a cap on
 * how many candidates the store may return.
 */
import { InMemoryMemoryStore } from "@omega/memory";
import {
  ingestCorpus,
  memoryStoreRanker,
  runRetrieval,
  type MemoryEvalDataset
} from "@omega/memory/eval";

const dataset: MemoryEvalDataset = {
  benchmarkId: "docs-ranker",
  split: "v1",
  source: "docs example",
  granularity: "fact",
  corpus: [
    { id: "f1", sessionId: "s", text: "Staging deploys need the smoke test." },
    { id: "f2", sessionId: "s", text: "Staging runs on the Vega cluster." },
    { id: "f3", sessionId: "s", text: "Staging is reset every Monday." }
  ],
  questions: [
    {
      id: "q1",
      text: "staging smoke test",
      goldAnswer: "f1",
      questionType: "fact",
      evidenceIds: ["f1"]
    }
  ]
};

export async function main() {
  const store = new InMemoryMemoryStore();
  const tenant = { scope: "workspace" as const, workspaceId: "eval" };
  await ingestCorpus(store, dataset.corpus, { ...tenant, runId: "r" });
  const query = { scopes: ["workspace" as const], workspaceId: "eval" }; // (1)
  type RankerOptions = Parameters<typeof memoryStoreRanker>[1];
  const run = (label: string, options: Partial<RankerOptions> = {}) => {
    const ranker = memoryStoreRanker(store, { label, query, ...options });
    return runRetrieval(ranker, dataset, { cutoffs: [3] });
  };
  const full = await run("full");
  const capped = await run("top-1", { limit: 1 }); // (2)
  const otherTenant = { ...query, workspaceId: "other" };
  const wrongTenant = await run("other-tenant", { query: otherTenant }); // (3)
  return { full, capped, wrongTenant };
}

if (process.argv[1] === import.meta.filename) await main();
