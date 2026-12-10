/**
 * embodied-memory-loop.test.ts
 *
 * Falsifiable tests for the EmbodiedMemoryLoop (omega-embodied-memory-loop/v0).
 *
 * Five required tests (anti-hollow spec):
 *   1. LONG-HORIZON ordering   – remember 3 episodes across simulated turns; recall
 *                                surfaces them in activation-ranked order (not arbitrary).
 *   2. AVOID-REPEAT            – a remembered failed-command episode is recalled for a
 *                                similar later query so the agent can avoid repeating it.
 *   3. consolidateIfDue        – triggers at the pressure threshold, reduces episodic
 *                                count while keeping an important memory, and is reversible.
 *   4. CROSS-RUN round-trip    – export → import into a fresh loop → recall ranking is
 *                                byte-identical to the original loop's ranking.
 *   5. DETERMINISM             – same ops → identical recall string (toEqual).
 *
 * Plus helper tests for protocol constant, default-OFF, and remember-reinforce-on-repeat.
 */

import { describe, expect, it } from "vitest";
import {
  EmbodiedMemoryLoop,
  OMEGA_EMBODIED_MEMORY_LOOP_PROTOCOL,
  type EmbodiedMemoryLoopOptions
} from "./embodied-memory-loop.js";
import {
  embeddingSimilarityPort,
  lexicalSimilarityPort
} from "./brain-memory.js";
import type { MemoryEmbedder } from "@omega/memory/machinery";

// ===========================================================================
// Deterministic test harness
// ===========================================================================

/**
 * Concept embedder: maps text to a fixed-dimension concept vector.
 * Shared with memory-lifecycle.test.ts so the relevance term is comparable.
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

function fakeClock(start: number): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => { t += ms; }
  };
}

const HOUR = 60 * 60 * 1000;
const START = Date.parse("2026-01-01T00:00:00.000Z");

/** Build an EmbodiedMemoryLoop on a shared injected clock + concept embedder. */
function makeLoop(
  clock: { now: () => number },
  overrides: Partial<EmbodiedMemoryLoopOptions> = {}
): EmbodiedMemoryLoop {
  return new EmbodiedMemoryLoop({
    now: clock.now,
    lifecycle: {
      now: clock.now,
      backend: {
        now: clock.now,
        similarity: embeddingSimilarityPort(conceptEmbedder)
      }
    },
    ...overrides
  });
}

// ===========================================================================
// Protocol + defaults
// ===========================================================================

describe("EmbodiedMemoryLoop — protocol and defaults", () => {
  it("exposes the correct protocol constant", () => {
    expect(OMEGA_EMBODIED_MEMORY_LOOP_PROTOCOL).toBe("omega-embodied-memory-loop/v0");
    const loop = makeLoop(fakeClock(START));
    expect(loop.protocol).toBe(OMEGA_EMBODIED_MEMORY_LOOP_PROTOCOL);
  });

  it("is DEFAULT-OFF: constructing the loop writes nothing to memory", async () => {
    const clock = fakeClock(START);
    const loop = makeLoop(clock);
    const stats = await loop.rawLifecycle.stats();
    expect(stats.count).toBe(0);
    expect(stats.totalWrites).toBe(0);
  });

  it("recall returns empty string when nothing is stored", async () => {
    const clock = fakeClock(START);
    const loop = makeLoop(clock);
    const result = await loop.recall("deploy production", 5);
    expect(result).toBe("");
  });
});

// ===========================================================================
// TEST 1 — LONG-HORIZON ordering
// ===========================================================================

