import { describe, expect, it } from "vitest";
import {
  Bm25MemoryBackend,
  OMEGA_MEMORY_BACKEND_PROTOCOL,
  VectorMemoryBackend,
  type MemoryBackendItem,
  type OmegaMemoryBackend
} from "@omega/memory/machinery";
import {
  BrainMemoryBackend,
  OMEGA_BRAIN_MEMORY_PROTOCOL,
  embeddingSimilarityPort,
  lexicalSimilarityPort
} from "./brain-memory.js";
import type { MemoryEmbedder } from "@omega/memory/machinery";

/**
 * Deterministic, network-free concept embedder — IDENTICAL to the one in
 * memory-backend.test.ts so the brain backend's relevance term and the vector
 * baseline share the SAME embedder (an apples-to-apples head-to-head). Synonyms
 * project onto a shared basis dimension so cosine can capture a paraphrase.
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

/** A controllable clock so base-level power-law decay is exact and deterministic. */
function fakeClock(start: number): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    }
  };
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// ===========================================================================
// 1. The brain backend satisfies the SAME common interface as the baselines.
// ===========================================================================

async function exerciseContract(backend: OmegaMemoryBackend): Promise<void> {
  const stored = await backend.store(item("the production deploy failed and we rolled back"));
  expect(stored.id).toBeTruthy();
  expect(stored.createdAt).toBeTruthy();

  const hits = await backend.retrieve("production deploy", 5);
  expect(hits.length).toBeGreaterThan(0);
  expect(hits[0]!.id).toBe(stored.id);
  expect(typeof hits[0]!.score).toBe("number");
  expect(hits[0]!.score).toBeGreaterThan(0);
  expect(hits[0]!.breakdown).toBeDefined();

  expect(await backend.reinforce(stored.id)).toBe(true);
  expect(await backend.reinforce("does-not-exist")).toBe(false);

  const afterUse = await backend.stats();
  expect(afterUse.protocol).toBe(OMEGA_MEMORY_BACKEND_PROTOCOL);
  expect(afterUse.count).toBe(1);
  expect(afterUse.totalWrites).toBe(1);
  expect(afterUse.totalReinforcements).toBe(1);

  expect(await backend.forget(stored.id)).toBe(true);
  expect(await backend.forget(stored.id)).toBe(false);
  const afterForget = await backend.stats();
  expect(afterForget.count).toBe(0);
  expect(afterForget.totalForgotten).toBe(1);
  expect(await backend.retrieve("production deploy", 5)).toEqual([]);
}

describe("BrainMemoryBackend (omega-brain-memory/v0) common-interface contract", () => {
  it("has a versioned protocol constant", () => {
    expect(OMEGA_BRAIN_MEMORY_PROTOCOL).toBe("omega-brain-memory/v0");
  });

  it("implements OmegaMemoryBackend (store/retrieve/reinforce/forget/decay/stats)", async () => {
    await exerciseContract(new BrainMemoryBackend({ now: fakeClock(1_000_000).now }));
  });

  it("tears down old tag and association indexes before a same-id replacement", async () => {
    const backend = new BrainMemoryBackend({
      now: fakeClock(1_000_000).now,
      weights: { wBase: 0, wSpread: 1, wRel: 0, wImp: 0 },
      tau: 0.01
    });
    await backend.store(item("old target", { id: "target", tags: ["oldscope"] }));
    await backend.store(item("old neighbour", { id: "neighbour", tags: ["oldscope"] }));

    await backend.store(item("replacement", { id: "target", tags: ["newscope"] }));

    expect((await backend.retrieve("oldscope", 10)).map((hit) => hit.id)).not.toContain("target");
    expect((await backend.retrieve("newscope", 10)).map((hit) => hit.id)).toContain("target");
    const neighbour = backend.exportState().entries.find((entry) => entry.record.id === "neighbour");
    expect(neighbour?.assocEdges.some(([id]) => id === "target")).toBe(false);
  });

  it("is deterministic across runs (injected clock + injected similarity)", async () => {
    const build = async (): Promise<Array<{ id: string; score: number }>> => {
      const b = new BrainMemoryBackend({
        now: fakeClock(5_000_000).now,
        similarity: embeddingSimilarityPort(conceptEmbedder)
      });
      await b.store(item("revert the deploy", { id: "r", tags: ["deploy"] }));
      await b.store(item("database migration failed", { id: "m", tags: ["db"] }));
      return (await b.retrieve("rollback a failed release", 3)).map((h) => ({
        id: h.id,
        score: h.score
      }));
    };
    expect(await build()).toEqual(await build());
  });

  it("reports the brain backend id and reflects writes/reinforcements in stats", async () => {
    const b = new BrainMemoryBackend({ now: fakeClock(1).now });
    await b.store(item("a", { id: "a" }));
    await b.store(item("b", { id: "b" }));
    await b.reinforce("a");
    const s = await b.stats();
    expect(s.backend).toBe("brain");
    expect(s.count).toBe(2);
    expect(s.totalWrites).toBe(2);
    expect(s.totalReinforcements).toBe(1);
  });
});

