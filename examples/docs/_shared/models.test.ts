/**
 * Every model id in models.ts is one the framework accepts, and MODEL_KEY_ENV names the variable
 * each route really reads its key from.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_VERTEX_EMBEDDING_MODEL,
  agent,
  createProviderFromModel,
  knownModelPrice,
  openAIEmbeddingDimensions,
  vertexEmbeddingDimensions
} from "@omega/core";
import { BEDROCK_MODELS, EMBEDDING_MODELS, MEASURED_MODELS, MODEL_IDS, MODEL_KEY_ENV, MODELS, routeEnv, type ModelVendor } from "./models.ts";
import { withReplay } from "./replay-fetch.ts";
import { replyExchange } from "./wire-builders.ts";

const PREFIXES = (Object.keys(MODELS) as ModelVendor[]).filter((vendor) => vendor !== "vertex");

test("every key of MODELS is the vendor prefix of its id", () => {
  for (const [vendor, id] of Object.entries(MODELS)) {
    assert.ok(id.startsWith(`${vendor}:`), `${vendor} -> ${id}`);
  }
  assert.equal(new Set(MODEL_IDS).size, MODEL_IDS.length, "no id is listed twice");
});

test("createProviderFromModel accepts every prefixed id", () => {
  for (const vendor of PREFIXES) {
    assert.equal(createProviderFromModel(MODELS[vendor], { env: routeEnv(vendor) }).id, MODELS[vendor]);
  }
  for (const id of Object.values(BEDROCK_MODELS)) {
    assert.equal(createProviderFromModel(id, { env: {} }).id, id);
  }
});

test("every embedding id is an embedder's default or one whose length createOpenAIEmbedder or vertexEmbeddingDimensions knows", () => {
  assert.equal(EMBEDDING_MODELS.vertex, DEFAULT_VERTEX_EMBEDDING_MODEL);
  for (const id of [EMBEDDING_MODELS.openai, EMBEDDING_MODELS.openaiLarge, EMBEDDING_MODELS.openaiAda, EMBEDDING_MODELS.lmstudio]) {
    assert.notEqual(openAIEmbeddingDimensions(id), undefined, id);
  }
  assert.equal(vertexEmbeddingDimensions(EMBEDDING_MODELS.vertex005), 768);
  assert.equal(vertexEmbeddingDimensions(EMBEDDING_MODELS.vertexGemini), 3072);
});

test("the Vertex AI id is one the built-in price table knows", () => {
  assert.notEqual(knownModelPrice(MODELS.vertex), undefined);
});

for (const vendor of PREFIXES) {
  test(`${MODELS[vendor]} reads its API key from ${MODEL_KEY_ENV[vendor]}`, async () => {
    const send = async (env: Record<string, string>) => {
      const request = {
        agent: agent({ name: "Echo", instructions: "Reply.", model: MODELS[vendor] }).spec,
        messages: [{ role: "user" as const, content: "hi" }],
        tools: [],
        modalities: ["text" as const]
      };
      // Build the provider inside the replay: a provider keeps the fetch it was built with.
      const { requests } = await withReplay({ exchanges: [replyExchange(MODELS[vendor], { text: "ok" })] }, () =>
        createProviderFromModel(MODELS[vendor], { env: { ...routeEnv(vendor), ...env } }).generate(request));
      const headers = requests[0]!.headers;
      return headers["authorization"] ?? headers["x-api-key"] ?? headers["api-key"] ?? "";
    };
    assert.equal(await send({ [MODEL_KEY_ENV[vendor]]: "placeholder-key" }), "<redacted>", "the key was sent");
    assert.equal(await send({ UNRELATED_API_KEY: "placeholder-key" }), "", "no other variable is read");
  });
}

test("a measured id with a routed prefix is one createProviderFromModel accepts (the CHANGELOG's routed boot)", () => {
  const routed = MEASURED_MODELS.filter((id) => id.startsWith("openrouter:"));
  assert.deepEqual(routed, ["openrouter:google/gemini-3.5-flash"]);
  for (const id of routed) assert.equal(createProviderFromModel(id, { env: routeEnv("openrouter") }).id, id);
});
