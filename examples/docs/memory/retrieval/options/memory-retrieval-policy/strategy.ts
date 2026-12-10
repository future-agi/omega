// `strategy`: which ranking law orders the matches. "auto" (the default) picks one per query.
import { InMemoryMemoryStore, type MemoryRetrievalStrategyRequest } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const notes = [
    "The pager tool decides who is paged for orion alerts.",
    "Orion hosts the staging database."
  ];
  for (const content of notes) {
    await store.put({ scope: "workspace", workspaceId: "acme", content,
      tags: [], importance: 0.5 });
  }
  const runs: Record<string, { order: string[]; why: string }> = {};
  const requests: (MemoryRetrievalStrategyRequest | undefined)[] = [undefined, "off", "focused"];
  for (const strategy of requests) {
    const results = await store.search({
      text: 'Who is "Orion"?',
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", ...(strategy === undefined ? {} : { strategy }) } // (1)
    });
    const label = strategy ?? "(omitted)";
    runs[label] = {
      order: results.map((result) => `${result.score.toFixed(2)}  ${result.record.content}`),
      why: results[0]?.strategy?.why ?? "no strategy stamp" // (2)
    };
    console.log(`${label}\n  ${runs[label]!.order.join("\n  ")}\n  ${runs[label]!.why}`);
  }
  return runs;
}

if (process.argv[1] === import.meta.filename) await main();