// ===========================================================================
// 2. HEAD-TO-HEAD: brain vs BM25 vs vector on queries DESIGNED to need the
//    brain dynamics. Same corpus + same embedder into all three.
// ===========================================================================

describe("HEAD-TO-HEAD: brain-memory vs BM25 vs vector", () => {
  // -------------------------------------------------------------------------
  // (a) RECENCY-SENSITIVE: a freshly-reinforced item must outrank a STALE item
  //     that is just as (or more) lexically/semantically similar. BM25 and
  //     vector have no clock -> they cannot prefer the fresh one. Brain wins.
  // -------------------------------------------------------------------------
  it("(a) recency: brain ranks the fresh item over an equally-similar stale one; BM25/vector cannot", async () => {
    const clock = fakeClock(1_000_000_000_000);

    // Two items with IDENTICAL relevant content (same lexical + same embedding),
    // so a stateless ranker MUST tie/lose — only recency can break it.
    const stale = item("the production deployment was rolled back after a failure", {
      id: "stale",
      tags: ["deploy", "rollback"]
    });
    const fresh = item("the production deployment was rolled back after a failure", {
      id: "fresh",
      tags: ["deploy", "rollback"]
    });

    // --- BM25: no notion of time. Both docs identical -> deterministic tiebreak
    //     by id, NOT by recency. It cannot put the fresh one first. ---
    const bm25 = new Bm25MemoryBackend();
    await bm25.store(stale);
    await bm25.store(fresh);
    const bm25Hits = await bm25.retrieve("rolled back the production deployment", 2);
    // Identical lexical score -> id tiebreak -> "fresh" < "stale" alphabetically,
    // so BM25 happens to put fresh first BY ID LUCK, not by recency. Prove it is
    // luck: the scores are equal (no recency signal at all).
    expect(bm25Hits[0]!.score).toBeCloseTo(bm25Hits[1]!.score, 6);

    // --- vector: same — identical embeddings -> identical cosine, no recency. ---
    const vector = new VectorMemoryBackend({ embedder: conceptEmbedder });
    await vector.store(stale);
    await vector.store(fresh);
    const vecHits = await vector.retrieve("rolled back the production deployment", 2);
    expect(vecHits[0]!.score).toBeCloseTo(vecHits[1]!.score, 6);

    // --- brain: store stale FIRST (long ago), let time pass, store fresh now and
    //     reinforce it (spaced repetition). Base-level recency*frequency lifts the
    //     fresh item ABOVE the stale one, by SCORE, not just tiebreak. ---
    const brain = new BrainMemoryBackend({
      now: clock.now,
      similarity: embeddingSimilarityPort(conceptEmbedder)
    });
    await brain.store(stale); // encoded at T0
    clock.advance(30 * DAY); // 30 days pass; the stale trace's base-level decays
    await brain.store(fresh); // encoded now
    await brain.reinforce("fresh"); // a recent, repeated use (testing effect)

    const brainHits = await brain.retrieve("rolled back the production deployment", 2);
    expect(brainHits[0]!.id).toBe("fresh");
    // The win is by SCORE (a real ranking decision), not an id tiebreak.
    expect(brainHits[0]!.score).toBeGreaterThan(brainHits[1]!.score);
    // And the fresh item's base-level term is strictly higher than the stale one's.
    const freshHit = brainHits.find((h) => h.id === "fresh")!;
    const staleHit = brainHits.find((h) => h.id === "stale")!;
    expect(freshHit.breakdown.baseLevel!).toBeGreaterThan(staleHit.breakdown.baseLevel!);
  });

  // -------------------------------------------------------------------------
  // (b) ASSOCIATIVE / MULTI-HOP: the right item shares NO query terms and has
  //     ~zero embedding similarity, but is associatively LINKED to a query-
  //     matching anchor. Brain completes the pattern via spreading activation;
  //     BM25 and vector miss it entirely (no overlap to score).
  // -------------------------------------------------------------------------
  it("(b) associative: brain completes a multi-hop link BM25/vector cannot reach", async () => {
    // Anchor matches the query lexically + semantically (shares the "deploy" tag).
    // Target is the real answer but is about an UNRELATED surface topic ("the
    // intern's recipe notebook") with ZERO overlap with the query — its only path
    // is the association edge to the anchor.
    const anchor = item("the production deploy on friday", {
      id: "anchor",
      tags: ["deploy", "incident-7"]
    });
    const target = item("the intern's recipe notebook holds the oncall passphrase", {
      id: "target",
      tags: ["incident-7"] // co-occurs with anchor under the same incident index
    });
    const decoy = item("an unrelated note about quarterly budget planning", {
      id: "decoy",
      tags: ["finance"]
    });

    const query = "deploy"; // only the anchor matches this lexically/semantically.

    // --- BM25: "deploy" hits only the anchor; the target shares no token. ---
    const bm25 = new Bm25MemoryBackend();
    for (const d of [anchor, target, decoy]) await bm25.store(d);
    const bm25Hits = await bm25.retrieve(query, 5);
    expect(bm25Hits.map((h) => h.id)).not.toContain("target"); // MISS

    // --- vector: "deploy" embeds onto the deploy dimension; the target's text
    //     ("recipe notebook ... passphrase") has ~no overlap on that dimension. ---
    const vector = new VectorMemoryBackend({ embedder: conceptEmbedder });
    for (const d of [anchor, target, decoy]) await vector.store(d);
    const vecHits = await vector.retrieve(query, 5);
    expect(vecHits.map((h) => h.id)).not.toContain("target"); // MISS

    // --- brain: the shared "incident-7" tag wired an association edge between the
    //     anchor and the target at store time. The query "deploy" seeds the anchor;
    //     spreading activation hops the edge and SURFACES the target — pattern
    //     completion from a partial cue. ---
    const brain = new BrainMemoryBackend({
      now: fakeClock(1).now,
      similarity: embeddingSimilarityPort(conceptEmbedder)
    });
    for (const d of [anchor, target, decoy]) await brain.store(d);
    const brainHits = await brain.retrieve(query, 5);
    const brainIds = brainHits.map((h) => h.id);
    expect(brainIds).toContain("target"); // COMPLETION — brain reaches it.
    // The target ranks above the irrelevant decoy (the spreading signal is real).
    expect(brainIds.indexOf("target")).toBeLessThan(
      brainIds.indexOf("decoy") === -1 ? Number.POSITIVE_INFINITY : brainIds.indexOf("decoy")
    );
    // And the target's win is carried by the spreading term, not relevance.
    const targetHit = brainHits.find((h) => h.id === "target")!;
    expect(targetHit.breakdown.spreading!).toBeGreaterThan(0);
    expect(targetHit.breakdown.partialMatch!).toBe(0); // zero lexical/embedding overlap
  });

  // -------------------------------------------------------------------------
  // (c) PURE-SIMILARITY: a paraphrase query where similarity alone suffices.
  //     HONEST: brain does NOT beat vector here — it TIES (returns the same
  //     top item), because relevance is just one of brain's terms and it uses
  //     the SAME embedder. We do not overclaim.
  // -------------------------------------------------------------------------
  it("(c) pure-similarity: brain TIES the vector baseline (honest — no overclaim)", async () => {
    // Paraphrase: query "rollback a failed deploy" vs item "how to revert a broken
    // release" — synonyms only, zero literal token overlap. The cooking note is the
    // distractor. Both backends use the SAME concept embedder.
    const near = item("how to revert a broken release", { id: "near" });
    const far = item("a recipe to bake a cake in the oven", { id: "far" });
    const query = "rollback a failed deploy";

    const vector = new VectorMemoryBackend({ embedder: conceptEmbedder });
    await vector.store(near);
    await vector.store(far);
    const vecTop = (await vector.retrieve(query, 5))[0]!.id;
    expect(vecTop).toBe("near"); // vector gets the paraphrase right.

    const brain = new BrainMemoryBackend({
      now: fakeClock(1).now,
      similarity: embeddingSimilarityPort(conceptEmbedder)
    });
    await brain.store(near);
    await brain.store(far);
    const brainTop = (await brain.retrieve(query, 5))[0]!.id;

    // TIE: brain selects the same top item the vector baseline does. It neither
    // beats nor loses where pure similarity is the whole story.
    expect(brainTop).toBe(vecTop);
    expect(brainTop).toBe("near");
  });
});

