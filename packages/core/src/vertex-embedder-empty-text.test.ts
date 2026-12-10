import { describe, it, expect } from "vitest";
import { createVertexEmbedder, DEFAULT_VERTEX_EMBEDDING_DIM } from "./vertex-embedder.js";
import { cosineSimilarity } from "@omega/memory/machinery";

/**
 * ONE EMPTY RECORD MUST NOT DEGRADE ITS NEIGHBOURS.
 *
 * Vertex answers `instances: [{content: ""}]` with `400 INVALID_ARGUMENT — "The text content is
 * empty."`, and a 400 fails the WHOLE `:predict` chunk. Because the adapter batches 64 texts per
 * call, a single record with no content silently turned 63 unrelated records into lexical hash
 * vectors, and reported it as a provider outage rather than as the input defect it is.
 *
 * It stayed invisible for the life of the memory-eval program because the benchmark harness wrote a
 * bookkeeping tag onto every record and the embedded text is `content + " " + tags.join(" ")` — so an
 * empty record still sent `eval-item:<id>` and the provider never saw an empty string. The first
 * LongMemEval arm run after the tags were removed took 4 degradations on the 9 genuinely empty user
 * turns that dataset contains, and the probe refused to report the run. See
 * `docs/programs/memory-eval/DELEAK-2026-07-29.md`.
 *
 * The mock below is deliberately faithful on the one axis that matters: it 400s on an empty
 * `content` exactly as the real endpoint does, for the whole batch.
 */
function makeEmptyRejectingFetch() {
  const batches: string[][] = [];
  const fetchMock = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { instances?: { content: string }[] };
    const contents = (body.instances ?? []).map((instance) => instance.content);
    batches.push(contents);
    if (contents.some((content) => content.trim().length === 0)) {
      // What Vertex actually returns. The whole chunk fails, not the offending instance.
      return {
        ok: false,
        status: 400,
        text: async () => '{"error":{"code":400,"message":"The text content is empty.","status":"INVALID_ARGUMENT"}}'
      } as unknown as Response;
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        predictions: contents.map((content) => ({
          embeddings: { values: Array.from({ length: 4 }, (_, i) => content.length + i) }
        }))
      })
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetch: fetchMock, batches };
}

describe("vertex-embedder refuses to send empty text to the provider", () => {
  it("never puts an empty or whitespace text in a :predict batch", async () => {
    const { fetch: fetchMock, batches } = makeEmptyRejectingFetch();
    const embedder = createVertexEmbedder({
      getToken: () => "tok",
      project: "p",
      fetch: fetchMock,
      dimensions: 4
    });

    await embedder.embedBatch(["alpha", "", "beta", "   ", "gamma"]);

    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual(["alpha", "beta", "gamma"]);
  });

  it("does NOT report a degradation, because nothing failed", async () => {
    const { fetch: fetchMock } = makeEmptyRejectingFetch();
    const reasons: string[] = [];
    const embedder = createVertexEmbedder({
      getToken: () => "tok",
      project: "p",
      fetch: fetchMock,
      dimensions: 4,
      onFallback: (reason) => {
        reasons.push(reason);
      }
    });

    const annotated = await embedder.embedMany(["alpha", "", "beta"]);

    expect(reasons).toEqual([]);
    expect(annotated.every((entry) => entry.degraded !== true)).toBe(true);
  });

  it("gives the empty text the ZERO vector, whose cosine is 0 and never NaN", async () => {
    const { fetch: fetchMock } = makeEmptyRejectingFetch();
    const embedder = createVertexEmbedder({
      getToken: () => "tok",
      project: "p",
      fetch: fetchMock,
      dimensions: 4
    });

    const [alpha, empty] = await embedder.embedBatch(["alpha", ""]);

    expect(empty).toEqual([0, 0, 0, 0]);
    const sim = cosineSimilarity(alpha ?? [], empty ?? []);
    expect(Number.isNaN(sim)).toBe(false);
    expect(sim).toBe(0);
  });

  /**
   * THE REGRESSION THIS FILE EXISTS FOR. Without the guard the 400 takes the whole chunk down, so
   * `beta` — a perfectly good record that shares nothing with the empty one but a batch boundary —
   * comes back as a lexical hash. This asserts `beta` gets its REAL model vector.
   */
  it("the neighbours in the batch still get REAL model vectors", async () => {
    const { fetch: fetchMock } = makeEmptyRejectingFetch();
    const embedder = createVertexEmbedder({
      getToken: () => "tok",
      project: "p",
      fetch: fetchMock,
      dimensions: 4
    });

    const annotated = await embedder.embedMany(["", "beta"]);

    // "beta".length === 4, so the mock's real vector is [4,5,6,7]. A lexical fallback could not be.
    expect(annotated[1]?.vector).toEqual([4, 5, 6, 7]);
    expect(annotated[1]?.degraded).not.toBe(true);
  });

  it("a batch that is ENTIRELY empty makes no network call at all", async () => {
    const { fetch: fetchMock, batches } = makeEmptyRejectingFetch();
    const embedder = createVertexEmbedder({ getToken: () => "tok", project: "p", fetch: fetchMock, dimensions: 4 });

    const vectors = await embedder.embedBatch(["", "  ", "\n"]);

    expect(batches).toHaveLength(0);
    expect(vectors).toEqual([
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0]
    ]);
  });

  it("single-text `embed` of an empty string is the zero vector at the real default dimensionality", async () => {
    const { fetch: fetchMock, batches } = makeEmptyRejectingFetch();
    const embedder = createVertexEmbedder({ getToken: () => "tok", project: "p", fetch: fetchMock });

    const vector = await embedder.embed("");

    expect(batches).toHaveLength(0);
    expect(vector).toHaveLength(DEFAULT_VERTEX_EMBEDDING_DIM);
    expect(vector.every((value) => value === 0)).toBe(true);
  });

  /**
   * THE CONTROL. If the guard were ever widened past "empty", this test fails: a non-empty text must
   * still reach the provider and come back with the model's vector, not a hash.
   */
  it("non-empty text is unaffected — it still reaches the provider", async () => {
    const { fetch: fetchMock, batches } = makeEmptyRejectingFetch();
    const embedder = createVertexEmbedder({ getToken: () => "tok", project: "p", fetch: fetchMock, dimensions: 4 });

    const [vector] = await embedder.embedBatch(["alpha"]);

    expect(batches).toEqual([["alpha"]]);
    expect(vector).toEqual([5, 6, 7, 8]);
  });
});
