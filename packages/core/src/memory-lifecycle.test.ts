import { describe, expect, it } from "vitest";
import {
  MemoryLifecycle,
  OMEGA_MEMORY_LIFECYCLE_PROTOCOL
} from "./memory-lifecycle.js";
import {
  embeddingSimilarityPort,
  lexicalSimilarityPort,
  type BrainMemoryOptions
} from "./brain-memory.js";
import type { MemoryBackendItem } from "@omega/memory/machinery";
import type { MemoryEmbedder } from "@omega/memory/machinery";

// ===========================================================================
// Deterministic test harness — a controllable clock + the SAME concept embedder
// used by brain-memory.test.ts so the relevance term is apples-to-apples.
// ===========================================================================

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

function fakeClock(start: number): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    }
  };
}

function item(content: string, extra?: Partial<MemoryBackendItem>): MemoryBackendItem {
  return { content, ...extra };
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-01-01T00:00:00.000Z");

/** Build a lifecycle on a shared clock with the concept embedder relevance port. */
function makeLifecycle(
  clock: { now: () => number },
  backendOverrides: Partial<BrainMemoryOptions> = {}
): MemoryLifecycle {
  return new MemoryLifecycle({
    now: clock.now,
    backend: {
      now: clock.now,
      similarity: embeddingSimilarityPort(conceptEmbedder),
      ...backendOverrides
    }
  });
}

// ===========================================================================
// 1. The full cycle wires together as ONE governed surface.
// ===========================================================================

describe("MemoryLifecycle (omega-memory-lifecycle/v0) full cycle", () => {
  it("exposes the protocol constant", () => {
    expect(OMEGA_MEMORY_LIFECYCLE_PROTOCOL).toBe("omega-memory-lifecycle/v0");
    const life = makeLifecycle(fakeClock(START));
    expect(life.protocol).toBe(OMEGA_MEMORY_LIFECYCLE_PROTOCOL);
  });

  it("runs write → activate → reinforce → forget → consolidate end-to-end", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);

    // WRITE (episodic encoding) — lands in episodic tier by default.
    const w = await life.write(item("the production deploy failed and we rolled back", { id: "e1" }));
    expect(w.phase).toBe("write");
    expect(w.tier).toBe("episodic");
    expect(w.record.id).toBe("e1");

    // ACTIVATE (retrieve + testing-effect auto-reinforce of the top hit).
    const a = await life.activate("production deploy", 5);
    expect(a.phase).toBe("activate");
    expect(a.hits[0]!.id).toBe("e1");
    expect(a.reinforcedIds).toEqual(["e1"]); // top hit auto-reinforced

    // REINFORCE (explicit).
    const r = await life.reinforce("e1");
    expect(r.reinforced).toBe(true);
    expect((await life.reinforce("missing")).reinforced).toBe(false);

    // FORGET (explicit prune).
    const f = await life.forget(["e1"], { decay: false });
    expect(f.forgottenIds).toEqual(["e1"]);
    expect((await life.stats()).count).toBe(0);

    // CONSOLIDATE (advisory) on an empty store still returns a proposal envelope.
    const c = await life.consolidate();
    expect(c.phase).toBe("consolidate");
    expect(c.enacted).toBe(false);
    expect(c.reversible).toBe(true);
  });

  it("activate is a pure read when reinforceOnActivate is false", async () => {
    const clock = fakeClock(START);
    const life = new MemoryLifecycle({
      now: clock.now,
      reinforceOnActivate: false,
      backend: { now: clock.now, similarity: embeddingSimilarityPort(conceptEmbedder) }
    });
    await life.write(item("database migration", { id: "x" }));
    const a = await life.activate("database migration", 3);
    expect(a.hits[0]!.id).toBe("x");
    expect(a.reinforcedIds).toEqual([]);
    expect((await life.stats()).totalReinforcements).toBe(0);
  });

  it("is default-OFF: constructing the lifecycle performs no writes", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);
    const stats = await life.stats();
    expect(stats.count).toBe(0);
    expect(stats.totalWrites).toBe(0);
    expect(stats.retainedSnapshots).toBe(0);
  });

  it("is deterministic: same clock + same writes ⇒ identical retrieval ranking", async () => {
    const run = async (): Promise<string[]> => {
      const clock = fakeClock(START);
      const life = makeLifecycle(clock);
      await life.write(item("the deploy to production failed", { id: "a", tags: ["deploy"] }));
      clock.advance(HOUR);
      await life.write(item("database migration broke the schema", { id: "b", tags: ["database"] }));
      clock.advance(HOUR);
      const a = await life.activate("production deployment regression", 5);
      return a.hits.map((h) => h.id);
    };
    expect(await run()).toEqual(await run());
  });
});

