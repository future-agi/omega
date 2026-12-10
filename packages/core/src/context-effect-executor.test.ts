/**
 * context-effect-executor.test.ts
 *
 * Falsifiable proof that ContextEffectExecutor ACTUALLY calls the injected organs
 * and returns typed receipts. Zero spend — all organs are spies/mocks.
 *
 * Tests:
 *   consolidate-actually-calls-consolidateIfDue
 *   consolidate-threads-snapshotId-into-receipt
 *   consolidate-calls-distiller-with-episodes
 *   consolidate-fail-soft-organ-throws
 *   consolidate-default-off-no-organ
 *   decay-prunes-superseded-keeps-important
 *   forgetting-reinforces-used-items
 *   forgetting-fail-soft-brain-throws
 *   forgetting-default-off-no-brain
 *   freshStart-builds-brief-with-mock-synthesizer
 *   freshStart-fail-soft-brief-builder-throws
 *   compact-continue-escalate-spawnSubAgent-are-no-ops
 *   determinism-same-decision-same-handles-same-receipt
 */

import { describe, expect, it, vi } from "vitest";
import {
  ContextEffectExecutor,
  OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL,
  type EmbodiedMemoryLoopHandle,
  type BrainMemoryHandle,
  type ForgettingInput
} from "./context-effect-executor.js";
import type { ContextDecision } from "./context-manager-monitor.js";
import type { ConsolidateIfDueReceipt } from "./embodied-memory-loop.js";
import { createSemanticDistillerMock, distillerFixtureKey } from "./semantic-distiller-port.js";
import { createBriefSynthesizerMock } from "./brief-synthesizer-port.js";
import { BrainMemoryBackend } from "./brain-memory.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConsolidateDecision(): ContextDecision {
  return {
    action: "consolidate",
    reason: "episodic pressure hit threshold 10"
  };
}

function makeFreshStartDecision(): ContextDecision {
  return {
    action: "freshStart",
    reason: "stuck: tool repeated 3 times"
  };
}

function makeCompactDecision(): ContextDecision {
  return { action: "compact", reason: "context at 75%" };
}

function makeContinueDecision(): ContextDecision {
  return { action: "continue", reason: "all good" };
}

function makeEscalateDecision(): ContextDecision {
  return { action: "escalate", reason: "max fresh starts exhausted" };
}

/**
 * A spy embodiment handle that records calls and returns a configurable receipt.
 */
interface EmbodimentSpy {
  spy: EmbodiedMemoryLoopHandle;
  readonly callCount: number;
}

function makeEmbodimentSpy(receipt: Partial<ConsolidateIfDueReceipt> = {}): EmbodimentSpy {
  let _calls = 0;
  const full: ConsolidateIfDueReceipt = {
    protocol: "omega-embodied-memory-loop/v0",
    phase: "consolidateIfDue",
    reason: "pressure",
    snapshotId: "snap-001",
    promotedSemanticCount: 3,
    demotedEpisodicCount: 5,
    ...receipt
  };
  const spy: EmbodiedMemoryLoopHandle = {
    async consolidateIfDue() {
      _calls += 1;
      return full;
    }
  };
  return { spy, get callCount() { return _calls; } };
}

/**
 * A spy brain handle backed by a real BrainMemoryBackend with a fixed clock.
 */
interface BrainSpy {
  backend: BrainMemoryBackend;
  handle: BrainMemoryHandle;
  readonly decayCalls: number;
  readonly reinforceCalls: string[];
}

function makeBrainSpy(strengthFloor = 0.05): BrainSpy {
  // Deterministic clock: always returns epoch 1000 (stable for base-level calcs).
  const backend = new BrainMemoryBackend({ now: () => 1000, strengthFloor });
  let _decayCalls = 0;
  const _reinforceCalls: string[] = [];

  const handle: BrainMemoryHandle = {
    async decay(elapsedMs?: number) {
      _decayCalls += 1;
      return backend.decay(elapsedMs);
    },
    async reinforce(id: string) {
      _reinforceCalls.push(id);
      return backend.reinforce(id);
    },
    associate(idA: string, idB: string, weight?: number) {
      return backend.associate(idA, idB, weight);
    }
  };

  return {
    backend,
    handle,
    get decayCalls() { return _decayCalls; },
    get reinforceCalls() { return _reinforceCalls; }
  };
}

// ---------------------------------------------------------------------------
// Test: "consolidate" action ACTUALLY CALLS consolidateIfDue
// ---------------------------------------------------------------------------

