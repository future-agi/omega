// indexVectors() writes one vector node per record under the embedder's id, the semantic question
// finds the invoice rule from those stored vectors, BM25 adds its term, and embeddingWeight scales
// the semantic score. `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FalkorDbMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../stand-ins-embedder.ts";
import { startFalkorStandIn } from "../../stand-ins-falkor.ts";
import { main } from "./retrieval-legs.ts";

const INVOICE = "Invoices above 50,000 USD need a second signature.";

test("the legs rank from vectors stored in FalkorDB", async (t) => {
  const server = await startFalkorStandIn();
  t.after(() => server.close());
  const { indexed, semantic, keyword } = await main(conceptEmbedder(), server.port);

  assert.equal(indexed, 3);
  const graph = server.graphs.get(0)!.get("omega_memory")!;
  const spaces = graph.vectors.map((node) => Buffer.from(node.space, "base64url").toString("utf8"));
  assert.deepEqual(spaces, ["concept-v1", "concept-v1", "concept-v1"]);
  assert.equal(semantic[0]!.record.content, INVOICE);
  assert.equal(semantic[0]!.score.toFixed(2), "121.10");
  assert.match(keyword[0]!.reason ?? "", /BM25 rarity-weighted match on 2 terms \(invoic, signatur\)/);
});

test("embeddingWeight scales the semantic term; 0 removes it", async (t) => {
  const scores: Record<string, string | undefined> = {};
  for (const weight of [120, 30, 0]) {
    const server = await startFalkorStandIn();
    t.after(() => server.close());
    const store = await FalkorDbMemoryStore.open({ redis: { port: server.port }, embedder: conceptEmbedder(), embeddingWeight: weight });
    await store.put({ scope: "global", content: INVOICE, tags: [], importance: 0.5 });
    await store.indexVectors();
    scores[String(weight)] = (await store.search({ text: "who must sign the big bills", scopes: ["global"] }))[0]?.score.toFixed(2);
    await store.close();
  }
  assert.deepEqual(scores, { "120": "121.10", "30": "31.10", "0": undefined });
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async (t) => {
  const server = await startFalkorStandIn();
  t.after(() => server.close());
  let consulted = 0;
  let selected = 0;
  const store = await FalkorDbMemoryStore.open({
    redis: { port: server.port },
    vectorSource: { vectorSearch: () => { consulted += 1; return undefined; } },
    selector: { id: "pick-last", select: async (request) => { selected += 1; return { text: request.candidates[request.candidates.length - 1]!.id }; } }
  });
  await store.put({ scope: "global", content: INVOICE, tags: [], importance: 0.5 });
  await store.put({ scope: "global", content: "Small invoices need no second signature.", tags: [], importance: 0.5 });
  const hits = await store.search({ text: "invoices", scopes: ["global"], limit: 1, retrieval: { answerTimeSelection: true } });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.selection?.selector, "pick-last");
  assert.equal(hits[0]!.selection?.retrievedRank, 1, "the selector's pick, not the retrieval order");
  await store.close();
  assert.equal(consulted, 0);
  assert.equal(selected, 1);
});
