/**
 * embodied-layered-memory.test.ts
 *
 * Falsifiable tests for EmbodiedLayeredMemory (omega-embodied-layered-memory/v0).
 *
 * Each test asserts the VALUE the claim is about (a recalled content string, a
 * scope tag, a shared-state count, a promoted/denied flag) with a positive AND
 * a negative case — never a tautology or a hardcoded constant the SUT also emits.
 *
 *   1. PRIVACY            – a private memory is recalled by its OWN agent but is
 *                           NOT visible to another agent (negative: absent).
 *   2. SHARING            – a promoted (shared) memory IS visible across agents
 *                           (the OTHER agent recalls content it never wrote).
 *   3. CASCADE-RANKED     – recall returns private + shared in ONE list ranked by
 *                           activation; the more-relevant scope wins the top slot
 *                           (asserted both directions to prove it's not fixed).
 *   4. PROMOTE GATE       – an endorsing gate promotes private→shared (count goes
 *                           0→1); a DENYING gate leaves the lesson private
 *                           (shared count stays 0, denial reason surfaced).
 *   5. REVERSIBLE         – rollback rewinds a promotion: the other agent could
 *                           recall the lesson, then cannot after rollback.
 *   6. DETERMINISM        – identical ops on two instances → identical recall.
 *   7. DEFAULT-OFF + protocol constant.
 */

import { describe, expect, it } from "vitest";
import {
  EmbodiedLayeredMemory,
  createEmbodiedLayeredMemory,
  OMEGA_EMBODIED_LAYERED_MEMORY_PROTOCOL
} from "./embodied-layered-memory.js";
import { embeddingSimilarityPort } from "./brain-memory.js";
import type { BrainMemoryOptions } from "./brain-memory.js";
import type { CollectiveEvidenceGate } from "./collective-knowledge.js";
import type { AgentMemoryContext } from "./memory-layers.js";
import type { MemoryEmbedder } from "@omega/memory/machinery";

// ===========================================================================
// Deterministic harness
// ===========================================================================