describe("ContextEffectExecutor — consolidate action", () => {
  it("consolidate-actually-calls-consolidateIfDue: spy is called exactly once", async () => {
    let callCount = 0;
    const receipt: ConsolidateIfDueReceipt = {
      protocol: "omega-embodied-memory-loop/v0",
      phase: "consolidateIfDue",
      reason: "pressure",
      snapshotId: "snap-abc",
      promotedSemanticCount: 2,
      demotedEpisodicCount: 4
    };
    const spy: EmbodiedMemoryLoopHandle = {
      async consolidateIfDue() {
        callCount += 1;
        return receipt;
      }
    };

    const executor = new ContextEffectExecutor({ embodiment: spy });
    await executor.execute(makeConsolidateDecision());

    // THE FALSIFIABLE ASSERTION: the spy was called.
    expect(callCount).toBe(1);
  });

  it("consolidate-threads-snapshotId-into-receipt: receipt carries the organ's snapshotId", async () => {
    const { spy } = makeEmbodimentSpy({ snapshotId: "snap-xyz-999" });
    const executor = new ContextEffectExecutor({ embodiment: spy });

    const receipt = await executor.execute(makeConsolidateDecision());

    expect(receipt.action).toBe("consolidate");
    if (receipt.action === "consolidate") {
      expect(receipt.consolidated).toBe(true);
      expect(receipt.snapshotId).toBe("snap-xyz-999");
      expect(receipt.promoted).toBe(3);
      expect(receipt.demoted).toBe(5);
    }
  });

  it("consolidate-promotes-and-demotes-counts-match-organ", async () => {
    const { spy } = makeEmbodimentSpy({
      promotedSemanticCount: 7,
      demotedEpisodicCount: 12,
      snapshotId: "snap-counts"
    });
    const executor = new ContextEffectExecutor({ embodiment: spy });
    const receipt = await executor.execute(makeConsolidateDecision());

    if (receipt.action === "consolidate") {
      expect(receipt.promoted).toBe(7);
      expect(receipt.demoted).toBe(12);
    }
  });

  it("consolidate-calls-distiller-with-episodes: distiller.distill is invoked with episodes", async () => {
    const episodes = [
      { id: "ep-1", content: "command X failed with exit 1" },
      { id: "ep-2", content: "command X failed with exit 127" }
    ];
    const fixtureKey = distillerFixtureKey(episodes);
    const distillerMock = createSemanticDistillerMock({
      [fixtureKey]: [{ lesson: "X approach fails; try Y instead", sourceIds: ["ep-1", "ep-2"], importance: 0.8 }]
    });

    const { spy } = makeEmbodimentSpy({ snapshotId: "snap-dist" });
    const executor = new ContextEffectExecutor({ embodiment: spy, distiller: distillerMock });

    const receipt = await executor.execute(makeConsolidateDecision(), {
      episodes,
      goal: "deploy the service"
    });

    expect(receipt.action).toBe("consolidate");
    if (receipt.action === "consolidate") {
      expect(receipt.consolidated).toBe(true);
      expect(receipt.lessons.length).toBeGreaterThan(0);
      expect(receipt.lessons[0]?.lesson).toContain("X approach fails");
    }
  });

  it("consolidate-default-off-no-embodiment: no organ → no-op receipt (consolidated=false)", async () => {
    const executor = new ContextEffectExecutor({});
    const receipt = await executor.execute(makeConsolidateDecision());

    expect(receipt.action).toBe("consolidate");
    if (receipt.action === "consolidate") {
      expect(receipt.consolidated).toBe(false);
      expect(receipt.promoted).toBe(0);
      expect(receipt.demoted).toBe(0);
      expect(receipt.lessons).toEqual([]);
    }
  });

  it("consolidate-fail-soft-organ-throws: organ error → safe receipt, never rethrows", async () => {
    const throwingEmbodiment: EmbodiedMemoryLoopHandle = {
      async consolidateIfDue() {
        throw new Error("consolidation storage failure");
      }
    };
    const executor = new ContextEffectExecutor({ embodiment: throwingEmbodiment });

    // Must NOT throw.
    const receipt = await executor.execute(makeConsolidateDecision());

    expect(receipt.action).toBe("consolidate");
    if (receipt.action === "consolidate") {
      expect(receipt.consolidated).toBe(false);
      expect(receipt.error).toContain("consolidation storage failure");
    }
  });
});

// ---------------------------------------------------------------------------
// Test: functional ACT-R forgetting (decay prunes superseded, importance survives)
// ---------------------------------------------------------------------------

