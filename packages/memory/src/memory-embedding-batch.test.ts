import { describe, expect, it } from "vitest";
import {
  buildMemoryEmbeddingIndex,
  embedTextsBatched,
  type MemoryEmbedder,
  type MemoryEmbedding
} from "./embedding.js";
import { InMemoryMemoryStore } from "./stores/memory.js";

/**
 * The batching contract of the embedding leg.
 *
 * Every assertion here is about ROUND TRIPS, not about scores: a sequential-per-record embed and a
 * batched embed produce the SAME vectors, which is exactly why the sequential version survived so
 * long. The only observable difference is how many times the provider is called, so that is what is
 * counted. Against `createVertexEmbedder` one call is one HTTPS `:predict`, and the difference
 * between `1 + n` and `ceil(n / 64)` is the difference between a 30-minute corpus warm and a
 * 10-second one — the reason the leg was switched off in every published measurement.
 */

/** A deterministic embedder that RECORDS how it was called. Word-hash, so equal text ⇒ equal vector. */
function countingEmbedder(dims = 16): MemoryEmbedder & {
  readonly calls: { single: number; many: number; texts: number; kinds: Array<string | undefined> };
} {
  const calls = { single: 0, many: 0, texts: 0, kinds: [] as Array<string | undefined> };
  const vectorFor = (text: string): number[] => {
    const v = new Array<number>(dims).fill(0);
    for (const token of text.toLowerCase().split(/[^a-z0-9]+/g)) {
      if (token.length === 0) continue;
      let h = 2166136261 >>> 0;
      for (let i = 0; i < token.length; i += 1) {
        h ^= token.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
      }
      const idx = h % dims;
      v[idx] = (v[idx] ?? 0) + 1;
    }
    return v;
  };
  return {
    id: "counting",
    calls,
    embed(text: string): number[] {
      calls.single += 1;
      calls.texts += 1;
      return vectorFor(text);
    },
    async embedMany(texts: readonly string[], kind?: string): Promise<readonly MemoryEmbedding[]> {
      calls.many += 1;
      calls.texts += texts.length;
      calls.kinds.push(kind);
      return texts.map((text) => ({ vector: vectorFor(text) }));
    }
  };
}

/** No `embedMany`; only the unannotated `embedBatch` shape a third-party batch embedder exposes. */
function batchOnlyEmbedder(): MemoryEmbedder & { readonly calls: { single: number; batch: number } } {
  const calls = { single: 0, batch: 0 };
  const vectorFor = (text: string): number[] => [text.length, text.charCodeAt(0) || 0];
  return {
    id: "batch-only",
    calls,
    embed(text: string): number[] {
      calls.single += 1;
      return vectorFor(text);
    },
    async embedBatch(texts: readonly string[]): Promise<number[][]> {
      calls.batch += 1;
      return texts.map(vectorFor);
    }
  } as MemoryEmbedder & { readonly calls: { single: number; batch: number } };
}

describe("embedTextsBatched — one round trip where there used to be n", () => {
  it("prefers embedMany and makes exactly one call for the whole batch", async () => {
    const embedder = countingEmbedder();
    const out = await embedTextsBatched(embedder, ["alpha", "beta", "gamma"]);
    expect(out).toHaveLength(3);
    expect(embedder.calls.many).toBe(1);
    expect(embedder.calls.single).toBe(0);
  });

  it("reaches embedBatch when embedMany is absent, rather than falling to per-text embed", async () => {
    const embedder = batchOnlyEmbedder();
    const out = await embedTextsBatched(embedder, ["a", "bb", "ccc"]);
    expect(out.map((entry) => entry.vector[0])).toEqual([1, 2, 3]);
    expect(embedder.calls.batch).toBe(1);
    expect(embedder.calls.single).toBe(0);
  });

  it("falls back to per-text embed for an embedder with neither batch surface", async () => {
    let singles = 0;
    const embedder: MemoryEmbedder = {
      id: "plain",
      embed(text: string): number[] {
        singles += 1;
        return [text.length];
      }
    };
    const out = await embedTextsBatched(embedder, ["a", "bb"]);
    expect(out.map((entry) => entry.vector[0])).toEqual([1, 2]);
    expect(singles).toBe(2);
  });

  it("REJECTS a batch whose length disagrees with its input and re-embeds one by one", async () => {
    // A misaligned batch would attach one record's meaning to another record's id. Silently trusting
    // it is the one failure mode batching introduces, so it must be caught rather than ranked with.
    let singles = 0;
    const embedder: MemoryEmbedder = {
      id: "truncating",
      embed(text: string): number[] {
        singles += 1;
        return [text.length];
      },
      async embedMany(): Promise<readonly MemoryEmbedding[]> {
        return [{ vector: [99] }];
      }
    };
    const out = await embedTextsBatched(embedder, ["a", "bb", "ccc"]);
    expect(out.map((entry) => entry.vector[0])).toEqual([1, 2, 3]);
    expect(singles).toBe(3);
  });

  it("is a no-op on an empty batch (no provider call at all)", async () => {
    const embedder = countingEmbedder();
    expect(await embedTextsBatched(embedder, [])).toEqual([]);
    expect(embedder.calls.many).toBe(0);
    expect(embedder.calls.single).toBe(0);
  });
});