const CONCEPT_DIMENSIONS: ReadonlyArray<readonly string[]> = [
  ["rollback", "revert", "undo", "reverting"],
  ["deploy", "deployment", "release", "ship", "production", "prod"],
  ["fail", "failure", "failed", "broke", "broken", "regression", "outage"],
  ["database", "db", "migration", "schema", "sql", "table"],
  ["timeout", "retry", "retries", "backoff", "network"]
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

/** Frozen clock so base-level decay is identical across runs. */
function frozenClock(at: number): () => number {
  return () => at;
}

function backendOpts(now: number): BrainMemoryOptions {
  return {
    similarity: embeddingSimilarityPort(conceptEmbedder),
    now: frozenClock(now)
  };
}

const T0 = 1_700_000_000_000;

/** An endorsing gate (promotes everything). */
const allowGate: CollectiveEvidenceGate = () => ({ endorse: true, reason: "endorsed" });
/** A denying gate (worthy-lesson bar not met). */
const denyGate: CollectiveEvidenceGate = () => ({
  endorse: false,
  reason: "insufficient evidence"
});

const alice: AgentMemoryContext = { agentId: "alice" };
const bob: AgentMemoryContext = { agentId: "bob" };

// ===========================================================================
// 1. PRIVACY — private stays with its own agent
// ===========================================================================

describe("EmbodiedLayeredMemory — privacy of per-run episodics", () => {
  it("recalls a private memory for its OWN agent but NOT for another agent", async () => {
    const mem = new EmbodiedLayeredMemory({ backend: backendOpts(T0) });

    const written = await mem.remember(
      { content: "deploy failed: schema migration timeout", tags: ["deploy", "fail"] },
      alice
    );
    expect(written.scope).toBe("private");

    // Positive: alice recalls her own private memory.
    const aliceRecall = await mem.recall("deploy failure", alice, 5);
    expect(aliceRecall).toContain("schema migration timeout");

    // Negative: bob (a different agent) does NOT see alice's private memory.
    const bobRecall = await mem.recall("deploy failure", bob, 5);
    expect(bobRecall).not.toContain("schema migration timeout");
    // And specifically bob has nothing relevant at all → empty addendum.
    expect(bobRecall).toBe("");
  });
});

// ===========================================================================
// 2. SHARING — a promoted memory crosses agents
// ===========================================================================

describe("EmbodiedLayeredMemory — shared scope visible across agents", () => {
  it("makes a promoted lesson recallable by an agent that never wrote it", async () => {
    const mem = new EmbodiedLayeredMemory({
      backend: backendOpts(T0),
      promotionGate: allowGate
    });

    const written = await mem.remember(
      { content: "always run db migration before deploy to prod", tags: ["db", "deploy"] },
      alice
    );

    // Before promotion: bob cannot see it.
    expect(await mem.recall("migration before deploy", bob, 5)).toBe("");

    const promote = await mem.promote(written.id, alice);
    expect(promote.promoted).toBe(true);

    // After promotion: bob — who never wrote this — recalls the shared lesson.
    const bobRecall = await mem.recall("migration before deploy", bob, 5);
    expect(bobRecall).toContain("always run db migration before deploy to prod");
    // The hit is tagged as coming from the shared scope, not private — proving it
    // crossed the agent boundary via the shared layer, not bob's own store.
    const bobHits = await mem.recallHits("migration before deploy", bob, 5);
    expect(bobHits).toHaveLength(1);
    expect(bobHits[0]!.sourceScope).toBe("shared");
  });
});

// ===========================================================================
// 3. CASCADE-RANKED — private + shared ranked together (not concatenated)
// ===========================================================================

describe("EmbodiedLayeredMemory — cascade ranks private + shared together", () => {
  it("ranks the more-relevant scope first, proven in BOTH directions", async () => {
    const memA = new EmbodiedLayeredMemory({
      backend: backendOpts(T0),
      promotionGate: allowGate
    });
    // alice keeps a PRIVATE note about rollback (never promoted, so it stays
    // only in her private scope — no duplicate copy in shared).
    await memA.remember({ content: "I tried a rollback once", tags: ["rollback"] }, alice);
    // bob contributes a timeout lesson and promotes it to SHARED — so for alice
    // it lives ONLY in shared, never in her private scope.
    const sharedWrite = await memA.remember(
      { content: "network timeout needs exponential backoff retry", tags: ["timeout", "retry"] },
      bob
    );
    await memA.promote(sharedWrite.id, bob);

    // Alice's cascade now merges her private rollback note + the shared timeout
    // lesson into ONE ranked list (two scopes, no duplicate content).
    const hitsTimeout = await memA.recallHits("timeout retry backoff", alice, 5);
    expect(hitsTimeout).toHaveLength(2);
    const scopesTimeout = hitsTimeout.map((h) => h.sourceScope).sort();
    expect(scopesTimeout).toEqual(["private", "shared"]);
    // Case A: the timeout query → the SHARED lesson tops the merged ranking.
    expect(hitsTimeout[0]!.content).toContain("exponential backoff");
    expect(hitsTimeout[0]!.sourceScope).toBe("shared");

    // Case B: same store, but query the rollback concept → the PRIVATE note wins
    // the top slot, proving order is activation-driven, not fixed scope precedence.
    const hitsRollback = await memA.recallHits("rollback revert undo", alice, 5);
    expect(hitsRollback[0]!.content).toContain("rollback");
    expect(hitsRollback[0]!.sourceScope).toBe("private");
  });
});

// ===========================================================================
// 4. PROMOTE GATE — endorsing promotes, denying keeps it private
// ===========================================================================

describe("EmbodiedLayeredMemory — governed promote (private → shared)", () => {
  it("promotes through an endorsing gate (shared count 0 → 1)", async () => {
    const mem = new EmbodiedLayeredMemory({
      backend: backendOpts(T0),
      promotionGate: allowGate
    });
    expect(mem.sharedState().entries.length).toBe(0);

    const written = await mem.remember(
      { content: "prefer idempotent deploy steps", tags: ["deploy"] },
      alice
    );
    const result = await mem.promote(written.id, alice);

    expect(result.promoted).toBe(true);
    expect(result.rollbackId).toBeDefined();
    // The VALUE the claim is about: the canonical shared scope now holds the lesson.
    expect(mem.sharedState().entries.length).toBe(1);
    expect(mem.sharedState().entries[0]!.record.content).toBe("prefer idempotent deploy steps");
  });

  it("DENIES promotion through a denying gate — lesson stays private", async () => {
    const mem = new EmbodiedLayeredMemory({
      backend: backendOpts(T0),
      promotionGate: denyGate
    });

    const written = await mem.remember(
      { content: "prefer idempotent deploy steps", tags: ["deploy"] },
      alice
    );
    const result = await mem.promote(written.id, alice);

    expect(result.promoted).toBe(false);
    expect(result.reason).toBe("insufficient evidence");
    expect(result.rollbackId).toBeUndefined();
    // Shared scope is UNCHANGED — nothing climbed the hierarchy.
    expect(mem.sharedState().entries.length).toBe(0);
    // And another agent still cannot see the denied lesson.
    expect(await mem.recall("idempotent deploy", bob, 5)).toBe("");
    // But the owning agent still has it privately.
    expect(await mem.recall("idempotent deploy", alice, 5)).toContain("idempotent");
  });

  it("DENIES promotion with NO gate configured (fail-closed)", async () => {
    const mem = new EmbodiedLayeredMemory({ backend: backendOpts(T0) });
    const written = await mem.remember(
      { content: "fail-closed default lesson", tags: ["deploy"] },
      alice
    );
    const result = await mem.promote(written.id, alice);
    expect(result.promoted).toBe(false);
    expect(mem.sharedState().entries.length).toBe(0);
  });
});

// ===========================================================================
// 5. REVERSIBLE — rollback rewinds the promotion across the shared scope
// ===========================================================================

describe("EmbodiedLayeredMemory — promotion is reversible", () => {
  it("rolls a promoted lesson back out of the shared scope", async () => {
    const mem = new EmbodiedLayeredMemory({
      backend: backendOpts(T0),
      promotionGate: allowGate
    });

    const written = await mem.remember(
      { content: "drain connections before restart", tags: ["deploy"] },
      alice
    );
    const promote = await mem.promote(written.id, alice);
    expect(promote.promoted).toBe(true);

    // Pre-rollback: bob can recall the shared lesson.
    expect(await mem.recall("drain connections restart", bob, 5)).toContain(
      "drain connections before restart"
    );
    expect(mem.sharedState().entries.length).toBe(1);

    // Rollback rewinds the shared scope.
    const ok = await mem.rollback(promote.rollbackId!);
    expect(ok).toBe(true);
    expect(mem.sharedState().entries.length).toBe(0);

    // Post-rollback: bob can no longer recall it (negative case).
    expect(await mem.recall("drain connections restart", bob, 5)).toBe("");

    // Single-use: a second rollback of the same id fails.
    expect(await mem.rollback(promote.rollbackId!)).toBe(false);
    // An unknown id also fails.
    expect(await mem.rollback("mlyr_rb_does_not_exist")).toBe(false);
  });
});

// ===========================================================================
// 6. DETERMINISM
// ===========================================================================

describe("EmbodiedLayeredMemory — determinism", () => {
  it("produces identical recall strings for identical op sequences", async () => {
    async function run(): Promise<string> {
      const mem = createEmbodiedLayeredMemory({
        backend: backendOpts(T0),
        promotionGate: allowGate
      });
      const w1 = await mem.remember(
        { content: "deploy to prod failed once", tags: ["deploy", "fail"] },
        alice
      );
      await mem.remember(
        { content: "network timeout on retry", tags: ["timeout", "retry"] },
        alice
      );
      await mem.promote(w1.id, alice);
      return mem.recall("deploy failure timeout", bob, 5);
    }
    const a = await run();
    const b = await run();
    expect(a).toEqual(b);
    // Falsifiability: the determinism assertion is meaningful only if there is
    // real shared content to recall (not two empty strings).
    expect(a).toContain("deploy to prod failed once");
  });
});

// ===========================================================================
// 7. Defaults
// ===========================================================================

describe("EmbodiedLayeredMemory — protocol + default-off", () => {
  it("exposes the /v0 protocol constant", () => {
    const mem = new EmbodiedLayeredMemory();
    expect(mem.protocol).toBe(OMEGA_EMBODIED_LAYERED_MEMORY_PROTOCOL);
    expect(OMEGA_EMBODIED_LAYERED_MEMORY_PROTOCOL).toBe("omega-embodied-layered-memory/v0");
  });

  it("writes nothing on construction (default-off)", () => {
    const mem = new EmbodiedLayeredMemory({ backend: backendOpts(T0) });
    expect(mem.sharedState().entries.length).toBe(0);
    expect(mem.sharedState().totalWrites).toBe(0);
  });
});
