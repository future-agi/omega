// 2 · Memory — the embedding leg, and what the test embedder is (and is not).
//   node docs/developer-guide/examples/02-memory-vector-similarity.mjs
//
// createForgeEmbedder() is a deterministic 8-dimension character-code hash
// (packages/core/src/runtime-tool-forge.ts:245-261). It is free, local and repeatable, which makes it
// the right tool for exercising the embedding PLUMBING in a test. It is not a semantic embedder, and
// this file shows that rather than implying otherwise.
import { strict as assert } from "node:assert";
import { InMemoryMemoryStore, createMemoryRecord, createForgeEmbedder } from "@omega/core";

const own = { scope: "user", ownerId: "alice", tags: [], importance: 0.5 };
const HIKING = "The user mentioned they enjoy hiking in the Alps every summer";
const BACKEND = "Alice's Go backend handles 50k req/s on 4 cores";
async function seeded(store) {
  await store.put(createMemoryRecord({ content: HIKING, ...own }));
  await store.put(createMemoryRecord({ content: BACKEND, ...own }));
  return store;
}
const search = (store, text) => store.search({ text, scopes: ["user"], ownerId: "alice", limit: 2 });

// Keyword recall alone: "outdoor activities" shares no word with either record, so nothing comes back.
const keywordOnly = await seeded(new InMemoryMemoryStore({ lexical: true }));
const none = await search(keywordOnly, "outdoor activities");
assert.equal(none.length, 0);
console.log("no embedder    'outdoor activities'".padEnd(46), "-> count:", none.length);

// With an embedder, every admitted record gets a cosine score, so both records come back, ranked.
const embedded = await seeded(new InMemoryMemoryStore({ lexical: true, embedder: createForgeEmbedder(), embeddingWeight: 120 }));
for (const query of ["outdoor activities", "server performance benchmark"]) {
  const results = await search(embedded, query);
  assert.equal(results.length, 2);
  // The hiking record ranks first for BOTH queries. A semantic embedder would put the Go backend
  // first for "server performance benchmark"; a character hash has no idea what either query means.
  assert.equal(results[0].record.content, HIKING);
  console.log(`forge embedder '${query}'`.padEnd(46), "-> count:", results.length, "| first:", `${results[0].record.content.slice(0, 32)}…`);
}
console.log("createForgeEmbedder ranks by character codes, not meaning: pass a real MemoryEmbedder for semantic recall");
