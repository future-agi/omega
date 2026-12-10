// "Embeddings" on integrations/models/azure-openai, against a stand-in for the embeddings endpoint
// (no key, no network): every request goes to the deployment's embeddings URL with the api-version
// query and the key in `api-key`, the store ranks by the returned vectors, and a failing endpoint
// degrades to lexical vectors and says so instead of failing the search.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AZURE_OPENAI_DEFAULT_API_VERSION, AZURE_OPENAI_DEFAULT_EMBEDDING_DIM } from "@omega/core";
import { main } from "./azure-openai-embedder.ts";

const URL_SENT = `https://my-resource.openai.azure.com/openai/deployments/my-embeddings/embeddings?api-version=${AZURE_OPENAI_DEFAULT_API_VERSION}`;
const TOPICS = [["revenue", "business", "performing"], ["churn", "customer", "business"], ["office"]];

interface Seen {
  readonly url: string;
  readonly apiKey: string | null;
  readonly input: readonly string[];
}

/** Answers each text with a vector that marks which topic words it contains, so the ranking is the stand-in's. */
function installEmbeddingsStandIn(options: { readonly fail?: boolean } = {}) {
  const seen: Seen[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { input: string[] };
    seen.push({ url: String(input), apiKey: new Headers(init?.headers).get("api-key"), input: body.input });
    if (options.fail === true) return new Response("{\"error\":{\"code\":\"429\",\"message\":\"Rate limit\"}}", { status: 429 });
    const data = body.input.map((text, index) => {
      const vector = new Array<number>(AZURE_OPENAI_DEFAULT_EMBEDDING_DIM).fill(0);
      TOPICS.forEach((words, slot) => {
        if (words.some((word) => text.toLowerCase().includes(word))) vector[slot] = 1;
      });
      return { object: "embedding", index, embedding: vector };
    });
    return Response.json({ object: "list", data, usage: { prompt_tokens: 12, total_tokens: 12 } });
  }) as typeof fetch;
  return { seen, restore: () => void (globalThis.fetch = previous) };
}

test("createAzureOpenAIEmbedder: the deployment's embeddings URL, the key as api-key, ranked by the vectors", async (t) => {
  t.mock.method(console, "log", () => {});
  const standIn = installEmbeddingsStandIn();
  t.after(standIn.restore);
  const { embedderId, results } = await main("placeholder-key");
  assert.equal(embedderId, `azure-openai-embedder:my-embeddings@${AZURE_OPENAI_DEFAULT_EMBEDDING_DIM}`);
  assert.deepEqual(results.map((result) => result.record.content), [
    "Quarterly revenue was 2.3M USD, up 15%.",
    "Customer churn dropped to 4.2% in Q3."
  ]);
  assert.ok(standIn.seen.length > 0);
  for (const request of standIn.seen) {
    assert.equal(request.url, URL_SENT);
    assert.equal(request.apiKey, "placeholder-key");
  }
  const texts = standIn.seen.flatMap((request) => request.input);
  assert.ok(texts.includes("How is the business performing?"), "the query is embedded");
  assert.ok(texts.includes("The office moves to a new floor in May."), "the records are embedded");
});

test("createAzureOpenAIEmbedder: a failing endpoint falls back to lexical vectors and reports it", async (t) => {
  t.mock.method(console, "log", () => {});
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => warnings.push(message));
  const standIn = installEmbeddingsStandIn({ fail: true });
  t.after(standIn.restore);
  const { results } = await main("placeholder-key");
  assert.ok(results.length > 0, "the search still answers");
  assert.ok(warnings.length > 0);
  assert.match(warnings[0]!, /Azure embeddings failed, using lexical vectors: azure embed failed: 429/);
});