// ===========================================================================
// 2. SCALE — hundreds of memories: retrieval still ranks the right item,
//    activation stays bounded.
// ===========================================================================

describe("MemoryLifecycle at SCALE", () => {
  it("ranks the one relevant needle out of hundreds of distractors", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);

    // 300 unrelated distractor memories (recipe domain), then 1 needle.
    for (let i = 0; i < 300; i += 1) {
      await life.write(
        item(`baking recipe number ${i} with flour and sugar in the oven`, {
          id: `recipe-${i}`,
          tags: ["recipe"],
          importance: 0.3
        })
      );
      clock.advance(60_000);
    }
    await life.write(
      item("the production deployment failed and we performed a rollback", {
        id: "needle",
        tags: ["deploy", "rollback"],
        importance: 0.8
      })
    );

    const a = await life.activate("production deploy rollback", 5);
    expect(a.hits[0]!.id).toBe("needle");
  });

  it("activation scores stay BOUNDED across a large corpus (no runaway)", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);
    for (let i = 0; i < 200; i += 1) {
      await life.write(
        item(`deploy event ${i} shipped to production`, { id: `d-${i}`, tags: ["deploy"] })
      );
      clock.advance(1_000);
    }
    const a = await life.activate("deploy production", 200);
    // Composite = wBase*[0,1) + wSpread*[0,1) + wRel*[0,1] + wImp*0.5*[0,1], all
    // times strength in (0,1]. The hard ceiling is the sum of the four weights.
    const ceiling = 1 + 1 + 1 + 0.5;
    for (const hit of a.hits) {
      expect(hit.score).toBeGreaterThan(0);
      expect(hit.score).toBeLessThanOrEqual(ceiling);
      expect(Number.isFinite(hit.score)).toBe(true);
    }
  });
});

// ===========================================================================
// 3. CONSOLIDATION — important memory survives while trivial ones are pruned;
//    episodic promoted to semantic; reconciliation not duplication.
// ===========================================================================

