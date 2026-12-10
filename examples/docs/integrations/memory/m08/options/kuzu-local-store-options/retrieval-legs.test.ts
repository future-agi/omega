// With an embedder, `indexVectors()` writes one `OmegaVector` row per record and embedder, and the
// semantic question finds the invoice rule from those stored vectors. A second embedder's rows sit
// beside the first one's, and `delete` removes both. A degraded vector is never stored. The graph
// leg reaches the schedule record. `lexical` adds the BM25 leg, which is off when omitted.
// `embeddingWeight` scales the semantic term, and `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KuzuLocalMemoryStore, kuzuLocalVectorKey, type MemoryEmbedder } from "@omega/memory";
import { conceptEmbedder } from "../../stand-ins-embedder.ts";
import { databases } from "../../stand-ins-kuzu-local.ts";
import { standInKuzu } from "../../stand-ins-optional-package.ts";
import { main } from "./retrieval-legs.ts";

standInKuzu();

const INVOICE = "Invoices above 50,000 USD need a second signature.";
const vectorRows = (path: string) => [...databases.get(path)!.get("OmegaVector")!.rows.values()];

test("vectors live in a Kuzu node table, and the legs rank what the page says", async () => {
  const result = await main(conceptEmbedder(), "./omega-kuzu-legs");
  assert.equal(result.indexed, 3);
  const rows = vectorRows("./omega-kuzu-legs");
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.k, kuzuLocalVectorKey("concept-v1", String(row.id)));
    assert.equal(row.space, "concept-v1");
    assert.equal(typeof row.exact, "string", "the exact vector rides as JSON text");
  }
  assert.equal(result.semantic[0]!.record.content, INVOICE);
  assert.equal(result.semantic[0]!.score.toFixed(2), "121.10");
  assert.deepEqual(result.multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
  assert.match(String(result.multiHop[1]!.reason), /1 hop away/);
});

test("each embedder keeps its own vectors, and delete removes them all", async () => {
  const path = "./omega-kuzu-spaces";
  const other: MemoryEmbedder = { id: "other-v1", embed: () => [0, 0, 1] };
  // No physical scrub over the in-memory stand-in (it has no files); packages/memory tests the rebuild.
  const first = await KuzuLocalMemoryStore.open(path, { embedder: conceptEmbedder(), scrubOnDelete: false });
  const record = await first.put({ scope: "global", content: INVOICE, tags: [], importance: 0.5 });
  assert.deepEqual(await first.search({ text: "who must sign the big bills", scopes: ["global"] }), [], "no vector before indexVectors()");
  assert.deepEqual([await first.indexVectors(), await first.indexVectors()], [1, 0]);
  const second = await KuzuLocalMemoryStore.open(path, { embedder: other, scrubOnDelete: false });
  assert.equal(await second.indexVectors(), 1);
  assert.equal(await first.indexVectors(), 0, "the first embedder's vector is still there");
  assert.deepEqual(vectorRows(path).map((row) => row.space).sort(), ["concept-v1", "other-v1"]);
  assert.equal(await second.delete(record.id), true);
  assert.equal(vectorRows(path).length, 0);
});

test("a vector the embedder marks as degraded is never stored", async () => {
  const path = "./omega-kuzu-degraded";
  const failing: MemoryEmbedder = {
    id: "flaky-v1",
    embed: () => [1, 0, 0],
    embedMany: async (texts) => texts.map(() => ({ vector: [1, 0, 0], degraded: true }))
  };
  const store = await KuzuLocalMemoryStore.open(path, { embedder: failing });
  await store.put({ scope: "global", content: INVOICE, tags: [], importance: 0.5 });
  assert.equal(await store.indexVectors(), 0);
  assert.equal(vectorRows(path).length, 0);
});

test("embeddingWeight scales the semantic term; 0 removes it", async () => {
  const scores: Record<string, string | undefined> = {};
  for (const weight of [120, 30, 0]) {
    const store = await KuzuLocalMemoryStore.open(`./omega-kuzu-weight-${weight}`, { embedder: conceptEmbedder(), embeddingWeight: weight });
    await store.put({ scope: "global", content: INVOICE, tags: [], importance: 0.5 });
    await store.indexVectors();
    scores[String(weight)] = (await store.search({ text: "who must sign the big bills", scopes: ["global"] }))[0]?.score.toFixed(2);
  }
  assert.deepEqual(scores, { "120": "121.10", "30": "31.10", "0": undefined });
});

test("lexical turns on the BM25 leg, which is off when omitted", async () => {
  const reasons: Record<string, string> = {};
  const cases = { on: { lexical: true }, off: { lexical: false }, omitted: {} };
  for (const [name, options] of Object.entries(cases)) {
    const store = await KuzuLocalMemoryStore.open(`./omega-kuzu-lexical-${name}`, options);
    for (const content of [INVOICE, "Invoices are archived after seven years."]) {
      await store.put({ scope: "global", content, tags: [], importance: 0.5 });
    }
    reasons[name] = (await store.search({ text: "invoices signature", scopes: ["global"] }))[0]?.reason ?? "";
    await store.close();
  }
  assert.match(reasons["on"]!, /BM25 rarity-weighted match on 2 terms \(invoic, signatur\)/);
  assert.doesNotMatch(reasons["off"]!, /BM25/);
  assert.doesNotMatch(reasons["omitted"]!, /BM25/);
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async () => {
  let consulted = 0;
  let selected = 0;
  const store = await KuzuLocalMemoryStore.open("./omega-kuzu-ignored", {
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
