// With an embedder, `indexVectors()` writes one row per record into `omega_memory_vectors`, tagged
// with the embedder's id, and the semantic question finds the invoice rule. A second embedder
// replaces the rows, because a vector row is keyed by the record id. The graph leg reaches the
// schedule record. `embeddingWeight` scales the semantic term, and `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MilvusMemoryStore, type MemoryEmbedder } from "@omega/memory";
import { createMilvusStandIn } from "../../milvus-server.ts";
import { conceptEmbedder, withServed } from "../../wire.ts";
import { main } from "./retrieval-legs.ts";

const URL_DEFAULT = "http://127.0.0.1:19530";
const serve = <T>(fn: () => Promise<T>) => {
  const milvus = createMilvusStandIn();
  return withServed(URL_DEFAULT, (m, p, b) => milvus.handle(m, p, b), fn).then((out) => ({ ...out, milvus }));
};

test("vectors live in Milvus, and the legs rank what the page says", async () => {
  const { result, milvus } = await serve(() => main(conceptEmbedder, { url: URL_DEFAULT }));
  assert.equal(result.indexed, 3);
  const rows = [...milvus.collections.get("omega_memory_vectors")!.rows.values()];
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.embedder_id, "concept-v1");
    assert.equal(typeof row.exact, "string", "the exact vector rides as JSON text");
    assert.deepEqual(row.vector, [1, 0], "the native vector field is only a placeholder");
  }
  assert.equal(result.semantic[0]!.record.content, "Invoices above 50,000 USD need a second signature.");
  assert.equal(result.semantic[0]!.score.toFixed(2), "121.10");
  assert.deepEqual(result.multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
  assert.match(String(result.multiHop[1]!.reason), /1 hop away/);
});

test("one embedder's vectors at a time, and indexVectors() before semantic recall", async () => {
  const other: MemoryEmbedder = { id: "other-v1", embed: () => [0, 0, 1, 0] };
  const { result } = await serve(async () => {
    const first = await MilvusMemoryStore.open({ milvus: { url: URL_DEFAULT }, embedder: conceptEmbedder });
    await first.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
    const query = { text: "who must sign the big bills", scopes: ["global" as const] };
    const before = await first.search(query);
    const indexed = [await first.indexVectors(), await first.indexVectors()];
    const after = (await first.search(query))[0]?.score.toFixed(2);
    const second = await MilvusMemoryStore.open({ milvus: { url: URL_DEFAULT }, embedder: other });
    const secondIndexed = await second.indexVectors();
    const reindexed = await first.indexVectors();
    return { before, indexed, after, secondIndexed, reindexed };
  });
  assert.deepEqual(result.before, []);
  assert.deepEqual(result.indexed, [1, 0]);
  assert.equal(result.after, "121.10");
  assert.equal(result.secondIndexed, 1);
  assert.equal(result.reindexed, 1, "the second embedder replaced the first one's row");
});

test("embeddingWeight scales the semantic term; 0 removes it", async () => {
  const scores: Record<string, string | undefined> = {};
  for (const weight of [120, 30, 0]) {
    const { result } = await serve(async () => {
      const store = await MilvusMemoryStore.open({ milvus: { url: URL_DEFAULT }, embedder: conceptEmbedder, embeddingWeight: weight });
      await store.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
      await store.indexVectors();
      return (await store.search({ text: "who must sign the big bills", scopes: ["global"] }))[0]?.score.toFixed(2);
    });
    scores[String(weight)] = result;
  }
  assert.deepEqual(scores, { "120": "121.10", "30": "31.10", "0": undefined });
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async () => {
  let consulted = 0;
  let selected = 0;
  await serve(async () => {
    const store = await MilvusMemoryStore.open({
      milvus: { url: URL_DEFAULT },
      vectorSource: { vectorSearch: () => { consulted += 1; return undefined; } },
      selector: { id: "pick-last", select: async (request) => { selected += 1; return { text: request.candidates[request.candidates.length - 1]!.id }; } }
    });
    await store.put({ scope: "global", content: "Invoices need a signature.", tags: [], importance: 0.5 });
    await store.put({ scope: "global", content: "Small invoices need no second signature.", tags: [], importance: 0.5 });
    const hits = await store.search({ text: "invoices", scopes: ["global"], limit: 1, retrieval: { answerTimeSelection: true } });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.selection?.selector, "pick-last");
    assert.equal(hits[0]!.selection?.retrievedRank, 1, "the selector's pick, not the retrieval order");
  });
  assert.equal(consulted, 0);
  assert.equal(selected, 1);
});