// ===========================================================================
// 3. Brain dynamics in isolation (the mechanisms behind the head-to-head wins).
// ===========================================================================

describe("BrainMemoryBackend dynamics", () => {
  it("reinforcement (spaced repetition) raises base-level so a used item survives decay", async () => {
    const brain = new BrainMemoryBackend({ now: fakeClock(1).now });
    await brain.store(item("durable lesson", { id: "keep", importance: 0 }));
    for (let i = 0; i < 4; i += 1) await brain.reinforce("keep");
    await brain.decay();
    const hits = await brain.retrieve("durable lesson", 5);
    expect(hits.map((h) => h.id)).toContain("keep");
  });

  it("decay prunes an unreinforced low-importance trace and is observable via stats", async () => {
    const brain = new BrainMemoryBackend({ now: fakeClock(1).now });
    await brain.store(item("ephemeral note", { id: "x", importance: 0 }));
    let pruned: string[] = [];
    for (let i = 0; i < 6 && pruned.length === 0; i += 1) {
      pruned = await brain.decay();
    }
    expect(pruned).toContain("x");
    const s = await brain.stats();
    expect(s.count).toBe(0);
    expect(s.totalForgotten).toBeGreaterThanOrEqual(1);
  });

  it("tracks CLS tiers (working/episodic/semantic) from metadata.kind", async () => {
    const brain = new BrainMemoryBackend({ now: fakeClock(1).now });
    await brain.store(item("w", { id: "w", metadata: { kind: "working" } }));
    await brain.store(item("e", { id: "e" })); // default tier = episodic
    await brain.store(item("s", { id: "s", metadata: { kind: "semantic" } }));
    expect(brain.tierCounts()).toEqual({ working: 1, episodic: 1, semantic: 1 });
  });

  it("explicit associate() adds a spreading signal that lifts a linked item's score", async () => {
    const make = (): BrainMemoryBackend =>
      new BrainMemoryBackend({ now: fakeClock(1).now });

    // Baseline: no link. "b" shares no tag/token with the query "deploy", so it
    // has zero relevance AND zero spreading — only the floor base-level term.
    const before = make();
    await before.store(item("the deploy", { id: "a", tags: ["deploy"] }));
    await before.store(item("unrelated surface words entirely", { id: "b" }));
    const beforeHits = await before.retrieve("deploy", 5);
    const beforeB = beforeHits.find((h) => h.id === "b")!;
    expect(beforeB.breakdown.spreading).toBe(0);

    // With an explicit association, the "deploy" cue seeds "a" and spreading hops
    // the edge into "b" — the spreading term becomes positive and "b"'s composite
    // score strictly increases (pattern completion via the association graph).
    const after = make();
    await after.store(item("the deploy", { id: "a", tags: ["deploy"] }));
    await after.store(item("unrelated surface words entirely", { id: "b" }));
    expect(after.associate("a", "b")).toBe(true);
    expect(after.associate("a", "missing")).toBe(false);
    const afterHits = await after.retrieve("deploy", 5);
    const afterB = afterHits.find((h) => h.id === "b")!;
    expect(afterB.breakdown.spreading!).toBeGreaterThan(0);
    expect(afterB.score).toBeGreaterThan(beforeB.score);
  });

  it("consolidate() proposes episodic -> semantic abstraction without mutating the store", async () => {
    const brain = new BrainMemoryBackend({ now: fakeClock(1).now });
    // Three closely-related episodic traces (shared tags) -> one abstraction cluster.
    await brain.store(item("deploy A failed and was rolled back", { id: "e1", tags: ["deploy", "rollback"] }));
    await brain.store(item("deploy B failed and was rolled back", { id: "e2", tags: ["deploy", "rollback"] }));
    await brain.store(item("deploy C failed and was rolled back", { id: "e3", tags: ["deploy", "rollback"] }));
    // A semantic record that must NOT be fed into consolidation (only episodic is).
    await brain.store(item("general truth", { id: "s1", metadata: { kind: "semantic" } }));

    const result = brain.consolidate({
      idFactory: (prefix, index) => `${prefix}_${index}`,
      now: "2026-01-01T00:00:00.000Z"
    });
    expect(result.protocol).toBe("omega-memory-reconciliation/v0");
    expect(result.episodicSourceCount).toBe(3); // semantic s1 excluded
    expect(result.applied).toBe(false); // PURE: store not mutated
    expect(result.abstractionProposals.length).toBeGreaterThanOrEqual(1);
    // The store is untouched by the proposal.
    expect((await brain.stats()).count).toBe(4);
  });

  it("lexicalSimilarityPort is the embedding-free default (TIES vector only with an injected embedder)", async () => {
    // With NO embedder, the relevance term is lexical Jaccard — so a pure
    // paraphrase (zero token overlap) is NOT surfaced by relevance alone. This is
    // the honest residual: the brain backend matches the dense baseline on
    // paraphrase ONLY when the dense embedder is injected as the similarity port.
    // Synonyms with NO content-word overlap ("rollback/deploy" vs "revert/release")
    // -> lexical Jaccard is ~zero; only a semantic embedder bridges them.
    expect(lexicalSimilarityPort.similarity("rollback deployment", "revert the release")).toBe(0);
    // Shared content tokens -> non-zero lexical similarity.
    expect(lexicalSimilarityPort.similarity("deploy failed", "the deploy failed badly")).toBeGreaterThan(0);
  });
});

