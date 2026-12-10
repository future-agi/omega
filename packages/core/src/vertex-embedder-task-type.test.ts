import { describe, expect, it } from "vitest";

import { createVertexEmbedder } from "./vertex-embedder.js";
import {
  embedTextsBatched,
  buildMemoryEmbeddingIndex,
  type MemoryEmbedder,
  type MemoryEmbeddingKind
} from "@omega/memory/machinery";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import type { MemoryRecord } from "./types.js";

/**
 * ASYMMETRIC RETRIEVAL: does the SIDE reach the provider, and does it reach it from the right texts?
 *
 * The defect being closed is that `vertex-embedder.ts` posted every text with no `task_type`, so a
 * stored record and the question that should find it were embedded into one symmetric space. The fix
 * is only real if the side travels from the call site that knows it all the way to the request body,
 * so these tests check the whole path rather than the adapter alone.
 *
 * ## The test this file exists for
 *
 * `embeds records as DOCUMENTS and the query as a QUERY` is the one that matters, because the obvious
 * implementation — a phase flag flipped around ingest and search — is WRONG here and looks right. The
 * store embeds LAZILY: `put` performs no embed calls and the first `search` embeds the whole admitted
 * set plus the query. A phase-flagged build sends `RETRIEVAL_QUERY` for every document, measures zero
 * difference, and reports "task types do nothing" (it did: THREEWAY-2026-08-02 §4). That test asserts
 * on the (text, kind) pairs the embedder actually received, which is the only place the mistake shows.
 */

/** Records exactly what side each text was embedded on. The whole point of the seam. */
function recordingEmbedder(): MemoryEmbedder & { readonly seen: Array<{ text: string; kind?: MemoryEmbeddingKind }> } {
  const seen: Array<{ text: string; kind?: MemoryEmbeddingKind }> = [];
  return {
    id: "recorder",
    seen,
    embed(text: string, kind?: MemoryEmbeddingKind) {
      seen.push(kind === undefined ? { text } : { text, kind });
      return [1, 0, 0];
    }
  };
}

interface Instance {
  readonly content: string;
  readonly task_type?: string;
}

/** A predict fake that keeps every request body verbatim, so "no field at all" is checkable. */
function recordingFetch(): { fetch: typeof fetch; bodies: Array<{ instances: Instance[] }> } {
  const bodies: Array<{ instances: Instance[] }> = [];
  const fetchMock = (async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as { instances: Instance[] };
    bodies.push(body);
    return {
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => ({
        // The vector encodes the task type, so a cache that ignores the kind is visible as a wrong vector.
        predictions: body.instances.map((i) => ({
          embeddings: { values: [i.content.length, i.task_type === "RETRIEVAL_DOCUMENT" ? 1 : 0] }
        }))
      })
    };
  }) as unknown as typeof fetch;
  return { fetch: fetchMock, bodies };
}

const embedderOptions = (fetchImpl: typeof fetch) => ({
  getToken: () => "token",
  project: "p",
  fetch: fetchImpl,
  dimensions: 2
});

