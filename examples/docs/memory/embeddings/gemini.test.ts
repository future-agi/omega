// The Gemini API-key embedder against a stand-in on 127.0.0.1 at the path the Gemini API's
// OpenAI-compatible endpoint uses: the key from GEMINI_API_KEY (or GOOGLE_API_KEY) as a bearer token,
// gemini-embedding-001, one request per side of the retrieval, and a ranking from the returned
// vectors. The keys are test strings, set for the test and restored after it. The last test holds the
// env reference and the Gemini page to when the CLI's recall picks Gemini: under OMEGA_SEMANTIC_RECALL=1,
// either key alone does, last in the provider order, as memory-embedder-selection.test.ts asserts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { main } from "./gemini.ts";
import { startEmbeddingsStandIn } from "./embeddings-stand-in.ts";

const KEY_VARIABLES = ["GEMINI_API_KEY", "GOOGLE_API_KEY"] as const;

/** Sets the two key variables for one test (`undefined` unsets one) and restores them after it. */
function withKeys(t: TestContext, keys: Partial<Record<(typeof KEY_VARIABLES)[number], string>>): void {
  const saved = KEY_VARIABLES.map((name) => [name, process.env[name]] as const);
  for (const name of KEY_VARIABLES) {
    if (keys[name] === undefined) delete process.env[name];
    else process.env[name] = keys[name];
  }
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

test("createGeminiEmbedder embeds with gemini-embedding-001 and only GEMINI_API_KEY", async (t) => {
  t.mock.method(console, "log", () => {});
  withKeys(t, { GEMINI_API_KEY: "test-gemini-key" });
  const server = await startEmbeddingsStandIn(3072, "/v1beta/openai/embeddings");
  try {
    const { embedderId, results } = await main(`${server.url}/v1beta/openai`);
    assert.equal(embedderId, "gemini-embedder:gemini-embedding-001@3072");
    assert.deepEqual(results.map((result) => result.record.content), [
      "Quarterly revenue was 2.3M USD, up 15%.",
      "Customer churn dropped to 4.2% in Q3."
    ]);
    assert.ok(server.requests.length > 0);
    assert.ok(server.requests.every((request) => request.path === "/v1beta/openai/embeddings"));
    assert.ok(server.requests.every((request) => request.authorization === "Bearer test-gemini-key"));
    assert.ok(server.requests.every((request) => request.body.model === "gemini-embedding-001" && request.body.dimensions === undefined));
    const sizes = server.requests.map((request) => request.body.input.length).sort();
    assert.deepEqual(sizes, [1, 3], "the three records in one request, the question in another");
  } finally {
    await server.close();
  }
});

test("GOOGLE_API_KEY is used when GEMINI_API_KEY is unset", async (t) => {
  t.mock.method(console, "log", () => {});
  withKeys(t, { GOOGLE_API_KEY: "test-google-key" });
  const server = await startEmbeddingsStandIn(3072, "/v1beta/openai/embeddings");
  try {
    await main(`${server.url}/v1beta/openai`);
    assert.ok(server.requests.every((request) => request.authorization === "Bearer test-google-key"));
  } finally {
    await server.close();
  }
});

test("with neither key set, the embedder is not built and nothing is sent", async (t) => {
  withKeys(t, {});
  const server = await startEmbeddingsStandIn(3072, "/v1beta/openai/embeddings");
  try {
    await assert.rejects(main(`${server.url}/v1beta/openai`), /no API key; pass apiKey, or set GEMINI_API_KEY or GOOGLE_API_KEY/);
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});

test("the env reference and the Gemini page say either key alone picks Gemini for the CLI's recall", () => {
  const repo = resolve(import.meta.dirname, "../../../..");
  const lines = (path: string) => readFileSync(join(repo, path), "utf8").split("\n");
  const env = lines("docs/public-docs/reference/env.md");
  for (const name of KEY_VARIABLES) {
    const row = env.find((line) => line.startsWith(`| \`${name}\` |`)) ?? "";
    assert.match(row, /OMEGA_SEMANTIC_RECALL=1/, `${name}: the opt-in, not only OMEGA_EMBEDDER=gemini, sends memory text to Gemini`);
    assert.match(row, /no provider earlier in the order is configured/, `${name}: alone, it picks Gemini, last in the order`);
  }
  const embeddings = lines("docs/public-docs/integrations/models/google-gemini.md").find((line) => line.startsWith("- **Embeddings:**")) ?? "";
  assert.match(embeddings, /no provider earlier in the order is configured/, "AWS keys or an Azure key without a deployment do not stop Gemini");
});
