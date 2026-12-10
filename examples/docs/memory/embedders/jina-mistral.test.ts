// The Jina and Mistral embedder pages' examples against the stand-in `fetch` in stand-in.ts: the URL, the auth
// scheme, the task each side of retrieval sends and the batching, with no key or network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as jina } from "./jina.ts";
import { main as mistral } from "./mistral.ts";

const EXPECTED_ORDER = ["Quarterly revenue was 2.3M USD, up 15%.", "Customer churn dropped to 4.2% in Q3."];

test("Jina: Bearer auth, retrieval.query then retrieval.passage, float embedding_type", async (t) => {
  t.mock.method(console, "log", () => {});
  const { embedderId, results, calls } = await jina();
  assert.equal(embedderId, "jina-embedder:jina-embeddings-v3@1024");
  assert.deepEqual(results.map((r) => r.record.content), EXPECTED_ORDER);
  assert.equal(calls[0]?.url, "https://api.jina.ai/v1/embeddings");
  assert.equal(calls[0]?.authorization?.split(" ")[0], "Bearer");
  assert.equal(calls[0]?.body.task, "retrieval.query");
  assert.equal(calls[1]?.body.task, "retrieval.passage");
  assert.equal(calls[1]?.body.embedding_type, "float");
  assert.equal((calls[1]?.body.input as string[]).length, 3);
});

test("Mistral: Bearer auth, one request per batch, float output_dtype, no side hint", async (t) => {
  t.mock.method(console, "log", () => {});
  const { embedderId, results, calls } = await mistral();
  assert.equal(embedderId, "mistral-embedder:mistral-embed@1024");
  assert.deepEqual(results.map((r) => r.record.content), EXPECTED_ORDER);
  assert.equal(calls[0]?.url, "https://api.mistral.ai/v1/embeddings");
  assert.equal(calls[0]?.authorization?.split(" ")[0], "Bearer");
  assert.equal(calls[0]?.body.output_dtype, "float");
  assert.equal(calls[0]?.body.input_type, undefined);
  assert.equal((calls[1]?.body.input as string[]).length, 3);
});
