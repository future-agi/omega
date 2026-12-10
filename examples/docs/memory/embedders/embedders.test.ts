// The four per-vendor embedder pages' examples against the stand-in `fetch` in stand-in.ts: the URL,
// the auth scheme, the query/document hint and the batching each embedder sends, with no key or network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as cloudflare } from "./cloudflare.ts";
import { main as nomic } from "./nomic.ts";
import { main as gemini } from "./gemini.ts";
import { main as vertex } from "./vertex.ts";
import { main as voyage } from "./voyage.ts";
import { main as watsonx } from "./watsonx.ts";
import { conceptVector } from "../embeddings/embeddings-stand-in.ts";
import { standInFetch } from "./stand-in.ts";

const EXPECTED_ORDER = ["Quarterly revenue was 2.3M USD, up 15%.", "Customer churn dropped to 4.2% in Q3."];

test("Voyage: Bearer auth, query then document, output_dimension", async (t) => {
  t.mock.method(console, "log", () => {});
  const { embedderId, results, calls } = await voyage();
  assert.equal(embedderId, "voyage-embedder:voyage-3.5@256");
  assert.deepEqual(results.map((r) => r.record.content), EXPECTED_ORDER);
  assert.equal(calls[0]?.url, "https://api.voyageai.com/v1/embeddings");
  assert.equal(calls[0]?.body.input_type, "query");
  assert.equal(calls[1]?.body.input_type, "document");
  assert.equal(calls[1]?.body.output_dimension, 256);
  assert.equal((calls[1]?.body.input as string[]).length, 3);
});

test("Nomic: Bearer auth, search_query then search_document, dimensionality", async (t) => {
  t.mock.method(console, "log", () => {});
  const { embedderId, results, calls } = await nomic();
  assert.equal(embedderId, "nomic-embedder:nomic-embed-text-v1.5@256");
  assert.deepEqual(results.map((r) => r.record.content), EXPECTED_ORDER);
  assert.equal(calls[0]?.url, "https://api-atlas.nomic.ai/v1/embedding/text");
  assert.equal(calls[0]?.body.task_type, "search_query");
  assert.equal(calls[1]?.body.task_type, "search_document");
  assert.equal(calls[1]?.body.dimensionality, 256);
});

test("watsonx: IAM token exchange first, then a Bearer embeddings call with the project", async (t) => {
  t.mock.method(console, "log", () => {});
  const { embedderId, results, calls } = await watsonx();
  assert.equal(embedderId, "watsonx-embedder:ibm/granite-embedding-278m-multilingual@768");
  assert.deepEqual(results.map((r) => r.record.content), EXPECTED_ORDER);
  assert.equal(calls[0]?.url, "https://iam.cloud.ibm.com/identity/token");
  assert.equal(calls[1]?.url, "https://us-south.ml.cloud.ibm.com/ml/v1/text/embeddings?version=2024-05-02");
  assert.equal(calls[1]?.authorization?.split(" ")[0], "Bearer");
  assert.equal(calls[1]?.body.project_id, "placeholder-project");
});

for (const [configured, expected] of [
  [" https://eu-de.ml.cloud.ibm.com/ ", "https://eu-de.ml.cloud.ibm.com"],
  ["   ", "https://us-south.ml.cloud.ibm.com"]
]) {
  test(`watsonx live configuration maps the regional URL (${expected}) without a network call`, async (t) => {
    t.mock.method(console, "log", () => {});
    const saved = { ...process.env };
    const fake = standInFetch((url, body) => url.endsWith("/identity/token")
      ? { access_token: "fixture-iam-token", expires_in: 3600 }
      : { results: (body.inputs as string[]).map((text) => ({ embedding: conceptVector(text, 768) })) });
    t.mock.method(globalThis, "fetch", fake.fetch);
    Object.assign(process.env, {
      WATSONX_AI_URL: configured,
      WATSONX_AI_APIKEY: "placeholder-key",
      WATSONX_AI_PROJECT_ID: "placeholder-project"
    });
    try {
      const { results } = await watsonx(true);
      assert.deepEqual(results.map((r) => r.record.content), EXPECTED_ORDER);
      const embeddings = fake.calls.filter((call) => !call.url.endsWith("/identity/token"));
      assert.ok(embeddings.length > 0);
      for (const call of embeddings) {
        assert.equal(call.url, `${expected}/ml/v1/text/embeddings?version=2024-05-02`);
      }
    } finally {
      for (const key of ["WATSONX_AI_URL", "WATSONX_AI_APIKEY", "WATSONX_AI_PROJECT_ID"]) {
        if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
      }
    }
  });
}

test("Cloudflare: the account id is in the URL, Bearer auth, the model is in the path", async (t) => {
  t.mock.method(console, "log", () => {});
  const { embedderId, results, calls } = await cloudflare();
  assert.equal(embedderId, "cloudflare-embedder:@cf/baai/bge-base-en-v1.5@768");
  assert.deepEqual(results.map((r) => r.record.content), EXPECTED_ORDER);
  assert.equal(
    calls[0]?.url,
    "https://api.cloudflare.com/client/v4/accounts/placeholder-account/ai/run/@cf/baai/bge-base-en-v1.5"
  );
  assert.equal(calls[0]?.authorization?.split(" ")[0], "Bearer");
});

test("Vertex: the regional predict URL and a Bearer token, task_type on the instances", async (t) => {
  t.mock.method(console, "log", () => {});
  const { embedderId, results, calls } = await vertex();
  assert.equal(embedderId, "vertex-embedder:text-embedding-004+task_type");
  assert.deepEqual(results.map((r) => r.record.content), EXPECTED_ORDER);
  assert.match(calls[0]?.url ?? "", /us-central1-aiplatform\.googleapis\.com\/v1\/projects\/placeholder-project\/.*text-embedding-004:predict$/);
  assert.equal(calls[0]?.authorization?.split(" ")[0], "Bearer");
});

test("Gemini: the OpenAI-compatible path with a Bearer key and the model", async (t) => {
  t.mock.method(console, "log", () => {});
  const { embedderId, results, calls } = await gemini();
  assert.equal(embedderId, "gemini-embedder:gemini-embedding-001@3072");
  assert.deepEqual(results.map((r) => r.record.content), EXPECTED_ORDER);
  assert.equal(calls[0]?.url, "https://generativelanguage.googleapis.com/v1beta/openai/embeddings");
  assert.equal(calls[0]?.body.model, "gemini-embedding-001");
});

test("keyless mode ignores the real environment and never prints a credential", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(String(line)));
  const keep = { ...process.env };
  Object.assign(process.env, { WATSONX_AI_APIKEY: "FAKE-SECRET-PROBE-123", WATSONX_AI_PROJECT_ID: "real-project", CLOUDFLARE_API_TOKEN: "FAKE-CF-TOKEN", CLOUDFLARE_ACCOUNT_ID: "real-account" });
  try {
    const w = await watsonx();
    const c = await cloudflare();
    assert.equal(w.calls[1]?.body.project_id, "placeholder-project");
    assert.ok(c.calls[0]?.url.includes("placeholder-account"));
    assert.ok(!lines.join("\n").includes("FAKE-"), "no credential in the printed output");
  } finally {
    for (const key of ["WATSONX_AI_APIKEY", "WATSONX_AI_PROJECT_ID", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
      if (keep[key] === undefined) delete process.env[key]; else process.env[key] = keep[key];
    }
  }
});