describe("vertex embedder — task_type reaches the request body", () => {
  it("sends RETRIEVAL_DOCUMENT for documents and RETRIEVAL_QUERY for queries", async () => {
    const { fetch: fetchMock, bodies } = recordingFetch();
    const embedder = createVertexEmbedder(embedderOptions(fetchMock));

    await embedder.embedBatch(["stored fact"], "document");
    await embedder.embedBatch(["a question"], "query");

    expect(bodies[0]?.instances).toEqual([{ content: "stored fact", task_type: "RETRIEVAL_DOCUMENT" }]);
    expect(bodies[1]?.instances).toEqual([{ content: "a question", task_type: "RETRIEVAL_QUERY" }]);
  });

  it("sends NO task_type field when the caller did not declare a side", async () => {
    const { fetch: fetchMock, bodies } = recordingFetch();
    const embedder = createVertexEmbedder(embedderOptions(fetchMock));

    await embedder.embedBatch(["undeclared"]);

    // Byte-identical to what shipped before task types existed. `toEqual` on the object is the
    // assertion: an `undefined` task_type would serialise the key away, but a `null` or a `""` would
    // not, and either would be a third space nobody asked for.
    expect(bodies[0]?.instances).toEqual([{ content: "undeclared" }]);
    expect(JSON.stringify(bodies[0])).toBe(JSON.stringify({ instances: [{ content: "undeclared" }] }));
  });

  it("keys its cache by KIND, so one text embedded on both sides is two vectors and two calls", async () => {
    const { fetch: fetchMock, bodies } = recordingFetch();
    const embedder = createVertexEmbedder(embedderOptions(fetchMock));

    const [asDoc] = await embedder.embedBatch(["ambiguous"], "document");
    const [asQuery] = await embedder.embedBatch(["ambiguous"], "query");
    const [asDocAgain] = await embedder.embedBatch(["ambiguous"], "document");

    expect(bodies.length).toBe(2); // the third call is a hit on the DOCUMENT entry, not on the query one
    expect(asDoc).toEqual([9, 1]);
    expect(asQuery).toEqual([9, 0]);
    expect(asDocAgain).toEqual(asDoc);
  });

  it("caches the undeclared side separately from the query side", async () => {
    // They are byte-identical on the live model (probes/tasktype-api-truth.mjs), but that is a fact
    // about a server, and a cache that merges two keys on the strength of it is asserting the fact.
    const { fetch: fetchMock, bodies } = recordingFetch();
    const embedder = createVertexEmbedder(embedderOptions(fetchMock));
    await embedder.embedBatch(["same"], "query");
    await embedder.embedBatch(["same"]);
    expect(bodies.length).toBe(2);
  });

  it("taskTypes:false restores the pre-2026-08-02 request body AND id exactly", async () => {
    const { fetch: fetchMock, bodies } = recordingFetch();
    const embedder = createVertexEmbedder({ ...embedderOptions(fetchMock), taskTypes: false });

    await embedder.embedBatch(["stored fact"], "document");
    await embedder.embedBatch(["a question"], "query");

    expect(bodies.map((b) => b.instances)).toEqual([[{ content: "stored fact" }], [{ content: "a question" }]]);
    expect(embedder.id).toBe("vertex-embedder:text-embedding-004");
  });

  it("announces the new SPACE in its id, because a durable index keys on it", async () => {
    const { fetch: fetchMock } = recordingFetch();
    expect(createVertexEmbedder(embedderOptions(fetchMock)).id).toBe("vertex-embedder:text-embedding-004+task_type");
  });

  it("honours a caller's own task-type pair", async () => {
    const { fetch: fetchMock, bodies } = recordingFetch();
    const embedder = createVertexEmbedder({
      ...embedderOptions(fetchMock),
      taskTypes: { document: "SEMANTIC_SIMILARITY", query: "QUESTION_ANSWERING" }
    });
    await embedder.embedBatch(["d"], "document");
    await embedder.embedBatch(["q"], "query");
    expect(bodies.map((b) => b.instances[0]?.task_type)).toEqual(["SEMANTIC_SIMILARITY", "QUESTION_ANSWERING"]);
  });

  it("still degrades to the lexical fallback per kind when the provider fails", async () => {
    const failing = (async () => ({
      ok: false,
      status: 503,
      text: async () => "unavailable",
      json: async () => ({})
    })) as unknown as typeof fetch;
    const embedder = createVertexEmbedder(embedderOptions(failing));
    const out = await embedder.embedMany?.(["anything"], "document");
    expect(out?.[0]?.degraded).toBe(true);
    expect(out?.[0]?.vector.length).toBe(2);
  });
});

