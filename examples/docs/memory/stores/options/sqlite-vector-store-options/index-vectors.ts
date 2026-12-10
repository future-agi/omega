// SqliteVectorStoreOptions.embedder: the store keeps its vectors in SQLite, and a record joins the
// embedding leg only after indexVectors() has stored its vector.
import { createForgeEmbedder } from "@omega/core";
import { SqliteVectorMemoryStore } from "@omega/memory";

export async function main(databasePath = ".omega/vectors.db") {
  const store = await SqliteVectorMemoryStore.open(databasePath, {
    embedder: createForgeEmbedder() // (1)
  });
  await store.put({
    scope: "global",
    content: "Ada goes hiking in the Alps every summer.",
    tags: [],
    importance: 0.5
  });
  const query = { text: "outdoor activities", scopes: ["global" as const] };
  const before = await store.search(query); // (2)
  const indexed = await store.indexVectors(); // (3)
  const after = await store.search(query);
  await store.close();
  return { before: before.length, indexed, after: after.map((hit) => hit.record.content) };
}

if (process.argv[1] === import.meta.filename) await main();
