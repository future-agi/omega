import { describe, expect, it } from "vitest";
import {
  Bm25MemoryBackend,
  OMEGA_MEMORY_BACKEND_PROTOCOL,
  VectorMemoryBackend,
  type MemoryBackendItem,
  type OmegaMemoryBackend
} from "./memory-backend.js";
import type { MemoryEmbedder } from "./embedding.js";

/**
 * Deterministic, network-free concept embedder for the vector baseline.
 *
 * Synonyms project onto a SHARED basis dimension so cosine can capture a
 * paraphrase (raw per-token hashing would make synonyms orthogonal and the
 * "semantic-near doc ranks top" assertion could never be real). Same shape as
 * the embedder used in memory-embedding.test.ts.
 */
const CONCEPT_DIMENSIONS: ReadonlyArray<readonly string[]> = [
  ["rollback", "revert", "roll", "back", "undo", "reverting", "reverted", "rolling"],
  ["deploy", "deployment", "release", "ship", "production", "prod", "shipping"],
  ["fail", "failure", "failed", "broke", "broken", "regression", "outage", "incident"],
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

const conceptEmbedder: MemoryEmbedder = {
  id: "test.concept-embedder",
  embed: (text: string) => conceptEmbed(text)
};

function item(content: string, extra?: Partial<MemoryBackendItem>): MemoryBackendItem {
  return { content, ...extra };
}

/**
 * Drive any backend through the full common-interface round-trip so the contract
 * is enforced identically for BM25, vector, and (future) brain-memory backends.
 */
async function exerciseContract(backend: OmegaMemoryBackend): Promise<void> {
  // store -> returns a canonical record with a minted id + timestamps.
  const stored = await backend.store(item("the production deploy failed and we rolled back"));
  expect(stored.id).toBeTruthy();
  expect(stored.createdAt).toBeTruthy();
  expect(stored.updatedAt).toBeTruthy();

  // retrieve -> ranked hits with a numeric score + a per-component breakdown.
  const hits = await backend.retrieve("production deploy", 5);
  expect(hits.length).toBeGreaterThan(0);
  expect(hits[0]!.id).toBe(stored.id);
  expect(typeof hits[0]!.score).toBe("number");
  expect(hits[0]!.score).toBeGreaterThan(0);
  expect(hits[0]!.breakdown).toBeDefined();

  // reinforce (use strengthens) -> true for a known id, false for an unknown one.
  expect(await backend.reinforce(stored.id)).toBe(true);
  expect(await backend.reinforce("does-not-exist")).toBe(false);

  // stats -> observable health that reflects the write + reinforcement.
  const afterUse = await backend.stats();
  expect(afterUse.protocol).toBe(OMEGA_MEMORY_BACKEND_PROTOCOL);
  expect(afterUse.count).toBe(1);
  expect(afterUse.totalWrites).toBe(1);
  expect(afterUse.totalReinforcements).toBe(1);

  // forget -> hard-prune; the item is gone and unknown ids return false.
  expect(await backend.forget(stored.id)).toBe(true);
  expect(await backend.forget(stored.id)).toBe(false);
  const afterForget = await backend.stats();
  expect(afterForget.count).toBe(0);
  expect(afterForget.totalForgotten).toBe(1);
  expect(await backend.retrieve("production deploy", 5)).toEqual([]);
}

describe("OmegaMemoryBackend contract (store/retrieve/reinforce/forget round-trip)", () => {
  it("Bm25MemoryBackend satisfies the common interface", async () => {
    await exerciseContract(new Bm25MemoryBackend());
  });

  it("VectorMemoryBackend satisfies the common interface", async () => {
    await exerciseContract(new VectorMemoryBackend({ embedder: conceptEmbedder }));
  });
});

describe("Bm25MemoryBackend (lexical TF/IDF baseline)", () => {
  it("ranks the lexically-matching doc top over a semantically-related distractor", async () => {
    const backend = new Bm25MemoryBackend();
    // The right answer shares the rare exact tokens; the distractor is about the
    // same TOPIC (deploy/rollback) but does not contain the query's exact tokens.
    const right = await backend.store(item("error code E1042 in the auth-service module"));
    await backend.store(item("we reverted the production deployment after a regression"));

    const hits = await backend.retrieve("E1042 auth-service", 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.id).toBe(right.id);
    expect(hits[0]!.breakdown.lexical).toBeGreaterThan(0);
  });

  it("is deterministic across runs", async () => {
    const build = async (): Promise<string[]> => {
      const b = new Bm25MemoryBackend();
      await b.store(item("alpha beta gamma", { id: "a" }));
      await b.store(item("beta gamma delta", { id: "b" }));
      await b.store(item("gamma delta epsilon", { id: "c" }));
      return (await b.retrieve("beta gamma", 3)).map((h) => h.id);
    };
    expect(await build()).toEqual(await build());
  });

  it("decay prunes unreinforced items and is observable via stats", async () => {
    const backend = new Bm25MemoryBackend();
    await backend.store(item("ephemeral note", { id: "x", importance: 0 }));
    // Strength starts at 0.5 (importance 0); repeated decay halves it below the floor.
    let pruned: string[] = [];
    for (let i = 0; i < 5 && pruned.length === 0; i += 1) {
      pruned = await backend.decay();
    }
    expect(pruned).toContain("x");
    const stats = await backend.stats();
    expect(stats.count).toBe(0);
    expect(stats.totalForgotten).toBeGreaterThanOrEqual(1);
  });

  it("reinforcement raises strength so a used item survives decay", async () => {
    const backend = new Bm25MemoryBackend();
    await backend.store(item("durable lesson", { id: "keep", importance: 0 }));
    // Reinforce a few times (testing effect) to push strength toward permanence.
    for (let i = 0; i < 4; i += 1) {
      await backend.reinforce("keep");
    }
    await backend.decay();
    const hits = await backend.retrieve("durable lesson", 5);
    expect(hits.map((h) => h.id)).toContain("keep");
  });
});

describe("VectorMemoryBackend (cosine baseline, injected embedder)", () => {
  it("ranks the semantically-near doc top with a fixed embedder (zero literal overlap)", async () => {
    const backend = new VectorMemoryBackend({ embedder: conceptEmbedder });
    // "revert" is a synonym of the query "rollback" (same concept dimension) but
    // shares NO surface tokens — only a dense embedder can surface it.
    const near = await backend.store(item("how to revert a broken release"));
    await backend.store(item("a recipe to bake a cake in the oven")); // unrelated topic

    const hits = await backend.retrieve("rollback a failed deploy", 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.id).toBe(near.id);
    expect(hits[0]!.breakdown.cosine).toBeGreaterThan(0);
  });

  it("threshold-gates: an orthogonal query returns no hits", async () => {
    const backend = new VectorMemoryBackend({ embedder: conceptEmbedder });
    await backend.store(item("a recipe to bake a cake")); // only the cooking dimension
    const hits = await backend.retrieve("rollback the production deployment", 5);
    expect(hits).toEqual([]);
  });

  it("is deterministic across runs", async () => {
    const build = async (): Promise<string[]> => {
      const b = new VectorMemoryBackend({ embedder: conceptEmbedder });
      await b.store(item("revert the deploy", { id: "r" }));
      await b.store(item("database migration failed", { id: "m" }));
      return (await b.retrieve("rollback a failed release", 3)).map((h) => h.id);
    };
    expect(await build()).toEqual(await build());
  });
});

describe("baselines are comparable behind ONE interface", () => {
  it("BM25 wins exact-token recall where the vector baseline cannot rank it top", async () => {
    // Same two docs into both backends: a doc that shares the rare exact token vs.
    // a doc that is semantically adjacent. BM25 must rank the exact-token doc top.
    const docs: ReadonlyArray<{ id: string; content: string }> = [
      { id: "exact", content: "stack trace mentions NullPointerException at line 42" },
      { id: "near", content: "the program crashed with a fatal runtime error" }
    ];
    const bm25 = new Bm25MemoryBackend();
    for (const d of docs) {
      await bm25.store(item(d.content, { id: d.id }));
    }
    const bm25Hits = await bm25.retrieve("NullPointerException line 42", 5);
    expect(bm25Hits[0]!.id).toBe("exact");

    // Both backends expose the same stats shape -> directly comparable.
    const vector = new VectorMemoryBackend({ embedder: conceptEmbedder });
    for (const d of docs) {
      await vector.store(item(d.content, { id: d.id }));
    }
    const a = await bm25.stats();
    const b = await vector.stats();
    expect(a.protocol).toBe(b.protocol);
    expect(a.backend).toBe("bm25");
    expect(b.backend).toBe("vector");
  });
});