describe("the seam carries the side, on every surface", () => {
  it("embedTextsBatched forwards the kind to embedMany", async () => {
    const seen: Array<MemoryEmbeddingKind | undefined> = [];
    const embedder: MemoryEmbedder = {
      embed: () => [1],
      embedMany: async (texts, kind) => {
        seen.push(kind);
        return texts.map(() => ({ vector: [1] }));
      }
    };
    await embedTextsBatched(embedder, ["a"], "document");
    await embedTextsBatched(embedder, ["a"], "query");
    await embedTextsBatched(embedder, ["a"]);
    expect(seen).toEqual(["document", "query", undefined]);
  });

  it("forwards the kind to embedBatch when embedMany is absent", async () => {
    const seen: Array<MemoryEmbeddingKind | undefined> = [];
    const embedder = {
      embed: () => [1],
      embedBatch: async (texts: readonly string[], kind?: MemoryEmbeddingKind) => {
        seen.push(kind);
        return texts.map(() => [1]);
      }
    } as unknown as MemoryEmbedder;
    await embedTextsBatched(embedder, ["a"], "document");
    expect(seen).toEqual(["document"]);
  });

  it("forwards the kind to the per-text floor when neither batch surface exists", async () => {
    const embedder = recordingEmbedder();
    await embedTextsBatched(embedder, ["a", "b"], "query");
    expect(embedder.seen).toEqual([
      { text: "a", kind: "query" },
      { text: "b", kind: "query" }
    ]);
  });

  it("buildMemoryEmbeddingIndex embeds records as DOCUMENTS", async () => {
    const embedder = recordingEmbedder();
    const record: MemoryRecord = {
      id: "m1",
      scope: "agent",
      agentId: "a",
      content: "a stored fact",
      tags: [],
      importance: 0.5,
      createdAt: "2026-08-02T00:00:00.000Z",
      updatedAt: "2026-08-02T00:00:00.000Z"
    };
    await buildMemoryEmbeddingIndex([record], embedder);
    expect(embedder.seen).toEqual([{ text: "a stored fact", kind: "document" }]);
  });
});

describe("the store — the seam a phase flag would have got wrong", () => {
  it("embeds records as DOCUMENTS and the query as a QUERY, from ONE lazy search", async () => {
    const embedder = recordingEmbedder();
    const store = new InMemoryMemoryStore({ embedder });
    await store.put({ scope: "agent", agentId: "a", content: "the beagle is called Biscuit", tags: [], importance: 0.5 });
    await store.put({ scope: "agent", agentId: "a", content: "the car is a blue estate", tags: [], importance: 0.5 });

    // NOTHING has been embedded yet. This is the fact that makes a phase flag unusable: if the side
    // were decided by "are we ingesting or searching", both records below would be embedded during a
    // SEARCH and would therefore be labelled queries.
    expect(embedder.seen).toEqual([]);

    await store.search({ scopes: ["agent"], agentId: "a", text: "what breed of dog?" });

    const kinds = new Map(embedder.seen.map((s) => [s.text, s.kind]));
    expect(kinds.get("the beagle is called Biscuit")).toBe("document");
    expect(kinds.get("the car is a blue estate")).toBe("document");
    expect(kinds.get("what breed of dog?")).toBe("query");
  });

  it("embeds every admitted record exactly once per side and re-embeds nothing on a warm second search", async () => {
    const embedder = recordingEmbedder();
    const store = new InMemoryMemoryStore({ embedder });
    await store.put({ scope: "agent", agentId: "a", content: "one", tags: [], importance: 0.5 });
    await store.search({ scopes: ["agent"], agentId: "a", text: "first" });
    const afterFirst = embedder.seen.length;
    await store.search({ scopes: ["agent"], agentId: "a", text: "second" });

    expect(afterFirst).toBe(2); // one document, one query
    // The warm search embeds the QUERY only — the record vector is in the index.
    expect(embedder.seen.slice(afterFirst)).toEqual([{ text: "second", kind: "query" }]);
  });

  it("issues the two sides CONCURRENTLY, so splitting the batch costs a request and not a round trip", async () => {
    // The comment in `resolveMemoryEmbeddingSearchOptions` claims the split adds no wall clock because
    // the two calls run under `Promise.all`. That is a claim about scheduling, and asserting it with a
    // stopwatch would be a flaky test. So it is asserted STRUCTURALLY with a barrier: each side's
    // `embedMany` refuses to settle until BOTH sides have been entered. Sequential dispatch deadlocks
    // — the second call is never made, the first never resolves — and the test times out. Only genuine
    // concurrency can complete it.
    let entered = 0;
    let release: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      release = resolve;
    });
    const embedder: MemoryEmbedder = {
      id: "barrier",
      embed: () => [1, 0],
      embedMany: async (texts) => {
        entered += 1;
        if (entered === 2) release();
        await bothEntered;
        return texts.map(() => ({ vector: [1, 0] }));
      }
    };
    const store = new InMemoryMemoryStore({ embedder });
    await store.put({ scope: "agent", agentId: "a", content: "a record needing a vector", tags: [], importance: 0.5 });

    await store.search({ scopes: ["agent"], agentId: "a", text: "a query" });

    expect(entered).toBe(2);
  }, 5_000);
});
