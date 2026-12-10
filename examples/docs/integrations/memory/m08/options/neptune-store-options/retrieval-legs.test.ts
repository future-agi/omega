// indexVectors() writes one vector node per record under the embedder's id, the semantic question
// finds the invoice rule from those stored vectors, BM25 names its terms, the graph leg reaches the
// launch record, and embeddingWeight scales the semantic score. `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NeptuneMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../stand-ins-embedder.ts";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { TEST_AWS, neptuneStandIn } from "../../stand-ins-saas.ts";
import { main } from "./retrieval-legs.ts";

const ENDPOINT = "https://my-cluster.cluster-abc123.us-east-1.neptune.amazonaws.com:8182";
const neptune = { endpoint: ENDPOINT, region: "us-east-1", credentials: TEST_AWS };
const INVOICE = "Invoices above 50,000 USD need a second signature.";

test("the legs rank from vectors stored in the cluster", async () => {
  const server = neptuneStandIn(ENDPOINT);
  const { indexed, semantic, keyword, multiHop } = await withGlobalFetch(server.fetch, () => main(conceptEmbedder(), neptune));

  assert.equal(indexed, 4);
  assert.deepEqual([...server.transport.vectors.values()].map((node) => node.embedderId), ["concept-v1", "concept-v1", "concept-v1", "concept-v1"]);
  assert.equal(semantic[0]!.record.content, INVOICE);
  assert.equal(semantic[0]!.score.toFixed(2), "121.10");
  assert.match(keyword[0]!.reason ?? "", /BM25 rarity-weighted match on 2 terms \(invoic, signatur\)/);
  assert.deepEqual(multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Priya Raman leads Project Atlas.",
    "Project Atlas ships to customers in October."
  ]);
  assert.match(multiHop[1]!.reason ?? "", /1 hop away via "project atlas"/);
});

test("embeddingWeight scales the semantic term; 0 removes it", async () => {
  const scores: Record<string, string | undefined> = {};
  for (const weight of [120, 30, 0]) {
    const server = neptuneStandIn(ENDPOINT);
    scores[String(weight)] = await withGlobalFetch(server.fetch, async () => {
      const store = await NeptuneMemoryStore.open({ neptune, embedder: conceptEmbedder(), embeddingWeight: weight });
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
  const server = neptuneStandIn(ENDPOINT);
  await withGlobalFetch(server.fetch, async () => {
    const store = await NeptuneMemoryStore.open({
      neptune,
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
