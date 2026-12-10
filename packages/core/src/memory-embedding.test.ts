import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, searchMemoryRecords } from "./index.js";
import type { MemoryQuery, MemoryRecord, MemoryScope } from "./types.js";
import {
  buildMemoryEmbeddingIndex,
  cosineSimilarity,
  memoryRecordEmbeddingText,
  type MemoryEmbedder
} from "@omega/memory/machinery";

/**
 * Deterministic, network-free embedder for tests.
 *
 * It maps CONCEPTS to shared basis dimensions so that synonyms land on the same
 * axis (e.g. "rollback" and "revert" both project onto the "undo-deploy"
 * dimension). Raw per-token hashing would make synonyms orthogonal and cosine
 * could never capture a paraphrase — so this concept map is what makes the
 * semantic case real rather than a coincidence.
 */
const CONCEPT_DIMENSIONS: ReadonlyArray<readonly string[]> = [
  // dim 0: undoing a bad deploy
  ["rollback", "revert", "roll", "back", "undo", "reverting", "reverted", "rolling"],
  // dim 1: production deployment
  ["deploy", "deployment", "release", "ship", "production", "prod", "shipping"],
  // dim 2: failure / breakage
  ["fail", "failure", "failed", "broke", "broken", "regression", "outage", "incident"],
  // dim 3: database / migration
  ["database", "db", "migration", "schema", "sql", "table"],
  // dim 4: cooking / unrelated distractor topic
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

const conceptEmbedder: MemoryEmbedder = {
  id: "test.concept-embedder",
  embed: (text: string) => conceptEmbed(text)
};

function record(id: string, content: string, tags: string[] = []): MemoryRecord {
  return {
    id,
    scope: "agent" as MemoryScope,
    agentId: "agent-fixture",
    content,
    tags,
    importance: 0.5,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

describe("cosineSimilarity", () => {
  it("returns 0 for empty, mismatched, or zero-magnitude vectors", () => {
    expect(cosineSimilarity([], [])).toBe(0);
    expect(cosineSimilarity([1, 2], [1])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
  });

  it("returns 1 for identical direction and lower for divergent", () => {
    expect(cosineSimilarity([1, 0, 0], [2, 0, 0])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
  });
});

describe("semantic memory retrieval (embedding hybrid)", () => {
  // The RIGHT answer is a paraphrase of the query (shares concepts, NOT literal words).
  const right = record(
    "right",
    "When a production deployment breaks, revert it immediately to the previous build.",
    ["operations"]
  );
  // The DISTRACTOR shares MORE literal tokens with the query but is the wrong topic.
  const distractor = record(
    "distractor",
    "How to rollback a database migration that you applied to the rollback table.",
    ["rollback", "database", "migration"]
  );
  // The query uses "rollback" + "release" literally; lexically it matches the distractor more.
  const query: MemoryQuery = {
    text: "How do I rollback a bad release?",
    scopes: ["agent"],
    agentId: "agent-fixture",
    retrieval: { mode: "hybrid" }
  };

  it("lexical-only path ranks the literal-token distractor above the paraphrase", () => {
    const results = searchMemoryRecords([right, distractor], query);
    const ids = results.map((result) => result.record.id);
    // Lexical hybrid is fooled: the distractor (matching 'rollback'/'database'/'migration'
    // tokens and tags) outranks the true semantic match.
    expect(ids[0]).toBe("distractor");
  });

  it("embedding-priority weight ranks the paraphrased record first over a strong lexical distractor", async () => {
    const recordEmbeddings = await buildMemoryEmbeddingIndex([right, distractor], conceptEmbedder);
    const queryEmbedding = conceptEmbed(query.text);
    // The default embedding weight treats cosine as a booster, not an override, so a
    // record sharing many literal tokens + tags can still out-rank a paraphrase. An
    // embedding-priority weight is the retrieval mode for semantic-first recall: here
    // the paraphrase (cosine ~0.95 to the query concepts) must beat the lexical
    // distractor (cosine ~0.39) despite the distractor's much stronger token overlap.
    const results = searchMemoryRecords([right, distractor], query, {
      queryEmbedding,
      recordEmbeddings,
      embedderId: conceptEmbedder.id,
      weight: 25
    });
    expect(results[0]!.record.id).toBe("right");
    // Lexical signal is retained as a component: the distractor still appears.
    expect(results.map((r) => r.record.id)).toContain("distractor");
    // Diagnostics surface the embedding contribution via the existing signals field.
    expect(typeof results[0]!.signals?.embeddingCosine).toBe("number");
    expect(results[0]!.signals?.embedderId).toBe("test.concept-embedder");
  });

  it("surfaces a paraphrase with ZERO lexical overlap (re-admitted before the score filter)", async () => {
    // This query shares NO literal tokens with the right record's content.
    // Shares NO literal tokens with the right record's content; the synonyms
    // project onto the same concept dimensions, not the same words.
    const semanticOnlyQuery: MemoryQuery = {
      text: "undo broken shipping prod",
      scopes: ["agent"],
      agentId: "agent-fixture",
      retrieval: { mode: "hybrid" }
    };
    // Lexical-only: the right record has no matching tokens, so it is dropped entirely.
    const lexical = searchMemoryRecords([right], semanticOnlyQuery);
    expect(lexical).toHaveLength(0);

    // Embedding path: cosine alone re-admits and surfaces it.
    const recordEmbeddings = await buildMemoryEmbeddingIndex([right], conceptEmbedder);
    const semantic = searchMemoryRecords([right], semanticOnlyQuery, {
      queryEmbedding: conceptEmbed(semanticOnlyQuery.text),
      recordEmbeddings
    });
    expect(semantic.map((r) => r.record.id)).toContain("right");
  });

  it("default (no embedder) output is byte-identical to the baseline", () => {
    const baseline = searchMemoryRecords([right, distractor], query);
    const withUndefinedEmbedding = searchMemoryRecords([right, distractor], query, undefined);
    expect(withUndefinedEmbedding).toEqual(baseline);
  });
});

describe("InMemoryMemoryStore semantic retrieval is opt-in", () => {
  // No literal token overlap with the seeded deploy record (concept synonyms only).
  const queryText = "undo broken shipping prod";

  async function seed(store: InMemoryMemoryStore): Promise<void> {
    await store.put({
      scope: "agent",
      agentId: "agent-fixture",
      content: "When a production deployment breaks, revert it immediately.",
      tags: [],
      importance: 0.5
    });
    // The distractor previously omitted `importance` via a cast; the scorer read that as 0, and the
    // loader would have DROPPED the record entirely (D2). `importance: 0` states the value the fixture
    // always effectively had, so both assertions below are unchanged while the record stays loadable.
    await store.put({
      scope: "agent",
      agentId: "agent-fixture",
      content: "A cake recipe: bake flour and sugar in the oven.",
      tags: ["recipe"],
      importance: 0
    });
  }

  it("default store: refreshRetrievalIndex is a no-op and search stays lexical", async () => {
    const store = new InMemoryMemoryStore();
    await seed(store);
    const indexed = await store.refreshRetrievalIndex();
    expect(indexed).toBe(0);
    const results = await store.search({ text: queryText, scopes: ["agent"], agentId: "agent-fixture", retrieval: { mode: "hybrid" } });
    // No lexical overlap with the deploy record -> nothing surfaces.
    expect(results).toHaveLength(0);
  });

  it("embedder-configured store: refreshRetrievalIndex populates and search surfaces the paraphrase", async () => {
    const store = new InMemoryMemoryStore({ embedder: conceptEmbedder });
    await seed(store);
    const indexed = await store.refreshRetrievalIndex();
    expect(indexed).toBe(2);
    const results = await store.search({ text: queryText, scopes: ["agent"], agentId: "agent-fixture", retrieval: { mode: "hybrid" } });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.record.content).toContain("revert it immediately");
  });
});

describe("memoryRecordEmbeddingText", () => {
  it("includes tags when present and content alone otherwise", () => {
    expect(memoryRecordEmbeddingText(record("a", "hello", ["x", "y"]))).toBe("hello x y");
    expect(memoryRecordEmbeddingText(record("b", "hello"))).toBe("hello");
  });
});