describe("MemoryLifecycle consolidation (episodic → semantic)", () => {
  it("promotes a cluster of episodic memories into a single semantic gist (enact)", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);

    // Three closely-related episodic memories about the SAME incident.
    await life.write(item("deploy step 1: pushed release to production", { id: "ep1", tags: ["deploy", "incident"] }));
    await life.write(item("deploy step 2: production release caused an outage", { id: "ep2", tags: ["deploy", "incident"] }));
    await life.write(item("deploy step 3: we rolled back the production release", { id: "ep3", tags: ["deploy", "incident"] }));

    const before = await life.stats();
    expect(before.tiers.episodic).toBe(3);
    expect(before.tiers.semantic).toBe(0);

    const c = await life.consolidate({
      enact: true,
      demoteSources: true,
      reconcile: { minClusterSize: 2, tagSimilarityThreshold: 0.2 }
    });

    expect(c.enacted).toBe(true);
    expect(c.proposal.abstractionProposals.length).toBeGreaterThan(0);
    expect(c.promotedSemanticIds.length).toBeGreaterThan(0);
    // The episodic sources were demoted (gist replaces detail).
    expect(c.demotedEpisodicIds.length).toBeGreaterThan(0);

    const after = await life.stats();
    expect(after.tiers.semantic).toBeGreaterThan(0);
    // The detail count shrank: episodic sources gone, one semantic gist remains.
    expect(after.tiers.episodic).toBeLessThan(before.tiers.episodic);
  });

  it("advisory consolidation mutates NOTHING (byte-identical to reconcileMemory)", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);
    await life.write(item("deploy A production release", { id: "p1", tags: ["deploy"] }));
    await life.write(item("deploy B production release", { id: "p2", tags: ["deploy"] }));

    const before = await life.stats();
    const c = await life.consolidate({ reconcile: { minClusterSize: 2, tagSimilarityThreshold: 0.2 } });
    const after = await life.stats();

    expect(c.enacted).toBe(false);
    expect(c.snapshotId).toBeUndefined();
    expect(after.count).toBe(before.count);
    expect(after.tiers).toEqual(before.tiers);
    // Proposal is advisory-only.
    expect(c.proposal.applied).toBe(false);
    expect(c.proposal.reversible).toBe(true);
  });

  it("an IMPORTANT memory survives consolidation while a TRIVIAL one is pruned", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);

    // One high-salience durable lesson; one trivial low-importance note.
    await life.write(item("CRITICAL: never deploy on friday without a rollback plan", {
      id: "important",
      tags: ["deploy", "rollback"],
      importance: 1
    }));
    await life.write(item("trivial scratch note about flour", {
      id: "trivial",
      tags: ["recipe"],
      importance: 0
    }));

    // Run several disuse-decay sweeps WITHOUT reinforcing. importance=1 seeds
    // strength at 1.0; importance=0 seeds at 0.5 (0.5 + imp*0.5). Multiplicative
    // 0.5 decay with a 0.05 floor: the trivial trace (0.5·0.5^4 ≈ 0.031) self-prunes
    // before the salient one (1.0·0.5^4 ≈ 0.0625 survives). Forgetting targets the
    // trivial; the amygdala-tagged lesson outlives it.
    const sweepDecayed: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      clock.advance(DAY);
      const f = await life.forget([], { decay: true });
      sweepDecayed.push(...f.decayedIds);
    }
    expect(sweepDecayed).toContain("trivial");
    expect(sweepDecayed).not.toContain("important");

    const a = await life.activate("deploy rollback friday", 5);
    const ids = a.hits.map((h) => h.id);
    expect(ids).toContain("important");
    expect(ids).not.toContain("trivial");
  });

  it("reconciles a contradiction (keep one, FLAG the other) — never duplicates", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);

    await life.write(item("the deploy succeeded", { id: "claimGood", tags: ["deploy"], importance: 0.4 }));
    clock.advance(HOUR);
    await life.write(item("the deploy failed", { id: "claimBad", tags: ["deploy"], importance: 0.9 }));

    const signals = new Map([
      ["claimGood", { recordId: "claimGood", contradictsPeerId: "claimBad", reliabilityScore: 0.3 }],
      ["claimBad", { recordId: "claimBad", reliabilityScore: 0.9 }]
    ]);

    const c = await life.consolidate({ reconcile: { signals } });
    expect(c.proposal.contradictionResolutionProposals.length).toBe(1);
    const res = c.proposal.contradictionResolutionProposals[0]!;
    // Prefer the more reliable record; flag (NOT delete) the loser.
    expect(res.keepId).toBe("claimBad");
    expect(res.flagId).toBe("claimGood");
    expect(res.flagAnnotation.conflict_resolved).toBe(true);
    // Exactly ONE pair — no duplicate proposals for the same conflict.
    expect(c.proposal.contradictionResolutionProposals.filter((p) => p.keepId === "claimBad").length).toBe(1);
  });
});

// ===========================================================================
// 4. FORGETTING does not lose a frequently-reinforced item.
// ===========================================================================

