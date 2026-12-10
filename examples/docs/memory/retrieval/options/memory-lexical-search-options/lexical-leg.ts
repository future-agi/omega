// `searchMemoryRecords` with a precomputed BM25 leg: resolve it the way a store does, then rank.
import {
  admittedMemoryRecords,
  createMemoryLexicalRecall,
  createMemoryRecord,
  resolveMemoryLexicalSearchOptions,
  searchMemoryRecords,
  type MemoryQuery
} from "@omega/memory";

export async function main() {
  const records = [
    "Payment terms for goods start the net45 clock.",
    "Payment terms are reviewed each quarter.",
    "Payment terms for services follow the terms schedule.",
    "Payment terms appear in every contract's terms annex."
  ].map((content) => createMemoryRecord({ scope: "workspace", workspaceId: "acme", content,
    tags: [], importance: 0.5 }));
  const query: MemoryQuery = {
    text: "net45 payment terms",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid", strategy: "off" },
    limit: 2
  };
  const admitted = admittedMemoryRecords(records, query);
  const lexical = resolveMemoryLexicalSearchOptions(
    createMemoryLexicalRecall(), query, records, admitted); // (1)
  if (lexical === undefined) throw new Error("the BM25 leg cannot rank this query");
  const leg = {
    hits: lexical.hits.size, // (2)
    ceiling: Number(lexical.ceiling.toFixed(4)),
    maxScore: Number(lexical.maxScore.toFixed(4)),
    corpusSize: lexical.corpusSize
  };

  const runs: Record<string, string[]> = {};
  for (const [label, options] of [
    ["no BM25 leg", undefined],
    ["BM25 leg", lexical],
    ["BM25 leg, weight 0", { ...lexical, weight: 0 }] // (3)
  ] as const) {
    const results = searchMemoryRecords(records, query, undefined, undefined, options);
    runs[label] = results.map((result) => `${result.score.toFixed(2)}  ${result.record.content}`);
    console.log(`${label}\n  ${runs[label]!.join("\n  ")}`);
  }
  console.log(`hits: ${leg.hits}  ceiling: ${leg.ceiling}  maxScore: ${leg.maxScore}  corpusSize: ${leg.corpusSize}`);
  return { leg, runs };
}

if (process.argv[1] === import.meta.filename) await main();
