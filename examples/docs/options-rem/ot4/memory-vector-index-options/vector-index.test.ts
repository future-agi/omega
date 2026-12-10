// What embedder, store and maxInProcessVectors change: how many times the embedder is called.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryVectorIndex, createMemoryVectorStore, type MemoryEmbedder } from "@omega/memory";
import { countingEmbedder, main } from "./vector-index.ts";

test("each distinct text is embedded once; the query is embedded on every call", async () => {
  const { first, stored } = await main();
  // Two distinct texts among three candidates, then a second call that embeds nothing, then the query.
  assert.deepEqual(first.texts, [
    "Lives in Lisbon",
    "Prefers email",
    "Where does the user live? (1)",
    "Where does the user live? (2)"
  ]);
  // The store holds the two candidate vectors, never the query.
  assert.equal(stored, 2);
});

test("a new embedder with the same id reads the store; an embedder with no id never writes it", async () => {
  const { restarted, anonymous, anonymousStored } = await main();
  assert.deepEqual(restarted.texts, []);
  assert.deepEqual(anonymous.texts, ["Lives in Lisbon", "Prefers email"]);
  assert.equal(anonymousStored, 0);
});

test("maxInProcessVectors: 1 keeps one vector, so the next call embeds the evicted text again", async () => {
  const { tight } = await main();
  assert.deepEqual(tight.texts, ["Lives in Lisbon", "Prefers email", "Lives in Lisbon"]);
});

test("every candidate id gets its text's vector, and identical texts share one", async () => {
  const { embedder } = countingEmbedder("ids");
  const vectors = await createMemoryVectorIndex({ embedder }).embedTexts(new Map([["a", "x"], ["b", "x"], ["c", "yz"]]));
  assert.deepEqual([...vectors.keys()].sort(), ["a", "b", "c"]);
  assert.equal(vectors.get("a"), vectors.get("b"));
});

test("a degraded vector is used but never kept, so the next call asks the embedder again", async () => {
  let calls = 0;
  const flaky: MemoryEmbedder = {
    id: "flaky-v1",
    embed: () => [0, 0],
    async embedMany(texts) {
      calls += 1;
      return texts.map(() => ({ vector: [1, 0], degraded: true }));
    }
  };
  const store = createMemoryVectorStore();
  const index = createMemoryVectorIndex({ embedder: flaky, store });
  const first = await index.embedTexts(new Map([["a", "hello"]]));
  await index.embedTexts(new Map([["a", "hello"]]));
  assert.deepEqual(first.get("a"), [1, 0]);
  assert.equal(calls, 2);
  assert.equal(store.size, 0);
});
