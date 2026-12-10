import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory";
import { createAzureOpenAIEmbedder } from "./azure-openai-embedder.js";
import { createBedrockEmbedder } from "./bedrock-embedder.js";
import { createCohereEmbedder } from "./cohere-embedder.js";
import { createGeminiEmbedder } from "./gemini-embedder.js";
import { createOpenAIEmbedder } from "./openai-embedder.js";
import { createServiceAccountTokenSource } from "./vertex-auth.js";
import { createVertexEmbedder, lexicalFallbackEmbed, type BatchMemoryEmbedder } from "./vertex-embedder.js";
import { resolveVertexCredentialsPath } from "./vertex-credentials.js";

/**
 * LIVE: the memory embedding leg on every vendor that has an embeddings endpoint. For each reachable vendor
 * it asserts what OMEGA does with the answer, not what the vendor says:
 *   1. a batch (with an empty text in the middle) comes back as real, non-degraded vectors of the embedder's
 *      declared length, the empty text costs no call and is the zero vector;
 *   2. an `InMemoryMemoryStore` built on the embedder recalls a record by MEANING (no word in common with the
 *      query), ahead of a record that shares more words with it;
 *   3. a bad credential degrades instead of throwing: `onFallback` runs once, the vectors are the lexical
 *      fallback marked `degraded`, and nothing real is cached for them.
 * Vendors without credentials here (Azure OpenAI) skip by name and are reported KEY-PENDING. Anthropic, xAI and Groq
 * have no embeddings endpoint; Together's only embedding model (BAAI/bge-base-en-v1.5) needs a dedicated endpoint
 * on this account (the API answers 400 "non-serverless model"), which is a vendor limit, so Together is not listed.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai,google,cohere,bedrock,vertex,ollama pnpm --filter @omega/core exec vitest run src/memory-embeddings.live.test.ts
 */
const env = process.env;
const optedIn = env.OMEGA_LIVE_MATRIX === "1";
const wanted = (env.OMEGA_LIVE_VENDORS ?? "").split(",").map((v) => v.trim()).filter(Boolean);
const selected = (name: string) => optedIn && (wanted.includes("all") || wanted.includes(name));

const OLLAMA = env.OMEGA_TEST_OLLAMA_URL ?? "http://127.0.0.1:11434";
async function ollamaHas(model: string): Promise<boolean> {
  try {
    const response = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(1500) });
    const body = (await response.json()) as { models?: { name: string }[] };
    return (body.models ?? []).some((m) => m.name === model || m.name === `${model}:latest`);
  } catch {
    return false;
  }
}
const ollamaReady = selected("ollama") && (await ollamaHas("all-minilm"));

function serviceAccount(): { client_email: string; private_key: string; project_id: string } | undefined {
  const path = resolveVertexCredentialsPath();
  if (path === undefined) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as { client_email: string; private_key: string; project_id: string };
  } catch {
    return undefined;
  }
}

interface Vendor {
  readonly name: string;
  readonly ready: boolean;
  readonly why: string;
  readonly build: (onFallback: (reason: string) => void) => BatchMemoryEmbedder;
  /** The same embedder with a credential the vendor must refuse. */
  readonly buildBadKey?: (onFallback: (reason: string) => void) => BatchMemoryEmbedder;
}

const sa = selected("vertex") ? serviceAccount() : undefined;