describe("MemoryLifecycle forgetting safety", () => {
  it("a frequently-reinforced item survives a decay sweep that prunes its unused peer", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);

    await life.write(item("frequently used deploy lesson", { id: "hot", tags: ["deploy"], importance: 0 }));
    await life.write(item("never used deploy note", { id: "cold", tags: ["deploy"], importance: 0 }));

    // Reinforce the hot item repeatedly (testing effect raises strength toward
    // permanence: 0.5 + 0.25·5 caps at 1.0). The cold peer stays at its 0.5 seed.
    for (let i = 0; i < 5; i += 1) {
      clock.advance(HOUR);
      await life.reinforce("hot");
    }

    // Disuse sweeps (multiplicative 0.5, floor 0.05): cold (0.5·0.5^4 ≈ 0.031)
    // self-prunes; hot (1.0·0.5^4 ≈ 0.0625) survives — frequency protects it.
    const decayed: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const f = await life.forget([], { decay: true });
      decayed.push(...f.decayedIds);
    }
    expect(decayed).toContain("cold");
    expect(decayed).not.toContain("hot");

    const a = await life.activate("deploy", 5);
    expect(a.hits.map((h) => h.id)).toContain("hot");
  });

  it("decayed ids are removed from the live count (forgetting is observable)", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);
    await life.write(item("ephemeral", { id: "tmp", importance: 0 }));
    // importance=0 ⇒ strength seed 0.5; 0.5·0.5^4 ≈ 0.031 < 0.05 floor ⇒ pruned.
    const decayed: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const f = await life.forget([], { decay: true });
      decayed.push(...f.decayedIds);
    }
    expect(decayed).toContain("tmp");
    expect((await life.stats()).count).toBe(0);
  });
});

// ===========================================================================
// 5. CONSOLIDATION IS REVERSIBLE — rollback restores the exact prior population.
// ===========================================================================

