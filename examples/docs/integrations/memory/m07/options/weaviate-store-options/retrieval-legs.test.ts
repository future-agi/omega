// With an embedder, `indexVectors()` writes one object per record and embedder into
// `OmegaMemoryVectors`, and the semantic question finds the invoice rule. A second embedder's
// vectors sit beside the first one's, and `delete` removes both. The graph leg reaches the schedule
// record. `embeddingWeight` scales the semantic term, and `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WeaviateMemoryStore, weaviateObjectId, type MemoryEmbedder } from "@omega/memory";
import { createWeaviateStandIn } from "../../weaviate-server.ts";
import { conceptEmbedder, withServed } from "../../wire.ts";
import { main } from "./retrieval-legs.ts";

const URL_DEFAULT = "http://127.0.0.1:8080";
const serve = <T>(fn: () => Promise<T>) => {
  const weaviate = createWeaviateStandIn();
  return withServed(URL_DEFAULT, (m, p, b) => weaviate.handle(m, p, b), fn).then((out) => ({ ...out, weaviate }));
};

test("vectors live in Weaviate, and the legs rank what the page says", async () => {
  const { result, weaviate } = await serve(() => main(conceptEmbedder, { url: URL_DEFAULT }));
  assert.equal(result.indexed, 3);
  const objects = [...weaviate.classes.get("OmegaMemoryVectors")!.values()];
  assert.equal(objects.length, 3);
  for (const object of objects) {
    assert.equal(object.id, weaviateObjectId(`concept-v1\u0000${String(object.properties.recordId)}`));
    assert.equal(object.properties.embedderId, "concept-v1");
    assert.deepEqual(JSON.parse(String(object.properties.exact)), object.vector, "the exact vector rides as text");
  }
  assert.equal(result.semantic[0]!.record.content, "Invoices above 50,000 USD need a second signature.");
  assert.equal(result.semantic[0]!.score.toFixed(2), "121.10");
  assert.deepEqual(result.multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
  assert.match(String(result.multiHop[1]!.reason), /1 hop away/);
});

test("each embedder keeps its own vectors, and delete removes them all", async () => {
  const other: MemoryEmbedder = { id: "other-v1", embed: () => [0, 0, 1, 0] };
  const { result, weaviate } = await serve(async () => {
    const first = await WeaviateMemoryStore.open({ weaviate: { url: URL_DEFAULT }, embedder: conceptEmbedder });
    const record = await first.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
    const query = { text: "who must sign the big bills", scopes: ["global" as const] };
    const before = await first.search(query);
    const indexed = [await first.indexVectors(), await first.indexVectors()];
    const second = await WeaviateMemoryStore.open({ weaviate: { url: URL_DEFAULT }, embedder: other });
    const secondIndexed = await second.indexVectors();
    const firstAgain = await first.indexVectors();
    return { record, before, indexed, secondIndexed, firstAgain, deleted: () => second.delete(record.id) };
  });
  assert.deepEqual(result.before, []);
  assert.deepEqual(result.indexed, [1, 0]);
  assert.equal(result.secondIndexed, 1);
  assert.equal(result.firstAgain, 0, "the first embedder's vector is still there");
  assert.equal(weaviate.classes.get("OmegaMemoryVectors")!.size, 2);
  await withServed(URL_DEFAULT, (m, p, b) => weaviate.handle(m, p, b), () => result.deleted());
  assert.equal(weaviate.classes.get("OmegaMemoryVectors")!.size, 0, "delete removes the vectors of every embedder");
});

test("embeddingWeight scales the semantic term; 0 removes it", async () => {
  const scores: Record<string, string | undefined> = {};
  for (const weight of [120, 30, 0]) {
    const { result } = await serve(async () => {
      const store = await WeaviateMemoryStore.open({ weaviate: { url: URL_DEFAULT }, embedder: conceptEmbedder, embeddingWeight: weight });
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
    const store = await WeaviateMemoryStore.open({
      weaviate: { url: URL_DEFAULT },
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
