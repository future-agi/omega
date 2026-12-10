// `searchMemoryRecords` with a precomputed gist leg: the query vector and one vector per gist.
import { createMemoryRecord, searchMemoryRecords, type MemoryQuery } from "@omega/memory";

export async function main() {
  const [dock, desk, reply] = [
    "We start kayak trips at the north dock.",
    "We open the kayak rental desk at nine.",
    "Lee: in the end we took the one Sam liked."
  ].map((content) => createMemoryRecord({ scope: "workspace", workspaceId: "acme", content,
    tags: [], importance: 0.5 }));
  const records = [dock!, desk!, reply!];
  const query: MemoryQuery = {
    text: "which kayak did we choose",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid", strategy: "off", gistCutoff: 1 } // (1)
  };

  const runs: Record<string, string[]> = {};
  for (const [label, gistEmbeddings] of [
    ["no gist leg", undefined],
    ["gist vectors for all three", new Map([[dock!.id, [0, 1]], [desk!.id, [0.6, 0.8]], [reply!.id, [1, 0]]])],
    ["no gist vector for the reply", new Map([[dock!.id, [0, 1]], [desk!.id, [0.6, 0.8]]])] // (2)
  ] as const) {
    const gist = gistEmbeddings === undefined
      ? undefined
      : { queryEmbedding: [1, 0], gistEmbeddings }; // (3)
    const results = searchMemoryRecords(records, query, undefined, undefined, undefined, gist);
    runs[label] = results.map((result) =>
      `${result.record.content}${result.gist ? `  (gist ${result.gist.gistScore}, from #${result.gist.fromIndex + 1})` : ""}`);
    console.log(`${label}\n  ${runs[label]!.join("\n  ")}`);
  }
  return runs;
}

if (process.argv[1] === import.meta.filename) await main();
