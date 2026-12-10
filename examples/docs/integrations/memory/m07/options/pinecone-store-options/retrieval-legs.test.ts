// With an embedder, `indexVectors()` writes one vector per record into `omega_memory_vectors`, keyed
// by the embedder's space, and the semantic question finds the invoice rule it shares no content
// word with. The graph leg reaches the schedule record through Marisol's. `embeddingWeight` scales
// the semantic term, and `vectorSource` is never consulted by this
// store, and `selector` picks the results of a search that sets `retrieval.answerTimeSelection`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { PineconeMemoryStore } from "@omega/memory";
import { createFakePineconeTransport } from "../../../../../../../packages/memory/src/backends/memory-pinecone-fake.ts";
import { conceptEmbedder, withServed } from "../../wire.ts";
import { main } from "./retrieval-legs.ts";

const HOST = "https://omega-docs-abc123.svc.aped-4627-b74a.pinecone.io";
const pinecone = { host: HOST, apiKey: "docs-example-key" };

test("vectors live in the index, and the legs rank what the page says", async () => {
  const fake = createFakePineconeTransport({ dimension: 4 });
  const { result, calls } = await withServed(HOST, (method, path, body) => fake.request(method, path, body), () =>
    main(conceptEmbedder, pinecone)
  );
  assert.equal(result.indexed, 3);
  const space = createHash("sha256").update("concept-v1").digest("hex").slice(0, 16);
  const vectorUpserts = calls
    .filter((call) => call.path === "/vectors/upsert")
    .map((call) => call.body as { namespace: string; vectors: { id: string; metadata: Record<string, unknown> }[] })
    .filter((body) => body.namespace === "omega_memory_vectors");
  const vectors = vectorUpserts.flatMap((body) => body.vectors);
  assert.equal(vectors.length, 3);
  for (const vector of vectors) {
    assert.ok(vector.id.startsWith(`${space}:`), vector.id);
    assert.equal(vector.metadata.embedder_id, "concept-v1");
    assert.equal(typeof vector.metadata.exact, "string", "the exact vector rides as JSON text");
  }

  assert.equal(result.semantic[0]!.record.content, "Invoices above 50,000 USD need a second signature.");
  assert.equal(result.semantic[0]!.score.toFixed(2), "121.10");
  assert.match(String(result.semantic[0]!.reason), /Semantic similarity 1\.00/);
  assert.deepEqual(result.multiHop.slice(0, 2).map((hit) => hit.record.content), [
    "Marisol owns the quarterly ledger reconciliation.",
    "The quarterly ledger reconciliation moved to the second week of March."
  ]);
  assert.match(String(result.multiHop[1]!.reason), /1 hop away/);
});

test("before indexVectors() the embedding leg has no vector to read", async () => {
  const fake = createFakePineconeTransport({ dimension: 4 });
  const store = await PineconeMemoryStore.open({ client: fake, embedder: conceptEmbedder });
  await store.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
  const query = { text: "who must sign the big bills", scopes: ["global" as const] };
  assert.deepEqual(await store.search(query), []);
  assert.equal(await store.indexVectors(), 1);
  assert.equal(await store.indexVectors(), 0, "a second call embeds nothing new");
  assert.equal((await store.search(query))[0]!.score.toFixed(2), "121.10");
});

test("embeddingWeight scales the semantic term; 0 removes it", async () => {
  const scores: Record<string, string | undefined> = {};
  for (const weight of [120, 30, 0]) {
    const store = await PineconeMemoryStore.open({
      client: createFakePineconeTransport({ dimension: 4 }),
      embedder: conceptEmbedder,
      embeddingWeight: weight
    });
    await store.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
    await store.indexVectors();
    scores[String(weight)] = (await store.search({ text: "who must sign the big bills", scopes: ["global"] }))[0]?.score.toFixed(2);
  }
  assert.deepEqual(scores, { "120": "121.10", "30": "31.10", "0": undefined });
});

test("vectorSource is never consulted; the selector picks what a selecting search returns", async () => {
  let consulted = 0;
  let selected = 0;
  const store = await PineconeMemoryStore.open({
    client: createFakePineconeTransport({ dimension: 4 }),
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
