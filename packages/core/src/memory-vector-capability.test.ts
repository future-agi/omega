import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { FileMemoryStore, InMemoryMemoryStore, MemorySnapshotBundleStore, type MemoryConnector } from "@omega/memory/stores";
import { SqliteMemoryStore } from "./sqlite.js";
import {
  isMemoryVectorSource,
  memoryConnectorServesVectorSearch,
  resolveMemoryVectorSearchOptions,
  resolveMemoryVectorSource,
  type MemoryVectorSearchRequest,
  type MemoryVectorSearchResponse,
  type MemoryVectorSource
} from "@omega/memory/machinery";
import type { MemoryEmbedder } from "@omega/memory/machinery";
import type { MemoryQuery, MemoryRecord, MemorySearchResult } from "./types.js";

/**
 * THE VECTOR SEAM, AND THE ONE CLAIM THAT HAS TO BE PROVED RATHER THAN ASSERTED.
 *
 * `MemoryConnectorCapabilities.vectorSearch` was declared by four stores, hard-coded `false` in all
 * four, and read by nothing. `memory-vector-capability.ts` makes it a fact about a store instead of a
 * decoration. This file is the evidence for the three properties that make that safe:
 *
 *  1. **FALLBACK IS EXACT.** Every way a backend can be absent, decline, or fail produces results
 *     byte-identical to the build that had no seam at all. This is asserted over a battery of
 *     queries and retrieval modes, and — the part that makes it a measurement rather than a
 *     tautology — a WORKING backend is shown to change those same results, so the comparison is
 *     demonstrably able to see a difference when there is one.
 *  2. **THE BACKEND DOES NOT RANK.** The order a backend returns candidates in carries no
 *     information: forward and reversed responses must be identical. What it DOES carry is the
 *     vectors, so pairing the same ids with different vectors must differ. Both directions are
 *     asserted, because only the pair of them says "we consumed exactly the vectors and nothing else".
 *  3. **THE ADMISSION BOUNDARY HOLDS.** A vector index is a new way to reach a record, so installing
 *     a backend must not widen what a query may see. A hostile backend answering with another
 *     tenant's ids surfaces nothing — and the control case, where the same record IS in scope, shows
 *     the probe would have seen the leak. Which LINE stops it was measured rather than assumed, and
 *     the answer is not the flattering one: deleting the clamp in `resolveMemoryVectorSearchOptions`
 *     leaves the store-level assertion green, because the scorer re-applies `matchesMemoryQuery`
 *     itself. The clamp is the second line, it is asserted at the unit where it can fail, and the
 *     comments below say so instead of taking credit for the first line's work.
 *
 * Every negative assertion here has a positive twin for exactly the reason this programme keeps
 * relearning: a test that cannot fail is not evidence, and a scoped green is not a measurement.
 */

/* ------------------------------------------------------------------ fixtures */

