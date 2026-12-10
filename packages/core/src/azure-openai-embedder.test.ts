import { describe, expect, it } from "vitest";
import { inspect } from "node:util";
import {
  AZURE_OPENAI_DEFAULT_EMBEDDING_DIM,
  createAzureOpenAIEmbedder,
  type AzureOpenAIEmbedderOptions
} from "./azure-openai-embedder.js";
import { AZURE_OPENAI_DEFAULT_API_VERSION } from "./azure-openai-endpoint.js";
import { lexicalFallbackEmbed } from "./vertex-embedder.js";

/**
 * The Azure OpenAI embedder speaks the deployments (or v1) embeddings API with a recording `fetch`:
 * no key, no network. It is fail-soft like the Vertex embedder: an error degrades a chunk to the
 * lexical fallback, reports it through `embedMany`, and is retried on the next call.
 */

interface Seen {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: { input: string[]; model?: string; dimensions?: number };
}

/** A fake Azure embeddings endpoint: each text's vector is [length, 1, 0, …] at `dims`, data reversed. */
function fakeAzure(options: { dims?: number; fail?: () => boolean } = {}): { seen: Seen[]; fetch: typeof fetch } {
  const dims = options.dims ?? 4;
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const body = JSON.parse(String(init?.body)) as Seen["body"];
    seen.push({ url: String(input), headers, body });
    if (options.fail?.() === true) return new Response("{\"error\":{\"code\":\"429\"}}", { status: 429 });
    const data = body.input.map((text, index) => ({
      object: "embedding",
      index,
      embedding: [text.length, 1, ...new Array<number>(dims - 2).fill(0)]
    }));
    // Azure documents `index` as the input position; the list order is not promised.
    return Response.json({ object: "list", data: data.reverse(), model: "text-embedding-3-small", usage: { prompt_tokens: 3, total_tokens: 3 } });
  }) as typeof fetch;
  return { seen, fetch: fetchImpl };
}

function embedder(overrides: Partial<AzureOpenAIEmbedderOptions> = {}, fake = fakeAzure()) {
  return {
    embedder: createAzureOpenAIEmbedder({
      endpoint: "https://my-resource.openai.azure.com",
      deployment: "text-embedding-3-small",
      apiKey: "azure-key",
      dimensions: 4,
      fetch: fake.fetch,
      ...overrides
    }),
    seen: fake.seen
  };
}

