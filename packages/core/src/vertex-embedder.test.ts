import { describe, it, expect } from "vitest";
import {
  createVertexEmbedder,
  lexicalFallbackEmbed,
  embeddedCosine,
  DEFAULT_VERTEX_EMBEDDING_DIM,
  DEFAULT_VERTEX_EMBEDDING_MODEL,
} from "./vertex-embedder.js";
import { cosineSimilarity } from "@omega/memory/machinery";

/**
 * A mock Vertex predict server. Embeds each text into a tiny MEANING space by counting how many of a fixed set of
 * concept words it contains — so cosine over these vectors reflects SEMANTIC overlap (a paraphrase scores high),
 * not character overlap. This is the embedding-encodes-meaning fixture the test ranks against.
 */
const CONCEPTS = ["animal", "dog", "puppy", "pet", "vehicle", "airplane", "fly", "sky"];
const MEANING: Record<string, number[]> = {
  dog: [1, 1, 0, 1, 0, 0, 0, 0],
  puppy: [1, 0, 1, 1, 0, 0, 0, 0], // shares animal+pet with dog (semantically near) — zero literal token overlap
  airplane: [0, 0, 0, 0, 1, 1, 1, 1], // a vehicle that flies (semantically far from dog)
};

function meaningVector(text: string): number[] {
  const found = MEANING[text.trim().toLowerCase()];
  if (found !== undefined) return found;
  // unknown text → bag over concept words present
  const v = new Array(CONCEPTS.length).fill(0);
  const lower = text.toLowerCase();
  CONCEPTS.forEach((c, i) => {
    if (lower.includes(c)) v[i] = 1;
  });
  return v;
}

interface FetchCall {
  readonly url: string;
  readonly authorization: string;
  readonly body: { instances: Array<{ content: string }> };
}

function makePredictFetch(): { fetch: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchMock = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
    const body = JSON.parse(init.body) as { instances: Array<{ content: string }> };
    calls.push({ url, authorization: init.headers.authorization ?? "", body });
    return {
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => ({
        predictions: body.instances.map((inst) => ({ embeddings: { values: meaningVector(inst.content) } })),
      }),
    };
  }) as unknown as typeof fetch;
  return { fetch: fetchMock, calls };
}

describe("vertex-embedder — real semantic embedding adapter", () => {
  it("calls the :predict endpoint with the SA token, returns the model's vectors, and batches N texts in one call", async () => {
    const { fetch: fetchMock, calls } = makePredictFetch();
    const embedder = createVertexEmbedder({
      getToken: async () => "tok-xyz",
      project: "my-proj",
      fetch: fetchMock,
      dimensions: CONCEPTS.length,
    });

    const vectors = await embedder.embedBatch(["dog", "puppy", "airplane"]);

    // ONE network call for the whole batch (batching proven).
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(
      `https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google/models/${DEFAULT_VERTEX_EMBEDDING_MODEL}:predict`
    );
    expect(call.authorization).toBe("Bearer tok-xyz");
    expect(call.body.instances).toEqual([{ content: "dog" }, { content: "puppy" }, { content: "airplane" }]);
    expect(vectors).toHaveLength(3);
    expect(vectors[0]).toEqual(MEANING.dog);
  });

  it("caches per text — a repeated embed does NOT hit the endpoint again", async () => {
    const { fetch: fetchMock, calls } = makePredictFetch();
    const embedder = createVertexEmbedder({
      getToken: async () => "tok",
      project: "p",
      fetch: fetchMock,
      dimensions: CONCEPTS.length,
    });

    await embedder.embed("dog");
    await embedder.embed("dog"); // cached
    expect(calls).toHaveLength(1);

    // A batch of all-cached texts also makes zero new calls.
    await embedder.embedBatch(["dog", "dog"]);
    expect(calls).toHaveLength(1);

    // A batch with one new text makes exactly one more call, for the new text only.
    await embedder.embedBatch(["dog", "airplane"]);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.instances).toEqual([{ content: "airplane" }]);
  });

  it("ranks a semantically-related pair ABOVE an unrelated pair (the meaning test)", async () => {
    const { fetch: fetchMock } = makePredictFetch();
    const embedder = createVertexEmbedder({
      getToken: async () => "tok",
      project: "p",
      fetch: fetchMock,
      dimensions: CONCEPTS.length,
    });

    // "dog" and "puppy" share ZERO literal tokens, but the embedding encodes them as near in meaning.
    const dogPuppy = await embeddedCosine(embedder, "dog", "puppy");
    const dogAirplane = await embeddedCosine(embedder, "dog", "airplane");

    expect(dogPuppy).toBeGreaterThan(dogAirplane);
    expect(dogPuppy).toBeGreaterThan(0.4);
    expect(dogAirplane).toBe(0); // disjoint meaning vectors → cosine 0
  });

  it("FAIL-SOFT: an HTTP !ok response degrades to a same-dim lexical fallback and NEVER throws", async () => {
    const reasons: string[] = [];
    const fetchMock = (async () => ({
      ok: false,
      status: 503,
      text: async () => "service unavailable",
      json: async () => ({}),
    })) as unknown as typeof fetch;
    const embedder = createVertexEmbedder({
      getToken: async () => "tok",
      project: "p",
      fetch: fetchMock,
      onFallback: (r) => reasons.push(r),
    });

    const vector = await embedder.embed("dog");
    expect(vector).toHaveLength(DEFAULT_VERTEX_EMBEDDING_DIM); // configured dim, so cosine never length-mismatches
    expect(reasons[0]).toMatch(/503/);
  });

  it("FAIL-SOFT: a thrown fetch (no network) degrades to fallback and never throws", async () => {
    const fetchMock = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const embedder = createVertexEmbedder({
      getToken: async () => "tok",
      project: "p",
      fetch: fetchMock,
      dimensions: 32,
    });

    const [a, b] = await embedder.embedBatch(["dog", "airplane"]);
    expect(a).toHaveLength(32);
    expect(b).toHaveLength(32);
  });

  it("FAIL-SOFT: a token-source error also degrades to fallback (never throws into the memory path)", async () => {
    const fetchMock = (async () => {
      throw new Error("should not be reached");
    }) as unknown as typeof fetch;
    const embedder = createVertexEmbedder({
      getToken: async () => {
        throw new Error("no creds");
      },
      project: "p",
      fetch: fetchMock,
      dimensions: 16,
    });
    const v = await embedder.embed("dog");
    expect(v).toHaveLength(16);
  });
});