const VENDORS: Vendor[] = [
  {
    name: "openai",
    ready: selected("openai") && Boolean(env.OPENAI_API_KEY),
    why: "OPENAI_API_KEY",
    build: (onFallback) => createOpenAIEmbedder({ apiKey: env.OPENAI_API_KEY!, onFallback }),
    buildBadKey: (onFallback) => createOpenAIEmbedder({ apiKey: "sk-invalid-0000", onFallback })
  },
  {
    name: "google",
    ready: selected("google") && Boolean(env.GEMINI_API_KEY || env.GOOGLE_API_KEY),
    why: "GEMINI_API_KEY",
    build: (onFallback) => createGeminiEmbedder({ onFallback }),
    buildBadKey: (onFallback) => createGeminiEmbedder({ apiKey: "invalid-0000", onFallback })
  },
  {
    name: "cohere",
    ready: selected("cohere") && Boolean(env.COHERE_API_KEY),
    why: "COHERE_API_KEY",
    build: (onFallback) => createCohereEmbedder({ apiKey: env.COHERE_API_KEY!, onFallback }),
    buildBadKey: (onFallback) => createCohereEmbedder({ apiKey: "invalid-0000", onFallback })
  },
  {
    name: "bedrock",
    ready: selected("bedrock") && Boolean(env.AWS_BEARER_TOKEN_BEDROCK && env.AWS_REGION),
    why: "AWS_BEARER_TOKEN_BEDROCK + AWS_REGION",
    build: (onFallback) => createBedrockEmbedder({ onFallback }),
    buildBadKey: (onFallback) => createBedrockEmbedder({ apiKey: "invalid-0000", region: env.AWS_REGION ?? "us-east-1", onFallback })
  },
  {
    name: "azure",
    ready: selected("azure") && Boolean(env.AZURE_OPENAI_API_KEY && env.AZURE_OPENAI_ENDPOINT && env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT),
    why: "AZURE_OPENAI_API_KEY, AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_EMBEDDING_DEPLOYMENT (KEY-PENDING)",
    build: (onFallback) => createAzureOpenAIEmbedder({ endpoint: env.AZURE_OPENAI_ENDPOINT!, deployment: env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT!, apiKey: env.AZURE_OPENAI_API_KEY!, dimensions: 1536, onFallback })
  },
  {
    name: "vertex",
    ready: sa !== undefined,
    why: "OMEGA_VERTEX_CREDS",
    build: (onFallback) =>
      createVertexEmbedder({
        getToken: createServiceAccountTokenSource(sa!),
        project: sa!.project_id,
        model: env.OMEGA_LIVE_VERTEX_EMBEDDING_MODEL ?? "text-embedding-005",
        dimensions: 768,
        onFallback
      }),
    buildBadKey: (onFallback) => createVertexEmbedder({ getToken: () => "invalid-token", project: sa?.project_id ?? "p", model: "text-embedding-005", dimensions: 768, onFallback })
  },
  {
    name: "fireworks",
    ready: selected("fireworks") && Boolean(env.FIREWORKS_API_KEY),
    why: "FIREWORKS_API_KEY",
    build: (onFallback) => createOpenAIEmbedder({ apiKey: env.FIREWORKS_API_KEY!, baseUrl: "https://api.fireworks.ai/inference/v1", model: "nomic-ai/nomic-embed-text-v1.5", dimensions: 768, sendDimensions: false, onFallback }),
    buildBadKey: (onFallback) => createOpenAIEmbedder({ apiKey: "invalid-0000", baseUrl: "https://api.fireworks.ai/inference/v1", model: "nomic-ai/nomic-embed-text-v1.5", dimensions: 768, sendDimensions: false, onFallback })
  },
  {
    name: "openrouter",
    ready: selected("openrouter") && Boolean(env.OPENROUTER_API_KEY),
    why: "OPENROUTER_API_KEY",
    build: (onFallback) => createOpenAIEmbedder({ apiKey: env.OPENROUTER_API_KEY!, baseUrl: "https://openrouter.ai/api/v1", model: "openai/text-embedding-3-small", dimensions: 1536, sendDimensions: false, onFallback }),
    buildBadKey: (onFallback) => createOpenAIEmbedder({ apiKey: "invalid-0000", baseUrl: "https://openrouter.ai/api/v1", model: "openai/text-embedding-3-small", dimensions: 1536, sendDimensions: false, onFallback })
  },
  {
    name: "ollama",
    ready: ollamaReady,
    why: "a local Ollama with all-minilm pulled",
    build: (onFallback) => createOpenAIEmbedder({ baseUrl: `${OLLAMA}/v1`, model: "all-minilm", dimensions: 384, onFallback })
  }
];

/**
 * Re-runs a scenario once when it failed on a vendor 429 or 5xx (a VENDOR LIMIT, for example Fireworks' serverless
 * embeddings answer an intermittent 503): Omega's fallback is the thing under test, but a scenario about real
 * vectors needs a real answer. Any other failure is thrown at once.
 */