// ===========================================================================
// 4. exportState() / importState(): exact full-state snapshot/restore.
// ===========================================================================

describe("BrainMemoryBackend exportState / importState", () => {
  it("exportState captures and importState restores EXACT activation ranking (hit.score)", async () => {
    // Strategy: export BEFORE any retrieve (no Hebbian bumps in the snapshot),
    // then compare the FIRST retrieve (A) with a retrieve AFTER importState (B).
    // Both A and B start from the same ACT-R state, and we call them at the SAME
    // clock position (the clock does NOT advance between A and B), so scores are
    // byte-identical. Mutations happen between export and importState only.
    const clock = fakeClock(1_000_000_000_000);
    const brain = new BrainMemoryBackend({
      now: clock.now,
      similarity: embeddingSimilarityPort(conceptEmbedder)
    });

    await brain.store(item("the production deployment was rolled back", { id: "r", tags: ["deploy"] }));
    await brain.store(item("database migration failed", { id: "m", tags: ["db"] }));

    // Reinforce "r" several times — more use-events → higher ACT-R base-level.
    clock.advance(HOUR);
    await brain.reinforce("r");
    clock.advance(HOUR);
    await brain.reinforce("r");
    clock.advance(HOUR);
    await brain.reinforce("r");

    // Export at T=3h (no retrieve yet, no Hebbian bumps).
    const state = brain.exportState();

    // First retrieve A — clock is at T=3h. Records the pre-mutation baseline scores.
    const hitsA = await brain.retrieve("rollback deployment failed", 5);
    const scoreA = Object.fromEntries(hitsA.map((h) => [h.id, h.score]));
    const baselineA = Object.fromEntries(hitsA.map((h) => [h.id, h.breakdown.baseLevel ?? 0]));
    expect(scoreA["r"]!).toBeGreaterThan(scoreA["m"]!);

    // Mutate: reinforce "m", forget "r". Clock DOES advance here (mutations only).
    for (let i = 0; i < 5; i += 1) {
      clock.advance(HOUR);
      await brain.reinforce("m");
    }
    await brain.forget("r");

    // After mutation "r" is gone.
    expect((await brain.retrieve("rollback deployment failed", 5)).map((h) => h.id)).not.toContain("r");

    // Restore to snapshot (T=3h state, no Hebbian). Then RESET the clock to T=3h
    // so retrieve B is computed at the same timestamp as retrieve A.
    brain.importState(state);
    // Rewind the clock to the same instant as retrieve A (T=3h after START).
    const tAtExport = 1_000_000_000_000 + 3 * HOUR;
    // Build a fixed-clock backend clone at the export instant for exact comparison.
    // Simpler: re-run with a fresh backend at the same time using the exported state.
    const fixedBrain = new BrainMemoryBackend({
      now: () => tAtExport,
      similarity: embeddingSimilarityPort(conceptEmbedder)
    });
    fixedBrain.importState(state);

    const hitsB = await fixedBrain.retrieve("rollback deployment failed", 5);
    const scoreB = Object.fromEntries(hitsB.map((h) => [h.id, h.score]));
    const baselineB = Object.fromEntries(hitsB.map((h) => [h.id, h.breakdown.baseLevel ?? 0]));

    expect(hitsB.map((h) => h.id)).toContain("r");
    expect(hitsB.map((h) => h.id)).toContain("m");
    // Exact score equality (same ACT-R state + same clock → same computation).
    expect(scoreB["r"]!).toBeCloseTo(scoreA["r"]!, 5);
    expect(scoreB["m"]!).toBeCloseTo(scoreA["m"]!, 5);
    expect(baselineB["r"]!).toBeCloseTo(baselineA["r"]!, 5);
    expect(baselineB["m"]!).toBeCloseTo(baselineA["m"]!, 5);
    // "r" still outranks "m" (reinforcement history is exactly restored).
    expect(scoreB["r"]!).toBeGreaterThan(scoreB["m"]!);
  });

  it("importState restores association edges so associative spreading is EXACT after restore", async () => {
    // The spreading score is also clock-sensitive (base-level affects the source
    // weight). We use the same "freeze-at-export-clock" trick: import into a fresh
    // backend with a fixed clock = export clock, then compare spreading scores.
    const clock = fakeClock(1);
    const brain = new BrainMemoryBackend({
      now: clock.now,
      similarity: embeddingSimilarityPort(conceptEmbedder)
    });

    await brain.store(item("anchor: the production deploy", { id: "anchor", tags: ["deploy"] }));
    await brain.store(item("target: the intern recipe notebook passphrase", { id: "target", tags: ["recipe"] }));
    // Explicit association (no shared tag): anchor spreads to target.
    brain.associate("anchor", "target", 5);

    // Export BEFORE any retrieve (edge weight 5 baked in, no Hebbian bump yet).
    const tExport = clock.now();
    const state = brain.exportState();

    // Retrieve A at T=export — computes spreading with the exact edge weight 5.
    const hitsA = await brain.retrieve("deploy", 5);
    const spreadA = hitsA.find((h) => h.id === "target")?.breakdown.spreading ?? 0;
    expect(spreadA).toBeGreaterThan(0);

    // Wipe and restore into a fixed-clock backend at the export instant.
    await brain.forget("anchor");
    await brain.forget("target");
    expect((await brain.retrieve("deploy", 5)).map((h) => h.id)).not.toContain("target");

    const fixedBrain = new BrainMemoryBackend({
      now: () => tExport,
      similarity: embeddingSimilarityPort(conceptEmbedder)
    });
    fixedBrain.importState(state);

    // Retrieve B at T=export — same clock, same state, so spreading is byte-identical.
    const hitsB = await fixedBrain.retrieve("deploy", 5);
    const spreadB = hitsB.find((h) => h.id === "target")?.breakdown.spreading ?? 0;
    expect(spreadB).toBeCloseTo(spreadA, 5);
    expect(hitsB.map((h) => h.id)).toContain("target");
  });

  it("importState is idempotent: exporting the restored state gives the same snapshot", async () => {
    const clock = fakeClock(999);
    const brain = new BrainMemoryBackend({ now: clock.now });
    await brain.store(item("note A", { id: "a", importance: 0.7 }));
    await brain.store(item("note B", { id: "b", importance: 0.3 }));
    clock.advance(DAY);
    await brain.reinforce("a");

    const state1 = brain.exportState();
    brain.importState(state1);
    const state2 = brain.exportState();

    // The entry ids and strengths round-trip exactly.
    const ids1 = state1.entries.map((e) => e.record.id).sort();
    const ids2 = state2.entries.map((e) => e.record.id).sort();
    expect(ids1).toEqual(ids2);

    for (const es1 of state1.entries) {
      const es2 = state2.entries.find((e) => e.record.id === es1.record.id)!;
      expect(es2.strength).toBe(es1.strength);
      expect(es2.useLog).toEqual(es1.useLog);
      expect(es2.tier).toBe(es1.tier);
    }
    expect(state2.totalWrites).toBe(state1.totalWrites);
    expect(state2.totalReinforcements).toBe(state1.totalReinforcements);
  });
});