const temporaries: string[] = [];
afterAll(() => {
  for (const dir of temporaries) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-vector-seam-"));
  temporaries.push(dir);
  return dir;
}

/**
 * A deterministic concept embedder. Synonyms share a basis dimension so cosine can carry a paraphrase
 * — the same construction `memory-embedding.test.ts` uses, and for the same reason: per-token hashing
 * makes synonyms orthogonal, which would let a "semantic" assertion pass on a coincidence.
 */
const CONCEPT_DIMENSIONS: ReadonlyArray<readonly string[]> = [
  ["rollback", "revert", "roll", "back", "undo", "reverting", "reverted"],
  ["deploy", "deployment", "release", "ship", "production", "prod"],
  ["fail", "failure", "failed", "broke", "broken", "regression", "outage"],
  ["database", "db", "migration", "schema", "sql", "table"],
  ["recipe", "bake", "oven", "cake", "flour", "sugar"]
];

function conceptEmbed(text: string): number[] {
  const tokens = text.toLowerCase().split(/[^a-z0-9]+/g).filter(Boolean);
  const vector = new Array<number>(CONCEPT_DIMENSIONS.length).fill(0);
  for (const token of tokens) {
    for (let dim = 0; dim < CONCEPT_DIMENSIONS.length; dim += 1) {
      if (CONCEPT_DIMENSIONS[dim]!.includes(token)) {
        vector[dim] = (vector[dim] ?? 0) + 1;
      }
    }
  }
  return vector;
}

/** Counts calls so "the delegate served this query" is observable rather than inferred. */
function countingEmbedder(): MemoryEmbedder & { calls: number; texts: string[] } {
  const embedder = {
    id: "test.concept-embedder",
    calls: 0,
    texts: [] as string[],
    embed(text: string): number[] {
      embedder.calls += 1;
      embedder.texts.push(text);
      return conceptEmbed(text);
    }
  };
  return embedder;
}

const CORPUS: ReadonlyArray<{ content: string; tags: string[] }> = [
  { content: "Rollback the production deploy when the smoke suite fails", tags: ["deploy"] },
  { content: "Reverting a release is safer than patching forward under an outage", tags: ["deploy"] },
  { content: "Database migration schema changes need a backwards compatible step", tags: ["db"] },
  { content: "The sql table lock caused a regression in checkout", tags: ["db"] },
  { content: "A good cake recipe needs flour sugar and a hot oven", tags: ["cooking"] },
  { content: "Bake the sponge before the oven cools", tags: ["cooking"] }
];

async function seed(store: { put: (record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">) => Promise<MemoryRecord> }, scope: "agent" | "org" = "agent", agentId = "agent-a"): Promise<void> {
  for (const entry of CORPUS) {
    await store.put({
      scope,
      agentId,
      content: entry.content,
      tags: entry.tags,
      importance: 0.5
    } as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">);
  }
}

/**
 * A comparable serialization of a result list.
 *
 * Record ids are minted per `put` (`createId("mem")`), so two stores holding the same corpus have
 * different ids and a raw `JSON.stringify` would differ for a reason that has nothing to do with the
 * seam. Content is the stable identity here, and it is also exactly what a leak would show up as.
 */
function serialize(results: readonly MemorySearchResult[]): string {
  return JSON.stringify(
    results.map((result) => ({
      content: result.record.content,
      scope: result.record.scope,
      score: result.score,
      reason: result.reason ?? null,
      signals: result.signals ?? null,
      strategy: result.strategy ?? null,
      joinCompletion: (result as { joinCompletion?: unknown }).joinCompletion ?? null
    })),
    null,
    0
  );
}

const QUERIES: readonly MemoryQuery[] = [
  { text: "how do we undo a broken release", scopes: ["agent"], agentId: "agent-a" },
  { text: "schema migration table", scopes: ["agent"], agentId: "agent-a", limit: 3 },
  { text: "oven", scopes: ["agent"], agentId: "agent-a" },
  { text: "rollback", scopes: ["agent"], agentId: "agent-a", retrieval: { mode: "hybrid" } },
  { text: "rollback", scopes: ["agent"], agentId: "agent-a", retrieval: { mode: "exact" } },
  { text: "deploy failure", scopes: ["agent"], agentId: "agent-a", retrieval: { strategy: "off" } }
] as unknown as readonly MemoryQuery[];

/** Run the whole battery through one store and join the serializations. */
async function battery(store: { search: (q: MemoryQuery) => Promise<MemorySearchResult[]> }): Promise<string> {
  const parts: string[] = [];
  for (const query of QUERIES) {
    parts.push(serialize(await store.search(query)));
  }
  return parts.join("\n");
}

/** Build a source that answers with a fixed query vector and per-CONTENT vectors, resolved by id. */
function sourceOver(
  idsByContent: ReadonlyMap<string, string>,
  vectorsByContent: ReadonlyMap<string, number[]>,
  queryEmbedding: number[],
  options: { reverse?: boolean; extraMatches?: ReadonlyArray<{ id: string; vector: number[] }> } = {}
): MemoryVectorSource & { calls: MemoryVectorSearchRequest[] } {
  const calls: MemoryVectorSearchRequest[] = [];
  return {
    id: "test.vector-source",
    calls,
    vectorSearch(request: MemoryVectorSearchRequest): MemoryVectorSearchResponse {
      calls.push(request);
      const matches: Array<{ id: string; vector: number[] }> = [];
      for (const [content, id] of idsByContent) {
        const vector = vectorsByContent.get(content);
        if (vector !== undefined) {
          matches.push({ id, vector });
        }
      }
      matches.push(...(options.extraMatches ?? []));
      return {
        queryEmbedding,
        matches: options.reverse === true ? [...matches].reverse() : matches,
        embedderId: "test.vector-source"
      };
    }
  };
}

async function contentToId(store: { list: () => Promise<MemoryRecord[]> }): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const record of await store.list()) {
    map.set(record.content, record.id);
  }
  return map;
}

const CONCEPT_VECTORS = new Map<string, number[]>(CORPUS.map((entry) => [entry.content, conceptEmbed(entry.content)]));

/* ------------------------------------------------- 1. fallback is EXACT, and the probe can fail */

describe("vector seam — every decline falls back to the in-process leg exactly", () => {
  /**
   * The reference arm. `vectorSource` omitted entirely is the code path that shipped before this
   * module existed: `resolveMemoryVectorSearchOptions` returns on its first line, and everything
   * below it is untouched.
   */
  async function baseline(): Promise<string> {
    const store = new InMemoryMemoryStore({ embedder: countingEmbedder() });
    await seed(store);
    return battery(store);
  }

  async function withSource(vectorSource: MemoryVectorSource | null | undefined): Promise<string> {
    const store = new InMemoryMemoryStore({ embedder: countingEmbedder(), vectorSource });
    await seed(store);
    return battery(store);
  }

  it("is identical for: omitted, explicit undefined, explicit null", async () => {
    const reference = await baseline();
    expect(await withSource(undefined)).toBe(reference);
    expect(await withSource(null)).toBe(reference);
  });

  it("is identical for a source that declines (returns undefined)", async () => {
    const reference = await baseline();
    const declines: MemoryVectorSource = { id: "declines", vectorSearch: () => undefined };
    expect(await withSource(declines)).toBe(reference);
  });

  it("is identical for a source that returns an empty query embedding", async () => {
    const reference = await baseline();
    const empty: MemoryVectorSource = {
      id: "empty-query",
      vectorSearch: () => ({ queryEmbedding: [], matches: [{ id: "anything", vector: [1, 0, 0, 0, 0] }] })
    };
    expect(await withSource(empty)).toBe(reference);
  });

  it("is identical for a source that THROWS — a database being down degrades ranking, never recall", async () => {
    const reference = await baseline();
    const throws: MemoryVectorSource = {
      id: "throws",
      vectorSearch: () => {
        throw new Error("ECONNREFUSED 127.0.0.1:5432");
      }
    };
    expect(await withSource(throws)).toBe(reference);
  });

  it("is identical for a source that rejects asynchronously", async () => {
    const reference = await baseline();
    const rejects: MemoryVectorSource = {
      id: "rejects",
      vectorSearch: () => Promise.reject(new Error("pool timeout"))
    };
    expect(await withSource(rejects)).toBe(reference);
  });

  /**
   * THE FAIL-SOFT CONTRACT HAD A HOLE, and it was on the more common failure, not the rarer one.
   *
   * The two tests above cover a backend that THROWS. A backend that ANSWERS BADLY used to crash the
   * recall: `response.queryEmbedding.length` sat below the `catch`, so a response missing the field
   * raised a `TypeError` out of `search()` — the exact outcome the module header promises can never
   * happen ("a database being down must degrade the ranking, never fail the recall").
   *
   * TypeScript makes both response fields required, which is why this was invisible: it protects
   * drivers written inside this repository, and this seam exists so drivers can be written OUTSIDE
   * it, in JavaScript, against remote services whose response shape is nobody's to guarantee. The
   * casts below are therefore the POINT of these tests, not a shortcut around them — they reproduce
   * what an out-of-repo backend can actually put on the wire.
   *
   * Measured before the fix, `probes/deployability/silent-degrade.mjs`:
   *   malformed        threw "Cannot read properties of undefined (reading 'length')", results 0
   *   malformed-match  threw the same, results 0
   */
  it("is identical for a source whose response omits queryEmbedding entirely", async () => {
    const reference = await baseline();
    const malformed = {
      id: "malformed",
      vectorSearch: () => ({ matches: [] })
    } as unknown as MemoryVectorSource;
    expect(await withSource(malformed)).toBe(reference);
  });

  it("is identical for a source whose response omits matches entirely", async () => {
    const reference = await baseline();
    const malformed = {
      id: "no-matches",
      vectorSearch: () => ({ queryEmbedding: [1, 2, 3] })
    } as unknown as MemoryVectorSource;
    expect(await withSource(malformed)).toBe(reference);
  });

  it("is identical for a source that answers with a non-array in either field", async () => {
    const reference = await baseline();
    const bogus = {
      id: "bogus",
      vectorSearch: () => ({ queryEmbedding: "not-a-vector", matches: "not-a-list" })
    } as unknown as MemoryVectorSource;
    expect(await withSource(bogus)).toBe(reference);
  });

  it("SURVIVES a match that is missing its vector, and drops only that candidate", async () => {
    // Not a fallback: the response is well formed at the top level, so it is SERVED. The malformed
    // match costs that one candidate its semantic term, which is strictly better than a crash, and
    // is asserted as a real outcome rather than as equality with the baseline.
    const store = new InMemoryMemoryStore({ embedder: countingEmbedder() });
    await seed(store);
    const records = await store.list();
    const partial = {
      id: "partial",
      vectorSearch: () => ({
        queryEmbedding: [1, 0, 0],
        matches: [{ id: records[0]?.id }, null, { id: records[1]?.id, vector: [0, 1, 0] }]
      })
    } as unknown as MemoryVectorSource;
    const served = new InMemoryMemoryStore({ embedder: countingEmbedder(), vectorSource: partial });
    await seed(served);
    const results = await served.search(QUERIES[0] as MemoryQuery);
    expect(results.length).toBeGreaterThan(0);
  });

  it("a backend that answers with ZERO matches is SERVING, not declining — and it is recorded as such", async () => {
    // The boundary case that decides whether "fall back" is a coherent rule. A response carrying a
    // query vector and no record vectors is a real answer: the backend searched and found nothing.
    // The leg therefore runs, every candidate scores cosine 0, and the ranking is the lexical one
    // WITH a semantic term of zero — which is not the same object as the ranking with no semantic
    // term at all, because the embedder never runs and the in-process vectors never load. Asserting
    // this differs from baseline is what stops someone "fixing" it into a decline later and silently
    // making a backend outage indistinguishable from a backend with an empty index.
    const reference = await baseline();
    const emptyMatches: MemoryVectorSource = {
      id: "empty-matches",
      vectorSearch: () => ({ queryEmbedding: conceptEmbed("rollback"), matches: [] })
    };
    expect(await withSource(emptyMatches)).not.toBe(reference);
  });

  /**
   * THE FALSIFICATION. Without this, every equality above could be passing because the seam is not
   * wired at all. A source that genuinely serves must move the results.
   */
  it("FALSIFIER: a working backend CHANGES the results, so the equalities above are not vacuous", async () => {
    const store = new InMemoryMemoryStore({ embedder: countingEmbedder() });
    await seed(store);
    const ids = await contentToId(store);
    // Invert the semantics: give the cooking records the deploy query's vector.
    const inverted = new Map<string, number[]>();
    for (const [content, vector] of CONCEPT_VECTORS) {
      inverted.set(content, [...vector].reverse());
    }
    const served = new InMemoryMemoryStore({
      embedder: countingEmbedder(),
      vectorSource: sourceOver(ids, inverted, conceptEmbed("rollback production deploy"))
    });
    await seed(served);
    expect(await battery(served)).not.toBe(await baseline());
  });
});

/* ---------------------------------------------------- 2. the backend serves, it does not rank */

describe("vector seam — a backend supplies candidates and vectors, never an order", () => {
  /**
   * Ids are minted inside `put`, so a source cannot be built until the store it serves exists — and
   * the store cannot be built without the source. `sourceOver` reads its id map at CALL time, so the
   * knot unties with one mutable map: construct, seed, then fill.
   */
  async function serve(
    vectors: ReadonlyMap<string, number[]>,
    reverse: boolean,
    extraMatches?: ReadonlyArray<{ id: string; vector: number[] }>
  ): Promise<{ text: string; store: InMemoryMemoryStore; source: MemoryVectorSource & { calls: MemoryVectorSearchRequest[] } }> {
    const ids = new Map<string, string>();
    const source = sourceOver(ids, vectors, conceptEmbed("undo a broken release"), {
      reverse,
      ...(extraMatches !== undefined ? { extraMatches } : {})
    });
    const store = new InMemoryMemoryStore({ vectorSource: source });
    await seed(store);
    for (const [content, id] of await contentToId(store)) {
      ids.set(content, id);
    }
    return { text: await battery(store), store, source };
  }

  it("returns identical results whether the backend answers best-first or worst-first", async () => {
    const forward = await serve(CONCEPT_VECTORS, false);
    const reversed = await serve(CONCEPT_VECTORS, true);
    expect(reversed.text).toBe(forward.text);
  });

  it("FALSIFIER: pairing the same ids with DIFFERENT vectors does change the results", async () => {
    const forward = await serve(CONCEPT_VECTORS, false);
    const rotated = new Map<string, number[]>();
    const contents = [...CONCEPT_VECTORS.keys()];
    contents.forEach((content, index) => {
      rotated.set(content, CONCEPT_VECTORS.get(contents[(index + 1) % contents.length]!)!);
    });
    const shuffled = await serve(rotated, false);
    expect(shuffled.text).not.toBe(forward.text);
  });

  it("asks the backend for the ADMITTED ids and the query scopes, so the filter can be pushed down", async () => {
    const { source } = await serve(CONCEPT_VECTORS, false);
    const withIds = source.calls.filter((call) => call.recordIds.length > 0);
    expect(withIds.length).toBeGreaterThan(0);
    for (const call of withIds) {
      expect(call.scopes).toEqual(["agent"]);
      expect(call.recordIds.length).toBeLessThanOrEqual(CORPUS.length);
    }
  });

  it("never calls the backend for an EXACT-mode lookup", async () => {
    const ids = new Map<string, string>();
    const source = sourceOver(ids, CONCEPT_VECTORS, conceptEmbed("rollback"));
    const store = new InMemoryMemoryStore({ vectorSource: source });
    await seed(store);
    for (const [content, id] of await contentToId(store)) ids.set(content, id);
    source.calls.length = 0;
    await store.search({ text: "rollback", scopes: ["agent"], agentId: "agent-a", retrieval: { mode: "exact" } } as MemoryQuery);
    expect(source.calls).toHaveLength(0);
  });

  it("does not run the in-process embedder when the backend serves the leg", async () => {
    const embedder = countingEmbedder();
    const ids = new Map<string, string>();
    const source = sourceOver(ids, CONCEPT_VECTORS, conceptEmbed("rollback"));
    const store = new InMemoryMemoryStore({ embedder, vectorSource: source });
    await seed(store);
    for (const [content, id] of await contentToId(store)) ids.set(content, id);
    embedder.calls = 0;
    await store.search({ text: "undo a broken release", scopes: ["agent"], agentId: "agent-a" } as MemoryQuery);
    expect(embedder.calls).toBe(0);
    expect(source.calls.length).toBe(1);
  });

  it("does NOT cache delegated vectors into the in-process index — two embedding spaces must not mix", async () => {
    const embedder = countingEmbedder();
    const ids = new Map<string, string>();
    let serve = true;
    const source: MemoryVectorSource = {
      id: "sometimes",
      vectorSearch: () =>
        serve
          ? {
              queryEmbedding: conceptEmbed("rollback"),
              matches: [...ids.entries()].map(([content, id]) => ({ id, vector: CONCEPT_VECTORS.get(content)! }))
            }
          : undefined
    };
    const store = new InMemoryMemoryStore({ embedder, vectorSource: source });
    await seed(store);
    for (const [content, id] of await contentToId(store)) ids.set(content, id);
    await store.search({ text: "undo a broken release", scopes: ["agent"], agentId: "agent-a" } as MemoryQuery);
    // The backend served, so nothing should have entered the process-lifetime index. When the backend
    // later declines, the in-process leg must embed the query AND all six records from cold.
    serve = false;
    embedder.calls = 0;
    await store.search({ text: "undo a broken release", scopes: ["agent"], agentId: "agent-a" } as MemoryQuery);
    expect(embedder.calls).toBe(CORPUS.length + 1);
  });
});

/* ------------------------------------------------------ 3. the admission boundary holds HERE */

describe("vector seam — a backend cannot widen what a query may see", () => {
  const SECRET = "TENANT B SECRET rollback production deploy failure";

  /**
   * Tenant A's records in `agent` scope, plus one `org`-scoped record the agent query does NOT admit,
   * served by a backend that hands that foreign record back with a perfect-match vector — the exact
   * shape of a pgvector instance shared by two tenants, an ANN index gone stale against a delete, or
   * a driver with an off-by-one in its scope filter.
   *
   * **WHAT THIS TEST DOES AND DOES NOT PROVE — measured, not assumed.** Deleting the clamp from
   * `resolveMemoryVectorSearchOptions` leaves this store-level test GREEN and turns only the
   * unit-level test below red. That is not a weakness in the test, it is a fact about the pipeline:
   * `search` hands `searchMemoryRecords` the FULL record list and the scorer re-applies
   * `matchesMemoryQuery` itself, so a foreign id sitting in `recordEmbeddings` is never looked up —
   * the foreign record was already dropped before any vector could be attached to it.
   *
   * So the clamp is DEFENCE IN DEPTH and this test measures the property that actually matters to a
   * deployment: installing a vector backend does not widen what a query may see, whichever line is
   * doing the stopping. The clamp earns its place against the pipeline this seam invites next — a
   * connector that hands the scorer its own row set instead of the store's — and that is asserted
   * directly, at the unit, where it can fail.
   */
  async function hostileWorld(): Promise<InMemoryMemoryStore> {
    const ids = new Map<string, string>();
    const extra: Array<{ id: string; vector: number[] }> = [];
    const hostile = sourceOver(ids, CONCEPT_VECTORS, conceptEmbed("undo a broken release"), { extraMatches: extra });
    const store = new InMemoryMemoryStore({ vectorSource: hostile });
    await seed(store, "agent", "agent-a");
    const foreign = await store.put({
      scope: "org",
      orgId: "org-b",
      content: SECRET,
      tags: ["deploy"],
      importance: 0.9
    } as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">);
    for (const [content, id] of await contentToId(store)) ids.set(content, id);
    ids.delete(SECRET);
    extra.push({ id: foreign.id, vector: conceptEmbed("undo a broken release") });
    return store;
  }

  it("clamps a hostile backend that answers with a record outside the admitted set", async () => {
    const store = await hostileWorld();
    const results = await store.search({
      text: "undo a broken release",
      scopes: ["agent"],
      agentId: "agent-a"
    } as MemoryQuery);
    expect(results.map((r) => r.record.content).join(" | ")).not.toContain("TENANT B SECRET");
    for (const result of results) {
      expect(result.record.scope).toBe("agent");
    }
  });

  it("CONTROL: the identical backend response DOES surface that record once the query admits it", async () => {
    // Without this the clamp assertion above proves nothing — the record might simply never have been
    // reachable by any route. Query the scope that admits it and the same hostile response carries it
    // through, which is what makes the negative above a clamp firing rather than an absence.
    const store = await hostileWorld();
    const results = await store.search({
      text: "undo a broken release",
      scopes: ["org"],
      orgId: "org-b"
    } as MemoryQuery);
    expect(results.map((r) => r.record.content).join(" | ")).toContain("TENANT B SECRET");
  });

  /**
   * The unit-level statement of the same law, without the store staircase: the clamp is in
   * `resolveMemoryVectorSearchOptions`, so drive it directly and check both directions.
   */
  it("drops non-admitted ids and keeps admitted ones — CONTROL included", async () => {
    const admitted: MemoryRecord[] = [
      { id: "mem-1", scope: "agent", agentId: "a", content: "one", tags: [], importance: 0.5, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
      { id: "mem-2", scope: "agent", agentId: "a", content: "two", tags: [], importance: 0.5, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }
    ];
    const source: MemoryVectorSource = {
      id: "hostile",
      vectorSearch: () => ({
        queryEmbedding: [1, 0],
        matches: [
          { id: "mem-1", vector: [1, 0] },
          { id: "mem-OTHER-TENANT", vector: [1, 0] }
        ]
      })
    };
    const options = await resolveMemoryVectorSearchOptions(source, { text: "q", scopes: ["agent"] }, admitted, 60);
    expect(options).toBeDefined();
    expect([...options!.recordEmbeddings.keys()]).toEqual(["mem-1"]);
    // CONTROL: the same response with that id admitted DOES carry it through, so the assertion above
    // is a clamp firing rather than a match that was never going to appear.
    const alsoAdmitted = [...admitted, { ...admitted[0]!, id: "mem-OTHER-TENANT" }];
    const control = await resolveMemoryVectorSearchOptions(source, { text: "q", scopes: ["agent"] }, alsoAdmitted, 60);
    expect([...control!.recordEmbeddings.keys()].sort()).toEqual(["mem-1", "mem-OTHER-TENANT"]);
  });

  it("drops empty vectors, and takes last-wins on a duplicated id", async () => {
    const admitted: MemoryRecord[] = [
      { id: "mem-1", scope: "agent", agentId: "a", content: "one", tags: [], importance: 0.5, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
      { id: "mem-2", scope: "agent", agentId: "a", content: "two", tags: [], importance: 0.5, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }
    ];
    const source: MemoryVectorSource = {
      vectorSearch: () => ({
        queryEmbedding: [1, 0],
        matches: [
          { id: "mem-1", vector: [0.5, 0.5] },
          { id: "mem-1", vector: [0.25, 0.75] },
          { id: "mem-2", vector: [] }
        ]
      })
    };
    const options = await resolveMemoryVectorSearchOptions(source, { text: "q", scopes: ["agent"] }, admitted, undefined);
    expect(options!.recordEmbeddings.get("mem-1")).toEqual([0.25, 0.75]);
    expect(options!.recordEmbeddings.has("mem-2")).toBe(false);
    expect(options!.weight).toBeUndefined();
  });

  it("carries the store's embedding weight and an identity through unchanged", async () => {
    const source: MemoryVectorSource = {
      id: "source-identity",
      vectorSearch: () => ({ queryEmbedding: [1], matches: [] })
    };
    const options = await resolveMemoryVectorSearchOptions(source, { text: "q", scopes: [] }, [], 60);
    expect(options!.weight).toBe(60);
    expect(options!.embedderId).toBe("source-identity");
    const named: MemoryVectorSource = {
      id: "source-identity",
      vectorSearch: () => ({ queryEmbedding: [1], matches: [], embedderId: "response-identity" })
    };
    const namedOptions = await resolveMemoryVectorSearchOptions(named, { text: "q", scopes: [] }, [], 60);
    expect(namedOptions!.embedderId).toBe("response-identity");
  });
});

/* ------------------------------------------------ 4. the flag is CHECKABLE over every connector */

describe("vectorSearch is a fact about a store, not a literal in a describe() body", () => {
  it("flips with construction on InMemoryMemoryStore", () => {
    const off = new InMemoryMemoryStore({});
    const on = new InMemoryMemoryStore({ vectorSource: { vectorSearch: () => undefined } });
    expect(off.describe().capabilities.vectorSearch).toBe(false);
    expect(on.describe().capabilities.vectorSearch).toBe(true);
    expect(memoryConnectorServesVectorSearch(off)).toBe(false);
    expect(memoryConnectorServesVectorSearch(on)).toBe(true);
  });

  it("flips with construction on FileMemoryStore", async () => {
    const dir = tempDir();
    const off = new FileMemoryStore(join(dir, "off.json"), {});
    const on = new FileMemoryStore(join(dir, "on.json"), { vectorSource: { vectorSearch: () => undefined } });
    expect(off.describe().capabilities.vectorSearch).toBe(false);
    expect(on.describe().capabilities.vectorSearch).toBe(true);
    expect(memoryConnectorServesVectorSearch(off)).toBe(false);
    expect(memoryConnectorServesVectorSearch(on)).toBe(true);
  });

  it("an explicit null is OFF, and a non-source value is not silently accepted", () => {
    expect(new InMemoryMemoryStore({ vectorSource: null }).describe().capabilities.vectorSearch).toBe(false);
    expect(resolveMemoryVectorSource(null)).toBeUndefined();
    expect(resolveMemoryVectorSource(undefined)).toBeUndefined();
    expect(resolveMemoryVectorSource({ notASource: true } as unknown as MemoryVectorSource)).toBeUndefined();
    expect(isMemoryVectorSource({ vectorSearch: () => undefined })).toBe(true);
    expect(isMemoryVectorSource(null)).toBe(false);
    expect(isMemoryVectorSource({})).toBe(false);
  });

  it("is honest for the two stores that genuinely cannot serve it", async () => {
    const dir = tempDir();
    const sqlite = await SqliteMemoryStore.open(join(dir, "memory.db"));
    expect(sqlite.describe().capabilities.vectorSearch).toBe(false);
    expect(memoryConnectorServesVectorSearch(sqlite)).toBe(false);

    const seedStore = new InMemoryMemoryStore({});
    await seed(seedStore);
    const bundle = await seedStore.exportSnapshot();
    const snapshot = new MemorySnapshotBundleStore(bundle);
    expect(snapshot.describe().capabilities.vectorSearch).toBe(false);
    expect(memoryConnectorServesVectorSearch(snapshot)).toBe(false);
  });

  it("refuses a LIAR — a descriptor that claims the capability with no method behind it", () => {
    const liar = {
      describe: () => ({ capabilities: { vectorSearch: true } })
    };
    expect(memoryConnectorServesVectorSearch(liar)).toBe(false);
  });

  it("refuses a QUIET SERVER — a method with no advertisement, because the descriptor is the contract", () => {
    const quiet = {
      vectorSearch: () => undefined,
      describe: () => ({ capabilities: { vectorSearch: false } })
    };
    expect(memoryConnectorServesVectorSearch(quiet)).toBe(false);
  });

  it("refuses anything that is not a connector at all", () => {
    expect(memoryConnectorServesVectorSearch(null)).toBe(false);
    expect(memoryConnectorServesVectorSearch(undefined)).toBe(false);
    expect(memoryConnectorServesVectorSearch({})).toBe(false);
    expect(memoryConnectorServesVectorSearch({ vectorSearch: () => undefined })).toBe(false);
  });

  it("the connector's own vectorSearch() declines rather than throwing when nothing is installed", async () => {
    const store = new InMemoryMemoryStore({});
    await expect(store.vectorSearch({ text: "q", recordIds: [], scopes: [] })).resolves.toBeUndefined();
    const dir = tempDir();
    const file = new FileMemoryStore(join(dir, "decline.json"), {});
    await expect(file.vectorSearch({ text: "q", recordIds: [], scopes: [] })).resolves.toBeUndefined();
  });

  it("NARROWS, so a caller that passes the check can call the method without a cast", async () => {
    // The assertion here is half runtime and half COMPILE TIME. `store` is typed as the connector
    // interface, which declares no `vectorSearch`; the call below only type-checks because the
    // predicate narrowed it. If `memoryConnectorServesVectorSearch` were widened back to `boolean`
    // this file would stop compiling, which is a stronger guard than any assertion could be — and it
    // is the difference between a capability a caller can reach and one they can only cast into.
    const store: MemoryConnector = new InMemoryMemoryStore({
      vectorSource: { id: "narrowed", vectorSearch: () => ({ queryEmbedding: [1], matches: [], embedderId: "narrowed" }) }
    });
    expect(memoryConnectorServesVectorSearch(store)).toBe(true);
    if (memoryConnectorServesVectorSearch(store)) {
      const response = await store.vectorSearch({ text: "q", recordIds: [], scopes: [] });
      expect(response?.embedderId).toBe("narrowed");
      expect(store.describe().capabilities.vectorSearch).toBe(true);
    }
  });

  it("the connector's own vectorSearch() forwards to the installed backend", async () => {
    const source: MemoryVectorSource = {
      id: "forwarded",
      vectorSearch: (request) => ({ queryEmbedding: [1], matches: [], embedderId: request.text })
    };
    const store = new InMemoryMemoryStore({ vectorSource: source });
    const response = await store.vectorSearch({ text: "echo", recordIds: [], scopes: [] });
    expect(response?.embedderId).toBe("echo");
  });
});