describe("lexicalFallbackEmbed — the honest offline floor", () => {
  it("is a TOKEN feature-hash: cosine over fallback vectors approximates token overlap (order-insensitive)", () => {
    const dim = 256;
    const a = lexicalFallbackEmbed("install the python package", dim);
    const b = lexicalFallbackEmbed("python package install steps", dim); // same tokens, reordered + one extra
    const c = lexicalFallbackEmbed("render a video frame buffer", dim); // disjoint tokens

    const ab = cosineSimilarity(a, b);
    const ac = cosineSimilarity(a, c);
    expect(ab).toBeGreaterThan(ac);
    expect(ac).toBeLessThan(0.1);

    // Order-insensitivity: same token bag → identical vector.
    const reordered = lexicalFallbackEmbed("package python the install", dim);
    expect(cosineSimilarity(lexicalFallbackEmbed("install the python package", dim), reordered)).toBeCloseTo(1, 6);
  });

  it("emits the requested dimension and a zero vector (cosine 0, not NaN) for empty text", () => {
    const v = lexicalFallbackEmbed("", 64);
    expect(v).toHaveLength(64);
    expect(cosineSimilarity(v, lexicalFallbackEmbed("anything", 64))).toBe(0);
  });
});

describe("vector cache seam — the degraded Vertex fallback contract (phase A relocation)", () => {
  // Relocated from the memory read path's `vector-cache-resilience.test.ts` during phase A of the
  // `@omega/memory` extraction: this case exercises `vertex-embedder.ts` (flat layer, moves to the
  // memory package in phase B), so it lives with the module under test until then. Body verbatim.
  it("the REAL Vertex embedder declares its fallback and supersedes it on recovery", async () => {
    // The live daemon wiring: createVertexEmbedder with no onFallback handler.
    let fail = true;
    const embedder = createVertexEmbedder({
      getToken: () => "token",
      project: "proj",
      dimensions: 4,
      fetch: (async () => {
        if (fail) throw new Error("connect ECONNREFUSED");
        return {
          ok: true,
          json: async () => ({ predictions: [{ embeddings: { values: [1, 2, 3, 4] } }] })
        } as unknown as Response;
      }) as unknown as typeof fetch
    });

    const outage = await embedder.embedMany?.(["hello world"]);
    expect(outage?.[0]?.degraded).toBe(true);

    // The fallback did NOT occupy the real-vector cache, so the next call retries the endpoint.
    fail = false;
    const recovered = await embedder.embedMany?.(["hello world"]);
    expect(recovered?.[0]?.degraded).toBeUndefined();
    expect(recovered?.[0]?.vector).toEqual([1, 2, 3, 4]);

    // And now it IS cached: a third call serves the real vector without another request.
    fail = true;
    const served = await embedder.embedMany?.(["hello world"]);
    expect(served?.[0]?.vector).toEqual([1, 2, 3, 4]);
    expect(served?.[0]?.degraded).toBeUndefined();
  });
});