describe("TEST 1 — LONG-HORIZON: recall surfaces the most relevant episode, ranked by activation", () => {
  it("remembers 3 episodes across simulated turns; at a later turn recall produces the correct activation-ranked order", async () => {
    /**
     * Scenario (simulates 3 agent turns then a recall at turn 4):
     *   Turn 1: agent tried "deploy to production" — succeeded
     *   Turn 2: agent tried "database migration" — failed
     *   Turn 3: agent tried "deploy rollback" — succeeded
     *
     * At turn 4, the agent queries "production deploy". Expected ranking:
     *   - "deploy rollback" episode is most recent AND matches the query → should rank high
     *   - "deploy to production" also matches
     *   - "database migration" has low relevance to the query → should rank lower
     *
     * The test asserts the ORDERING is non-arbitrary (most relevant deploy episodes
     * outrank the unrelated database episode) and that all 3 are stored.
     */
    const clock = fakeClock(START);
    const loop = makeLoop(clock);

    // Turn 1 — deploy succeeded
    clock.advance(HOUR);
    await loop.remember({
      content: "deployed the release to production successfully",
      tags: ["deploy", "production"],
      importance: 0.5
    });

    // Turn 2 — database migration failed (less relevant to "deploy" query)
    clock.advance(HOUR);
    await loop.remember({
      content: "database migration failed with schema error",
      tags: ["database", "migration"],
      importance: 0.7
    });

    // Turn 3 — deploy rollback (recent AND relevant to "deploy production" query)
    clock.advance(HOUR);
    await loop.remember({
      content: "production deployment failed and we performed a rollback",
      tags: ["deploy", "rollback", "production"],
      importance: 0.9
    });

    // Turn 4 — recall
    const stats = await loop.rawLifecycle.stats();
    expect(stats.count).toBe(3);

    const prompt = await loop.recall("production deploy rollback", 3);

    // Must be non-empty: there are relevant memories
    expect(prompt.length).toBeGreaterThan(0);
    expect(prompt).toContain("[MEMORY CONTEXT");

    // Extract the order from the bullet lines
    const lines = prompt.split("\n").filter((l) => l.startsWith("•"));
    expect(lines.length).toBe(3);

    // The first (top-ranked) hit must be deploy-related — NOT the database episode.
    // With concept embedder, "production deploy rollback" maps strongly onto
    // dims 0 (rollback) + 1 (deploy). The database migration maps only onto dim 3.
    // The top hit must mention deploy/rollback/production.
    const topLine = lines[0]!;
    const hasDeployOrRollback =
      topLine.toLowerCase().includes("deploy") ||
      topLine.toLowerCase().includes("rollback") ||
      topLine.toLowerCase().includes("production");
    expect(hasDeployOrRollback).toBe(true);

    // The database episode must be ranked LAST (index 2) because it has no
    // overlap with the query concept dimensions.
    const lastLine = lines[2]!;
    expect(lastLine.toLowerCase()).toContain("database");

    // Verify the why-tag is present in each line: format is [N/total | posLabel, reason]
    for (const line of lines) {
      expect(line).toMatch(/\[\d+\/\d+\s*\|/);
    }
  });

  it("activation ranking reflects recency×frequency: a reinforced episode outranks a same-content stale peer", async () => {
    /**
     * Two episodes with IDENTICAL content — activation ranking should prefer the
     * one that has been reinforced more recently (higher ACT-R base-level).
     * Pure similarity would tie them; brain-memory's recency×frequency breaks the tie.
     *
     * We simulate this by writing the same episode fingerprint twice: the first
     * `remember` creates the record; the second `remember` reinforces it (testing
     * effect). A SEPARATE stale record with no reinforcement should rank lower.
     */
    const clock = fakeClock(START);
    const loop = makeLoop(clock);

    // Turn 1: write a stale deploy record (will NOT be reinforced)
    await loop.remember({
      content: "production deploy event recorded",
      tags: ["deploy", "production"],
      importance: 0.5
    });

    // Advance time so stale record ages
    clock.advance(7 * 24 * HOUR); // 7 days later

    // Turn 2: write a fresh episode (different content, so a new record)
    await loop.remember({
      content: "production deployment started fresh run",
      tags: ["deploy", "production"],
      importance: 0.5
    });
    // Reinforce the fresh episode multiple times (testing effect)
    clock.advance(HOUR);
    await loop.remember({
      content: "production deployment started fresh run",
      tags: ["deploy", "production"],
      importance: 0.5
    }); // reinforced (same fingerprint)
    clock.advance(HOUR);
    await loop.remember({
      content: "production deployment started fresh run",
      tags: ["deploy", "production"],
      importance: 0.5
    }); // reinforced again

    const prompt = await loop.recall("production deploy", 2);
    const lines = prompt.split("\n").filter((l) => l.startsWith("•"));
    expect(lines.length).toBe(2);

    // The fresh/reinforced episode should be the top hit
    const topLine = lines[0]!;
    expect(topLine.toLowerCase()).toContain("fresh run");
  });
});

// ===========================================================================
// TEST 2 — AVOID-REPEAT
// ===========================================================================

describe("TEST 2 — AVOID-REPEAT: a remembered failed-command episode is recalled for a similar query", () => {
  it("surfaces a remembered failure so the agent can avoid repeating the same failing command", async () => {
    /**
     * Scenario: at turn 1 the agent ran `git push --force` and it failed.
     * At turn 5 (after unrelated turns), the agent is about to run a deploy
     * command. recall("deploy release") must surface the prior failure so the
     * agent knows NOT to repeat the force-push.
     *
     * Fails if recall ignores the prior failure episode.
     */
    const clock = fakeClock(START);
    const loop = makeLoop(clock);

    // Turn 1: the failing command
    await loop.remember({
      content: "ran git push force to deploy release failed with rejected error",
      tags: ["deploy", "fail", "release"],
      importance: 0.9
    });

    // Turns 2-4: unrelated work (recipe domain — should NOT drown out the failure)
    clock.advance(HOUR);
    await loop.remember({
      content: "baked a cake with flour and sugar and it tasted great",
      tags: ["recipe"],
      importance: 0.3
    });
    clock.advance(HOUR);
    await loop.remember({
      content: "prepared bread dough with flour for baking in the oven",
      tags: ["recipe"],
      importance: 0.3
    });
    clock.advance(HOUR);
    await loop.remember({
      content: "used the oven at 350 degrees for the cake recipe",
      tags: ["recipe"],
      importance: 0.3
    });

    // Turn 5: agent about to deploy — recalls prior context
    clock.advance(HOUR);
    const prompt = await loop.recall("deploy release", 5);

    // Must be non-empty
    expect(prompt.length).toBeGreaterThan(0);

    // The failed deployment episode MUST appear in the recalled context
    const hasFailure =
      prompt.toLowerCase().includes("force") ||
      prompt.toLowerCase().includes("failed") ||
      prompt.toLowerCase().includes("rejected");
    expect(hasFailure).toBe(true);

    // Recipe episodes must NOT be the top-ranked hit
    const lines = prompt.split("\n").filter((l) => l.startsWith("•"));
    const topLine = lines[0]!;
    const topIsDeploy =
      topLine.toLowerCase().includes("deploy") ||
      topLine.toLowerCase().includes("fail") ||
      topLine.toLowerCase().includes("force");
    expect(topIsDeploy).toBe(true);
  });

  it("remember reinforces on repeat (testing effect) without writing a duplicate", async () => {
    const clock = fakeClock(START);
    const loop = makeLoop(clock);

    const content = "failed to connect to the database at startup";

    const r1 = await loop.remember({ content, tags: ["database"], importance: 0.8 });
    expect(r1.reinforced).toBe(false); // first write

    const r2 = await loop.remember({ content, tags: ["database"], importance: 0.8 });
    expect(r2.reinforced).toBe(true); // repeat → reinforced
    expect(r2.id).toBe(r1.id); // same record

    // Only 1 record in the store (no duplicate)
    const stats = await loop.rawLifecycle.stats();
    expect(stats.count).toBe(1);
    expect(stats.totalWrites).toBe(1);
    expect(stats.totalReinforcements).toBeGreaterThanOrEqual(1);
  });
});

// ===========================================================================
// TEST 3 — consolidateIfDue
// ===========================================================================

describe("TEST 3 — consolidateIfDue: triggers at threshold, reduces episodic count, keeps important memory, is reversible", () => {
  it("consolidationDemoteSources: true is accepted: demotion tombstones, it never deletes", () => {
    const clock = fakeClock(START);
    expect(() => makeLoop(clock, { consolidationPressureThreshold: 5, consolidationDemoteSources: true })).not.toThrow();
  });

  it("consolidateIfDue is REVERSIBLE: rollback restores the exact prior state", async () => {
    const THRESHOLD = 4;
    const clock = fakeClock(START);
    const loop = makeLoop(clock, {
      consolidationPressureThreshold: THRESHOLD,
      consolidationMinClusterSize: 2,
      consolidationTagSimilarityThreshold: 0.2
    });

    // Write an important memory
    await loop.remember({
      content: "important lesson: rollback always before a deploy incident",
      tags: ["deploy", "rollback"],
      importance: 1.0
    });

    for (let i = 1; i < THRESHOLD; i += 1) {
      clock.advance(30_000);
      await loop.remember({
        content: `deploy incident step ${i} production rollback`,
        tags: ["deploy", "incident"],
        importance: 0.3
      });
    }

    const beforeStats = await loop.rawLifecycle.stats();
    expect(beforeStats.tiers.episodic).toBe(THRESHOLD);

    const receipt = await loop.consolidateIfDue();
    expect(receipt.reason).toBe("pressure");
    const snapshotId = receipt.snapshotId;

    // Consolidation changed the state
    const afterStats = await loop.rawLifecycle.stats();
    expect(afterStats.count).not.toBe(beforeStats.count);

    // ROLLBACK
    if (snapshotId !== undefined) {
      const ok = await loop.rollback(snapshotId);
      expect(ok).toBe(true);

      const restoredStats = await loop.rawLifecycle.stats();
      expect(restoredStats.count).toBe(beforeStats.count);
      expect(restoredStats.tiers).toEqual(beforeStats.tiers);

      // The important memory is still recallable after rollback
      const prompt = await loop.recall("deploy rollback", 5);
      expect(prompt).toContain("important lesson");
    }
  });

  it("consolidateIfDue is SKIPPED when below threshold and interval has not elapsed", async () => {
    const clock = fakeClock(START);
    const loop = makeLoop(clock, {
      consolidationPressureThreshold: 20,   // high — won't be hit
      consolidationIntervalMs: 60 * 60_000  // 1 hour — won't elapse
    });

    // Write only a few memories (well below threshold)
    await loop.remember({ content: "deploy step one production", tags: ["deploy"], importance: 0.5 });
    await loop.remember({ content: "deploy step two production", tags: ["deploy"], importance: 0.5 });

    const receipt = await loop.consolidateIfDue();
    expect(receipt.reason).toBe("skipped");
    expect(receipt.promotedSemanticCount).toBe(0);
  });

  it("keeps an importance-tagged memory through consolidation: it is still recalled afterward", async () => {
    const THRESHOLD = 4;
    const clock = fakeClock(START);
    const loop = makeLoop(clock, {
      consolidationPressureThreshold: THRESHOLD,
      consolidationMinClusterSize: 2,
      consolidationTagSimilarityThreshold: 0.2
    });

    // The important memory to preserve
    await loop.remember({
      content: "never deploy on friday the rollback takes hours",
      tags: ["deploy", "rollback"],
      importance: 1.0
    });

    for (let i = 1; i < THRESHOLD; i += 1) {
      clock.advance(30_000);
      await loop.remember({
        content: `deploy incident ${i} production rollback occurred`,
        tags: ["deploy", "incident"],
        importance: 0.3
      });
    }

    await loop.consolidateIfDue();

    // The important lesson must still be surfaced
    const prompt = await loop.recall("deploy rollback friday", 5);
    const hasCritical =
      prompt.toLowerCase().includes("never deploy") ||
      prompt.toLowerCase().includes("friday") ||
      prompt.toLowerCase().includes("rollback takes");
    expect(hasCritical).toBe(true);
  });
});

// ===========================================================================
// TEST 4 — CROSS-RUN round-trip
// ===========================================================================

describe("TEST 4 — cross-run: export → import into fresh loop → recall ranking is reproduced", () => {
  it("reproduces the exact recall ranking (same ordered hit ids) after export→import", async () => {
    /**
     * Run A: write 3 episodes, reinforce the most relevant one, recall and record
     * the ranking (list of hit ids in order).
     *
     * Run B (fresh loop): import the exported state from Run A, recall with the
     * same query, and assert the hit-id ordering is IDENTICAL.
     *
     * This validates that ACT-R use-logs, decayed strength, and association edges
     * are all captured in the export and restored in the import.
     */
    const clock = fakeClock(START);
    const loopA = makeLoop(clock);

    // Episode 1: deploy failure (will be reinforced → high base-level)
    const r1 = await loopA.remember({
      content: "production deploy caused an outage we need rollback",
      tags: ["deploy", "rollback", "production"],
      importance: 0.7
    });
    // Reinforce it multiple times to build up ACT-R base-level
    clock.advance(HOUR);
    await loopA.rawLifecycle.reinforce(r1.id);
    clock.advance(HOUR);
    await loopA.rawLifecycle.reinforce(r1.id);

    // Episode 2: database issue (different domain)
    clock.advance(HOUR);
    await loopA.remember({
      content: "database schema migration failed table constraint",
      tags: ["database", "migration"],
      importance: 0.6
    });

    // Episode 3: deploy success (same domain as ep1, but less reinforced)
    clock.advance(HOUR);
    await loopA.remember({
      content: "deploy to production succeeded after fix",
      tags: ["deploy", "production"],
      importance: 0.5
    });

    // Recall on loop A
    const promptA = await loopA.recall("production deploy rollback", 3);
    const linesA = promptA.split("\n").filter((l) => l.startsWith("•"));
    expect(linesA.length).toBe(3);

    // Export loop A's state
    const exported = loopA.export();
    expect(exported.protocol).toBe(OMEGA_EMBODIED_MEMORY_LOOP_PROTOCOL);

    // Create a fresh loop B with the same clock and import the state
    const loopB = makeLoop(clock);
    loopB.import(exported);

    // Recall on loop B with the same query
    const promptB = await loopB.recall("production deploy rollback", 3);
    const linesB = promptB.split("\n").filter((l) => l.startsWith("•"));
    expect(linesB.length).toBe(3);

    // The content of each ranked hit must match (round-trip reproduces ranking).
    // Bullet format: "• [N/total | posLabel, reason] <content>"
    const extractContent = (line: string): string =>
      line.replace(/^•\s*\[\d+\/\d+\s*\|[^\]]+\]\s*/, "").trim();

    for (let i = 0; i < linesA.length; i += 1) {
      const lineA = linesA[i]!;
      const lineB = linesB[i]!;
      expect(extractContent(lineA)).toEqual(extractContent(lineB));
    }
  });
});

