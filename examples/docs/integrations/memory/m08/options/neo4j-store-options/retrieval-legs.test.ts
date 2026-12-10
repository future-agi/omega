// indexVectors() writes one vector node per record under the embedder's id, the semantic question
// finds the invoice rule from those stored vectors, BM25 adds its term, and embeddingWeight scales
// the semantic score. `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Neo4jMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../stand-ins-embedder.ts";
import { createCypherGraphStandIn, neo4jQueryApiFetch, withGlobalFetch } from "../../stand-ins-graph.ts";
import { main } from "./retrieval-legs.ts";

const INVOICE = "Invoices above 50,000 USD need a second signature.";

test("the legs rank from vectors stored in Neo4j", async () => {
  const server = neo4jQueryApiFetch();
  const { indexed, semantic, keyword } = await withGlobalFetch(server.fetch, () => main(conceptEmbedder()));

  assert.equal(indexed, 3);
  const graph = server.databases.get("neo4j")!;
  assert.deepEqual(graph.vectors.map((node) => node.space), ["concept-v1", "concept-v1", "concept-v1"]);
  assert.equal(semantic[0]!.record.content, INVOICE);
  assert.equal(semantic[0]!.score.toFixed(2), "121.10");
  assert.match(semantic[0]!.reason ?? "", /Semantic similarity 1\.00/);
  assert.equal(keyword[0]!.record.content, INVOICE);
  assert.match(keyword[0]!.reason ?? "", /BM25 rarity-weighted match on 2 terms \(invoic, signatur\)/);
});

test("before indexVectors() there is no stored vector to score, and a second call embeds nothing", async () => {
  const store = await Neo4jMemoryStore.open({ client: createCypherGraphStandIn(), embedder: conceptEmbedder() });
  await store.put({ scope: "global", content: INVOICE, tags: [], importance: 0.5 });
  const query = { text: "who must sign the big bills", scopes: ["global" as const] };
  assert.deepEqual(await store.search(query), [], "no stored vector, no semantic term");
  assert.equal(await store.indexVectors(), 1);
  assert.equal(await store.indexVectors(), 0);
  assert.equal((await store.search(query))[0]?.score.toFixed(2), "121.10");
});

test("embeddingWeight scales the semantic term; 0 removes it", async () => {
  const scores: Record<string, string | undefined> = {};
  for (const weight of [120, 30, 0]) {
    const store = await Neo4jMemoryStore.open({ client: createCypherGraphStandIn(), embedder: conceptEmbedder(), embeddingWeight: weight });
    await store.put({ scope: "global", content: INVOICE, tags: [], importance: 0.5 });
    await store.indexVectors();
    scores[String(weight)] = (await store.search({ text: "who must sign the big bills", scopes: ["global"] }))[0]?.score.toFixed(2);
  }
  assert.deepEqual(scores, { "120": "121.10", "30": "31.10", "0": undefined });
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async () => {
  let consulted = 0;
  let selected = 0;
  const store = await Neo4jMemoryStore.open({
    client: createCypherGraphStandIn(),
    vectorSource: { vectorSearch: () => { consulted += 1; return undefined; } },
    selector: { id: "pick-last", select: async (request) => { selected += 1; return { text: request.candidates[request.candidates.length - 1]!.id }; } }
  });
  await store.put({ scope: "global", content: INVOICE, tags: [], importance: 0.5 });
  await store.put({ scope: "global", content: "Small invoices need no second signature.", tags: [], importance: 0.5 });
  const hits = await store.search({ text: "invoices", scopes: ["global"], limit: 1, retrieval: { answerTimeSelection: true } });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.selection?.selector, "pick-last");
  assert.equal(hits[0]!.selection?.retrievedRank, 1, "the selector's pick, not the retrieval order");
  assert.equal(consulted, 0);
  assert.equal(selected, 1);
});
