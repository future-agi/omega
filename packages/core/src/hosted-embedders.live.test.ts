import { describe, expect, it } from "vitest";

import { createAzureOpenAIEmbedder } from "./azure-openai-embedder.js";
import { createBedrockEmbedder } from "./bedrock-embedder.js";
import { createCohereEmbedder } from "./cohere-embedder.js";
import { createGeminiEmbedder } from "./gemini-embedder.js";
import { createCloudflareEmbedder } from "./cloudflare-embedder.js";
import { createNomicEmbedder } from "./nomic-embedder.js";
import { createOpenAIEmbedder } from "./openai-embedder.js";
import { createVoyageEmbedder } from "./voyage-embedder.js";
import { createWatsonxEmbedder } from "./watsonx-embedder.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

/**
 * KEY-GATED live smoke for the hosted embedders: one real embedding call each, which must come back
 * as a real vector of the embedder's length (not a degraded fallback), and rank a related record
 * above an unrelated one. It runs only with OMEGA_LIVE_HOSTED_EMBEDDINGS=1, so a key in a developer's
 * shell never bills by surprise; then each block runs when its credentials are set, and BILLS that
 * account (a few tokens). Never in CI. The local embedders' live test is
 * openai-compatible-local.live.test.ts.
 *
 *   OPENAI_API_KEY=...                                    OpenAI text-embedding-3-small
 *   GEMINI_API_KEY=... (or GOOGLE_API_KEY)                Gemini gemini-embedding-001
 *   COHERE_API_KEY=...                                    Cohere embed-v4.0
 *   AZURE_OPENAI_API_KEY, AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_EMBEDDING_DEPLOYMENT
 *   OMEGA_LIVE_BEDROCK_EMBEDDINGS=1 with AWS credentials and AWS_REGION   Titan v2
 *   OMEGA_LIVE_BEDROCK_EMBEDDINGS=1 and OMEGA_LIVE_BEDROCK_COHERE_EMBEDDINGS=1   Cohere Embed v3 on Bedrock
 *   VOYAGE_API_KEY=...                                    Voyage voyage-3.5
 *   NOMIC_API_KEY=...                                     Nomic nomic-embed-text-v1.5
 *   WATSONX_AI_APIKEY, WATSONX_AI_PROJECT_ID (WATSONX_AI_URL for another region)   watsonx ibm/granite-embedding-278m-multilingual@768
 *   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID           Cloudflare Workers AI bge-base-en-v1.5
 *   FIREWORKS_API_KEY=...                                 Fireworks nomic-ai/nomic-embed-text-v1.5 (OpenAI-compatible route)
 *
 *   OMEGA_LIVE_HOSTED_EMBEDDINGS=1 pnpm --filter @omega/core exec vitest run src/hosted-embedders.live.test.ts
 */

const env = process.env;
const OPTED_IN = env.OMEGA_LIVE_HOSTED_EMBEDDINGS === "1";
const RELATED = "Quarterly revenue was 2.3M USD, up 15%.";
const UNRELATED = "The office moves to a new floor in May.";
const QUERY = "How is the business performing financially?";
const TIMEOUT = 60_000;

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i += 1) { dot += a[i]! * b[i]!; na += a[i]! ** 2; nb += b[i]! ** 2; }
  return dot / Math.sqrt(na * nb);
}

async function smoke(build: (onFallback: (reason: string) => void) => BatchMemoryEmbedder): Promise<void> {
  const reasons: string[] = [];
  const embedder = build((reason) => reasons.push(reason));
  const records = await embedder.embedMany!([RELATED, UNRELATED], "document");
  expect(reasons).toEqual([]);
  expect(records.map((record) => record.degraded === true)).toEqual([false, false]);
  expect(records.map((record) => record.vector.length)).toEqual([embedder.dimensions, embedder.dimensions]);
  const query = await embedder.embed(QUERY, "query");
  expect(cosine(query, records[0]!.vector)).toBeGreaterThan(cosine(query, records[1]!.vector));
}

