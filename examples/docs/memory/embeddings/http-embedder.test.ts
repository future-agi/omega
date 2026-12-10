// The OpenAI-compatible embedder against an injected endpoint: the request shape, batches of at most
// `maxBatch`, vectors put back in input order although the endpoint answers out of order, and
// degraded zero vectors that the store refuses to cache when the endpoint fails.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/memory";
import { createHttpEmbedder, main } from "./http-embedder.ts";

const TOPICS = [["invoices", "bills", "sign", "signature"], ["espresso"], ["expense"]];
const vectorFor = (text: string) =>
  TOPICS.map((words) => (words.some((word) => text.toLowerCase().includes(word)) ? 1 : 0));

function endpoint() {
  const requests: { url: string; authorization: string | null; body: { model: string; input: string[] } }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; input: string[] };
    requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization"), body });
    const data = body.input.map((text, index) => ({ index, embedding: vectorFor(text) })).reverse();
    return Response.json({ data });
  };
  return { requests, fetchImpl };
}

test("sends batched requests and restores input order", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests, fetchImpl } = endpoint();
  t.after(() => delete process.env.EMBEDDINGS_API_KEY);
  process.env.EMBEDDINGS_API_KEY = "test-key";
  const { id, results } = await main(fetchImpl);
  assert.equal(id, "http-embedder:my-embedding-model:3");
  assert.equal(results[0]!.record.content, "Invoices above 50,000 USD need a second signature.");
  assert.ok(results[0]!.score > 120);
  assert.ok(requests.every((r) => r.url === "https://embeddings.example.com/v1/embeddings"));
  assert.ok(requests.every((r) => r.body.model === "my-embedding-model" && r.authorization === "Bearer test-key"));
  const sizes = requests.map((r) => r.body.input.length).sort();
  assert.deepEqual(sizes, [1, 1, 2]); // the query, then 3 records in batches of 2 and 1
});

test("marks every vector of a failed request as degraded, and the store does not cache it", async () => {
  const failing: typeof fetch = async () => new Response("unavailable", { status: 503 });
  const embedder = createHttpEmbedder({ baseUrl: "https://embeddings.example.com/v1", model: "my-embedding-model",
    apiKey: "key", dimensions: 3, fetch: failing });
  const embedded = await embedder.embedMany!(["a", "b"], "document");
  assert.deepEqual(embedded, [{ vector: [0, 0, 0], degraded: true }, { vector: [0, 0, 0], degraded: true }]);
  const store = new InMemoryMemoryStore({ embedder });
  await store.put({ scope: "global", tags: [], importance: 0.5, content: "Refunds need a manager." });
  assert.equal(await store.refreshRetrievalIndex(), 0);
});
