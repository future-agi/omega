// A record with no stored vector gets no embedding score; indexVectors() stores one per record and
// the same query then finds it. The store ignores the vectorSource option and runs the selector.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createForgeEmbedder } from "@omega/core";
import { SqliteVectorMemoryStore, type MemorySelector, type MemoryVectorSource } from "@omega/memory";
import { main } from "./index-vectors.ts";

test("the embedding leg reaches a record only after indexVectors()", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-sqlite-vector-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await main(join(dir, "vectors.db"));
  assert.equal(result.before, 0, "no shared word, no stored vector: nothing is found");
  assert.equal(result.indexed, 1);
  assert.deepEqual(result.after, ["Ada goes hiking in the Alps every summer."]);
});

test("indexVectors() embeds only records that have no vector yet", async () => {
  const store = await SqliteVectorMemoryStore.open(":memory:", { embedder: createForgeEmbedder() });
  await store.put({ scope: "global", content: "one", tags: [], importance: 0.5 });
  assert.equal(await store.indexVectors(), 1);
  assert.equal(await store.indexVectors(), 0);
  assert.equal(await (await SqliteVectorMemoryStore.open(":memory:")).indexVectors(), 0, "no embedder: 0");
});

test("vectorSource is not used by this store; the selector picks a selecting search's results", async () => {
  let asked = 0;
  let selected = 0;
  const vectorSource: MemoryVectorSource = { id: "x", vectorSearch: () => { asked += 1; return undefined; } };
  const selector: MemorySelector = { id: "y", select: async () => { selected += 1; return { text: "m2" }; } };
  const store = await SqliteVectorMemoryStore.open(":memory:", { embedder: createForgeEmbedder(), vectorSource, selector });
  for (const content of ["Gate B12 boards at 07:10.", "Gate B12 moved to B14 today."]) {
    await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  const hits = await store.search({ text: "gate B12", scopes: ["global"], limit: 1, retrieval: { answerTimeSelection: true } });
  assert.equal(asked, 0);
  assert.equal(selected, 1);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.selection?.selector, "y");
  assert.equal(hits[0]!.selection?.retrievedRank, 1, "the selector named m2, the second-ranked result");
});

test("the vector store does not create a missing directory", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-sqlite-vector-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(SqliteVectorMemoryStore.open(join(dir, "missing", "vectors.db")), /unable to open database file/);
});