describe("ContextEffectExecutor — functional forgetting (ACT-R decay)", () => {
  it("decay-prunes-superseded-keeps-important: superseded low-strength item is pruned; important fact survives", async () => {
    // Use a very HIGH strengthFloor (0.49) so decay() prunes anything < 0.49.
    // Initial strength = clamp01(0.5 + importance * 0.5).
    // A low-importance item (importance=0.0) starts at strength=0.5; after one decay
    // (×0.5) it is 0.25 < 0.49 → pruned.
    // A high-importance item (importance=1.0) starts at strength=1.0; after one decay
    // (×0.5) it is 0.5 >= 0.49 → survives.
    const strengthFloor = 0.49;
    const brain = new BrainMemoryBackend({
      now: () => 1000,
      strengthFloor,
      // No similarity port — lexical default is fine.
    });

    // Write the low-importance (to-be-pruned) item.
    const supersededRecord = await brain.store({
      id: "superseded-item",
      content: "old approach: use method A",
      importance: 0.0, // strength = 0.5 after encode; after 1 decay = 0.25 → pruned
      tags: ["method-a"]
    });

    // Write the high-importance (to-survive) item.
    const importantRecord = await brain.store({
      id: "important-fact",
      content: "critical architectural decision: use approach B",
      importance: 1.0, // strength = 1.0; after 1 decay = 0.5 → survives at floor=0.49
      tags: ["approach-b"]
    });

    const handle: BrainMemoryHandle = {
      decay: (elapsed) => brain.decay(elapsed),
      reinforce: (id) => brain.reinforce(id),
      associate: (a, b, w) => brain.associate(a, b, w)
    };

    const executor = new ContextEffectExecutor({ brain: handle });

    const forgettingInput: ForgettingInput = {
      usedIds: [],
      supersededPairs: [
        { supersededId: supersededRecord.id, supersedingId: importantRecord.id }
      ]
    };

    const receipt = await executor.applyForgetting(forgettingInput);

    expect(receipt.action).toBe("forget");
    // Superseded item must be in prunedIds.
    expect(receipt.prunedIds).toContain("superseded-item");
    // Important fact must NOT be pruned.
    expect(receipt.prunedIds).not.toContain("important-fact");
  });

  it("forgetting-reinforces-used-items: reinforce is called for each used id", async () => {
    const brain = makeBrainSpy();
    const executor = new ContextEffectExecutor({ brain: brain.handle });

    // Store items in the real backend so reinforce() finds them.
    await brain.backend.store({ id: "used-a", content: "content a", importance: 0.5 });
    await brain.backend.store({ id: "used-b", content: "content b", importance: 0.5 });

    await executor.applyForgetting({
      usedIds: ["used-a", "used-b"],
      supersededPairs: []
    });

    expect(brain.reinforceCalls).toContain("used-a");
    expect(brain.reinforceCalls).toContain("used-b");
  });

  it("forgetting-default-off-no-brain: no brain handle → empty prunedIds (no-op)", async () => {
    const executor = new ContextEffectExecutor({});
    const receipt = await executor.applyForgetting({ usedIds: [], supersededPairs: [] });

    expect(receipt.prunedIds).toEqual([]);
    expect(receipt.error).toBeUndefined();
  });

  it("forgetting-fail-soft-brain-throws: brain error → safe receipt, never rethrows", async () => {
    const throwingBrain: BrainMemoryHandle = {
      async decay() { throw new Error("brain storage error"); },
      async reinforce() { return false; },
      associate() { return false; }
    };
    const executor = new ContextEffectExecutor({ brain: throwingBrain });

    const receipt = await executor.applyForgetting({ usedIds: [], supersededPairs: [] });

    expect(receipt.action).toBe("forget");
    expect(receipt.prunedIds).toEqual([]);
    expect(receipt.error).toContain("brain storage error");
  });
});

// ---------------------------------------------------------------------------
// Test: "freshStart" action
// ---------------------------------------------------------------------------