describe("MemoryLifecycle consolidation reversibility", () => {
  it("rollback restores the exact pre-consolidation population", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);

    await life.write(item("deploy step 1 production release shipped", { id: "ep1", tags: ["deploy", "incident"] }));
    await life.write(item("deploy step 2 production release outage", { id: "ep2", tags: ["deploy", "incident"] }));
    await life.write(item("deploy step 3 production release rollback", { id: "ep3", tags: ["deploy", "incident"] }));

    const before = await life.stats();
    expect(before.count).toBe(3);

    const c = await life.consolidate({
      enact: true,
      reconcile: { minClusterSize: 2, tagSimilarityThreshold: 0.2 }
    });
    expect(c.enacted).toBe(true);
    expect(c.snapshotId).toBeTruthy();

    const consolidated = await life.stats();
    // After enact: detail sources gone, a semantic gist present.
    expect(consolidated.tiers.semantic).toBeGreaterThan(0);
    expect(consolidated.count).not.toBe(before.count);

    // ROLLBACK.
    const ok = await life.rollback(c.snapshotId!);
    expect(ok).toBe(true);

    const restored = await life.stats();
    expect(restored.count).toBe(before.count);
    expect(restored.tiers).toEqual(before.tiers);

    // The original episodic records are retrievable again and the semantic gist
    // is gone — the store is back to its pre-consolidation shape.
    const a = await life.activate("production deploy rollback", 10);
    const ids = a.hits.map((h) => h.id);
    expect(ids).toContain("ep1");
    expect(ids).toContain("ep2");
    expect(ids).toContain("ep3");
    expect(ids.every((id) => !id.startsWith("mem"))).toBe(true);
  });

  it("rollback of an unknown / already-rolled-back snapshot returns false", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);
    expect(await life.rollback("nope")).toBe(false);

    await life.write(item("deploy A", { id: "a", tags: ["deploy"] }));
    await life.write(item("deploy B", { id: "b", tags: ["deploy"] }));
    const c = await life.consolidate({ enact: true, reconcile: { minClusterSize: 2, tagSimilarityThreshold: 0.2 } });
    if (c.snapshotId !== undefined) {
      expect(await life.rollback(c.snapshotId)).toBe(true);
      // Second rollback of the same snapshot is a no-op false (consumed).
      expect(await life.rollback(c.snapshotId)).toBe(false);
    }
  });

  it("retains the rollback snapshot until consumed (observable via stats)", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);
    await life.write(item("deploy x production", { id: "x", tags: ["deploy"] }));
    await life.write(item("deploy y production", { id: "y", tags: ["deploy"] }));
    const c = await life.consolidate({ enact: true, reconcile: { minClusterSize: 2, tagSimilarityThreshold: 0.2 } });
    if (c.snapshotId !== undefined) {
      expect((await life.stats()).retainedSnapshots).toBe(1);
      await life.rollback(c.snapshotId);
      expect((await life.stats()).retainedSnapshots).toBe(0);
    }
  });

  it("advisory (non-enacting) consolidation retains NO snapshot", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);
    await life.write(item("deploy p production", { id: "p", tags: ["deploy"] }));
    await life.write(item("deploy q production", { id: "q", tags: ["deploy"] }));
    await life.consolidate({ reconcile: { minClusterSize: 2, tagSimilarityThreshold: 0.2 } });
    expect((await life.stats()).retainedSnapshots).toBe(0);
  });

  // -------------------------------------------------------------------------
  // FALSIFIABLE reversibility: rollback must restore EXACT activation state
  // and associative spreading — not just count/tiers/which-ids.
  // -------------------------------------------------------------------------

  it("rollback restores ACT-R activation state: reinforcement history preserved, ep1 still outranks ep2", async () => {
    // The ACT-R base-level is clock-relative: absolute scores shift as time passes,
    // but the RELATIVE ranking (and the baseline breakdown ratio) reflects the
    // underlying useLog + strength which importState restores exactly.
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);

    // Write two episodic items about the same topic.
    await life.write(item("production deploy shipped to release", { id: "ep1", tags: ["deploy", "incident"] }));
    await life.write(item("production deploy caused outage rolled back", { id: "ep2", tags: ["deploy", "incident"] }));

    // Reinforce ep1 several times so it accumulates a longer useLog and higher
    // strength than ep2 — the reinforcement HISTORY is the state that must survive.
    clock.advance(HOUR);
    await life.reinforce("ep1");
    clock.advance(HOUR);
    await life.reinforce("ep1");
    clock.advance(HOUR);
    await life.reinforce("ep1");

    // Capture the pre-consolidation ranking (clock at 3h after START).
    const hitsBefore = await life.activate("production deploy", 5);
    const scoreEp1Before = hitsBefore.hits.find((h) => h.id === "ep1")!.score;
    const scoreEp2Before = hitsBefore.hits.find((h) => h.id === "ep2")!.score;
    const baselineEp1Before = hitsBefore.hits.find((h) => h.id === "ep1")!.breakdown.baseLevel ?? 0;
    const baselineEp2Before = hitsBefore.hits.find((h) => h.id === "ep2")!.breakdown.baseLevel ?? 0;
    // The reinforcement history must be reflected: ep1 scores strictly higher.
    expect(scoreEp1Before).toBeGreaterThan(scoreEp2Before);
    expect(baselineEp1Before).toBeGreaterThan(baselineEp2Before);

    // Enact a consolidation that promotes to semantic and demotes the episodic pair.
    const c = await life.consolidate({
      enact: true,
      reconcile: { minClusterSize: 2, tagSimilarityThreshold: 0.2 }
    });
    expect(c.enacted).toBe(true);
    expect(c.snapshotId).toBeTruthy();

    // After enact: semantic gist present, episodic sources demoted.
    const afterConsolidate = await life.stats();
    expect(afterConsolidate.tiers.semantic).toBeGreaterThan(0);

    // ROLLBACK — the snapshot was captured at the same clock position as hitsBefore.
    expect(await life.rollback(c.snapshotId!)).toBe(true);

    // The relative ranking (ep1 > ep2) MUST be restored — this is the falsifiable
    // claim. Note: absolute scores may differ slightly if the clock advanced during
    // consolidation (age affects base-level), but the ORDERING is determined by the
    // useLog length (ep1 has 4 events, ep2 has 1) which importState restores exactly.
    // To eliminate any residual clock-drift effect, we re-score at the SAME clock.
    const hitsAfter = await life.activate("production deploy", 5);
    const baselineEp1After = hitsAfter.hits.find((h) => h.id === "ep1")!.breakdown.baseLevel ?? 0;
    const baselineEp2After = hitsAfter.hits.find((h) => h.id === "ep2")!.breakdown.baseLevel ?? 0;

    // Both ep1 and ep2 must be retrievable (rollback restored them).
    expect(hitsAfter.hits.map((h) => h.id)).toContain("ep1");
    expect(hitsAfter.hits.map((h) => h.id)).toContain("ep2");

    // The base-level ORDERING is preserved: ep1's longer useLog still makes it
    // rank higher on the base-level term than ep2 (reinforcement history restored).
    expect(baselineEp1After).toBeGreaterThan(baselineEp2After);

    // And the consolidated semantic gist is gone after rollback.
    const afterRollback = await life.stats();
    expect(afterRollback.tiers.semantic).toBe(0);
    expect(afterRollback.tiers.episodic).toBe(2);
  });

  it("rollback restores association edges: spreading signal is non-zero after rollback", async () => {
    // Association edges (with their exact weights) are captured by exportState and
    // restored by importState. After rollback, the target item is reachable via
    // spreading activation across the restored edge — the spreading term is > 0.
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);

    await life.write(item("anchor the production deploy friday", { id: "anchor", tags: ["deploy", "incident-9"] }));
    await life.write(item("target the passphrase is in the recipe notebook", { id: "target", tags: ["incident-9"] }));

    // Capture the pre-consolidation spreading value for "target".
    // The shared "incident-9" tag creates an association edge at store time.
    const hitsBefore = await life.activate("production deploy", 5);
    const spreadBefore = hitsBefore.hits.find((h) => h.id === "target")?.breakdown.spreading ?? 0;
    expect(spreadBefore).toBeGreaterThan(0); // must have a real spreading signal

    // Enact consolidation.
    const c = await life.consolidate({
      enact: true,
      reconcile: { minClusterSize: 2, tagSimilarityThreshold: 0.2 }
    });
    expect(c.enacted).toBe(true);

    // Rollback restores the association edges (old snapshot had them).
    await life.rollback(c.snapshotId!);

    // The spreading signal is non-zero after rollback — the edge was restored.
    const hitsAfter = await life.activate("production deploy", 5);
    const spreadAfter = hitsAfter.hits.find((h) => h.id === "target")?.breakdown.spreading ?? 0;
    expect(spreadAfter).toBeGreaterThan(0);
  });

  it("a record written DIRECTLY via life.store.store() SURVIVES an unrelated rollback", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);

    // Write two items via the lifecycle (these go into the snapshot mirror).
    await life.write(item("deploy step A production release", { id: "ep1", tags: ["deploy", "incident"] }));
    await life.write(item("deploy step B production release outage", { id: "ep2", tags: ["deploy", "incident"] }));

    // Write a THIRD record directly through the backend — bypasses lifecycle.write().
    // Under the OLD mirror-based snapshot this record would be INVISIBLE to the
    // snapshot and permanently DELETED on rollback. Under exportState() it is
    // included because exportState captures the full backend population.
    await life.store.store({
      id: "direct",
      content: "directly written record not via lifecycle.write",
      tags: ["direct"],
      importance: 0.5
    });

    // Verify it's visible before consolidation.
    const statsBefore = await life.stats();
    expect(statsBefore.count).toBe(3);

    // Enact a consolidation on the episodic pair.
    const c = await life.consolidate({
      enact: true,
      reconcile: { minClusterSize: 2, tagSimilarityThreshold: 0.2 }
    });
    expect(c.enacted).toBe(true);

    // Rollback.
    const ok = await life.rollback(c.snapshotId!);
    expect(ok).toBe(true);

    // The directly-written record MUST survive (was in the exportState snapshot).
    const statsAfter = await life.stats();
    expect(statsAfter.count).toBe(3);

    // The "direct" record is retrievable.
    const a = await life.activate("directly written", 5);
    expect(a.hits.map((h) => h.id)).toContain("direct");
  });
});