describe("createAzureOpenAIEmbedder", () => {
  it("posts every text to the deployment's embeddings URL with api-version and api-key, in input order", async () => {
    const { embedder: azure, seen } = embedder();
    const vectors = await azure.embedBatch(["dog", "puppies"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(
      `https://my-resource.openai.azure.com/openai/deployments/text-embedding-3-small/embeddings?api-version=${AZURE_OPENAI_DEFAULT_API_VERSION}`
    );
    expect(seen[0]!.headers["api-key"]).toBe("azure-key");
    expect(seen[0]!.headers).not.toHaveProperty("authorization");
    expect(seen[0]!.body).toEqual({ input: ["dog", "puppies"], dimensions: 4 });
    expect(vectors).toEqual([[3, 1, 0, 0], [7, 1, 0, 0]]);
  });

  it("sends the deployment as model on the v1 API, and an Entra token as a bearer", async () => {
    const { embedder: azure, seen } = embedder({
      endpoint: "https://my-project.services.ai.azure.com/openai/v1",
      apiKey: undefined,
      token: async () => "entra"
    });
    await azure.embed("dog");
    expect(seen[0]!.url).toBe("https://my-project.services.ai.azure.com/openai/v1/embeddings");
    expect(seen[0]!.body.model).toBe("text-embedding-3-small");
    expect(seen[0]!.headers.authorization).toBe("Bearer entra");
    expect(seen[0]!.headers).not.toHaveProperty("api-key");
  });

  it("sends no dimensions field when dimensions is left at the default, and declares the default length", async () => {
    const fake = fakeAzure({ dims: AZURE_OPENAI_DEFAULT_EMBEDDING_DIM });
    const { embedder: azure, seen } = embedder({ dimensions: undefined }, fake);
    expect(azure.dimensions).toBe(AZURE_OPENAI_DEFAULT_EMBEDDING_DIM);
    const vector = await azure.embed("dog");
    expect(seen[0]!.body).not.toHaveProperty("dimensions");
    expect(vector).toHaveLength(AZURE_OPENAI_DEFAULT_EMBEDDING_DIM);
  });

  it("caches real vectors and sends each distinct text once, in chunks of maxBatch", async () => {
    const { embedder: azure, seen } = embedder({ maxBatch: 2 });
    await azure.embedBatch(["a", "bb", "a", "ccc"]);
    expect(seen.map((entry) => entry.body.input)).toEqual([["a", "bb"], ["ccc"]]);
    await azure.embedBatch(["bb", "ccc"]);
    expect(seen).toHaveLength(2);
  });

  it("never sends an empty text: it gets the zero vector, with no request and no fallback report", async () => {
    const reasons: string[] = [];
    const { embedder: azure, seen } = embedder({ onFallback: (reason) => reasons.push(reason) });
    const [vector] = await azure.embedMany!(["   "]);
    expect(seen).toHaveLength(0);
    expect(vector).toEqual({ vector: [0, 0, 0, 0] });
    expect(reasons).toEqual([]);
  });

  it("degrades a failed chunk to the lexical fallback, says so, and retries the real endpoint next time", async () => {
    let failing = true;
    const reasons: string[] = [];
    const fake = fakeAzure({ fail: () => failing });
    const { embedder: azure, seen } = embedder({ onFallback: (reason) => reasons.push(reason) }, fake);

    const degraded = await azure.embedMany!(["dog"]);
    expect(degraded).toEqual([{ vector: lexicalFallbackEmbed("dog", 4), degraded: true }]);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/azure embed failed: 429/);

    failing = false;
    const recovered = await azure.embedMany!(["dog"]);
    expect(recovered).toEqual([{ vector: [3, 1, 0, 0] }]);
    expect(seen).toHaveLength(2);
  });

  it("treats a vector of the wrong length as a failure, so a store never mixes lengths", async () => {
    const reasons: string[] = [];
    const fake = fakeAzure({ dims: 8 });
    const { embedder: azure } = embedder({ onFallback: (reason) => reasons.push(reason) }, fake);
    const [result] = await azure.embedMany!(["dog"]);
    expect(result?.degraded).toBe(true);
    expect(result?.vector).toHaveLength(4);
    expect(reasons[0]).toMatch(/expected 4 dimensions, got 8/);
  });

  it("names its vector space after the deployment and the length", () => {
    expect(embedder().embedder.id).toBe("azure-openai-embedder:text-embedding-3-small@4");
  });

  it("folds the model behind the deployment into its id, so swapping the model starts a new vector space", async () => {
    const ada = embedder({ deployment: "embeddings", dimensions: 1536, model: "text-embedding-ada-002" }, fakeAzure({ dims: 1536 }));
    const small = embedder({ deployment: "embeddings", dimensions: 1536, model: " text-embedding-3-small " }, fakeAzure({ dims: 1536 }));
    expect(ada.embedder.id).toBe("azure-openai-embedder:embeddings/text-embedding-ada-002@1536");
    expect(small.embedder.id).toBe("azure-openai-embedder:embeddings/text-embedding-3-small@1536");
    expect(embedder({ model: "" }).embedder.id).toBe("azure-openai-embedder:text-embedding-3-small@4");

    // `model` names the space only; the deployment still chooses the model on the wire.
    await small.embedder.embed("quarterly revenue");
    expect(small.seen[0]!.body).not.toHaveProperty("model");
    const v1 = embedder({ endpoint: "https://my-project.services.ai.azure.com/openai/v1", model: "text-embedding-3-large" });
    await v1.embedder.embed("quarterly revenue");
    expect(v1.seen[0]!.body.model).toBe("text-embedding-3-small");
  });

  it("keeps the key out of JSON.stringify and util.inspect", () => {
    const { embedder: azure } = embedder({ apiKey: "sk-AZURE-SENTINEL" });
    expect(JSON.stringify(azure) ?? "").not.toContain("sk-AZURE-SENTINEL");
    expect(inspect(azure, { depth: null })).not.toContain("sk-AZURE-SENTINEL");
  });

  it("rejects a bad endpoint when it is built, not on the first embed", () => {
    expect(() => embedder({ endpoint: "not a url" })).toThrow(/endpoint must be an http\(s\) URL/);
  });
});
