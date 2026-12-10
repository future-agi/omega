// integrations/models/cohere, Embeddings: the example against a stand-in for Cohere's Embed API.
// The records go as search_document and the question as search_query, each side in one request,
// with the key as a bearer token, and the ranking follows the returned vectors.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cohereEmbedStandIn } from "../../../memory/embeddings/embeddings-stand-in.ts";
import { main } from "./cohere-embedder.ts";

test("createCohereEmbedder embeds records and the question with their own input_type", async (t) => {
  t.mock.method(console, "log", () => {});
  const standIn = cohereEmbedStandIn(1536);
  t.after(() => standIn.restore());
  const { embedderId, results } = await main("placeholder-key");
  assert.equal(embedderId, "cohere-embedder:embed-v4.0@1536");
  assert.deepEqual(results.map((result) => result.record.content), [
    "Quarterly revenue was 2.3M USD, up 15%.",
    "Customer churn dropped to 4.2% in Q3."
  ]);
  assert.ok(standIn.requests.every((request) => request.url === "https://api.cohere.com/v2/embed"));
  assert.ok(standIn.requests.every((request) => request.authorization === "Bearer placeholder-key"));
  assert.ok(standIn.requests.every((request) => request.body.model === "embed-v4.0" && request.body.embedding_types[0] === "float"));
  const sides = Object.fromEntries(standIn.requests.map((request) => [request.body.input_type, request.body.texts.length]));
  assert.deepEqual(sides, { search_document: 3, search_query: 1 });
});