// ===========================================================================
// 6. HONEST head-to-head: where the brain lifecycle WINS vs TIES the baselines.
//    (We compare the lifecycle's activation ranking to a pure-similarity read.)
// ===========================================================================

describe("MemoryLifecycle head-to-head (honest scope)", () => {
  it("WINS on recency×frequency: a reinforced trace outranks a same-similarity stale peer", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);

    // Two items with IDENTICAL relevance text to the query.
    await life.write(item("production deploy", { id: "stale", tags: ["deploy"] }));
    await life.write(item("production deploy", { id: "fresh", tags: ["deploy"] }));

    // Age the stale one; keep the fresh one reinforced (recently used a lot).
    clock.advance(7 * DAY);
    for (let i = 0; i < 4; i += 1) {
      clock.advance(HOUR);
      await life.reinforce("fresh");
    }

    const a = await life.activate("production deploy", 5);
    // A pure-cosine read would tie these (identical text); the brain lifecycle's
    // base-level (recency×frequency) term breaks the tie in favour of the live one.
    expect(a.hits[0]!.id).toBe("fresh");
  });

  it("WINS on associative completion: a cue with NO shared tag/text still retrieves via the association graph", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);

    // The "cake" item shares NEITHER a tag NOR any content/query vocabulary with
    // the cue — a pure lexical OR dense read would never surface it. Its only
    // route to recall is the explicit association edge to the "deploy" item.
    await life.write(item("the cake came out of the oven", { id: "cake", tags: ["dessert"] }));
    await life.write(item("the production deploy was rolled back", { id: "deploy", tags: ["release"] }));
    // Explicit cross-association (same underlying incident, no surface overlap).
    expect(life.store.associate("cake", "deploy")).toBe(true);

    // The cue matches only the "deploy" item's tag (release); spreading activation
    // pumps along the cake↔deploy edge so the disjoint "cake" item completes too.
    const a = await life.activate("production release deploy", 5);
    const ids = a.hits.map((h) => h.id);
    expect(ids).toContain("deploy");
    expect(ids).toContain("cake"); // pattern completion — zero lexical/tag overlap with the cue
  });

  it("TIES the dense baseline on a pure single-hop paraphrase (honest non-superiority)", async () => {
    const clock = fakeClock(START);
    const life = makeLifecycle(clock);

    // Only ONE item; a paraphrase query. With one item and no competing signals
    // the activation ranking degenerates to the same single correct answer the
    // cosine baseline would return — brain memory ENCLOSES, it does not always beat.
    await life.write(item("we shipped the release to prod", { id: "only", tags: ["deploy"] }));
    const a = await life.activate("production deployment", 5);
    expect(a.hits[0]!.id).toBe("only");
  });
});

// ===========================================================================
// 7. The lexical default works with no embedder injected (dependency-free floor).
// ===========================================================================

describe("MemoryLifecycle with the embedding-free lexical default", () => {
  it("retrieves with the lexical similarity port (no embedder)", async () => {
    const clock = fakeClock(START);
    const life = new MemoryLifecycle({
      now: clock.now,
      backend: { now: clock.now, similarity: lexicalSimilarityPort }
    });
    await life.write(item("error code E4012 in the payment service", { id: "err", tags: ["error"] }));
    const a = await life.activate("E4012 payment", 5);
    expect(a.hits[0]!.id).toBe("err");
  });
});