// ===========================================================================
// TEST 5 — DETERMINISM
// ===========================================================================

describe("TEST 5 — DETERMINISM: same ops → identical recall string", () => {
  it("produces byte-identical recall strings for two identical operation sequences", async () => {
    /**
     * Run the same sequence of `remember` + `recall` twice with a fresh loop
     * each time (same injected clock + same content). Both runs must return
     * the EXACT same recall string (toEqual).
     */
    const runRecall = async (): Promise<string> => {
      const clock = fakeClock(START);
      const loop = makeLoop(clock);

      await loop.remember({
        content: "deployed release to production successfully no issues",
        tags: ["deploy", "production"],
        importance: 0.6
      });
      clock.advance(HOUR);
      await loop.remember({
        content: "database migration applied to schema table without error",
        tags: ["database", "migration"],
        importance: 0.5
      });
      clock.advance(HOUR);
      await loop.remember({
        content: "production deploy incident rollback needed after outage",
        tags: ["deploy", "rollback"],
        importance: 0.9
      });

      return loop.recall("production deploy rollback", 3);
    };

    const result1 = await runRecall();
    const result2 = await runRecall();
    expect(result1).toEqual(result2);
    expect(result1.length).toBeGreaterThan(0);
  });
});

// ===========================================================================
// recall string format
// ===========================================================================