const blocks: Array<[string, boolean, (onFallback: (reason: string) => void) => BatchMemoryEmbedder]> = [
  ["OpenAI", Boolean(env.OPENAI_API_KEY), (onFallback) => createOpenAIEmbedder({ apiKey: env.OPENAI_API_KEY!, onFallback })],
  ["Gemini API", Boolean(env.GEMINI_API_KEY || env.GOOGLE_API_KEY), (onFallback) => createGeminiEmbedder({ onFallback })],
  ["Cohere", Boolean(env.COHERE_API_KEY), (onFallback) => createCohereEmbedder({ apiKey: env.COHERE_API_KEY!, onFallback })],
  [
    "Azure OpenAI",
    Boolean(env.AZURE_OPENAI_API_KEY && env.AZURE_OPENAI_ENDPOINT && env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT),
    (onFallback) => createAzureOpenAIEmbedder({
      endpoint: env.AZURE_OPENAI_ENDPOINT!,
      deployment: env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT!,
      apiKey: env.AZURE_OPENAI_API_KEY!,
      onFallback
    })
  ],
  ["Amazon Bedrock", env.OMEGA_LIVE_BEDROCK_EMBEDDINGS === "1", (onFallback) => createBedrockEmbedder({ onFallback })],
  [
    "Amazon Bedrock (Cohere Embed v3)",
    env.OMEGA_LIVE_BEDROCK_EMBEDDINGS === "1" && env.OMEGA_LIVE_BEDROCK_COHERE_EMBEDDINGS === "1",
    (onFallback) => createBedrockEmbedder({ model: "cohere.embed-english-v3", onFallback })
  ],
  ["Voyage AI", Boolean(env.VOYAGE_API_KEY), (onFallback) => createVoyageEmbedder({ apiKey: env.VOYAGE_API_KEY!, onFallback })],
  ["Nomic", Boolean(env.NOMIC_API_KEY), (onFallback) => createNomicEmbedder({ apiKey: env.NOMIC_API_KEY!, onFallback })],
  [
    "watsonx.ai",
    Boolean(env.WATSONX_AI_APIKEY && env.WATSONX_AI_PROJECT_ID),
    (onFallback) =>
      createWatsonxEmbedder({
        apiKey: env.WATSONX_AI_APIKEY!,
        projectId: env.WATSONX_AI_PROJECT_ID!,
        ...(env.WATSONX_AI_URL ? { baseUrl: env.WATSONX_AI_URL } : {}),
        onFallback
      })
  ],
  [
    "Cloudflare Workers AI",
    Boolean(env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID),
    (onFallback) => createCloudflareEmbedder({ apiToken: env.CLOUDFLARE_API_TOKEN!, accountId: env.CLOUDFLARE_ACCOUNT_ID!, onFallback })
  ],
  [
    // Fireworks serves embeddings on its OpenAI-compatible route; it rejects a `dimensions` field for this model.
    "Fireworks",
    Boolean(env.FIREWORKS_API_KEY),
    (onFallback) =>
      createOpenAIEmbedder({
        apiKey: env.FIREWORKS_API_KEY!,
        baseUrl: "https://api.fireworks.ai/inference/v1",
        model: "nomic-ai/nomic-embed-text-v1.5",
        dimensions: 768,
        sendDimensions: false,
        onFallback
      })
  ]
];

for (const [name, hasCredentials, build] of blocks) {
  const live = OPTED_IN && hasCredentials;
  if (!live) {
    console.warn(
      `[hosted-embedders.live] ${name}: SKIPPED, ${OPTED_IN ? "its credentials are not set" : "OMEGA_LIVE_HOSTED_EMBEDDINGS=1 is not set"} (see this file's header).`
    );
  }
  describe.skipIf(!live)(`${name} embedder against the real service`, () => {
    it("returns real vectors of its length that rank by meaning", { timeout: TIMEOUT }, async () => {
      await smoke(build);
    });
  });
}
