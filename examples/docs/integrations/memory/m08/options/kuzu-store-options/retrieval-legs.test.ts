// indexVectors() writes one vector row per record, the semantic question finds the invoice rule
// from those stored vectors, BM25 adds its term, and embeddingWeight scales the semantic score.
// Kuzu keeps one vector row per record: a second embedder's indexVectors() replaces the first's.
// `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KuzuMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../stand-ins-embedder.ts";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { kuzuStandIn } from "../../stand-ins-kuzu.ts";
import { main } from "./retrieval-legs.ts";

const INVOICE = "Invoices above 50,000 USD need a second signature.";

test("the legs rank from vectors stored in Kuzu", async () => {
  const server = kuzuStandIn();
  const { indexed, semantic, keyword } = await withGlobalFetch(server.fetch, () => main(conceptEmbedder()));

  assert.equal(indexed, 3);
  const vectors = [...server.tables.get("omega_memory_vectors")!.values()];
  assert.deepEqual(vectors.map((row) => row.embedder_id), ["concept-v1", "concept-v1", "concept-v1"]);
  assert.equal(semantic[0]!.record.content, INVOICE);
  assert.equal(semantic[0]!.score.toFixed(2), "121.10");
  assert.match(keyword[0]!.reason ?? "", /BM25 rarity-weighted match on 2 terms \(invoic, signatur\)/);
});

test("a second embedder replaces the stored vector, so the first embedder must re-index", async () => {
  const server = kuzuStandIn();
  await withGlobalFetch(server.fetch, async () => {
    const first = await KuzuMemoryStore.open({ embedder: conceptEmbedder("concept-v1") });
    await first.put({ scope: "global", content: INVOICE, tags: [], importance: 0.5 });
    assert.equal(await first.indexVectors(), 1);
    const second = await KuzuMemoryStore.open({ embedder: conceptEmbedder("concept-v2") });
    assert.equal(await second.indexVectors(), 1);
    assert.deepEqual([...server.tables.get("omega_memory_vectors")!.values()].map((row) => row.embedder_id), ["concept-v2"]);
    assert.equal(await first.indexVectors(), 1, "the first embedder's vector is gone");
  });
});

test("embeddingWeight scales the semantic term; 0 removes it", async () => {
  const scores: Record<string, string | undefined> = {};
  for (const weight of [120, 30, 0]) {
    const server = kuzuStandIn();
    scores[String(weight)] = await withGlobalFetch(server.fetch, async () => {
      const store = await KuzuMemoryStore.open({ embedder: conceptEmbedder(), embeddingWeight: weight });
      await store.put({ scope: "global", content: INVOICE, tags: [], importance: 0.5 });
      await store.indexVectors();
      return (await store.search({ text: "who must sign the big bills", scopes: ["global"] }))[0]?.score.toFixed(2);
    });
  }
  assert.deepEqual(scores, { "120": "121.10", "30": "31.10", "0": undefined });
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async () => {
  let consulted = 0;
  let selected = 0;
  const server = kuzuStandIn();
  await withGlobalFetch(server.fetch, async () => {
    const store = await KuzuMemoryStore.open({
      vectorSource: { vectorSearch: () => { consulted += 1; return undefined; } },
      selector: { id: "pick-last", select: async (request) => { selected += 1; return { text: request.candidates[request.candidates.length - 1]!.id }; } }
    });
    await store.put({ scope: "global", content: INVOICE, tags: [], importance: 0.5 });
    await store.put({ scope: "global", content: "Small invoices need no second signature.", tags: [], importance: 0.5 });
    const hits = await store.search({ text: "invoices", scopes: ["global"], limit: 1, retrieval: { answerTimeSelection: true } });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.selection?.selector, "pick-last");
    assert.equal(hits[0]!.selection?.retrievedRank, 1, "the selector's pick, not the retrieval order");
  });
  assert.equal(consulted, 0);
  assert.equal(selected, 1);
});
