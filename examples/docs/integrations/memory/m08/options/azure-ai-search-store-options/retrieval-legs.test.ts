// indexVectors() writes one vector document per record into the vectors index, the semantic
// question finds the invoice rule from those stored vectors, BM25 names its terms, the graph leg
// reaches the launch record, and embeddingWeight scales the semantic score. `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AzureAISearchMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../stand-ins-embedder.ts";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { azureSearchStandIn } from "../../stand-ins-saas.ts";
import { main } from "./retrieval-legs.ts";

const INVOICE = "Invoices above 50,000 USD need a second signature.";
const azureOptions = { endpoint: "https://my-service.search.windows.net", apiKey: "k" };

test("the legs rank from vectors stored in the service", async () => {
  const azure = azureSearchStandIn();
  const { indexed, semantic, keyword, multiHop } = await withGlobalFetch(azure.fetch, () => main(conceptEmbedder(), "k"));

  assert.equal(indexed, 4);
  const vectors = [...azure.service.documents("omega-memory-vectors").values()];
  assert.equal(vectors.length, 4);
  assert.ok(vectors.every((document) => typeof document.exact === "string"));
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
    const azure = azureSearchStandIn();
    scores[String(weight)] = await withGlobalFetch(azure.fetch, async () => {
      const store = await AzureAISearchMemoryStore.open({ azure: azureOptions, embedder: conceptEmbedder(), embeddingWeight: weight });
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
  const azure = azureSearchStandIn();
  await withGlobalFetch(azure.fetch, async () => {
    const store = await AzureAISearchMemoryStore.open({
      azure: azureOptions,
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
