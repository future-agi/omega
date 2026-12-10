// With an embedder, `indexVectors()` writes one vector per record into `omega_memory_vectors`, and
// the semantic question finds the invoice rule. A second embedder's `indexVectors()` replaces the
// first one's rows, because a vector row is keyed by the record id alone. `embeddingWeight` scales
// the semantic term, and `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { UpstashVectorMemoryStore, type MemoryEmbedder } from "@omega/memory";
import { createFakeUpstashVectorIndex } from "../../../../../../../packages/memory/src/backends/memory-upstash-vector-fake.ts";
import { conceptEmbedder, withServed } from "../../wire.ts";
import { main } from "./retrieval-legs.ts";

const INDEX_URL = "https://omega-docs-12345-us1-vector.upstash.io";

test("vectors live in the index, and the legs rank what the page says", async () => {
  const index = createFakeUpstashVectorIndex({ dimension: 4 });
  const { result } = await withServed(INDEX_URL, (method, path, body) => index.client.request(method, path, body), () =>
    main(conceptEmbedder, { url: INDEX_URL, token: "docs-example-token" })
  );
  assert.equal(result.indexed, 3);
  const rows = [...index.namespace("omega_memory_vectors").values()];
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.metadata?.embedder_id, "concept-v1");
    assert.equal(typeof row.metadata?.exact, "string", "the exact vector rides as JSON text");
  }
  assert.equal(result.semantic[0]!.record.content, "Invoices above 50,000 USD need a second signature.");
  assert.equal(result.semantic[0]!.score.toFixed(2), "121.10");
  assert.deepEqual(result.multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
  assert.match(String(result.multiHop[1]!.reason), /1 hop away/);
});

test("one embedder's vectors at a time: a second embedder replaces the rows", async () => {
  const index = createFakeUpstashVectorIndex({ dimension: 4 });
  const other: MemoryEmbedder = { id: "other-v1", embed: () => [0, 0, 1, 0] };
  const first = await UpstashVectorMemoryStore.open({ client: index.client, embedder: conceptEmbedder });
  await first.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
  assert.equal(await first.indexVectors(), 1);
  const second = await UpstashVectorMemoryStore.open({ client: index.client, embedder: other });
  assert.equal(await second.indexVectors(), 1);
  const rows = [...index.namespace("omega_memory_vectors").values()];
  assert.deepEqual(rows.map((row) => row.metadata?.embedder_id), ["other-v1"]);
  assert.equal(await first.indexVectors(), 1, "the first embedder has to embed again");
});

test("before indexVectors() the embedding leg has no vector to read", async () => {
  const store = await UpstashVectorMemoryStore.open({ client: createFakeUpstashVectorIndex({ dimension: 4 }).client, embedder: conceptEmbedder });
  await store.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
  const query = { text: "who must sign the big bills", scopes: ["global" as const] };
  assert.deepEqual(await store.search(query), []);
  assert.equal(await store.indexVectors(), 1);
  assert.equal(await store.indexVectors(), 0);
  assert.equal((await store.search(query))[0]!.score.toFixed(2), "121.10");
});

test("embeddingWeight scales the semantic term; 0 removes it", async () => {
  const scores: Record<string, string | undefined> = {};
  for (const weight of [120, 30, 0]) {
    const store = await UpstashVectorMemoryStore.open({ client: createFakeUpstashVectorIndex({ dimension: 4 }).client, embedder: conceptEmbedder, embeddingWeight: weight });
    await store.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
    await store.indexVectors();
    scores[String(weight)] = (await store.search({ text: "who must sign the big bills", scopes: ["global"] }))[0]?.score.toFixed(2);
  }
  assert.deepEqual(scores, { "120": "121.10", "30": "31.10", "0": undefined });
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async () => {
  let consulted = 0;
  let selected = 0;
  const store = await UpstashVectorMemoryStore.open({
    client: createFakeUpstashVectorIndex({ dimension: 4 }).client,
    vectorSource: { vectorSearch: () => { consulted += 1; return undefined; } },
    selector: { id: "pick-last", select: async (request) => { selected += 1; return { text: request.candidates[request.candidates.length - 1]!.id }; } }
  });
  await store.put({ scope: "global", content: "Invoices need a signature.", tags: [], importance: 0.5 });
  await store.put({ scope: "global", content: "Small invoices need no second signature.", tags: [], importance: 0.5 });
  const hits = await store.search({ text: "invoices", scopes: ["global"], limit: 1, retrieval: { answerTimeSelection: true } });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.selection?.selector, "pick-last");
  assert.equal(hits[0]!.selection?.retrievedRank, 1, "the selector's pick, not the retrieval order");
  assert.equal(consulted, 0);
  assert.equal(selected, 1);
});
