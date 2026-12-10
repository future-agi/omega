// `graph`, `graphWeight` and `graphDepth`: association through a memory graph index.
import {
  createMemoryEventLog,
  createMemoryGraphIndex,
  createMemoryScopeRef,
  packContextWithRecall
} from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "ops", scope: "workspace", workspaceId: "acme" });
  const producer = { id: "ops-bot", source: "learning" } as const;
  const remember = (text: string, recordedAt: string) =>
    log.append({ kind: "claim", scope, producer, recordedAt, content: { text } });
  const candidates = [
    remember("Vega Cluster runs the nightly ETL job.", "2026-08-01T09:00:00.000Z"),
    remember("The nightly ETL job feeds the pricing model.", "2026-08-01T09:00:00.000Z"),
    remember("There is cake in the break room.", "2026-09-24T09:00:00.000Z")
  ];
  const graph = createMemoryGraphIndex(); // (1)
  const sources = candidates.map((event) => ({ id: event.id, text: event.content?.text ?? "" }));
  await graph.ingest(sources);

  const base = { tokenBudget: 200, now: "2026-09-25T09:00:00.000Z", log };
  const query = "What does Vega Cluster feed?";
  const order = async (options: Parameters<typeof packContextWithRecall>[1]) =>
    (await packContextWithRecall(candidates, options)).items.map((item) => item.content);
  return {
    decayOnly: await order({ ...base, query }),
    withGraph: await order({ ...base, query, graph }), // (2)
    seedsOnly: await order({ ...base, query, graph, graphDepth: 0 }), // (3)
    light: await order({ ...base, query, graph, graphWeight: 0.1 }) // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