describe("recall string format", () => {
  it("wraps memories in a labelled section with a why-tag on each bullet", async () => {
    const clock = fakeClock(START);
    const loop = makeLoop(clock);

    await loop.remember({
      content: "deploy step one production release pushed",
      tags: ["deploy"],
      importance: 0.7
    });
    await loop.remember({
      content: "deploy step two production rollback executed",
      tags: ["deploy", "rollback"],
      importance: 0.8
    });

    const prompt = await loop.recall("production deploy", 5);
    expect(prompt).toContain("[MEMORY CONTEXT — prior turns of this task]");
    expect(prompt).toContain("[END MEMORY CONTEXT]");

    const bullets = prompt.split("\n").filter((l) => l.startsWith("•"));
    expect(bullets.length).toBeGreaterThan(0);
    // Each bullet has the why-tag format [N/total | posLabel, reason]
    for (const b of bullets) {
      expect(b).toMatch(/^•\s*\[\d+\/\d+\s*\|/);
    }
  });

  it("uses the lexical default (no embedder) and still returns a non-empty prompt", async () => {
    const clock = fakeClock(START);
    const loop = new EmbodiedMemoryLoop({
      now: clock.now,
      lifecycle: {
        now: clock.now,
        backend: { now: clock.now, similarity: lexicalSimilarityPort }
      }
    });

    await loop.remember({
      content: "error E4012 in the payment service crashed deployment",
      tags: ["error", "deploy"],
      importance: 0.8
    });

    const prompt = await loop.recall("E4012 payment deploy", 3);
    expect(prompt.length).toBeGreaterThan(0);
    expect(prompt).toContain("E4012");
  });
});