async function withVendorRetry(body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (error) {
    if (!/\b(429|50[0-9])\b/.test(String((error as Error).message))) throw error;
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    await body();
  }
}

const PARAPHRASE_QUERY = "undo broken shipping prod";
const MEANING = "When a production deployment breaks, revert it immediately to the previous build.";
const DISTRACTOR = "A cake recipe: bake flour and sugar in the oven.";

for (const vendor of VENDORS) {
  describe.skipIf(!vendor.ready)(`${vendor.name} embeddings in memory${vendor.ready ? "" : ` (needs ${vendor.why})`}`, () => {
    it("a batch with an empty text returns real vectors of the declared length and no call for the empty one", { timeout: 120_000 }, () => withVendorRetry(async () => {
      const reasons: string[] = [];
      const embedder = vendor.build((reason) => reasons.push(reason));
      const out = await embedder.embedMany!(["alpha beta gamma", "", "a completely different sentence"], "document");
      expect(reasons.join(" | "), "fallback reasons").toBe("");
      expect(out.map((e) => e.degraded === true)).toEqual([false, false, false]);
      expect(out.map((e) => e.vector.length)).toEqual([embedder.dimensions, embedder.dimensions, embedder.dimensions]);
      expect(out[1]!.vector.every((v) => v === 0)).toBe(true);
      expect(out[0]!.vector.every((v) => Number.isFinite(v))).toBe(true);
      expect(out[0]!.vector).not.toEqual(out[2]!.vector);
      // a repeat is served from the embedder's cache and is identical
      const again = await embedder.embedMany!(["alpha beta gamma"], "document");
      expect(again[0]!.vector).toEqual(out[0]!.vector);
    }));

    it("a store recalls the record by meaning when the query shares no word with it (a lexical store finds nothing)", { timeout: 120_000 }, () => withVendorRetry(async () => {
      const reasons: string[] = [];
      const embedder = vendor.build((reason) => reasons.push(reason));
      const lexicalOnly = new InMemoryMemoryStore({ embedder: null });
      await lexicalOnly.put({ scope: "agent", agentId: "live", content: MEANING, tags: [], importance: 0.5 });
      expect(await lexicalOnly.search({ text: PARAPHRASE_QUERY, scopes: ["agent"], agentId: "live", retrieval: { mode: "hybrid" } })).toHaveLength(0);
      const store = new InMemoryMemoryStore({ embedder });
      for (const content of [DISTRACTOR, MEANING]) {
        await store.put({ scope: "agent", agentId: "live", content, tags: [], importance: 0.5 });
      }
      expect(await store.refreshRetrievalIndex(), reasons.join(" | ")).toBe(2);
      const hits = await store.search({ text: PARAPHRASE_QUERY, scopes: ["agent"], agentId: "live", retrieval: { mode: "hybrid" } });
      expect(reasons.join(" | "), "fallback reasons").toBe("");
      expect(hits[0]?.record.content).toBe(MEANING);
      expect(hits[0]?.signals?.embedderId).toBe(embedder.id);
    }));

    if (vendor.buildBadKey !== undefined) {
      it("a refused credential degrades to the lexical fallback instead of throwing, once, and caches nothing real", { timeout: 60_000 }, async () => {
        const reasons: string[] = [];
        const embedder = vendor.buildBadKey!((reason) => reasons.push(reason));
        const out = await embedder.embedMany!(["some text to embed", "another text"], "document");
        expect(out.every((e) => e.degraded === true)).toBe(true);
        expect(out[0]!.vector).toEqual(lexicalFallbackEmbed("some text to embed", embedder.dimensions));
        expect(reasons).toHaveLength(1);
        expect(reasons[0]).toMatch(/\b(400|401|403)\b/);
        const store = new InMemoryMemoryStore({ embedder });
        await store.put({ scope: "agent", agentId: "live", content: MEANING, tags: [], importance: 0.5 });
        // a degraded vector is not persisted as the record's embedding
        expect(await store.refreshRetrievalIndex()).toBe(0);
      });
    }
  });
}