describe("the search path embeds in ONE batch, and warms its index", () => {
  it("costs ONE CALL PER SIDE per search — never one per record, at any corpus size", async () => {
    // This assertion used to read `toBe(1)`: the query rode in slot 0 of the record batch. It is now
    // two, and the reason is not a regression in batching — it is that the two sides are DIFFERENT
    // KINDS of text and a provider request carries one `task_type` for its whole `instances[]` array
    // (see `MemoryEmbeddingKind`). A single batch could therefore only ever be sent as one side,
    // which is the defect that had every stored record embedded in query space.
    //
    // The invariant this test was written for is untouched and is now checked HARDER: the call count
    // must not grow with the corpus. Ten records cost the same two calls three records do, which is
    // the `1 + n` -> `O(1)` property the batching work bought. It is also checked that the two calls
    // are the two sides, so a build that sent both batches as queries could not pass by counting.
    for (const corpusSize of [3, 10]) {
      const embedder = countingEmbedder();
      const store = new InMemoryMemoryStore({ embedder });
      for (let i = 0; i < corpusSize; i += 1) {
        await store.put({
          scope: "workspace",
          workspaceId: "w1",
          kind: "fact",
          content: `invoice terms are net thirty number ${i}`,
          tags: [],
          importance: 0.5
        });
      }
      embedder.calls.many = 0;
      embedder.calls.single = 0;
      embedder.calls.texts = 0;
      embedder.calls.kinds.length = 0;

      await store.search({ text: "invoice", scopes: ["workspace"], workspaceId: "w1" });

      expect(embedder.calls.many).toBe(2);
      expect(embedder.calls.single).toBe(0);
      expect(embedder.calls.texts).toBe(corpusSize + 1);
      expect([...embedder.calls.kinds].sort()).toEqual(["document", "query"]);
    }
  });

  it("a second search re-uses the warmed index and embeds only the query", async () => {
    const embedder = countingEmbedder();
    const store = new InMemoryMemoryStore({ embedder });
    for (const content of ["alpha record", "beta record", "gamma record"]) {
      await store.put({ scope: "workspace", workspaceId: "w1", kind: "fact", content, tags: [], importance: 0.5 });
    }
    await store.search({ text: "record", scopes: ["workspace"], workspaceId: "w1" });
    embedder.calls.many = 0;
    embedder.calls.texts = 0;

    await store.search({ text: "record", scopes: ["workspace"], workspaceId: "w1" });

    expect(embedder.calls.many).toBe(1);
    expect(embedder.calls.texts).toBe(1);
  });

  it("embeds only ADMITTED records — a foreign tenant's rows never enter the batch", async () => {
    // The vector index is another way to reach a record. It gets the same boundary as every other
    // leg: a query scoped to tenant A must not cause tenant B's text to be embedded or cached.
    const embedder = countingEmbedder();
    const store = new InMemoryMemoryStore({ embedder });
    await store.put({
      scope: "workspace",
      workspaceId: "tenant-a",
      kind: "fact",
      content: "acme renewal is in march",
      tags: [],
      importance: 0.5
    });
    await store.put({
      scope: "workspace",
      workspaceId: "tenant-b",
      kind: "fact",
      content: "globex renewal is in april",
      tags: [],
      importance: 0.5
    });
    embedder.calls.texts = 0;

    const hits = await store.search({ text: "renewal", scopes: ["workspace"], workspaceId: "tenant-a" });

    expect(hits.every((hit) => hit.record.workspaceId === "tenant-a")).toBe(true);
    // query + tenant-a's single record. Tenant B's text was never sent anywhere.
    expect(embedder.calls.texts).toBe(2);
  });

  it("produces the same ranking a per-record embed produced", async () => {
    // Batching must be a performance change and nothing else. Two stores, same corpus, same
    // embedder shape — one whose only surface is per-text `embed`, one batched — must rank alike.
    const corpus = ["invoice terms are net thirty", "the cat sat on the mat", "quarterly revenue rose"];
    const vectorFor = (text: string): number[] => [text.length, text.split(" ").length];
    const sequential: MemoryEmbedder = { id: "seq", embed: vectorFor };
    const batched: MemoryEmbedder = {
      id: "seq",
      embed: vectorFor,
      async embedMany(texts: readonly string[]) {
        return texts.map((text) => ({ vector: vectorFor(text) }));
      }
    };
    const ids = async (embedder: MemoryEmbedder): Promise<string[]> => {
      const store = new InMemoryMemoryStore({ embedder });
      for (const content of corpus) {
        await store.put({ scope: "workspace", workspaceId: "w1", kind: "fact", content, tags: [], importance: 0.5 });
      }
      const hits = await store.search({ text: "invoice terms", scopes: ["workspace"], workspaceId: "w1" });
      return hits.map((hit) => hit.record.content);
    };
    expect(await ids(batched)).toEqual(await ids(sequential));
  });
});

