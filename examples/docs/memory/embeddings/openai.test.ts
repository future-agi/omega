// The OpenAI-compatible example against a stand-in for Ollama on 127.0.0.1: keyless requests to
// /v1/embeddings naming nomic-embed-text, one batch per side of the retrieval, and a ranking
// computed from the returned vectors. A failing server degrades to lexical vectors, and says why.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOpenAIEmbedder } from "@omega/core";
import { main } from "./openai.ts";
import { startEmbeddingsStandIn } from "./embeddings-stand-in.ts";

test("createOpenAIEmbedder embeds on a local OpenAI-compatible server with no key", async (t) => {
  t.mock.method(console, "log", () => {});
  const server = await startEmbeddingsStandIn(768);
  try {
    const { embedderId, results } = await main(`${server.url}/v1`);
    assert.equal(embedderId, "openai-embedder:nomic-embed-text@768");
    assert.deepEqual(results.map((result) => result.record.content), [
      "Quarterly revenue was 2.3M USD, up 15%.",
      "Customer churn dropped to 4.2% in Q3."
    ]);
    assert.ok(server.requests.every((request) => request.path === "/v1/embeddings"));
    assert.ok(server.requests.every((request) => request.authorization === undefined), "no key, no authorization header");
    assert.ok(server.requests.every((request) => request.body.model === "nomic-embed-text" && request.body.dimensions === undefined));
    const sizes = server.requests.map((request) => request.body.input.length).sort();
    assert.deepEqual(sizes, [1, 3], "the three records in one request, the question in another");
  } finally {
    await server.close();
  }
});

test("a failed request falls back to lexical vectors and reports why, without failing the search", async () => {
  const reasons: string[] = [];
  const embedder = createOpenAIEmbedder({
    baseUrl: "http://127.0.0.1:9/v1",
    model: "nomic-embed-text",
    onFallback: (reason) => reasons.push(reason)
  });
  const [embedded] = await embedder.embedMany!(["Quarterly revenue"], "document");
  assert.equal(embedded?.degraded, true);
  assert.equal(embedded?.vector.length, 768);
  assert.equal(reasons.length, 1);
});