describe("ContextEffectExecutor — freshStart action", () => {
  it("freshStart-builds-brief-with-mock-synthesizer-frameShift", async () => {
    const mockSynth = createBriefSynthesizerMock({
      "fix the regression::tool repeated 3 times": {
        keyFacts: ["fact: the regression is in module X"],
        lessonsLearned: ["do not use approach A again"],
        frameShift: "switch to approach B using tool Y"
      }
    });

    const executor = new ContextEffectExecutor({ briefSynthesizer: mockSynth });

    const receipt = await executor.execute(makeFreshStartDecision(), {
      freshStartInput: {
        goal: "fix the regression",
        sandboxId: "sandbox-001",
        attemptNumber: 1,
        stuckReason: "tool repeated 3 times",
        turns: [],
        lessons: ["lesson from prior run"]
      }
    });

    expect(receipt.action).toBe("freshStart");
    if (receipt.action === "freshStart") {
      expect(receipt.brief.goal).toBe("fix the regression");
      expect(receipt.brief.sandboxId).toBe("sandbox-001");
      expect(receipt.brief.attemptNumber).toBe(1);
      expect(receipt.brief.frameShift).toContain("approach B");
    }
  });

  it("freshStart-fail-soft-synthesizer-throws: brief is still returned (structural fallback), never rethrows", async () => {
    const throwingSynth = {
      id: "throwing-synth",
      async synthesize() { throw new Error("synthesis service down"); }
    };

    const executor = new ContextEffectExecutor({ briefSynthesizer: throwingSynth });

    // Must NOT throw.
    const receipt = await executor.execute(makeFreshStartDecision(), {
      freshStartInput: {
        goal: "deploy to production",
        sandboxId: "sandbox-deploy",
        attemptNumber: 2,
        stuckReason: "timeout",
        turns: [],
        lessons: []
      }
    });

    expect(receipt.action).toBe("freshStart");
    // Fail-soft: buildFreshStartBrief catches the synthesizer error internally and
    // returns a structural fallback brief — the executor receives a valid brief, not an error.
    if (receipt.action === "freshStart") {
      expect(receipt.brief.sandboxId).toBe("sandbox-deploy");
      expect(receipt.brief.attemptNumber).toBe(2);
      // Structural fallback: goal appears in keyFacts.
      expect(receipt.brief.keyFacts.join(" ")).toContain("deploy to production");
      expect(typeof receipt.brief.frameShift).toBe("string");
      expect(receipt.brief.frameShift.length).toBeGreaterThan(0);
    }
  });

  it("freshStart-default-off-no-synthesizer: structural-only brief returned", async () => {
    const executor = new ContextEffectExecutor({});

    const receipt = await executor.execute(makeFreshStartDecision(), {
      freshStartInput: {
        goal: "refactor the module",
        sandboxId: "sandbox-refactor",
        attemptNumber: 1,
        stuckReason: "no progress for 5 turns",
        turns: [],
        lessons: ["previous lesson A"]
      }
    });

    expect(receipt.action).toBe("freshStart");
    if (receipt.action === "freshStart") {
      expect(receipt.brief.goal).toBe("refactor the module");
      expect(receipt.brief.sandboxId).toBe("sandbox-refactor");
      // Structural brief carries the goal as a key fact.
      expect(receipt.brief.keyFacts.join(" ")).toContain("refactor the module");
    }
  });
});

// ---------------------------------------------------------------------------
// Test: no-op actions
// ---------------------------------------------------------------------------

describe("ContextEffectExecutor — no-op actions", () => {
  const executor = new ContextEffectExecutor({});

  it("compact-continue-escalate-spawnSubAgent-are-no-ops: returns protocol-tagged no-op receipt", async () => {
    const compactR = await executor.execute(makeCompactDecision());
    const continueR = await executor.execute(makeContinueDecision());
    const escalateR = await executor.execute(makeEscalateDecision());
    const spawnR = await executor.execute({ action: "spawnSubAgent", reason: "explore" });

    expect(compactR.action).toBe("compact");
    expect(compactR.protocol).toBe(OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL);
    expect(continueR.action).toBe("continue");
    expect(escalateR.action).toBe("escalate");
    expect(spawnR.action).toBe("spawnSubAgent");
  });
});

// ---------------------------------------------------------------------------
// Test: determinism
// ---------------------------------------------------------------------------

describe("ContextEffectExecutor — determinism", () => {
  it("determinism-same-decision-same-handles-same-receipt: identical inputs → toEqual receipt", async () => {
    const buildMock = () => createBriefSynthesizerMock({
      "solve puzzle::fixation loop": {
        keyFacts: ["the puzzle has 4 steps"],
        lessonsLearned: ["brute force fails at step 3"],
        frameShift: "use dynamic programming instead"
      }
    });

    const input = {
      freshStartInput: {
        goal: "solve puzzle",
        sandboxId: "sb-puzzle",
        attemptNumber: 1,
        stuckReason: "fixation loop",
        turns: [],
        lessons: ["lesson 1"]
      }
    };

    const r1 = await new ContextEffectExecutor({ briefSynthesizer: buildMock() })
      .execute(makeFreshStartDecision(), input);
    const r2 = await new ContextEffectExecutor({ briefSynthesizer: buildMock() })
      .execute(makeFreshStartDecision(), input);

    expect(r1).toEqual(r2);
  });
});

// ---------------------------------------------------------------------------
// Test: protocol constant in all receipts
// ---------------------------------------------------------------------------

describe("ContextEffectExecutor — protocol constant", () => {
  it("all receipts carry the protocol constant", async () => {
    const executor = new ContextEffectExecutor({});
    const receipts = await Promise.all([
      executor.execute(makeContinueDecision()),
      executor.execute(makeCompactDecision()),
      executor.execute(makeConsolidateDecision()),
      executor.execute(makeFreshStartDecision()),
      executor.execute(makeEscalateDecision()),
      executor.applyForgetting({ usedIds: [], supersededPairs: [] })
    ]);

    for (const r of receipts) {
      expect(r.protocol).toBe(OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL);
    }
  });
});