describe("degraded vectors rank once and are never cached", () => {
  it("a degraded result is used for this search but not written into the index", async () => {
    // A fail-soft embedder answers a failed model call with a substitute in a DIFFERENT space under
    // the SAME id. Caching one pins a transient 401 into every later cosine for the life of the
    // process, so the leg must retry rather than remember.
    let attempt = 0;
    const embedder: MemoryEmbedder = {
      id: "flaky",
      embed: (text: string) => [text.length],
      async embedMany(texts: readonly string[]): Promise<readonly MemoryEmbedding[]> {
        attempt += 1;
        const degraded = attempt === 1;
        return texts.map((text) => (degraded ? { vector: [text.length], degraded: true } : { vector: [text.length] }));
      }
    };
    const store = new InMemoryMemoryStore({ embedder });
    await store.put({ scope: "workspace", workspaceId: "w1", kind: "fact", content: "alpha", tags: [], importance: 0.5 });

    await store.search({ text: "alpha", scopes: ["workspace"], workspaceId: "w1" });
    await store.search({ text: "alpha", scopes: ["workspace"], workspaceId: "w1" });
    // The third search must find a WARM index: attempt 2 was real, so it was cached.
    const before = attempt;
    await store.search({ text: "alpha", scopes: ["workspace"], workspaceId: "w1" });

    expect(attempt).toBe(before + 1); // query only
  });

  it("buildMemoryEmbeddingIndex omits degraded vectors, so refresh reports authoritative rows only", async () => {
    const embedder: MemoryEmbedder = {
      id: "all-degraded",
      embed: (text: string) => [text.length],
      async embedMany(texts: readonly string[]): Promise<readonly MemoryEmbedding[]> {
        return texts.map((text) => ({ vector: [text.length], degraded: true }));
      }
    };
    const store = new InMemoryMemoryStore({ embedder });
    await store.put({ scope: "workspace", workspaceId: "w1", kind: "fact", content: "alpha", tags: [], importance: 0.5 });
    expect(await store.refreshRetrievalIndex()).toBe(0);
  });

  it("buildMemoryEmbeddingIndex keeps id↔vector alignment across a batch", async () => {
    const embedder: MemoryEmbedder = {
      id: "lengths",
      embed: (text: string) => [text.length],
      async embedMany(texts: readonly string[]): Promise<readonly MemoryEmbedding[]> {
        return texts.map((text) => ({ vector: [text.length] }));
      }
    };
    const store = new InMemoryMemoryStore({ embedder });
    const a = await store.put({ scope: "workspace", workspaceId: "w1", kind: "fact", content: "aa", tags: [], importance: 0.5 });
    const b = await store.put({ scope: "workspace", workspaceId: "w1", kind: "fact", content: "bbbb", tags: [], importance: 0.5 });
    const index = await buildMemoryEmbeddingIndex([a, b], embedder);
    expect(index.get(a.id)).toEqual([2]);
    expect(index.get(b.id)).toEqual([4]);
  });
});
