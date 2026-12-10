// createExplainableMemoryStore adds `explain` and forwards everything else to the store it wraps.
import { FileMemoryStore, createExplainableMemoryStore, isMemoryConnector } from "@omega/memory";

export async function main(file = "memory.json") {
  const store = createExplainableMemoryStore(new FileMemoryStore(file)); // (1)
  await store.put({ scope: "user", ownerId: "ada", tags: [], importance: 0.5,
    content: "Ada prefers answers in French." });
  const hits = await store.search({ text: "French", scopes: ["user"], ownerId: "ada" }); // (2)
  const why = await store.explain({ text: "French", scopes: ["user"], ownerId: "ada" });
  return {
    hits: hits.length,
    explained: why.surfaced.length,
    connector: isMemoryConnector(store), // (3)
    hasSnapshot: typeof store.snapshot === "function"
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
