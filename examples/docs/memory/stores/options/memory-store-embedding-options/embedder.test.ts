// With no embedder, a query that shares no word with any record finds nothing; with one, the
// embedding leg ranks every record; embeddingWeight scales that component; null turns it off.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createForgeEmbedder } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";
import { main } from "./embedder.ts";

test("the embedding leg runs only with an embedder, at embeddingWeight", async () => {
  const result = await main();
  assert.deepEqual(result.omitted, []);
  assert.deepEqual(result.off, []);
  assert.equal(result.embedder.length, 2);
  assert.equal(result.halfWeight.length, 2);
  for (const [index, hit] of result.embedder.entries()) {
    const half = result.halfWeight.find((other) => other.content === hit.content)!;
    assert.ok(Math.abs(hit.score / half.score - 2) < 0.05, `weight 120 is twice weight 60 (row ${index})`);
  }
});

test("refreshRetrievalIndex embeds every record, and reports 0 with no embedder", async () => {
  const withEmbedder = new InMemoryMemoryStore({ embedder: createForgeEmbedder() });
  await withEmbedder.put({ scope: "global", content: "x", tags: [], importance: 0.5 });
  assert.equal(await withEmbedder.refreshRetrievalIndex(), 1);
  assert.equal(await new InMemoryMemoryStore().refreshRetrievalIndex(), 0);
  const [hit] = await withEmbedder.search({ text: "x", scopes: ["global"] });
  assert.equal(hit!.signals?.embeddingWeight, 120);
});
