// With an embedder, indexVectors() writes one vector per record into the embedder's space, and the
// semantic question finds the invoice rule it shares no content word with. The graph leg reaches the
// schedule record through the reconciliation it shares with Marisol. `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SqliteVectorMemoryStore, type MemoryEmbedder } from "@omega/memory";
import { main } from "./retrieval-legs.ts";

const CONCEPTS = [
  ["invoice", "invoices", "bill", "bills"],
  ["sign", "signature", "signs"],
  ["big", "large", "above"]
];
const concept: MemoryEmbedder = {
  id: "concept-v1",
  embed(text) {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return CONCEPTS.map((synonyms) => words.filter((word) => synonyms.includes(word)).length);
  }
};

function tempFile(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-sqlite-legs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "omega-memory.db");
}

test("the legs rank what the page says, from vectors stored in SQLite", async (t) => {
  const file = tempFile(t);
  const { indexed, semantic, multiHop } = await main(concept, file);

  assert.equal(indexed, 3);
  const vectors = new DatabaseSync(file).prepare("SELECT space, COUNT(*) AS n FROM omega_memory_vectors GROUP BY space").all();
  assert.deepEqual(vectors.map((row) => ({ ...row })), [{ space: "concept-v1", n: 3 }]);

  assert.equal(semantic[0]!.record.content, "Invoices above 50,000 USD need a second signature.");
  assert.equal(semantic[0]!.score.toFixed(2), "121.10");
  assert.match(semantic[0]?.reason ?? "", /Semantic similarity 1\.00/);

  assert.deepEqual(multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
  assert.match(multiHop[1]?.reason ?? "", /1 hop away/);
});

test("before indexVectors() the embedding leg has no vector to read", async (t) => {
  const store = await SqliteVectorMemoryStore.open(tempFile(t), { embedder: concept });
  await store.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
  const query = { text: "who must sign the big bills", scopes: ["global" as const] };
  assert.deepEqual(await store.search(query), []);
  assert.equal(await store.indexVectors(), 1);
  assert.equal(await store.indexVectors(), 0, "a second call embeds nothing new");
  assert.equal((await store.search(query))[0]!.score.toFixed(2), "121.10");
  await store.close();
});

test("embeddingWeight scales the semantic term; 0 removes it", async (t) => {
  const file = tempFile(t);
  const scores: Record<string, string | undefined> = {};
  for (const weight of [120, 30, 0]) {
    const store = await SqliteVectorMemoryStore.open(file, { embedder: concept, embeddingWeight: weight, tablePrefix: `w${weight}` });
    await store.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
    await store.indexVectors();
    scores[String(weight)] = (await store.search({ text: "who must sign the big bills", scopes: ["global"] }))[0]?.score.toFixed(2);
    await store.close();
  }
  assert.deepEqual(scores, { "120": "121.10", "30": "31.10", "0": undefined });
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async (t) => {
  let consulted = 0;
  let selected = 0;
  const store = await SqliteVectorMemoryStore.open(tempFile(t), {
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
  await store.close();
});
