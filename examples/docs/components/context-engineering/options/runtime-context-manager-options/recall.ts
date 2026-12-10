// RuntimeContextManagerOptions.recall: a query -> top-k lookup the manager calls on every turn it
// engages; what it returns is added to that turn's request.
import { InMemoryMemoryStore, RuntimeContextManager } from "@omega/core";
import { readerApp } from "./reader.ts";

export async function main() {
  const notes = new InMemoryMemoryStore();
  await notes.put({
    scope: "global",
    content: "The revenue table is on page 3 of the report.",
    tags: ["report"],
    importance: 0.5
  });

  const queries: string[] = [];
  const contextManager = new RuntimeContextManager({
    windowMax: 10_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      stuckRepeatCount: 3,
      stallTurns: 6,
      maxFreshStarts: 2,
      consolidateAtEpisodicPressure: 1_000_000
    },
    recall: async (query, k) => { // (1)
      queries.push(`${query} (k=${k})`);
      const hits = await notes.search({ text: query, scopes: ["global"], limit: k });
      return hits.map((hit) => hit.record.content);
    }
  });
  const { app } = readerApp(contextManager);
  const result = await app.run("Where is the revenue table?");
  return { result, queries };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
