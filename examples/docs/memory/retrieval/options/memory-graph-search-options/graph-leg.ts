// `searchMemoryRecords` with a precomputed graph leg: resolve it the way a store does, then rank.
import {
  admittedMemoryRecords,
  createMemoryGraphRecall,
  createMemoryRecord,
  resolveMemoryGraphSearchOptions,
  searchMemoryRecords,
  type MemoryQuery
} from "@omega/memory";

export async function main() {
  const records = [
    "Vega Cluster runs the nightly ETL job.",
    "The nightly ETL job feeds the pricing model.",
    "The pricing page lists three plans."
  ].map((content) => createMemoryRecord({ scope: "workspace", workspaceId: "acme", content,
    tags: [], importance: 0.5 }));
  const query: MemoryQuery = {
    text: "Which downstream system depends on Vega Cluster?",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid", strategy: "off", includeDiagnostics: true }
  };
  const admitted = admittedMemoryRecords(records, query);
  const graph = await resolveMemoryGraphSearchOptions(
    createMemoryGraphRecall(), query, records, admitted); // (1)
  if (graph === undefined) throw new Error("the query named no entity the index knows");
  const leg = {
    seedEntities: graph.seedEntities, // (2)
    extractorId: graph.extractorId,
    hops: [...graph.hits.values()].map((hit) => hit.hops)
  };

  const runs: Record<string, string[]> = {};
  for (const [label, options] of [
    ["no graph leg", undefined],
    ["graph leg", graph],
    ["graph leg, weight 12", { ...graph, weight: 12 }] // (3)
  ] as const) {
    const results = searchMemoryRecords(records, query, undefined, options);
    runs[label] = results.map((result) => `${result.score.toFixed(4)}  ${result.record.content}`);
    console.log(`${label}\n  ${runs[label]!.join("\n  ")}`);
  }
  console.log(`seeds: ${leg.seedEntities.join(", ")}  hits: ${leg.hops.length} (hops ${leg.hops.join(", ")})`);
  console.log(`extractor: ${leg.extractorId}`);
  return { leg, runs };
}

if (process.argv[1] === import.meta.filename) await main();
